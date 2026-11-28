import { Palette, PanelTop } from "lucide-react";
import { PanelTitle } from "../../../ui/panel";
import {
  APP_COLOR_THEMES,
  appColorPreview,
  type AppColorTheme,
  type ResolvedTheme,
  type ThemeMode,
} from "../../../lib/appAppearance";
import { useApp } from "../../../store/app";
import { Segmented } from "../../../ui/Segmented";
import { Toggle } from "../../../ui/prims";
import { useIslandStatus } from "../../IslandBridge";
import { isMacOS } from "../../../lib/platform";

const CARD = "rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)]";
const HEADER = "border-b border-[var(--border-subtle)] px-3 py-2.5";

const THEME_MODE_LABELS: Record<ThemeMode, string> = {
  system: "Системная",
  dark: "Тёмная",
  light: "Светлая",
};

export function AppAppearanceSection() {
  const theme = useApp((s) => s.theme);
  const themeMode = useApp((s) => s.themeMode);
  const setThemeMode = useApp((s) => s.setThemeMode);
  const colorTheme = useApp((s) => s.colorTheme);
  const setColorTheme = useApp((s) => s.setColorTheme);

  return (
    <div className="space-y-4">
    <section className={CARD}>
      <div className={HEADER}>
        <PanelTitle icon={Palette}>Внешний вид приложения</PanelTitle>
        <div className="mt-0.5 text-[11.5px] text-[var(--text-2)]">Цвета применяются сразу, без перезагрузки данных кластеров.</div>
      </div>
      <div className="space-y-3 p-3">
        <div>
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-[var(--text-2)]">
            <span>Светлая и тёмная тема</span>
            {themeMode === "system" && <span>Сейчас в системе: {theme === "dark" ? "тёмная" : "светлая"}</span>}
          </div>
          <Segmented
            value={themeMode}
            onChange={setThemeMode}
            options={(["system", "dark", "light"] as ThemeMode[]).map((mode) => ({ value: mode, label: THEME_MODE_LABELS[mode] }))}
          />
        </div>

        <div>
          <div className="mb-1.5 text-[11px] font-medium text-[var(--text-2)]">Цветовая схема</div>
          <div className="grid grid-cols-3 gap-2">
            {APP_COLOR_THEMES.map((item) => (
              <AppColorThemeButton
                key={item.id}
                item={item}
                theme={theme}
                selected={colorTheme === item.id}
                onClick={() => setColorTheme(item.id)}
              />
            ))}
          </div>
        </div>

      </div>
    </section>
    {isMacOS && <IslandSetting />}
    </div>
  );
}

function IslandSetting() {
  const island = useApp((s) => s.island);
  const setIsland = useApp((s) => s.setIsland);
  const status = useIslandStatus((s) => s.status);
  return (
    <section className={CARD}>
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-3 py-2.5">
        <div className="min-w-0">
          <PanelTitle icon={PanelTop}>Островок у выреза экрана</PanelTitle>
          <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-2)]">
            Наведите курсор на вырез с камерой — из него раскрывается список кластеров. Клик переключает Kaptan на кластер.
          </div>
        </div>
        <Toggle checked={island} onChange={setIsland} aria-label="Показывать островок у выреза экрана" />
      </div>
      {status && !status.notch && (
        <p className="px-3 py-2 text-[11.5px] leading-relaxed text-[var(--yellow)]">У этого Mac нет выреза экрана: островку негде показаться.</p>
      )}
    </section>
  );
}

function AppColorThemeButton({
  item,
  theme,
  selected,
  onClick,
}: {
  item: AppColorTheme;
  theme: ResolvedTheme;
  selected: boolean;
  onClick: () => void;
}) {
  const preview = appColorPreview(item.id, theme);
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={`overflow-hidden rounded-lg border p-1.5 text-left transition-[border-color,background-color,transform] active:scale-[0.99] ${
        selected
          ? "border-[var(--accent)] bg-[var(--accent-soft)]"
          : "border-[var(--border-subtle)] bg-[var(--bg-content)] hover:border-[var(--border)] hover:bg-[var(--bg-hover)]"
      }`}
    >
      <div className="flex h-10 overflow-hidden rounded-md border border-black/10" style={{ background: preview.app }}>
        <div className="w-8 shrink-0 p-1" style={{ background: preview.sidebar }}>
          <div className="mb-1 h-1 w-4 rounded-full" style={{ background: preview.accent }} />
          <div className="mb-1 h-1 w-5 rounded-full bg-white/15" />
          <div className="h-1 w-3 rounded-full bg-white/10" />
        </div>
        <div className="flex-1 p-1.5" style={{ background: preview.content }}>
          <div className="mb-1.5 h-1 w-2/3 rounded-full" style={{ background: preview.raised }} />
          <div className="flex h-3 items-center gap-1 rounded-sm px-1" style={{ background: preview.accentSoft }}>
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: preview.accent }} />
            <span className="h-1 w-1/2 rounded-full" style={{ background: preview.accent }} />
          </div>
          <div className="mt-1 h-1 w-1/2 rounded-full" style={{ background: preview.hover }} />
        </div>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5 px-0.5">
        <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: preview.accent }} />
        <span className={`truncate text-[11px] font-semibold ${selected ? "text-[var(--accent)]" : "text-[var(--text-2)]"}`}>{item.label}</span>
      </div>
      <div className="mt-0.5 truncate px-0.5 text-[10.2px] text-[var(--text-2)]">{item.description}</div>
    </button>
  );
}
