import {
  DEFAULT_LOG_APPEARANCE,
  DEFAULT_TERMINAL_APPEARANCE,
  normalizeLogAppearance,
  normalizeTerminalAppearance,
} from "../../lib/consoleAppearance";
import { applyAppAppearance, normalizeAppColorTheme, normalizeThemeMode } from "../../lib/appAppearance";
import { loadJson, persist, saveAppearance } from "./persist";
import { isMacOS } from "../../lib/platform";
import type { AppearanceSlice, AppSlice } from "./types";

const legacyTheme = normalizeThemeMode(loadJson<unknown>("kaptan.theme", "system"));
const initialThemeMode = normalizeThemeMode(loadJson<unknown>("kaptan.themeMode", legacyTheme), legacyTheme);
const initialColorTheme = normalizeAppColorTheme(loadJson<unknown>("kaptan.colorTheme", "kaptan"));
const initialResolvedTheme = applyAppAppearance(initialThemeMode, initialColorTheme);

export const createAppearanceSlice: AppSlice<AppearanceSlice> = (set, get) => ({
  theme: initialResolvedTheme,
  setTheme: (theme) => get().setThemeMode(theme),
  themeMode: initialThemeMode,
  setThemeMode: (themeMode) => {
    const nextMode = normalizeThemeMode(themeMode);
    const theme = applyAppAppearance(nextMode, get().colorTheme);
    set({ themeMode: nextMode, theme });
    saveAppearance("kaptan.themeMode", nextMode);
    saveAppearance("kaptan.theme", theme);
  },
  syncSystemTheme: () => {
    if (get().themeMode !== "system") return;
    const theme = applyAppAppearance("system", get().colorTheme);
    set({ theme });
    saveAppearance("kaptan.theme", theme);
  },
  colorTheme: initialColorTheme,
  setColorTheme: (value) => {
    const colorTheme = normalizeAppColorTheme(value);
    const theme = applyAppAppearance(get().themeMode, colorTheme);
    set({ colorTheme, theme });
    saveAppearance("kaptan.colorTheme", colorTheme);
  },
  logAppearance: normalizeLogAppearance(loadJson("kaptan.logAppearance", DEFAULT_LOG_APPEARANCE)),
  setLogAppearance: (logAppearance) => {
    const next = normalizeLogAppearance(logAppearance);
    set({ logAppearance: next });
    saveAppearance("kaptan.logAppearance", next);
  },
  terminalAppearance: normalizeTerminalAppearance(loadJson("kaptan.terminalAppearance", DEFAULT_TERMINAL_APPEARANCE)),
  setTerminalAppearance: (terminalAppearance) => {
    const next = normalizeTerminalAppearance(terminalAppearance);
    set({ terminalAppearance: next });
    saveAppearance("kaptan.terminalAppearance", next);
  },
  island: loadJson("kaptan.island", isMacOS),
  setIsland: (island) => {
    persist("kaptan.island", island);
    set({ island });
  },
});
