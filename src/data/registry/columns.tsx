import type { ReactNode } from "react";
import type { GvpRef, K8sObject } from "../../lib/api";
import { ageOf } from "../../lib/format";
import { metricIssue } from "../../lib/metrics";
import type { Tone } from "../../lib/podstatus";
import { Pill } from "../../ui/prims";
import { UsageBar } from "../../ui/UsageBar";
import type { Col } from "./types";

export const colName: Col = {
  id: "name",
  title: "Name",
  grow: true,
  sort: (o) => o.metadata.name,
  render: (o) => <span className="font-medium text-[var(--text)] truncate">{o.metadata.name}</span>,
};

export const colNs: Col = {
  id: "ns",
  title: "Namespace",
  width: "130px",
  sort: (o) => o.metadata.namespace ?? "",
  render: (o) => <span className="text-[var(--text-2)] truncate">{o.metadata.namespace}</span>,
};

export const colAge: Col = {
  id: "age",
  title: "Age",
  width: "70px",
  sort: (o) => o.metadata.creationTimestamp ?? "",
  render: (o) => <span className="text-[var(--text-2)] tabular-nums">{ageOf(o.metadata.creationTimestamp)}</span>,
};

export function statusPill(text: string, tone: Tone) {
  return <Pill tone={tone}>{text}</Pill>;
}

export function readyFrac(ready: number, total: number, tone?: Tone): ReactNode {
  const t: Tone = tone ?? (ready >= total && total > 0 ? "green" : "yellow");
  return (
    <span className={`tabular-nums ${t === "green" ? "text-[var(--text-2)]" : "text-[var(--yellow)]"}`}>
      {ready}/{total}
    </span>
  );
}

type Metric = "cpu" | "mem";

const podMetricKey = (o: K8sObject) => `${(o as any).__ctx}/${o.metadata.namespace}/${o.metadata.name}`;

export function podMetricCell(metric: Metric, fmt: (v: number) => string): Pick<Col, "sort" | "render"> {
  return {
    sort: (o, x) => x.podMetrics?.get(podMetricKey(o))?.[metric] ?? -1,
    render: (o, x) => {
      const m = x.podMetrics?.get(podMetricKey(o));
      return <span className="text-[var(--text-2)] tabular-nums">{m ? fmt(m[metric]) : "—"}</span>;
    },
  };
}

const nodeMetricKey = (o: K8sObject) => `${(o as any).__ctx}/${o.metadata.name}`;

export function nodeUsageCell(metric: Metric, capacity: (o: K8sObject) => number, fmt: (v: number) => string): Pick<Col, "sort" | "render"> {
  return {
    sort: (o, x) => {
      const m = x.nodeMetrics?.get(nodeMetricKey(o));
      const cap = capacity(o);
      return m && cap > 0 && m[metric] >= 0 ? (m[metric] / cap) * 100 : -1;
    },
    render: (o, x) => {
      const m = x.nodeMetrics?.get(nodeMetricKey(o));
      const cap = capacity(o);
      if (!m) return <span className="text-[var(--yellow)]" title={x.nodeMetricSnapshot ? metricIssue(x.nodeMetricSnapshot, o.__ctx ?? "", `${o.__ctx}/${o.metadata.name}`) : "Metrics недоступны"}>—</span>;
      if (!(cap > 0)) return <span title="Нет данных об allocatable">{fmt(m[metric])}</span>;
      return <UsageBar used={m[metric]} total={cap} label={fmt(m[metric])} />;
    },
  };
}

export const g = (group: string, version: string, plural: string, kind: string, namespaced = true): GvpRef => ({
  group,
  version,
  plural,
  kind,
  namespaced,
});
