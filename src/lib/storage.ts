import type { GvpRef, K8sObject } from "./api";
import { parseMem } from "./format";

export const STORAGE_KINDS = new Set(["PersistentVolumeClaim", "PersistentVolume", "StorageClass"]);
export const STORAGE_GVP: Record<string, GvpRef> = {
  PersistentVolumeClaim: { group: "", version: "v1", plural: "persistentvolumeclaims", kind: "PersistentVolumeClaim", namespaced: true },
  PersistentVolume: { group: "", version: "v1", plural: "persistentvolumes", kind: "PersistentVolume", namespaced: false },
  StorageClass: { group: "storage.k8s.io", version: "v1", plural: "storageclasses", kind: "StorageClass", namespaced: false },
  VolumeAttachment: { group: "storage.k8s.io", version: "v1", plural: "volumeattachments", kind: "VolumeAttachment", namespaced: false },
  Pod: { group: "", version: "v1", plural: "pods", kind: "Pod", namespaced: true },
};

export function storageClassLabel(obj: K8sObject): string {
  const name = obj.spec?.storageClassName;
  return name === "" ? "(none)" : name ?? "(unset)";
}
export function pvClaimLabel(obj: K8sObject): string {
  const claim = obj.spec?.claimRef;
  if (typeof claim?.name !== "string" || !claim.name) return "";
  return typeof claim.namespace === "string" && claim.namespace ? `${claim.namespace}/${claim.name}` : claim.name;
}
export function storageStatus(obj: K8sObject): string {
  return obj.metadata.deletionTimestamp ? "Terminating" : obj.status?.phase ?? "Pending";
}
export function expansionStatus(obj: K8sObject): string {
  const conditions = obj.status?.conditions ?? [];
  const allocation = obj.status?.allocatedResourceStatuses?.storage;
  if (allocation?.includes("Failed")) return allocation;
  if (conditions.some((c: any) => c.type === "FileSystemResizePending" && c.status === "True")) return "FileSystemResizePending";
  if (conditions.some((c: any) => c.type === "Resizing" && c.status === "True")) return "Resizing";
  if (allocation) return allocation;
  if (obj.status?.phase === "Bound" && parseMem(obj.spec?.resources?.requests?.storage) > parseMem(obj.status?.capacity?.storage)) return "Requested";
  return "—";
}
export function pvcPods(pvc: K8sObject, pods: K8sObject[]): K8sObject[] {
  return pods.filter((pod) => pod.metadata.namespace === pvc.metadata.namespace &&
    (!pvc.__ctx || !pod.__ctx || pvc.__ctx === pod.__ctx) &&
    (pod.spec?.volumes ?? []).some((volume: any) => volume.persistentVolumeClaim?.claimName === pvc.metadata.name));
}
export function waitingForConsumer(pvc: K8sObject, sc: K8sObject | null | undefined, pods: K8sObject[], podsReady: boolean): boolean {
  return pvc.status?.phase === "Pending" && sc?.volumeBindingMode === "WaitForFirstConsumer" && podsReady && pvcPods(pvc, pods).length === 0;
}
export function defaultStorageClass(obj: K8sObject): boolean {
  return obj.metadata.annotations?.["storageclass.kubernetes.io/is-default-class"] === "true" ||
    obj.metadata.annotations?.["storageclass.beta.kubernetes.io/is-default-class"] === "true";
}

export function validateExpansion(pvc: K8sObject, sc: K8sObject | null | undefined, size: string): string | null {
  if (pvc.metadata.deletionTimestamp) return "PVC удаляется.";
  if (pvc.status?.phase !== "Bound") return "Расширение доступно для Bound PVC.";
  if (!sc || sc.allowVolumeExpansion !== true) return "StorageClass не разрешает расширение или недоступен для проверки.";
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[EPTGMK]i|[EPTGMk]|[eE][+-]?\d+)?$/.test(size)) return "Введите размер, например 20Gi, 500Mi или 1Ti.";
  const next = parseMem(size);
  const current = Math.max(parseMem(pvc.spec?.resources?.requests?.storage), parseMem(pvc.status?.capacity?.storage));
  if (!Number.isFinite(next) || !Number.isFinite(current) || current <= 0 || next <= current) return "Новый размер должен быть больше запрошенного и выделенного объёма.";
  return null;
}

export interface StorageFinding { tone: "green" | "yellow" | "red" | "blue"; title: string; detail: string }
export interface StorageInspection {
  object: K8sObject; pv?: K8sObject | null; claim?: K8sObject | null; sc?: K8sObject | null;
  pods?: K8sObject[]; attachments?: K8sObject[]; events: K8sObject[];
  claims?: K8sObject[]; volumes?: K8sObject[]; classes?: K8sObject[];
  unavailable: string[]; at: number;
}
export function storageFindings(data: StorageInspection): StorageFinding[] {
  const out: StorageFinding[] = [];
  const add = (tone: StorageFinding["tone"], title: string, detail: string) => out.push({ tone, title, detail });
  const obj = data.object;
  const pvc = obj.kind === "PersistentVolumeClaim" ? obj : data.claim;
  const pv = obj.kind === "PersistentVolume" ? obj : data.pv;
  if (obj.metadata.deletionTimestamp) add("yellow", "Ожидает удаления", `Запрошено: ${obj.metadata.deletionTimestamp}. Finalizers: ${(obj.metadata.finalizers ?? []).join(", ") || "нет"}. Проверьте потребителей и контроллер хранилища.`);
  if (pvc) {
    if (pvc.status?.phase === "Lost") add("red", "PVC Lost", "Привязка к тому потеряна. Проверьте PV и события.");
    if (pvc.status?.phase === "Pending") {
      if (waitingForConsumer(pvc, data.sc, data.pods ?? [], data.pods !== undefined)) add("blue", "Ожидает первого потребителя", "StorageClass использует WaitForFirstConsumer. Pod с прямой ссылкой на PVC пока не найден; проверьте также события.");
      else add("yellow", "PVC Pending", "Том ещё не привязан. Проверьте StorageClass, события provisioner и требования Pod.");
    }
    if (data.sc === null && pvc.spec?.storageClassName) add("yellow", "StorageClass не найден", `Класс ${pvc.spec.storageClassName} отсутствует. Уже привязанный PV может продолжать работать.`);
    if (data.pv === null && pvc.spec?.volumeName) add("red", "Связанный PV не найден", pvc.spec.volumeName);
    if (pv?.spec?.claimRef && (pv.spec.claimRef.uid !== pvc.metadata.uid || pv.spec.claimRef.name !== pvc.metadata.name || pv.spec.claimRef.namespace !== pvc.metadata.namespace)) add("red", "Привязка PV/PVC не совпадает", "claimRef PV указывает на другую идентичность PVC. Не выполняйте перепривязку без проверки данных.");
    if (pv && pvc.spec?.volumeName !== pv.metadata.name) add("yellow", "PVC не ссылается на этот PV", "Возможно, осталась ссылка на ранее освобождённый PVC.");
    const expansion = expansionStatus(pvc);
    if (expansion !== "—") add(/Failed|Error/.test(expansion) ? "red" : "yellow", `Расширение: ${expansion}`, `Запрошено ${pvc.spec?.resources?.requests?.storage ?? "—"}, выделено ${pvc.status?.capacity?.storage ?? "—"}. Завершение зависит от CSI и файловой системы.`);
    for (const condition of pvc.status?.conditions ?? []) if (condition.status === "True") add("yellow", condition.type, [condition.reason, condition.message].filter(Boolean).join(" · ") || "Condition активен.");
    if (data.pods !== undefined) add("blue", `Pod-потребителей: ${data.pods.length}`, data.pods.length ? data.pods.slice(0, 20).map((p) => `${p.metadata.name} → ${p.spec?.nodeName ?? "не назначен узел"}`).join("; ") + (data.pods.length > 20 ? "; показаны первые 20" : "") : "Прямые ссылки среди Pod не найдены. Это не доказывает, что данные больше не нужны; проверьте «Используется в» и контроллеры.");
  }
  if (pv) {
    if (pv.status?.phase === "Failed") add("red", "PV Failed", pv.status.message ?? "Проверьте события PV и контроллер.");
    if (pv.status?.phase === "Released") add("yellow", "PV Released", "Том освобождён от прежнего PVC. Данные могут сохраняться; это кандидат для ручной проверки, а не автоматического удаления.");
    if (data.claim === null && pv.spec?.claimRef) add("yellow", "PVC из claimRef не найден", `${pv.spec.claimRef.namespace}/${pv.spec.claimRef.name}`);
    add(pv.spec?.persistentVolumeReclaimPolicy === "Delete" ? "yellow" : "blue", `Reclaim policy: ${pv.spec?.persistentVolumeReclaimPolicy ?? "неизвестна"}`, pv.spec?.persistentVolumeReclaimPolicy === "Delete" ? "Удаление PVC может привести к удалению PV и данных в хранилище." : "Проверьте политику и сохранность данных перед удалением.");
    if (pv.spec?.nodeAffinity) add("blue", "Есть ограничения по узлам / topology", JSON.stringify(pv.spec.nodeAffinity));
  }
  for (const attachment of data.attachments ?? []) {
    for (const key of ["attachError", "detachError"]) if (attachment.status?.[key]?.message) add("red", `${key}: ${attachment.spec?.nodeName}`, attachment.status[key].message);
    add(attachment.status?.attached ? "green" : "yellow", `VolumeAttachment → ${attachment.spec?.nodeName ?? "—"}`, attachment.status?.attached ? "Контроллер сообщает attached=true. Это не проверка успешного mount внутри Pod." : "Подключение к узлу не подтверждено.");
  }
  if (obj.kind === "StorageClass") {
    add("blue", `Binding: ${obj.volumeBindingMode ?? "Immediate"}`, obj.volumeBindingMode === "WaitForFirstConsumer" ? "Выбор или создание PV отложены до появления Pod-потребителя." : "Привязка начинается при создании PVC.");
    if ((data.classes ?? []).filter(defaultStorageClass).length > 1) add("yellow", "Несколько default StorageClass", "В кластере больше одного класса по умолчанию. Проверьте, ожидаема ли такая конфигурация.");
    if (data.claims && data.volumes) add("blue", "Связанные ресурсы", `${data.claims.length} PVC, ${data.volumes.length} PV. Ёмкость PV не означает занятое место.`);
  }
  for (const event of data.events.filter((e) => e.type === "Warning")) add("yellow", `Event: ${event.reason ?? "Warning"}`, `${event.involvedObject?.kind ?? ""}/${event.involvedObject?.name ?? ""}: ${event.message ?? ""}`);
  for (const error of data.unavailable) add("yellow", "Не удалось проверить", error);
  return out;
}
