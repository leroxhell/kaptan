import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFile } from "node:fs/promises";
import { customFontName, customFontValue, FONT_LOAD_TIMEOUT_MS, FONT_OPTIONS, loadConsoleFont, normalizeConsoleFont, SYSTEM_MONO, withSymbolFallbacks } from "../src/lib/consoleFonts";
import { CONSOLE_PRESETS, hasConsoleTweaks, logPreset, normalizeLogAppearance, resolveLogAppearance, resolveTerminalAppearance, terminalPalette, terminalPreset, withoutColor } from "../src/lib/consoleAppearance";
import { logSurfaceStyle } from "../src/lib/logPresentation";
import { terminalOptions, updateTerminalAppearance } from "../src/lib/terminalAppearance";
import { APP_COLOR_THEMES, appColorPreview, applyAppAppearance } from "../src/lib/appAppearance";
import { useApp } from "../src/store/app";

function stubGlobal(t: TestContext, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else Reflect.deleteProperty(globalThis, key);
  });
}

test("every named console font is bundled with Latin, Cyrillic, regular and bold faces", async () => {
  const css = await readFile("src/styles.css", "utf8");
  for (const option of FONT_OPTIONS.filter((f) => f.bundled)) {
    const pkg = option.family.toLowerCase().replaceAll(" ", "-");
    const metadata = JSON.parse(await readFile(`node_modules/@fontsource/${pkg}/metadata.json`, "utf8"));
    assert.equal(metadata.family, option.family);
    for (const weight of [400, 700]) {
      assert.ok(css.includes(`@fontsource/${pkg}/${weight}.css`));
      for (const subset of ["latin", "cyrillic"]) assert.ok((await readFile(`node_modules/@fontsource/${pkg}/files/${pkg}-${subset}-${weight}-normal.woff2`)).length > 1000);
    }
  }
});

test("legacy platform font choices migrate without promising an unavailable font", () => {
  assert.equal(normalizeConsoleFont('Menlo, Monaco, monospace', FONT_OPTIONS[0].value), SYSTEM_MONO);
  assert.equal(normalizeConsoleFont('Consolas, "Liberation Mono", monospace', FONT_OPTIONS[0].value), SYSTEM_MONO);
  assert.equal(normalizeConsoleFont("Nonexistent font", FONT_OPTIONS[0].value), FONT_OPTIONS[0].value);
  for (const font of FONT_OPTIONS) assert.equal(normalizeConsoleFont(font.value, "fallback"), font.value);
});

test("presets use distinct real fonts and preview uses the same typography and palette as live views", () => {
  for (const theme of ["light", "dark"] as const) {
    const fonts = new Set<string>();
    for (const preset of CONSOLE_PRESETS) {
      const logs = logPreset(preset.id, theme); const terminal = terminalPreset(preset.id, theme);
      fonts.add(logs.fontFamily); assert.equal(logs.fontFamily, terminal.fontFamily);
      assert.equal(logSurfaceStyle(logs).fontFamily, logs.fontFamily);
      assert.equal(logSurfaceStyle(logs).lineHeight, logs.lineHeight);
      const options = terminalOptions(terminal);
      assert.equal(options.fontSize, terminal.fontSize); assert.deepEqual(options.theme, terminalPalette(terminal));
      assert.deepEqual(resolveLogAppearance(logs, theme), logs);
      assert.deepEqual(resolveTerminalAppearance(terminal, theme), terminal);
    }
    assert.equal(fonts.size, 4);
  }
});

test("a changed font, size or line height sits on top of the preset, whose colors still follow the theme", () => {
  const saved = normalizeLogAppearance({ preset: "lens", fontSize: 17, lineHeight: 1.8 });
  assert.deepEqual(saved, { preset: "lens", fontSize: 17, lineHeight: 1.8 });
  for (const theme of ["light", "dark"] as const) {
    const resolved = resolveLogAppearance(saved, theme);
    assert.equal(resolved.preset, "lens");
    assert.equal(resolved.fontSize, 17);
    assert.equal(resolved.lineHeight, 1.8);
    assert.equal(resolved.background, logPreset("lens", theme).background);
  }
  assert.equal(hasConsoleTweaks(saved), true);
  assert.equal(hasConsoleTweaks({ preset: "lens" }), false);
});

test("a changed color holds for the theme it was changed in and can be put back", () => {
  const saved = normalizeLogAppearance({ preset: "lens", colors: { dark: { background: "#123456" } } });
  assert.equal(resolveLogAppearance(saved, "dark").background, "#123456");
  assert.deepEqual(resolveLogAppearance(saved, "light"), logPreset("lens", "light"));
  assert.equal(hasConsoleTweaks(saved), true);
  const back = normalizeLogAppearance({ ...saved, ...withoutColor(saved, "dark", "background") });
  assert.deepEqual(back, { preset: "lens" });
  assert.equal(hasConsoleTweaks(back), false);
  assert.deepEqual(normalizeLogAppearance({ preset: "lens", colors: { dark: { background: logPreset("lens", "dark").background, foreground: "red" }, light: { info: 42 } } }), { preset: "lens" });
  assert.deepEqual(normalizeLogAppearance({ preset: "nope", fontSize: 99, fontFamily: 'x"; color: red' }), { preset: "kaptan", fontSize: 20 });
});

test("looks saved by the earlier models keep looking the same", () => {
  const flat = logPreset("compact", "dark");
  assert.deepEqual(normalizeLogAppearance(flat), { preset: "compact" });
  assert.deepEqual(resolveLogAppearance(flat, "light"), logPreset("compact", "light"));
  const custom = { ...logPreset("lens", "dark"), preset: "custom", fontFamily: FONT_OPTIONS[2].value, fontSize: 17, lineHeight: 1.8, background: "#123456" };
  for (const theme of ["light", "dark"] as const) {
    const { preset, ...look } = resolveLogAppearance(custom, theme);
    const { preset: _was, ...own } = custom;
    assert.deepEqual(look, own);
    assert.equal(preset, "kaptan");
  }
  const terminal = { ...terminalPreset("compact", "dark"), preset: "custom", cursor: "#abcdef", selection: "#224466" };
  assert.deepEqual(resolveTerminalAppearance(terminal, "light"), { ...terminal, preset: "kaptan" });
});

test("font loader waits for regular and bold glyphs, shares work and retries failed loads", async () => {
  const requests: string[] = []; let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const fonts = { load: async (query: string, text?: string) => { requests.push(query); assert.ok(text?.includes("Жж")); await pending; return [{} as FontFace]; } };
  let done = false;
  const first = loadConsoleFont(FONT_OPTIONS[0].value, fonts).then(() => { done = true; });
  const second = loadConsoleFont(FONT_OPTIONS[0].value, fonts);
  assert.equal(requests.length, 2); assert.equal(done, false); release(); await Promise.all([first, second]);
  assert.ok(requests[0].startsWith("400 ")); assert.ok(requests[1].startsWith("700 "));
  let unavailable = true;
  const flaky = { load: async () => unavailable ? [] : [{} as FontFace] };
  await assert.rejects(loadConsoleFont(FONT_OPTIONS[1].value, flaky), /нет среди шрифтов/);
  unavailable = false; await loadConsoleFont(FONT_OPTIONS[1].value, flaky);
});

test("late font callbacks cannot touch disposed or replaced terminal sessions", async (t) => {
  let release!: () => void; const pending = new Promise<void>((resolve) => { release = resolve; });
  stubGlobal(t, "document", { fonts: { load: async () => { await pending; return [{}]; } } });
  let touched = 0;
  const terminal = { options: {}, rows: 10, clearTextureAtlas: () => { touched++; }, refresh: () => { touched++; } };
  let current = true;
  const update = updateTerminalAppearance(terminal, terminalPreset("lens", "dark"), () => current, () => { touched++; });
  current = false; release(); await update;
  assert.equal(touched, 0); assert.deepEqual(terminal.options, {});
});

test("stalled font loads time out and can be retried instead of blocking terminals forever", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let stalled = true;
  const fonts = { load: () => stalled ? new Promise<FontFace[]>(() => {}) : Promise.resolve([{} as FontFace]) };
  const result = assert.rejects(loadConsoleFont(FONT_OPTIONS[2].value, fonts), /не завершилась вовремя/);
  t.mock.timers.tick(FONT_LOAD_TIMEOUT_MS); await result;
  stalled = false; await loadConsoleFont(FONT_OPTIONS[2].value, fonts);
});

test("each color style applies exactly its preview variables in both modes", (t) => {
  const values = new Map<string, string>();
  stubGlobal(t, "document", { documentElement: { dataset: {}, style: { setProperty: (k: string, v: string) => values.set(k, v) } } });
  for (const mode of ["dark", "light"] as const) for (const style of APP_COLOR_THEMES) {
    const preview = appColorPreview(style.id, mode); assert.equal(applyAppAppearance(mode, style.id), mode);
    assert.equal(values.get("--accent"), preview.accent); assert.equal(values.get("--bg-content"), preview.content);
    assert.equal(values.get("--bg-sidebar"), preview.sidebar); assert.equal(values.get("--border"), preview.border);
  }
});

test("appearance settings persist, and storage errors do not prevent live updates", (t) => {
  const saved = new Map<string, string>();
  const storage = { setItem: (key: string, value: string) => { saved.set(key, value); } };
  stubGlobal(t, "localStorage", storage);
  const logs = normalizeLogAppearance({ ...logPreset("compact", "light"), preset: "custom", fontSize: 18 });
  useApp.getState().setLogAppearance(logs);
  assert.deepEqual(JSON.parse(saved.get("kaptan.logAppearance")!), logs);
  assert.equal(resolveLogAppearance(useApp.getState().logAppearance, "light").fontSize, 18);
  storage.setItem = () => { throw new Error("Quota exceeded"); };
  assert.doesNotThrow(() => useApp.getState().setTerminalAppearance(terminalPreset("lens", "light")));
  assert.deepEqual(resolveTerminalAppearance(useApp.getState().terminalAppearance, "light"), terminalPreset("lens", "light"));
});

test("a font installed on this computer can be chosen by name, safely", () => {
  const value = customFontValue("  MesloLGS NF ")!;
  assert.equal(value, `"MesloLGS NF", ${SYSTEM_MONO}`);
  assert.equal(customFontName(value), "MesloLGS NF");
  assert.equal(normalizeConsoleFont(value, FONT_OPTIONS[0].value), value);
  for (const name of ['Evil"; background:url(x)', "a, b", "x;y", "", " ", "имя"]) assert.equal(customFontValue(name), null, name);
  assert.equal(normalizeConsoleFont('"Evil"; color: red', FONT_OPTIONS[0].value), FONT_OPTIONS[0].value);
  for (const font of FONT_OPTIONS) assert.equal(customFontName(font.value), null);
});

test("the terminal font stack keeps the chosen font first and adds Nerd Font icons before the generic family", () => {
  const stack = withSymbolFallbacks(FONT_OPTIONS[0].value);
  assert.ok(stack.startsWith('"JetBrains Mono"'));
  assert.ok(stack.endsWith(", monospace"));
  assert.ok(stack.includes('"MesloLGS NF"') && stack.indexOf('"MesloLGS NF"') < stack.lastIndexOf("monospace"));
  assert.equal(stack.match(/monospace$/g)?.length, 1);
  assert.ok(withSymbolFallbacks('"Custom"').startsWith('"Custom", "MesloLGS NF"'));
});

test("terminal selection always stands out from the background", async () => {
  const { visibleSelection, terminalPreset, terminalPalette } = await import("../src/lib/consoleAppearance");
  assert.equal(visibleSelection("#0f1013", "#0d0e11"), "#3f6fb0", "a selection the color of a dark background is replaced");
  assert.equal(visibleSelection("#fefefe", "#ffffff"), "#9ccaff");
  assert.equal(visibleSelection("#30598f", "#0d0e11"), "#30598f", "a visible selection is kept");
  for (const id of ["kaptan", "lens", "compact", "high-contrast"] as const) {
    for (const theme of ["dark", "light"] as const) {
      const palette = terminalPalette(terminalPreset(id, theme));
      assert.equal(palette.selectionBackground, visibleSelection(palette.selectionBackground, palette.background), `${id}/${theme}`);
      assert.equal(palette.selectionInactiveBackground, palette.selectionBackground);
    }
  }
});
