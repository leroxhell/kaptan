import type { GvpRef } from "./api";
import { RES } from "../data/registry";
import { captureAiScope, type AiResourceTarget } from "./aiChat";

const KINDS = new Set(["Pod", "Deployment", "ReplicaSet", "StatefulSet", "DaemonSet", "Job", "CronJob", "Service", "Ingress", "NetworkPolicy", "EndpointSlice", "ConfigMap", "Secret", "PersistentVolumeClaim", "PersistentVolume", "StorageClass", "VolumeAttachment", "Node", "Namespace", "PodDisruptionBudget"]);
const EXTRA_RESOURCES: GvpRef[] = [
  { kind: "EndpointSlice", group: "discovery.k8s.io", version: "v1", plural: "endpointslices", namespaced: true },
  { kind: "VolumeAttachment", group: "storage.k8s.io", version: "v1", plural: "volumeattachments", namespaced: false },
];
const resources = [...Object.values(RES).map((r) => r.gvp), ...EXTRA_RESOURCES];
export function supportsAiResource(g: GvpRef): boolean {
  return KINDS.has(g.kind) && resources.some((r) => r.kind === g.kind && r.group === g.group && r.version === g.version && r.plural === g.plural && r.namespaced === g.namespaced);
}
export function resourceTarget(ref: { ctx: string; gvp: GvpRef; name: string; ns?: string | null; uid?: string }): AiResourceTarget {
  if (!supportsAiResource(ref.gvp)) throw new Error("AI пока не поддерживает этот тип ресурса.");
  if (!ref.uid) throw new Error("Дождитесь загрузки карточки: для анализа нужен UID ресурса.");
  if (ref.gvp.namespaced !== !!ref.ns) throw new Error("Namespace ресурса не соответствует его типу.");
  return { ctx: ref.ctx, kind: ref.gvp.kind, name: ref.name, ns: ref.ns ?? null, uid: ref.uid };
}
export const resourceScope = (target: AiResourceTarget) => captureAiScope([target.ctx], target.ns ? [target.ns] : []);
export function resourceRef(target: AiResourceTarget) {
  const gvp = resources.find((r) => r.kind === target.kind);
  if (!gvp) throw new Error("Неизвестный тип ресурса.");
  return { ...target, gvp };
}
export function sameAiResource(a?: AiResourceTarget | null, b?: AiResourceTarget | null): boolean {
  if (!a || !b) return !a && !b;
  return a.ctx === b.ctx && a.kind === b.kind && a.name === b.name && (a.ns ?? null) === (b.ns ?? null) && a.uid === b.uid;
}
