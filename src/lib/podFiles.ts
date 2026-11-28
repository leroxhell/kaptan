import type { K8sObject } from "./api";

const MAX_PATH = 4096;

export function normalizePath(path: string): string | null {
  if (!path.startsWith("/") || path.includes("\0") || path.length > MAX_PATH) return null;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export const joinPath = (dir: string, name: string): string | null => normalizePath(`${dir === "/" ? "" : dir}/${name}`);

export const parentPath = (path: string): string => (path === "/" ? "/" : normalizePath(path.slice(0, path.lastIndexOf("/"))) ?? "/");

export const withinRoot = (root: string, path: string): boolean => root === "/" || path === root || path.startsWith(`${root}/`);

export function resolvePath(root: string, asked: string): string | null {
  const path = normalizePath(asked.trim());
  return path !== null && withinRoot(root, path) ? path : null;
}

export interface BrowsableContainer { name: string; running: boolean }

const CONTAINER_GROUPS: [spec: string, statuses: string][] = [
  ["containers", "containerStatuses"],
  ["initContainers", "initContainerStatuses"],
  ["ephemeralContainers", "ephemeralContainerStatuses"],
];

export const podIsRunning = (pod: K8sObject): boolean => pod.status?.phase === "Running" && !pod.metadata?.deletionTimestamp;

export function podContainers(pod: K8sObject): BrowsableContainer[] {
  return CONTAINER_GROUPS.flatMap(([spec, statuses]) =>
    ((pod.spec?.[spec] ?? []) as unknown as { name?: string }[]).map((container) => ({
      name: String(container?.name ?? ""),
      running: ((pod.status?.[statuses] ?? []) as unknown as { name?: string; state?: { running?: unknown } }[])
        .some((status) => status?.name === container?.name && !!status?.state?.running),
    })),
  ).filter((container) => container.name);
}

export function firstContainer(pod: K8sObject): string {
  const all = podContainers(pod);
  return (all.find((container) => container.running) ?? all[0])?.name ?? "";
}

export interface VolumeMount {
  id: string;
  podName: string;
  container: string;
  path: string;
  subPath?: string;
  readOnly: boolean;
  running: boolean;
}

export function pvcMounts(claim: K8sObject, pods: K8sObject[]): VolumeMount[] {
  const claimName = claim.metadata.name;
  return pods.flatMap((pod) => {
    const volumes = (pod.spec?.volumes ?? []) as unknown as { name?: string; claim?: string; readOnly?: boolean }[];
    const mounted = volumes.filter((volume) => volume?.claim === claimName);
    if (!mounted.length) return [];
    return CONTAINER_GROUPS.flatMap(([spec, statuses]) =>
      ((pod.spec?.[spec] ?? []) as unknown as { name?: string; mounts?: { volume?: string; path?: string; subPath?: string; subPathExpr?: string; readOnly?: boolean }[] }[]).flatMap((container) =>
        (container?.mounts ?? []).flatMap((mount) => {
          const volume = mounted.find((entry) => entry.name === mount.volume);
          if (!volume || !container?.name || !mount.path) return [];
          const running = podIsRunning(pod) &&
            ((pod.status?.[statuses] ?? []) as unknown as { name?: string; running?: boolean }[]).some((status) => status.name === container.name && status.running === true);
          return [{
            id: `${pod.metadata.uid ?? pod.metadata.name}/${container.name}${mount.path}`,
            podName: pod.metadata.name ?? "",
            container: container.name,
            path: mount.path,
            subPath: mount.subPath || mount.subPathExpr || undefined,
            readOnly: !!(mount.readOnly || volume.readOnly),
            running,
          }];
        }),
      ),
    );
  });
}

export function pickMount(mounts: VolumeMount[], selectedId: string): VolumeMount | undefined {
  return mounts.find((mount) => mount.id === selectedId)
    ?? mounts.find((mount) => mount.running && !mount.subPath)
    ?? mounts.find((mount) => mount.running)
    ?? mounts[0];
}

export const HELPER_LABEL = "kaptan.io/pvc-files";
export const HELPER_MOUNT = "/volume";
export const DEFAULT_HELPER_IMAGE = "busybox:1.37";

export function helperPodFor(claim: K8sObject, pods: K8sObject[]): K8sObject | undefined {
  return pods.find((pod) => pod.metadata?.labels?.[HELPER_LABEL] === claim.metadata.uid);
}

export type HelperBlock = "block" | "gone" | "single";

export interface HelperPlan {
  blocked?: HelperBlock;
  node?: string;
  tolerations?: unknown[];
  readOnly: boolean;
}

export function helperPlan(claim: K8sObject, pods: K8sObject[]): HelperPlan {
  const modes: string[] = claim.spec?.accessModes ?? [];
  if (claim.spec?.volumeMode === "Block") return { blocked: "block", readOnly: false };
  if (claim.metadata?.deletionTimestamp || claim.status?.phase === "Lost") return { blocked: "gone", readOnly: false };
  const consumers = pods.filter((pod) =>
    ((pod.spec?.volumes ?? []) as unknown as { claim?: string }[]).some((volume) => volume?.claim === claim.metadata.name));
  const active = consumers.filter((pod) => !["Succeeded", "Failed"].includes(pod.status?.phase ?? ""));
  if (modes.includes("ReadWriteOncePod") && active.length > 0) return { blocked: "single", readOnly: false };
  const onNode = modes.includes("ReadWriteOnce")
    ? (active.find((pod) => pod.spec?.nodeName && pod.status?.phase === "Running") ?? active.find((pod) => pod.spec?.nodeName))
    : undefined;
  return {
    node: onNode?.spec?.nodeName || undefined,
    tolerations: onNode?.spec?.tolerations ?? [],
    readOnly: modes.length > 0 && modes.every((mode) => mode === "ReadOnlyMany"),
  };
}

export const helperPodName = (claim: K8sObject): string => `pvc-files-${claim.metadata.uid ?? ""}`;

export function browsingPod(claim: K8sObject, image: string, plan: HelperPlan): K8sObject {
  const name = claim.metadata.name ?? "";
  const uid = claim.metadata.uid ?? "";
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: helperPodName(claim),
      namespace: claim.metadata.namespace ?? "",
      labels: { [HELPER_LABEL]: uid },
      ownerReferences: [{ apiVersion: "v1", kind: "PersistentVolumeClaim", name, uid }],
    },
    spec: {
      automountServiceAccountToken: false,
      restartPolicy: "Never",
      terminationGracePeriodSeconds: 5,
      ...(plan.node ? {
        affinity: {
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [{ matchFields: [{ key: "metadata.name", operator: "In", values: [plan.node] }] }],
            },
          },
        },
        tolerations: plan.tolerations ?? [],
      } : {}),
      containers: [{
        name: "files",
        image,
        command: ["sleep", "infinity"],
        resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { cpu: "100m", memory: "128Mi" } },
        securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } },
        volumeMounts: [{ name: "data", mountPath: HELPER_MOUNT, readOnly: plan.readOnly }],
      }],
      volumes: [{ name: "data", persistentVolumeClaim: { claimName: name, readOnly: plan.readOnly } }],
    },
  } as unknown as K8sObject;
}

export const NO_PLAN: HelperPlan = { readOnly: false };

export function shortModified(raw: string): string {
  const full = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/.exec(raw.trim());
  return full ? `${full[1]} ${full[2]}` : raw.replace(/\s+/g, " ");
}

const CODE = new Set(["yaml", "yml", "json", "toml", "ini", "conf", "cfg", "env", "properties", "xml", "sh", "bash", "py", "js", "ts", "sql", "tf"]);

export function looksLike(name: string): "code" | "log" | "file" {
  const parts = name.split(".");
  const extension = (parts.length > 1 ? parts.pop()! : "").toLowerCase();
  if (extension === "log" || extension === "out" || name.endsWith("-log")) return "log";
  if (CODE.has(extension)) return "code";
  return "file";
}

export const downloadName = (file: { name: string; isDir: boolean }): string => (file.isDir ? `${file.name}.tar` : file.name);
