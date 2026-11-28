import { metricIssue } from "../../lib/metrics";
import { ingressBackends } from "../../lib/networking";
import { useQueries, useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheckBig,
  ClipboardCheck,
  ExternalLink,
  FileCode2,
  HeartPulse,
  Info,
  Lightbulb,
  Radio,
  ScrollText,
  TriangleAlert,
} from "lucide-react";
import { useMemo } from "react";
import { useNodeMetricsSnapshot, usePodMetrics } from "../../data/queries";
import { RES } from "../../data/registry";
import { useWatch } from "../../data/watch";
import type { GvpRef, K8sObject, ResourceInfo } from "../../lib/api";
import { api } from "../../lib/api";
import {
  diagnoseResource,
  diagnosticPodsFor,
  formatDiagnosticReport,
  type DiagnosticFinding,
  type DiagnosticReport,
  type DiagnosticSeverity,
  type DiagnosticTarget,
} from "../../lib/diagnostics";
import { writeClipboardText } from "../../lib/clipboard";
import { podStatus } from "../../lib/podstatus";
import { objSessionId, toast, useApp, type ObjRef } from "../../store/app";
import { Btn, Spinner } from "../../ui/prims";
import { SchedulingPanel } from "./SchedulingPanel";
import { NodeConditions } from "./NodePanels";

const WORKLOADS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob"]);
const EMPTY_RESOURCES: ResourceInfo[] = [];

function discoveredGvp(resources: ResourceInfo[], group: string, kind: string): GvpRef | null {
  const resource = resources.find((item) => item.group === group && item.kind === kind && item.verbs.includes("list"));
  return resource
    ? {
        group: resource.group,
        version: resource.version,
        plural: resource.plural,
        kind: resource.kind,
        namespaced: resource.namespaced,
      }
    : null;
}

function eventQuery(ref: ObjRef, uid?: string, active = true) {
  return {
    queryKey: [
      "events",
      ref.ctx,
      ref.gvp.group,
      ref.gvp.version,
      ref.gvp.plural,
      ref.gvp.kind,
      ref.ns ?? null,
      ref.name,
      uid ?? null,
    ],
    queryFn: () => api.events(ref.ctx, { ns: ref.ns ?? undefined, name: ref.name, uid }),
    enabled: active && !!uid,
    refetchInterval: 10_000,
    retry: false,
  };
}

function refForTarget(ctx: string, item: DiagnosticTarget): ObjRef | null {
  const resource = Object.values(RES).find((candidate) => candidate.gvp.kind === item.kind);
  if (!resource) return null;
  return {
    ctx,
    gvp: resource.gvp,
    name: item.name,
    ns: resource.gvp.namespaced ? (item.namespace ?? null) : null,
  };
}

export function DiagnosticsTab({
  objRef,
  obj,
  onOpenTab,
  active = true,
}: {
  objRef: ObjRef;
  obj: K8sObject | null;
  onOpenTab: (tab: string) => void;
  active?: boolean;
}) {
  const kind = objRef.gvp.kind;
  const namespace = objRef.ns ? [objRef.ns] : [];
  const discovery = useApp((state) => state.discovery[objRef.ctx] ?? EMPTY_RESOURCES);
  const endpointGvp = useMemo(
    () => discoveredGvp(discovery, "discovery.k8s.io", "EndpointSlice"),
    [discovery],
  );

  const serviceSelectsPods = kind === "Service" && obj?.spec?.type !== "ExternalName" && !!Object.keys(obj?.spec?.selector ?? {}).length;
  const needPods = kind === "Pod" || serviceSelectsPods || kind === "Node" || WORKLOADS.has(kind);
  const needJobs = kind === "CronJob";
  const needNodes = kind === "Pod";
  const needServices = kind === "Ingress" && !!obj && ingressBackends(obj).some((route) => !!route.service);
  const needEndpoints = (kind === "Service" && obj?.spec?.type !== "ExternalName") || needServices;
  const needSecrets = kind === "Ingress" && (obj?.spec?.tls ?? []).some((tls: any) => !!tls.secretName);

  const pods = useWatch(active && needPods ? [objRef.ctx] : [], RES.pods.gvp, kind === "Node" ? [] : namespace, true, kind === "Node" ? `spec.nodeName=${objRef.name}` : undefined);
  const jobs = useWatch(active && needJobs ? [objRef.ctx] : [], RES.jobs.gvp, namespace);
  const nodes = useWatch(active && needNodes ? [objRef.ctx] : [], RES.nodes.gvp);
  const services = useWatch(active && needServices ? [objRef.ctx] : [], RES.services.gvp, namespace);
  const endpointSlices = useWatch(active && needEndpoints && endpointGvp ? [objRef.ctx] : [], endpointGvp, namespace);
  const secrets = useWatch(active && needSecrets ? [objRef.ctx] : [], RES.secrets.gvp, namespace);
  const podMetrics = usePodMetrics(active && kind === "Pod" ? [objRef.ctx] : []);
  const nodeSnapshot = useNodeMetricsSnapshot(active && kind === "Node" ? [objRef.ctx] : []);

  const nodeMetrics = nodeSnapshot.metrics;
  const nodeMetricIssue = kind === "Node" ? metricIssue(nodeSnapshot, objRef.ctx, `${objRef.ctx}/${objRef.name}`) : undefined;

  const directEvents = useQuery(eventQuery(objRef, obj?.metadata.uid, active));
  const relatedPods = useMemo(() => {
    if (!obj) return [];
    if (kind === "Pod") return [];
    if (kind === "Node") return pods.items.filter((pod) => pod.spec?.nodeName === obj.metadata.name);
    return diagnosticPodsFor(obj, kind, pods.items, jobs.items);
  }, [obj, kind, pods.items, jobs.items]);
  const eventPods = useMemo(
    () =>
      relatedPods
        .filter((pod) => {
          const status = podStatus(pod);
          return status.tone === "red" || status.tone === "yellow";
        })
        .slice(0, 6),
    [relatedPods],
  );
  const relatedEventQueries = useQueries({
    queries: eventPods.map((pod) =>
      eventQuery(
        {
          ctx: objRef.ctx,
          gvp: RES.pods.gvp,
          name: pod.metadata.name,
          ns: pod.metadata.namespace ?? null,
        },
        pod.metadata.uid,
        active,
      ),
    ),
  });
  const relatedEventsState = relatedEventQueries.map((query) => `${query.status}:${query.dataUpdatedAt}:${query.errorUpdatedAt}:${query.isFetching}`).join(",");

  const events = useMemo(
    () => [
      ...(directEvents.data?.items ?? []),
      ...relatedEventQueries.flatMap((query) => query.data?.items ?? []),
    ],
    [directEvents.dataUpdatedAt, relatedEventQueries.map((query) => query.dataUpdatedAt).join(",")],
  );

  const unavailable = useMemo(() => {
    const signals: string[] = [];
    const addErrors = (label: string, errors: { error: string }[]) => {
      if (errors.length) signals.push(`${label}: ${errors[0].error}`);
    };
    addErrors("Pods", pods.errors);
    if (nodeMetricIssue) signals.push(nodeMetricIssue);
    addErrors("Jobs", jobs.errors);
    addErrors("Nodes", nodes.errors);
    addErrors("Services", services.errors);
    addErrors("EndpointSlices", endpointSlices.errors);
    if (needEndpoints && !endpointGvp) signals.push("EndpointSlices API недоступен или не обнаружен; доступность backend не проверена");
    addErrors("Secrets", secrets.errors);
    if (directEvents.error) signals.push(`Events: ${(directEvents.error as Error).message}`);
    if (relatedEventQueries.some((query) => query.error)) signals.push("Не удалось прочитать часть Events связанных Pod");
    return signals;
  }, [nodeMetricIssue, needEndpoints, endpointGvp, pods.errors, jobs.errors, nodes.errors, services.errors, endpointSlices.errors, secrets.errors, directEvents.error, relatedEventsState]);

  const analysing =
    !obj ||
    (needPods && !pods.ready && pods.errors.length === 0) ||
    (needJobs && !jobs.ready && jobs.errors.length === 0) ||
    (needNodes && !nodes.ready && nodes.errors.length === 0) ||
    (needServices && !services.ready && services.errors.length === 0) ||
    (needEndpoints && !!endpointGvp && !endpointSlices.ready && endpointSlices.errors.length === 0) ||
    (needSecrets && !secrets.ready && secrets.errors.length === 0) ||
    directEvents.isLoading ||
    relatedEventQueries.some((query) => query.isLoading);

  const report = useMemo(
    () =>
      obj
        ? diagnoseResource({
            kind,
            object: obj,
            pods: pods.items,
            jobs: jobs.items,
            nodes: nodes.items,
            services: services.items,
            endpointSlices: endpointSlices.items,
            secrets: secrets.items,
            events,
            podsReady: !needPods || (pods.ready && !pods.errors.length),
            jobsReady: !needJobs || (jobs.ready && !jobs.errors.length),
            nodesReady: !needNodes || (nodes.ready && !nodes.errors.length),
            servicesReady: !needServices || (services.ready && !services.errors.length),
            endpointSlicesReady: !!endpointGvp && endpointSlices.ready && !endpointSlices.errors.length,
            secretsReady: !needSecrets || (secrets.ready && !secrets.errors.length),
            eventsReady:
              !directEvents.error &&
              !relatedEventQueries.some((query) => query.error) &&
              !directEvents.isLoading &&
              !relatedEventQueries.some((query) => query.isLoading),
            podMetric: podMetrics.get(`${objRef.ctx}/${obj.metadata.namespace}/${obj.metadata.name}`),
            nodeMetric: nodeMetrics.get(`${objRef.ctx}/${obj.metadata.name}`),
          })
        : null,
    [
      obj,
      kind,
      pods.items,
      jobs.items,
      nodes.items,
      services.items,
      endpointSlices.items,
      secrets.items,
      events,
      endpointGvp,
      endpointSlices.ready,
      endpointSlices.errors,
      pods.errors, jobs.errors, nodes.errors, services.errors, secrets.errors,
      pods.ready,
      jobs.ready,
      nodes.ready,
      services.ready,
      needSecrets,
      secrets.ready,
      directEvents.error,
      directEvents.isLoading,
      relatedEventsState,
      podMetrics,
      nodeMetrics,
      objRef.ctx,
    ],
  );

  if (!obj || !report) {
    return (
      <div className="flex h-40 items-center justify-center gap-2 text-[12.5px] text-[var(--text-3)]">
        <Spinner size={14} /> Анализ ресурса…
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
    {kind === "Pod" && obj.status?.phase === "Pending" && <SchedulingPanel key={`${objRef.ctx}/${obj.metadata.uid}`} objRef={{ ...objRef, uid: obj.metadata.uid }} active={active} />}
    <DiagnosticsSurface
      objRef={objRef}
      report={report}
      analysing={analysing}
      unavailable={unavailable}
      onOpenTab={onOpenTab}
      embedded
    />
    {kind === "Node" && <div className="px-5 pb-5"><NodeConditions obj={obj} /></div>}
    </div>
  );
}

export function DiagnosticsSurface({
  objRef,
  report,
  analysing,
  unavailable,
  onOpenTab,
  embedded = false,
}: {
  objRef: ObjRef;
  report: DiagnosticReport;
  analysing: boolean;
  unavailable: string[];
  onOpenTab: (tab: string) => void;
  embedded?: boolean;
}) {
  const kind = objRef.gvp.kind;

  const critical = report.findings.filter((finding) => finding.severity === "critical");
  const warnings = report.findings.filter((finding) => finding.severity === "warning");
  const observations = report.findings.filter((finding) => finding.severity === "info");
  const recommendations = report.findings.filter((finding) => finding.severity === "recommendation");
  const problems = [...critical, ...warnings];
  const checked = report.findings.length + report.passes.length;
  const verdict = analysing
    ? { label: "Анализ live-сигналов", detail: "Часть данных Kubernetes ещё загружается.", tone: "blue" as const }
    : critical.length
      ? { label: "Требуются действия", detail: `Критических проблем: ${critical.length}. Требуется внимание.`, tone: "red" as const }
      : warnings.length
        ? { label: "Рекомендуется проверить", detail: `Обнаружено предупреждений: ${warnings.length}.`, tone: "yellow" as const }
        : unavailable.length
          ? { label: "Неполный анализ", detail: "В доступных данных активных проблем не обнаружено.", tone: "blue" as const }
          : { label: "Активных проблем нет", detail: "Все доступные runtime-сигналы выглядят нормально.", tone: "green" as const };

  const openTarget = (item: DiagnosticTarget) => {
    const ref = refForTarget(objRef.ctx, item);
    if (!ref) return;
    if (objSessionId(ref) === objSessionId(objRef)) {
      onOpenTab(item.tab ?? "overview");
      return;
    }
    useApp.getState().openObject(ref, item.tab);
  };

  const copyReport = async () => {
    try {
      await writeClipboardText(
        formatDiagnosticReport(report, objRef.ctx, kind, objRef.ns, objRef.name, unavailable),
      );
      toast("ok", "Отчёт диагностики скопирован", "Содержимое Secrets и логов в отчёт не включено.");
    } catch (error: any) {
      toast("err", "Не удалось скопировать отчёт", error?.message ?? String(error));
    }
  };

  return (
    <div className={embedded ? "px-5 py-4" : "h-full overflow-y-auto px-5 py-4"}>
      <section className="overflow-hidden rounded-[10px] bg-[var(--panel-bg)] hairline">
        <div className="px-4 py-3.5">
          <div className="flex items-center gap-3">
            <div
              className={clsx(
                "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl",
                verdict.tone === "red" && "bg-[var(--red-soft)] text-[var(--red)]",
                verdict.tone === "yellow" && "bg-[var(--yellow-soft)] text-[var(--yellow)]",
                verdict.tone === "green" && "bg-[var(--green-soft)] text-[var(--green)]",
                verdict.tone === "blue" && "bg-[var(--blue-soft)] text-[var(--blue)]",
              )}
            >
              {analysing ? <Spinner size={18} /> : verdict.tone === "green" ? <CircleCheckBig size={20} /> : <HeartPulse size={20} />}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-semibold">{verdict.label}</div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">{verdict.detail}</div>
            </div>
          </div>
          <div className="mt-3 flex items-center justify-end gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
            {kind === "Pod" || WORKLOADS.has(kind) ? (
              <Btn variant="ghost" onClick={() => onOpenTab("logs")}>
                <ScrollText size={12} /> Logs
              </Btn>
            ) : null}
            <Btn variant="ghost" onClick={() => onOpenTab("events")}>
              <Radio size={12} /> Events
            </Btn>
            <Btn onClick={copyReport} title="Скопировать отчёт без содержимого Secrets и логов">
              <ClipboardCheck size={12} /> Копировать отчёт
            </Btn>
          </div>
        </div>

        <div className="grid grid-cols-5 border-t border-[var(--border-subtle)]">
          <SummaryMetric label="Critical" value={critical.length} tone={critical.length ? "red" : "muted"} />
          <SummaryMetric label="Warning" value={warnings.length} tone={warnings.length ? "yellow" : "muted"} />
          <SummaryMetric label="Пройдено" value={report.passes.length} tone="green" />
          <SummaryMetric label="Связанные" value={report.relatedResources} tone="blue" />
          <SummaryMetric label="Проверено сигналов" value={checked} tone="muted" last />
        </div>
      </section>

      {unavailable.length > 0 && (
        <div className="mt-3 rounded-lg border border-[color-mix(in_srgb,var(--yellow)_28%,transparent)] bg-[var(--yellow-soft)] px-3 py-2.5">
          <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--yellow)]">
            <TriangleAlert size={13} /> Часть сигналов недоступна
          </div>
          <div className="mt-1 space-y-0.5 pl-5 text-[11.5px] text-[var(--text-2)]">
            {unavailable.map((signal) => <div key={signal}>{signal}</div>)}
          </div>
        </div>
      )}

      <div className="mt-5 space-y-5 pb-5">
        <FindingSection
          title="Problems"
          hint="Состояния, влияющие на доступность или корректность работы"
          findings={problems}
          empty={
            <div className="flex items-center gap-2.5 rounded-xl bg-[var(--green-soft)] px-3.5 py-3 text-[12.5px] text-[var(--green)]">
              <CircleCheckBig size={16} /> Активных проблем не обнаружено
            </div>
          }
          onOpen={openTarget}
        />

        {observations.length > 0 && (
          <FindingSection
            title="Заметки о работе"
            hint="Штатные состояния, о которых полезно знать"
            findings={observations}
            onOpen={openTarget}
          />
        )}

        {recommendations.length > 0 && (
          <FindingSection
            title="Рекомендации"
            hint="Возможности повышения надёжности — это не активные инциденты"
            findings={recommendations}
            onOpen={openTarget}
          />
        )}

        <section>
          <details className="group rounded-[10px] bg-[var(--panel-bg)] hairline">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-3 text-[12.5px] font-medium [&::-webkit-details-marker]:hidden">
              <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[var(--green-soft)] text-[var(--green)]">
                <Check size={13} strokeWidth={2.5} />
              </span>
              Пройденные проверки
              <span className="text-[11.5px] font-normal text-[var(--text-3)]">{report.passes.length}</span>
              <ChevronRight size={13} className="ml-auto text-[var(--text-3)] transition-transform group-open:rotate-90" />
            </summary>
            <div className="grid gap-px border-t border-[var(--border-subtle)] bg-[var(--border-subtle)]" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
              {report.passes.map((pass) => (
                <div key={pass.id} className="bg-[var(--bg-content)] px-3.5 py-3">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--text)]">
                    <Check size={12} className="text-[var(--green)]" /> {pass.title}
                  </div>
                  <div className="mt-1 pl-[18px] text-[11.5px] leading-relaxed text-[var(--text-3)]">{pass.detail}</div>
                </div>
              ))}
              {report.passes.length === 0 && (
                <div className="bg-[var(--bg-content)] px-3.5 py-3 text-[11.5px] text-[var(--text-3)]">Завершённых проверок пока нет.</div>
              )}
            </div>
          </details>
        </section>

        <div className="flex items-center gap-2 px-1 text-[10.5px] text-[var(--text-3)]">
          <Radio size={10} className={analysing ? "animate-pulse text-[var(--blue)]" : "text-[var(--green)]"} />
          {analysing ? "Собираем live-сигналы Kubernetes…" : "Live analysis · обновляется автоматически"}
          <span className="ml-auto">Содержимое логов и Secrets не анализируется</span>
        </div>
      </div>
    </div>
  );
}

function SummaryMetric({
  label,
  value,
  tone,
  last = false,
}: {
  label: string;
  value: number;
  tone: "red" | "yellow" | "green" | "blue" | "muted";
  last?: boolean;
}) {
  const color = {
    red: "text-[var(--red)]",
    yellow: "text-[var(--yellow)]",
    green: "text-[var(--green)]",
    blue: "text-[var(--blue)]",
    muted: "text-[var(--text-2)]",
  }[tone];
  return (
    <div className={clsx("px-3.5 py-2.5", !last && "border-r border-[var(--border-subtle)]")}>
      <div className={clsx("text-[16px] font-semibold tabular-nums", color)}>{value}</div>
      <div className="mt-0.5 text-[11px] font-medium text-[var(--text-2)]">{label}</div>
    </div>
  );
}

function FindingSection({
  title,
  hint,
  findings,
  empty,
  onOpen,
}: {
  title: string;
  hint: string;
  findings: DiagnosticFinding[];
  empty?: React.ReactNode;
  onOpen: (target: DiagnosticTarget) => void;
}) {
  return (
    <section>
      <div className="mb-2 flex items-baseline gap-2">
        <h2 className="text-[12.5px] font-semibold text-[var(--text)]">{title}</h2>
        <span className="text-[10.5px] text-[var(--text-3)]">{hint}</span>
        {findings.length > 0 && <span className="ml-auto text-[10.5px] tabular-nums text-[var(--text-3)]">{findings.length}</span>}
      </div>
      {findings.length ? (
        <div className="space-y-2">
          {findings.map((finding) => <FindingCard key={finding.id} finding={finding} onOpen={onOpen} />)}
        </div>
      ) : empty ?? null}
    </section>
  );
}

const FINDING_STYLE: Record<DiagnosticSeverity, { icon: typeof CircleAlert; color: string; soft: string; label: string }> = {
  critical: { icon: CircleAlert, color: "var(--red)", soft: "var(--red-soft)", label: "Critical" },
  warning: { icon: TriangleAlert, color: "var(--yellow)", soft: "var(--yellow-soft)", label: "Warning" },
  info: { icon: Info, color: "var(--blue)", soft: "var(--blue-soft)", label: "Info" },
  recommendation: { icon: Lightbulb, color: "var(--purple)", soft: "color-mix(in srgb, var(--purple) 13%, transparent)", label: "Рекомендация" },
};

function actionLabel(item: DiagnosticTarget): string {
  if (item.tab === "logs") return item.kind === "Pod" ? "Открыть Logs Pod" : "Открыть Logs";
  if (item.tab === "events") return "Открыть Events";
  if (item.tab === "yaml") return "Проверить YAML";
  return `Открыть ${item.kind}`;
}

function FindingCard({ finding, onOpen }: { finding: DiagnosticFinding; onOpen: (target: DiagnosticTarget) => void }) {
  const style = FINDING_STYLE[finding.severity];
  const Icon = style.icon;
  return (
    <article
      className="overflow-hidden rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)]"
      style={{ boxShadow: `inset 3px 0 0 ${style.color}` }}
    >
      <div className="flex items-start gap-3 px-3.5 py-3">
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg" style={{ color: style.color, background: style.soft }}>
          <Icon size={14} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[12.5px] font-semibold">{finding.title}</h3>
            <span className="rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.05em]" style={{ color: style.color, background: style.soft }}>
              {style.label}
            </span>
            <span className="text-[10px] text-[var(--text-3)]">{finding.category}</span>
          </div>
          <p className="mt-1 text-[12px] leading-[1.5] text-[var(--text-2)]">{finding.summary}</p>
          {finding.evidence && finding.evidence.length > 0 && (
            <div className="selectable mt-2 overflow-hidden rounded-lg border border-[var(--panel-border)] bg-[var(--bg-content)]">
              {finding.evidence.map((line, index) => (
                <div key={`${finding.id}-${index}`} className="flex gap-2 border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-[10.5px] leading-relaxed text-[var(--text-3)] last:border-b-0">
                  <span className="mt-[6px] h-1 w-1 shrink-0 rounded-full" style={{ background: style.color }} />
                  <span className="mono break-words">{line}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        {finding.target && (
          <button
            type="button"
            onClick={() => onOpen(finding.target!)}
            className="flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
          >
            {finding.target.tab === "logs" ? <ScrollText size={11} /> : finding.target.tab === "yaml" ? <FileCode2 size={11} /> : <ExternalLink size={11} />}
            {actionLabel(finding.target)}
          </button>
        )}
      </div>
    </article>
  );
}
