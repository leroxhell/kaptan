import { writeClipboardText } from "../lib/clipboard";
import { useDrafts } from "../store/drafts";
import { Cable, Copy, ExternalLink, MessageCircle, Play, RefreshCw, SquareTerminal, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { clusterColor, clusterLabel } from "../lib/format";
import { forgetPortForwardScheme, openPortForward, portForwardUrl, rememberPortForwardScheme } from "../lib/portForward";
import { frontOrNewTerminal, toast, useApp, type PortForwardProfile } from "../store/app";
import { Btn, Dropdown, Spinner } from "../ui/prims";
import { useAiPanel } from "../store/aiPanel";
import { DrainQueueIndicator } from "./DrainBatchDialog";

export function StatusBar() {
  const aiOpen = useAiPanel((s) => s.open);
  const openAiChat = useAiPanel((s) => s.openChat);
  const closeAiChat = useAiPanel((s) => s.close);
  const aiBusy = useAiPanel((s) => s.busy);
  const draftCount = useDrafts((s) => Object.keys(s.drafts).length);
  const active = useApp((s) => s.active);
  const clusterInfo = useApp((s) => s.clusterInfo);
  const credentialWarning = Object.values(clusterInfo).some((info) => info.credentialWarning);
  const pfs = useApp((s) => s.portForwards);
  const setPortForwards = useApp((s) => s.setPortForwards);
  const profiles = useApp((s) => s.portForwardProfiles);
  const deleteProfile = useApp((s) => s.deletePortForwardProfile);
  const dockOpen = useApp((s) => s.dockOpen);
  const dockCount = useApp((s) => s.dock.length);
  const aliases = useApp((s) => s.clusterAliases);
  const [pfOpen, setPfOpen] = useState(false);
  const pfRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const r = await api.pfList();
        if (!stop) setPortForwards(r.portforwards);
      } catch {
      }
    };
    tick();
    const t = setInterval(tick, 5000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [setPortForwards]);

  const startProfile = async (profile: PortForwardProfile, openAfter = false) => {
    const current = useApp.getState().portForwards;
    const existing = current.find((forward) =>
      forward.ctx === profile.ctx && forward.ns === profile.ns && forward.kind === profile.kind &&
      forward.name === profile.resource && (forward.requested_port ?? forward.remote_port) === profile.remotePort,
    );
    try {
      const result = existing ?? await api.pfStart(profile.ctx, {
        kind: profile.kind,
        name: profile.resource,
        ns: profile.ns,
        remote_port: profile.remotePort,
        local_port: profile.localPort,
      });
      rememberPortForwardScheme(result.id, profile.scheme);
      useApp.getState().setPortForwards([...current.filter((item) => item.id !== result.id), result]);
      toast(existing ? "info" : "ok", existing ? `Port forward уже активен: ${profile.name}` : `Port forward запущен: ${profile.name}`, portForwardUrl(result, profile.scheme));
      if (openAfter) await openPortForward(result, profile.scheme);
    } catch (error: any) {
      toast("err", `Port forward не выполнен: ${profile.name}`, error?.message);
    }
  };

  const restoreAll = async () => {
    for (const profile of profiles) await startProfile(profile);
    void api.pfList().then((result) => setPortForwards(result.portforwards)).catch(() => undefined);
  };

  return (
    <div className="flex h-[26px] shrink-0 items-center gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-content)] px-3 text-[11.5px] text-[var(--text-3)]">
      {draftCount > 0 && <button className="shrink-0 text-[var(--yellow)]" onClick={() => useDrafts.getState().showList(true)}>Черновики YAML: {draftCount}</button>}
      {credentialWarning && <span className="text-[var(--yellow)]" title="Не удалось сохранить обновлённые учётные данные в kubeconfig. Проверьте права на файл, прежде чем перезапускать приложение.">Учётные данные не сохранены</span>}
      <div className="flex items-center gap-2.5 overflow-hidden">
        {active.map((ctx) => {
          const info = clusterInfo[ctx];
          return (
            <span key={ctx} className="flex items-center gap-1.5 shrink-0" title={info?.error ?? info?.version ?? ""}>
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ background: info?.ok === false ? "var(--red)" : info?.ok ? "var(--green)" : "var(--text-3)" }}
              />
              <span style={{ color: clusterColor(aliases, ctx) }}>{clusterLabel(aliases, ctx)}</span>
              {info?.version && <span className="text-[var(--text-3)]">{info.version}</span>}
            </span>
          );
        })}
      </div>
      <div className="flex-1" />
      <button type="button" onClick={aiOpen ? closeAiChat : openAiChat} aria-controls="ai-assistant-panel" aria-expanded={aiOpen} title={aiBusy && !aiOpen ? "AI готовит ответ · открыть чат" : aiOpen ? "Свернуть AI-чат" : "Открыть AI-ассистента · только чтение"} className={`flex h-[20px] shrink-0 items-center gap-1.5 rounded px-1.5 text-[var(--accent)] transition-colors ${aiOpen ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--accent-soft)]"}`}>
        {aiBusy && !aiOpen ? <Spinner size={11} /> : <MessageCircle size={12} />} AI-чат
      </button>
      <button
        onClick={() => {
          const s = useApp.getState();
          if (s.dockOpen && s.dock.length) s.setDockOpen(false);
          else frontOrNewTerminal();
        }}
        title="Терминал кластера (Ctrl+`)"
        className={`flex items-center gap-1.5 rounded px-1.5 h-[20px] transition-colors ${dockOpen ? "text-[var(--accent)] bg-[var(--accent-soft)]" : "hover:text-[var(--text-2)]"}`}
      >
        <SquareTerminal size={11} />
        {dockCount > 1 ? `Терминал · ${dockCount}` : "Терминал"}
      </button>
      <button
        ref={pfRef}
        onClick={() => setPfOpen((o) => !o)}
        className={`flex items-center gap-1.5 rounded px-1.5 h-[20px] transition-colors ${pfs.length ? "text-[var(--accent)] bg-[var(--accent-soft)]" : "hover:text-[var(--text-2)]"}`}
      >
        <Cable size={11} />
        Port forward: {pfs.length}{profiles.length ? ` · сохранено: ${profiles.length}` : ""}
      </button>
      <Dropdown open={pfOpen} onClose={() => setPfOpen(false)} anchor={pfRef} align="right" width={370}>
        <div className="flex items-center justify-between px-3 pt-1.5 pb-1">
          <span className="text-[11.5px] font-semibold text-[var(--text-2)]">Активные port forward</span>
          {profiles.length > 0 && <Btn className="h-6 px-2 text-[10.5px]" onClick={() => void restoreAll()}><RefreshCw size={11} />Восстановить сохранённые</Btn>}
        </div>
        {pfs.length === 0 && <div className="px-3 py-2 text-[12px] text-[var(--text-3)]">Нет активных</div>}
        {pfs.map((pf) => (
          <div key={pf.id} className="flex items-center gap-2 px-3 py-1.5 hover:bg-[var(--bg-hover)]">
            <div className="flex-1 min-w-0">
              <div className="text-[12px] truncate">
                {pf.ns}/{pf.name}
                <span className="text-[var(--text-3)]"> · {pf.kind}</span>
              </div>
              <button
                className="flex max-w-full items-center gap-1 text-[11.5px] text-[var(--accent)] hover:underline"
                title={`Открыть ${portForwardUrl(pf)}`}
                onClick={() => void openPortForward(pf).catch((error: any) => toast("err", "Не удалось открыть браузер", error?.message))}
              >
                <span className="truncate">{portForwardUrl(pf)}</span>
                <ExternalLink size={11} className="shrink-0" />
                <span className="shrink-0 text-[var(--text-3)]">→ :{pf.requested_port ?? pf.remote_port}</span>
                {pf.last_error && <span className="text-[var(--red)]" title={pf.last_error}>Ошибка подключения</span>}
              </button>
            </div>
            <button
              className="text-[var(--text-3)] hover:text-[var(--text)]"
              title="Копировать URL" aria-label="Копировать URL"
              onClick={async () => {
                const url = portForwardUrl(pf);
                try {
                  await writeClipboardText(url);
                  toast("ok", "URL скопирован", url);
                } catch (error: any) {
                  toast("err", "Не удалось скопировать URL", error?.message);
                }
              }}
            >
              <Copy size={13} />
            </button>
            <button
              className="text-[var(--text-3)] hover:text-[var(--red)]"
              title="Остановить" aria-label="Остановить"
              onClick={async () => {
                await api.pfStop(pf.id);
                forgetPortForwardScheme(pf.id);
                const r = await api.pfList();
                useApp.getState().setPortForwards(r.portforwards);
                toast("info", `Port forward остановлен: :${pf.local_port}`);
              }}
            >
              <X size={13} />
            </button>
          </div>
        ))}
        {profiles.length > 0 && (
          <>
            <div className="my-1 h-px bg-[var(--border-subtle)]" />
            <div className="px-3 pt-1 pb-1 text-[11.5px] font-semibold text-[var(--text-2)]">Сохранённые профили</div>
            {profiles.map((profile) => {
              const running = pfs.some((forward) => forward.ctx === profile.ctx && forward.ns === profile.ns && forward.kind === profile.kind && forward.name === profile.resource && (forward.requested_port ?? forward.remote_port) === profile.remotePort);
              return (
                <div key={profile.id} className="flex items-center gap-2 px-3 py-1.5 hover:bg-[var(--bg-hover)]">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: running ? "var(--green)" : "var(--text-3)" }} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px]">{profile.name}</div>
                    <div className="truncate text-[10.8px] text-[var(--text-3)]">{profile.ctx} · {profile.localPort ? `:${profile.localPort}` : "авто"} → :{profile.remotePort}</div>
                  </div>
                  <button title={running ? "Уже активен" : "Запустить"} disabled={running} onClick={() => void startProfile(profile)} className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)] disabled:opacity-35"><Play size={12} /></button>
                  <button title="Запустить и открыть" onClick={() => void startProfile(profile, true)} className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"><ExternalLink size={12} /></button>
                  <button title="Удалить сохранённый профиль" onClick={() => deleteProfile(profile.id)} className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--red-soft)] hover:text-[var(--red)]"><Trash2 size={12} /></button>
                </div>
              );
            })}
          </>
        )}
      </Dropdown>
      <DrainQueueIndicator />
    </div>
  );
}
