import type { K8sObject } from "./api";
export function conditionAge(object: K8sObject, type: string, status: string, now = Date.now()): number | null {
  const condition = (object.status?.conditions ?? []).find((c: any) => c.type === type && c.status === status);
  if (!condition?.lastTransitionTime) return null;
  const elapsed = now - Date.parse(condition.lastTransitionTime);
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : null;
}
export function podNotReadyLongEnough(pod: K8sObject, now = Date.now()): boolean {
  if (pod.metadata.deletionTimestamp || ["Succeeded", "Failed"].includes(pod.status?.phase)) return false;
  const elapsed = conditionAge(pod, "Ready", "False", now)
    ?? (pod.status?.phase === "Pending" ? now - Date.parse(pod.metadata.creationTimestamp ?? "") : null);
  return elapsed !== null && elapsed > 5 * 60_000;
}
export function workloadSeverity(object: K8sObject): "critical" | "warning" {
  const conditions: any[] = object.status?.conditions ?? [];
  return conditions.some((c) => c.type === "Progressing" && c.status === "False" && c.reason === "ProgressDeadlineExceeded")
    || (conditionAge(object, "Available", "False") ?? 0) > 10 * 60_000 ? "critical" : "warning";
}
export function jobFailed(job: K8sObject) {
  return (job.status?.conditions ?? []).some((c: any) => c.type === "Failed" && c.status === "True");
}
