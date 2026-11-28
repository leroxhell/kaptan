import { FileKey2, Info, LayoutList, MessageCircle, Palette, Ship, Sparkles, SquareTerminal, type LucideIcon } from "lucide-react";
import { PanelTitle } from "../../../ui/panel";
import { ReadOnlyBadge } from "../../../ui/ReadOnlyBadge";
import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { useApp, type SettingsSection } from "../../../store/app";
import { useAiSettings } from "../../../store/aiSettings";
import { Btn, Modal } from "../../../ui/prims";
import { useHelmCli } from "../../../data/queries";
import { APP_VERSION } from "../../../lib/releaseNotes";
import { AppAppearanceSection } from "./AppAppearanceSection";
import { ListsSection } from "./ListsSection";
import { ConsoleAppearanceSection, type ConsoleSection } from "./ConsoleAppearanceSection";
import { AiConnectionForm } from "../../AiConnectionForm";

const SECTIONS: { id: SettingsSection; label: string; icon: LucideIcon }[] = [
  { id: "appearance", label: "Внешний вид", icon: Palette },
  { id: "lists", label: "Списки ресурсов", icon: LayoutList },
  { id: "console", label: "Logs и терминал", icon: SquareTerminal },
  { id: "ai", label: "AI-ассистент", icon: MessageCircle },
  { id: "clusters", label: "Кластеры и Helm", icon: FileKey2 },
  { id: "about", label: "О Kaptan", icon: Info },
];

const CARD = "rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)]";

export function SettingsDialog() {
  const open = useApp((s) => s.settingsOpen);
  const setOpen = useApp((s) => s.setSettingsOpen);
  const section = useApp((s) => s.settingsSection);
  const setSection = useApp((s) => s.setSettingsSection);
  const contexts = useApp((s) => s.contexts);
  const appContextCount = contexts.filter((context) => context.source === "app").length;
  const aiConfigured = !!useAiSettings((s) => s.settings.model);
  const helmCli = useHelmCli();
  const [consoleSection, setConsoleSection] = useState<ConsoleSection>("logs");

  const [version, setVersion] = useState(APP_VERSION);
  const setWhatsNewOpen = useApp((s) => s.setWhatsNewOpen);

  useEffect(() => {
    if (!open) return;
    void getVersion().then(setVersion).catch(() => undefined);
  }, [open]);

  if (!open) return null;
  const close = () => setOpen(false);

  return (
    <Modal
      open
      onClose={close}
      title="Настройки"
      width={1000}
      tall
      initialFocus="panel"
      footer={
        <>
          <span className="flex-1 text-[11px] text-[var(--text-3)]">Изменения применяются сразу</span>
          <Btn variant="primary" onClick={close}>Готово</Btn>
        </>
      }
    >
      <div className="flex gap-4" style={{ height: "calc(90vh - 128px)", minHeight: 320 }}>
        <nav aria-label="Разделы настроек" className="flex w-[176px] shrink-0 flex-col gap-0.5">
          {SECTIONS.map(({ id, label, icon: Icon }) => {
            const active = id === section;
            const note = id === "ai" && !aiConfigured ? "не настроен" : undefined;
            return (
              <button
                key={id}
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => setSection(id)}
                className={`flex shrink-0 items-center gap-2 rounded-md px-2.5 text-[12.5px] font-medium transition-colors ${
                  note ? " h-[38px]" : " h-8"
                } ${active ? "bg-[var(--accent-soft)] text-[var(--accent)]" : "text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"}`}
              >
                <Icon size={14} className="shrink-0" />
                <span className="min-w-0 flex-1 text-left">
                  <span className="block truncate">{label}</span>
                  {note && <span className="block truncate text-[10.5px] font-normal text-[var(--text-3)]">{note}</span>}
                </span>
              </button>
            );
          })}
        </nav>

        <div className="@container min-w-0 flex-1 overflow-y-auto pr-1">
          {section === "appearance" && <AppAppearanceSection />}
          {section === "lists" && <ListsSection />}
          {section === "console" && <ConsoleAppearanceSection section={consoleSection} onSectionChange={setConsoleSection} />}

          {section === "ai" && (
            <section className={CARD}>
              <div className="border-b border-[var(--border-subtle)] px-3 py-2.5">
                <PanelTitle icon={MessageCircle} trailing={<ReadOnlyBadge />}>AI-ассистент</PanelTitle>
                <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-2)]">
                  Подключите OpenAI-совместимую модель, чтобы разбирать YAML, Events и Logs в выбранных context. Чат открывается кнопкой «AI-чат» в нижней панели, рядом с терминалом.
                </p>
              </div>
              <div className="p-3 text-[12px]">
                <AiConnectionForm />
              </div>
            </section>
          )}

          {section === "clusters" && (
            <div className="grid grid-cols-1 gap-4 @md:grid-cols-2">
              <section className={CARD}>
                <div className="border-b border-[var(--border-subtle)] px-3 py-2.5"><PanelTitle icon={FileKey2}>Kubeconfig</PanelTitle></div>
                <div className="space-y-2 p-3 text-[12px] leading-relaxed text-[var(--text-2)]">
                  <p>Найдено context: {contexts.length}{appContextCount > 0 ? `, из них только в Kaptan: ${appContextCount}` : ""}. Источники: <span className="mono">~/.kube</span>, <span className="mono">KUBECONFIG</span> и собственное хранилище Kaptan.</p>
                  <p>Добавить kubeconfig только для Kaptan, переименовать или убрать кластер можно в списке кластеров слева.</p>
                </div>
              </section>
              <section className={CARD}>
                <div className="border-b border-[var(--border-subtle)] px-3 py-2.5"><PanelTitle icon={Ship}>Helm CLI</PanelTitle></div>
                <div className="p-3 text-[12px] leading-relaxed text-[var(--text-2)]">
                  {helmCli.data?.available ? (
                    <>Найден: <span className="mono">{helmCli.data.path}</span> — Rollback, Uninstall и Upgrade доступны.</>
                  ) : (
                    "Не найден — Rollback, Uninstall и Upgrade недоступны. Просмотр release работает и без него."
                  )}
                </div>
              </section>
            </div>
          )}

          {section === "about" && (
            <section className={CARD}>
              <div className="border-b border-[var(--border-subtle)] px-3 py-2.5"><PanelTitle icon={Info}>О Kaptan</PanelTitle></div>
              <div className="flex flex-wrap items-center gap-3 p-3 text-[12px] leading-relaxed text-[var(--text-2)]">
                <span className="flex-1">
                  Kaptan {version} <span className="mono text-[var(--text-3)]" title="Сборка">· {typeof __KAPTAN_COMMIT__ === "string" ? __KAPTAN_COMMIT__ : "dev"}</span> — десктопный клиент Kubernetes. Сделан на Tauri, Rust и kube-rs.
                </span>
                <Btn onClick={() => { setOpen(false); setWhatsNewOpen(true); }}>
                  <Sparkles size={12} /> Что нового
                </Btn>
              </div>
            </section>
          )}
        </div>
      </div>
    </Modal>
  );
}
