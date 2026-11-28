import { api, ApiHttpError, type K8sObject } from "./api";
import type { ObjRef } from "../store/app";
import { STORAGE_GVP, pvcPods, type StorageInspection } from "./storage";
import { settleLimited } from "./concurrency";

export async function inspectStorage(ref: ObjRef, signal?: AbortSignal, purpose: "diagnostics" | "delete" = "diagnostics", podLists?: Map<string, Promise<K8sObject[]>>): Promise<StorageInspection> {
  const object = await api.get(ref.ctx, ref.gvp, ref.name, ref.ns, false, signal);
  if (ref.uid && object.metadata.uid !== ref.uid) throw new Error("Ресурс пересоздан. Откройте его карточку заново.");
  const data: StorageInspection = { object, unavailable: [], events: [], at: 0 };
  const attempt = async <T>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try { return await fn(); } catch (e) {
      signal?.throwIfAborted();
      data.unavailable.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  };
  const get = (kind: string, name: string, ns?: string) => attempt(`${kind} ${name}`, async () => {
    try { return await api.get(ref.ctx, STORAGE_GVP[kind], name, ns, false, signal); }
    catch (error) { if (error instanceof ApiHttpError && error.status === 404) return null; throw error; }
  });
  const list = (kind: string, ns?: string) => attempt(kind, async () => {
    const read = async () => (await api.list(ref.ctx, STORAGE_GVP[kind], { ns, signal, maxItems: 10_000 })).items;
    if (kind !== "Pod" || !podLists) return read();
    const key = JSON.stringify([ref.ctx, ns]);
    let pending = podLists.get(key);
    if (!pending) { pending = read(); podLists.set(key, pending); }
    return pending;
  });
  if (object.kind === "PersistentVolumeClaim") {
    data.claim = object;
    if (object.spec?.volumeName) data.pv = await get("PersistentVolume", object.spec.volumeName);
  } else if (object.kind === "PersistentVolume") {
    data.pv = object;
    if (object.spec?.claimRef?.name && object.spec.claimRef.namespace) data.claim = await get("PersistentVolumeClaim", object.spec.claimRef.name, object.spec.claimRef.namespace);
  }
  const className = (data.claim ?? data.pv)?.spec?.storageClassName;
  const tasks: (() => Promise<void>)[] = [];
  if (className && purpose === "diagnostics") tasks.push(async () => { data.sc = await get("StorageClass", className); });
  if (data.claim?.metadata.namespace) tasks.push(async () => {
    const pods = await list("Pod", data.claim!.metadata.namespace);
    if (pods) data.pods = pvcPods(data.claim!, pods);
  });
  if (data.pv && purpose === "diagnostics") tasks.push(async () => {
    const attachments = await list("VolumeAttachment");
    if (attachments) data.attachments = attachments.filter((a) => a.spec?.source?.persistentVolumeName === data.pv!.metadata.name);
  });
  if (object.kind === "StorageClass") {
    data.sc = object;
    tasks.push(async () => { data.classes = await list("StorageClass"); });
    tasks.push(async () => { const all = await list("PersistentVolumeClaim"); data.claims = all?.filter((c) => c.spec?.storageClassName === object.metadata.name); });
    tasks.push(async () => { const all = await list("PersistentVolume"); data.volumes = all?.filter((v) => v.spec?.storageClassName === object.metadata.name); });
  }
  await settleLimited(tasks, (task) => task(), 3);
  signal?.throwIfAborted();
  if (purpose === "delete") { data.at = Date.now(); return data; }
  const targets: K8sObject[] = [object, ...(data.pv && data.pv !== object ? [data.pv] : []), ...(data.claim && data.claim !== object ? [data.claim] : []), ...(data.pods ?? []).slice(0, 6)];
  if ((data.pods?.length ?? 0) > 6) data.unavailable.push("Events Pod: проверены только первые 6 потребителей.");
  await settleLimited(targets, async (target) => {
    if (!target.metadata.uid) { data.unavailable.push(`Events ${target.metadata.name}: отсутствует UID`); return; }
    const result = await attempt(`Events ${target.metadata.name}`, () => api.events(ref.ctx, { ns: target.metadata.namespace, name: target.metadata.name, uid: target.metadata.uid, limit: 100, signal }));
    if (result) {
      data.events.push(...result.items);
      if (result.truncated) data.unavailable.push(`Events ${target.metadata.name}: список событий ограничен.`);
    }
  }, 3);
  signal?.throwIfAborted();
  data.at = Date.now();
  return data;
}

export async function storageDeleteSummary(ref: ObjRef, podLists?: Map<string, Promise<K8sObject[]>>): Promise<string[]> {
  const data = await inspectStorage(ref, undefined, "delete", podLists);
  const pv = data.pv;
  const policy = pv?.spec?.persistentVolumeReclaimPolicy;
  return [
    `${ref.ctx} · ${ref.ns ? `${ref.ns}/` : ""}${ref.name}`,
    ...(pv ? [`PV: ${pv.metadata.name} · Reclaim policy: ${policy ?? "неизвестна"}`] : ["Связанный PV не подтверждён."]),
    policy === "Retain" ? "Retain: данные остаются для ручного восстановления или очистки." : "Удаление может привести к потере данных в хранилище; при Delete удаляется и backing volume.",
    ...(data.claim ? [`PVC: ${data.claim.metadata.namespace}/${data.claim.metadata.name}`] : []),
    ...(pv?.spec?.claimRef?.uid && data.claim && pv.spec.claimRef.uid !== data.claim.metadata.uid ? ["Внимание: UID в claimRef не совпадает с текущим PVC. Связь требует проверки."] : []),
    ...(data.pods?.length ? data.pods.slice(0, 100).map((pod) => `Pod-потребитель: ${pod.metadata.namespace}/${pod.metadata.name}`) : ["Pod-потребители не подтверждены. Отсутствие Pod не означает, что данные не нужны."]),
    ...((data.pods?.length ?? 0) > 100 ? [`Всего ${data.pods!.length} Pod-потребителей, показаны первые 100.`] : []),
    ...data.unavailable.map((error) => `Не удалось проверить: ${error}`),
  ];
}
