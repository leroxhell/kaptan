import { ingressClass } from "../lib/networking";
import { expansionStatus, storageClassLabel, pvClaimLabel } from "../lib/storage";
import type { K8sObject } from "../lib/api";
import type { RowFields } from "../lib/query";
import { addressesOf, extraSearchText, imagesOf, portsOf } from "../lib/fields";
import { podReadyCount, statusTextOf } from "../lib/podstatus";
import type { ResDef } from "./registry";
import { podOwnerKey } from "../lib/podOwner";

export function statusKeyOf(res: ResDef): (o: K8sObject) => string {
  const statusCol = res.cols.find((c) => c.id === "status");
  const kind = res.gvp.kind;
  return (o) => (statusCol?.sort ? String(statusCol.sort(o, {})) : statusTextOf(kind, o));
}

export function makeRowFields(res: ResDef): (o: K8sObject) => RowFields {
  const statusOf = statusKeyOf(res);
  const typeCol = res.cols.find((c) => c.id === "type");
  const kind = res.gvp.kind;
  const cache = new WeakMap<K8sObject, RowFields>();

  return (o: K8sObject): RowFields => {
    const hit = cache.get(o);
    if (hit) return hit;

    const f: RowFields = {
      name: o.metadata.name,
      namespace: o.metadata.namespace ?? "",
      labels: o.metadata.labels ?? {},
      status: statusOf(o),
      ports: portsOf(o),
      images: imagesOf(o),
      addresses: addressesOf(o),
      searchText: [res.searchText?.(o), extraSearchText(o)].filter(Boolean).join(" "),
    };
    if (kind === "Event") f.eventText = res.searchText?.(o);
    if (typeCol?.sort) f.type = String(typeCol.sort(o, {}));
    if (kind === "Pod") {
      f.node = o.spec?.nodeName ?? undefined;
      f.owner = podOwnerKey(o);
      f.ip = (o.status as any)?.podIP ?? undefined;
      const rc = podReadyCount(o);
      f.ready = rc.total > 0 && rc.ready === rc.total;
      f.restarts = rc.restarts;
    }
    if (kind === "PersistentVolumeClaim" || kind === "PersistentVolume") {
      f.class = storageClassLabel(o);
      f.pv = kind === "PersistentVolumeClaim" ? o.spec?.volumeName : o.metadata.name;
      if (kind === "PersistentVolume") f.claim = pvClaimLabel(o) || undefined;
      f.reclaim = o.spec?.persistentVolumeReclaimPolicy;
      if (kind === "PersistentVolumeClaim") f.expansion = expansionStatus(o);
    }
    if (kind === "Ingress") f.class = ingressClass(o) || undefined;
    if (kind === "StorageClass") f.reclaim = o.reclaimPolicy ?? "Delete";
    cache.set(o, f);
    return f;
  };
}
