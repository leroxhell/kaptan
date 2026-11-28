import { ChevronDown, ChevronRight, Zap } from "lucide-react";
import { useState } from "react";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { api, type DrainPreview } from "../lib/api";
import { DRAIN_PREVIEW_NOTE, drainIncomplete, drainRisky, limitedPreview } from "../lib/drain";
import { runDrainQueue } from "../lib/drainQueue";
import { clusterLabel } from "../lib/format";
import type { Tone } from "../lib/podstatus";
import { toast, useApp } from "../store/app";
import { needsNewLook, useDrainBatch, type DrainBatchRow, type DrainStop } from "../store/drainBatch";
import { useDrains } from "../store/drains";
import { Btn, IconBtn, Modal, Pill, Spinner } from "../ui/prims";
import { PANEL } from "../ui/panel";
import { useDialogs } from "./actions";
import { DrainPodList } from "./DrainDialog";

const STOP_LABELS: Record<DrainStop, { tone: Tone; text: string }> = {
  failed: { tone: "red", text: "Drain не выполнен" },
  cancelled: { tone: "yellow", text: "Drain остановлен" },
  unknown: { tone: "yellow", text: "Статус неизвестен" },
  changed: { tone: "yellow", text: "Drain не запущен" },
  unavailable: { tone: "yellow", text: "Drain не запущен" },
};

function riskNotes(p: DrainPreview): string[] {
  const evicted = (p.inspection?.pods ?? []).filter((pod) => !pod.skip);
  const flagged = evicted.filter((pod) => pod.warnings.length > 0).length;
  const blocked = evicted.filter((pod) => pod.pdbs.some((pdb) => pdb.disruptionsAllowed === 0)).length;
  return [
    p.unmanaged.length ? `без controller: ${p.unmanaged.length}` : "",
    p.emptyDir.length ? `emptyDir: ${p.emptyDir.length}` : "",
    flagged ? `Pod с предупреждениями: ${flagged}` : "",
    blocked ? `Pod за PDB без disruption: ${blocked}` : "",
    drainIncomplete(p) ? "проверка неполная" : "",
  ].filter(Boolean);
}

export function DrainBatchDialog() {
  const open = useDialogs((s) => !!s.drainBatch);
  return open ? <BatchWindow /> : null;
}

function BatchWindow() {
  const rows = useDrainBatch((s) => s.rows);
  const running = useDrainBatch((s) => s.running);
  const stopRequested = useDrainBatch((s) => s.stopRequested);
  const requestStop = useDrainBatch((s) => s.requestStop);
  const setRow = useDrainBatch((s) => s.setRow);
  const aliases = useApp((s) => s.clusterAliases);
  const [acceptedPartial, setAcceptedPartial] = useState(false);
  const [podsShownFor, setPodsShownFor] = useState<string[]>([]);
  const previews = useQueries({
    queries: rows.map((row) => ({
      queryKey: ["drain-preview", row.target.ctx, row.target.node, row.target.uid],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        limitedPreview(() => api.drainPreview(row.target.ctx, row.target.node, row.target.uid, signal)),
      retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: false,
    })),
  });
  const items = rows.map((row, index) => ({ row, query: previews[index], p: previews[index]?.data }));
  const multi = new Set(rows.map((row) => row.target.ctx)).size > 1;
  const eligible = items.flatMap((item) => (item.row.included && item.row.step.state === "idle" && item.p ? [{ ...item, p: item.p }] : []));
  const needsAcceptance = eligible.some((item) => drainIncomplete(item.p));
  const risky = eligible.some((item) => drainRisky(item.p));
  const checking = items.some((item) => item.row.included && item.row.step.state === "idle" && item.query.isFetching);
  const canStart = !running && eligible.length > 0 && !checking && (!needsAcceptance || acceptedPartial);
  const current = rows.find((row) => row.step.state === "starting" || row.step.state === "running");
  const currentOp = current?.step.state === "running" ? current.step : undefined;
  const tried = rows.some((row) => row.step.state === "complete" || row.step.state === "stopped");
  const sum = (read: (p: DrainPreview) => number) => eligible.reduce((total, item) => total + read(item.p), 0);
  const close = () => useDialogs.getState().setDrainBatch(undefined);
  const recheck = (key: string, query: UseQueryResult<DrainPreview>) => {
    setRow(key, { step: { state: "idle" } });
    setAcceptedPartial(false);
    void query.refetch();
  };

  return <Modal open width={820} initialFocus="panel" onClose={close} title={`Drain Node (${rows.length})`} footer={<>
    {running ? (
      <Btn onClick={close} title="Свернуть окно: очередь продолжит работу, а в строке состояния останется индикатор, чтобы вернуться к ней">Свернуть</Btn>
    ) : (
      <Btn onClick={close}>Закрыть</Btn>
    )}
    {running && !stopRequested && <Btn onClick={requestStop}>Остановить после текущей ноды</Btn>}
    {currentOp && <Btn onClick={() => void api.cancelDrain(currentOp.opId).catch((error: any) => toast("err", "Не удалось остановить drain", error?.message ?? String(error)))}>Прекратить evict остальных Pod</Btn>}
    <Btn
      variant={risky || needsAcceptance ? "danger" : "primary"}
      disabled={!canStart}
      title={
        running ? undefined
          : checking ? "Идёт проверка нод"
          : needsAcceptance && !acceptedPartial ? "Подтвердите, что просмотрели неполные проверки"
          : `Drain для ${eligible.length} из ${rows.length} Node по очереди`
      }
      onClick={() =>
        void runDrainQueue(Object.fromEntries(items.map((item) => [item.row.key, item.p])), { isOpen: () => !!useDialogs.getState().drainBatch })
      }
    >
      {running ? (stopRequested ? "Остановка после текущей ноды…" : "Drain выполняется…") : `${tried && eligible.length > 0 ? "Продолжить · " : ""}Drain ${eligible.length} Node`}
    </Btn>
  </>}>
    <div className="space-y-3 text-[12px]">
      <p>Ноды обрабатываются по очереди, сверху вниз. Следующая начнётся только после завершения предыдущей. Если Drain на какой-то ноде не выполнится, остальные не будут запущены.</p>
      <p>Для каждой ноды будет выполнен cordon и evict проверенных Pod. Pod от DaemonSet, mirror Pod и завершённые Pod пропускаются. Kubernetes проверяет PDB при каждом evict. После drain нода остаётся в состоянии cordon. Перед запуском нода проверяется заново: если состав её Pod изменился после предпросмотра, Drain для неё не начнётся.</p>
      <ol aria-label="Ноды в очереди на drain" className={`${PANEL} divide-y divide-[var(--border-subtle)] max-h-[44vh] overflow-y-auto`}>
        {items.map(({ row, query, p }) => (
          <BatchNodeRow
            key={row.key}
            row={row}
            query={query}
            preview={p}
            aliases={aliases}
            multi={multi}
            running={running}
            podsShown={podsShownFor.includes(row.key)}
            onTogglePods={() => setPodsShownFor((keys) => (keys.includes(row.key) ? keys.filter((k) => k !== row.key) : [...keys, row.key]))}
            onInclude={(included) => setRow(row.key, { included })}
            onRecheck={() => recheck(row.key, query)}
          />
        ))}
      </ol>
      {eligible.length > 0 && (
        <p className="font-medium">
          Evict для {sum((p) => p.evictable)} из {sum((p) => p.total)} Pod на {eligible.length} Node · пропущено: {sum((p) => p.skipped.length)}
        </p>
      )}
      {needsAcceptance && (
        <div className="rounded-md bg-[var(--yellow-soft)] p-3 text-[var(--yellow)]">
          <b>Проверка неполная</b>
          <p>Для части нод не удалось проверить PDB, controller или хранилища. Отсутствие данных не означает отсутствия рисков.</p>
          {eligible.some((item) => !item.p.inspection) && <p>Обновите backend перед drain: подробный предпросмотр недоступен.</p>}
          <label className="mt-3 flex items-start gap-2">
            <input type="checkbox" checked={acceptedPartial} onChange={(event) => setAcceptedPartial(event.target.checked)} />
            Я просмотрел недоступные проверки и хочу продолжить evict с учётом PDB.
          </label>
        </div>
      )}
      <p className="text-[11px] text-[var(--text-3)]">{DRAIN_PREVIEW_NOTE}</p>
      {running && <p className="text-[var(--text-3)]">Окно можно свернуть: очередь продолжит работу, а в строке состояния останется индикатор, по которому к ней можно вернуться.</p>}
    </div>
  </Modal>;
}

function BatchNodeRow({
  row, query, preview: p, aliases, multi, running, podsShown, onTogglePods, onInclude, onRecheck,
}: {
  row: DrainBatchRow;
  query: UseQueryResult<DrainPreview>;
  preview: DrainPreview | undefined;
  aliases: ReturnType<typeof useApp.getState>["clusterAliases"];
  multi: boolean;
  running: boolean;
  podsShown: boolean;
  onTogglePods: () => void;
  onInclude: (included: boolean) => void;
  onRecheck: () => void;
}) {
  const op = useDrains((s) => s.entries[row.key]);
  const step = row.step;
  const node = row.target.node;
  const notes = p ? riskNotes(p) : [];
  return (
    <li className="px-3 py-2">
      <div className="flex items-start gap-2.5">
        <input
          type="checkbox"
          className="mt-[3px] cursor-pointer accent-[var(--accent)]"
          aria-label={`Drain ${node}`}
          checked={row.included}
          disabled={running || step.state !== "idle"}
          onChange={(event) => onInclude(event.target.checked)}
        />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <b className="break-all">{node}</b>
            {multi && <span className="text-[var(--text-3)]">· {clusterLabel(aliases, row.target.ctx)}</span>}
            {step.state === "running" && <Pill tone="blue">Drain выполняется</Pill>}
            {step.state === "complete" && <Pill tone="green">Drain выполнен</Pill>}
            {step.state === "stopped" && <Pill tone={STOP_LABELS[step.stop].tone}>{STOP_LABELS[step.stop].text}</Pill>}
          </div>
          {step.state === "idle" && query.isError && (
            <>
              <p role="alert" className="text-[var(--red)]">Предпросмотр недоступен: {query.error.message}</p>
              <Btn className="h-6 px-2 text-[11.5px]" disabled={query.isFetching} onClick={onRecheck}>Повторить</Btn>
            </>
          )}
          {step.state === "idle" && !p && !query.isError && (
            <p className="flex items-center gap-2 text-[var(--text-2)]"><Spinner size={12} />Проверка Pod, controller, PDB и хранилищ…</p>
          )}
          {step.state === "idle" && p && (
            <>
              <p>
                Evict для {p.evictable} из {p.total} Pod · пропущено: {p.skipped.length}
                {p.evictable === 0 ? " · будет выполнен только cordon" : ""}
              </p>
              {notes.length > 0 && <p className="text-[var(--yellow)]">{notes.join(" · ")}</p>}
            </>
          )}
          {step.state === "verifying" && (
            <p className="flex items-center gap-2 text-[var(--text-2)]"><Spinner size={12} />Проверка ноды перед запуском…</p>
          )}
          {(step.state === "starting" || step.state === "running") && (
            <>
              {step.state === "starting" && (
                <p className="flex items-center gap-2 text-[var(--text-2)]"><Spinner size={12} />Отправка запроса drain…</p>
              )}
              {step.state === "running" && op?.status && (
                <>
                  <p>Осталось: {op.status.remaining} · Evict принято: {op.status.evicted} · Пропущено: {op.status.skipped}</p>
                  {op.status.message !== "Проверка одобренного предпросмотра…" && <p className="text-[var(--text-2)]">{op.status.message}</p>}
                </>
              )}
              {op?.requestError && <p className="text-[var(--yellow)]">Запрос: {op.requestError}</p>}
              {op?.statusError && <p className="text-[var(--yellow)]">Статус не удалось узнать, проверка продолжается: {op.statusError}</p>}
            </>
          )}
          {step.state === "complete" && <p className="text-[var(--text-2)]">{op?.status?.message}</p>}
          {step.state === "stopped" && (
            <>
              <p className="text-[var(--text-2)]">{step.reason}</p>
              {needsNewLook(step.stop)
                ? <Btn className="h-6 px-2 text-[11.5px]" onClick={onRecheck}>Проверить заново</Btn>
                : <Btn className="h-6 px-2 text-[11.5px]" onClick={() => useDialogs.getState().setDrain(row.target)}>Открыть Drain для ноды</Btn>}
            </>
          )}
          {podsShown && p?.inspection && <DrainPodList inspection={p.inspection} />}
        </div>
        {p?.inspection && (
          <IconBtn title={podsShown ? "Скрыть Pod" : "Показать Pod"} onClick={onTogglePods}>
            {podsShown ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </IconBtn>
        )}
      </div>
    </li>
  );
}

export function DrainQueueIndicator() {
  const open = useDialogs((s) => !!s.drainBatch);
  const rows = useDrainBatch((s) => s.rows);
  const running = useDrainBatch((s) => s.running);
  const unseen = useDrainBatch((s) => s.unseenResult);
  if (open || rows.length === 0 || !(running || unseen)) return null;
  const queued = rows.filter((row) => row.included);
  const ended = queued.filter((row) => row.step.state === "complete" || row.step.state === "stopped").length;
  const stopped = ended < queued.length || queued.some((row) => row.step.state === "stopped");
  return (
    <button
      type="button"
      onClick={() => {
        useDrainBatch.getState().seeResults();
        useDialogs.getState().setDrainBatch(rows.map((row) => row.target));
      }}
      title={running ? "Очередь Drain выполняется · показать окно" : "Очередь Drain закончилась · показать результат"}
      className="flex h-[20px] shrink-0 items-center gap-1.5 rounded bg-[var(--accent-soft)] px-1.5 text-[var(--accent)] transition-colors hover:brightness-110"
    >
      {running ? <Spinner size={11} /> : <Zap size={11} />}
      {running ? `Drain: ${ended} из ${queued.length}` : stopped ? "Drain: остановлен" : "Drain: выполнен"}
    </button>
  );
}
