import { stringify } from "yaml";
import type { GvpRef, K8sObject } from "./api";

function cloneObject<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function completeResourceDocument(object: K8sObject, gvp: GvpRef): K8sObject {
  const document = cloneObject(object);
  delete document.__ctx;
  const { apiVersion, kind, ...body } = document;
  return {
    apiVersion: apiVersion ?? (gvp.group ? `${gvp.group}/${gvp.version}` : gvp.version),
    kind: kind ?? gvp.kind,
    ...body,
  } as K8sObject;
}

export function stringifyResource(object: K8sObject): string {
  return stringifyYaml(object);
}

export function stringifyYaml(value: unknown): string {
  return stringify(value, { indent: 2, indentSeq: true, lineWidth: 0 });
}

function copiedName(name: string): string {
  const suffix = "-copy";
  const room = 253 - suffix.length;
  const base = name.slice(0, room).replace(/[.-]+$/, "") || "resource";
  return `${base}${suffix}`;
}

export function resourceCopyName(object: K8sObject): K8sObject {
  const copy = cloneObject(object);
  delete copy.__ctx;
  const metadata = copy.metadata ?? (copy.metadata = { name: "resource-copy" });
  metadata.name = copiedName(metadata.name || "resource");
  delete (metadata as any).generateName;
  return copy;
}

export function hasServerManagedFields(object: K8sObject): boolean {
  const metadata = object.metadata as Record<string, unknown> | undefined;
  return !!(
    object.status ||
    metadata?.uid ||
    metadata?.resourceVersion ||
    metadata?.generation ||
    metadata?.creationTimestamp ||
    metadata?.deletionTimestamp ||
    metadata?.deletionGracePeriodSeconds ||
    metadata?.managedFields
  );
}

export function hasRemovableLiveFields(object: K8sObject): boolean {
  const metadata = object.metadata as Record<string, unknown> | undefined;
  if (
    hasServerManagedFields(object) ||
    metadata?.ownerReferences ||
    metadata?.finalizers ||
    metadata?.generateName
  ) {
    return true;
  }
  if (object.kind === "Service" && object.spec) {
    return !!(
      (object.spec.clusterIP && object.spec.clusterIP !== "None") ||
      (Array.isArray(object.spec.clusterIPs) && !(object.spec.clusterIPs.length === 1 && object.spec.clusterIPs[0] === "None")) ||
      object.spec.healthCheckNodePort ||
      object.spec.ports?.some((port: any) => port.nodePort)
    );
  }
  if (object.kind === "Pod" && object.spec?.nodeName) return true;
  if (object.kind === "PersistentVolumeClaim" && object.spec?.volumeName) return true;
  return false;
}

export function removeLiveResourceFields(object: K8sObject): K8sObject {
  const copy = cloneObject(object);
  delete copy.__ctx;
  delete copy.status;

  const metadata = copy.metadata ?? (copy.metadata = { name: "resource-copy" });
  delete (metadata as any).generateName;
  delete metadata.uid;
  delete metadata.resourceVersion;
  delete (metadata as any).generation;
  delete metadata.creationTimestamp;
  delete metadata.deletionTimestamp;
  delete (metadata as any).deletionGracePeriodSeconds;
  delete (metadata as any).managedFields;
  delete metadata.ownerReferences;
  delete (metadata as any).finalizers;

  if (metadata.annotations) {
    const annotations = { ...metadata.annotations };
    delete annotations["kubectl.kubernetes.io/last-applied-configuration"];
    delete annotations["deployment.kubernetes.io/revision"];
    delete annotations["kubernetes.io/config.hash"];
    delete annotations["kubernetes.io/config.mirror"];
    delete annotations["kubernetes.io/config.source"];
    if (copy.kind === "PersistentVolumeClaim") {
      for (const key of Object.keys(annotations)) {
        if (key.startsWith("pv.kubernetes.io/")) delete annotations[key];
      }
      delete annotations["volume.kubernetes.io/selected-node"];
      delete annotations["volume.kubernetes.io/storage-provisioner"];
      delete annotations["volume.beta.kubernetes.io/storage-provisioner"];
    }
    metadata.annotations = annotations;
    if (Object.keys(annotations).length === 0) delete metadata.annotations;
  }

  if (copy.kind === "Service" && copy.spec) {
    if (copy.spec.clusterIP !== "None") delete copy.spec.clusterIP;
    if (!(Array.isArray(copy.spec.clusterIPs) && copy.spec.clusterIPs.length === 1 && copy.spec.clusterIPs[0] === "None")) {
      delete copy.spec.clusterIPs;
    }
    delete copy.spec.healthCheckNodePort;
    for (const port of copy.spec.ports ?? []) delete port.nodePort;
  }

  if (copy.kind === "Pod" && copy.spec) delete copy.spec.nodeName;
  if (copy.kind === "PersistentVolumeClaim" && copy.spec) delete copy.spec.volumeName;

  return copy;
}
