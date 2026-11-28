import { Bot, Cable, FilePenLine, Gauge, HardDrive, LayoutDashboard, PackageOpen, PanelsTopLeft, PanelTop, Search, Server, Settings2, ShieldCheck, Sparkles, SquareTerminal } from "lucide-react";
import { useApp } from "../../store/app";
import { Btn, Modal } from "../../ui/prims";
import { LATEST_RELEASE_NOTES, type ReleaseHighlightIcon } from "../../lib/releaseNotes";
import { KubernetesIcon } from "../../ui/KubernetesIcon";

const RELEASE_NOTE_ICONS: Record<ReleaseHighlightIcon, typeof Gauge> = {
  performance: Gauge,
  operations: PackageOpen,
  safety: ShieldCheck,
  search: Search,
  workspaces: PanelsTopLeft,
  portforward: Cable,
  terminal: SquareTerminal,
  cards: LayoutDashboard,
  ai: Bot,
  island: PanelTop,
  storage: HardDrive,
  nodes: Server,
  editor: FilePenLine,
  settings: Settings2,
};

export function WhatsNewDialog() {
  const open = useApp((s) => s.whatsNewOpen);
  const setOpen = useApp((s) => s.setWhatsNewOpen);

  if (!open) return null;
  return (
    <Modal
      open
      onClose={() => setOpen(false)}
      label="Что нового"
      title={
        <span className="flex items-center gap-2">
          <Sparkles size={15} className="text-[var(--accent)]" />
          Что нового
        </span>
      }
      width={900}
      tall
      footer={<Btn variant="primary" onClick={() => setOpen(false)}>Продолжить</Btn>}
    >
      <div className="overflow-hidden rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)]">
        <div className="relative overflow-hidden border-b border-[var(--border-subtle)] px-5 py-5">
          <div className="pointer-events-none absolute -right-16 -top-20 h-52 w-52 rounded-full bg-[var(--accent-soft)] blur-2xl" />
          <div className="relative flex items-start gap-4">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)] hairline shadow-sm">
              <KubernetesIcon size={29} />
            </div>
            <div className="min-w-0">
              <div className="mb-1.5 flex items-center gap-2">
                <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-semibold tracking-wide text-[var(--accent)]">
                  ВЕРСИЯ {LATEST_RELEASE_NOTES.version}
                </span>
                <span className="text-[10.5px] text-[var(--text-3)]">Последнее обновление</span>
              </div>
              <h2 className="text-[19px] font-bold tracking-[-0.02em] text-[var(--text)]">
                {LATEST_RELEASE_NOTES.title}
              </h2>
              <p className="mt-1.5 max-w-[560px] text-[12.5px] leading-relaxed text-[var(--text-2)]">
                {LATEST_RELEASE_NOTES.summary}
              </p>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5 p-3">
          {LATEST_RELEASE_NOTES.highlights.map((item) => {
            const Icon = RELEASE_NOTE_ICONS[item.icon];
            return (
              <div
                key={item.title}
                className="rounded-lg border border-[var(--panel-border)] bg-[var(--bg-content)] p-3"
              >
                <div className="flex items-center gap-2">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
                    <Icon size={15} strokeWidth={1.8} />
                  </span>
                  <div className="text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[var(--accent)]">
                    {item.label}
                  </div>
                </div>
                <div className="mt-2 text-[12.5px] font-semibold text-[var(--text)]">{item.title}</div>
                <p className="mt-1 text-[11.2px] leading-[1.55] text-[var(--text-3)]">{item.description}</p>
              </div>
            );
          })}
        </div>
      </div>

      <p className="mt-3 text-center text-[10.8px] text-[var(--text-3)]">
        Окно показывается один раз после обновления. Открыть его снова можно по значку <Sparkles size={11} className="mx-0.5 inline" /> в нижней панели.
      </p>
    </Modal>
  );
}
