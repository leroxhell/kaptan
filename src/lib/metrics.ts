import { parseCpu, parseMem } from "./format";

export interface ResourceMetric { cpu: number; mem: number; timestamp: string; window: string }
export interface MetricSnapshot {
  metrics: Map<string, ResourceMetric>;
  issues: Map<string, string>;
  contexts: Map<string, string>;
}

export function metricSnapshot(scopes: { ctx: string; data?: any; error?: Error | null; isPending?: boolean }[], kind: "nodes" | "pods", now = Date.now()): MetricSnapshot {
  const result: MetricSnapshot = { metrics: new Map(), issues: new Map(), contexts: new Map() };
  for (const { ctx, data, error, isPending } of scopes) {
    if (error) result.contexts.set(ctx, `Metrics недоступны: ${error.message}`);
    else if (isPending) result.contexts.set(ctx, "Загрузка metrics…");
    for (const item of data?.items ?? []) {
      const key = kind === "nodes" ? `${ctx}/${item.metadata?.name}` : `${ctx}/${item.metadata?.namespace}/${item.metadata?.name}`;
      const age = now - Date.parse(item.timestamp);
      const usages = kind === "nodes" ? [item.usage] : (item.containers ?? []).map((c: any) => c.usage);
      let issue = error ? `Metrics недоступны: ${error.message}` : "";
      if (!issue && (!Number.isFinite(age) || age < -30_000 || age > 120_000)) issue = `Metrics устарели или нет отметки времени${item.timestamp ? ` · ${item.timestamp}` : ""}`;
      if (!issue && (!usages.length || usages.some((u: any) => u?.cpu == null || u?.memory == null))) issue = "Выборка metrics неполная";
      if (issue) { result.issues.set(key, issue); continue; }
      const total = usages.reduce((sum: { cpu: number; mem: number }, u: any) => ({ cpu: sum.cpu + parseCpu(u.cpu), mem: sum.mem + parseMem(u.memory) }), { cpu: 0, mem: 0 });
      result.metrics.set(key, { ...total, timestamp: item.timestamp, window: item.window ?? "—" });
    }
  }
  return result;
}

export function metricIssue(snapshot: MetricSnapshot, ctx: string, key: string): string | undefined {
  return snapshot.issues.get(key) ?? (snapshot.metrics.has(key) ? undefined : snapshot.contexts.get(ctx) ?? "Metrics для этого ресурса недоступны");
}
