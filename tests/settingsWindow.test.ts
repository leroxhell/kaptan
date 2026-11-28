import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import React, { createElement as h, type ReactNode } from "react";
import ReactDOM from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SettingsDialog } from "../src/components/dialogs/settings/SettingsDialog";
import { ConsoleAppearanceSection } from "../src/components/dialogs/settings/ConsoleAppearanceSection";
import { useApp } from "../src/store/app";
import { useAiSettings } from "../src/store/aiSettings";
import { hasActivity } from "../src/store/activity";
import { aiSettingsProblems, DEFAULT_AI_SETTINGS, validateAiSettings } from "../src/lib/aiChat";
import { aiConnectionStore, type AiConnection } from "../src/lib/aiConnection";
import { normalizeLogAppearance } from "../src/lib/consoleAppearance";

function readLiveStore(t: TestContext) {
  t.mock.method(React, "useSyncExternalStore", ((_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()) as typeof React.useSyncExternalStore);
}

const settingsHtml = (t: TestContext) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { body: {} } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });
  t.mock.method(ReactDOM, "createPortal", (children: ReactNode) => children);
  readLiveStore(t);
  return renderToStaticMarkup(h(QueryClientProvider, { client: new QueryClient(), children: h(SettingsDialog) }));
};

test("the Settings window opens on a section and keeps the one that was left", (t) => {
  t.after(() => useApp.setState({ settingsOpen: false, settingsSection: "appearance" }));
  const app = useApp.getState();
  app.setSettingsOpen(false);
  app.openSettings("ai");
  assert.equal(useApp.getState().settingsOpen, true);
  assert.equal(useApp.getState().settingsSection, "ai");
  useApp.getState().setSettingsOpen(false);
  useApp.getState().setSettingsOpen(true);
  assert.equal(useApp.getState().settingsSection, "ai", "opening it again shows the section that was left");
  useApp.getState().openSettings("console");
  assert.equal(useApp.getState().settingsSection, "console");
});

test("the Settings window lists its sections and shows one of them at a time", (t) => {
  t.after(() => useApp.setState({ settingsOpen: false, settingsSection: "appearance" }));
  useApp.setState({ settingsOpen: false });
  assert.equal(settingsHtml(t), "", "closed, there is no window");

  useApp.setState({ settingsOpen: true, settingsSection: "appearance" });
  let html = settingsHtml(t);
  const navigation = html.slice(html.indexOf('aria-label="Разделы настроек"'), html.indexOf("</nav>"));
  const order = ["Внешний вид", "Logs и терминал", "AI-ассистент", "Кластеры и Helm", "О Kaptan"].map((label) => navigation.indexOf(label));
  assert.ok(order.every((at) => at >= 0), "every section is listed");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "in the order they are shown");
  assert.match(html, /Готово/, "a way out that does not need the mouse");
  assert.match(html, /Цветовая схема/);
  assert.doesNotMatch(html, /Базовый URL API/);
  assert.doesNotMatch(html, /Helm CLI/);

  for (const [section, shown, hidden] of [
    ["console", /Пресет/, /Цветовая схема/],
    ["ai", /Базовый URL API/, /Цветовая схема/],
    ["clusters", /Helm CLI/, /Базовый URL API/],
    ["about", /Что нового/, /Helm CLI/],
  ] as const) {
    useApp.setState({ settingsSection: section });
    html = settingsHtml(t);
    assert.match(html, shown, `${section} shows its own content`);
    assert.doesNotMatch(html, hidden, `${section} shows only its own content`);
  }
});

test("nothing is typed into the AI connection for the user, and nothing is called wrong before Save", (t) => {
  t.after(() => useApp.setState({ settingsOpen: false, settingsSection: "appearance" }));
  useApp.setState({ settingsOpen: true, settingsSection: "ai" });
  const html = settingsHtml(t);
  assert.doesNotMatch(html, /value="http:\/\/localhost:8000\/v1"/, "the example address is a hint, not a choice");
  assert.match(html, /placeholder="http:\/\/localhost:8000\/v1"/);
  assert.doesNotMatch(html, /role="alert"/, "no problem is claimed yet");
  assert.doesNotMatch(html, /По HTTP запросы/, "and so no warning about the address");
  assert.match(html, /<form[^>]*novalidate=""[^>]*>/i, "the app checks the form itself: the browser would stop it first, in the system's language");
});

test("a preset says when something is changed on top of it, and each editor lists its own colors", (t) => {
  readLiveStore(t);
  const original = useApp.getState().logAppearance;
  t.after(() => useApp.setState({ logAppearance: original }));
  const render = (section: "logs" | "terminal") => renderToStaticMarkup(h(ConsoleAppearanceSection, { section, onSectionChange() {} }));
  const colors = (html: string) => (html.match(/aria-label="Цвет: /g) ?? []).length;

  useApp.setState({ logAppearance: normalizeLogAppearance({ preset: "lens" }) });
  let html = render("logs");
  assert.match(html, /Как в Lens/);
  assert.doesNotMatch(html, /изменено|с изменениями/);
  assert.match(html, /Сбросить к Kaptan/, "a way back to the defaults");
  assert.equal(colors(html), 7);

  useApp.setState({ logAppearance: normalizeLogAppearance({ preset: "lens", fontSize: 15 }) });
  html = render("logs");
  assert.match(html, /Как в Lens(?:<!-- -->)?<span class="ml-1.5 font-normal opacity-80">· изменено<\/span>/, "the preset is still the one chosen");
  assert.match(html, /с изменениями/);
  assert.match(html, /15px/, "the change is what the preview shows");

  html = render("terminal");
  assert.equal(colors(html), 12);
});

test("each problem with the AI settings names the field it is about", () => {
  assert.deepEqual(DEFAULT_AI_SETTINGS, { base_url: "", model: "" });
  assert.deepEqual(aiSettingsProblems(DEFAULT_AI_SETTINGS), [
    { field: "base_url", message: "Введите корректный base URL для API, например http://localhost:8000/v1." },
    { field: "model", message: "Введите имя модели, которое отдаёт ваш сервер." },
  ]);
  assert.equal(validateAiSettings(DEFAULT_AI_SETTINGS), "Введите корректный base URL для API, например http://localhost:8000/v1.", "one message is still there for places that report one");
  const limits = aiSettingsProblems({ base_url: "https://llm.example/v1", model: "m", options: { context_tokens: 1000, thinking: "server", max_tool_calls: 5, time_limit_minutes: 90 } });
  assert.deepEqual(limits.map((problem) => problem.field), ["context_tokens", "max_tool_calls", "time_limit_minutes"]);
  assert.match(limits[0].message, /Контекстное окно должно быть от 8192 до 262144 токенов/);
  assert.deepEqual(aiSettingsProblems({ base_url: "http://example.com/v1", model: "m" }).map((problem) => problem.field), ["base_url"]);
});

test("the saved AI connection is read once, and a save from anywhere is what everyone reads", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => null, setItem() {} },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const initial = { settings: { ...DEFAULT_AI_SETTINGS }, apiKey: "", ready: false, loadError: "", revision: 0 };
  t.after(() => useAiSettings.setState({ ...initial }));

  let file: AiConnection | null = { base_url: "https://llm.example/v1", model: "qwen", api_key: "file-key" };
  t.mock.method(aiConnectionStore, "desktop", () => true);
  const read = t.mock.method(aiConnectionStore, "load", async () => structuredClone(file));
  t.mock.method(aiConnectionStore, "save", async (value) => { file = structuredClone(value); });

  useAiSettings.setState({ ...initial });
  await Promise.all([useAiSettings.getState().load(), useAiSettings.getState().load()]);
  await useAiSettings.getState().load();
  assert.equal(read.mock.callCount(), 1, "read once, however many ask");
  assert.deepEqual(useAiSettings.getState().settings, { base_url: "https://llm.example/v1", model: "qwen" });
  assert.equal(useAiSettings.getState().apiKey, "file-key");
  assert.equal(useAiSettings.getState().ready, true);

  await useAiSettings.getState().save({ base_url: "https://llm.example/v1", model: "qwen2" }, "file-key");
  assert.equal(useAiSettings.getState().settings.model, "qwen2");
  assert.equal(useAiSettings.getState().revision, 1, "the chat starts over on a save it did not make itself");
  assert.equal(file?.model, "qwen2");

  await assert.rejects(useAiSettings.getState().save({ base_url: "http://api.example.com/v1", model: "x" }, ""), /частной сети/);
  assert.equal(useAiSettings.getState().settings.model, "qwen2", "a refused save changes nothing");
  assert.equal(useAiSettings.getState().revision, 1);
  assert.equal(hasActivity(), false, "and it released its pending-operation entry");

  useAiSettings.setState({ ...initial });
  t.mock.method(aiConnectionStore, "load", async () => { throw new Error("Could not read AI connection file"); });
  await useAiSettings.getState().load();
  assert.equal(useAiSettings.getState().ready, false);
  assert.match(useAiSettings.getState().loadError ?? "", /connection file/);
});
