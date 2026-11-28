import { useMemo, useState } from "react";
import { ExternalLink, Pause, Play, RefreshCw, Scale3d } from "lucide-react";
import { api, type GvpRef, type K8sObject } from "../lib/api";
import { clusterLabel } from "../lib/format";
import { deploymentRolloutState } from "../lib/workload";
import { RES } from "../data/registry";
import { useWatch } from "../data/watch";
import { toast, useApp, type ObjRef } from "../store/app";
import { Btn, Pill, Spinner } from "../ui/prims";
import { confirmRestart, targetLabel, useDialogs } from "./actions";

interface Rollout {
  ref: ObjRef;
  object: K8sObject;
  kind: "Deployment" | "StatefulSet" | "DaemonSet";
  desired: number;
  updated: number;
  ready: number;
  available: number;
  paused: boolean;
  status: "Ready" | "Progressing" | "Paused" | "Failed" | "Idle";
  detail?: string;
}

export function RolloutPage() {
  const active = useApp((s) => s.active);
  const namespaces = useApp((s) => s.namespaces);
  const search = useApp((s) => s.search.trim().toLowerCase());
  const aliases = useApp((s) => s.clusterAliases);
  const [filter, setFilter] = useState<"all" | "active" | "failed">("all");
  const deployments = useWatch(active, RES.deployments.gvp, namespaces);
  const statefulsets = useWatch(active, RES.statefulsets.gvp, namespaces);
  const daemonsets = useWatch(active, RES.daemonsets.gvp, namespaces);

  const rows = useMemo(() => [
    ...deployments.items.map((object) => rolloutOf(object, RES.deployments.gvp, "Deployment")),
    ...statefulsets.items.map((object) => rolloutOf(object, RES.statefulsets.gvp, "StatefulSet")),
    ...daemonsets.items.map((object) => rolloutOf(object, RES.daemonsets.gvp, "DaemonSet")),
  ].sort((a, b) => rank(a.status) - rank(b.status) || a.ref.name.localeCompare(b.ref.name)), [deployments.items, statefulsets.items, daemonsets.items]);

  const shown = rows.filter((row) => {
    if (filter === "failed" && row.status !== "Failed") return false;
    if (filter === "active" && !["Progressing", "Paused"].includes(row.status)) return false;
    return !search || `${row.ref.name} ${row.ref.ns ?? ""} ${row.kind} ${row.status} ${row.detail ?? ""}`.toLowerCase().includes(search);
  });
  const progressing = rows.filter((row) => row.status === "Progressing").length;
  const failed = rows.filter((row) => row.status === "Failed").length;
  const errors = [...deployments.errors, ...statefulsets.errors, ...daemonsets.errors];
  const ready = deployments.ready && statefulsets.ready && daemonsets.ready;

  return (
    <div className="h-full overflow-y-auto px-5 py-4">
      <div className="mb-4">
        <h1 className="text-[15px] font-semibold">Rollouts</h1>
        <p className="mt-1 text-[12px] text-[var(--text-3)]">Состояние обновлений Deployments, StatefulSets и DaemonSets в реальном времени. Restart добавляет стандартную annotation Kubernetes.</p>
      </div>
      {errors.length > 0 && <div className="mb-3 text-[12px] text-[var(--yellow)]">Данные о rollout неполные: {errors.map((e) => `${e.ctx}: ${e.error}`).join(" · ")}</div>}
      <div className="mb-3 flex items-center gap-1.5">
        {(["all", "active", "failed"] as const).map((value) => <button key={value} onClick={() => setFilter(value)} className={`h-7 rounded-md px-2.5 text-[12px] ${filter === value ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]" : "text-[var(--text-2)] hover:bg-[var(--bg-hover)]"}`}>{value === "all" ? `Все · ${rows.length}` : value === "active" ? `В процессе · ${progressing}` : `Failed · ${failed}`}</button>)}
      </div>
      <div className="overflow-x-auto rounded-[10px] hairline bg-[var(--panel-bg)]">
        <div className="grid min-w-[850px] grid-cols-[minmax(220px,1fr)_110px_160px_110px_250px] gap-3 border-b border-[var(--border-subtle)] px-3.5 py-2 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-2)]"><span>Resource</span><span>Status</span><span>Progress</span><span>Updated</span><span className="text-right">Actions</span></div>
        {!ready && !errors.length && rows.length === 0 && <div className="flex h-28 items-center justify-center"><Spinner /></div>}
        {ready && shown.length === 0 && <div className="px-4 py-10 text-center text-[12px] text-[var(--text-3)]">Rollout по выбранным фильтрам не найдены.</div>}
        {shown.map((row) => {
          const pct = row.desired > 0 ? Math.min(100, (row.ready / row.desired) * 100) : 100;
          return (
            <div key={`${row.ref.ctx}:${row.kind}:${row.ref.ns}:${row.ref.name}`} className="grid min-w-[850px] grid-cols-[minmax(220px,1fr)_110px_160px_110px_250px] items-center gap-3 border-b border-[var(--border-subtle)] px-3.5 py-2.5 last:border-0 hover:bg-[var(--bg-hover)]">
              <button onClick={() => useApp.getState().openObject(row.ref)} className="min-w-0 text-left"><span className="block truncate text-[12.5px] font-medium">{row.ref.name}</span><span className="mt-0.5 block truncate text-[10.5px] text-[var(--text-3)]">{row.kind} · {row.ref.ns} · {clusterLabel(aliases, row.ref.ctx)}</span></button>
              <Pill tone={tone(row.status)}>{row.status}</Pill>
              <div><div className="mb-1 flex justify-between text-[10.5px] text-[var(--text-3)]"><span>{row.ready}/{row.desired} ready</span><span>{Math.round(pct)}%</span></div><div className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-active)]"><div className="h-full rounded-full" style={{ width: `${pct}%`, background: row.status === "Failed" ? "var(--red)" : row.status === "Ready" ? "var(--green)" : "var(--yellow)" }} /></div></div>
              <span className="text-[11.5px] tabular-nums text-[var(--text-2)]">{row.updated}/{row.desired}</span>
              <div className="flex justify-end gap-1.5">
                {(row.kind === "Deployment" || row.kind === "StatefulSet") && <Btn className="px-2" title="Scale" onClick={() => useDialogs.getState().setScale({ ref: row.ref, current: row.desired })}><Scale3d size={12} />Scale</Btn>}
                {row.kind === "Deployment" && <Btn className="px-2" title={row.paused ? "Resume rollout" : "Pause rollout"} onClick={() => togglePause(row)}>{row.paused ? <Play size={12} /> : <Pause size={12} />}{row.paused ? "Resume" : "Pause"}</Btn>}
                <Btn className="px-2" title="Rollout restart" onClick={() => restart(row)}><RefreshCw size={12} />Restart</Btn>
                <button title="Открыть карточку" onClick={() => useApp.getState().openObject(row.ref)} className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"><ExternalLink size={12} /></button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function rolloutOf(object: K8sObject, gvp: GvpRef, kind: Rollout["kind"]): Rollout {
  const ctx = (object as any).__ctx ?? "";
  const desired = kind === "DaemonSet" ? (object.status?.desiredNumberScheduled ?? 0) : (object.spec?.replicas ?? 0);
  const updated = kind === "DaemonSet" ? (object.status?.updatedNumberScheduled ?? 0) : (object.status?.updatedReplicas ?? 0);
  const ready = kind === "DaemonSet" ? (object.status?.numberReady ?? 0) : (object.status?.readyReplicas ?? 0);
  const available = kind === "DaemonSet" ? (object.status?.numberAvailable ?? 0) : (object.status?.availableReplicas ?? ready);
  const paused = kind === "Deployment" && !!object.spec?.paused;
  const badCondition = (object.status?.conditions ?? []).find((condition: any) => (condition.type === "Progressing" && condition.status === "False") || (condition.type === "Available" && condition.status === "False" && condition.reason === "ProgressDeadlineExceeded"));
  const observed = object.status?.observedGeneration ?? 0;
  const generation = (object.metadata as any).generation ?? observed;
  let status: Rollout["status"] = desired === 0 ? "Idle" : ready >= desired && updated >= desired && available >= desired && observed >= generation ? "Ready" : "Progressing";
  if (paused) status = "Paused";
  if (badCondition?.reason === "ProgressDeadlineExceeded") status = "Failed";
  if (kind === "Deployment") status = ({ paused: "Paused", failed: "Failed", idle: "Idle", ready: "Ready", progressing: "Progressing" } as const)[deploymentRolloutState(object)];
  return { object, kind, desired, updated, ready, available, paused, status, detail: badCondition?.message, ref: { ctx, gvp, name: object.metadata.name, ns: object.metadata.namespace } };
}

function restart(row: Rollout) {
  confirmRestart({ ...row.ref, uid: row.object.metadata.uid }, row.kind);
}

function togglePause(row: Rollout) {
  const resume = row.paused;
  useDialogs.getState().setConfirm({
    title: `${resume ? "Resume" : "Pause"} ${row.ref.name}`,
    confirmLabel: resume ? "Resume" : "Pause",
    message: resume
      ? `Выполнить resume для rollout Deployment ${targetLabel(row.ref)}? Отложенные изменения template начнут применяться.`
      : `Выполнить pause для rollout Deployment ${targetLabel(row.ref)}? Изменения template не будут применяться до Resume.`,
    run: async () => {
      const original = await api.get(row.ref.ctx, row.ref.gvp, row.ref.name, row.ref.ns, true);
      if (row.object.metadata.uid && original.metadata.uid !== row.object.metadata.uid) {
        throw new Error("Deployment был пересоздан. Обновите страницу, прежде чем продолжить.");
      }
      const next = structuredClone(original);
      next.spec = { ...(next.spec ?? {}), paused: !resume };
      await api.edit(row.ref.ctx, original, next);
      toast("ok", resume ? `Resume выполнен: ${row.ref.name}` : `Pause выполнен: ${row.ref.name}`);
    },
  });
}

function rank(status: Rollout["status"]) { return status === "Failed" ? 0 : status === "Progressing" ? 1 : status === "Paused" ? 2 : status === "Ready" ? 3 : 4; }
function tone(status: Rollout["status"]) { return status === "Failed" ? "red" : status === "Progressing" ? "yellow" : status === "Paused" || status === "Idle" ? "gray" : "green"; }
