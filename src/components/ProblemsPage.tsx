import { waitingForConsumer } from "../lib/storage";
import { podNotReadyLongEnough, workloadSeverity, jobFailed } from "../lib/health";
import { useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { AlertCircle, AlertTriangle, CheckCircle2, ExternalLink, RefreshCw } from "lucide-react";
import { api, type GvpRef, type K8sObject } from "../lib/api";
import { ageOf, clusterLabel } from "../lib/format";
import { nodeStatus, podReadyCount, podStatus, type Tone } from "../lib/podstatus";
import { RES } from "../data/registry";
import { useWatch, useTick } from "../data/watch";
import { useApp } from "../store/app";
import { Btn, Pill, Spinner } from "../ui/prims";
import { eventLastSeen } from "../lib/events";

type Severity = "critical" | "warning";

interface Problem {
  id: string;
  severity: Severity;
  title: string;
  detail: string;
  ctx: string;
  namespace?: string;
  kind: string;
  name: string;
  when?: string;
  ref?: { ctx: string; gvp: GvpRef; name: string; ns?: string | null };
  tab?: string;
}

const BAD_POD_STATES = /crashloop|imagepull|errimage|failed|error|oomkill|backoff|evicted|invalid|unschedulable|exitcode/i;

export function ProblemsPage() {
  const tick = useTick();
  const active = useApp((s) => s.active);
  const namespaces = useApp((s) => s.namespaces);
  const search = useApp((s) => s.search.trim().toLowerCase());
  const aliases = useApp((s) => s.clusterAliases);
  const [severity, setSeverity] = useState<"all" | Severity>("all");

  const pods = useWatch(active, RES.pods.gvp, namespaces);
  const deployments = useWatch(active, RES.deployments.gvp, namespaces);
  const statefulsets = useWatch(active, RES.statefulsets.gvp, namespaces);
  const daemonsets = useWatch(active, RES.daemonsets.gvp, namespaces);
  const jobs = useWatch(active, RES.jobs.gvp, namespaces);
  const pvcs = useWatch(active, RES.pvcs.gvp, namespaces);
  const nodes = useWatch(active, RES.nodes.gvp);
  const storageClasses = useWatch(active, RES.storageclasses.gvp);
  const eventScopes = active.flatMap((ctx) => (namespaces.length ? namespaces : [undefined]).map((ns) => ({ ctx, ns })));
  const eventQueries = useQueries({
    queries: eventScopes.map(({ ctx, ns }) => ({
      queryKey: ["problem-events", ctx, ns ?? null],
      queryFn: () => api.events(ctx, { ns, type: "Warning", limit: 500 }),
      staleTime: 15_000,
      refetchInterval: 30_000,
      retry: false,
    })),
  });

  const problems = useMemo(() => {
    const out: Problem[] = [];
    for (const pod of pods.items) {
      const status = podStatus(pod);
      const ready = podReadyCount(pod);
      if (pod.metadata.deletionTimestamp || pod.status?.phase === "Succeeded") continue;
      if (status.tone === "red" || BAD_POD_STATES.test(status.text)) {
        out.push(problemFor(pod, RES.pods.gvp, "critical", status.text, `Pod не может перейти в стабильное состояние. Ready container: ${ready.ready}/${ready.total}.`));
      } else if (podNotReadyLongEnough(pod)) {
        out.push(problemFor(pod, RES.pods.gvp, "warning", "Pod не Ready", `Pod не переходит в Ready более 5 минут. Ready container: ${ready.ready}/${ready.total}.`));
      }
      if (ready.restarts >= 5) {
        out.push(problemFor(pod, RES.pods.gvp, "warning", "Много Restarts", `Container в Pod перезапускались ${ready.restarts} раз. Проверьте Logs и Events.`));
      }
    }
    addWorkloadProblems(out, deployments.items, RES.deployments.gvp, "availableReplicas");
    addWorkloadProblems(out, statefulsets.items, RES.statefulsets.gvp, "readyReplicas");
    addWorkloadProblems(out, daemonsets.items, RES.daemonsets.gvp, "numberReady", "desiredNumberScheduled");
    for (const job of jobs.items) {
      if (jobFailed(job)) {
        out.push(problemFor(job, RES.jobs.gvp, "critical", "Job Failed", `Job завершился с ошибкой. Неудачных попыток: ${job.status?.failed ?? 0}.`));
      }
    }
    for (const pvc of pvcs.items) {
      const phase = pvc.status?.phase ?? "Pending";
      const ageMs = Date.now() - Date.parse(pvc.metadata.creationTimestamp ?? "");
      const sc = storageClasses.items.find((item) => item.__ctx === pvc.__ctx && item.metadata.name === pvc.spec?.storageClassName);
      const expectedWait = waitingForConsumer(pvc, sc, pods.items, pods.ready);
      if ((phase === "Pending" && ageMs > 5 * 60_000 && !expectedWait) || phase === "Lost") {
        out.push(problemFor(pvc, RES.pvcs.gvp, phase === "Lost" ? "critical" : "warning", `PVC ${phase}`, "Привязка не завершена или потеряна. Откройте диагностику PVC для проверки StorageClass, потребителей и Events."));
      }
    }
    for (const node of nodes.items) {
      const status = nodeStatus(node);
      if (status.tone === "red") {
        out.push(problemFor(node, RES.nodes.gvp, "critical", "Node NotReady", "kubelet не сообщает статус Ready. Новые Pod не должны планироваться на этот Node."));
      }
      const pressure = (node.status?.conditions ?? []).filter((condition: any) => /Pressure$/.test(condition.type) && condition.status === "True");
      if (pressure.length) {
        out.push(problemFor(node, RES.nodes.gvp, "critical", pressure.map((condition: any) => condition.type).join(", "), "Node сообщает о нехватке системного ресурса. Откройте карточку для детальной диагностики."));
      }
    }
    eventQueries.forEach((query, index) => {
      const ctx = eventScopes[index].ctx;
      for (const event of query.data?.items ?? []) {
        if (namespaces.length && event.metadata.namespace && !namespaces.includes(event.metadata.namespace)) continue;
        const involved = (event as any).involvedObject ?? {};
        const def = Object.values(RES).find((candidate) => candidate.gvp.kind === involved.kind);
        out.push({
          id: `event:${ctx}:${event.metadata.uid ?? event.metadata.name}`,
          severity: "warning",
          title: (event as any).reason ?? "Warning Event",
          detail: (event as any).message ?? "Kubernetes сообщил предупреждение.",
          ctx,
          namespace: event.metadata.namespace,
          kind: involved.kind ?? "Event",
          name: involved.name ?? event.metadata.name,
          when: eventLastSeen(event),
          ref: def && involved.name ? { ctx, gvp: def.gvp, name: involved.name, ns: event.metadata.namespace } : undefined,
          tab: "events",
        });
      }
    });
    return dedupe(out).sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || String(b.when ?? "").localeCompare(String(a.when ?? "")));
  }, [tick, pods.items, deployments.items, statefulsets.items, daemonsets.items, jobs.items, pvcs.items, nodes.items, storageClasses.items, pods.ready, eventQueries.map((q) => q.dataUpdatedAt).join(","), active.join(","), namespaces.join(",")]);

  const shown = problems.filter((problem) => {
    if (severity !== "all" && problem.severity !== severity) return false;
    return !search || `${problem.title} ${problem.detail} ${problem.kind} ${problem.name} ${problem.namespace ?? ""}`.toLowerCase().includes(search);
  });
  const critical = problems.filter((problem) => problem.severity === "critical").length;
  const warning = problems.length - critical;
  const errors = [pods, deployments, statefulsets, daemonsets, jobs, pvcs, nodes, storageClasses].flatMap((watch) => watch.errors.map((e) => `${e.ctx}: ${e.error}`)).concat(eventQueries.flatMap((query) => query.error ? [query.error.message] : []));
  const ready = [pods, deployments, statefulsets, daemonsets, jobs, pvcs, nodes, storageClasses].every((watch) => watch.ready);

  return (
    <div className="h-full overflow-y-auto px-5 py-4">
      <div className="mb-4 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-[15px] font-semibold">Problems</h1>
          <p className="mt-1 text-[12px] text-[var(--text-3)]">Единый список проблем ресурсов и последних Warning Events. Данные загружаются только пока открыт этот раздел.</p>
        </div>
        <Btn onClick={() => eventQueries.forEach((query) => query.refetch())}><RefreshCw size={13} />Обновить Events</Btn>
      </div>
      {errors.length > 0 && <div className="mb-3 text-[12px] text-[var(--yellow)]">Данные о состоянии неполные: {[...new Set(errors)].join(" · ")}</div>}
      {eventQueries.some((query) => query.data?.truncated) && <div className="mb-3 text-[var(--yellow)] text-[12px]">История Events превышает лимит сканирования; выберите namespace, чтобы увидеть полный список.</div>}
      <div className="mb-4 grid grid-cols-3 gap-2.5">
        <Summary tone="red" value={critical} label="Critical" icon={<AlertCircle size={15} />} />
        <Summary tone="yellow" value={warning} label="Warning" icon={<AlertTriangle size={15} />} />
        <Summary tone="green" value={pods.items.length + nodes.items.length} label="Pods + Nodes под наблюдением" icon={<CheckCircle2 size={15} />} />
      </div>
      <div className="mb-2 flex items-center gap-1.5">
        {(["all", "critical", "warning"] as const).map((value) => (
          <button key={value} onClick={() => setSeverity(value)} className={`rounded-md px-2.5 h-7 text-[12px] ${severity === value ? "bg-[var(--accent-soft)] text-[var(--accent)] font-medium" : "text-[var(--text-2)] hover:bg-[var(--bg-hover)]"}`}>
            {value === "all" ? `Все · ${problems.length}` : value === "critical" ? `Critical · ${critical}` : `Warning · ${warning}`}
          </button>
        ))}
      </div>
      <div className="overflow-hidden rounded-[10px] hairline bg-[var(--panel-bg)]">
        {!ready && !errors.length && problems.length === 0 && <div className="flex h-28 items-center justify-center"><Spinner /></div>}
        {ready && shown.length === 0 && <div className="px-4 py-10 text-center text-[12.5px] text-[var(--text-3)]">Проблем по выбранным фильтрам не найдено.</div>}
        {shown.slice(0, 500).map((problem) => (
          <button key={problem.id} disabled={!problem.ref} onClick={() => problem.ref && useApp.getState().openObject(problem.ref, problem.tab)} className="group flex w-full items-start gap-3 border-b border-[var(--border-subtle)] px-3.5 py-3 text-left last:border-0 enabled:hover:bg-[var(--bg-hover)] disabled:cursor-default">
            <span className={`mt-0.5 ${problem.severity === "critical" ? "text-[var(--red)]" : "text-[var(--yellow)]"}`}>{problem.severity === "critical" ? <AlertCircle size={15} /> : <AlertTriangle size={15} />}</span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2"><span className="font-medium text-[13px]">{problem.title}</span><Pill tone={problem.severity === "critical" ? "red" : "yellow"}>{problem.severity}</Pill></span>
              <span className="mt-0.5 block text-[12px] leading-5 text-[var(--text-2)]">{problem.detail}</span>
              <span className="mt-1 block text-[11px] text-[var(--text-3)]">{problem.kind} · {problem.namespace ? `${problem.namespace}/` : ""}{problem.name} · {clusterLabel(aliases, problem.ctx)}{problem.when ? ` · ${ageOf(problem.when)} назад` : ""}</span>
            </span>
            {problem.ref && <ExternalLink size={13} className="mt-1 text-[var(--text-3)] opacity-0 group-hover:opacity-100" />}
          </button>
        ))}
      </div>
      {shown.length > 500 && <div className="py-3 text-center text-[11px] text-[var(--text-3)]">Показаны первые 500 проблем. Уточните namespace или поиск.</div>}
    </div>
  );
}

function problemFor(object: K8sObject, gvp: GvpRef, severity: Severity, title: string, detail: string): Problem {
  const ctx = (object as any).__ctx ?? "";
  return { id: `${severity}:${ctx}:${gvp.kind}:${object.metadata.namespace ?? ""}:${object.metadata.name}:${title}`, severity, title, detail, ctx, namespace: object.metadata.namespace, kind: gvp.kind, name: object.metadata.name, when: object.metadata.creationTimestamp, ref: { ctx, gvp, name: object.metadata.name, ns: object.metadata.namespace }, tab: "overview" };
}

function addWorkloadProblems(out: Problem[], items: K8sObject[], gvp: GvpRef, readyKey: string, desiredKey = "replicas") {
  for (const object of items) {
    const desired = desiredKey === "replicas" ? (object.spec?.replicas ?? 1) : (object.status?.[desiredKey] ?? 0);
    const ready = object.status?.[readyKey] ?? 0;
    if (desired > ready) {
      out.push(problemFor(object, gvp, workloadSeverity(object), "Не все replica доступны", `${gvp.kind} готов не полностью: ${ready}/${desired}. Откройте карточку и проверьте связанные Pod и Events.`));
    }
  }
}

function dedupe(items: Problem[]): Problem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.ctx}:${item.kind}:${item.namespace ?? ""}:${item.name}:${item.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function severityRank(severity: Severity) {
  return severity === "critical" ? 0 : 1;
}

function Summary({ tone, value, label, icon }: { tone: Tone; value: number; label: string; icon: React.ReactNode }) {
  const color = tone === "red" ? "var(--red)" : tone === "yellow" ? "var(--yellow)" : "var(--green)";
  return <div className="rounded-[10px] hairline bg-[var(--panel-bg)] px-3.5 py-3"><div className="flex items-center gap-2" style={{ color }}>{icon}<span className="text-[19px] font-semibold tabular-nums">{value}</span></div><div className="mt-1 text-[11.5px] text-[var(--text-2)]">{label}</div></div>;
}
