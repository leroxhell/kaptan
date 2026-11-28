import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Gauge, RotateCcw } from "lucide-react";
import { PanelTitle } from "../ui/panel";
import { useQueries } from "@tanstack/react-query";
import { api, type K8sObject } from "../lib/api";
import { ageOf, clusterColor, clusterLabel, fmtBytes, fmtCpu, parseCpu, parseMem } from "../lib/format";
import { podStatus } from "../lib/podstatus";
import { holdsCapacity, podResources } from "../lib/requests";
import { RES } from "../data/registry";
import { useNodeMetrics, useNodeMetricsState } from "../data/queries";
import { useTick, useWatch } from "../data/watch";
import { navigate, useApp } from "../store/app";
import { Spinner } from "../ui/prims";
import { openDetail } from "./ResourceList";
import { eventCount, eventLastSeen, eventLastSeenMs } from "../lib/events";

export function OverviewPage() {
  const active = useApp((s) => s.active);
  const namespaces = useApp((s) => s.namespaces);
  useTick(30_000);

  const [secondaryReady, setSecondaryReady] = useState(false);
  useEffect(() => {
    setSecondaryReady(false);
    const timer = window.setTimeout(() => setSecondaryReady(true), 350);
    return () => window.clearTimeout(timer);
  }, [active.join(",")]);
  const secondaryContexts = secondaryReady ? active : [];

  const pods = useWatch(active, RES.pods.gvp, namespaces);
  const deploys = useWatch(active, RES.deployments.gvp, namespaces);
  const replicasets = useWatch(secondaryContexts, RES.replicasets.gvp, namespaces);
  const cronjobs = useWatch(secondaryContexts, RES.cronjobs.gvp, namespaces);
  const nodes = useWatch(secondaryContexts, RES.nodes.gvp);
  const allPods = useWatch(secondaryContexts, RES.pods.gvp);
  const nodeMetrics = useNodeMetrics(secondaryContexts);
  const metricsState = useNodeMetricsState(secondaryContexts);

  const podBuckets = useMemo(() => bucket(pods.items.map((p) => podStatus(p).text)), [pods.items]);
  const deployBuckets = useMemo(
    () =>
      bucket(
        deploys.items.map((d) => {
          const want = d.spec?.replicas ?? 0;
          const ready = d.status?.readyReplicas ?? 0;
          if (want === 0) return "Idle";
          return ready >= want ? "Running" : "Unavailable";
        }),
      ),
    [deploys.items],
  );
  const rsBuckets = useMemo(
    () =>
      bucket(
        replicasets.items.map((r) => {
          const want = r.spec?.replicas ?? 0;
          if (want === 0) return "Idle";
          return (r.status?.readyReplicas ?? 0) >= want ? "Running" : "Unavailable";
        }),
      ),
    [replicasets.items],
  );
  const cronBuckets = useMemo(
    () => bucket(cronjobs.items.map((c) => (c.spec?.suspend ? "Suspended" : "Scheduled"))),
    [cronjobs.items],
  );

  const eventScopes = active.flatMap((ctx) => (namespaces.length ? namespaces : [undefined]).map((ns) => ({ ctx, ns })));
  const eventQueries = useQueries({
    queries: eventScopes.map(({ ctx, ns }) => ({
      queryKey: ["overview-events", ctx, ns ?? null],
      queryFn: () =>
        api.events(ctx, {
          ns,
          type: "Warning",
          limit: 500,
        }),
      enabled: secondaryReady,
      refetchInterval: 30_000,
      staleTime: 15_000,
      retry: false,
    })),
  });
  const warnings = useMemo(() => {
    const all: (K8sObject & { __ctx: string })[] = [];
    eventQueries.forEach((q, i) => {
      for (const e of q.data?.items ?? []) {
        if ((e as any).type !== "Warning") continue;
        if (namespaces.length && e.metadata.namespace && !namespaces.includes(e.metadata.namespace)) continue;
        all.push({ ...(e as any), __ctx: eventScopes[i].ctx });
      }
    });
    return all
      .sort((a: any, b: any) =>
        eventLastSeenMs(b) - eventLastSeenMs(a),
      )
      .slice(0, 12);
  }, [eventQueries.map((q) => q.dataUpdatedAt).join(","), namespaces.join(",")]);

  const caps = useMemo(() => {
    const by = new Map<string, Cap>();
    for (const n of nodes.items) {
      const ctx = (n as any).__ctx ?? active[0] ?? "";
      let c = by.get(ctx);
      if (!c)
        by.set(
          ctx,
          (c = { ctx, nodes: 0, ready: 0, cordoned: 0, cpuCap: 0, memCap: 0, cpuUsed: 0, memUsed: 0, sampled: 0, cpuReq: 0, memReq: 0, pods: 0, podsNoReq: 0 }),
        );
      c.nodes++;
      if ((n.status?.conditions ?? []).some((x: any) => x.type === "Ready" && x.status === "True")) c.ready++;
      if (n.spec?.unschedulable) c.cordoned++;
      c.cpuCap += parseCpu(n.status?.allocatable?.cpu);
      c.memCap += parseMem(n.status?.allocatable?.memory);
      const m = nodeMetrics.get(`${ctx}/${n.metadata.name}`);
      if (m) {
        c.cpuUsed += m.cpu;
        c.memUsed += m.mem;
        c.sampled++;
      }
    }
    for (const p of allPods.items) {
      const ctx = (p as any).__ctx ?? active[0] ?? "";
      const c = by.get(ctx);
      if (!c || !holdsCapacity(p)) continue;
      c.pods++;
      const r = podResources(p, "requests");
      if (r.cpu === 0 && r.mem === 0) c.podsNoReq++;
      c.cpuReq += r.cpu;
      c.memReq += r.mem;
    }

    return [...by.values()].sort((a, b) => a.ctx.localeCompare(b.ctx));
  }, [nodes.items, allPods.items, nodeMetrics, active]);

  const restarts = useMemo(() => {
    const rows: { pod: K8sObject; reason: string; count: number; when: string }[] = [];
    for (const p of pods.items) {
      for (const cs of p.status?.containerStatuses ?? []) {
        if ((cs.restartCount ?? 0) > 0 && cs.lastState?.terminated) {
          rows.push({
            pod: p,
            reason: `${cs.lastState.terminated.reason ?? "?"} (ExitCode: ${cs.lastState.terminated.exitCode})`,
            count: cs.restartCount,
            when: cs.lastState.terminated.finishedAt ?? "",
          });
        }
      }
    }
    return rows.sort((a, b) => b.when.localeCompare(a.when)).slice(0, 8);
  }, [pods.items]);

  return (
    <div className="h-full overflow-y-auto px-5 py-4">
      <h1 className="text-[15px] font-semibold mb-4">Overview</h1>

      <div className="grid gap-4 mb-7" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))" }}>
        <StatCard title="Pods" onClick={() => navigate({ type: "list", res: "pods" })} buckets={podBuckets} />
        <StatCard title="Deployments" onClick={() => navigate({ type: "list", res: "deployments" })} buckets={deployBuckets} />
        <StatCard title="ReplicaSets" onClick={() => navigate({ type: "list", res: "replicasets" })} buckets={rsBuckets} />
        <StatCard title="CronJobs" onClick={() => navigate({ type: "list", res: "cronjobs" })} buckets={cronBuckets} />
      </div>

      <div className="grid gap-6 mb-7" style={{ gridTemplateColumns: "1fr 1fr" }}>
        <section>
          <PanelTitle as="h2" icon={AlertTriangle} className="mb-2.5">Последние Warning</PanelTitle>
          {eventQueries.some((q) => q.error) && <div className="text-[12px] text-[var(--yellow)]">Events недоступны в части областей: {eventQueries.flatMap((q, i) => q.error ? [`${eventScopes[i].ctx}: ${q.error.message}`] : []).join(" · ")}</div>}
          {eventQueries.some((q) => q.data?.truncated) && <div className="text-[12px] text-[var(--yellow)]">История Events превышает лимит сканирования. Сузьте выбор namespace.</div>}
          {warnings.length === 0 && eventQueries.length > 0 && eventQueries.every((q) => q.isSuccess && !q.data.truncated) && <div className="text-[12.5px] text-[var(--text-3)]">Нет Warning Events</div>}
          {warnings.length === 0 && eventQueries.some((q) => q.isPending) && <Spinner size={12} />}
          <div className="space-y-1">
            {warnings.map((e: any) => (
              <div key={`${e.__ctx ?? ""}/${e.metadata.uid}`} className="flex items-baseline gap-2 text-[12.5px]">
                <span className="font-medium text-[var(--yellow)] whitespace-nowrap">{e.reason}</span>
                <span className="text-[var(--text-3)] text-[11.5px] whitespace-nowrap">
                  ({eventCount(e)}x)
                </span>
                <span className="text-[var(--text-2)] truncate flex-1" title={e.message}>
                  {e.involvedObject?.name}: {e.message}
                </span>
                <span className="text-[var(--text-3)] text-[11.5px] whitespace-nowrap tabular-nums">
                  {ageOf(eventLastSeen(e))} назад
                </span>
              </div>
            ))}
          </div>
        </section>

        <section>
          <PanelTitle as="h2" icon={RotateCcw} className="mb-2.5">Последние Restarts</PanelTitle>
          {restarts.length === 0 && <div className="text-[12.5px] text-[var(--text-3)]">Container не перезапускались</div>}
          <div className="space-y-1">
            {restarts.map((r, i) => (
              <div key={i} className="flex items-baseline gap-2 text-[12.5px] min-w-0">
                <button
                  className="text-[var(--accent)] hover:underline truncate shrink min-w-0 text-left"
                  onClick={() => openDetail(r.pod, RES.pods)}
                >
                  {r.pod.metadata.namespace}/{r.pod.metadata.name}
                </button>
                <span className="text-[var(--red)] text-[11.5px] whitespace-nowrap shrink-0">{r.reason}</span>
                <span className="text-[var(--text-3)] text-[11.5px] whitespace-nowrap shrink-0">({r.count}x)</span>
                <span className="flex-1" />
                <span className="text-[var(--text-3)] text-[11.5px] whitespace-nowrap tabular-nums shrink-0">
                  {r.when ? `${ageOf(r.when)} назад` : ""}
                </span>
              </div>
            ))}
          </div>
        </section>
      </div>

      <section>
        <PanelTitle as="h2" icon={Gauge} className="mb-2.5">Ёмкость кластера</PanelTitle>
        {caps.length === 0 &&
          (!nodes.ready ? (
            <div className="flex items-center gap-2 text-[12.5px] text-[var(--text-3)]">
              <Spinner size={12} /> Загрузка нод…
            </div>
          ) : nodes.errors.length > 0 ? (
            <div className="text-[12.5px] text-[var(--red)]">{nodes.errors[0].error}</div>
          ) : (
            <div className="text-[12.5px] text-[var(--text-3)]">Нет доступных нод</div>
          ))}
        {nodes.errors.length > 0 && caps.length > 0 && (
          <div className="mb-2 text-[11.5px] text-[var(--yellow)]">
            Не учтено кластеров: {nodes.errors.length} — {nodes.errors[0].error}
          </div>
        )}
        <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))" }}>
          {caps.map((c) => (
            <CapacityCard key={c.ctx} cap={c} metrics={metricsState} podsReady={allPods.ready} />
          ))}
        </div>
      </section>
    </div>
  );
}

interface Cap {
  ctx: string;
  nodes: number;
  ready: number;
  cordoned: number;
  cpuCap: number;
  memCap: number;
  cpuUsed: number;
  memUsed: number;
  sampled: number;
  cpuReq: number;
  memReq: number;
  pods: number;
  podsNoReq: number;
}

function CapacityCard({
  cap,
  metrics,
  podsReady,
}: {
  cap: Cap;
  metrics: { pending: boolean; failed: boolean };
  podsReady: boolean;
}) {
  const aliases = useApp((s) => s.clusterAliases);
  const notReady = cap.nodes - cap.ready;
  const partial = cap.sampled > 0 && cap.sampled < cap.nodes;
  const none = cap.sampled === 0;
  const loading = none && metrics.pending;
  const noRequests = podsReady && cap.pods > 0 && cap.cpuReq === 0 && cap.memReq === 0;

  return (
    <div className="rounded-[10px] bg-[var(--panel-bg)] hairline px-4 py-3">
      <div className="mb-3 flex items-center gap-2">
        <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: clusterColor(aliases, cap.ctx) }} />
        <span className="truncate text-[13px] font-semibold">{clusterLabel(aliases, cap.ctx)}</span>
        <div className="flex-1" />
        <button
          onClick={() => navigate({ type: "list", res: "nodes" })}
          className="whitespace-nowrap text-[11.5px] text-[var(--text-3)] hover:text-[var(--accent)] hover:underline"
        >
          нод: {cap.nodes}
          {notReady > 0 && <span className="text-[var(--red)]"> · {notReady} NotReady</span>}
          {cap.cordoned > 0 && <span className="text-[var(--yellow)]"> · {cap.cordoned} cordoned</span>}
        </button>
      </div>

      <TotalBar
        label="CPU"
        used={cap.cpuUsed}
        req={podsReady ? cap.cpuReq : 0}
        total={cap.cpuCap}
        text={none ? `— / ${fmtCpu(cap.cpuCap)} CPU` : `${fmtCpu(cap.cpuUsed)} / ${fmtCpu(cap.cpuCap)} CPU`}
        reqText={fmtCpu(cap.cpuReq)}
        unknown={none}
        loading={loading}
      />
      <TotalBar
        label="Memory"
        used={cap.memUsed}
        req={podsReady ? cap.memReq : 0}
        total={cap.memCap}
        text={none ? `— / ${fmtBytes(cap.memCap)}` : `${fmtBytes(cap.memUsed)} / ${fmtBytes(cap.memCap)}`}
        reqText={fmtBytes(cap.memReq)}
        unknown={none}
        loading={loading}
      />

      {loading && <div className="mt-2 text-[11px] text-[var(--text-3)]">Загрузка Metrics…</div>}
      {none && !loading && (
        <div className="mt-2 text-[11px] text-[var(--text-3)]">
          {metrics.failed ? "Metrics недоступны" : "Нет Metrics — установлен ли metrics-server?"}
        </div>
      )}
      {noRequests && (
        <div className="mt-2 text-[11px] text-[var(--text-3)]">
          Ни один Pod не задаёт requests — scheduler размещает Pod в этом кластере вслепую
        </div>
      )}
      {!noRequests && cap.podsNoReq > 0 && (
        <div className="mt-2 text-[11px] text-[var(--text-3)]">
          Pod без requests: {cap.podsNoReq} из {cap.pods} — выше они не учтены
        </div>
      )}
      {partial && (
        <div className="mt-2 text-[11px] text-[var(--yellow)]">
          Metrics получены от {cap.sampled} из {cap.nodes} нод — реальное использование может быть выше
        </div>
      )}
    </div>
  );
}

function TotalBar({
  label,
  used,
  req,
  total,
  text,
  reqText,
  unknown,
  loading,
}: {
  label: string;
  used: number;
  req: number;
  total: number;
  text: string;
  reqText: string;
  unknown: boolean;
  loading: boolean;
}) {
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  const color = pct > 90 ? "var(--red)" : pct > 75 ? "var(--yellow)" : "var(--green)";
  const reqRaw = total > 0 && req > 0 ? (req / total) * 100 : null;
  const reqPct = reqRaw == null ? null : Math.min(100, reqRaw);
  const reqColor = reqRaw == null ? "var(--text-3)" : reqRaw > 100 ? "var(--red)" : reqRaw > 90 ? "var(--yellow)" : "var(--text)";

  return (
    <div className="mb-2.5 last:mb-0">
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-[11.5px] text-[var(--text-2)]">{label}</span>
        <span className="truncate text-[11.5px] tabular-nums">
          <span style={{ color: unknown ? "var(--text-3)" : color }} className="font-medium">
            {unknown ? (loading ? "…" : "нет данных") : `использовано ${Math.round(pct)}%`}
          </span>
          {reqRaw != null && (
            <>
              <span className="text-[var(--text-3)]"> · </span>
              <span style={{ color: reqColor }} className="font-medium">
                в requests {Math.round(reqRaw)}%
              </span>
            </>
          )}
        </span>
      </div>

      <div className="relative h-[7px] w-full">
        <span className="flex h-full w-full overflow-hidden rounded-full bg-[var(--bg-active)]">
          {!unknown && <span className="block h-full rounded-full" style={{ width: `${pct}%`, background: color }} />}
        </span>
        {reqPct != null && (
          <span
            title={`В requests: ${reqText} ${label === "CPU" ? "CPU" : "memory"}`}
            className="absolute -top-[2px] -bottom-[2px] w-[2px] rounded-full"
            style={{ left: `calc(${reqPct}% - 1px)`, background: reqColor }}
          />
        )}
      </div>

      <div className="mt-1 text-[11.5px] tabular-nums text-[var(--text-2)]">
        {text}
        {reqRaw != null && <span className="text-[var(--text-3)]"> · requests: {reqText}</span>}
      </div>
    </div>
  );
}

function bucket(statuses: string[]): { label: string; count: number; tone: "green" | "red" | "yellow" | "gray" | "blue" }[] {
  const counts = new Map<string, number>();
  for (const s of statuses) counts.set(s, (counts.get(s) ?? 0) + 1);
  return [...counts.entries()]
    .map(([label, count]) => {
      const t = label.toLowerCase();
      const tone =
        ["running", "scheduled", "active", "available"].includes(t)
          ? ("green" as const)
          : t === "completed" || t === "succeeded"
            ? ("blue" as const)
            : ["idle", "suspended"].includes(t)
              ? ("gray" as const)
              : ["pending", "terminating", "containercreating", "warning", "podinitializing"].some((x) => t.includes(x))
                ? ("yellow" as const)
                : ("red" as const);
      return { label, count, tone };
    })
    .sort((a, b) => b.count - a.count);
}

const TONE_COLOR: Record<string, string> = {
  green: "var(--green)",
  red: "var(--red)",
  yellow: "var(--yellow)",
  blue: "var(--blue)",
  gray: "var(--text-3)",
};

function StatCard({
  title,
  buckets,
  onClick,
}: {
  title: string;
  buckets: { label: string; count: number; tone: string }[];
  onClick: () => void;
}) {
  const total = buckets.reduce((a, b) => a + b.count, 0);
  return (
    <button onClick={onClick} className="rounded-[10px] bg-[var(--panel-bg)] hairline px-4 py-3 text-left hover:bg-[var(--bg-hover)] transition-colors">
      <div className="flex items-baseline justify-between mb-2">
        <span className="font-semibold text-[13px]">{title}</span>
        <span className="text-[11.5px] text-[var(--text-3)] tabular-nums">{total}</span>
      </div>
      <div className="flex h-[7px] w-full overflow-hidden rounded-full bg-[var(--bg-active)] mb-2.5">
        {buckets.map((b) => (
          <span
            key={b.label}
            style={{ width: `${(b.count / Math.max(1, total)) * 100}%`, background: TONE_COLOR[b.tone] }}
            title={`${b.label}: ${b.count}`}
          />
        ))}
      </div>
      <div className="space-y-0.5">
        {buckets.slice(0, 5).map((b) => (
          <div key={b.label} className="text-[11.8px] font-medium" style={{ color: TONE_COLOR[b.tone] }}>
            {b.count} {b.label}
          </div>
        ))}
        {buckets.length === 0 && <div className="text-[11.8px] text-[var(--text-3)]">нет</div>}
      </div>
    </button>
  );
}
