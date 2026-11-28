import type { K8sObject } from "./api";
import { labelsMatch, selectorFor } from "./selectors";

export function podsForWorkload(
  obj: K8sObject,
  _selector: string | null,
  pods: K8sObject[],
  intermediates: K8sObject[],
): K8sObject[] {
  pods = pods.filter((p) => (p.metadata.namespace ?? null) === (obj.metadata.namespace ?? null));
  const selector = selectorFor(obj);
  if (selector) return pods.filter((p) => labelsMatch(p.metadata.labels, selector));
  const uid = obj.metadata.uid;
  if (!uid) return [];
  const midUids = new Set(
    intermediates
      .filter((m) => (m.metadata.ownerReferences ?? []).some((o) => o.uid === uid))
      .map((m) => m.metadata.uid),
  );
  return pods.filter((p) =>
    (p.metadata.ownerReferences ?? []).some((o) => o.uid === uid || (o.uid != null && midUids.has(o.uid))),
  );
}

export type RolloutState = "paused" | "failed" | "idle" | "ready" | "progressing";

export function deploymentRolloutState(deployment: K8sObject): RolloutState {
  const spec = deployment.spec ?? {}, status = deployment.status ?? {};
  if (spec.paused) return "paused";
  const deadline = (status.conditions ?? []).some((c: any) =>
    (c.type === "Progressing" && c.status === "False") || c.reason === "ProgressDeadlineExceeded");
  if (deadline) return "failed";
  const desired = spec.replicas ?? 1;
  if (desired === 0) return "idle";
  const generation = (deployment.metadata as any).generation ?? status.observedGeneration ?? 0;
  const rolledOut = (status.observedGeneration ?? 0) >= generation
    && (status.updatedReplicas ?? 0) >= desired
    && (status.readyReplicas ?? 0) >= desired
    && (status.availableReplicas ?? status.readyReplicas ?? 0) >= desired;
  return rolledOut ? "ready" : "progressing";
}
