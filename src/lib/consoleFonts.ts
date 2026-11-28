export const SYSTEM_MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
export const FONT_OPTIONS = [
  { label: "JetBrains Mono", family: "JetBrains Mono", value: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace', description: "Высокие буквы, 0 и O легко различить", bundled: true },
  { label: "Roboto Mono", family: "Roboto Mono", value: '"Roboto Mono", SFMono-Regular, Menlo, Consolas, monospace', description: "Скруглённые формы · как в Lens", bundled: true },
  { label: "IBM Plex Mono", family: "IBM Plex Mono", value: '"IBM Plex Mono", ui-monospace, monospace', description: "Выразительные изгибы и формы букв", bundled: true },
  { label: "Source Code Pro", family: "Source Code Pro", value: '"Source Code Pro", ui-monospace, monospace', description: "Открытые формы · компактный вариант", bundled: true },
  { label: "System Mono", family: "monospace", value: SYSTEM_MONO, description: "Шрифт платформы; вид зависит от ОС", bundled: false },
] as const;

export const FONT_SAMPLE = "AaBb 0O 1lI {} => Жж Бб 0123456789";
export const FONT_LOAD_TIMEOUT_MS = 4000;
const legacySystemFonts = new Set(['Menlo, Monaco, monospace', 'Consolas, "Liberation Mono", monospace']);

export function normalizeConsoleFont(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  if (legacySystemFonts.has(value)) return SYSTEM_MONO;
  return FONT_OPTIONS.find((font) => font.value === value)?.value ?? (customFontName(value) ? value : fallback);
}

export const SYMBOL_FALLBACKS = '"MesloLGS NF", "MesloLGS Nerd Font Mono", "Symbols Nerd Font Mono", "Symbols Nerd Font", "Hack Nerd Font Mono", "JetBrainsMono Nerd Font Mono", "FiraCode Nerd Font Mono"';

export function withSymbolFallbacks(fontFamily: string): string {
  return fontFamily.endsWith(", monospace")
    ? `${fontFamily.slice(0, -", monospace".length)}, ${SYMBOL_FALLBACKS}, monospace`
    : `${fontFamily}, ${SYMBOL_FALLBACKS}`;
}

const CUSTOM_FONT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$/;

export function customFontValue(name: string): string | null {
  const trimmed = name.trim();
  return CUSTOM_FONT_NAME.test(trimmed) ? `"${trimmed}", ${SYSTEM_MONO}` : null;
}

export function customFontName(value: string): string | null {
  if (FONT_OPTIONS.some((font) => font.value === value)) return null;
  const match = /^"([^"]+)", (.*)$/.exec(value);
  return match && match[2] === SYSTEM_MONO && CUSTOM_FONT_NAME.test(match[1]) ? match[1] : null;
}

export function fontInstalled(name: string, doc: Document | undefined = typeof document === "undefined" ? undefined : document): boolean {
  const context = doc?.createElement("canvas").getContext("2d");
  if (!context) return true;
  const sample = "mmmmmmmmmmlli0O@#Жж";
  return ["monospace", "serif", "sans-serif"].some((generic) => {
    context.font = `72px ${generic}`;
    const base = context.measureText(sample).width;
    context.font = `72px "${name}", ${generic}`;
    return context.measureText(sample).width !== base;
  });
}

type FontSet = Pick<FontFaceSet, "load">;
const caches = new WeakMap<FontSet, Map<string, Promise<void>>>();

export function loadConsoleFont(fontFamily: string, fonts: FontSet | undefined = typeof document === "undefined" ? undefined : document.fonts): Promise<void> {
  const custom = customFontName(fontFamily);
  if (custom) {
    return fonts && !fontInstalled(custom)
      ? Promise.reject(new Error(`Шрифт ${custom} не найден на этом компьютере. Используется System Mono.`))
      : Promise.resolve();
  }
  const option = FONT_OPTIONS.find((font) => font.value === fontFamily);
  if (!fonts || !option?.bundled) return Promise.resolve();
  let cache = caches.get(fonts);
  if (!cache) { cache = new Map(); caches.set(fonts, cache); }
  const prior = cache.get(option.family);
  if (prior) return prior;
  const loading = Promise.all([400, 700].map(async (weight) => {
    const faces = await fonts.load(`${weight} 14px "${option.family}"`, FONT_SAMPLE);
    if (!faces.length) throw new Error(`Шрифта ${option.label} нет среди шрифтов приложения.`);
  }));
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Загрузка шрифта ${option.label} не завершилась вовремя.`)), FONT_LOAD_TIMEOUT_MS);
  });
  const task = Promise.race([loading, expired]).then(() => undefined).finally(() => clearTimeout(timer));
  cache.set(option.family, task);
  task.catch(() => cache!.delete(option.family));
  return task;
}
