import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import React, { createElement as h, type ReactNode } from "react";
import ReactDOM from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SettingsDialog } from "../src/components/dialogs/settings/SettingsDialog";
import { useApp } from "../src/store/app";
import { DEFAULT_FAVORITES } from "../src/data/nav";

function memoryStorage(t: TestContext) {
  const values = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  return values;
}

function isolate(t: TestContext) {
  const before = useApp.getState();
  t.after(() => useApp.setState(before, true));
  t.mock.method(useApp.getState(), "toast", () => {});
}

const EMPTY_TAB = { pinned: true, search: "", searchRegex: false, searchAllFields: false, namespaces: [] };
const NO_FILTERS = { search: "", searchRegex: false, searchAllFields: false, namespaces: [] };

function openLists(t: TestContext, filterMemory: "tab" | "shared", lists: string[]) {
  memoryStorage(t);
  isolate(t);
  useApp.setState({
    view: { type: "list", res: lists[0] },
    history: [{ type: "list", res: lists[0] }],
    historyIdx: 0,
    resourceTabs: lists.map((res) => ({ res, ...EMPTY_TAB })),
    ...NO_FILTERS,
    filterMemory,
    savedWorkspaces: [],
  });
}

const filters = () => { const s = useApp.getState(); return { search: s.search, searchRegex: s.searchRegex, searchAllFields: s.searchAllFields, namespaces: s.namespaces }; };

test("a pinned list keeps its own filters, or every list shares one set when asked", (t) => {
  openLists(t, "tab", ["pods", "services"]);
  let app = useApp.getState();

  app.setSearch("nginx"); app.setSearchRegex(true); app.setNamespaces(["prod"]);
  app.navigate({ type: "list", res: "services" });
  assert.deepEqual(filters(), NO_FILTERS);
  app.setSearch("redis");
  app.navigate({ type: "list", res: "pods" });
  assert.deepEqual(filters(), { search: "nginx", searchRegex: true, searchAllFields: false, namespaces: ["prod"] });
  app.navigate({ type: "list", res: "services" });
  assert.deepEqual(filters(), { search: "redis", searchRegex: false, searchAllFields: false, namespaces: [] });

  app = useApp.getState();
  app.setFilterMemory("shared");
  assert.equal(JSON.parse(localStorage.getItem("kaptan.filterMemory")!), "shared");
  app.setSearch("cache"); app.setNamespaces(["stage"]);
  app.navigate({ type: "list", res: "pods" });
  app.navigate({ type: "overview" });
  app.back();
  assert.deepEqual(filters(), { search: "cache", searchRegex: false, searchAllFields: false, namespaces: ["stage"] });
  assert.deepEqual(useApp.getState().resourceTabs.map((tab) => tab.search), ["nginx", "redis"]);

  useApp.getState().navigate({ type: "list", res: "services" });
  useApp.getState().setFilterMemory("tab");
  assert.equal(localStorage.getItem("kaptan.filterMemory"), '"tab"');
  assert.equal(useApp.getState().resourceTabs.find((tab) => tab.res === "services")?.search, "cache");
  assert.equal(useApp.getState().resourceTabs.find((tab) => tab.res === "pods")?.search, "nginx", "the other list keeps what it had from before");
  useApp.getState().navigate({ type: "list", res: "pods" });
  assert.equal(useApp.getState().search, "nginx");
  useApp.getState().navigate({ type: "list", res: "services" });
  assert.equal(useApp.getState().search, "cache");
});

test("a workspace carries the shared filters with it, and per-tab filters on their tabs", (t) => {
  openLists(t, "shared", ["pods"]);
  useApp.getState().setSearch("nginx");
  useApp.getState().setNamespaces(["prod"]);
  useApp.getState().saveWorkspace("On call");
  const shared = useApp.getState().savedWorkspaces[0];
  assert.deepEqual(shared.filters, { search: "nginx", searchRegex: false, searchAllFields: false, namespaces: ["prod"] });
  useApp.getState().setSearch("");
  useApp.getState().applyWorkspace(shared.id);
  assert.equal(useApp.getState().search, "nginx");
  assert.deepEqual(useApp.getState().namespaces, ["prod"]);

  useApp.getState().setFilterMemory("tab");
  useApp.getState().saveWorkspace("Per tab");
  assert.equal("filters" in useApp.getState().savedWorkspaces[0], false);

  useApp.getState().setFilterMemory("shared");
  useApp.setState({ savedWorkspaces: [{ ...shared, filters: undefined, resourceTabs: [{ res: "pods", ...EMPTY_TAB, search: "older" }] }] });
  useApp.getState().applyWorkspace(shared.id);
  assert.equal(useApp.getState().search, "older");
});

test("favourites can be reordered, added, removed and brought back to the standard set", (t) => {
  const saved = memoryStorage(t);
  isolate(t);
  useApp.setState({ favorites: [...DEFAULT_FAVORITES] });
  let app = useApp.getState();

  app.moveFavorite("services", -1);
  assert.deepEqual(useApp.getState().favorites, ["pods", "services", "deployments"]);
  assert.deepEqual(JSON.parse(saved.get("kaptan.favorites")!), ["pods", "services", "deployments"]);
  app = useApp.getState();
  app.moveFavorite("pods", -1);
  app.moveFavorite("deployments", 1);
  assert.deepEqual(useApp.getState().favorites, ["pods", "services", "deployments"], "at either end nothing changes");

  app.addFavorite("ingresses");
  app.addFavorite("overview");
  app.addFavorite("ingresses");
  assert.deepEqual(useApp.getState().favorites, ["pods", "services", "deployments", "ingresses", "overview"], "a page can be a favourite too, and nothing is listed twice");
  app.removeFavorite("services");
  assert.deepEqual(useApp.getState().favorites, ["pods", "deployments", "ingresses", "overview"]);

  app.resetFavorites();
  assert.deepEqual(useApp.getState().favorites, DEFAULT_FAVORITES);
});

const settingsHtml = (t: TestContext) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { body: {} } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });
  t.mock.method(ReactDOM, "createPortal", (children: ReactNode) => children);
  t.mock.method(React, "useSyncExternalStore", ((_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()) as typeof React.useSyncExternalStore);
  return renderToStaticMarkup(h(QueryClientProvider, { client: new QueryClient(), children: h(SettingsDialog) }));
};

test("the Settings window lists the favourites in order with their shortcuts and offers the rest", (t) => {
  isolate(t);
  t.after(() => useApp.setState({ settingsOpen: false, settingsSection: "appearance" }));
  useApp.setState({ settingsOpen: true, settingsSection: "lists", favorites: ["pods", "secrets", "overview"], filterMemory: "shared" });
  const html = settingsHtml(t);

  const labels = ["Pods", "Secrets", "Overview"].map((label) => html.indexOf(`>${label}</span>`));
  assert.ok(labels.every((at) => at >= 0), "every favourite is listed by the name the sidebar uses");
  assert.deepEqual([...labels].sort((a, b) => a - b), labels, "in their order");
  assert.match(html, />⌘1<|>Ctrl\+1</, "the first shortcut follows the first place");
  assert.doesNotMatch(html, />⌘4<|>Ctrl\+4</, "and there is no fourth one");

  const offered = [...html.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1]).filter(Boolean);
  assert.ok(offered.includes("deployments") && offered.includes("helm"), "a list and a page can be added");
  assert.ok(!offered.includes("secrets") && !offered.includes("pods"), "what is already a favourite is not offered");

  assert.match(html, /aria-pressed="true"[^>]*>Общие для всех<\/button>/, "the choice in effect is the one pressed");
  assert.match(html, /Один поиск и один выбор namespace для всех списков/);
});
