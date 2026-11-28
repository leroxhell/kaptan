import type { K8sObject } from "./api";
import { fmtBytes, fmtCpu, parseCpu, parseMem, parseQuantity } from "./format";
import { holdsCapacity, podResources, type Res } from "./requests";

type Match = boolean | null;
interface Requirement { key: string; operator: string; values?: string[] }
interface Taint { key: string; value?: string; effect: string }
interface Toleration { key?: string; value?: string; effect?: string; operator?: string }
export interface NodePlacement {
  node: K8sObject; reasons: string[]; unknown: string[];
  available?: Res; occupied?: number;
}
export interface PlacementReport { rows: NodePlacement[]; requested: Res; limitations: string[] }

function numeric(value: string | undefined): bigint | null {
  return value !== undefined && /^[+-]?\d+$/.test(value) ? BigInt(value) : null;
}

function requirementMatches(requirement: Requirement, values: Record<string, string>): Match {
  const value = values[requirement.key], present = Object.hasOwn(values, requirement.key);
  const wanted = requirement.values ?? [];
  switch (requirement.operator) {
    case "In": return present && wanted.includes(value);
    case "NotIn": return !present || !wanted.includes(value);
    case "Exists": return present;
    case "DoesNotExist": return !present;
    case "Gt": case "Lt": {
      const actual = numeric(value), expected = wanted.length === 1 ? numeric(wanted[0]) : null;
      return actual !== null && expected !== null && (requirement.operator === "Gt" ? actual > expected : actual < expected);
    }
    default: return null;
  }
}

function all(matches: Match[]): Match {
  return matches.includes(false) ? false : matches.includes(null) ? null : true;
}

export function nodeAffinityMatches(pod: K8sObject, node: K8sObject): Match {
  const required = pod.spec?.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution;
  if (!required) return true;
  const terms = required.nodeSelectorTerms ?? [];
  const results: Match[] = terms.map((term: { matchExpressions?: Requirement[]; matchFields?: Requirement[] }) => {
    const expressions = term.matchExpressions ?? [], fields = term.matchFields ?? [];
    if (!expressions.length && !fields.length) return false;
    return all([
      ...expressions.map((req) => requirementMatches(req, node.metadata.labels ?? {})),
      ...fields.map((req) => req.key === "metadata.name" && ["In", "NotIn"].includes(req.operator)
        ? requirementMatches(req, { "metadata.name": node.metadata.name }) : null),
    ]);
  });
  return results.includes(true) ? true : results.includes(null) ? null : false;
}

export function tolerates(taint: Taint, tolerations: Toleration[]): boolean {
  return tolerations.some((tol) => {
    if (tol.effect && tol.effect !== taint.effect) return false;
    if (tol.key && tol.key !== taint.key) return false;
    if (tol.operator === "Exists") return true;
    if (!tol.key) return false;
    if (!tol.operator || tol.operator === "Equal") return (tol.value ?? "") === (taint.value ?? "");
    if (tol.operator === "Gt" || tol.operator === "Lt") {
      const value = numeric(taint.value), threshold = numeric(tol.value);
      return value !== null && threshold !== null && (tol.operator === "Gt" ? value > threshold : value < threshold);
    }
    return false;
  });
}

export function schedulingRequests(pod: K8sObject): Res {
  const spec = { ...pod.spec };
  for (const [group, statusGroup] of [["containers", "containerStatuses"], ["initContainers", "initContainerStatuses"]]) {
    const statuses: any[] = pod.status?.[statusGroup] ?? [];
    spec[group] = (pod.spec?.[group] ?? []).map((container: any) => {
      const status = statuses.find((item) => item.name === container.name);
      const requests = { ...container.resources?.requests };
      for (const key of ["cpu", "memory"]) {
        const read = key === "cpu" ? parseCpu : parseMem;
        const value = Math.max(read(requests[key]), read(status?.allocatedResources?.[key]), read(status?.resources?.requests?.[key]));
        requests[key] = key === "cpu" ? `${value}m` : String(value);
      }
      return { ...container, resources: { ...container.resources, requests } };
    });
  }
  for (const key of ["cpu", "memory"]) {
    const values = [pod.spec?.resources?.requests?.[key], pod.status?.allocatedResources?.[key], pod.status?.resources?.requests?.[key]];
    if (!values.some((value) => value != null)) continue;
    const read = key === "cpu" ? parseCpu : parseMem;
    const value = Math.max(...values.map(read));
    spec.resources = { ...spec.resources, requests: { ...spec.resources?.requests, [key]: key === "cpu" ? `${value}m` : String(value) } };
  }
  const resources = podResources({ ...pod, spec });
  return { cpu: Math.ceil(resources.cpu), mem: Math.ceil(resources.mem) };
}

export function explainPlacement(pod: K8sObject, nodes: K8sObject[], assignedPods: K8sObject[] | null): PlacementReport {
  const requested = schedulingRequests(pod);
  const used = new Map<string, { cpu: number; mem: number; count: number }>();
  for (const item of assignedPods ?? []) {
    if (!holdsCapacity(item) || (pod.metadata.uid && item.metadata.uid === pod.metadata.uid)) continue;
    const name = item.spec!.nodeName, total = used.get(name) ?? { cpu: 0, mem: 0, count: 0 };
    const reservation = schedulingRequests(item);
    total.cpu += reservation.cpu; total.mem += reservation.mem; total.count++;
    used.set(name, total);
  }
  const limitations = ["Это снимок доступных данных, а не решение scheduler. PV/CSI, hostPort, Pod affinity/anti-affinity, topology spread, дополнительные ресурсы, preemption и настройки scheduler не моделируются."];
  if (pod.spec?.schedulerName && pod.spec.schedulerName !== "default-scheduler") limitations.push(`Используется scheduler ${pod.spec.schedulerName}; его правила могут отличаться.`);
  if (assignedPods === null) limitations.push("Нет полного списка Pod кластера: свободные requests и число занятых Pod-слотов не проверены.");
  const rows = nodes.map((node): NodePlacement => {
    const reasons: string[] = [], unknown: string[] = [];
    const tolerations: Toleration[] = pod.spec?.tolerations ?? [];
    const synthetic = { key: "node.kubernetes.io/unschedulable", effect: "NoSchedule" };
    if (node.spec?.unschedulable && !tolerates(synthetic, tolerations)) reasons.push("Узел cordoned (unschedulable)");
    const mismatched = Object.entries(pod.spec?.nodeSelector ?? {}).filter(([key, value]) => node.metadata.labels?.[key] !== value);
    if (mismatched.length) reasons.push(`Не подходит nodeSelector: ${mismatched.map(([key, value]) => `${key}=${value}`).join(", ")}`);
    const affinity = nodeAffinityMatches(pod, node);
    if (affinity === false) reasons.push("Не выполняется required nodeAffinity");
    if (affinity === null) unknown.push("В nodeAffinity есть неподдерживаемые требования");
    for (const taint of (node.spec?.taints ?? []) as Taint[]) {
      if (["NoSchedule", "NoExecute"].includes(taint.effect) && !tolerates(taint, tolerations)) reasons.push(`Нет toleration: ${taint.key}${taint.value ? `=${taint.value}` : ""}:${taint.effect}`);
    }
    if (pod.spec?.schedulingGates?.length) reasons.push(`Pod ожидает scheduling gates: ${pod.spec.schedulingGates.map((gate: any) => gate.name).join(", ")}`);
    if ((node.status?.conditions ?? []).some((condition: any) => condition.type === "Ready" && condition.status !== "True")) unknown.push("Node не Ready; для размещения проверены опубликованные taints");
    const row: NodePlacement = { node, reasons, unknown };
    if (assignedPods !== null) {
      const reserved = used.get(node.metadata.name) ?? { cpu: 0, mem: 0, count: 0 };
      const alloc = node.status?.allocatable;
      row.occupied = reserved.count;
      if (alloc?.cpu != null && alloc?.memory != null) {
        row.available = { cpu: parseCpu(alloc.cpu) - reserved.cpu, mem: parseMem(alloc.memory) - reserved.mem };
        if (requested.cpu > 0 && requested.cpu > row.available.cpu + 0.0001) reasons.push(`Не хватает CPU: нужно ${fmtCpu(requested.cpu)}, свободно по requests ${fmtCpu(Math.max(0, row.available.cpu))}`);
        if (requested.mem > 0 && requested.mem > row.available.mem) reasons.push(`Не хватает памяти: нужно ${fmtBytes(requested.mem)}, свободно по requests ${fmtBytes(Math.max(0, row.available.mem))}`);
      } else unknown.push("Node не сообщает allocatable CPU/memory");
      if (alloc?.pods != null) {
        if (reserved.count + 1 > parseQuantity(alloc.pods)) reasons.push(`Исчерпаны Pod-слоты: ${reserved.count}/${alloc.pods}`);
      } else unknown.push("Node не сообщает allocatable pods");
    } else unknown.push("Requests и Pod-слоты не проверены");
    return row;
  });
  rows.sort((a, b) => b.reasons.length - a.reasons.length || a.node.metadata.name.localeCompare(b.node.metadata.name));
  return { rows, requested, limitations };
}
