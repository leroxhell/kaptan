import { api, type GvpRef, type K8sObject } from "./api";
import { settleLimited } from "./concurrency";
import { REFERENCE_TARGETS, scanReferences } from "./references";
import {
  NAMESPACE_CONTENT_KINDS, WORKLOAD_KINDS, namespaceDeleteImpact, referenceDeleteImpact, serviceDeleteImpact, sortImpact,
  workloadDeleteImpact, type DeleteImpact, type ImpactLine,
} from "./deleteImpact";
import type { ObjRef } from "../store/app";

const g = (kind: string, plural: string, group = "", version = "v1"): GvpRef => ({ kind, plural, group, version, namespaced: true });
const GVP: Record<string, GvpRef> = {
  Pod: g("Pod", "pods"), Service: g("Service", "services"), Ingress: g("Ingress", "ingresses", "networking.k8s.io"),
  Deployment: g("Deployment", "deployments", "apps"), StatefulSet: g("StatefulSet", "statefulsets", "apps"),
  DaemonSet: g("DaemonSet", "daemonsets", "apps"), ReplicaSet: g("ReplicaSet", "replicasets", "apps"),
  Job: g("Job", "jobs", "batch"), CronJob: g("CronJob", "cronjobs", "batch"),
  HorizontalPodAutoscaler: g("HorizontalPodAutoscaler", "horizontalpodautoscalers", "autoscaling", "v2"),
  PodDisruptionBudget: g("PodDisruptionBudget", "poddisruptionbudgets", "policy"),
  PersistentVolumeClaim: g("PersistentVolumeClaim", "persistentvolumeclaims"),
  ConfigMap: g("ConfigMap", "configmaps"), Secret: g("Secret", "secrets"),
};

export function supportsDeleteImpact(ref: ObjRef): boolean {
  const kind = ref.gvp.kind;
  if (kind === "Namespace") return !ref.gvp.group;
  if (!ref.ns) return false;
  if (kind === "Service") return !ref.gvp.group;
  if (REFERENCE_TARGETS.has(kind)) return !ref.gvp.group;
  return WORKLOAD_KINDS.has(kind) && (ref.gvp.group === "apps" || ref.gvp.group === "batch");
}

const SCAN_TIMEOUT_MS = 20_000;

export async function scanDeleteImpact(refs: ObjRef[], outer: AbortSignal): Promise<DeleteImpact> {
  const controller = new AbortController();
  const abort = () => controller.abort(outer.reason);
  outer.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("Проверка зависимостей заняла больше 20 секунд")), SCAN_TIMEOUT_MS);
  const signal = controller.signal;
  const unchecked = new Set<string>();
  const lists = new Map<string, Promise<K8sObject[] | undefined>>();
  const list = (ctx: string, ns: string, kind: string): Promise<K8sObject[] | undefined> => {
    const key = `${ctx}\u0000${ns}\u0000${kind}`;
    if (!lists.has(key)) {
      lists.set(key, api.list(ctx, GVP[kind], { ns, signal, maxItems: 10_000 }).then((r) => r.items).catch((error) => {
        if (outer.aborted) throw error;
        unchecked.add(`${kind}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }));
    }
    return lists.get(key)!;
  };

  const one = async (ref: ObjRef): Promise<ImpactLine[]> => {
    const kind = ref.gvp.kind;
    if (kind === "Namespace") {
      const counts = await Promise.all(NAMESPACE_CONTENT_KINDS.map(async (k) => ({ kind: k, items: await list(ref.ctx, ref.name, k) })));
      return namespaceDeleteImpact(counts.filter((c) => c.items).map((c) => ({ kind: c.kind, count: c.items!.length })));
    }
    const ns = ref.ns!;
    if (REFERENCE_TARGETS.has(kind)) {
      const scan = await scanReferences(ref, signal);
      scan.errors.forEach((e) => unchecked.add(e));
      return referenceDeleteImpact(kind, scan.consumers.map((c) => ({ kind: c.ref.gvp.kind, name: c.ref.name, usages: c.usages })));
    }
    const object = await api.get(ref.ctx, ref.gvp, ref.name, ns);
    if (kind === "Service") {
      const [ingresses, pods] = await Promise.all([list(ref.ctx, ns, "Ingress"), list(ref.ctx, ns, "Pod")]);
      return serviceDeleteImpact(object, { ingresses, pods });
    }
    const childKind = kind === "Deployment" ? "ReplicaSet" : kind === "CronJob" ? "Job" : undefined;
    const [pods, services, hpas, pdbs, children] = await Promise.all([
      list(ref.ctx, ns, "Pod"), list(ref.ctx, ns, "Service"), list(ref.ctx, ns, "HorizontalPodAutoscaler"),
      list(ref.ctx, ns, "PodDisruptionBudget"), childKind ? list(ref.ctx, ns, childKind) : Promise.resolve(undefined),
    ]);
    return workloadDeleteImpact(kind, object, { pods, services, hpas, pdbs, children });
  };

  try {
    const results = await settleLimited(refs, one, 3);
    if (outer.aborted) throw outer.reason;
    const lines = results.flatMap((result, i) => {
      if (result.status === "rejected") {
        unchecked.add(`${refs[i].name}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
        return [];
      }
      return refs.length > 1 ? result.value.map((line) => ({ ...line, text: `${refs[i].name}: ${line.text}` })) : result.value;
    });
    return { lines: sortImpact(lines), unchecked: [...unchecked] };
  } finally {
    clearTimeout(timer);
    outer.removeEventListener("abort", abort);
  }
}
