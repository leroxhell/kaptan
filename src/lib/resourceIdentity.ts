import type { GvpRef, K8sObject } from "./api";

export function objectQueryKey(ctx: string, g: GvpRef, name: string, ns?: string | null) {
  return ["obj", ctx, g.group, g.version, g.plural, g.kind, g.namespaced, ns ?? null, name] as const;
}

export function objectIdentity(ctx: string, g: GvpRef, name: string, ns?: string | null): string {
  return objectQueryKey(ctx, g, name, ns)
    .map((part) => encodeURIComponent(String(part ?? "")))
    .join("/");
}

export function matchesRequestedObject(object: K8sObject, g: GvpRef, name: string, ns?: string | null): boolean {
  const expectedApiVersion = g.group ? `${g.group}/${g.version}` : g.version;
  return (
    object?.apiVersion === expectedApiVersion &&
    object?.kind === g.kind &&
    object?.metadata?.name === name &&
    (object?.metadata?.namespace ?? null) === (ns ?? null)
  );
}

const KIND_SHORT: Record<string, string> = {
  Pod: "po",
  Deployment: "deploy",
  StatefulSet: "sts",
  DaemonSet: "ds",
  ReplicaSet: "rs",
  ReplicationController: "rc",
  Job: "job",
  CronJob: "cj",
  Service: "svc",
  Ingress: "ing",
  IngressClass: "ingclass",
  Endpoints: "ep",
  EndpointSlice: "eps",
  NetworkPolicy: "netpol",
  ConfigMap: "cm",
  Secret: "secret",
  PersistentVolumeClaim: "pvc",
  PersistentVolume: "pv",
  StorageClass: "sc",
  Node: "node",
  Namespace: "ns",
  ServiceAccount: "sa",
  Role: "role",
  RoleBinding: "rb",
  ClusterRole: "crole",
  ClusterRoleBinding: "crb",
  HorizontalPodAutoscaler: "hpa",
  PodDisruptionBudget: "pdb",
  CustomResourceDefinition: "crd",
  Event: "ev",
  LimitRange: "limits",
  ResourceQuota: "quota",
  PriorityClass: "pc",
};

export function kindShortName(kind: string): string {
  const known = KIND_SHORT[kind];
  if (known) return known;
  if (kind.length <= 8) return kind.toLowerCase();
  const initials = kind.replace(/[^A-Z]/g, "").toLowerCase();
  return initials.length >= 2 ? initials : kind.slice(0, 6).toLowerCase();
}
