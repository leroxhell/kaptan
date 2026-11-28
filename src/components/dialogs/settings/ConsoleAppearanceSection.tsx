import { RotateCcw, ScrollText, SquareTerminal } from "lucide-react";
import { PanelTitle } from "../../../ui/panel";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { useApp } from "../../../store/app";
import { inputCls, Spinner } from "../../../ui/prims";
import {
  CONSOLE_PRESETS,
  FONT_OPTIONS,
  hasConsoleTweaks,
  resolveLogAppearance,
  resolveTerminalAppearance,
  withoutColor,
  type AppTheme,
  type ConsoleChanges,
  type ConsolePresetId,
  type LogAppearance,
} from "../../../lib/consoleAppearance";
import { customFontName, customFontValue, FONT_SAMPLE } from "../../../lib/consoleFonts";
import { useConsoleFont } from "../../../ui/useConsoleFont";
import { isMacOS } from "../../../lib/platform";
import { logSurfaceStyle, renderLogText } from "../../../lib/logPresentation";

const TerminalAppearancePreview = lazy(() => import("../../TerminalAppearancePreview"));

export type ConsoleSection = "logs" | "terminal";

const LOG_COLORS = [
  ["Фон", "background"], ["Текст", "foreground"], ["Error", "error"], ["Warning", "warning"],
  ["Info", "info"], ["Debug", "debug"], ["Trace", "trace"],
] as const;
const TERMINAL_COLORS = [
  ["Фон", "background"], ["Текст", "foreground"], ["Курсор", "cursor"], ["Выделение", "selection"],
  ["Чёрный", "black"], ["Красный", "red"], ["Зелёный", "green"], ["Жёлтый", "yellow"],
  ["Синий", "blue"], ["Пурпурный", "magenta"], ["Голубой", "cyan"], ["Белый", "white"],
] as const;

export function ConsoleAppearanceSection({
  section,
  onSectionChange: setSection,
}: {
  section: ConsoleSection;
  onSectionChange: (section: ConsoleSection) => void;
}) {
  const theme = useApp((s) => s.theme);
  const savedLogs = useApp((s) => s.logAppearance);
  const setSavedLogs = useApp((s) => s.setLogAppearance);
  const savedTerminal = useApp((s) => s.terminalAppearance);
  const setSavedTerminal = useApp((s) => s.setTerminalAppearance);
  const isLogs = section === "logs";
  const saved = isLogs ? savedLogs : savedTerminal;
  const edited = hasConsoleTweaks(saved);

  const choosePreset = (preset: ConsolePresetId) => (isLogs ? setSavedLogs : setSavedTerminal)({ preset });

  return (
    <section className="@container overflow-hidden rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)]">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[var(--border-subtle)] px-3 py-2.5">
        <div className="min-w-[16rem] flex-1">
          <PanelTitle icon={SquareTerminal}>Logs и терминал</PanelTitle>
          <div className="mt-0.5 text-[11.5px] text-[var(--text-2)]">Шрифты и цвета применяются к выводу Logs и сессиям терминала. Изменения сохраняются сразу.</div>
        </div>
        <div className="flex rounded-lg bg-[var(--bg-app)] p-0.5 hairline">
          <ConsoleSectionButton active={isLogs} icon={<ScrollText size={13} />} label="Logs" onClick={() => setSection("logs")} />
          <ConsoleSectionButton active={!isLogs} icon={<SquareTerminal size={13} />} label="Терминал" onClick={() => setSection("terminal")} />
        </div>
      </div>

      <div className="border-b border-[var(--border-subtle)] px-3 py-2.5">
        <div className="mb-2 flex items-center justify-between gap-3">
          <span className="text-[11px] font-medium text-[var(--text-2)]">Пресет</span>
          <button
            type="button"
            disabled={saved.preset === "kaptan" && !edited}
            title={saved.preset === "kaptan" && !edited ? "Уже пресет Kaptan без изменений" : "Вернуть пресет Kaptan без изменений"}
            onClick={() => choosePreset("kaptan")}
            className="inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)] disabled:opacity-40 disabled:pointer-events-none"
          >
            <RotateCcw size={11} />
            Сбросить к Kaptan
          </button>
        </div>
        <div className="grid grid-cols-2 gap-2 @md:grid-cols-4">
          {CONSOLE_PRESETS.map((preset) => {
            const active = saved.preset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={active}
                onClick={() => choosePreset(preset.id)}
                className={`rounded-lg border px-2 py-2 text-left transition-colors ${
                  active
                    ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-content)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <div className="text-[11.8px] font-semibold">
                  {preset.label}
                  {active && edited && <span className="ml-1.5 font-normal opacity-80">· изменено</span>}
                </div>
                <div className={`mt-0.5 truncate text-[10.5px] ${active ? "opacity-80" : "text-[var(--text-2)]"}`} title={preset.description}>{preset.description}</div>
              </button>
            );
          })}
        </div>
      </div>

      {isLogs ? (
        <ConsoleEditor
          saved={savedLogs}
          set={setSavedLogs}
          resolved={resolveLogAppearance(savedLogs, theme)}
          theme={theme}
          colors={LOG_COLORS}
          preview={<LogAppearancePreview value={resolveLogAppearance(savedLogs, theme)} />}
          note="Цветом выделяются только уровни логирования; остальной текст строки остаётся выбранного цвета."
        />
      ) : (
        <ConsoleEditor
          saved={savedTerminal}
          set={setSavedTerminal}
          resolved={resolveTerminalAppearance(savedTerminal, theme)}
          theme={theme}
          colors={TERMINAL_COLORS}
          promptIcons
          preview={<Suspense fallback={<div className="p-4"><Spinner /></div>}><TerminalAppearancePreview value={resolveTerminalAppearance(savedTerminal, theme)} /></Suspense>}
          note="Открытые сессии терминала обновятся на месте и не отключатся."
        />
      )}
    </section>
  );
}

function ConsoleSectionButton({ active, icon, label, onClick }: { active: boolean; icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[11.8px] font-medium transition-colors ${
        active ? "bg-[var(--bg-content)] text-[var(--text)] shadow-sm" : "text-[var(--text-2)] hover:text-[var(--text)]"
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function ConsoleEditor<C extends object>({
  saved,
  set,
  resolved,
  theme,
  colors,
  promptIcons = false,
  preview,
  note,
}: {
  saved: ConsoleChanges<C> & { preset: ConsolePresetId };
  set: (next: ConsoleChanges<C> & { preset: ConsolePresetId }) => void;
  resolved: C & { fontFamily: string; fontSize: number; lineHeight: number };
  theme: AppTheme;
  colors: readonly (readonly [label: string, key: keyof C & string])[];
  promptIcons?: boolean;
  preview: ReactNode;
  note: ReactNode;
}) {
  const changedColors = (saved.colors as Partial<Record<AppTheme, Partial<C>>> | undefined)?.[theme] ?? {};
  const changeFont = (patch: Pick<ConsoleChanges<C>, "fontFamily" | "fontSize" | "lineHeight">) => set({ ...saved, ...patch });
  const setColor = (key: keyof C & string, value: string) =>
    set({ ...saved, colors: { ...(saved.colors ?? {}), [theme]: { ...changedColors, [key]: value } } as unknown as ConsoleChanges<C>["colors"] });
  const resetColor = (key: keyof C & string) => set({ ...saved, ...withoutColor(saved, theme, key) });

  return (
    <div className="grid grid-cols-[minmax(220px,300px)_minmax(0,1fr)] @max-[560px]:grid-cols-1">
      <div className="space-y-3 border-r border-[var(--border-subtle)] p-3 @max-[560px]:border-r-0 @max-[560px]:border-b">
        <ConsoleControls
          fontFamily={resolved.fontFamily}
          fontSize={resolved.fontSize}
          lineHeight={resolved.lineHeight}
          promptIcons={promptIcons}
          onFontFamily={(fontFamily) => changeFont({ fontFamily })}
          onFontSize={(fontSize) => changeFont({ fontSize })}
          onLineHeight={(lineHeight) => changeFont({ lineHeight })}
          colors={colors.map(([label, key]) => ({ label, id: key, value: String(resolved[key]), changed: key in changedColors, onChange: (value) => setColor(key, value), onReset: () => resetColor(key) }))}
        />
      </div>

      <div className="flex min-h-0 flex-col p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-[11.5px] font-semibold text-[var(--text-2)]">Предпросмотр</span>
          {hasConsoleTweaks(saved) && (
            <span className="rounded bg-[var(--gray-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-2)]">с изменениями</span>
          )}
        </div>
        <div className="mb-2 text-[11px] text-[var(--text-2)]">
          {fontLabel(resolved.fontFamily)} · {resolved.fontSize}px · межстрочный интервал {resolved.lineHeight}
        </div>
        <div className="min-h-[245px] flex-1">{preview}</div>
        <p className="mt-2 shrink-0 text-[10.8px] leading-relaxed text-[var(--text-2)]">{note}</p>
        <p className="mt-1 shrink-0 text-[10.8px] leading-relaxed text-[var(--text-2)]">
          Шрифт, размер и интервал действуют в обеих темах. Изменённый цвет действует в той теме, в которой вы его выбрали; двойной клик по цвету возвращает цвет пресета.
        </p>
      </div>
    </div>
  );
}

function ConsoleControls({
  fontFamily,
  fontSize,
  lineHeight,
  onFontFamily,
  onFontSize,
  onLineHeight,
  colors,
  promptIcons = false,
}: {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  onFontFamily: (value: string) => void;
  onFontSize: (value: number) => void;
  onLineHeight: (value: number) => void;
  colors: { label: string; id: string; value: string; changed: boolean; onChange: (value: string) => void; onReset: () => void }[];
  promptIcons?: boolean;
}) {
  const font = useConsoleFont(fontFamily);
  const customName = customFontName(fontFamily);
  const [editingCustom, setEditingCustom] = useState(false);
  const [draftName, setDraftName] = useState(customName ?? "");
  const [nameError, setNameError] = useState("");
  useEffect(() => { if (customName) setDraftName(customName); }, [customName]);
  const showCustom = editingCustom || !!customName;
  const applyCustom = () => {
    if (customName && draftName.trim() === customName) return;
    const value = customFontValue(draftName);
    if (!value) {
      setNameError("Укажите имя установленного шрифта: латинические буквы, цифры, пробел, точка, дефис.");
      return;
    }
    setNameError("");
    setEditingCustom(false);
    onFontFamily(value);
  };
  const bundled = FONT_OPTIONS.find((f) => f.value === fontFamily)?.bundled;
  return (
    <>
      <label className="block">
        <span className="mb-1 block text-[11px] font-medium text-[var(--text-2)]">Шрифт</span>
        <select
          className={inputCls}
          value={customName ? fontFamily : editingCustom ? CUSTOM_FONT : fontFamily}
          onChange={(event) => {
            if (event.target.value === CUSTOM_FONT) { setEditingCustom(true); return; }
            if (customFontName(event.target.value)) return;
            setEditingCustom(false);
            setNameError("");
            onFontFamily(event.target.value);
          }}
        >
          {FONT_OPTIONS.map((option) => (
            <option key={option.label} value={option.value}>{option.label}</option>
          ))}
          <option value={customName ? fontFamily : CUSTOM_FONT}>{customName ? `Свой: ${customName}` : "Свой шрифт…"}</option>
        </select>
      </label>
      {showCustom && (
        <label className="block">
          <span className="mb-1 block text-[11px] font-medium text-[var(--text-2)]">Имя установленного шрифта</span>
          <input
            className={inputCls}
            value={draftName}
            placeholder="Например, MesloLGS NF"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(event) => { setDraftName(event.target.value); setNameError(""); }}
            onBlur={applyCustom}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); applyCustom(); } }}
          />
        </label>
      )}

      <p role="status" className={`text-[10.8px] leading-relaxed ${nameError || font.error ? "text-[var(--yellow)]" : "text-[var(--text-2)]"}`}>
        {nameError || font.error || (!font.ready
          ? "Загрузка шрифта…"
          : customName
            ? `Используется ${customName}, установленный на этом компьютере.`
            : editingCustom
              ? (isMacOS
                ? "Введите имя шрифта, как оно указано в «Шрифтах» macOS, и нажмите Enter."
                : "Введите имя шрифта в точности как в системе (его показывает fc-list) и нажмите Enter.")
              : bundled
                ? "Входит в Kaptan · латиница и кириллица · работает офлайн"
                : "System Mono использует моноширинный шрифт, установленный на этом компьютере по умолчанию.")}
      </p>
      {promptIcons && <p className="text-[10.8px] leading-relaxed text-[var(--text-2)]">
        Значки тем oh-my-zsh, powerlevel10k и starship берутся из установленного Nerd Font (например, MesloLGS NF) при любом выбранном шрифте.
      </p>}
      <details className="text-[11px] text-[var(--text-2)]">
        <summary className="cursor-pointer">Сравнить шрифты</summary>
        <div className="mt-2 space-y-1.5">
          {FONT_OPTIONS.filter((option) => option.bundled).map((option) => <button key={option.family} type="button" aria-label={`Выбрать ${option.label}`} aria-pressed={fontFamily === option.value} onClick={() => onFontFamily(option.value)} className={`block w-full rounded-md border p-2 text-left ${fontFamily === option.value ? "border-[var(--accent)] bg-[var(--accent-soft)]" : "border-[var(--border-subtle)] bg-[var(--bg-content)]"}`}>
            <span className="block text-[10.5px] font-medium">{option.label}</span>
            <span data-font-sample={option.family} className="my-1 inline-block whitespace-pre text-[16px]" style={{ fontFamily: option.value, fontVariantLigatures: "none" }}>Aa 0O 1lI Жж {"{} =>"}</span>
            <span className="block text-[10px] text-[var(--text-3)]">{option.description}</span>
          </button>)}
        </div>
      </details>

      <RangeControl label="Размер" value={fontSize} min={9} max={20} step={0.1} suffix="px" onChange={onFontSize} />
      <RangeControl label="Межстрочный интервал" value={lineHeight} min={1} max={2.2} step={0.01} onChange={onLineHeight} />

      <div>
        <div className="mb-1.5 text-[11px] font-medium text-[var(--text-2)]">Цвета</div>
        <div className="grid grid-cols-3 gap-1.5">
          {colors.map((color) => <ColorControl key={color.id} label={color.label} value={color.value} changed={color.changed} onChange={color.onChange} onReset={color.onReset} />)}
        </div>
      </div>
    </>
  );
}

function RangeControl({ label, value, min, max, step, suffix, onChange }: { label: string; value: number; min: number; max: number; step: number; suffix?: string; onChange: (value: number) => void }) {
  return (
    <label className="block">
      <span className="mb-1 flex items-center justify-between text-[11px] font-medium text-[var(--text-2)]">
        <span>{label}</span>
        <span className="mono text-[10.5px] text-[var(--text)]">{value}{suffix}</span>
      </span>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="h-1.5 w-full cursor-pointer accent-[var(--accent)]"
      />
    </label>
  );
}

function ColorControl({ label, value, changed, onChange, onReset }: { label: string; value: string; changed: boolean; onChange: (value: string) => void; onReset: () => void }) {
  return (
    <label
      className="flex h-8 cursor-pointer items-center gap-2 rounded-md border border-[var(--panel-border)] bg-[var(--bg-content)] px-2 hover:bg-[var(--bg-hover)]"
      title={`${label}: ${value.toUpperCase()}${changed ? " · изменён · двойной клик возвращает цвет пресета" : ""}`}
      onDoubleClick={changed ? onReset : undefined}
    >
      <span className="relative h-4 w-4 shrink-0 overflow-hidden rounded border border-black/15" style={{ background: value }}>
        <input
          type="color"
          value={value}
          aria-label={`Цвет: ${label}`}
          onChange={(event) => onChange(event.target.value)}
          className="absolute inset-[-8px] h-8 w-8 cursor-pointer opacity-0"
        />
        {changed && <span className="pointer-events-none absolute right-0 top-0 h-2 w-2 rounded-bl-full bg-[var(--accent)]" />}
      </span>
      <span className="min-w-0 truncate text-[10.8px] text-[var(--text-2)]">{label}</span>
    </label>
  );
}

function LogAppearancePreview({ value }: { value: LogAppearance }) {
  const lines = [
    "10:24:01 INFO    server listening on :8080",
    "10:24:04 WARNING memory usage reached 78%",
    "10:24:07 ERROR   request failed with status 503",
    "10:24:08 DEBUG   retry scheduled in 2s",
    "10:24:10 TRACE   health check completed",
    "10:24:11 INFO    Сервис готов · запрос выполнен",
  ];
  return (
    <div data-log-preview className="h-full min-h-[245px] overflow-auto rounded-lg border border-black/15 p-3 shadow-inner selectable" style={logSurfaceStyle(value)}>
      <div className="mb-3 whitespace-pre">{FONT_SAMPLE}</div>
      {lines.map((line) => <div key={line} className="whitespace-pre">{renderLogText(line, "")}</div>)}
    </div>
  );
}

const CUSTOM_FONT = "__custom_font__";

function fontLabel(fontFamily: string): string {
  return FONT_OPTIONS.find((f) => f.value === fontFamily)?.label ?? customFontName(fontFamily) ?? fontFamily;
}
