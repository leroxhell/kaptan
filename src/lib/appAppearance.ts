export type ThemeMode = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";
export type AppColorThemeId = "kaptan" | "kubernetes" | "ocean" | "emerald" | "amber" | "violet";

interface ThemeColors {
  accent: string;
  tint: string;
}

export interface AppColorTheme {
  id: AppColorThemeId;
  label: string;
  description: string;
  dark: ThemeColors;
  light: ThemeColors;
}

export const APP_COLOR_THEMES: AppColorTheme[] = [
  {
    id: "kaptan",
    label: "Kaptan Blue",
    description: "Чистые нейтральные поверхности",
    dark: { accent: "#3b82f6", tint: "#101114" },
    light: { accent: "#2563eb", tint: "#ffffff" },
  },
  {
    id: "kubernetes",
    label: "Kubernetes",
    description: "Фирменный синий Kubernetes",
    dark: { accent: "#638cff", tint: "#172554" },
    light: { accent: "#326ce5", tint: "#dbeafe" },
  },
  {
    id: "ocean",
    label: "Океан",
    description: "Прохладные бирюзовые оттенки",
    dark: { accent: "#22d3ee", tint: "#083344" },
    light: { accent: "#0e7490", tint: "#cffafe" },
  },
  {
    id: "emerald",
    label: "Изумруд",
    description: "Спокойные зелёные акценты",
    dark: { accent: "#34d399", tint: "#052e24" },
    light: { accent: "#047857", tint: "#d1fae5" },
  },
  {
    id: "amber",
    label: "Янтарь",
    description: "Тёплые золотистые акценты",
    dark: { accent: "#fbbf24", tint: "#451a03" },
    light: { accent: "#a35a00", tint: "#fef3c7" },
  },
  {
    id: "violet",
    label: "Фиалка",
    description: "Мягкий фиолетовый",
    dark: { accent: "#a78bfa", tint: "#2e1065" },
    light: { accent: "#7c3aed", tint: "#ede9fe" },
  },
];

const themeIds = new Set<ThemeMode>(["system", "dark", "light"]);
const colorThemeIds = new Set<AppColorThemeId>(APP_COLOR_THEMES.map((item) => item.id));

const BASE_SURFACES = {
  dark: {
    app: "#101114",
    sidebar: "#141519",
    content: "#17181d",
    raised: "#1d1f25",
    hover: "#23262d",
    active: "#2a2e36",
    border: "#262931",
    borderSubtle: "#1e2128",
  },
  light: {
    app: "#f5f6f8",
    sidebar: "#eef0f3",
    content: "#ffffff",
    raised: "#f3f4f6",
    hover: "#e9ebee",
    active: "#e2e5e9",
    border: "#dfe2e7",
    borderSubtle: "#eaecef",
  },
} as const;

export function normalizeThemeMode(value: unknown, fallback: ThemeMode = "system"): ThemeMode {
  return typeof value === "string" && themeIds.has(value as ThemeMode) ? (value as ThemeMode) : fallback;
}

export function normalizeAppColorTheme(value: unknown): AppColorThemeId {
  return typeof value === "string" && colorThemeIds.has(value as AppColorThemeId)
    ? (value as AppColorThemeId)
    : "kaptan";
}

export function resolveThemeMode(mode: ThemeMode): ResolvedTheme {
  if (mode !== "system") return mode;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function parseHex(value: string): [number, number, number] {
  return [
    Number.parseInt(value.slice(1, 3), 16),
    Number.parseInt(value.slice(3, 5), 16),
    Number.parseInt(value.slice(5, 7), 16),
  ];
}

function mixHex(base: string, tint: string, amount: number): string {
  const from = parseHex(base);
  const to = parseHex(tint);
  const channel = (index: number) => Math.round(from[index] * (1 - amount) + to[index] * amount).toString(16).padStart(2, "0");
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

export function appColorPreview(id: AppColorThemeId, theme: ResolvedTheme) {
  const selected = APP_COLOR_THEMES.find((item) => item.id === id) ?? APP_COLOR_THEMES[0];
  const colors = selected[theme];
  const base = BASE_SURFACES[theme];
  const tintAmount = id === "kaptan" ? 0 : theme === "dark" ? 0.075 : 0.11;
  return {
    accent: colors.accent,
    accentSoft: `color-mix(in srgb, ${colors.accent} ${theme === "dark" ? 16 : 12}%, transparent)`,
    app: mixHex(base.app, colors.tint, tintAmount),
    sidebar: mixHex(base.sidebar, colors.tint, tintAmount * 1.08),
    content: mixHex(base.content, colors.tint, tintAmount * 0.72),
    raised: mixHex(base.raised, colors.tint, tintAmount * 0.88),
    hover: mixHex(base.hover, colors.tint, tintAmount * 0.95),
    active: mixHex(base.active, colors.tint, tintAmount * 1.08),
    border: mixHex(base.border, colors.tint, tintAmount * 0.62),
    borderSubtle: mixHex(base.borderSubtle, colors.tint, tintAmount * 0.5),
  };
}

export function applyAppAppearance(mode: ThemeMode, colorTheme: AppColorThemeId): ResolvedTheme {
  const theme = resolveThemeMode(mode);
  if (typeof document === "undefined") return theme;
  const root = document.documentElement;
  const colors = appColorPreview(colorTheme, theme);
  root.dataset.theme = theme;
  root.dataset.themeMode = mode;
  root.dataset.colorTheme = colorTheme;
  root.style.setProperty("--accent", colors.accent);
  root.style.setProperty("--accent-soft", colors.accentSoft);
  root.style.setProperty("--bg-app", colors.app);
  root.style.setProperty("--bg-sidebar", colors.sidebar);
  root.style.setProperty("--bg-content", colors.content);
  root.style.setProperty("--bg-raised", colors.raised);
  root.style.setProperty("--bg-hover", colors.hover);
  root.style.setProperty("--bg-active", colors.active);
  root.style.setProperty("--border", colors.border);
  root.style.setProperty("--border-subtle", colors.borderSubtle);
  return theme;
}
