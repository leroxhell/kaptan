import { api, type GvpRef, type K8sObject } from "./api";
import { settleLimited } from "./concurrency";
import type { ObjRef } from "../store/app";

export const REFERENCE_TARGETS = new Set(["ConfigMap", "Secret", "ServiceAccount", "PersistentVolumeClaim"]);
const resource = (kind: string, plural: string, group = "", version = "v1"): GvpRef => ({ kind, plural, group, version, namespaced: true });
export const REFERENCE_SOURCES = [
  resource("Pod", "pods"), resource("Deployment", "deployments", "apps"),
  resource("StatefulSet", "statefulsets", "apps"), resource("DaemonSet", "daemonsets", "apps"),
  resource("ReplicaSet", "replicasets", "apps"), resource("ReplicationController", "replicationcontrollers"),
  resource("Job", "jobs", "batch"), resource("CronJob", "cronjobs", "batch"),
];
export interface Consumer { ref: ObjRef; usages: string[] }
export interface ReferenceScan { consumers: Consumer[]; checked: string[]; errors: string[]; at: number }

export function consumersOf(target: ObjRef, source: GvpRef, objects: K8sObject[]): Consumer[] {
  if (!target.ns || target.gvp.group || !REFERENCE_TARGETS.has(target.gvp.kind)) return [];
  return objects.flatMap((object) => {
    if (object.metadata.namespace !== target.ns) return [];
    const usages: string[] = [...new Set<string>((object.references ?? [])
      .filter((ref: { kind: string; name: string }) => ref.kind === target.gvp.kind && ref.name === target.name)
      .map((ref: { via: string }) => ref.via))];
    return usages.length ? [{ ref: { ctx: target.ctx, gvp: source, ns: target.ns, name: object.metadata.name, uid: object.metadata.uid }, usages }] : [];
  });
}

export async function scanReferences(target: ObjRef, signal: AbortSignal): Promise<ReferenceScan> {
  if (!target.ns || target.gvp.group || !REFERENCE_TARGETS.has(target.gvp.kind)) throw new Error("Этот тип ресурса не поддерживает поиск ссылок");
  const sources = target.gvp.kind === "Secret" ? [...REFERENCE_SOURCES, resource("ServiceAccount", "serviceaccounts"), resource("Ingress", "ingresses", "networking.k8s.io")] : REFERENCE_SOURCES;
  const results = await settleLimited(sources, async (source) => {
    signal.throwIfAborted();
    const result = await api.list(target.ctx, source, { ns: target.ns!, view: "references", signal, maxItems: 10_000 });
    return consumersOf(target, source, result.items);
  }, 4);
  signal.throwIfAborted();
  const consumers: Consumer[] = [], checked: string[] = [], errors: string[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") { consumers.push(...result.value); checked.push(sources[i].kind); }
    else errors.push(`${sources[i].kind}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
  });
  consumers.sort((a, b) => a.ref.gvp.kind.localeCompare(b.ref.gvp.kind) || a.ref.name.localeCompare(b.ref.name));
  return { consumers, checked, errors, at: Date.now() };
}
