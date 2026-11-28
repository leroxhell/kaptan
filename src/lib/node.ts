import type { SearchPattern } from "./searchPattern";
import type { K8sObject } from "./api";
import { holdsCapacity, podResources } from "./requests";
import { schedulingRequests } from "./scheduling";
import { podOwnerKey } from "./podOwner";

export function nodePodsField(name: string) { return `spec.nodeName=${name}`; }
export function podController(pod: K8sObject): string {
  return podOwnerKey(pod) ?? "—";
}
export function podUnlimited(pod: K8sObject, key: "cpu" | "memory") {
  if (pod.spec?.resources?.limits?.[key] != null) return false;
  const sidecars = (pod.spec?.initContainers ?? []).filter((c: any) => c.restartPolicy === "Always");
  const containers = [...(pod.spec?.containers ?? []), ...sidecars];
  return !containers.length || containers.some((c: any) => !c.resources?.limits?.[key] || String(c.resources.limits[key]) === "0");
}
export function nodeReservations(pods: K8sObject[], node: string) {
  const active = pods.filter((p) => p.spec?.nodeName === node && holdsCapacity(p));
  return active.reduce((sum, pod) => {
    const requests = schedulingRequests(pod), limits = podResources(pod, "limits");
    return {
      count: sum.count + 1,
      requests: { cpu: sum.requests.cpu + requests.cpu, mem: sum.requests.mem + requests.mem },
      limits: { cpu: sum.limits.cpu + limits.cpu, mem: sum.limits.mem + limits.mem },
      unlimited: { cpu: sum.unlimited.cpu + Number(podUnlimited(pod, "cpu")), mem: sum.unlimited.mem + Number(podUnlimited(pod, "memory")) },
    };
  }, { count: 0, requests: { cpu: 0, mem: 0 }, limits: { cpu: 0, mem: 0 }, unlimited: { cpu: 0, mem: 0 } });
}
export function capacityPercent(used: number, total: number): number | null {
  return Number.isFinite(used) && Number.isFinite(total) && total > 0 && used >= 0 ? Math.round(used / total * 100) : null;
}

export function nodePodMatches(row: { name: string; ns: string; controller: string; status: string }, query: string, pattern: SearchPattern | null) {
  const fields = [row.name, row.ns, row.controller, row.status, `${row.ns}/${row.name}`];
  return pattern ? !pattern.error && fields.some(pattern.test) : fields.some((v) => v.toLowerCase().includes(query.toLowerCase()));
}
