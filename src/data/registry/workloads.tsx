import type { K8sObject } from "../../lib/api";
import { ageOf, duration, fmtBytes, fmtCpu } from "../../lib/format";
import { podReadyCount, podStatus, type Tone } from "../../lib/podstatus";
import { deploymentRolloutState } from "../../lib/workload";
import { ContainerSquares } from "../../ui/ContainerSquares";
import { PodOwnerCell } from "../../ui/PodOwnerCell";
import { podOwnerKey } from "../../lib/podOwner";
import { colAge, colName, colNs, g, podMetricCell, readyFrac, statusPill } from "./columns";
import type { ResDef } from "./types";

function runMs(o: K8sObject): number | null {
  const start = o.status?.startTime ? new Date(o.status.startTime).getTime() : NaN;
  if (!Number.isFinite(start) || start <= 0) return null;
  const done = o.status?.completionTime ? new Date(o.status.completionTime).getTime() : NaN;
  return Math.max(0, (Number.isFinite(done) ? done : Date.now()) - start);
}

function deployStatus(o: K8sObject): { text: string; tone: Tone } {
  switch (deploymentRolloutState(o)) {
    case "paused": return { text: "Paused", tone: "gray" };
    case "failed": return { text: "Failed", tone: "red" };
    case "idle": return { text: "Scaled to 0", tone: "gray" };
    case "ready": return { text: "Available", tone: "green" };
    default: return { text: "Progressing", tone: "yellow" };
  }
}

function jobStatus(o: K8sObject): { text: string; tone: Tone } {
  const conds: any[] = o.status?.conditions ?? [];
  if (conds.some((c) => c.type === "Complete" && c.status === "True")) return { text: "Complete", tone: "blue" };
  if (conds.some((c) => c.type === "Failed" && c.status === "True")) return { text: "Failed", tone: "red" };
  if (o.spec?.suspend) return { text: "Suspended", tone: "gray" };
  if ((o.status?.active ?? 0) > 0) return { text: "Running", tone: "green" };
  return { text: "Pending", tone: "yellow" };
}

export const WORKLOADS: ResDef[] = [
  {
    key: "pods",
    title: "Pods",
    gvp: g("", "v1", "pods", "Pod"),
    searchText: (o) =>
      (o.spec?.containers ?? []).map((c: any) => c.image).join(" ") + " " + (o.spec?.nodeName ?? ""),
    cols: [
      colName,
      colNs,
      {
        id: "containers",
        title: "Containers",
        width: "108px",
        sort: (o) => podReadyCount(o).ready,
        render: (o) => <ContainerSquares pod={o} />,
      },
      {
        id: "status",
        title: "Status",
        width: "150px",
        sort: (o) => podStatus(o).text,
        render: (o) => {
          const s = podStatus(o);
          return statusPill(s.text, s.tone);
        },
      },
      {
        id: "restarts",
        title: "Restarts",
        width: "72px",
        sort: (o) => podReadyCount(o).restarts,
        render: (o) => {
          const r = podReadyCount(o).restarts;
          return <span className={r > 0 ? "text-[var(--yellow)] tabular-nums" : "text-[var(--text-2)] tabular-nums"}>{r}</span>;
        },
      },
      { id: "cpu", title: "CPU", width: "70px", ...podMetricCell("cpu", fmtCpu) },
      { id: "mem", title: "Memory", width: "80px", ...podMetricCell("mem", fmtBytes) },
      {
        id: "owner",
        title: "Controlled By",
        width: "180px",
        sort: (o) => podOwnerKey(o) ?? "",
        render: (o) => <PodOwnerCell pod={o} />,
      },
      {
        id: "node",
        title: "Node",
        width: "120px",
        sort: (o) => o.spec?.nodeName ?? "",
        render: (o) => <span className="text-[var(--text-3)] truncate">{o.spec?.nodeName}</span>,
      },
      colAge,
    ],
  },
  {
    key: "deployments",
    title: "Deployments",
    gvp: g("apps", "v1", "deployments", "Deployment"),
    searchText: (o) => (o.spec?.template?.spec?.containers ?? []).map((c: any) => c.image).join(" "),
    cols: [
      colName,
      colNs,
      {
        id: "ready",
        title: "Ready",
        width: "70px",
        sort: (o) => o.status?.readyReplicas ?? 0,
        render: (o) => readyFrac(o.status?.readyReplicas ?? 0, o.spec?.replicas ?? 0),
      },
      {
        id: "uptodate",
        title: "Up-to-date",
        width: "80px",
        sort: (o) => o.status?.updatedReplicas ?? 0,
        render: (o) => <span className="text-[var(--text-2)] tabular-nums">{o.status?.updatedReplicas ?? 0}</span>,
      },
      {
        id: "available",
        title: "Available",
        width: "76px",
        sort: (o) => o.status?.availableReplicas ?? 0,
        render: (o) => <span className="text-[var(--text-2)] tabular-nums">{o.status?.availableReplicas ?? 0}</span>,
      },
      {
        id: "status",
        title: "Status",
        width: "110px",
        sort: (o) => deployStatus(o).text,
        render: (o) => {
          const s = deployStatus(o);
          return statusPill(s.text, s.tone);
        },
      },
      colAge,
    ],
  },
  {
    key: "statefulsets",
    title: "StatefulSets",
    gvp: g("apps", "v1", "statefulsets", "StatefulSet"),
    cols: [
      colName,
      colNs,
      {
        id: "ready",
        title: "Ready",
        width: "70px",
        sort: (o) => o.status?.readyReplicas ?? 0,
        render: (o) => readyFrac(o.status?.readyReplicas ?? 0, o.spec?.replicas ?? 0),
      },
      colAge,
    ],
  },
  {
    key: "daemonsets",
    title: "DaemonSets",
    gvp: g("apps", "v1", "daemonsets", "DaemonSet"),
    cols: [
      colName,
      colNs,
      {
        id: "desired",
        title: "Desired",
        width: "64px",
        sort: (o) => o.status?.desiredNumberScheduled ?? 0,
        render: (o) => <span className="tabular-nums text-[var(--text-2)]">{o.status?.desiredNumberScheduled ?? 0}</span>,
      },
      {
        id: "ready",
        title: "Ready",
        width: "64px",
        sort: (o) => o.status?.numberReady ?? 0,
        render: (o) => readyFrac(o.status?.numberReady ?? 0, o.status?.desiredNumberScheduled ?? 0),
      },
      {
        id: "available",
        title: "Available",
        width: "76px",
        sort: (o) => o.status?.numberAvailable ?? 0,
        render: (o) => <span className="tabular-nums text-[var(--text-2)]">{o.status?.numberAvailable ?? 0}</span>,
      },
      colAge,
    ],
  },
  {
    key: "replicasets",
    title: "ReplicaSets",
    gvp: g("apps", "v1", "replicasets", "ReplicaSet"),
    cols: [
      colName,
      colNs,
      {
        id: "desired",
        title: "Desired",
        width: "64px",
        sort: (o) => o.spec?.replicas ?? 0,
        render: (o) => <span className="tabular-nums text-[var(--text-2)]">{o.spec?.replicas ?? 0}</span>,
      },
      {
        id: "ready",
        title: "Ready",
        width: "64px",
        sort: (o) => o.status?.readyReplicas ?? 0,
        render: (o) => readyFrac(o.status?.readyReplicas ?? 0, o.spec?.replicas ?? 0, (o.spec?.replicas ?? 0) === 0 ? "green" : undefined),
      },
      colAge,
    ],
  },
  {
    key: "jobs",
    title: "Jobs",
    gvp: g("batch", "v1", "jobs", "Job"),
    cols: [
      colName,
      colNs,
      {
        id: "completions",
        title: "Completions",
        width: "90px",
        sort: (o) => o.status?.succeeded ?? 0,
        render: (o) => readyFrac(o.status?.succeeded ?? 0, o.spec?.completions ?? 1, (o.status?.succeeded ?? 0) >= (o.spec?.completions ?? 1) ? "green" : undefined),
      },
      {
        id: "status",
        title: "Status",
        width: "110px",
        sort: (o) => jobStatus(o).text,
        render: (o) => {
          const s = jobStatus(o);
          return statusPill(s.text, s.tone);
        },
      },
      {
        id: "duration",
        title: "Duration",
        width: "84px",
        sort: (o) => runMs(o) ?? -1,
        render: (o) => {
          const ms = runMs(o);
          if (ms === null) return <span className="text-[var(--text-3)]">—</span>;
          return <span className="text-[var(--text-2)] tabular-nums">{duration(ms)}</span>;
        },
      },
      colAge,
    ],
  },
  {
    key: "cronjobs",
    title: "CronJobs",
    gvp: g("batch", "v1", "cronjobs", "CronJob"),
    cols: [
      colName,
      colNs,
      {
        id: "schedule",
        title: "Schedule",
        width: "110px",
        sort: (o) => o.spec?.schedule ?? "",
        render: (o) => <span className="mono text-[12px] text-[var(--text-2)]">{o.spec?.schedule}</span>,
      },
      {
        id: "suspend",
        title: "Suspend",
        width: "76px",
        sort: (o) => (o.spec?.suspend ? 1 : 0),
        render: (o) => (o.spec?.suspend ? statusPill("Suspended", "gray") : <span className="text-[var(--text-2)]">Active</span>),
      },
      {
        id: "active",
        title: "Active",
        width: "60px",
        sort: (o) => (o.status?.active ?? []).length,
        render: (o) => <span className="tabular-nums text-[var(--text-2)]">{(o.status?.active ?? []).length}</span>,
      },
      {
        id: "lastrun",
        title: "Last Schedule",
        width: "100px",
        sort: (o) => o.status?.lastScheduleTime ?? "",
        render: (o) => <span className="text-[var(--text-2)] tabular-nums">{o.status?.lastScheduleTime ? ageOf(o.status.lastScheduleTime) + " ago" : "—"}</span>,
      },
      colAge,
    ],
  },
];
