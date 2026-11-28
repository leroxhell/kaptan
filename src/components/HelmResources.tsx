import { useMemo } from "react";
import { Boxes } from "lucide-react";
import { PanelTitle } from "../ui/panel";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, Package, RefreshCw } from "lucide-react";
import { ApiHttpError, api, type GvpRef, type K8sObject, type ResourceInfo } from "../lib/api";
import { settleLimited } from "../lib/concurrency";
import {
  helmResourceHealth,
  helmResourceIdentity,
  hasOwnerUid,
  parseHelmResourceManifests,
  relatedPodsByOwner,
  resolveHelmResourceRefs,
  summarizeHelmReadiness,
  type HelmHookManifest,
  type HelmResourceHealth,
  type ResolvedHelmResource,
} from "../lib/helmResources";
import { selectorFor, selectorString } from "../lib/selectors";
import { objSessionId, useApp, type ObjRef } from "../store/app";
import { Btn, Pill, Spinner } from "../ui/prims";
import type { Tone } from "../lib/podstatus";

type FetchState = "present" | "missing" | "forbidden" | "error";
interface ResourceSnapshot {
  ref: ResolvedHelmResource;
  state: FetchState;
  object?: K8sObject;
  health?: HelmResourceHealth;
  error?: string;
  pods?: K8sObject[];
  podHealth?: HelmResourceHealth[];
  relatedIncomplete?: string;
}

const METADATA_ONLY_KINDS = new Set(["Secret", "ConfigMap"]);
const POD_OWNER_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job"]);
const NO_HOOKS: HelmHookManifest[] = [];
const RELATED_OWNER_LIMIT = 24;
const RELATED_REQUEST_LIMIT = 36;
const RELATED_POD_LIMIT = 1_000;

function exactGvp(discovery: ResourceInfo[], apiVersion: string, kind: string): GvpRef | null {
  const slash = apiVersion.indexOf("/");
  const group = slash < 0 ? "" : apiVersion.slice(0, slash);
  const version = slash < 0 ? apiVersion : apiVersion.slice(slash + 1);
  const matches = discovery.filter((item) => item.group === group && item.version === version && item.kind === kind && !item.plural.includes("/"));
  if (matches.length !== 1) return null;
  const item = matches[0];
  return { group: item.group, version: item.version, plural: item.plural, kind: item.kind, namespaced: item.namespaced };
}

function fetchError(error: unknown): Pick<ResourceSnapshot, "state" | "error"> {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ApiHttpError && error.status === 404) return { state: "missing", error: message };
  if (error instanceof ApiHttpError && error.status === 403) return { state: "forbidden", error: message };
  return { state: "error", error: message };
}

async function loadResources(ctx: string, refs: ResolvedHelmResource[], discovery: ResourceInfo[], signal: AbortSignal): Promise<ResourceSnapshot[]> {
  const settled = await settleLimited(refs, async (ref) => {
    signal.throwIfAborted();
    const object = METADATA_ONLY_KINDS.has(ref.kind)
      ? await api.getMetadata(ctx, ref.gvp, ref.name, ref.namespace, signal)
      : await api.get(ctx, ref.gvp, ref.name, ref.namespace, false, signal);
    return { ref, state: "present" as const, object, health: helmResourceHealth(object) };
  }, 6);
  signal.throwIfAborted();
  const snapshots: ResourceSnapshot[] = settled.map((result, index) => result.status === "fulfilled"
    ? result.value
    : { ref: refs[index], ...fetchError(result.reason) });

  const podGvp = exactGvp(discovery, "v1", "Pod");
  const replicaSetGvp = exactGvp(discovery, "apps/v1", "ReplicaSet");
  const owners = snapshots.filter((item) => item.object?.metadata.uid && item.ref.namespace && POD_OWNER_KINDS.has(item.ref.kind));
  if (!owners.length) return snapshots;
  if (!podGvp) {
    for (const item of owners) item.relatedIncomplete = "Pod API недоступен в discovery";
    return snapshots;
  }

  const boundedOwners: ResourceSnapshot[] = [];
  let requestBudget = 0;
  for (const item of owners) {
    const cost = item.ref.kind === "Deployment" ? 2 : 1;
    if (boundedOwners.length >= RELATED_OWNER_LIMIT || requestBudget + cost > RELATED_REQUEST_LIMIT) {
      item.relatedIncomplete = `Связанные Pods не проверены: общий лимит — ${RELATED_OWNER_LIMIT} controller и ${RELATED_REQUEST_LIMIT} запросов`;
      continue;
    }
    boundedOwners.push(item);
    requestBudget += cost;
  }

  const related = await settleLimited(boundedOwners, async (item) => {
    signal.throwIfAborted();
    const object = item.object!;
    const namespace = item.ref.namespace!;
    const uid = object.metadata.uid!;
    const selector = selectorString(selectorFor(object));
    const podLabels = selector ?? (object.kind === "Job" ? `controller-uid=${uid}` : null);
    if (!podLabels) throw new Error("У ресурса нет безопасного selector для поиска Pods");

    if (object.kind === "Deployment") {
      if (!replicaSetGvp) throw new Error("ReplicaSet API недоступен в discovery");
      const replicas = await api.list(ctx, replicaSetGvp, { ns: namespace, labels: podLabels, signal, maxItems: 200 });
      signal.throwIfAborted();
      const verifiedReplicas = replicas.items.filter((candidate) => hasOwnerUid(candidate, uid, "Deployment"));
      if (!verifiedReplicas.length) return [];
      const pods = await api.list(ctx, podGvp, { ns: namespace, labels: podLabels, signal, maxItems: 200 });
      signal.throwIfAborted();
      return relatedPodsByOwner(object, pods.items, verifiedReplicas);
    }
    const pods = await api.list(ctx, podGvp, { ns: namespace, labels: podLabels, signal, maxItems: 200 });
    signal.throwIfAborted();
    return relatedPodsByOwner(object, pods.items);
  }, 6);
  signal.throwIfAborted();
  let relatedPodCount = 0;
  related.forEach((result, index) => {
    const target = boundedOwners[index];
    if (result.status === "fulfilled") {
      const room = Math.max(0, RELATED_POD_LIMIT - relatedPodCount);
      target.pods = result.value.slice(0, room);
      target.podHealth = target.pods.map(helmResourceHealth);
      relatedPodCount += target.pods.length;
      if (target.pods.length < result.value.length) {
        target.relatedIncomplete = `Показана часть связанных Pods: общий лимит ${RELATED_POD_LIMIT}`;
      }
    } else {
      target.relatedIncomplete = result.reason instanceof Error ? result.reason.message : String(result.reason);
    }
  });
  return snapshots;
}

function toneForHealth(health: HelmResourceHealth | undefined): Tone {
  if (!health) return "gray";
  if (health.state === "ready") return "green";
  if (health.state === "failed") return "red";
  if (health.state === "progressing") return "yellow";
  if (health.state === "exists") return "blue";
  return "gray";
}

function toneForFetch(state: FetchState): Tone {
  return state === "missing" ? "gray" : "red";
}

function snapshotLabel(snapshot: ResourceSnapshot): string {
  if (snapshot.state === "missing") return snapshot.ref.hook && !snapshot.ref.inReleaseManifest ? "Не найден (hook мог быть удалён)" : "Не найден";
  if (snapshot.state === "forbidden") return "Доступ запрещён";
  if (snapshot.state === "error") return "Ошибка чтения";
  return snapshot.health?.label ?? "Unknown";
}

function openPinned(ctx: string, ref: ResolvedHelmResource, object?: K8sObject) {
  const target: ObjRef = { ctx, gvp: ref.gvp, name: ref.name, ns: ref.namespace, uid: object?.metadata.uid };
  const app = useApp.getState();
  app.openObject(target);
  app.pinObject(objSessionId(target));
}

export function HelmResources({
  ctx,
  ns,
  manifest,
  hooks,
  polling = true,
}: {
  ctx: string;
  ns: string;
  manifest: string;
  hooks?: HelmHookManifest[];
  polling?: boolean;
}) {
  const queryClient = useQueryClient();
  const releaseHooks = hooks ?? NO_HOOKS;
  const parsed = useMemo(() => parseHelmResourceManifests(manifest, releaseHooks), [manifest, releaseHooks]);
  const discoveryQuery = useQuery({
    queryKey: ["discovery", ctx],
    queryFn: () => api.discovery(ctx),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const resolved = useMemo(
    () => resolveHelmResourceRefs(parsed.refs, discoveryQuery.data?.resources ?? [], ns),
    [parsed.refs, discoveryQuery.data, ns],
  );
  const resourceKey = useMemo(() => resolved.resources.map((ref) => [
    helmResourceIdentity(ref), ref.gvp.plural, String(ref.gvp.namespaced), String(ref.inReleaseManifest), String(ref.hook), ...ref.hookNames,
  ].join("\u0001")).join("\n"), [resolved.resources]);
  const discoveredResources = discoveryQuery.data?.resources;
  const resourcesQuery = useQuery({
    queryKey: ["helm-release-resources", ctx, resourceKey],
    queryFn: ({ signal }) => {
      if (!discoveredResources) throw new Error("Данные discovery недоступны");
      return loadResources(ctx, resolved.resources, discoveredResources, signal);
    },
    enabled: !!discoveredResources && resolved.resources.length > 0,
    staleTime: 10_000,
    refetchInterval: polling ? 15_000 : false,
    refetchIntervalInBackground: false,
    retry: false,
  });

  const snapshots = resourcesQuery.data ?? [];
  const staleSnapshots = (resourcesQuery.isRefetchError && snapshots.length > 0)
    || (discoveryQuery.isRefetchError && !!discoveryQuery.data);
  const summary = summarizeHelmReadiness(snapshots.filter((item) => item.state === "present").map((item) => item.health));
  const { assessable, ready, failed, unknown } = summary;
  const unavailable = snapshots.filter((item) => item.state !== "present").length;
  const partial = staleSnapshots || parsed.truncated || parsed.issues.length > 0 || resolved.issues.length > 0 || snapshots.some((item) => item.state !== "present" || item.relatedIncomplete);
  const issues = [...parsed.issues, ...(discoveryQuery.data ? resolved.issues : [])];
  const refresh = async () => {
    try {
      await queryClient.fetchQuery({ queryKey: ["discovery", ctx], queryFn: () => api.discovery(ctx, true), staleTime: 0 });
    } catch {
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ["helm-release-resources", ctx], refetchType: "active" });
  };

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="Ресурсы Helm release">
      <div className="flex min-h-[42px] shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] px-4 py-2">
        <Package size={14} className="shrink-0 text-[var(--text-3)]" />
        <PanelTitle as="h2" icon={Boxes}>Ресурсы release</PanelTitle>
        <Pill tone={staleSnapshots ? "gray" : failed ? "red" : assessable > 0 && ready === assessable ? "green" : "gray"}>
          {assessable > 0 ? `Ready ${ready}/${assessable}` : "Ready: н/д"}
        </Pill>
        {failed > 0 && <Pill tone="red">Failed {failed}</Pill>}
        {unknown > 0 && <Pill tone="gray">Unknown {unknown}</Pill>}
        {unavailable > 0 && <Pill tone="red">Нет данных {unavailable}</Pill>}
        {staleSnapshots && <Pill tone="yellow">Данные устарели</Pill>}
        {partial && <Pill tone="yellow">Неполные данные</Pill>}
        {(discoveryQuery.isFetching || resourcesQuery.isFetching) && <Spinner size={12} />}
        <div className="min-w-2 flex-1" />
        <Btn
          disabled={discoveryQuery.isFetching || resourcesQuery.isFetching}
          onClick={() => void refresh()}
        >
          <RefreshCw size={12} className={discoveryQuery.isFetching || resourcesQuery.isFetching ? "animate-spin" : undefined} />
          Обновить
        </Btn>
      </div>

      <div className="flex-1 overflow-auto px-4 py-3">
        <p className="mb-3 text-[11.5px] leading-relaxed text-[var(--text-3)]">
          Готовность рассчитана по текущему состоянию объектов в кластере и отображается отдельно от статуса Helm release.
          {parsed.refs.some((ref) => ref.hook) && " Hook-объекты могут отсутствовать после выполнения из-за политики удаления hook."}
        </p>

        {(discoveryQuery.isError || resourcesQuery.isError || issues.length > 0) && (
          <div className="mb-3 rounded-lg border border-[var(--yellow)]/30 bg-[var(--yellow-soft)] px-3 py-2 text-[11.5px] leading-relaxed">
            <div className="flex items-center gap-1.5 font-semibold text-[var(--yellow)]"><AlertTriangle size={12} />Устаревшие или неполные данные</div>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 break-words text-[var(--text-2)]">
              {discoveryQuery.isError && <li>Discovery: {(discoveryQuery.error as Error).message}</li>}
              {resourcesQuery.isError && <li>Ресурсы: {(resourcesQuery.error as Error).message}</li>}
              {issues.map((issue, index) => <li key={`${index}-${issue}`}>{issue}</li>)}
            </ul>
          </div>
        )}

        {discoveryQuery.isLoading && <div className="flex h-28 items-center justify-center"><Spinner size={16} /></div>}
        {!discoveryQuery.isLoading && parsed.refs.length === 0 && !issues.length && (
          <div className="flex h-28 flex-col items-center justify-center gap-2 text-center text-[var(--text-3)]">
            <Package size={25} strokeWidth={1.5} />
            <span className="text-[12px]">В сохранённом manifest нет ресурсов</span>
          </div>
        )}

        <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 280px), 1fr))" }}>
          {snapshots.map((snapshot) => {
            const health = snapshot.state === "present" ? snapshot.health : undefined;
            const podReady = snapshot.podHealth?.filter((item) => item.state === "ready").length ?? 0;
            return (
              <button
                key={helmResourceIdentity(snapshot.ref)}
                type="button"
                disabled={snapshot.state !== "present"}
                onClick={() => openPinned(ctx, snapshot.ref, snapshot.object)}
                className="group min-w-0 rounded-[10px] bg-[var(--panel-bg)] p-3 text-left hairline enabled:hover:bg-[var(--bg-hover)] disabled:cursor-default"
              >
                <div className="flex min-w-0 items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="break-all text-[12.5px] font-semibold">{snapshot.ref.name}</span>
                      {snapshot.ref.hook && <Pill tone="blue">Hook</Pill>}
                    </div>
                    <div className="mt-0.5 break-words text-[10.5px] text-[var(--text-3)]">
                      {snapshot.ref.apiVersion} · {snapshot.ref.kind}{snapshot.ref.namespace ? ` · ${snapshot.ref.namespace}` : " · уровень кластера"}
                    </div>
                  </div>
                  {snapshot.state === "present" && <ExternalLink size={12} className="mt-0.5 shrink-0 text-[var(--text-3)] group-hover:text-[var(--accent)]" />}
                </div>
                <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
                  <Pill tone={staleSnapshots ? "gray" : snapshot.state === "present" ? toneForHealth(health) : toneForFetch(snapshot.state)}>{snapshotLabel(snapshot)}{staleSnapshots ? " · устарело" : ""}</Pill>
                  {snapshot.pods && <Pill tone={staleSnapshots ? "gray" : snapshot.podHealth?.some((item) => item.state === "failed") ? "red" : podReady === snapshot.pods.length && snapshot.pods.length > 0 ? "green" : "gray"}>Pods {podReady}/{snapshot.pods.length}</Pill>}
                </div>
                {(health?.detail || snapshot.error || snapshot.relatedIncomplete) && (
                  <div className="mt-2 break-words text-[10.5px] leading-relaxed text-[var(--text-3)]">
                    {health?.detail || snapshot.error}
                    {snapshot.relatedIncomplete && <div>Связанные Pods: {snapshot.relatedIncomplete}</div>}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
