import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiHttpError, type DrainPreview } from "../lib/api";
import { DRAIN_PREVIEW_NOTE, drainIncomplete, drainRisky } from "../lib/drain";
import { clusterLabel, fmtTimestamp } from "../lib/format";
import { drainKey, drainPhase, useDrains, type DrainOperation } from "../store/drains";
import { beginActivity } from "../store/activity";
import { toast, useApp } from "../store/app";
import { Btn, inputCls, Modal, Pill, Spinner } from "../ui/prims";
import { CopyableValue } from "../ui/CopyableValue";
import { useDialogs } from "./actions";

const DRAIN_PHASE_LABELS: Record<"running" | "complete" | "failed" | "cancelled", string> = {
  running: "Drain выполняется",
  complete: "Drain выполнен",
  failed: "Drain не выполнен",
  cancelled: "Drain остановлен",
};

function OperationMonitor({ entryKey, op }: { entryKey: string; op: DrainOperation }) {
  const query = useQuery({
    queryKey: ["drain-operation", op.id], queryFn: () => api.drainStatus(op.id), retry: false,
    enabled: !op.rejected,
    refetchInterval: (q) => q.state.data && q.state.data.phase !== "running" ? false : q.state.error ? 5_000 : 1500,
  });
  const pending = !op.rejected && (!op.status || op.status.phase === "running");
  useEffect(() => { if (pending) return beginActivity(`Drain ${op.ctx} · ${op.node}`); }, [pending, op.ctx, op.node]);
  useEffect(() => {
    useDrains.getState().update(entryKey, op.id, { status: query.data, statusError: query.error?.message });
  }, [entryKey, op.id, query.dataUpdatedAt, query.errorUpdatedAt]);
  const notified = useRef(false);
  useEffect(() => {
    if (query.data && query.data.phase !== "running" && !notified.current) {
      notified.current = true;
      toast(query.data.phase === "complete" ? "ok" : "err", `${DRAIN_PHASE_LABELS[query.data.phase] ?? query.data.phase}: ${op.node} · ${op.ctx}`, query.data.message);
    }
  }, [query.data, op.ctx, op.node]);
  return null;
}
export function DrainDialog() {
  const drain = useDialogs((s) => s.drain);
  const entries = useDrains((s) => s.entries);
  return <>
    {Object.entries(entries).filter(([, op]) => !op.batch).map(([key, op]) => <OperationMonitor key={op.id} entryKey={key} op={op} />)}
    {drain && <DrainWindow key={drainKey(drain.ctx, drain.node, drain.uid)} drain={drain} />}
  </>;
}
function DrainWindow({ drain }: { drain: { ctx: string; node: string; uid?: string } }) {
  const key = drainKey(drain.ctx, drain.node, drain.uid);
  const op = useDrains((s) => s.entries[key]);
  const phase = drainPhase(op);
  const queryClient = useQueryClient();
  const aliases = useApp((s) => s.clusterAliases);
  const [acceptedPartial, setAcceptedPartial] = useState(false);
  const preview = useQuery({
    queryKey: ["drain-preview", drain.ctx, drain.node, drain.uid],
    queryFn: ({ signal }) => api.drainPreview(drain.ctx, drain.node, drain.uid, signal),
    enabled: !op, retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: false,
  });
  const p = op?.preview ?? preview.data;
  const inspection = p?.inspection;
  const incomplete = !!p && drainIncomplete(p);
  const risky = !!p && drainRisky(p);
  const canRetry = phase === "unknown" && !!op && Date.now() - op.startedAt < 10 * 60_000;
  const run = async (retry = false) => {
    if (retry && !canRetry) return;
    if (!retry && (op || !p?.nodeUid || !p.inspection || preview.isError || preview.isFetching || (incomplete && !acceptedPartial))) return;
    const approved = retry ? op!.preview : p!;
    const id = retry ? op!.id : crypto.randomUUID();
    if (retry) useDrains.getState().update(key, id, { starting: true, requestError: undefined });
    else useDrains.getState().put(key, { id, ctx: drain.ctx, node: drain.node, preview: approved, starting: true, startedAt: Date.now() });
    try {
      const result = await api.startDrain(drain.ctx, drain.node, approved, id);
      queryClient.setQueryData(["drain-operation", id], result);
      useDrains.getState().update(key, id, { status: result, statusError: undefined });
    } catch (error: any) {
      const rejected = !retry && error instanceof ApiHttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
      useDrains.getState().update(key, id, { requestError: error.message, rejected });
    } finally {
      useDrains.getState().update(key, id, { starting: false });
      void queryClient.invalidateQueries({ queryKey: ["drain-operation", id] });
    }
  };
  return <Modal open width={820} onClose={() => useDialogs.getState().setDrain(undefined)} title={<span className="min-w-0 truncate">Drain {drain.node} <span className="text-[12px] font-normal text-[var(--text-3)]">· {clusterLabel(aliases, drain.ctx)}</span></span>} footer={<>
    <Btn onClick={() => useDialogs.getState().setDrain(undefined)}>Закрыть</Btn>
    {canRetry && <Btn onClick={() => void run(true)}>Повторить тот же запрос</Btn>}
    {op && phase !== "finished" && <Btn onClick={() => void api.cancelDrain(op.id).then((status) => queryClient.setQueryData(["drain-operation", op.id], status)).catch((e) => toast("err", "Не удалось остановить drain", e.message))}>Прекратить evict остальных Pod</Btn>}
    {op && phase === "finished" ? <Btn onClick={() => { useDrains.getState().remove(key); setAcceptedPartial(false); }}>Новый предпросмотр</Btn> : <Btn variant={risky || incomplete ? "danger" : "primary"} disabled={!!op || preview.isFetching || preview.isError || !p?.nodeUid || !inspection || (incomplete && !acceptedPartial)} onClick={() => void run()}>{phase === "starting" ? "Отправка…" : phase === "running" ? "Drain выполняется…" : phase === "unknown" ? "Статус неизвестен" : "Drain"}</Btn>}
  </>}>
    <div className="space-y-3 text-[12px]">
      {op && <div className="rounded-lg border border-[var(--panel-border)] p-3 space-y-2" role="status">
        <b>{phase === "unknown" ? "Статус операции неизвестен" : phase === "starting" ? "Отправка запроса drain…" : op.rejected ? "Запрос отклонён" : op.status ? DRAIN_PHASE_LABELS[op.status.phase] ?? op.status.phase : undefined}</b>
        <p>{op.status?.message}</p>
        {op.status && <p>Осталось: {op.status.remaining} · Evict принято: {op.status.evicted} · Пропущено: {op.status.skipped}</p>}
        {op.requestError && <p className="text-[var(--yellow)]">Запрос: {op.requestError}</p>}{op.statusError && <p className="text-[var(--yellow)]">Статус: {op.statusError}</p>}
        {(phase === "unknown" || phase === "starting") && <p className="text-[var(--yellow)]">Запрос мог быть принят. Не считайте, что drain завершился или не выполнился. Можно закрыть окно и снова открыть Drain для этой ноды, чтобы проверить ту же операцию.</p>}
        <div className="flex flex-wrap items-center gap-2"><CopyableValue value={op.id} /><Btn onClick={() => void queryClient.invalidateQueries({ queryKey: ["drain-operation", op.id] })}>Проверить статус</Btn></div>
      </div>}
      <p>Будет выполнен cordon этой ноды и evict проверенных Pod. Pod от DaemonSet, mirror Pod и завершённые Pod пропускаются. Kubernetes проверяет PDB при каждом evict. После drain нода остаётся в состоянии cordon.</p>
      {preview.isFetching && !op && <div className="flex items-center gap-2"><Spinner size={12} />Проверка Pod, controller, PDB и хранилищ…</div>}
      {preview.error && !op && <p role="alert" className="text-[var(--red)]">Не удалось построить предпросмотр: {preview.error.message}</p>}
      {!op && <Btn disabled={preview.isFetching} onClick={() => { setAcceptedPartial(false); void preview.refetch(); }}>Обновить предпросмотр</Btn>}
      {p && <p className="font-medium">Evict для {p.evictable} из {p.total} Pod · пропущено: {p.skipped.length} <span className="font-normal text-[var(--text-3)]">· {fmtTimestamp(inspection?.collectedAt)}</span></p>}
      {p && incomplete && <div className="rounded-md bg-[var(--yellow-soft)] p-3 text-[var(--yellow)]"><b>Проверка неполная</b><p>Часть данных о PDB, controller или хранилищах проверить не удалось. Отсутствие данных не означает отсутствия рисков.</p>{!inspection && <p>Обновите backend перед drain: подробный предпросмотр недоступен.</p>}{!!inspection?.errors.length && <details className="mt-2"><summary>Ошибки чтения: {inspection.errors.length}</summary><div className="selectable mt-2 max-h-28 overflow-auto break-words">{inspection.errors.map((e) => <p key={e}>{e}</p>)}</div></details>}{inspection && !op && <label className="mt-3 flex items-start gap-2"><input type="checkbox" checked={acceptedPartial} onChange={(e) => setAcceptedPartial(e.target.checked)} />Я просмотрел недоступные проверки и хочу продолжить evict с учётом PDB.</label>}</div>}
      {inspection && <>
        <DrainPodList inspection={inspection} />
        <p className="text-[11px] text-[var(--text-3)]">{DRAIN_PREVIEW_NOTE}</p>
      </>}
    </div>
  </Modal>;
}

export function DrainPodList({ inspection }: { inspection: DrainPreview["inspection"] }) {
  const [search, setSearch] = useState("");
  const rows = inspection.pods.filter((p) => `${p.ns}/${p.name} ${p.controller?.kind ?? ""}/${p.controller?.name ?? ""}`.toLowerCase().includes(search.toLowerCase())) ?? [];
  return <>
    <input aria-label="Фильтр Pod для drain" className={`${inputCls} w-full`} placeholder="Фильтр по Pod, namespace или controller…" value={search} onChange={(e) => setSearch(e.target.value)} />
    <div className="max-h-[42vh] overflow-y-auto space-y-2 pr-1" aria-label="Предпросмотр Pod для drain">
          {rows.map((pod) => <div key={pod.uid} className="selectable rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-3">
            <div className="flex flex-wrap items-center gap-2"><b className="break-all">{pod.ns}/{pod.name}</b><Pill tone={pod.skip ? "gray" : pod.warnings.length || pod.unknown.length ? "yellow" : "blue"}>{pod.skip ? `Пропуск · ${pod.skip}` : pod.terminating ? "Terminating" : "Evict"}</Pill></div>
            <p className="mt-1 text-[var(--text-2)]">{pod.controller ? `${pod.controller.kind}/${pod.controller.name}${pod.controller.replicas != null ? ` · replicas ${pod.controller.replicas} · ready ${pod.controller.readyReplicas ?? "—"}` : ""}` : "Нет controller"}</p>
            {!pod.skip && !pod.pdbs.length && !pod.unknown.some((u) => u.startsWith("PDBs:")) && <p className="mt-1 text-[var(--text-3)]">Нет подходящего PDB</p>}
            {pod.pdbs.map((b) => <p key={b.name} className={`mt-1 ${b.disruptionsAllowed === 0 || !b.statusCurrent ? "text-[var(--yellow)]" : "text-[var(--text-2)]"}`}>PDB {b.name} · disruptionsAllowed: {b.disruptionsAllowed ?? "неизвестно"} · healthy {b.currentHealthy ?? "—"}/{b.desiredHealthy ?? "—"}{b.unhealthyPodEvictionPolicy ? ` · unhealthy policy ${b.unhealthyPodEvictionPolicy}` : ""}</p>)}
            {pod.storage.map((s) => <p key={s.claim} className="mt-1 text-[var(--text-3)]">PVC {s.claim} → PV {s.pv}{s.local ? " · local" : ""}{s.nodeAffinity ? " · node affinity" : ""}</p>)}
            {pod.warnings.map((w) => <p key={w} className="mt-1 text-[var(--yellow)]">{w}</p>)}{pod.unknown.map((u) => <p key={u} className="mt-1 break-words text-[var(--yellow)]">Неизвестно: {u}</p>)}
          </div>)}
          {!rows.length && <p className="py-3 text-[var(--text-3)]">Нет подходящих Pod.</p>}
    </div>
  </>;
}
