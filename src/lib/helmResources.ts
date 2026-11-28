import { parseAllDocuments } from "yaml";
import type { GvpRef, K8sObject, ResourceInfo } from "./api";

export const HELM_RESOURCE_LIMIT = 200;
export const HELM_DOCUMENT_LIMIT = 240;
export const HELM_MANIFEST_CHARACTER_LIMIT = 8 * 1024 * 1024;
const HELM_ALIAS_LIMIT = 50;
const HELM_LIST_DEPTH_LIMIT = 12;

export interface HelmHookManifest {
  name?: string;
  manifest: string;
}

export interface HelmManifestRef {
  apiVersion: string;
  kind: string;
  name: string;
  namespace?: string;
  inReleaseManifest: boolean;
  hook: boolean;
  hookNames: string[];
}

export interface ParsedHelmResources {
  refs: HelmManifestRef[];
  issues: string[];
  truncated: boolean;
  documentsRead: number;
}

export interface ResolvedHelmResource extends Omit<HelmManifestRef, "namespace"> {
  gvp: GvpRef;
  namespace: string | null;
}

export interface ResolvedHelmResources {
  resources: ResolvedHelmResource[];
  issues: string[];
}

export type HelmHealthState = "ready" | "progressing" | "failed" | "unknown" | "exists";
export interface HelmResourceHealth {
  state: HelmHealthState;
  label: string;
  detail?: string;
}

export interface HelmReadinessSummary {
  assessable: number;
  ready: number;
  failed: number;
  unknown: number;
  exists: number;
}

export function summarizeHelmReadiness(health: readonly (HelmResourceHealth | undefined)[]): HelmReadinessSummary {
  const present = health.filter((item): item is HelmResourceHealth => !!item);
  return {
    assessable: present.filter((item) => item.state !== "exists").length,
    ready: present.filter((item) => item.state === "ready").length,
    failed: present.filter((item) => item.state === "failed").length,
    unknown: present.filter((item) => item.state === "unknown").length,
    exists: present.filter((item) => item.state === "exists").length,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function sourceLabel(hookName?: string): string {
  return hookName ? `hook ${hookName}` : "manifest release";
}

export function parseHelmResourceManifests(
  manifest: string,
  hooks: HelmHookManifest[] = [],
  limits: { maxDocuments?: number; maxResources?: number } = {},
): ParsedHelmResources {
  const maxDocuments = limits.maxDocuments ?? HELM_DOCUMENT_LIMIT;
  const maxResources = limits.maxResources ?? HELM_RESOURCE_LIMIT;
  const refs: HelmManifestRef[] = [];
  const issues: string[] = [];
  const seen = new Map<string, HelmManifestRef>();
  let documentsRead = 0;
  let visitedItems = 0;
  let parsedCharacters = 0;
  let truncated = false;

  const add = (value: unknown, hookName: string | undefined, documentNo: number, depth: number, ancestors: Set<object>) => {
    if (truncated) return;
    if (depth > HELM_LIST_DEPTH_LIMIT) {
      issues.push(`${sourceLabel(hookName)}, документ ${documentNo}: вложенность List превышает ${HELM_LIST_DEPTH_LIMIT}`);
      truncated = true;
      return;
    }
    const object = record(value);
    if (!object) {
      issues.push(`${sourceLabel(hookName)}, документ ${documentNo}: ожидался объект Kubernetes`);
      return;
    }
    if (ancestors.has(object)) {
      issues.push(`${sourceLabel(hookName)}, документ ${documentNo}: циклическое значение List`);
      return;
    }

    const apiVersion = nonEmptyString(object.apiVersion);
    const kind = nonEmptyString(object.kind);
    if (kind === "List") {
      if (apiVersion !== "v1") {
        issues.push(`${sourceLabel(hookName)}, документ ${documentNo}: List должен использовать apiVersion v1`);
        return;
      }
      if (!Array.isArray(object.items)) {
        issues.push(`${sourceLabel(hookName)}, документ ${documentNo}: List.items должен быть массивом`);
        return;
      }
      const nextAncestors = new Set(ancestors).add(object);
      for (const item of object.items) {
        visitedItems += 1;
        if (visitedItems > maxResources) {
          truncated = true;
          issues.push(`Достигнут лимит ресурсов (${maxResources}); список неполный`);
          break;
        }
        add(item, hookName, documentNo, depth + 1, nextAncestors);
      }
      return;
    }

    if (!apiVersion || !kind) {
      issues.push(`${sourceLabel(hookName)}, документ ${documentNo}: нужны apiVersion и kind`);
      return;
    }
    const metadata = record(object.metadata);
    const name = nonEmptyString(metadata?.name);
    const namespace = metadata?.namespace === undefined ? undefined : (nonEmptyString(metadata.namespace) ?? undefined);
    if (!name) {
      issues.push(`${sourceLabel(hookName)}, документ ${documentNo}: нужно поле metadata.name`);
      return;
    }
    if (metadata?.namespace !== undefined && !namespace) {
      issues.push(`${sourceLabel(hookName)}, документ ${documentNo}: metadata.namespace должен быть непустой строкой`);
      return;
    }
    if (refs.length >= maxResources) {
      truncated = true;
      issues.push(`Достигнут лимит ресурсов (${maxResources}); список неполный`);
      return;
    }
    const hook = hookName !== undefined;
    const key = `${apiVersion}\u0000${kind}\u0000${namespace ?? ""}\u0000${name}`;
    const existing = seen.get(key);
    if (existing) {
      existing.hook ||= hook;
      existing.inReleaseManifest ||= !hook;
      if (hookName && !existing.hookNames.includes(hookName)) existing.hookNames.push(hookName);
      return;
    }
    const ref: HelmManifestRef = { apiVersion, kind, name, namespace, inReleaseManifest: !hook, hook, hookNames: hookName ? [hookName] : [] };
    refs.push(ref);
    seen.set(key, ref);
  };

  const parseSource = (text: string, hookName?: string) => {
    if (!text.trim() || truncated) return;
    if (parsedCharacters + text.length > HELM_MANIFEST_CHARACTER_LIMIT) {
      truncated = true;
      issues.push(`Достигнут лимит размера manifest (${HELM_MANIFEST_CHARACTER_LIMIT} символов); список неполный`);
      return;
    }
    parsedCharacters += text.length;
    let documents;
    try {
      documents = parseAllDocuments(text, { prettyErrors: false, strict: true, uniqueKeys: true });
    } catch (error) {
      issues.push(`${sourceLabel(hookName)}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const document of documents) {
      if (documentsRead >= maxDocuments) {
        truncated = true;
        issues.push(`Достигнут лимит документов (${maxDocuments}); список неполный`);
        break;
      }
      documentsRead += 1;
      if (document.errors.length) {
        issues.push(...document.errors.map((error) => `${sourceLabel(hookName)}, документ ${documentsRead}: ${error.message}`));
        continue;
      }
      if (document.warnings.length) {
        issues.push(...document.warnings.map((warning) => `${sourceLabel(hookName)}, документ ${documentsRead}: ${warning.message}`));
      }
      if (document.contents === null) continue;
      try {
        add(document.toJS({ maxAliasCount: HELM_ALIAS_LIMIT }), hookName, documentsRead, 0, new Set());
      } catch (error) {
        issues.push(`${sourceLabel(hookName)}, документ ${documentsRead}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  parseSource(manifest);
  for (const hook of hooks.slice(0, maxDocuments)) parseSource(hook.manifest, hook.name || "без имени");
  if (!truncated && hooks.length > maxDocuments) {
    truncated = true;
    issues.push(`Достигнут лимит manifest для hooks (${maxDocuments}); список неполный`);
  }
  return { refs, issues: [...new Set(issues)], truncated, documentsRead };
}

function apiParts(apiVersion: string): { group: string; version: string } | null {
  const parts = apiVersion.split("/");
  if (parts.length === 1 && parts[0]) return { group: "", version: parts[0] };
  if (parts.length === 2 && parts[0] && parts[1]) return { group: parts[0], version: parts[1] };
  return null;
}

export function resolveHelmResourceRefs(refs: HelmManifestRef[], discovery: ResourceInfo[], releaseNamespace: string): ResolvedHelmResources {
  const resources: ResolvedHelmResource[] = [];
  const issues: string[] = [];
  for (const ref of refs) {
    const parts = apiParts(ref.apiVersion);
    if (!parts) {
      issues.push(`${ref.apiVersion} ${ref.kind}/${ref.name}: некорректный apiVersion`);
      continue;
    }
    const matches = discovery.filter((item) =>
      item.group === parts.group && item.version === parts.version && item.kind === ref.kind && !item.plural.includes("/"),
    );
    if (matches.length !== 1) {
      issues.push(matches.length
        ? `${ref.apiVersion} ${ref.kind}/${ref.name}: discovery вернул несколько точных совпадений`
        : `${ref.apiVersion} ${ref.kind}/${ref.name}: ресурс API недоступен в discovery`);
      continue;
    }
    const match = matches[0];
    const namespace = match.namespaced ? (ref.namespace ?? releaseNamespace) : null;
    if (match.namespaced && !namespace) {
      issues.push(`${ref.apiVersion} ${ref.kind}/${ref.name}: нужен namespace`);
      continue;
    }
    resources.push({
      ...ref,
      namespace,
      gvp: { group: match.group, version: match.version, plural: match.plural, kind: match.kind, namespaced: match.namespaced },
    });
  }
  return { resources, issues };
}

function condition(object: K8sObject, type: string) {
  const conditions = Array.isArray(object.status?.conditions) ? object.status.conditions : [];
  return conditions.find((candidate: unknown) => record(candidate)?.type === type) as Record<string, unknown> | undefined;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function generationObserved(object: K8sObject): boolean {
  const generation = count((object.metadata as Record<string, unknown>).generation);
  const observed = count(object.status?.observedGeneration);
  return generation === null || (observed !== null && observed >= generation);
}

function workloadCounts(object: K8sObject, desired: number, ready: number | null, updated: number | null): HelmResourceHealth {
  if (!generationObserved(object)) return { state: "progressing", label: "Progressing", detail: "Контроллер ещё не наблюдал текущее поколение" };
  if (ready !== null && updated !== null && ready >= desired && updated >= desired) {
    return { state: "ready", label: "Ready", detail: `${ready}/${desired}` };
  }
  if (ready !== null) return { state: "progressing", label: "NotReady", detail: `${ready}/${desired}` };
  return { state: "unknown", label: "Unknown", detail: "API не вернул счётчики готовности" };
}

export function helmResourceHealth(object: K8sObject): HelmResourceHealth {
  if (object.metadata.deletionTimestamp) return { state: "progressing", label: "Terminating" };
  const status = object.status ?? {};
  const failed = condition(object, "Failed");
  const degraded = condition(object, "Degraded");
  if (failed?.status === "True" || degraded?.status === "True") {
    return { state: "failed", label: "Failed", detail: nonEmptyString(failed?.reason) ?? nonEmptyString(degraded?.reason) ?? undefined };
  }

  if (object.kind === "Pod") {
    if (status.phase === "Failed") return { state: "failed", label: "Failed", detail: nonEmptyString(status.reason) ?? "Pod Failed" };
    if (status.phase === "Succeeded") return { state: "ready", label: "Completed" };
    const ready = condition(object, "Ready");
    if (status.phase === "Pending") return { state: "progressing", label: "Pending", detail: nonEmptyString(status.reason) ?? undefined };
    if (status.phase === "Unknown") return { state: "unknown", label: "Unknown", detail: nonEmptyString(status.reason) ?? "Фаза Pod: Unknown" };
    if (status.phase === "Running" && ready?.status === "True") return { state: "ready", label: "Ready" };
    if (ready?.status === "False") return { state: "progressing", label: "NotReady", detail: nonEmptyString(ready.reason) ?? undefined };
    return { state: "unknown", label: "Unknown", detail: "Условие Ready отсутствует" };
  }
  if (object.kind === "Deployment") {
    const progressing = condition(object, "Progressing");
    if (progressing?.status === "False" && progressing.reason === "ProgressDeadlineExceeded") {
      return { state: "failed", label: "Failed", detail: "ProgressDeadlineExceeded" };
    }
    const desired = count(object.spec?.replicas) ?? 1;
    if (!generationObserved(object)) return { state: "progressing", label: "Progressing", detail: "Контроллер ещё не наблюдал текущее поколение" };
    const ready = count(status.readyReplicas);
    const updated = count(status.updatedReplicas);
    const available = count(status.availableReplicas);
    const total = count(status.replicas);
    const unavailable = count(status.unavailableReplicas) ?? 0;
    if (ready !== null && updated !== null && available !== null && total !== null
      && ready >= desired && updated >= desired && available >= desired && total <= desired && unavailable === 0) {
      return { state: "ready", label: "Ready", detail: `${ready}/${desired}` };
    }
    if (ready !== null) return { state: "progressing", label: "NotReady", detail: `${ready}/${desired}` };
    return { state: "unknown", label: "Unknown", detail: "API не вернул счётчики готовности" };
  }
  if (object.kind === "StatefulSet") {
    const desired = count(object.spec?.replicas) ?? 1;
    const result = workloadCounts(object, desired, count(status.readyReplicas), count(status.updatedReplicas));
    if (result.state === "ready" && status.currentRevision && status.updateRevision && status.currentRevision !== status.updateRevision) {
      return { state: "progressing", label: "Progressing", detail: `${status.readyReplicas}/${desired}` };
    }
    return result;
  }
  if (object.kind === "DaemonSet") {
    const desired = count(status.desiredNumberScheduled);
    if (desired === null) return { state: "unknown", label: "Unknown", detail: "API не вернул desiredNumberScheduled" };
    return workloadCounts(object, desired, count(status.numberReady), count(status.updatedNumberScheduled));
  }
  if (object.kind === "Job") {
    if (condition(object, "Complete")?.status === "True") return { state: "ready", label: "Completed" };
    if (object.spec?.suspend === true) return { state: "unknown", label: "Приостановлен" };
    return { state: "progressing", label: "Running" };
  }
  if (object.kind === "PersistentVolumeClaim") {
    if (status.phase === "Bound") return { state: "ready", label: "Bound" };
    if (status.phase === "Lost") return { state: "failed", label: "Lost" };
    if (status.phase === "Pending") return { state: "progressing", label: "Pending" };
  }
  if (object.kind === "CustomResourceDefinition") {
    const established = condition(object, "Established");
    if (established?.status === "True") return { state: "ready", label: "Established" };
    if (established?.status === "False") return { state: "progressing", label: "Не установлен" };
  }

  if (["Service", "Secret", "ConfigMap"].includes(object.kind ?? "")) {
    return { state: "exists", label: "Существует", detail: "Для этого типа нет проверки готовности" };
  }

  for (const type of ["Ready", "Available", "Healthy", "Reconciled", "Succeeded"]) {
    const current = condition(object, type);
    if (current?.status === "True") {
      if (!generationObserved(object)) return { state: "progressing", label: "Progressing", detail: "Состояние относится к предыдущему поколению" };
      return { state: "ready", label: type };
    }
    if (current?.status === "False") return { state: "progressing", label: `Not ${type}`, detail: nonEmptyString(current.reason) ?? undefined };
  }
  return { state: "unknown", label: "Unknown", detail: "У ресурса нет поддерживаемого сигнала готовности" };
}

export function hasOwnerUid(object: K8sObject, ownerUid: string, ownerKind?: string): boolean {
  if (!ownerUid) return false;
  return (object.metadata.ownerReferences ?? []).some((owner) => owner.uid === ownerUid && (!ownerKind || owner.kind === ownerKind));
}

export function relatedPodsByOwner(resource: K8sObject, pods: K8sObject[], intermediates: K8sObject[] = []): K8sObject[] {
  const uid = resource.metadata.uid;
  if (!uid) return [];
  if (resource.kind === "Deployment") {
    const childUids = new Set(intermediates.filter((item) => hasOwnerUid(item, uid, "Deployment")).map((item) => item.metadata.uid).filter(Boolean));
    return pods.filter((pod) => (pod.metadata.ownerReferences ?? []).some((owner) => owner.kind === "ReplicaSet" && childUids.has(owner.uid)));
  }
  return pods.filter((pod) => hasOwnerUid(pod, uid, resource.kind));
}

export function helmResourceIdentity(ref: Pick<ResolvedHelmResource, "apiVersion" | "kind" | "name" | "namespace">): string {
  return `${ref.apiVersion}\u0000${ref.kind}\u0000${ref.namespace ?? ""}\u0000${ref.name}`;
}
