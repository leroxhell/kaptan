import { useEffect, useMemo, useState } from "react";
import { PanelTitle } from "../../ui/panel";
import { Card, Columns, Notice, Row, Tile, Tiles } from "./cardKit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, ExternalLink, HardDrive, Link2, RefreshCw } from "lucide-react";
import { api, objectQueryKey, type K8sObject } from "../../lib/api";
import { STORAGE_GVP, defaultStorageClass, expansionStatus, storageClassLabel, storageFindings, storageStatus, validateExpansion } from "../../lib/storage";
import { inspectStorage } from "../../lib/storageInspection";
import { fmtBytes, parseMem } from "../../lib/format";
import { toast, useApp, type ObjRef } from "../../store/app";
import { Btn, inputCls, Modal, Pill, Spinner } from "../../ui/prims";

function JsonBlock({ label, value }: { label: string; value: unknown }) {
  if (value === undefined || value === null) return null;
  return <div className="mt-3"><div className="mb-1 text-[11px] text-[var(--text-2)]">{label}</div><pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-3 text-[11px]">{JSON.stringify(value, null, 2)}</pre></div>;
}
function totalVolumeCapacity(volumes: K8sObject[]): string {
  const total = volumes.reduce((sum, pv) => sum + parseMem(pv.spec?.capacity?.storage), 0);
  return total === 0 ? "0 B" : fmtBytes(total);
}
function StorageLink({ ctx, kind, name, ns }: { ctx: string; kind: string; name?: string; ns?: string }) {
  if (!name) return <>—</>;
  return <button className="inline-flex max-w-full items-center gap-1 text-[var(--accent)] hover:underline" onClick={() => useApp.getState().openObject({ ctx, gvp: STORAGE_GVP[kind], name, ns: ns ?? null })}><span className="break-all">{ns ? `${ns}/` : ""}{name}</span><ExternalLink size={11} className="shrink-0" /></button>;
}

export function StorageOverview({ obj, objRef, full }: { obj: K8sObject; objRef: ObjRef; full: boolean }) {
  const [resize, setResize] = useState(false);
  const kind = objRef.gvp.kind;
  const sc = kind === "StorageClass";
  const pvc = kind === "PersistentVolumeClaim";
  const status = storageStatus(obj);
  const tone = status === "Bound" ? "green" : status === "Available" ? "blue" : status === "Pending" || status === "Released" ? "yellow" : status === "Lost" || status === "Failed" ? "red" : "gray";
  const capacity = pvc ? obj.status?.capacity?.storage : obj.spec?.capacity?.storage;
  const requested = obj.spec?.resources?.requests?.storage;
  const resizing = pvc && requested && capacity && parseMem(requested) > parseMem(capacity);
  return <>
    {sc ? <Tiles>
      <Tile label="Provisioner"><span className="truncate text-[13px]">{obj.provisioner}</span></Tile>
      <Tile label="Binding mode" sub={obj.volumeBindingMode === "WaitForFirstConsumer" ? "PV создаётся при запуске Pod" : undefined}>{obj.volumeBindingMode ?? "Immediate"}</Tile>
      <Tile label="Expansion">{obj.allowVolumeExpansion === true ? "Разрешено" : "Нет"}</Tile>
      <Tile label="Default">{defaultStorageClass(obj) ? <Pill tone="blue">Да</Pill> : "Нет"}</Tile>
    </Tiles> : <Tiles>
      <Tile label="Status"><Pill tone={tone}>{status}</Pill></Tile>
      <Tile label="Capacity" sub={pvc && requested && requested !== capacity ? `запрошено ${requested}` : undefined} tone={resizing ? "yellow" : "gray"}>{capacity ?? "—"}</Tile>
      <Tile label="Access modes"><span className="text-[13px]">{(obj.spec?.accessModes ?? []).join(", ") || "—"}</span></Tile>
      <Tile label={pvc ? "Volume mode" : "Reclaim policy"}>{pvc ? obj.spec?.volumeMode ?? "Filesystem" : obj.spec?.persistentVolumeReclaimPolicy ?? "—"}</Tile>
    </Tiles>}
    {status === "Pending" && pvc && <Notice tone="yellow">PVC ещё не привязан к PV. Если у StorageClass режим WaitForFirstConsumer — это нормально до запуска Pod; иначе смотрите вкладку «Диагностика» и Events.</Notice>}
    {status === "Lost" && <Notice tone="red">PV, к которому был привязан PVC, удалён или недоступен — данные Pod недоступны.</Notice>}
    {status === "Released" && <Notice tone="yellow">PVC удалён, PV освобождён, но не очищен (reclaim policy {obj.spec?.persistentVolumeReclaimPolicy}). Повторно привязать его можно только вручную.</Notice>}
    {resizing && <Notice tone="blue">Идёт увеличение размера: {capacity} → {requested}. {expansionStatus(obj)}</Notice>}
    <Columns>
      <Card title={sc ? "Класс" : "Привязка"} icon={Link2} trailing={pvc ? <Btn disabled={!full || !obj.metadata.uid || !!obj.metadata.deletionTimestamp} onClick={() => setResize(true)}>Увеличить…</Btn> : undefined}>
        {!sc && <Row label="StorageClass">{obj.spec?.storageClassName ? <StorageLink ctx={objRef.ctx} kind="StorageClass" name={obj.spec.storageClassName} /> : storageClassLabel(obj)}</Row>}
        {pvc && <Row label="PV"><StorageLink ctx={objRef.ctx} kind="PersistentVolume" name={obj.spec?.volumeName} /></Row>}
        {!pvc && !sc && <Row label="PVC"><StorageLink ctx={objRef.ctx} kind="PersistentVolumeClaim" name={obj.spec?.claimRef?.name} ns={obj.spec?.claimRef?.namespace} /></Row>}
        {pvc && <Row label="Expansion">{expansionStatus(obj)}</Row>}
        {sc && <Row label="Reclaim policy">{obj.reclaimPolicy ?? "Delete"}</Row>}
        {!pvc && !sc && <Row label="Volume mode">{obj.spec?.volumeMode ?? "Filesystem"}</Row>}
      </Card>
      {!pvc && <Card title={sc ? "Параметры" : "Драйвер"} icon={HardDrive}>
        {sc ? Object.entries(obj.parameters ?? {}).map(([k, v]) => <Row key={k} label={k} mono>{String(v)}</Row>)
          : <>
            <Row label="CSI driver">{obj.spec?.csi?.driver ?? "не CSI"}</Row>
            {obj.spec?.csi?.volumeHandle && <Row label="Volume handle" mono copy={obj.spec.csi.volumeHandle}>{obj.spec.csi.volumeHandle}</Row>}
          </>}
        {sc && !Object.keys(obj.parameters ?? {}).length && <div className="px-3 py-1 text-[12px] text-[var(--text-2)]">Параметров нет</div>}
      </Card>}
    </Columns>
    <JsonBlock label="Conditions" value={obj.status?.conditions?.length ? obj.status.conditions : undefined} />
    <JsonBlock label="Node affinity / topology" value={obj.spec?.nodeAffinity} />
    <JsonBlock label="Allowed topologies" value={obj.allowedTopologies} />
    <JsonBlock label="Mount options" value={sc ? obj.mountOptions : obj.spec?.mountOptions} />
    <JsonBlock label="Data source" value={obj.spec?.dataSourceRef ?? obj.spec?.dataSource} />
    {resize && <ResizePvc objRef={{ ...objRef, uid: obj.metadata.uid }} onClose={() => setResize(false)} />}
  </>;
}

function ResizePvc({ objRef, onClose }: { objRef: ObjRef; onClose: () => void }) {
  const client = useQueryClient();
  const [size, setSize] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ original: K8sObject; object: K8sObject } | null>(null);
  const prepare = async () => {
    setBusy(true); setError(""); setPreview(null);
    try {
      const original = await api.get(objRef.ctx, objRef.gvp, objRef.name, objRef.ns);
      if (!objRef.uid || original.metadata.uid !== objRef.uid) throw new Error("PVC пересоздан. Откройте карточку заново.");
      const sc = original.spec?.storageClassName ? await api.get(objRef.ctx, STORAGE_GVP.StorageClass, original.spec.storageClassName) : null;
      const problem = validateExpansion(original, sc, size.trim());
      if (problem) throw new Error(problem);
      const object = structuredClone(original);
      object.spec!.resources.requests.storage = size.trim();
      await api.edit(objRef.ctx, original, object, true);
      setPreview({ original, object });
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const apply = async () => {
    if (!preview) return;
    setBusy(true); setError("");
    try {
      const sc = await api.get(objRef.ctx, STORAGE_GVP.StorageClass, preview.original.spec!.storageClassName);
      const problem = validateExpansion(preview.original, sc, preview.object.spec!.resources.requests.storage);
      if (problem) throw new Error(problem);
      await api.edit(objRef.ctx, preview.original, preview.object);
      await client.invalidateQueries({ queryKey: objectQueryKey(objRef.ctx, objRef.gvp, objRef.name, objRef.ns) });
      toast("ok", `Расширение запущено: ${objRef.name}`, "Следите за Capacity и Expansion в карточке PVC.");
      onClose();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setPreview(null); }
    finally { setBusy(false); }
  };
  return <Modal open title="Увеличить PVC" onClose={() => { if (!busy) onClose(); }} footer={<><Btn disabled={busy} onClick={onClose}>Отмена</Btn><Btn variant="primary" disabled={busy || !size.trim()} onClick={preview ? apply : prepare}>{busy ? <Spinner size={12} /> : null}{preview ? "Подтвердить увеличение" : "Проверить изменение"}</Btn></>}>
    <p className="mb-3 break-all text-[12px]">{objRef.ctx} · {objRef.ns}/{objRef.name}</p>
    <label className="text-[12px]">Новый размер<input className={`${inputCls} mt-1`} placeholder="Например, 100Gi" disabled={busy} value={size} onChange={(e) => { setSize(e.target.value); setPreview(null); setError(""); }} /></label>
    <p className="mt-3 text-[11.5px] text-[var(--text-3)]">Поддержка расширения зависит от CSI и файловой системы. Уменьшение тома не поддерживается.</p>
    {preview && <div className="mt-3 rounded-md bg-[var(--bg-raised)] p-3 text-[12px]"><div>Requested: {preview.original.spec?.resources?.requests?.storage} → {preview.object.spec?.resources?.requests?.storage}</div><div>Capacity сейчас: {preview.original.status?.capacity?.storage ?? "—"}</div><div className="mt-2 text-[var(--green)]">Dry run прошёл успешно. Подтверждение отправит запрос на расширение.</div></div>}
    {error && <p role="alert" className="mt-3 text-[12px] text-[var(--red)]">{error}</p>}
  </Modal>;
}

export function StorageDiagnostics({ objRef, active }: { objRef: ObjRef; active: boolean }) {
  const client = useQueryClient();
  const queryKey = useMemo(() => ["storage-inspection", objRef.ctx, objRef.gvp.kind, objRef.ns, objRef.name, objRef.uid], [objRef.ctx, objRef.gvp.kind, objRef.ns, objRef.name, objRef.uid]);
  const query = useQuery({ queryKey, queryFn: ({ signal }) => inspectStorage(objRef, signal), enabled: false, retry: false, gcTime: 5 * 60_000 });
  useEffect(() => { if (!active) void client.cancelQueries({ queryKey, exact: true }); }, [active, client, queryKey]);
  const data = query.data;
  const findings = data ? storageFindings(data) : [];
  const related = data ? [...(data.claims ?? []), ...(data.volumes ?? []), ...(data.pods ?? []), ...(data.attachments ?? [])] : [];
  return <div className="h-full overflow-auto px-5 py-4">
    <div className="flex items-center gap-3"><div className="flex-1"><PanelTitle as="h2" icon={Activity}>Диагностика хранилища</PanelTitle><p className="mt-1 text-[11.5px] text-[var(--text-3)]">Проверка выбранного кластера по запросу: связи, Events, подключение и состояние тома.</p></div><Btn disabled={!active || query.isFetching} onClick={() => { void query.refetch(); }}>{query.isFetching ? <Spinner size={12} /> : <RefreshCw size={12} />}{data ? "Обновить" : "Проверить"}</Btn></div>
    {data && <p className="my-3 text-[11px] text-[var(--text-3)]">Снимок: {new Date(data.at).toLocaleString()}{query.isFetching || query.isError ? " · отображается предыдущая проверка" : ""}</p>}
    {query.isError && <p role="alert" className="my-3 text-[12px] text-[var(--red)]">Не удалось обновить проверку: {query.error.message}</p>}
    {!data && !query.isFetching && !query.isError && <p className="py-8 text-center text-[12px] text-[var(--text-3)]">Нажмите «Проверить», чтобы загрузить связанные ресурсы.</p>}
    {query.isFetching && <p role="status" className="my-3 text-[12px] text-[var(--yellow)]">Собираем данные хранилища…</p>}
    <div className={query.isFetching || query.isError ? "opacity-60" : ""}>
      <div className="mt-3 space-y-2">{findings.map((finding, index) => <div key={index} className="rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-3"><Pill tone={finding.tone}>{finding.title}</Pill><p className="mt-2 whitespace-pre-wrap break-words text-[12px] text-[var(--text-2)]">{finding.detail}</p></div>)}</div>
      {data && findings.length === 0 && <p className="mt-3 text-[12px] text-[var(--text-3)]">По доступным сигналам замечаний нет. Проверка заполнения и содержимого тома не выполнялась.</p>}
      {data?.volumes && <p className="mt-4 text-[12px]">Выделенная ёмкость PV: {totalVolumeCapacity(data.volumes)} · Released: {totalVolumeCapacity(data.volumes.filter((pv) => pv.status?.phase === "Released"))}</p>}
      {related.length > 0 && <div className="mt-4"><PanelTitle icon={Link2} className="mb-2">Связанные ресурсы ({related.length})</PanelTitle><div className="max-h-72 overflow-auto rounded-md border border-[var(--panel-border)]">{related.slice(0, 100).map((item) => <div key={`${item.kind}/${item.metadata.uid ?? item.metadata.name}`} className="flex gap-3 border-b border-[var(--border-subtle)] px-3 py-2 text-[12px]"><span className="w-36 shrink-0 text-[var(--text-3)]">{item.kind}</span><StorageLink ctx={objRef.ctx} kind={item.kind!} name={item.metadata.name} ns={item.metadata.namespace} /></div>)}</div>{related.length > 100 && <p className="mt-1 text-[11px]">Показаны первые 100. Полный список доступен в соответствующем разделе с фильтром class: или pv:.</p>}</div>}
    </div>
  </div>;
}
