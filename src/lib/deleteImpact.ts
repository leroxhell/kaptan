import type { K8sObject } from "./api";
import { ingressBackends } from "./networking";
import { labelsMatch, type LabelSelector } from "./selectors";
import { podsForWorkload } from "./workload";

export type ImpactTone = "danger" | "warn" | "info";
export interface ImpactLine { tone: ImpactTone; text: string }
export interface DeleteImpact { lines: ImpactLine[];unchecked: string[] }

export const WORKLOAD_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob"]);

const qualified = (o: K8sObject) => `${o.metadata.namespace ? `${o.metadata.namespace}/` : ""}${o.metadata.name}`;
const sameNs = (a: K8sObject, b: K8sObject) => (a.metadata.namespace ?? null) === (b.metadata.namespace ?? null);
const LIST_LIMIT = 8;
function listed(objects: K8sObject[]): string {
  const names = objects.slice(0, LIST_LIMIT).map((o) => o.metadata.name).join(", ");
  return objects.length > LIST_LIMIT ? `${names} и ещё ${objects.length - LIST_LIMIT}` : names;
}

export function templateLabels(kind: string, workload: K8sObject): Record<string, string> | undefined {
  const template = kind === "CronJob" ? workload.spec?.jobTemplate?.spec?.template : workload.spec?.template;
  return template?.metadata?.labels;
}

function ownedBy(owner: K8sObject, objects: K8sObject[]): K8sObject[] {
  const uid = owner.metadata.uid;
  if (!uid) return [];
  return objects.filter((o) => sameNs(o, owner) && (o.metadata.ownerReferences ?? []).some((ref) => ref.uid === uid));
}

export interface WorkloadContext {
  pods?: K8sObject[];
  services?: K8sObject[];
  hpas?: K8sObject[];
  pdbs?: K8sObject[];
  children?: K8sObject[];
}

export function workloadDeleteImpact(kind: string, workload: K8sObject, ctx: WorkloadContext): ImpactLine[] {
  const lines: ImpactLine[] = [];
  const labels = templateLabels(kind, workload);
  const pods = ctx.pods ? podsForWorkload(workload, null, ctx.pods, kind === "CronJob" ? ctx.children ?? [] : []) : undefined;
  const podUids = new Set((pods ?? []).map((p) => p.metadata.uid));

  if (ctx.children && (kind === "Deployment" || kind === "CronJob")) {
    const children = ownedBy(workload, ctx.children);
    if (kind === "Deployment" && children.length) lines.push({ tone: "danger", text: `Будут удалены ReplicaSet (${children.length}): история ревизий пропадёт, rollout undo станет невозможен.` });
    if (kind === "CronJob" && children.length) {
      const running = children.filter((job) => !job.status?.completionTime && !(job.status?.conditions ?? []).some((c: any) => (c.type === "Complete" || c.type === "Failed") && c.status === "True"));
      lines.push({ tone: running.length ? "danger" : "warn", text: `Будут удалены Job (${children.length})${running.length ? `, из них выполняются сейчас: ${running.length}` : ""}.` });
    }
  }
  if (pods) {
    if (pods.length) lines.push({ tone: "danger", text: `Будут удалены Pod (${pods.length}): ${listed(pods)}. Каскадное удаление по умолчанию.` });
    else lines.push({ tone: "info", text: "Pod этого ресурса сейчас нет." });
  }

  if (kind === "StatefulSet" && (workload.spec?.volumeClaimTemplates ?? []).length) {
    const templates = (workload.spec!.volumeClaimTemplates as K8sObject[]).map((t) => t.metadata?.name).filter(Boolean).join(", ");
    lines.push(workload.spec?.persistentVolumeClaimRetentionPolicy?.whenDeleted === "Delete"
      ? { tone: "danger", text: `PVC из volumeClaimTemplates (${templates}) будут удалены вместе со StatefulSet (whenDeleted: Delete). Данные могут быть потеряны.` }
      : { tone: "info", text: `PVC из volumeClaimTemplates (${templates}) останутся (whenDeleted: Retain) и будут занимать хранилище.` });
  }

  for (const service of ctx.services ?? []) {
    const selector = service.spec?.selector as Record<string, string> | undefined;
    if (!sameNs(service, workload) || !selector || !Object.keys(selector).length || !labels || !labelsMatch(labels, selector)) continue;
    const others = (ctx.pods ?? []).filter((p) => sameNs(p, service) && !podUids.has(p.metadata.uid) && labelsMatch(p.metadata.labels, selector));
    lines.push(ctx.pods && !others.length
      ? { tone: "danger", text: `Service ${qualified(service)} останется без endpoints: других подходящих Pod нет.` }
      : { tone: "warn", text: `Service ${qualified(service)} выбирает Pod этого ресурса${ctx.pods ? `; останутся другие подходящие Pod: ${others.length}` : ""}.` });
  }
  for (const hpa of ctx.hpas ?? []) {
    const target = hpa.spec?.scaleTargetRef;
    if (sameNs(hpa, workload) && target?.kind === kind && target?.name === workload.metadata.name) {
      lines.push({ tone: "warn", text: `HorizontalPodAutoscaler ${qualified(hpa)} потеряет цель масштабирования.` });
    }
  }
  for (const pdb of ctx.pdbs ?? []) {
    const selector = pdb.spec?.selector as LabelSelector | undefined;
    if (sameNs(pdb, workload) && selector && labels && labelsMatch(labels, selector)) {
      lines.push({ tone: "info", text: `PodDisruptionBudget ${qualified(pdb)} больше не будет защищать Pod этого ресурса.` });
    }
  }
  return lines;
}

export function serviceDeleteImpact(service: K8sObject, ctx: { ingresses?: K8sObject[]; pods?: K8sObject[] }): ImpactLine[] {
  const lines: ImpactLine[] = [];
  for (const ingress of ctx.ingresses ?? []) {
    if (!sameNs(ingress, service)) continue;
    const routes = ingressBackends(ingress).filter((route) => route.service === service.metadata.name);
    if (routes.length) {
      const paths = [...new Set(routes.map((r) => `${r.host}${r.path === "(default)" ? " (default backend)" : r.path}`))].join(", ");
      lines.push({ tone: "danger", text: `Ingress ${qualified(ingress)} потеряет backend: ${paths}.` });
    }
  }
  const type = service.spec?.type;
  if (type === "LoadBalancer") {
    const addresses = (service.status?.loadBalancer?.ingress ?? []).map((i: any) => i.ip ?? i.hostname).filter(Boolean);
    lines.push({ tone: "danger", text: `Внешний LoadBalancer${addresses.length ? ` (${addresses.join(", ")})` : ""} будет освобождён. Новый адрес может отличаться.` });
  } else if (type === "NodePort") {
    lines.push({ tone: "warn", text: "Порты NodePort на всех нодах будут закрыты." });
  }
  const selector = service.spec?.selector as Record<string, string> | undefined;
  if (ctx.pods && selector && Object.keys(selector).length) {
    const backends = ctx.pods.filter((p) => sameNs(p, service) && labelsMatch(p.metadata.labels, selector));
    if (backends.length) lines.push({ tone: "warn", text: `Трафик перестанет доходить до ${backends.length} Pod (${listed(backends)}). Сами Pod не удаляются.` });
  }
  return lines;
}

export interface ReferenceConsumer { kind: string; name: string; usages: string[] }

export function referenceDeleteImpact(kind: string, consumers: ReferenceConsumer[]): ImpactLine[] {
  if (!consumers.length) return [];
  const lines: ImpactLine[] = consumers.map(({ kind: consumerKind, name, usages }) => ({
    tone: usages.every((usage) => usage.includes("optional")) ? "info" : "danger",
    text: `${consumerKind} ${name} — ${usages.join("; ")}`,
  }));
  const consequence = kind === "ServiceAccount"
    ? "Новые Pod этих ресурсов не будут созданы: ServiceAccount не найден."
    : kind === "PersistentVolumeClaim"
      ? "Новые Pod не запустятся, пока PVC не появится снова; данные тома могут быть потеряны."
      : "Работающие Pod продолжат работу, но после рестарта, масштабирования или rollout новые Pod не запустятся, если ссылка не optional.";
  return [{ tone: "warn", text: consequence }, ...lines];
}

export const NAMESPACE_CONTENT_KINDS = ["Pod", "Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob", "Service", "Ingress", "PersistentVolumeClaim", "ConfigMap", "Secret"];

export function namespaceDeleteImpact(counts: { kind: string; count: number }[]): ImpactLine[] {
  const present = counts.filter((c) => c.count > 0);
  if (!present.length) return [{ tone: "info", text: "В проверенных типах ресурсов namespace пуст." }];
  const lines: ImpactLine[] = [{ tone: "danger", text: `Будет удалено всё содержимое namespace: ${present.map((c) => `${c.kind} ${c.count}`).join(", ")}.` }];
  const pvc = present.find((c) => c.kind === "PersistentVolumeClaim");
  if (pvc) lines.push({ tone: "danger", text: `PVC (${pvc.count}) будут удалены: при reclaim policy Delete данные томов пропадут.` });
  return lines;
}

export function sortImpact(lines: ImpactLine[]): ImpactLine[] {
  const rank: Record<ImpactTone, number> = { danger: 0, warn: 1, info: 2 };
  return lines.map((line, i) => ({ line, i })).sort((a, b) => rank[a.line.tone] - rank[b.line.tone] || a.i - b.i).map(({ line }) => line);
}
