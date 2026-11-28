import { schedulingRequests } from "./scheduling";
import { podBackendReady, endpointCounts, serviceSlices, ingressBackends, ingressServicePort } from "./networking";
import { labelsMatch } from "./selectors";
import type { K8sObject } from "./api";
import { ageOf, fmtBytes, fmtCpu, parseCpu, parseMem } from "./format";
import { podReadyCount, podStatus } from "./podstatus";
import { holdsCapacity, podResources } from "./requests";
import { eventCount, eventLastSeen, eventLastSeenMs } from "./events";
import { podUnlimited } from "./node";

export type DiagnosticSeverity = "critical" | "warning" | "info" | "recommendation";
export type DiagnosticTab = "overview" | "diagnostics" | "logs" | "yaml" | "events";

export interface DiagnosticTarget {
  kind: string;
  name: string;
  namespace?: string | null;
  tab?: DiagnosticTab;
}

export interface DiagnosticFinding {
  id: string;
  severity: DiagnosticSeverity;
  category: string;
  title: string;
  summary: string;
  evidence?: string[];
  target?: DiagnosticTarget;
}

export interface DiagnosticPass {
  id: string;
  title: string;
  detail: string;
}

export interface DiagnosticReport {
  findings: DiagnosticFinding[];
  passes: DiagnosticPass[];
  relatedResources: number;
}

export interface DiagnosticInput {
  kind: string;
  object: K8sObject;
  pods: K8sObject[];
  jobs: K8sObject[];
  nodes: K8sObject[];
  services: K8sObject[];
  endpointSlices: K8sObject[];
  secrets: K8sObject[];
  events: K8sObject[];
  podsReady: boolean;
  jobsReady: boolean;
  nodesReady: boolean;
  servicesReady: boolean;
  endpointSlicesReady: boolean;
  secretsReady: boolean;
  eventsReady: boolean;
  podMetric?: { cpu: number; mem: number };
  nodeMetric?: { cpu: number; mem: number };
}

export const DIAGNOSTIC_KINDS = new Set([
  "Pod",
  "Deployment",
  "StatefulSet",
  "DaemonSet",
  "ReplicaSet",
  "Job",
  "CronJob",
  "Service",
  "Ingress",
  "Node",
]);

const WORKLOAD_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob"]);
const CONTROLLER_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet"]);
const BAD_WAITING = /CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerConfigError|CreateContainerError|RunContainerError|InvalidImageName|StartError/i;
const IMPORTANT_EVENT = /Failed|BackOff|Unhealthy|Evict|OOM|Killing|Insufficient|NotReady|Error/i;

function target(object: K8sObject, kind = object.kind ?? "Resource", tab?: DiagnosticTab): DiagnosticTarget {
  return {
    kind,
    name: object.metadata.name,
    namespace: object.metadata.namespace ?? null,
    tab,
  };
}

function jobComplete(job: K8sObject): boolean {
  return (job.status?.conditions ?? []).some((condition: any) => condition.type === "Complete" && condition.status === "True");
}

export function diagnosticPodsFor(object: K8sObject, kind: string, pods: K8sObject[], jobs: K8sObject[]): K8sObject[] {
  const namespace = object.metadata.namespace ?? null;
  const candidates = pods.filter((pod) => (pod.metadata.namespace ?? null) === namespace);

  if (kind === "Pod") return candidates.filter((pod) => object.metadata.uid ? pod.metadata.uid === object.metadata.uid : pod.metadata.name === object.metadata.name);
  if (kind === "Service") {
    if (object.spec?.type === "ExternalName") return [];
    const selector = object.spec?.selector;
    return selector && Object.keys(selector).length ? candidates.filter((pod) => labelsMatch(pod.metadata.labels, selector)) : [];
  }
  if (!WORKLOAD_KINDS.has(kind)) return [];

  const selector = object.spec?.selector;
  if (selector && (selector.matchLabels || selector.matchExpressions || Object.keys(selector).length)) {
    return candidates.filter((pod) => labelsMatch(pod.metadata.labels, selector));
  }

  const uid = object.metadata.uid;
  if (!uid) return [];
  const jobUids = new Set(
    jobs
      .filter(
        (job) =>
          (job.metadata.namespace ?? null) === namespace &&
          (job.metadata.ownerReferences ?? []).some((owner) => owner.uid === uid),
      )
      .map((job) => job.metadata.uid)
      .filter(Boolean),
  );
  return candidates.filter((pod) =>
    (pod.metadata.ownerReferences ?? []).some(
      (owner) => owner.uid === uid || (owner.uid != null && jobUids.has(owner.uid)),
    ),
  );
}

function podTemplateSpec(object: K8sObject, kind: string): Record<string, any> | undefined {
  if (kind === "Pod") return object.spec;
  if (kind === "CronJob") return object.spec?.jobTemplate?.spec?.template?.spec;
  return object.spec?.template?.spec;
}

function ageMs(object: K8sObject): number {
  const created = object.metadata.creationTimestamp ? new Date(object.metadata.creationTimestamp).getTime() : NaN;
  return Number.isFinite(created) ? Math.max(0, Date.now() - created) : 0;
}

function addPodConfigurationChecks(
  report: DiagnosticReport,
  object: K8sObject,
  kind: string,
  allowProbeRecommendations: boolean,
) {
  const spec = podTemplateSpec(object, kind);
  const containers: any[] = spec?.containers ?? [];
  if (!containers.length) return;

  const withoutRequests = containers
    .filter((container) => !container.resources?.requests?.cpu && !container.resources?.requests?.memory)
    .map((container) => container.name);
  if (withoutRequests.length) {
    report.findings.push({
      id: "missing-requests",
      severity: "recommendation",
      category: "Ресурсы",
      title: "Не заданы resource requests",
      summary: "Планировщик не может заранее зарезервировать предсказуемый объём CPU и памяти для этих контейнеров.",
      evidence: withoutRequests.map((name) => `${name}: нет requests по CPU и memory`),
      target: target(object, kind, "yaml"),
    });
  } else {
    report.passes.push({ id: "requests", title: "Requests заданы", detail: "Для каждого прикладного контейнера заданы requests по CPU или памяти." });
  }

  if (!allowProbeRecommendations) return;
  const withoutReadiness = containers.filter((container) => !container.readinessProbe).map((container) => container.name);
  const withoutLiveness = containers.filter((container) => !container.livenessProbe).map((container) => container.name);
  if (withoutReadiness.length || withoutLiveness.length) {
    const evidence: string[] = [];
    if (withoutReadiness.length) evidence.push(`Нет readiness probe: ${withoutReadiness.join(", ")}`);
    if (withoutLiveness.length) evidence.push(`Нет liveness probe: ${withoutLiveness.join(", ")}`);
    report.findings.push({
      id: "missing-probes",
      severity: "recommendation",
      category: "Надёжность",
      title: "Probes настроены не полностью",
      summary: "Probes помогают Kubernetes не направлять трафик в нездоровый контейнер и автоматически восстанавливать его.",
      evidence,
      target: target(object, kind, "yaml"),
    });
  } else {
    report.passes.push({ id: "probes", title: "Probes настроены", detail: "У каждого прикладного контейнера настроены readiness- и liveness-пробы." });
  }
}

function addPodChecks(report: DiagnosticReport, input: DiagnosticInput) {
  const pod = input.object;
  const phase = pod.status?.phase ?? "Unknown";
  const ready = podReadyCount(pod);
  const statuses = [
    ...(pod.status?.initContainerStatuses ?? []),
    ...(pod.status?.containerStatuses ?? []),
  ];

  if (pod.metadata.deletionTimestamp) {
    report.findings.push({
      id: "terminating",
      severity: "info",
      category: "Жизненный цикл",
      title: "Pod в состоянии Terminating",
      summary: "Удаление уже запрошено. Kubernetes ожидает корректного завершения и очистки ресурсов.",
      target: target(pod, "Pod", "events"),
    });
  }

  if (phase === "Failed" || /Evicted|NodeLost/i.test(pod.status?.reason ?? "")) {
    report.findings.push({
      id: "pod-failed",
      severity: "critical",
      category: "Жизненный цикл",
      title: `Pod: ${pod.status?.reason ?? "Failed"}`,
      summary: "Pod перешёл в конечное состояние ошибки и самостоятельно уже не восстановится.",
      evidence: pod.status?.message ? [pod.status.message] : undefined,
      target: target(pod, "Pod", "logs"),
    });
  } else if (phase === "Succeeded") {
    report.passes.push({ id: "completed", title: "Успешно завершён", detail: "Pod завершил выполнение с успешным статусом." });
  }

  const scheduled = (pod.status?.conditions ?? []).find((condition: any) => condition.type === "PodScheduled");
  if (scheduled?.status === "False") {
    report.findings.push({
      id: "not-scheduled",
      severity: "critical",
      category: "Планирование",
      title: scheduled.reason ?? "Pod не удаётся запланировать",
      summary: "Планировщик не смог подобрать подходящий Node для этого Pod.",
      evidence: scheduled.message ? [scheduled.message] : undefined,
      target: target(pod, "Pod", "events"),
    });
  } else if (pod.spec?.nodeName) {
    report.passes.push({ id: "scheduled", title: "Назначен на Node", detail: `Pod назначен на Node ${pod.spec.nodeName}.` });
  }

  let restartFinding = false;
  for (const status of statuses) {
    const waiting = status.state?.waiting;
    const terminated = status.state?.terminated;
    const previous = status.lastState?.terminated;
    if (waiting?.reason) {
      const severe = BAD_WAITING.test(waiting.reason);
      const starting = /ContainerCreating|PodInitializing/i.test(waiting.reason) && ageMs(pod) < 2 * 60_000;
      report.findings.push({
        id: `waiting-${status.name}`,
        severity: severe ? "critical" : starting ? "info" : "warning",
        category: "Container",
        title: `${status.name}: ${waiting.reason}`,
        summary: severe
          ? "Контейнер не может успешно запуститься."
          : starting
            ? "Контейнер находится в нормальном процессе запуска."
            : "Контейнер всё ещё ожидает запуска.",
        evidence: waiting.message ? [waiting.message] : undefined,
        target: target(pod, "Pod", "logs"),
      });
    }
    if (terminated && Number(terminated.exitCode ?? 0) !== 0) {
      report.findings.push({
        id: `terminated-${status.name}`,
        severity: "critical",
        category: "Container",
        title: `${status.name}: ${terminated.reason ?? "завершён"}`,
        summary: `Текущий процесс контейнера завершился с кодом ${terminated.exitCode ?? "?"}.`,
        evidence: terminated.signal ? [`Сигнал: ${terminated.signal}`] : undefined,
        target: target(pod, "Pod", "logs"),
      });
    }
    if ((status.restartCount ?? 0) > 0 && previous) {
      restartFinding = true;
      const oom = previous.reason === "OOMKilled";
      report.findings.push({
        id: `restart-${status.name}`,
        severity: oom || (status.restartCount ?? 0) >= 5 ? "critical" : "warning",
        category: "Container",
        title: `${status.name}: перезапусков — ${status.restartCount}`,
        summary: oom
          ? "Предыдущий процесс превысил лимит памяти и был принудительно завершён."
          : `Предыдущее завершение: ${previous.reason ?? "Error"}, код ${previous.exitCode ?? "?"}.`,
        evidence: previous.finishedAt ? [`Последнее завершение: ${previous.finishedAt}`] : undefined,
        target: target(pod, "Pod", "logs"),
      });
    }
  }

  if (!restartFinding && ready.restarts === 0) {
    report.passes.push({ id: "no-restarts", title: "Container не перезапускались", detail: "Перезапусков прикладных контейнеров не обнаружено." });
  }

  if (phase === "Running" && ready.total > 0) {
    if (ready.ready === ready.total) {
      report.passes.push({ id: "containers-ready", title: "Все container готовы", detail: `Все прикладные контейнеры готовы: ${ready.ready}/${ready.total}.` });
    } else {
      const condition = (pod.status?.conditions ?? []).find((item: any) => item.type === "Ready");
      report.findings.push({
        id: "containers-not-ready",
        severity: "warning",
        category: "Готовность",
        title: `Не готовы container: ${ready.total - ready.ready}`,
        summary: "Pod работает, но пока не должен получать обычный пользовательский трафик.",
        evidence: condition?.message ? [condition.message] : undefined,
        target: target(pod, "Pod", "logs"),
      });
    }
  }

  const node = input.nodesReady ? input.nodes.find((item) => item.metadata.name === pod.spec?.nodeName) : undefined;
  const pressures = (node?.status?.conditions ?? []).filter(
    (condition: any) => ["MemoryPressure", "DiskPressure", "PIDPressure", "NetworkUnavailable"].includes(condition.type) && condition.status === "True",
  );
  if (node && pressures.length) {
    report.findings.push({
      id: "node-pressure",
      severity: "warning",
      category: "Node",
      title: `Node ${node.metadata.name}: активный pressure`,
      summary: "Состояние Node может привести к throttling, Eviction, проблемам сети или невозможности запланировать новые Pod.",
      evidence: pressures.map((condition: any) => `${condition.type}: ${condition.reason ?? condition.message ?? "активно"}`),
      target: target(node, "Node"),
    });
  }

  if (input.podMetric) {
    const limits = podResources(pod, "limits");
    if (limits.mem > 0 && !podUnlimited(pod, "memory") && input.podMetric.mem / limits.mem >= 0.9) {
      report.findings.push({
        id: "memory-near-limit",
        severity: "warning",
        category: "Ресурсы",
        title: "Потребление memory близко к limit",
        summary: `Используется ${fmtBytes(input.podMetric.mem)} из лимита ${fmtBytes(limits.mem)}. Дальнейший рост может привести к OOMKilled.`,
        target: target(pod, "Pod", "yaml"),
      });
    }
  }

  const controlledByJob = (pod.metadata.ownerReferences ?? []).some((owner) => owner.kind === "Job");
  addPodConfigurationChecks(report, pod, "Pod", !controlledByJob && phase !== "Succeeded");
  report.relatedResources = node ? 1 : 0;
}

function workloadDesired(object: K8sObject, kind: string): { desired: number; ready: number; label: string } | null {
  if (kind === "DaemonSet") {
    return {
      desired: Number(object.status?.desiredNumberScheduled ?? 0),
      ready: Number(object.status?.numberReady ?? 0),
      label: "запланировано",
    };
  }
  if (kind === "Job" || kind === "CronJob") return null;
  return {
    desired: Number(object.spec?.replicas ?? 1),
    ready: Number(object.status?.readyReplicas ?? 0),
    label: "готово",
  };
}

function addWorkloadChecks(report: DiagnosticReport, input: DiagnosticInput) {
  const object = input.object;
  const kind = input.kind;
  const pods = diagnosticPodsFor(object, kind, input.pods, input.jobs);
  report.relatedResources = pods.length;

  const generation = Number((object.metadata as any).generation ?? 0);
  const observed = Number(object.status?.observedGeneration ?? 0);
  if (generation > 0 && observed > 0 && observed < generation) {
    report.findings.push({
      id: "generation-pending",
      severity: "warning",
      category: "Controller",
      title: "Последнее изменение ещё не обработано",
      summary: `Controller ещё не обработал последнюю версию ресурса: observed generation ${observed}, текущая generation ${generation}.`,
      target: target(object, kind, "events"),
    });
  } else if (generation > 0 && observed >= generation) {
    report.passes.push({ id: "generation", title: "Актуальная generation обработана", detail: `Controller обработал актуальную generation ${generation}.` });
  }

  const failureConditions = (object.status?.conditions ?? []).filter((condition: any) => {
    if (condition.status === "True") return ["Failed", "ReplicaFailure"].includes(condition.type);
    return ["Available", "Progressing", "Ready"].includes(condition.type) && condition.status === "False";
  });
  for (const condition of failureConditions) {
    const critical = condition.reason === "ProgressDeadlineExceeded" || condition.type === "Failed" || condition.type === "ReplicaFailure";
    report.findings.push({
      id: `condition-${condition.type}-${condition.reason ?? "unknown"}`,
      severity: critical ? "critical" : "warning",
      category: "Controller",
      title: condition.reason ?? `${condition.type}=${condition.status}`,
      summary: `${kind} сообщает о нездоровом состоянии ${condition.type}.`,
      evidence: condition.message ? [condition.message] : undefined,
      target: target(object, kind, "events"),
    });
  }
  if (!failureConditions.length && (object.status?.conditions ?? []).length) {
    report.passes.push({ id: "conditions", title: "Conditions controller в норме", detail: "Активных ошибочных состояний Controller не обнаружено." });
  }

  if (kind === "Job") {
    const desiredCompletions = Number(object.spec?.completions ?? 1);
    const succeeded = Number(object.status?.succeeded ?? 0);
    const active = Number(object.status?.active ?? 0);
    const failed = Number(object.status?.failed ?? 0);
    const complete = (object.status?.conditions ?? []).some(
      (condition: any) => condition.type === "Complete" && condition.status === "True",
    );
    if (complete || succeeded >= desiredCompletions) {
      report.passes.push({
        id: "job-complete",
        title: "Job завершён",
        detail: `Успешно завершено ${succeeded} из ${desiredCompletions} требуемых выполнений.`,
      });
    } else if (!failureConditions.length && active > 0) {
      report.findings.push({
        id: "job-running",
        severity: "info",
        category: "Жизненный цикл",
        title: "Job выполняется",
        summary: `Активных Pod: ${active}. Успешных выполнений: ${succeeded} из ${desiredCompletions}.`,
        target: target(object, kind, "events"),
      });
    } else if (!failureConditions.length && failed > 0) {
      report.findings.push({
        id: "job-retrying",
        severity: "warning",
        category: "Жизненный цикл",
        title: "У Job есть неудачные попытки",
        summary: `Неудачных попыток Pod: ${failed}. Сейчас у Job нет активного Pod.`,
        target: target(object, kind, "events"),
      });
    } else if (!failureConditions.length && ageMs(object) < 2 * 60_000) {
      report.findings.push({
        id: "job-starting",
        severity: "info",
        category: "Жизненный цикл",
        title: "Job запускается",
        summary: "Controller пока не создал активный Pod — для нового Job это нормальное переходное состояние.",
        target: target(object, kind, "events"),
      });
    }
  }

  const desired = workloadDesired(object, kind);
  if (desired) {
    if (desired.desired === 0 && CONTROLLER_KINDS.has(kind)) {
      report.findings.push({
        id: "scaled-zero",
        severity: "info",
        category: "Ресурсы",
        title: "Workload масштабирован до нуля",
        summary: "В текущей конфигурации реплики не должны обслуживать трафик.",
        target: target(object, kind, "yaml"),
      });
    } else if (desired.ready < desired.desired) {
      const starting = ageMs(object) < 2 * 60_000 && !failureConditions.length;
      report.findings.push({
        id: "replicas-unavailable",
        severity: starting ? "info" : desired.ready === 0 && desired.desired > 0 ? "critical" : "warning",
        category: "Доступность",
        title: starting ? `Rollout запускается · replicas ${desired.label}: ${desired.ready} из ${desired.desired}` : `Replicas ${desired.label}: ${desired.ready} из ${desired.desired}`,
        summary: starting
          ? "Ресурс находится в нормальном окне запуска. Диагностика продолжит следить за его состоянием."
          : desired.ready === 0
            ? "Сейчас у Workload нет ни одной готовой реплики для обслуживания нагрузки."
            : "Workload работает с меньшим количеством готовых реплик, чем задано.",
        target: target(object, kind, "events"),
      });
    } else {
      report.passes.push({ id: "replicas", title: "Все нужные replicas готовы", detail: `Готовые реплики: ${desired.ready} из ${desired.desired}.` });
    }
  }

  if (kind === "CronJob" && object.spec?.suspend) {
    report.findings.push({
      id: "cron-suspended",
      severity: "info",
      category: "Расписание",
      title: "CronJob приостановлен",
      summary: "Новые Job не будут запускаться, пока CronJob не будет возобновлён.",
      target: target(object, kind, "yaml"),
    });
  }

  const completedJobs = new Set(
    [...(kind === "Job" && jobComplete(object) ? [object] : []), ...input.jobs.filter(jobComplete)]
      .map((job) => job.metadata.uid)
      .filter(Boolean),
  );
  const supersededAttempt = (pod: K8sObject) =>
    pod.status?.phase === "Failed" &&
    (pod.metadata.ownerReferences ?? []).some((owner) => owner.kind === "Job" && owner.uid != null && completedJobs.has(owner.uid));
  const unhealthy = pods.filter((pod) => {
    if (supersededAttempt(pod)) return false;
    const status = podStatus(pod);
    return status.tone === "red" || (status.tone === "yellow" && !["ContainerCreating", "PodInitializing", "Terminating"].includes(status.text));
  });
  if (input.podsReady && (kind !== "CronJob" || input.jobsReady) && unhealthy.length) {
    const critical = unhealthy.some((pod) => podStatus(pod).tone === "red");
    const first = unhealthy[0];
    report.findings.push({
      id: "unhealthy-pods",
      severity: critical ? "critical" : "warning",
      category: "Pods",
      title: `Связанные Pod требуют внимания: ${unhealthy.length}`,
      summary: "Один или несколько Pod, созданных этим Workload, находятся в нездоровом состоянии.",
      evidence: unhealthy.slice(0, 6).map((pod) => `${pod.metadata.name}: ${podStatus(pod).text}`),
      target: target(first, "Pod", "logs"),
    });
  } else if (input.podsReady && (kind !== "CronJob" || input.jobsReady) && pods.length) {
    report.passes.push({ id: "pods", title: "Связанные Pod в норме", detail: `Связанных Pod без активных ошибок: ${pods.length}.` });
  }

  addPodConfigurationChecks(report, object, kind, CONTROLLER_KINDS.has(kind));
}

function addServiceChecks(report: DiagnosticReport, input: DiagnosticInput) {
  const service = input.object;
  const namespace = service.metadata.namespace ?? null;
  const pods = diagnosticPodsFor(service, "Service", input.pods, input.jobs);
  const slices = serviceSlices(service.metadata.name, namespace, input.endpointSlices);
  const endpoints = endpointCounts(slices);
  report.relatedResources = pods.length + slices.length;

  if (!(service.spec?.ports ?? []).length && service.spec?.type !== "ExternalName" && service.spec?.clusterIP !== "None") {
    report.findings.push({
      id: "no-ports",
      severity: "critical",
      category: "Маршрутизация",
      title: "У Service нет портов",
      summary: "Клиенты не смогут обратиться к Service, пока не будет настроен хотя бы один порт.",
      target: target(service, "Service", "yaml"),
    });
  } else if (service.spec?.ports?.length) {
    const portCount = service.spec.ports.length;
    report.passes.push({ id: "ports", title: "Порты настроены", detail: `Настроено портов Service: ${portCount}.` });
  }

  const selector = service.spec?.type === "ExternalName" ? undefined : service.spec?.selector;
  if (!selector || !Object.keys(selector).length) {
    report.findings.push({
      id: "selectorless",
      severity: "info",
      category: "Маршрутизация",
      title: service.spec?.type === "ExternalName" ? "ExternalName Service" : "Service без selector",
      summary: service.spec?.type === "ExternalName"
        ? `Трафик направляется на ${service.spec?.externalName ?? "внешнее DNS-имя"}; наличие Pod здесь не ожидается.`
        : "Backend-адреса необходимо явно управлять через EndpointSlice.",
      target: target(service, "Service", "yaml"),
    });
  } else if (input.podsReady && !pods.length) {
    report.findings.push({
      id: "selector-no-pods",
      severity: "critical",
      category: "Маршрутизация",
      title: "Selector не находит ни одного Pod",
      summary: "Selector Service не находит ни одного Pod, поэтому принимать трафик сейчас некому.",
      evidence: Object.entries(selector).map(([key, value]) => `${key}=${value}`),
      target: target(service, "Service", "yaml"),
    });
  } else if (input.podsReady) {
    const readyPods = pods.filter(podBackendReady);
    if (!readyPods.length) {
      report.findings.push({
        id: "no-ready-pods",
        severity: service.spec?.publishNotReadyAddresses ? "warning" : "critical",
        category: "Доступность",
        title: "Ни один выбранный Pod не готов",
        summary: `Selector находит Pod: ${pods.length}, но нет Running Pod с Ready=True без удаления. Публикация endpoint проверяется отдельно.`,
        evidence: pods.slice(0, 6).map((pod) => `${pod.metadata.name}: ${podStatus(pod).text}`),
        target: target(pods[0], "Pod", "logs"),
      });
    } else if (readyPods.length < pods.length) {
      report.findings.push({
        id: "some-unready-pods",
        severity: "warning",
        category: "Доступность",
        title: `Готово выбранных Pod: ${readyPods.length} из ${pods.length}`,
        summary: "Часть выбранных Pod не сообщает Ready=True или завершается. Это не проверка доступности endpoint по сети.",
        target: target(pods.find((pod) => !readyPods.includes(pod)) ?? pods[0], "Pod", "logs"),
      });
    } else {
      report.passes.push({ id: "selected-pods", title: "Выбранные Pod готовы", detail: `Все выбранные Selector Pod готовы: ${readyPods.length}.` });
    }
  }

  if (service.spec?.publishNotReadyAddresses) {
    report.findings.push({ id: "publish-not-ready", severity: "info", category: "Сеть",
      title: "Публикуются неготовые адреса",
      summary: "publishNotReadyAddresses включён: Ready в EndpointSlice не подтверждает готовность приложения." });
  }
  if (input.endpointSlicesReady && service.spec?.type !== "ExternalName") {
    const ports = service.spec?.ports?.length ? service.spec.ports : [undefined];
    for (const [index, port] of ports.entries()) {
      const counts = port ? endpointCounts(slices, port) : endpoints;
      const label = port ? `${port.name || port.port}/${port.protocol ?? "TCP"}` : "DNS-адреса";
      if (counts.ready === 0) {
        const publishing = ageMs(service) < 60_000 && !!selector && pods.length > 0;
        report.findings.push({ id: `no-ready-endpoints-${index}`,
          severity: publishing ? "info" : counts.draining ? "warning" : "critical", category: "Сеть",
          title: `${label}: ${publishing ? "endpoints публикуются" : "нет готовых endpoints"}`,
          summary: counts.draining
            ? "Есть завершающиеся endpoint с serving=True. Обычных Ready endpoint нет; обработка трафика зависит от потребителя."
            : publishing ? "Service создан недавно; публикация EndpointSlice может ещё продолжаться."
            : "Для этого порта Service не опубликованы готовые EndpointSlice-адреса.",
          evidence: [`готово ${counts.ready} из ${counts.total} уникальных endpoints`], target: target(service, "Service", "events") });
      } else report.passes.push({ id: `endpoints-${index}`, title: `${label}: готовые endpoints опубликованы`,
        detail: `Уникальные EndpointSlice-адреса: ${counts.ready} из ${counts.total}. Доступность приложения по сети не проверялась.` });
    }
  }

  if (service.spec?.type === "LoadBalancer" && !(service.status?.loadBalancer?.ingress ?? []).length && ageMs(service) > 120_000) {
    report.findings.push({
      id: "loadbalancer-pending",
      severity: "warning",
      category: "Сеть",
      title: "Адрес LoadBalancer ещё не назначен",
      summary: "Cloud- или LoadBalancer Controller пока не опубликовал внешний адрес.",
      target: target(service, "Service", "events"),
    });
  }
}

function addIngressChecks(report: DiagnosticReport, input: DiagnosticInput) {
  const ingress = input.object;
  const namespace = ingress.metadata.namespace ?? null;
  const backends = ingressBackends(ingress);
  const relatedServices = new Map<string, K8sObject>();

  if (!backends.length) {
    report.findings.push({
      id: "no-routes",
      severity: "critical",
      category: "Маршрутизация",
      title: "У Ingress нет маршрутов к backend",
      summary: "Не настроен ни default backend, ни HTTP path, способный принять трафик.",
      target: target(ingress, "Ingress", "yaml"),
    });
  }

  for (const [backendIndex, backend] of backends.entries()) {
    if (backend.resource) {
      report.findings.push({ id: `resource-backend-${backendIndex}`, severity: "info", category: "Маршрутизация",
        title: `Resource backend: ${backend.resource.kind}/${backend.resource.name}`,
        summary: "Маршрут обслуживается ресурсом, а не Service. Поддержка и готовность зависят от Ingress Controller; здесь не проверены.",
        target: target(ingress, "Ingress", "yaml") });
      continue;
    }
    if (!backend.service) {
      report.findings.push({ id: `invalid-backend-${backendIndex}`, severity: "critical", category: "Маршрутизация",
        title: "Backend не настроен", summary: "HTTP path не указывает ни Service, ни resource backend.", target: target(ingress, "Ingress", "yaml") });
      continue;
    }
    const service = input.services.find(
      (item) => (item.metadata.namespace ?? null) === namespace && item.metadata.name === backend.service,
    );
    const route = `${backend.host}${backend.path} → ${backend.service}:${backend.port ?? "?"}`;
    if (!service && input.servicesReady) {
      report.findings.push({
        id: `missing-service-${backend.service}-${backendIndex}`,
        severity: "critical",
        category: "Маршрутизация",
        title: `Service ${backend.service} не существует`,
        summary: "Запросы по этому маршруту не смогут попасть в Kubernetes Service.",
        evidence: [route],
        target: target(ingress, "Ingress", "yaml"),
      });
      continue;
    }
    if (!service) continue;
    relatedServices.set(service.metadata.name, service);
    if (service.spec?.type === "ExternalName") {
      report.findings.push({ id: `external-backend-${backendIndex}`, severity: "info", category: "Маршрутизация",
        title: `ExternalName backend: ${service.spec.externalName}`,
        summary: "Внешний DNS backend не требует EndpointSlice. Его разрешение, порт и поддержка Controller здесь не проверены.", evidence: [route] });
      continue;
    }
    const servicePort = ingressServicePort(service, backend.port);
    if (!servicePort) {
      report.findings.push({
        id: `missing-port-${backend.service}-${backend.port}-${backendIndex}`,
        severity: "critical",
        category: "Маршрутизация",
        title: `Порт ${backend.port ?? "?"} отсутствует в Service ${backend.service}`,
        summary: "Ingress backend ссылается на порт Service, которого нет в конфигурации.",
        evidence: [route],
        target: target(service, "Service", "yaml"),
      });
      continue;
    }
    if (input.endpointSlicesReady) {
      const counts = endpointCounts(serviceSlices(service.metadata.name, namespace, input.endpointSlices), servicePort);
      if (counts.ready === 0) {
        report.findings.push({
          id: `backend-empty-${backend.service}-${backendIndex}`,
          severity: counts.draining ? "warning" : "critical",
          category: "Доступность",
          title: `${backend.service}:${backend.port}: нет готовых endpoints`,
          summary: counts.draining ? "Для этого порта остались только завершающиеся serving endpoint; поддержка зависит от Controller." : "Для порта этого маршрута нет готовых endpoint. Endpoint другого порта не обеспечивает работу маршрута.",
          evidence: [route],
          target: target(service, "Service"),
        });
      }
    }
  }

  if (input.servicesReady && backends.length && backends.every((b) => b.service && relatedServices.get(b.service)?.spec?.type !== "ExternalName") && !report.findings.some((finding) => ["Маршрутизация", "Доступность"].includes(finding.category) && finding.severity === "critical")) {
    report.passes.push({ id: "routes", title: "Маршруты разрешаются", detail: `Маршруты указывают на существующие порты Service: ${backends.length}.` });
  }

  const tlsNames = [...new Set((ingress.spec?.tls ?? []).map((tls: any) => tls.secretName).filter(Boolean))] as string[];
  if (input.secretsReady && tlsNames.length) {
    const missing = tlsNames.filter(
      (name) => !input.secrets.some((secret) => (secret.metadata.namespace ?? null) === namespace && secret.metadata.name === name),
    );
    if (missing.length) {
      report.findings.push({
        id: "missing-tls-secrets",
        severity: "critical",
        category: "TLS",
        title: "TLS Secret не найден",
        summary: "Ingress Controller не сможет загрузить настроенный TLS-сертификат.",
        evidence: missing,
        target: target(ingress, "Ingress", "yaml"),
      });
    } else {
      report.passes.push({ id: "tls", title: "TLS Secrets найдены", detail: `Все указанные TLS Secret присутствуют: ${tlsNames.length}.` });
    }
  }

  if (!(ingress.status?.loadBalancer?.ingress ?? []).length && ageMs(ingress) > 120_000) {
    report.findings.push({
      id: "ingress-address-pending",
      severity: "warning",
      category: "Сеть",
      title: "Адрес Ingress не опубликован",
      summary: "Ingress Controller пока не сообщил внешний IP-адрес или hostname.",
      target: target(ingress, "Ingress", "events"),
    });
  }

  report.relatedResources = relatedServices.size + [...relatedServices.values()].reduce(
    (count, service) => count + serviceSlices(service.metadata.name, namespace, input.endpointSlices).length,
    0,
  );
}

function addNodeChecks(report: DiagnosticReport, input: DiagnosticInput) {
  const node = input.object;
  const conditions: any[] = node.status?.conditions ?? [];
  const ready = conditions.find((condition) => condition.type === "Ready");
  if (ready?.status !== "True") {
    report.findings.push({
      id: "node-not-ready",
      severity: "critical",
      category: "Node",
      title: "Node не готов",
      summary: "Kubelet не сообщает здоровое состояние Ready для этого Node.",
      evidence: ready?.message || ready?.reason ? [ready.message ?? ready.reason] : undefined,
      target: target(node, "Node", "events"),
    });
  } else {
    report.passes.push({ id: "node-ready", title: "Kubelet готов", detail: "Node сообщает состояние Ready=True." });
  }

  const pressures = conditions.filter(
    (condition) => ["MemoryPressure", "DiskPressure", "PIDPressure", "NetworkUnavailable"].includes(condition.type) && condition.status === "True",
  );
  if (pressures.length) {
    report.findings.push({
      id: "pressure",
      severity: "critical",
      category: "Ресурсы",
      title: `Активно: ${pressures.map((condition) => condition.type).join(", ")}`,
      summary: "Node сообщает об активной нехватке ресурсов или проблеме сети.",
      evidence: pressures.map((condition) => `${condition.type}: ${condition.reason ?? condition.message ?? "активно"}`),
      target: target(node, "Node", "events"),
    });
  } else if (["MemoryPressure", "DiskPressure", "PIDPressure"].every((type) => conditions.some((c) => c.type === type && c.status === "False")) && !conditions.some((c) => c.type === "NetworkUnavailable" && c.status !== "False")) {
    report.passes.push({ id: "pressure", title: "Pressure на Node нет", detail: "MemoryPressure, DiskPressure и PIDPressure=False; NetworkUnavailable не сообщает об активной проблеме." });
  }

  if (["MemoryPressure", "DiskPressure", "PIDPressure"].some((type) => !conditions.some((c) => c.type === type && ["True", "False"].includes(c.status))) || conditions.some((c) => c.type === "NetworkUnavailable" && !["True", "False"].includes(c.status))) {
    report.findings.push({ id: "pressure-unknown", severity: "warning", category: "Node", title: "Статус pressure на Node неполный", summary: "Часть условий отсутствует или имеет статус Unknown; отсутствие pressure не подтверждено.", target: target(node, "Node") });
  }
  if (!input.podsReady) {
    report.findings.push({ id: "node-capacity-unknown", severity: "info", category: "Ресурсы", title: "Нет данных о requests Pod", summary: "Нет актуального полного списка Pod на узле; requests и свободные Pod-слоты не рассчитаны.", target: target(node, "Node") });
  }

  if (node.spec?.unschedulable) {
    report.findings.push({
      id: "cordoned",
      severity: "info",
      category: "Планирование",
      title: "К Node применён Cordon",
      summary: "Планировщик не будет размещать новые Pod на этом Node.",
      target: target(node, "Node", "yaml"),
    });
  }

  const scheduledPods = input.podsReady
    ? input.pods.filter((pod) => pod.spec?.nodeName === node.metadata.name && holdsCapacity(pod))
    : [];
  const unhealthy = scheduledPods.filter((pod) => podStatus(pod).tone === "red");
  report.relatedResources = scheduledPods.length;
  if (input.podsReady && unhealthy.length) {
    report.findings.push({
      id: "unhealthy-node-pods",
      severity: "warning",
      category: "Pods",
      title: `Нездоровых Pod на этой ноде: ${unhealthy.length}`,
      summary: "Некоторые Workload на этом Node сообщают об активных ошибках.",
      evidence: unhealthy.slice(0, 6).map((pod) => `${pod.metadata.namespace}/${pod.metadata.name}: ${podStatus(pod).text}`),
      target: target(unhealthy[0], "Pod", "logs"),
    });
  } else if (input.podsReady && scheduledPods.length) {
    report.passes.push({ id: "node-pods", title: "Pod на ноде стабильны", detail: `Активных Pod без критического статуса: ${scheduledPods.length}.` });
  }

  const allocCpu = parseCpu(node.status?.allocatable?.cpu);
  const allocMem = parseMem(node.status?.allocatable?.memory);
  const requested = scheduledPods.reduce((sum, pod) => { const r = schedulingRequests(pod); return { cpu: sum.cpu + r.cpu, mem: sum.mem + r.mem }; }, { cpu: 0, mem: 0 });
  const reqCpuPct = allocCpu > 0 ? requested.cpu / allocCpu : 0;
  const reqMemPct = allocMem > 0 ? requested.mem / allocMem : 0;
  if (reqCpuPct > 1 || reqMemPct > 1) {
    report.findings.push({
      id: "requests-overcommitted",
      severity: "critical",
      category: "Ресурсы",
      title: "Requests превышают allocatable",
      summary: `Запрошено от allocatable: CPU ${Math.round(reqCpuPct * 100)}% · Memory ${Math.round(reqMemPct * 100)}%.`,
      target: target(node, "Node"),
    });
  } else if (reqCpuPct >= 0.9 || reqMemPct >= 0.9) {
    report.findings.push({
      id: "requests-near-capacity",
      severity: "warning",
      category: "Ресурсы",
      title: "Почти не осталось ёмкости для планирования",
      summary: `Запрошено от allocatable: CPU ${Math.round(reqCpuPct * 100)}% · Memory ${Math.round(reqMemPct * 100)}%. Свободного места для новых Pod почти не осталось.`,
      target: target(node, "Node"),
    });
  } else if (input.podsReady && allocCpu > 0 && allocMem > 0) {
    report.passes.push({
      id: "node-requests",
      title: "Requests укладываются в allocatable",
      detail: `От allocatable запрошено: CPU ${Math.round(reqCpuPct * 100)}% · Memory ${Math.round(reqMemPct * 100)}%.`,
    });
  }

  if (input.nodeMetric && allocCpu > 0 && allocMem > 0) {
    const cpuPct = input.nodeMetric.cpu / allocCpu;
    const memPct = input.nodeMetric.mem / allocMem;
    if (cpuPct >= 0.9 || memPct >= 0.9) {
      report.findings.push({
        id: "node-utilization",
        severity: "warning",
        category: "Ресурсы",
        title: "Высокая загрузка Node",
        summary: `Текущая нагрузка высокая: CPU ${Math.round(cpuPct * 100)}% (${fmtCpu(input.nodeMetric.cpu)}) · Memory ${Math.round(memPct * 100)}% (${fmtBytes(input.nodeMetric.mem)}).`,
        target: target(node, "Node"),
      });
    }
  }

  const noRequests = scheduledPods.filter((pod) => {
    const requests = schedulingRequests(pod);
    return requests.cpu === 0 && requests.mem === 0;
  });
  if (noRequests.length) {
    report.findings.push({
      id: "node-pods-no-requests",
      severity: "recommendation",
      category: "Ресурсы",
      title: `Pod без requests: ${noRequests.length}`,
      summary: "Эти Pod не учитываются в расчёте зарезервированной ёмкости планировщика.",
      evidence: noRequests.slice(0, 6).map((pod) => `${pod.metadata.namespace}/${pod.metadata.name}`),
      target: target(noRequests[0], "Pod", "yaml"),
    });
  }
}

function addWarningEvents(report: DiagnosticReport, input: DiagnosticInput) {
  if (!input.eventsReady) return;
  const warnings = input.events
    .filter((event: any) => event.type === "Warning")
    .sort((a: any, b: any) => eventLastSeenMs(b) - eventLastSeenMs(a));
  if (!warnings.length) {
    report.passes.push({ id: "events", title: "Нет Warning Events", detail: "Kubernetes не сообщает сохранённых Warning Events для проверенных ресурсов." });
    return;
  }

  const timestampOf = eventLastSeen;
  const now = Date.now();
  const isRecent = (event: any) => {
    const timestamp = timestampOf(event);
    if (!timestamp) return true;
    const time = new Date(timestamp).getTime();
    return Number.isNaN(time) || now - time <= 15 * 60_000;
  };
  const recent = warnings.filter(isRecent);
  const important = recent.some((event: any) => IMPORTANT_EVENT.test(`${event.reason ?? ""} ${event.message ?? ""}`));
  const count = warnings.reduce((sum: number, event: any) => sum + eventCount(event), 0);
  report.findings.push({
    id: "warning-events",
    severity: important ? "critical" : recent.length ? "warning" : "info",
    category: "Events",
    title: `Сохранено Warning Events: ${count}`,
    summary: recent.length
      ? `Недавних событий: ${recent.length}. Kubernetes Events содержат прямые сообщения от control plane и kubelet.`
      : "Эти события старше 15 минут и могут относиться к уже решённой проблеме.",
    evidence: warnings.slice(0, 6).map((event: any) => {
      const involved = event.involvedObject?.name ? `${event.involvedObject.kind ?? "Object"}/${event.involvedObject.name}` : "Resource";
      const timestamp = timestampOf(event);
      const age = timestamp ? ` · ${ageOf(timestamp)} назад` : "";
      return `${event.reason ?? "Warning"} · ${involved}${age} · ${event.message ?? "Нет сообщения"}`;
    }),
    target: target(input.object, input.kind, "events"),
  });
}

export function diagnoseResource(input: DiagnosticInput): DiagnosticReport {
  const report: DiagnosticReport = { findings: [], passes: [], relatedResources: 0 };
  if (input.kind === "Pod") addPodChecks(report, input);
  else if (WORKLOAD_KINDS.has(input.kind)) addWorkloadChecks(report, input);
  else if (input.kind === "Service") addServiceChecks(report, input);
  else if (input.kind === "Ingress") addIngressChecks(report, input);
  else if (input.kind === "Node") addNodeChecks(report, input);

  addWarningEvents(report, input);

  const rank: Record<DiagnosticSeverity, number> = { critical: 0, warning: 1, info: 2, recommendation: 3 };
  report.findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.category.localeCompare(b.category));
  return report;
}

export function formatDiagnosticReport(
  report: DiagnosticReport,
  context: string,
  kind: string,
  namespace: string | null | undefined,
  name: string,
  unavailable: string[],
): string {
  const critical = report.findings.filter((finding) => finding.severity === "critical").length;
  const warnings = report.findings.filter((finding) => finding.severity === "warning").length;
  const verdict = critical ? "ТРЕБУЮТСЯ ДЕЙСТВИЯ" : warnings ? "РЕКОМЕНДУЕТСЯ ПРОВЕРКА" : unavailable.length ? "ЧАСТИЧНЫЙ АНАЛИЗ" : "АКТИВНЫХ ПРОБЛЕМ НЕТ";
  const lines = [
    "Диагностика Kaptan",
    `Ресурс: ${kind} ${namespace ? `${namespace}/` : ""}${name}`,
    `Context: ${context}`,
    `Создан: ${new Date().toISOString()}`,
    `Итог: ${verdict}`,
    `Проверок: ${report.passes.length + report.findings.length} · Critical: ${critical} · Warning: ${warnings}`,
  ];

  if (unavailable.length) {
    lines.push("", "Недоступные сигналы:", ...unavailable.map((signal) => `- ${signal}`));
  }
  if (report.findings.length) {
    lines.push("", "Обнаружено:");
    for (const finding of report.findings) {
      lines.push(`- [${finding.severity.toUpperCase()}] ${finding.title}: ${finding.summary}`);
      for (const evidence of finding.evidence ?? []) lines.push(`  - ${evidence}`);
    }
  }
  if (report.passes.length) {
    lines.push("", "Пройденные проверки:", ...report.passes.map((pass) => `- ${pass.title}: ${pass.detail}`));
  }
  lines.push("", "Отчёт создан по live-данным Kubernetes API. Содержимое Secrets и логов не включено.");
  return lines.join("\n");
}
