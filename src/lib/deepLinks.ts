import type { ContextInfo } from "./api";
import type { ObjRef } from "../store/app";

export const DEEP_LINK_SCHEME = "kaptan:";
export const OPEN_RESOURCE_LINK_EVENT = "kaptan:open-resource-link";

export function inspectResourceLinkInput(raw: string): { link: ResourceDeepLink; error?: never } | { link?: never; error: string } | null {
  if (!/^kaptan:/i.test(raw.trim())) return null;
  try {
    return { link: parseResourceDeepLink(raw.trim()) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function requestResourceLinkOpen(raw: string): void {
  parseResourceDeepLink(raw.trim());
  window.dispatchEvent(new CustomEvent(OPEN_RESOURCE_LINK_EVENT, { detail: raw.trim() }));
}
const ALLOWED_TABS = new Set(["overview", "diagnostics", "logs", "yaml", "events", "used-by"]);

export interface ResourceDeepLink {
  clusterId: string;
  ref: Omit<ObjRef, "ctx">;
  tab?: string;
  container?: string;
}

function normalizedServer(server: string): string {
  return server.trim().replace(/\/+$/, "").toLowerCase();
}

export async function clusterDeepLinkId(context: Pick<ContextInfo, "server">): Promise<string> {
  const source = new TextEncoder().encode(`kaptan-cluster-v1\n${normalizedServer(context.server)}`);
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", source);
    return [...new Uint8Array(digest)].slice(0, 12).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  let hash = 0x811c9dc5;
  for (const byte of source) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return `fallback-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export async function buildResourceDeepLink(
  ref: ObjRef,
  context: Pick<ContextInfo, "server">,
  options?: { tab?: string; container?: string },
): Promise<string> {
  const url = new URL("kaptan://resource");
  url.searchParams.set("cluster", await clusterDeepLinkId(context));
  url.searchParams.set("group", ref.gvp.group);
  url.searchParams.set("version", ref.gvp.version);
  url.searchParams.set("plural", ref.gvp.plural);
  url.searchParams.set("kind", ref.gvp.kind);
  url.searchParams.set("namespaced", ref.gvp.namespaced ? "1" : "0");
  if (ref.ns) url.searchParams.set("namespace", ref.ns);
  url.searchParams.set("name", ref.name);
  if (options?.tab && ALLOWED_TABS.has(options.tab)) url.searchParams.set("tab", options.tab);
  if (options?.container) url.searchParams.set("container", options.container);
  return url.toString();
}

const FIELD_LIMITS: Record<string, number> = {
  cluster: 96,
  group: 255,
  version: 64,
  plural: 128,
  kind: 128,
  namespace: 253,
  name: 253,
  container: 253,
};

function field(url: URL, key: string, required = true): string | undefined {
  const value = url.searchParams.get(key)?.trim();
  if (!value) {
    if (required) throw new Error(`В ссылке отсутствует поле ${key}.`);
    return undefined;
  }
  if (value.length > (FIELD_LIMITS[key] ?? 255) || /[\u0000-\u001f]/.test(value)) {
    throw new Error(`Поле ${key} в ссылке имеет недопустимое значение.`);
  }
  return value;
}

export function parseResourceDeepLink(raw: string): ResourceDeepLink {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Ссылка Kaptan имеет неверный формат.");
  }
  if (url.protocol !== DEEP_LINK_SCHEME || url.hostname !== "resource" || (url.pathname && url.pathname !== "/")) {
    throw new Error("Kaptan поддерживает только ссылки вида kaptan://resource.");
  }
  const tabValue = field(url, "tab", false);
  if (tabValue && !ALLOWED_TABS.has(tabValue)) throw new Error("Ссылка запрашивает неизвестную вкладку.");
  const namespacedRaw = field(url, "namespaced");
  if (namespacedRaw !== "0" && namespacedRaw !== "1") throw new Error("Неверный тип области ресурса в ссылке.");
  const namespaced = namespacedRaw === "1";
  const namespace = field(url, "namespace", false);
  if (namespaced && !namespace) throw new Error("В ссылке на namespaced-ресурс отсутствует namespace.");

  return {
    clusterId: field(url, "cluster")!,
    ref: {
      gvp: {
        group: field(url, "group", false) ?? "",
        version: field(url, "version")!,
        plural: field(url, "plural")!,
        kind: field(url, "kind")!,
        namespaced,
      },
      name: field(url, "name")!,
      ns: namespaced ? namespace : null,
    },
    tab: tabValue,
    container: field(url, "container", false),
  };
}
