import { matchesRequestedObject } from "./resourceIdentity";
import { beginActivity } from "../store/activity";
import { invoke } from "@tauri-apps/api/core";
export { matchesRequestedObject, objectIdentity, objectQueryKey } from "./resourceIdentity";

let base = "";
let wsBase = "";
let token = "dev";
let ready: Promise<void> | null = null;

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && !!window.__TAURI_INTERNALS__;
}

export function initApi(): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    if (isTauri()) {
      const info = await invoke<{ port: number; token: string }>("server_info");
      base = `http://127.0.0.1:${info.port}`;
      wsBase = `ws://127.0.0.1:${info.port}`;
      token = info.token;
    } else {
      base = "";
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      wsBase = `${proto}//${location.host}`;
      token = "dev";
    }
  })();
  ready.catch(() => {
    ready = null;
  });
  return ready;
}

export class ApiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiHttpError";
  }
}

export async function http<T = unknown>(path: string, init?: RequestInit, readTimeoutMs = 30_000): Promise<T> {
  await initApi();
  const controller = new AbortController();
  const abort = () => controller.abort(init?.signal?.reason);
  if (init?.signal?.aborted) abort();
  else init?.signal?.addEventListener("abort", abort, { once: true });
  const read = !init?.method || init.method === "GET";
  const finish = read ? undefined : beginActivity("Выполняется операция API");
  const timer = read ? setTimeout(() => controller.abort(new Error("Запрос не дождался ответа. Проверьте соединение и повторите.")), readTimeoutMs) : undefined;
  try {
    const res = await fetch(base + path, {
    ...init,
    signal: controller.signal,
    headers: {
      "x-kaptan-token": token,
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      const j = await res.json();
      msg = j.error || msg;
    } catch {
    }
    throw new ApiHttpError(msg, res.status);
  }
  return await res.json();
} finally { finish?.(); clearTimeout(timer); init?.signal?.removeEventListener("abort", abort); }
}

export async function httpRaw(path: string, init?: RequestInit): Promise<Response> {
  await initApi();
  return fetch(base + path, { ...init, headers: { "x-kaptan-token": token, ...init?.headers } });
}

export function wsUrl(path: string): string {
  const sep = path.includes("?") ? "&" : "?";
  return `${wsBase}${path}${sep}token=${encodeURIComponent(token)}`;
}

export interface PodFile {
  name: string;
  isDir: boolean;
  size: string;
  mode: string;
  owner: string;
  modified: string;
  link?: string;
}

export interface PodFileQuery {
  ns: string;
  pod: string;
  container: string;
  path: string;
  root?: string;
}

const podFileParams = (q: PodFileQuery) =>
  new URLSearchParams({ ns: q.ns, pod: q.pod, container: q.container, path: q.path, ...(q.root ? { root: q.root } : {}) }).toString();

export interface ContextInfo {
  name: string;
  cluster: string;
  server: string;
  user: string;
  namespace: string | null;
  current: boolean;
  source: "system" | "app";
  removable: boolean;
}

export interface ResourceInfo {
  group: string;
  version: string;
  kind: string;
  plural: string;
  namespaced: boolean;
  verbs: string[];
}

export interface GvpRef {
  group: string;
  version: string;
  plural: string;
  kind: string;
  namespaced: boolean;
}

export interface SearchResource extends GvpRef {
  name: string;
  namespace?: string;
  pv?: string;
  claim?: string;
}

function assertRequestedObject(object: K8sObject, g: GvpRef, name: string, ns?: string | null): K8sObject {
  if (!matchesRequestedObject(object, g, name, ns)) {
    const expectedApiVersion = g.group ? `${g.group}/${g.version}` : g.version;
    const expectedNs = ns ?? null;
    const actualNs = object?.metadata?.namespace ?? null;
    const actual = `${object?.apiVersion ?? "?"} ${object?.kind ?? "?"} ${actualNs ? `${actualNs}/` : ""}${object?.metadata?.name ?? "?"}`;
    const expected = `${expectedApiVersion} ${g.kind} ${expectedNs ? `${expectedNs}/` : ""}${name}`;
    throw new ApiHttpError(`Ответ не соответствует запрошенному ресурсу: ожидался ${expected}, получен ${actual}`, 502);
  }
  return object;
}

export function gvpQuery(g: GvpRef, ns?: string | null): string {
  const p = new URLSearchParams({
    group: g.group,
    version: g.version,
    plural: g.plural,
    kind: g.kind,
    namespaced: String(g.namespaced),
  });
  if (ns) p.set("ns", ns);
  return p.toString();
}

export interface DrainStatus {
  id: string; ctx: string; node: string; phase: "running" | "complete" | "failed" | "cancelled";
  total: number; remaining: number; evicted: number; skipped: number; message: string;
}

export interface DrainPreview {
  inspection: {
    collectedAt: string;
    errors: string[];
    pods: {
      ns: string; name: string; uid: string; skip: string | null; terminating: boolean;
      controller: { kind: string; name: string; replicas: number | null; readyReplicas?: number | null } | null;
      pdbs: { name: string; disruptionsAllowed: number | null; currentHealthy: number | null; desiredHealthy: number | null; statusCurrent: boolean; unhealthyPodEvictionPolicy?: string | null }[];
      storage: { claim: string; pv: string; local: boolean; nodeAffinity: boolean }[];
      warnings: string[]; unknown: string[];
    }[];
  };
  nodeUid: string;
  approvedUids: string[];
  ok: boolean;
  total: number;
  evictable: number;
  skipped: { ns: string; name: string; reason: string }[];
  unmanaged: { ns: string; name: string }[];
  emptyDir: { ns: string; name: string; volumes: string[] }[];
}

export interface ListOptions {
  ns?: string; labels?: string; fields?: string;
  view?: "references" | "scheduling" | "metadata" | "mounts";
  signal?: AbortSignal; maxItems?: number; limit?: number;
}

async function listPages(ctx: string, g: GvpRef, opts: ListOptions, onPage?: (page: K8sObject[]) => void): Promise<{ items: K8sObject[] }> {
  let q = gvpQuery(g, opts.ns);
  if (opts.labels) q += `&labels=${encodeURIComponent(opts.labels)}`;
  if (opts.fields) q += `&fields=${encodeURIComponent(opts.fields)}`;
  if (opts.view) q += `&view=${opts.view}`;
  if (opts.limit) q += `&limit=${opts.limit}`;
  const items: K8sObject[] = [];
  let continuation = "";
  do {
    opts.signal?.throwIfAborted();
    const page = await http<{ items: K8sObject[]; continue?: string; view?: string }>(`/api/ctx/${encodeURIComponent(ctx)}/list?${q}${continuation ? `&continue=${encodeURIComponent(continuation)}` : ""}`, { signal: opts.signal });
    if (opts.view && page.view !== opts.view) throw new Error("Backend не поддерживает этот режим проверки. Перезапустите обновлённое приложение.");
    items.push(...page.items);
    onPage?.(page.items);
    if (items.length > (opts.maxItems ?? 50_000) || (page.continue && (items.length >= (opts.maxItems ?? 50_000) || page.continue === continuation))) throw new Error("Список ресурсов слишком большой или пагинация зависла. Выберите namespace или более узкий selector.");
    continuation = page.continue ?? "";
  } while (continuation);
  return { items };
}

export const api = {
  contexts: () => http<{ contexts: ContextInfo[] }>("/api/contexts"),
  importKubeconfig: (content: string) =>
    http<{ ok: boolean; contexts: string[] }>("/api/app-kubeconfigs", {
      method: "POST",
      body: JSON.stringify({ content }),
    }),
  deleteAppContext: (context: string) =>
    http<{ ok: boolean }>(`/api/app-kubeconfigs?context=${encodeURIComponent(context)}`, {
      method: "DELETE",
    }),
  ping: (ctx: string) => http<{ ok: boolean; version: string; credentialWarning?: boolean }>(`/api/ctx/${encodeURIComponent(ctx)}/ping`),
  discovery: (ctx: string, refresh = false) =>
    http<{ resources: ResourceInfo[] }>(`/api/ctx/${encodeURIComponent(ctx)}/discovery${refresh ? "?refresh=true" : ""}`),
  searchIndex: (ctx: string, namespaces: string[] = []) =>
    http<{ items: SearchResource[]; unavailable: number; truncated: boolean }>(`/api/ctx/${encodeURIComponent(ctx)}/search-index?namespaces=${encodeURIComponent(namespaces.join(","))}`),
  list: (ctx: string, g: GvpRef, opts?: ListOptions) => listPages(ctx, g, opts ?? {}),
  listNames: (ctx: string, g: GvpRef, opts: Omit<ListOptions, "view"> = {}, onPage?: (page: K8sObject[]) => void) =>
    listPages(ctx, g, { maxItems: 150_000, ...opts, view: "metadata", limit: 1000 }, onPage),
  get: async (ctx: string, g: GvpRef, name: string, ns?: string | null, full = false, signal?: AbortSignal) => {
    const object = await http<K8sObject>(
      `/api/ctx/${encodeURIComponent(ctx)}/obj?${gvpQuery(g, ns)}&name=${encodeURIComponent(name)}${full ? "&full=true" : ""}`,
      { signal },
    );
    return assertRequestedObject(object, g, name, ns);
  },
  getMetadata: async (ctx: string, g: GvpRef, name: string, ns?: string | null, signal?: AbortSignal) => {
    const object = await http<K8sObject>(`/api/ctx/${encodeURIComponent(ctx)}/obj?${gvpQuery(g, ns)}&name=${encodeURIComponent(name)}&metadata_only=true`, { signal });
    return assertRequestedObject(object, g, name, ns);
  },
  delete: (ctx: string, g: GvpRef, name: string, ns: string | null | undefined, uid: string) =>
    http(`/api/ctx/${encodeURIComponent(ctx)}/obj?${gvpQuery(g, ns)}&name=${encodeURIComponent(name)}&uid=${encodeURIComponent(uid)}`, {
      method: "DELETE",
    }),
  evictPod: (ctx: string, name: string, ns: string, uid: string) =>
    http<{ ok: boolean }>(`/api/ctx/${encodeURIComponent(ctx)}/pod/evict`, {
      method: "POST",
      body: JSON.stringify({ name, ns, uid }),
    }),
  apply: (ctx: string, objects: unknown[], ns?: string, dryRun = false) =>
    http<{ results: { kind: string; name?: string; namespace?: string; ok: boolean; error?: string }[]; dryRun?: boolean }>(
      `/api/ctx/${encodeURIComponent(ctx)}/apply`,
      { method: "POST", body: JSON.stringify({ objects, ns, dry_run: dryRun }) },
    ),
  edit: (ctx: string, original: unknown, object: unknown, dryRun = false) =>
    http<{ ok: boolean; changed: number; dryRun?: boolean }>(`/api/ctx/${encodeURIComponent(ctx)}/edit`, {
      method: "POST",
      body: JSON.stringify({ original, object, dry_run: dryRun }),
    }),
  podFiles: (ctx: string, q: PodFileQuery, signal?: AbortSignal) =>
    http<{ path: string; items: PodFile[]; truncated: boolean }>(`/api/ctx/${encodeURIComponent(ctx)}/pod/files?${podFileParams(q)}`, { signal }),
  podFileRead: (ctx: string, q: PodFileQuery, signal?: AbortSignal) =>
    http<{ data: string; truncated: boolean; binary: boolean }>(`/api/ctx/${encodeURIComponent(ctx)}/pod/file?${podFileParams(q)}`, { signal }),
  podFileDownload: (ctx: string, q: PodFileQuery, archive: boolean, signal?: AbortSignal) =>
    httpRaw(`/api/ctx/${encodeURIComponent(ctx)}/pod/file/download?${podFileParams(q)}&archive=${archive}`, { signal }),
  scale: (ctx: string, g: GvpRef, name: string, ns: string, replicas: number, uid?: string) =>
    http(`/api/ctx/${encodeURIComponent(ctx)}/scale?${gvpQuery(g, ns)}&name=${encodeURIComponent(name)}&uid=${encodeURIComponent(uid ?? "")}`, {
      method: "POST",
      body: JSON.stringify({ replicas }),
    }),
  restart: (ctx: string, g: GvpRef, name: string, ns: string, uid?: string) =>
    http(`/api/ctx/${encodeURIComponent(ctx)}/restart?${gvpQuery(g, ns)}&name=${encodeURIComponent(name)}&uid=${encodeURIComponent(uid ?? "")}`, {
      method: "POST",
      body: JSON.stringify({ at: new Date().toISOString() }),
    }),
  cronjob: (ctx: string, action: "trigger" | "suspend", body: { name: string; ns: string; suspend?: boolean; suffix?: string; uid?: string }) =>
    http<{ ok: boolean; job?: string }>(`/api/ctx/${encodeURIComponent(ctx)}/cronjob/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  job: (ctx: string, action: "rerun", body: { name: string; ns: string; uid: string; suffix: string }) =>
    http<{ ok: boolean; job: string }>(`/api/ctx/${encodeURIComponent(ctx)}/job/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  nodeAction: (ctx: string, action: "cordon" | "uncordon", name: string, nodeUid?: string) =>
    http<{ ok: boolean; evicted?: number; skipped?: number; errors?: string[] }>(`/api/ctx/${encodeURIComponent(ctx)}/node/${action}`, {
      method: "POST",
      body: JSON.stringify({ name, nodeUid }),
    }),
  startDrain: (ctx: string, name: string, preview: DrainPreview, id: string) =>
    http<DrainStatus>(`/api/ctx/${encodeURIComponent(ctx)}/node/drain`, { method: "POST", body: JSON.stringify({ name, id, nodeUid: preview.nodeUid, approvedUids: preview.approvedUids }), signal: AbortSignal.timeout(30_000) }),
  drainStatus: (id: string) => http<DrainStatus>(`/api/drains/${encodeURIComponent(id)}`),
  cancelDrain: (id: string) => http<DrainStatus>(`/api/drains/${encodeURIComponent(id)}`, { method: "DELETE" }),
  drainPreview: (ctx: string, name: string, nodeUid?: string, signal?: AbortSignal) =>
    http<DrainPreview>(`/api/ctx/${encodeURIComponent(ctx)}/node/drain-preview`, {
      method: "POST",
      body: JSON.stringify({ name, nodeUid }), signal,
    }),
  events: (
    ctx: string,
    opts: { ns?: string; name?: string; uid?: string; type?: "Normal" | "Warning"; limit?: number; signal?: AbortSignal },
  ) => {
    const p = new URLSearchParams();
    if (opts.ns) p.set("ns", opts.ns);
    if (opts.name) p.set("name", opts.name);
    if (opts.uid) p.set("uid", opts.uid);
    if (opts.type) p.set("event_type", opts.type);
    if (opts.limit) p.set("limit", String(opts.limit));
    return http<{ items: K8sObject[]; truncated?: boolean }>(`/api/ctx/${encodeURIComponent(ctx)}/events?${p}`, { signal: opts.signal });
  },
  metrics: (ctx: string, which: "nodes" | "pods", ns?: string) =>
    http<{ items: MetricsItem[] }>(`/api/ctx/${encodeURIComponent(ctx)}/metrics/${which}${ns ? `?ns=${encodeURIComponent(ns)}` : ""}`),
  helmReleases: (ctx: string, namespaces: string[] = []) => {
    const p = new URLSearchParams();
    if (namespaces.length) p.set("namespaces", namespaces.join(","));
    const query = p.toString();
    return http<{ releases: HelmReleaseMeta[] }>(`/api/ctx/${encodeURIComponent(ctx)}/helm/releases${query ? `?${query}` : ""}`);
  },
  helmDetail: (ctx: string, ns: string, name: string, revision?: number, storageKey?: string) => {
    const p = new URLSearchParams({ ns, name });
    if (revision !== undefined) p.set("revision", String(revision));
    if (storageKey) p.set("storage_key", storageKey);
    return http<HelmReleaseDetail>(`/api/ctx/${encodeURIComponent(ctx)}/helm/release?${p}`);
  },
  helmHistory: (ctx: string, ns: string, name: string) => {
    const p = new URLSearchParams({ ns, name });
    return http<{ history: HelmReleaseMeta[] }>(`/api/ctx/${encodeURIComponent(ctx)}/helm/release/history?${p}`);
  },
  helmCli: () => http<{ available: boolean; path?: string }>(`/api/helm/cli`),
  helmUninstall: (ctx: string, ns: string, name: string) =>
    http<{ ok: boolean; output: string }>(`/api/ctx/${encodeURIComponent(ctx)}/helm/uninstall`, {
      method: "POST",
      body: JSON.stringify({ ns, name }),
    }),
  helmRollback: (ctx: string, ns: string, name: string, revision: number) =>
    http<{ ok: boolean; output: string }>(`/api/ctx/${encodeURIComponent(ctx)}/helm/rollback`, {
      method: "POST",
      body: JSON.stringify({ ns, name, revision }),
    }),
  pfStart: (ctx: string, body: { kind: "pod" | "service"; name: string; ns: string; remote_port: number; local_port?: number }) =>
    http<PortForward>(`/api/ctx/${encodeURIComponent(ctx)}/portforward`, { method: "POST", body: JSON.stringify(body) }),
  pfList: () => http<{ portforwards: PortForward[] }>(`/api/portforwards`),
  pfStop: (id: number) => http(`/api/portforward/${id}`, { method: "DELETE" }),
};

export interface K8sObject {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    namespace?: string;
    uid?: string;
    creationTimestamp?: string;
    deletionTimestamp?: string;
    finalizers?: string[];
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: { kind: string; name: string; uid: string; controller?: boolean }[];
    resourceVersion?: string;
  };
  spec?: Record<string, any>;
  status?: Record<string, any>;
  data?: Record<string, any>;
  [k: string]: any;
}

export interface MetricsItem {
  metadata: { name: string; namespace?: string };
  usage?: { cpu: string; memory: string };
  containers?: { name: string; usage: { cpu: string; memory: string } }[];
  [k: string]: any;
}

export interface HelmReleaseMeta {
  name: string;
  namespace: string;
  revision: number;
  status: string;
  updated: string;
  storage_key: string;
}

export interface HelmRelease {
  name: string;
  namespace: string;
  revision: number;
  status: string;
  updated: string;
  chart: string;
  chart_version: string;
  app_version: string;
  description: string;
}

export interface HelmReleaseDetail {
  summary: HelmRelease;
  values: any;
  chart_values: any;
  manifest: string;
  notes: string;
  hooks?: { name?: string; manifest: string }[];
}

export interface PortForward {
  last_error?: string | null;
  id: number;
  ctx: string;
  ns: string;
  kind: string;
  name: string;
  pod: string;
  requested_port?: number;
  remote_port: number;
  local_port: number;
}
