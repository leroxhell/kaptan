import { PodDeleteButton } from "../PodDeleteButton";
import { NodeQuickActions } from "../NodeQuickActions";
import { NodePodsTab } from "./NodePanels";
import { writeClipboardText } from "../../lib/clipboard";
import { STORAGE_KINDS } from "../../lib/storage";
import { StorageDiagnostics } from "./StoragePanels";
import { clsx } from "clsx";
import { Copy, MessageCircle, MoreHorizontal, Play, RotateCw, ScrollText, SquareTerminal } from "lucide-react";
import { supportsAiResource } from "../../lib/aiResource";
import { useAiPanel } from "../../store/aiPanel";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiHttpError, api, matchesRequestedObject, objectQueryKey, type K8sObject } from "../../lib/api";
import { RES, resolveRes, type ResDef } from "../../data/registry";
import { pool, useWarm } from "../../data/watch";
import { toast, useApp, type ObjRef } from "../../store/app";
import { clusterLabel } from "../../lib/format";
import { DIAGNOSTIC_KINDS } from "../../lib/diagnostics";
import { Dropdown, IconBtn, Spinner } from "../../ui/prims";
import { RowActions, confirmCronJobTrigger, confirmJobRerun } from "../actions";
import { EventsTab } from "./EventsTab";
import { LogsTab } from "./LogsTab";
import { OverviewTab } from "./OverviewTab";
import { DiagnosticsTab } from "./DiagnosticsTab";
import { REFERENCE_TARGETS } from "../../lib/references";

const YamlTab = lazy(() => import("./YamlTab").then((m) => ({ default: m.YamlTab })));
const UsedByTab = lazy(() => import("./UsedByTab").then((m) => ({ default: m.UsedByTab })));
const FilesTab = lazy(() => import("./FilesTab").then((m) => ({ default: m.FilesTab })));

function TabFallback() {
  return (
    <div className="flex items-center justify-center h-40">
      <Spinner />
    </div>
  );
}

const LOGGABLE = new Set(["Pod", "Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob"]);

export function DetailPage({
  objRef,
  initialTab,
  onTabChange,
  active = true,
}: {
  objRef: ObjRef;
  initialTab?: string;
  onTabChange?: (tab: string) => void;
  active?: boolean;
}) {
  const [tab, setTabState] = useState(initialTab ?? "overview");
  const setTab = (t: string) => {
    setTabState(t);
    onTabChange?.(t);
  };
  const [bumpV, bump] = useState(0);
  const aliases = useApp((s) => s.clusterAliases);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab, objRef.ctx, objRef.gvp.group, objRef.gvp.version, objRef.gvp.plural, objRef.name, objRef.ns]);

  const warm = useWarm(active);
  useEffect(() => {
    if (!warm) return;
    const unsub = pool.subscribe(objRef.ctx, objRef.gvp, () => bump((v) => v + 1), objRef.ns);
    return unsub;
  }, [objRef.ctx, objRef.ns, objRef.gvp.group, objRef.gvp.version, objRef.gvp.plural, warm]);

  const watched = useMemo(() => {
    const e = pool.get(objRef.ctx, objRef.gvp, objRef.ns);
    for (const o of e.items.values()) {
      if (matchesRequestedObject(o, objRef.gvp, objRef.name, objRef.ns)) return o;
    }
    return null;
  }, [objRef, bumpV]);

  const fetched = useQuery({
    queryKey: objectQueryKey(objRef.ctx, objRef.gvp, objRef.name, objRef.ns),
    queryFn: () => api.get(objRef.ctx, objRef.gvp, objRef.name, objRef.ns),
    retry: false,
    enabled: active,
    refetchInterval: active ? 8000 : false,
  });

  const obj = fetched.data ?? watched ?? null;
  const errStatus = fetched.error instanceof ApiHttpError ? fetched.error.status : null;
  const deleted = !fetched.isLoading && errStatus === 404 && !watched;
  const unreachable = !fetched.isLoading && !!fetched.error && errStatus !== 404;

  const res: ResDef = useMemo(() => {
    const existing = Object.values(RES).find(
      (r) =>
        r.gvp.plural === objRef.gvp.plural &&
        r.gvp.group === objRef.gvp.group &&
        r.gvp.version === objRef.gvp.version &&
        r.gvp.kind === objRef.gvp.kind,
    );
    return (
      existing ??
      resolveRes(
        `crd:${objRef.gvp.group}/${objRef.gvp.version}/${objRef.gvp.plural}/${objRef.gvp.kind}/${objRef.gvp.namespaced}`,
      )!
    );
  }, [objRef]);

  const kind = objRef.gvp.kind;
  const tabs = useMemo(() => {
    const t: { id: string; label: string }[] = [{ id: "overview", label: "Overview" }];
    if (DIAGNOSTIC_KINDS.has(kind) || STORAGE_KINDS.has(kind)) t.push({ id: "diagnostics", label: "Диагностика" });
    if (kind === "Node") t.push({ id: "pods", label: "Pods" });
    if (LOGGABLE.has(kind)) t.push({ id: "logs", label: "Logs" });
    if (!objRef.gvp.group && REFERENCE_TARGETS.has(kind)) t.push({ id: "used-by", label: "Используется в" });
    if (kind === "Pod" || kind === "PersistentVolumeClaim") t.push({ id: "files", label: "Файлы" });
    t.push({ id: "yaml", label: "YAML" });
    t.push({ id: "events", label: "Events" });
    return t;
  }, [kind, objRef.gvp.group]);

  const activeTab = tabs.some((t) => t.id === tab) ? tab : "overview";

  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="px-5 pt-3 shrink-0">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[var(--text-3)]">
          <span className="min-w-0 break-all">{clusterLabel(aliases, objRef.ctx)} · <span className="text-[var(--accent)]">{kind}</span></span>
          <button type="button" disabled={!supportsAiResource(objRef.gvp) || !obj?.metadata.uid || deleted} title={!supportsAiResource(objRef.gvp) ? "AI пока не поддерживает этот тип ресурса" : "Прикрепить точный ресурс к чату. Анализ начнётся после отправки вопроса."} onClick={() => { try { useAiPanel.getState().attachResource({ ...objRef, uid: obj?.metadata.uid }); } catch (e) { toast("err", "Не удалось прикрепить ресурс", String(e)); } }} className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[var(--accent)] hover:bg-[var(--accent-soft)] disabled:opacity-40"><MessageCircle size={13} />Разобрать с AI</button>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-2">
          <h1 className="selectable min-w-0 cursor-text truncate text-[17px] font-bold" title={objRef.name}>
            {objRef.ns ? <span>{objRef.ns} / </span> : null}
            {objRef.name}
          </h1>
          <button
            title="Копировать имя ресурса"
            aria-label="Копировать имя ресурса"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
            onClick={() => {
              void writeClipboardText(objRef.name).then(
                () => toast("ok", "Имя ресурса скопировано", objRef.name),
                (error: any) => toast("err", "Не удалось скопировать имя ресурса", error?.message),
              );
            }}
          >
            <Copy size={12} />
          </button>
          {deleted && <span className="text-[11.5px] font-medium text-[var(--red)]">удалён</span>}
          {unreachable && (
            <span
              className="text-[11.5px] font-medium text-[var(--yellow)]"
              title={String((fetched.error as Error)?.message ?? "")}
            >
              {errStatus === 403 ? "нет доступа" : errStatus === 502 ? "некорректный ответ" : "кластер недоступен"}
            </span>
          )}
          {!obj && !deleted && !unreachable && <Spinner size={13} />}
          <div className="flex-1" />
          {kind === "Pod" && (
            <div className="flex shrink-0 items-center gap-1">
              <IconBtn
                disabled={!obj || deleted}
                title="Открыть Logs Pod"
                active={activeTab === "logs"}
                onClick={() => setTab("logs")}
              >
                <ScrollText size={14} />
              </IconBtn>
              <IconBtn
                disabled={!obj || deleted}
                title="Открыть Shell"
                onClick={() => useApp.getState().openShellInDock(objRef, obj?.spec?.containers?.[0]?.name)}
              >
                <SquareTerminal size={14} />
              </IconBtn>
              <PodDeleteButton objRef={{ ...objRef, uid: obj?.metadata.uid }} disabled={!obj || deleted} />
            </div>
          )}
          {kind === "CronJob" && res.gvp.group === "batch" && (
            <IconBtn disabled={!obj || deleted} title="Trigger сейчас: создать Job вне расписания" onClick={() => confirmCronJobTrigger({ ...objRef, uid: obj?.metadata.uid })}>
              <Play size={14} />
            </IconBtn>
          )}
          {kind === "Job" && res.gvp.group === "batch" && (
            <IconBtn disabled={!obj || deleted} title="Запустить заново: новый Job с тем же spec" onClick={() => void confirmJobRerun({ ...objRef, uid: obj?.metadata.uid })}>
              <RotateCw size={14} />
            </IconBtn>
          )}
          {kind === "Node" && (
            <NodeQuickActions
              objRef={objRef}
              node={obj}
              disabled={!fetched.data || deleted || unreachable || !obj?.metadata.uid || !!obj.metadata.deletionTimestamp}
            />
          )}
          <button
            ref={menuRef}
            type="button"
            aria-label="Другие действия с ресурсом"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="Другие действия с ресурсом"
            onClick={() => setMenuOpen((o) => !o)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
          >
            <MoreHorizontal size={15} />
          </button>
          <Dropdown open={menuOpen} onClose={() => setMenuOpen(false)} anchor={menuRef} align="right" width={210}>
            {obj && (
              <div onClick={() => setMenuOpen(false)}>
                <RowActions obj={{ ...obj, __ctx: objRef.ctx } as K8sObject} res={res} hidePodHeaderActions />
              </div>
            )}
          </Dropdown>
        </div>

        <div className="mt-2.5 flex gap-4 overflow-x-auto border-b border-[var(--border-subtle)]">
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={clsx(
                "relative shrink-0 whitespace-nowrap pb-2 text-[12.5px] font-medium transition-colors",
                activeTab === t.id ? "text-[var(--text)]" : "text-[var(--text-3)] hover:text-[var(--text-2)]",
              )}
            >
              {t.label}
              {activeTab === t.id && <span className="absolute inset-x-0 -bottom-px h-[2px] rounded-full bg-[var(--text)]" />}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 min-h-0">
        <Suspense fallback={<TabFallback />}>
          {activeTab === "overview" && <OverviewTab active={active} objRef={objRef} obj={obj} full={!!fetched.data} />}
          {activeTab === "diagnostics" && (STORAGE_KINDS.has(kind) ? <StorageDiagnostics objRef={{ ...objRef, uid: obj?.metadata.uid }} active={active} /> : <DiagnosticsTab objRef={objRef} obj={obj} active={active} onOpenTab={setTab} />)}
          {activeTab === "pods" && <NodePodsTab objRef={objRef} active={active} /> }
          {activeTab === "logs" && <LogsTab objRef={objRef} obj={obj} active={active} />}
          {activeTab === "yaml" && <YamlTab objRef={objRef} />}
          {activeTab === "events" && <EventsTab objRef={objRef} uid={obj?.metadata.uid} active={active} />}
          {activeTab === "used-by" && <UsedByTab objRef={objRef} active={active} />}
          {activeTab === "files" && <FilesTab objRef={objRef} obj={obj} active={active} />}
        </Suspense>
      </div>
    </div>
  );
}
