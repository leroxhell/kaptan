import { colAge, colName, colNs, g } from "./columns";
import type { ResDef } from "./types";

function intOrPct(v: unknown): number {
  if (v == null) return -1;
  const str = String(v);
  const n = parseFloat(str);
  return Number.isFinite(n) ? (str.includes("%") ? 1e6 + n : n) : -1;
}

export const CONFIG_DATA: ResDef[] = [
  {
    key: "configmaps",
    title: "ConfigMaps",
    gvp: g("", "v1", "configmaps", "ConfigMap"),
    cols: [
      colName,
      colNs,
      {
        id: "keys",
        title: "Keys",
        grow: true,
        sort: (o) => Object.keys(o.data ?? {})[0] ?? Object.keys(o.binaryData ?? {})[0] ?? "",
        render: (o) => (
          <span className="text-[var(--text-2)] truncate">{Object.keys(o.data ?? {}).concat(Object.keys(o.binaryData ?? {})).join(", ") || "—"}</span>
        ),
      },
      colAge,
    ],
  },
  {
    key: "secrets",
    title: "Secrets",
    gvp: g("", "v1", "secrets", "Secret"),
    cols: [
      colName,
      colNs,
      {
        id: "type",
        title: "Type",
        width: "220px",
        sort: (o) => o.type ?? "",
        render: (o) => <span className="text-[var(--text-2)] truncate mono text-[12px]">{o.type}</span>,
      },
      {
        id: "keys",
        title: "Keys",
        width: "80px",
        sort: (o) => Object.keys(o.data ?? {}).length,
        render: (o) => <span className="tabular-nums text-[var(--text-2)]">{Object.keys(o.data ?? {}).length}</span>,
      },
      colAge,
    ],
  },
];

export const CONFIG_POLICIES: ResDef[] = [
  {
    key: "hpa",
    title: "Horizontal Pod Autoscalers",
    gvp: g("autoscaling", "v2", "horizontalpodautoscalers", "HorizontalPodAutoscaler"),
    cols: [
      colName,
      colNs,
      {
        id: "target",
        title: "Target",
        grow: true,
        sort: (o) => `${o.spec?.scaleTargetRef?.kind ?? ""}/${o.spec?.scaleTargetRef?.name ?? ""}`,
        render: (o) => (
          <span className="text-[var(--text-2)] truncate">
            {o.spec?.scaleTargetRef?.kind}/{o.spec?.scaleTargetRef?.name}
          </span>
        ),
      },
      {
        id: "minmax",
        title: "Min / Max",
        width: "80px",
        sort: (o) => o.spec?.maxReplicas ?? -1,
        render: (o) => (
          <span className="tabular-nums text-[var(--text-2)]">
            {o.spec?.minReplicas ?? 1} / {o.spec?.maxReplicas}
          </span>
        ),
      },
      {
        id: "replicas",
        title: "Replicas",
        width: "70px",
        sort: (o) => o.status?.currentReplicas ?? 0,
        render: (o) => <span className="tabular-nums text-[var(--text-2)]">{o.status?.currentReplicas ?? 0}</span>,
      },
      colAge,
    ],
  },
  {
    key: "pdb",
    title: "Pod Disruption Budgets",
    gvp: g("policy", "v1", "poddisruptionbudgets", "PodDisruptionBudget"),
    cols: [
      colName,
      colNs,
      {
        id: "minavail",
        title: "Min Available",
        width: "100px",
        sort: (o) => intOrPct(o.spec?.minAvailable),
        render: (o) => <span className="text-[var(--text-2)] tabular-nums">{o.spec?.minAvailable ?? "—"}</span>,
      },
      {
        id: "maxunavail",
        title: "Max Unavailable",
        width: "115px",
        sort: (o) => intOrPct(o.spec?.maxUnavailable),
        render: (o) => <span className="text-[var(--text-2)] tabular-nums">{o.spec?.maxUnavailable ?? "—"}</span>,
      },
      {
        id: "allowed",
        title: "Allowed Disruptions",
        width: "135px",
        sort: (o) => o.status?.disruptionsAllowed ?? 0,
        render: (o) => <span className="text-[var(--text-2)] tabular-nums">{o.status?.disruptionsAllowed ?? 0}</span>,
      },
      colAge,
    ],
  },
  {
    key: "resourcequotas",
    title: "Resource Quotas",
    gvp: g("", "v1", "resourcequotas", "ResourceQuota"),
    cols: [colName, colNs, colAge],
  },
  {
    key: "limitranges",
    title: "Limit Ranges",
    gvp: g("", "v1", "limitranges", "LimitRange"),
    cols: [colName, colNs, colAge],
  },
];
