import type { GvpRef, K8sObject } from "./api";

export interface PodOwner {
  kind: string;
  name: string;
  via?: { kind: string; name: string };
}

export function podOwner(pod: K8sObject): PodOwner | null {
  const ref = pod.metadata.ownerReferences?.find((owner) => owner.controller === true);
  if (!ref?.kind || !ref.name) return null;
  if (ref.kind === "ReplicaSet" && String((ref as { apiVersion?: string }).apiVersion ?? "apps/v1").startsWith("apps/")) {
    const hash = pod.metadata.labels?.["pod-template-hash"];
    if (hash && ref.name.length > hash.length + 1 && ref.name.endsWith(`-${hash}`)) {
      return { kind: "Deployment", name: ref.name.slice(0, -(hash.length + 1)), via: { kind: ref.kind, name: ref.name } };
    }
  }
  return { kind: ref.kind, name: ref.name };
}

export function podOwnerKey(pod: K8sObject): string | undefined {
  const owner = podOwner(pod);
  return owner ? `${owner.kind}/${owner.name}` : undefined;
}

export function ownerMatches(ownerKey: string | undefined, value: string, exact: boolean): boolean {
  const want = value.toLowerCase();
  if (want === "none") return ownerKey === undefined;
  if (!ownerKey) return false;
  const have = ownerKey.toLowerCase();
  if (!want.includes("/")) return have.slice(0, have.indexOf("/")) === want;
  return exact ? have === want : have.startsWith(want);
}

const OWNER_GVP: Record<string, GvpRef> = {
  Deployment: { group: "apps", version: "v1", plural: "deployments", kind: "Deployment", namespaced: true },
  ReplicaSet: { group: "apps", version: "v1", plural: "replicasets", kind: "ReplicaSet", namespaced: true },
  StatefulSet: { group: "apps", version: "v1", plural: "statefulsets", kind: "StatefulSet", namespaced: true },
  DaemonSet: { group: "apps", version: "v1", plural: "daemonsets", kind: "DaemonSet", namespaced: true },
  Job: { group: "batch", version: "v1", plural: "jobs", kind: "Job", namespaced: true },
  Node: { group: "", version: "v1", plural: "nodes", kind: "Node", namespaced: false },
};

export function ownerGvp(kind: string): GvpRef | null {
  return OWNER_GVP[kind] ?? null;
}
