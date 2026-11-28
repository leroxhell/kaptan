import { FONT_OPTIONS, normalizeConsoleFont } from "./consoleFonts";
export { FONT_OPTIONS } from "./consoleFonts";

export type AppTheme = "dark" | "light";
export type ConsolePresetId = "kaptan" | "lens" | "compact" | "high-contrast";

export const CONSOLE_PRESETS: { id: ConsolePresetId; label: string; description: string }[] = [
  { id: "kaptan", label: "Kaptan", description: "JetBrains · сбалансированный" },
  { id: "lens", label: "Как в Lens", description: "Roboto · просторный" },
  { id: "compact", label: "Компактный", description: "Source Code Pro · плотный" },
  { id: "high-contrast", label: "Контрастный", description: "IBM Plex · высокий контраст" },
];

export interface LogColors {
  background: string;
  foreground: string;
  error: string;
  warning: string;
  info: string;
  debug: string;
  trace: string;
}

export interface TerminalColors {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
}

export interface LogAppearance extends LogColors {
  preset: ConsolePresetId;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

export interface TerminalAppearance extends TerminalColors {
  preset: ConsolePresetId;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

export interface ConsoleChanges<C> {
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  colors?: Partial<{ light: Partial<C>; dark: Partial<C> }>;
}

export type SavedLogAppearance = ConsoleChanges<LogColors> & { preset: ConsolePresetId };
export type SavedTerminalAppearance = ConsoleChanges<TerminalColors> & { preset: ConsolePresetId };

const JETBRAINS = FONT_OPTIONS[0].value;
const LENS_LIKE = FONT_OPTIONS[1].value;
const PLEX = FONT_OPTIONS[2].value;
const SOURCE_CODE = FONT_OPTIONS[3].value;

export function logPreset(id: ConsolePresetId, theme: AppTheme): LogAppearance {
  const light = theme === "light";
  if (id === "lens") {
    return {
      preset: id,
      fontFamily: LENS_LIKE,
      fontSize: 12,
      lineHeight: 1.5,
      background: light ? "#f7f7f8" : "#1b1d23",
      foreground: light ? "#3f4650" : "#d4d4d4",
      error: "#f44747",
      warning: light ? "#9a7100" : "#e5c07b",
      info: light ? "#246fbe" : "#61afef",
      debug: light ? "#8c4aa8" : "#c678dd",
      trace: light ? "#767d87" : "#858b98",
    };
  }
  if (id === "compact") {
    return {
      preset: id,
      fontFamily: SOURCE_CODE,
      fontSize: 11,
      lineHeight: 1.35,
      background: light ? "#f8f9fa" : "#101114",
      foreground: light ? "#525b66" : "#abb2bf",
      error: light ? "#c92a2a" : "#ff6b6b",
      warning: light ? "#9a6700" : "#ffd43b",
      info: light ? "#1864ab" : "#74c0fc",
      debug: light ? "#862e9c" : "#da77f2",
      trace: light ? "#747b85" : "#737984",
    };
  }
  if (id === "high-contrast") {
    return {
      preset: id,
      fontFamily: PLEX,
      fontSize: 13,
      lineHeight: 1.55,
      background: light ? "#ffffff" : "#000000",
      foreground: light ? "#111111" : "#f5f5f5",
      error: light ? "#b00020" : "#ff5c72",
      warning: light ? "#7a5700" : "#ffe066",
      info: light ? "#004f9e" : "#66baff",
      debug: light ? "#6f1685" : "#e599f7",
      trace: light ? "#555b63" : "#b8bec7",
    };
  }
  return {
    preset: "kaptan",
    fontFamily: JETBRAINS,
    fontSize: 11.8,
    lineHeight: 1.6,
    background: light ? "#f5f6f8" : "#101114",
    foreground: light ? "#58616d" : "#aeb4bf",
    error: light ? "#c92a2a" : "#ff6b6b",
    warning: light ? "#996800" : "#fcc419",
    info: light ? "#1864ab" : "#4dabf7",
    debug: light ? "#862e9c" : "#cc5de8",
    trace: light ? "#747b85" : "#7f8793",
  };
}

export function terminalPreset(id: ConsolePresetId, theme: AppTheme): TerminalAppearance {
  const light = theme === "light";
  const common = light
    ? {
        background: "#ffffff",
        foreground: "#24292f",
        cursor: "#24292f",
        selection: "#a8cbf5",
        black: "#24292f",
        red: "#cf222e",
        green: "#116329",
        yellow: "#9a6700",
        blue: "#0969da",
        magenta: "#8250df",
        cyan: "#1b7c83",
        white: "#d0d7de",
      }
    : {
        background: "#0d0e11",
        foreground: "#d6d9de",
        cursor: "#d6d9de",
        selection: "#30598f",
        black: "#3b4048",
        red: "#ff6b6b",
        green: "#69db7c",
        yellow: "#ffd43b",
        blue: "#4dabf7",
        magenta: "#da77f2",
        cyan: "#3bc9db",
        white: "#e9ecef",
      };

  if (id === "lens") {
    return {
      preset: id,
      fontFamily: LENS_LIKE,
      fontSize: 13,
      lineHeight: 1.35,
      ...(light
        ? common
        : {
            background: "#1e1e1e",
            foreground: "#d4d4d4",
            cursor: "#d4d4d4",
            selection: "#2f62a0",
            black: "#4b5263",
            red: "#f44747",
            green: "#6a9955",
            yellow: "#dcdcaa",
            blue: "#569cd6",
            magenta: "#c586c0",
            cyan: "#4ec9b0",
            white: "#d4d4d4",
          }),
    };
  }
  if (id === "compact") {
    return { preset: id, fontFamily: SOURCE_CODE, fontSize: 11.5, lineHeight: 1.2, ...common };
  }
  if (id === "high-contrast") {
    return {
      preset: id,
      fontFamily: PLEX,
      fontSize: 13.5,
      lineHeight: 1.4,
      background: light ? "#ffffff" : "#000000",
      foreground: light ? "#000000" : "#ffffff",
      cursor: light ? "#000000" : "#ffffff",
      selection: light ? "#9ccaff" : "#3f6fb0",
      black: light ? "#000000" : "#555555",
      red: light ? "#b00020" : "#ff5c72",
      green: light ? "#006b2e" : "#7dff92",
      yellow: light ? "#775500" : "#ffe066",
      blue: light ? "#004f9e" : "#66baff",
      magenta: light ? "#6f1685" : "#e599f7",
      cyan: light ? "#006c73" : "#66e3ef",
      white: light ? "#d8d8d8" : "#ffffff",
    };
  }
  return { preset: "kaptan", fontFamily: JETBRAINS, fontSize: 12.5, lineHeight: 1.35, ...common };
}

export const DEFAULT_LOG_APPEARANCE: SavedLogAppearance = { preset: "kaptan" };
export const DEFAULT_TERMINAL_APPEARANCE: SavedTerminalAppearance = { preset: "kaptan" };

const presetIds = new Set<ConsolePresetId>(["kaptan", "lens", "compact", "high-contrast"]);
const colorPattern = /^#[0-9a-f]{6}$/i;
const FONT_SIZE = [9, 20] as const;
const LINE_HEIGHT = [1, 2.2] as const;
const LOG_COLOR_KEYS = ["background", "foreground", "error", "warning", "info", "debug", "trace"] as const;
const TERMINAL_COLOR_KEYS = ["background", "foreground", "cursor", "selection", "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

type FontValues = { fontFamily: string; fontSize: number; lineHeight: number };
type PresetValues<C> = C & FontValues & { preset: ConsolePresetId };
type ColorSets = Partial<{ light: Record<string, string>; dark: Record<string, string> }>;

function readPreset(value: unknown): { preset: ConsolePresetId; wasCustom: boolean } {
  if (value === "custom") return { preset: "kaptan", wasCustom: true };
  return { preset: typeof value === "string" && presetIds.has(value as ConsolePresetId) ? (value as ConsolePresetId) : "kaptan", wasCustom: false };
}

const safeColor = (value: unknown): string | undefined => (typeof value === "string" && colorPattern.test(value) ? value : undefined);

function readColorSet(value: unknown, keys: readonly string[]): Record<string, string> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const key of keys) {
    const color = safeColor((value as Record<string, unknown>)[key]);
    if (color) out[key] = color;
  }
  return Object.keys(out).length ? out : undefined;
}

function flatColorSet(input: Record<string, unknown>, keys: readonly string[], fallback: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) out[key] = safeColor(input[key]) ?? fallback[key];
  return out;
}

function clamp(value: unknown, [min, max]: readonly [number, number]): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : undefined;
}

function readChanges<C>(value: unknown, keys: readonly string[], presetOf: (theme: AppTheme) => PresetValues<C>, fallback: C): ConsoleChanges<C> & { preset: ConsolePresetId } {
  const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const { preset, wasCustom } = readPreset(input.preset);
  const flat = fallback as unknown as Record<string, string>;
  const saved = (input.colors ?? {}) as Record<string, unknown>;
  const sets: ColorSets = wasCustom
    ? { light: flatColorSet(input, keys, flat), dark: flatColorSet(input, keys, flat) }
    : { light: readColorSet(saved.light, keys), dark: readColorSet(saved.dark, keys) };

  const own = presetOf("dark");
  const fontFamily = typeof input.fontFamily === "string" ? normalizeConsoleFont(input.fontFamily, "") : "";
  const fontSize = clamp(input.fontSize, FONT_SIZE);
  const lineHeight = clamp(input.lineHeight, LINE_HEIGHT);

  const colors: ColorSets = {};
  for (const theme of ["light", "dark"] as const) {
    const against = presetOf(theme) as unknown as Record<string, string>;
    const kept = Object.fromEntries(Object.entries(sets[theme] ?? {}).filter(([key, color]) => color !== against[key]));
    if (Object.keys(kept).length) colors[theme] = kept;
  }

  const changes: ConsoleChanges<C> & { preset: ConsolePresetId } = { preset };
  if (fontFamily && fontFamily !== own.fontFamily) changes.fontFamily = fontFamily;
  if (fontSize !== undefined && fontSize !== own.fontSize) changes.fontSize = fontSize;
  if (lineHeight !== undefined && lineHeight !== own.lineHeight) changes.lineHeight = lineHeight;
  if (Object.keys(colors).length) changes.colors = colors as unknown as ConsoleChanges<C>["colors"];
  return changes;
}

export function normalizeLogAppearance(value: unknown): SavedLogAppearance {
  const { preset } = readPreset((value as { preset?: unknown } | null)?.preset);
  return readChanges(value, LOG_COLOR_KEYS, (theme) => logPreset(preset, theme), logPreset("kaptan", "dark"));
}

export function normalizeTerminalAppearance(value: unknown): SavedTerminalAppearance {
  const { preset } = readPreset((value as { preset?: unknown } | null)?.preset);
  return readChanges(value, TERMINAL_COLOR_KEYS, (theme) => terminalPreset(preset, theme), terminalPreset("kaptan", "dark"));
}

export function hasConsoleTweaks(value: unknown): boolean {
  const { preset: _preset, fontFamily, fontSize, lineHeight, colors } = (value ?? {}) as { preset?: unknown; fontFamily?: unknown; fontSize?: unknown; lineHeight?: unknown; colors?: Partial<Record<AppTheme, unknown>> };
  return fontFamily !== undefined || fontSize !== undefined || lineHeight !== undefined
    || Object.values(colors ?? {}).some((set) => !!set && Object.keys(set).length > 0);
}

function applyChanges<C>(saved: ConsoleChanges<C> & { preset: ConsolePresetId }, presetOf: (theme: AppTheme) => PresetValues<C>, theme: AppTheme): PresetValues<C> {
  return {
    ...presetOf(theme),
    ...(saved.fontFamily !== undefined ? { fontFamily: saved.fontFamily } : {}),
    ...(saved.fontSize !== undefined ? { fontSize: saved.fontSize } : {}),
    ...(saved.lineHeight !== undefined ? { lineHeight: saved.lineHeight } : {}),
    ...((saved.colors as ColorSets | undefined)?.[theme] ?? {}),
  };
}

export function resolveLogAppearance(value: unknown, theme: AppTheme): LogAppearance {
  const saved = normalizeLogAppearance(value);
  return applyChanges(saved, (t) => logPreset(saved.preset, t), theme);
}

export function resolveTerminalAppearance(value: unknown, theme: AppTheme): TerminalAppearance {
  const saved = normalizeTerminalAppearance(value);
  return applyChanges(saved, (t) => terminalPreset(saved.preset, t), theme);
}

export function withoutColor<C>(saved: ConsoleChanges<C>, theme: AppTheme, key: keyof C & string): Pick<ConsoleChanges<C>, "colors"> {
  const colors: ColorSets = { ...(saved.colors as ColorSets | undefined) };
  const kept = { ...(colors[theme] ?? {}) };
  delete kept[key];
  if (Object.keys(kept).length) colors[theme] = kept;
  else delete colors[theme];
  return { colors: Object.keys(colors).length ? (colors as unknown as ConsoleChanges<C>["colors"]) : undefined };
}

function brighten(hex: string, amount: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const channel = (shift: number) => {
    const original = (value >> shift) & 0xff;
    return Math.round(original + (255 - original) * amount).toString(16).padStart(2, "0");
  };
  return `#${channel(16)}${channel(8)}${channel(0)}`;
}

function luminance(hex: string): number {
  const v = Number.parseInt(hex.slice(1), 16);
  const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin((v >> 16) & 0xff) + 0.7152 * lin((v >> 8) & 0xff) + 0.0722 * lin(v & 0xff);
}

export function visibleSelection(selection: string, background: string): string {
  const hex = /^#[0-9a-f]{6}$/i;
  if (!hex.test(selection) || !hex.test(background)) return selection;
  const [a, b] = [luminance(selection), luminance(background)];
  const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  if (contrast >= 1.6) return selection;
  return isDarkColor(background) ? "#3f6fb0" : "#9ccaff";
}

export function terminalPalette(value: TerminalAppearance) {
  const selection = visibleSelection(value.selection, value.background);
  return {
    background: value.background,
    foreground: value.foreground,
    cursor: value.cursor,
    selectionBackground: selection,
    selectionInactiveBackground: selection,
    black: value.black,
    red: value.red,
    green: value.green,
    yellow: value.yellow,
    blue: value.blue,
    magenta: value.magenta,
    cyan: value.cyan,
    white: value.white,
    brightBlack: brighten(value.black, 0.3),
    brightRed: brighten(value.red, 0.2),
    brightGreen: brighten(value.green, 0.2),
    brightYellow: brighten(value.yellow, 0.15),
    brightBlue: brighten(value.blue, 0.2),
    brightMagenta: brighten(value.magenta, 0.2),
    brightCyan: brighten(value.cyan, 0.2),
    brightWhite: brighten(value.white, 0.15),
  };
}

export function isDarkColor(value: string): boolean {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
  if (!match) return true;
  const [red, green, blue] = match.slice(1).map((channel) => Number.parseInt(channel, 16) / 255);
  const linear = (channel: number) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
  return luminance < 0.42;
}
