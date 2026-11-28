import { clsx } from "clsx";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  Boxes,
  FileDiff,
  GitCompareArrows,
  LoaderCircle,
  Play,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiHttpError } from "../lib/api";
import {
  helmApi,
  helmOperationActive,
  type HelmChartSource,
  type HelmUpgradePreview,
  type HelmUpgradeStatus,
} from "../lib/helm";
import { readHelmSource, rememberHelmSource } from "../lib/helmSources";
import { compactDiff, diffText } from "../lib/yamlDiff";
import { fmtTimestamp } from "../lib/format";
import { RequestGeneration } from "../lib/requestGeneration";
import { toast } from "../store/app";
import { Btn, inputCls, Modal, Pill, Spinner } from "../ui/prims";
import { useDialogs } from "./actions";
import { YamlEditor } from "./detail/YamlEditor";

export interface HelmUpgradeDialogProps {
  open: boolean;
  onClose: () => void;
  ctx: string;
  ns: string;
  name: string;
  revision: number;
  chart: string;
  chartVersion: string;
  knownOperation?: HelmUpgradeStatus;
  operation?: HelmUpgradeStatus;
  onOperation: (operation: HelmUpgradeStatus) => void;
  onShowResources?: () => void;
}

const ambiguousRecoveries = new Map<string, HelmUpgradePreview>();
function rememberRecovery(target: string, candidate: HelmUpgradePreview) {
  ambiguousRecoveries.delete(target);
  ambiguousRecoveries.set(target, candidate);
  while (ambiguousRecoveries.size > 32) ambiguousRecoveries.delete(ambiguousRecoveries.keys().next().value!);
}

function phaseTone(phase: HelmUpgradeStatus["phase"]): "green" | "red" | "yellow" | "blue" {
  if (phase === "complete") return "green";
  if (phase === "failed") return "red";
  if (phase === "uncertain") return "yellow";
  return "blue";
}

export function helmUpgradePhaseLabel(phase: HelmUpgradeStatus["phase"]): string {
  return {
    checking: "Upgrade: проверка",
    running: "Upgrade выполняется",
    complete: "Upgrade выполнен",
    failed: "Upgrade не выполнен",
    uncertain: "Результат Upgrade неизвестен",
  }[phase];
}

function operationForTarget(operation: HelmUpgradeStatus | undefined, ctx: string, ns: string, name: string) {
  return operation?.ctx === ctx && operation.ns === ns && operation.name === name ? operation : undefined;
}

export function HelmUpgradeDialog(props: HelmUpgradeDialogProps) {
  const { open, ctx, ns, name, revision, chart, chartVersion, onClose, onOperation, onShowResources } = props;
  const fallbackSource = useMemo<HelmChartSource>(() => ({ reference: chart }), [chart]);
  const targetKey = `${ctx}\u0000${ns}\u0000${name}\u0000${revision}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const previewRequests = useRef(new RequestGeneration());
  const actionRequests = useRef(new RequestGeneration());
  const valuesRequests = useRef(new RequestGeneration());
  const [initialSource, setInitialSource] = useState(fallbackSource);
  const [valuesBaseline, setValuesBaseline] = useState<string>();
  const [computedValues, setComputedValues] = useState<string>();
  const [showComputed, setShowComputed] = useState(false);
  const [valuesLoading, setValuesLoading] = useState(false);
  const [valuesError, setValuesError] = useState("");
  const [draft, setDraft] = useState("");
  const [reference, setReference] = useState(fallbackSource.reference);
  const [repository, setRepository] = useState("");
  const [timeout, setTimeoutValue] = useState(300);
  const [preview, setPreview] = useState<HelmUpgradePreview>();
  const [previewing, setPreviewing] = useState(false);
  const [operation, setOperation] = useState<HelmUpgradeStatus>();
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const [startAmbiguous, setStartAmbiguous] = useState(false);
  const [startReconciledMissing, setStartReconciledMissing] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [clock, setClock] = useState(Date.now());

  useEffect(() => {
    previewRequests.current.invalidate();
    actionRequests.current.invalidate();
    valuesRequests.current.invalidate();
    const recovery = ambiguousRecoveries.get(targetKey);
    const savedSource = readHelmSource(ctx, ns, name) ?? fallbackSource;
    const editorSource = recovery?.source ?? savedSource;
    setInitialSource(savedSource);
    setValuesBaseline(undefined);
    setComputedValues(undefined);
    setShowComputed(false);
    setValuesLoading(false);
    setValuesError("");
    setDraft("");
    setReference(editorSource.reference);
    setRepository(editorSource.repository ?? "");
    setTimeoutValue(300);
    setPreview(recovery);
    setPreviewing(false);
    setOperation(operationForTarget(props.operation, ctx, ns, name));
    setStarting(false);
    setStartError(recovery ? "Не удалось подтвердить результат запуска. Проверьте статус перед любым новым действием." : "");
    setStartAmbiguous(!!recovery);
    setStartReconciledMissing(false);
    return () => {
      previewRequests.current.invalidate();
      actionRequests.current.invalidate();
      valuesRequests.current.invalidate();
    };
  }, [targetKey]);

  useEffect(() => {
    previewRequests.current.invalidate();
    actionRequests.current.invalidate();
    setPreviewing(false);
    setStarting(false);
    setReconciling(false);
    if (!open) {
      valuesRequests.current.invalidate();
      setValuesLoading(false);
      return;
    }
    if (!ambiguousRecoveries.has(targetKey)) {
      const savedSource = readHelmSource(ctx, ns, name) ?? fallbackSource;
      setInitialSource(savedSource);
      setReference(savedSource.reference);
      setRepository(savedSource.repository ?? "");
      setTimeoutValue(300);
      setPreview(undefined);
      setOperation(operationForTarget(props.operation, ctx, ns, name));
      setStartError("");
      setStartAmbiguous(false);
      setStartReconciledMissing(false);
    }
  }, [open]);

  useEffect(() => {
    const next = operationForTarget(props.operation, ctx, ns, name);
    const known = operationForTarget(props.knownOperation, ctx, ns, name);
    const recovery = ambiguousRecoveries.get(targetKey);
    if (known && recovery?.id === known.id) {
      ambiguousRecoveries.delete(targetKey);
      setStartAmbiguous(false);
      setStartError("");
      if (!next) {
        const savedSource = readHelmSource(ctx, ns, name) ?? fallbackSource;
        setInitialSource(savedSource);
        if (valuesBaseline !== undefined) setDraft(valuesBaseline);
        setReference(savedSource.reference);
        setRepository(savedSource.repository ?? "");
        setTimeoutValue(300);
        setPreview(undefined);
        setStartReconciledMissing(false);
      }
    }
    if (next) {
      ambiguousRecoveries.delete(targetKey);
      setStartAmbiguous(false);
      setStartError("");
      setOperation(next);
    }
  }, [props.operation, props.knownOperation, ctx, ns, name, targetKey, fallbackSource, valuesBaseline]);

  const loadValues = async () => {
    if (valuesLoading) return;
    const requestTarget = targetKey;
    const request = valuesRequests.current.begin(50_000);
    setValuesLoading(true);
    setValuesError("");
    try {
      const result = await helmApi.values(ctx, ns, name, revision, request.signal);
      if (!request.isCurrent() || targetKeyRef.current !== requestTarget) return;
      if (result.ctx !== ctx || result.ns !== ns || result.name !== name || result.revision !== revision) {
        setValuesError("Сервер вернул values другого release. Повторите загрузку.");
        return;
      }
      const loaded = result.values_yaml.trim() ? result.values_yaml : "{}\n";
      setComputedValues(result.computed_yaml);
      setValuesBaseline(loaded);
      setDraft(loaded);
    } catch (error: any) {
      if (request.isLatest() && targetKeyRef.current === requestTarget) {
        setValuesError(error?.message ?? String(error));
      }
    } finally {
      if (request.isLatest() && targetKeyRef.current === requestTarget) setValuesLoading(false);
      request.finish();
    }
  };

  useEffect(() => {
    if (
      !open || valuesBaseline !== undefined || valuesLoading || valuesError || preview || operation
      || ambiguousRecoveries.has(targetKey) || operationForTarget(props.operation, ctx, ns, name)
    ) return;
    void loadValues();
  }, [open, targetKey, valuesBaseline, valuesLoading, valuesError, preview, operation, props.operation, ctx, ns, name]);

  const statusQuery = useQuery({
    queryKey: ["helm-upgrade-status", operation?.id],
    queryFn: () => helmApi.status(operation!.id),
    enabled: open && !!operation?.id,
    retry: false,
    refetchInterval: (query) => helmOperationActive(query.state.data ?? operation) ? 1_500 : false,
  });

  useEffect(() => {
    if (!open || !statusQuery.data || statusQuery.data.id !== operation?.id || !operationForTarget(statusQuery.data, ctx, ns, name)) return;
    setOperation(statusQuery.data);
    onOperation(statusQuery.data);
  }, [open, statusQuery.dataUpdatedAt, statusQuery.data, operation?.id, ctx, ns, name, onOperation]);

  useEffect(() => {
    if (!preview || operation) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [preview, operation]);

  const dirty = (valuesBaseline !== undefined && draft !== valuesBaseline) || reference !== initialSource.reference || repository !== (initialSource.repository ?? "") || timeout !== 300;
  const sourceError = useMemo(() => {
    const ref = reference.trim();
    const repo = repository.trim();
    if (!ref) return "Укажите chart как repo/chart или oci://…";
    if (ref.startsWith("oci://")) return repo ? "Для OCI chart отдельный URL repository не нужен" : "";
    if (repo && !/^https?:\/\//i.test(repo)) return "URL repository должен начинаться с http:// или https://";
    if (!repo && !ref.includes("/")) return "Укажите alias/chart или добавьте явный URL repository";
    return "";
  }, [reference, repository]);
  const timeoutValid = Number.isInteger(timeout) && timeout >= 60 && timeout <= 1800;
  const expired = !!preview && (!Number.isFinite(Date.parse(preview.expires_at)) || Date.parse(preview.expires_at) <= clock);

  const invalidatePreview = () => {
    previewRequests.current.invalidate();
    setPreview(undefined);
    setStartError("");
    setStartAmbiguous(false);
    setStartReconciledMissing(false);
    if (valuesBaseline === undefined && !valuesLoading) void loadValues();
  };

  const closeAndReset = () => {
    previewRequests.current.invalidate();
    actionRequests.current.invalidate();
    valuesRequests.current.invalidate();
    setValuesLoading(false);
    ambiguousRecoveries.delete(targetKey);
    setPreview(undefined);
    setOperation(undefined);
    setDraft(valuesBaseline ?? "");
    setReference(initialSource.reference);
    setRepository(initialSource.repository ?? "");
    setTimeoutValue(300);
    setStartError("");
    setStartAmbiguous(false);
    setStartReconciledMissing(false);
    onClose();
  };

  const requestClose = () => {
    if (previewing || starting || reconciling) return;
    if (startAmbiguous) return onClose();
    if (!dirty || operation) return closeAndReset();
    useDialogs.getState().setConfirm({
      title: "Закрыть без сохранения?",
      confirmLabel: "Закрыть",
      danger: true,
      message: "Неприменённые изменения формы будут потеряны.",
      run: async () => closeAndReset(),
    });
  };

  const preparePreview = async () => {
    if (sourceError || !timeoutValid || previewing || valuesBaseline === undefined) return;
    setPreviewing(true);
    setStartError("");
    setStartAmbiguous(false);
    setStartReconciledMissing(false);
    const requestTarget = targetKey;
    const request = previewRequests.current.begin(195_000);
    try {
      const result = await helmApi.preview(ctx, {
        ns,
        name,
        expected_revision: revision,
        values_yaml: draft,
        source: { reference: reference.trim(), ...(repository.trim() ? { repository: repository.trim() } : {}) },
        timeout_seconds: timeout,
      }, request.signal);
      if (!request.isCurrent() || targetKeyRef.current !== requestTarget) return;
      if (result.ctx !== ctx || result.ns !== ns || result.name !== name || result.revision !== revision) {
        toast("err", "Предпросмотр относится к другому release", "Обновите данные release и повторите проверку.");
        return;
      }
      setPreview(result);
      setClock(Date.now());
      if (rememberHelmSource(ctx, ns, name, result.source)) {
        setReference(result.source.reference);
        setRepository(result.source.repository ?? "");
      } else {
        toast("info", "Предпросмотр готов", "Не удалось сохранить источник chart для следующего открытия.");
      }
    } catch (error: any) {
      if (request.isLatest() && targetKeyRef.current === requestTarget) toast("err", "Не удалось подготовить предпросмотр", error?.message);
    } finally {
      if (request.isLatest() && targetKeyRef.current === requestTarget) setPreviewing(false);
      request.finish();
    }
  };

  const reconcileStart = async (candidate: HelmUpgradePreview) => {
    const requestTarget = targetKey;
    const request = actionRequests.current.begin(30_000);
    setReconciling(true);
    setStartReconciledMissing(false);
    try {
      const status = await helmApi.status(candidate.id);
      if (!request.isCurrent() || targetKeyRef.current !== requestTarget) return false;
      if (status.id !== candidate.id || !operationForTarget(status, ctx, ns, name)) {
        setStartError("Сервер вернул статус другого release. Повторите проверку статуса.");
        setStartAmbiguous(true);
        rememberRecovery(requestTarget, candidate);
        return false;
      }
      ambiguousRecoveries.delete(requestTarget);
      setOperation(status);
      onOperation(status);
      setStartError("");
      setStartAmbiguous(false);
      return true;
    } catch (error: any) {
      if (!request.isLatest() || targetKeyRef.current !== requestTarget) return false;
      if (error instanceof ApiHttpError && error.status === 404) {
        ambiguousRecoveries.delete(requestTarget);
        setStartReconciledMissing(true);
        setStartAmbiguous(false);
        setStartError("Операция для этого предпросмотра не найдена. Можно повторить запуск.");
      } else {
        setStartError(`Не удалось подтвердить статус запуска: ${error?.message ?? String(error)}`);
        setStartAmbiguous(true);
        rememberRecovery(requestTarget, candidate);
      }
      return false;
    } finally {
      if (request.isLatest() && targetKeyRef.current === requestTarget) setReconciling(false);
      request.finish();
    }
  };

  const startUpgrade = async () => {
    if (!preview || expired || starting || operation || startAmbiguous) return;
    const candidate = preview;
    const requestTarget = targetKey;
    const request = actionRequests.current.begin(45_000);
    let handedToReconciliation = false;
    setStarting(true);
    setStartError("");
    setStartReconciledMissing(false);
    rememberRecovery(requestTarget, candidate);
    try {
      const status = await helmApi.start(ctx, candidate.id);
      if (status.id === candidate.id && operationForTarget(status, ctx, ns, name)) ambiguousRecoveries.delete(requestTarget);
      if (!request.isCurrent() || targetKeyRef.current !== requestTarget) return;
      if (status.id !== candidate.id || !operationForTarget(status, ctx, ns, name)) {
        setStartError("Ответ о запуске относится к другому release. Требуется проверка статуса.");
        setStartAmbiguous(true);
        rememberRecovery(requestTarget, candidate);
        return;
      }
      ambiguousRecoveries.delete(requestTarget);
      setOperation(status);
      onOperation(status);
    } catch (error: any) {
      if (error instanceof ApiHttpError && error.status >= 400 && error.status < 500) ambiguousRecoveries.delete(requestTarget);
      if (!request.isCurrent() || targetKeyRef.current !== requestTarget) return;
      if (error instanceof ApiHttpError && error.status >= 400 && error.status < 500) {
        setStartError(`Upgrade не выполнен: ${error.message}`);
        setStartAmbiguous(false);
      } else {
        setStartError(`Ответ о запуске потерян: ${error?.message ?? String(error)}`);
        setStartAmbiguous(true);
        rememberRecovery(requestTarget, candidate);
        setStarting(false);
        request.finish();
        handedToReconciliation = true;
        await reconcileStart(candidate);
      }
    } finally {
      if (!handedToReconciliation) {
        if (request.isLatest() && targetKeyRef.current === requestTarget) setStarting(false);
        request.finish();
      }
    }
  };

  const currentOperation = statusQuery.data ?? operation;
  const counts = useMemo(() => {
    const next = { create: 0, update: 0, delete: 0 };
    for (const change of preview?.changes ?? []) next[change.action] += 1;
    return next;
  }, [preview]);

  return (
    <Modal
      open={open}
      onClose={requestClose}
      title={<span className="min-w-0 truncate">Edit values · {ns}/{name}</span>}
      width={1040}
      tall
      footer={
        currentOperation ? (
          <>
            {onShowResources && <Btn onClick={onShowResources}>Ресурсы</Btn>}
            <Btn onClick={requestClose}>Закрыть</Btn>
          </>
        ) : preview ? (
          <>
            <Btn disabled={starting || reconciling || startAmbiguous} onClick={invalidatePreview}>Назад к values</Btn>
            {startAmbiguous ? (
              <Btn variant="primary" disabled={reconciling} onClick={() => void reconcileStart(preview)}>
                {reconciling ? <Spinner size={12} /> : <RefreshCw size={12} />} Проверить статус запуска
              </Btn>
            ) : expired ? (
              <Btn variant="primary" disabled={previewing} onClick={() => void preparePreview()}>
                <RefreshCw size={12} /> Обновить предпросмотр
              </Btn>
            ) : (
              <Btn
                variant="primary"
                disabled={starting || reconciling || (!!startError && !startReconciledMissing)}
                onClick={() => void startUpgrade()}
              >
                {starting || reconciling ? <Spinner size={12} /> : <Play size={12} />}
                {startReconciledMissing ? "Повторить Upgrade" : "Upgrade"}
              </Btn>
            )}
          </>
        ) : (
          <>
            <Btn disabled={previewing} onClick={requestClose}>Отмена</Btn>
            <Btn variant="primary" disabled={previewing || valuesLoading || valuesBaseline === undefined || !!sourceError || !timeoutValid} onClick={() => void preparePreview()}>
              {previewing ? <Spinner size={12} /> : <GitCompareArrows size={12} />}
              Проверить изменения
            </Btn>
          </>
        )
      }
    >
      <div className="min-w-0">
        {currentOperation ? (
          <OperationProgress operation={currentOperation} loading={statusQuery.isFetching} error={statusQuery.error as Error | null} />
        ) : preview ? (
          <PreviewPanel
            preview={preview}
            counts={counts}
            expired={expired}
            startError={startError}
            reconciling={reconciling}
            canReconcile={startAmbiguous}
            onReconcile={() => void reconcileStart(preview)}
          />
        ) : (
          <div className="space-y-4">
            <Scope ctx={ctx} ns={ns} name={name} revision={revision} />
            <div className="grid min-w-0 gap-3 md:grid-cols-2">
              <label className="min-w-0 text-[11.5px] text-[var(--text-2)]">
                <span className="mb-1 block font-medium">Источник chart</span>
                <input
                  className={inputCls}
                  disabled={previewing}
                  value={reference}
                  onChange={(event) => { invalidatePreview(); setReference(event.target.value); }}
                  placeholder="repo/chart или oci://registry/chart"
                />
              </label>
              <label className="min-w-0 text-[11.5px] text-[var(--text-2)]">
                <span className="mb-1 block font-medium">URL repository (необязательно)</span>
                <input
                  className={inputCls}
                  disabled={previewing}
                  value={repository}
                  onChange={(event) => { invalidatePreview(); setRepository(event.target.value); }}
                  placeholder="https://charts.example.com"
                />
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_150px]">
              <div className="rounded-[10px] bg-[var(--panel-bg)] px-3 py-2 text-[11.5px] text-[var(--text-2)] hairline">
                <div>Версия chart: <b className="text-[var(--text)]">{chartVersion}</b> <span className="text-[var(--text-3)]">· фиксирована для этого Upgrade</span></div>
                <div className="mt-1 text-[var(--text-3)]">Для приватного HTTP repository используйте настроенный repo/chart. При вводе отдельного URL его учётные данные не подставляются.</div>
              </div>
              <label className="text-[11.5px] text-[var(--text-2)]">
                <span className="mb-1 block font-medium">Таймаут, сек.</span>
                <input
                  type="number"
                  min={60}
                  max={1800}
                  step={1}
                  className={inputCls}
                  value={timeout}
                  disabled={previewing}
                  onChange={(event) => { invalidatePreview(); setTimeoutValue(Number(event.target.value)); }}
                />
                {!timeoutValid && <span className="mt-1 block text-[var(--red)]">От 60 до 1800</span>}
              </label>
            </div>
            {sourceError && <div className="text-[11.5px] text-[var(--red)]">{sourceError}</div>}
            <div className="min-w-0 overflow-hidden rounded-lg border border-[var(--border)]">
              <div className="flex h-9 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-raised)] px-3">
                <div role="tablist" aria-label="Вид values" className="flex gap-0.5 rounded-md bg-[var(--bg-content)] p-0.5 hairline">
                  {([[false, "Мои values"], [true, "Все values"]] as const).map(([computed, label]) => (
                    <button key={label} type="button" role="tab" aria-selected={showComputed === computed} onClick={() => setShowComputed(computed)}
                      className={`h-6 rounded px-2 text-[11.5px] ${showComputed === computed ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]" : "text-[var(--text-2)] hover:bg-[var(--bg-hover)]"}`}>
                      {label}
                    </button>
                  ))}
                </div>
                <span className="flex-1" />
                <Btn disabled={showComputed || previewing || valuesLoading || valuesBaseline === undefined || draft === valuesBaseline} onClick={() => { invalidatePreview(); setDraft(valuesBaseline ?? "{}\n"); }}>
                  Сбросить
                </Btn>
              </div>
              <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-raised)] px-3 py-1.5 text-[11px] leading-snug text-[var(--text-3)]">
                {showComputed
                  ? "Defaults chart вместе с вашими настройками — только для чтения. Чтобы изменить значение, задайте его в «Мои values»."
                  : "Только ваши настройки release; остальное берётся из defaults chart, в том числе новой версии. Удалённый ключ вернётся к default, для отключения используйте null."}
              </div>
              <div className="h-[min(43vh,430px)] min-h-[260px] overflow-hidden">
                {valuesLoading ? (
                  <div className="flex h-full items-center justify-center gap-2 text-[12px] text-[var(--text-3)]"><Spinner size={14} /> Загрузка values…</div>
                ) : valuesError ? (
                  <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-[12px] text-[var(--text-3)]">
                    <span>Не удалось загрузить values: {valuesError}</span>
                    <Btn onClick={() => void loadValues()}><RefreshCw size={12} /> Повторить</Btn>
                  </div>
                ) : showComputed ? (
                  <YamlEditor
                    value={computedValues ?? ""}
                    readOnly
                    editable={false}
                    height="100%"
                    basicSetup={{ foldGutter: true, highlightActiveLine: false, lineNumbers: true }}
                  />
                ) : (
                  <YamlEditor
                    value={draft}
                    readOnly={previewing || valuesBaseline === undefined}
                    onChange={(text) => { invalidatePreview(); setDraft(text); }}
                    height="100%"
                    basicSetup={{ foldGutter: true, highlightActiveLine: true, lineNumbers: true }}
                  />
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

function Scope({ ctx, ns, name, revision }: { ctx: string; ns: string; name: string; revision: number | string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-[11.5px] text-[var(--text-2)]">
      <span>Context: <b className="text-[var(--text)]">{ctx}</b></span>
      <span>Namespace: <b className="text-[var(--text)]">{ns}</b></span>
      <span>Release: <b className="text-[var(--text)]">{name}</b></span>
      <span>Revision: <b className="text-[var(--text)]">{revision}</b></span>
    </div>
  );
}

function PreviewPanel({
  preview,
  counts,
  expired,
  startError,
  reconciling,
  canReconcile,
  onReconcile,
}: {
  preview: HelmUpgradePreview;
  counts: { create: number; update: number; delete: number };
  expired: boolean;
  startError: string;
  reconciling: boolean;
  canReconcile: boolean;
  onReconcile: () => void;
}) {
  const [openChanges, setOpenChanges] = useState<Record<number, boolean>>({});
  const podChanges = preview.changes.filter((change) => change.pod_template_changed).length;
  return (
    <div className="space-y-4">
      <Scope ctx={preview.ctx} ns={preview.ns} name={preview.name} revision={preview.revision} />
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11.5px]">
        <Pill tone="green">Create {counts.create}</Pill>
        <Pill tone="blue">Update {counts.update}</Pill>
        <Pill tone="red">Delete {counts.delete}</Pill>
        <span className="ml-auto min-w-0 truncate text-[var(--text-3)]">{preview.source.reference} · {preview.chart} {preview.chart_version} · таймаут {preview.timeout_seconds} с</span>
      </div>
      <div className={clsx("flex items-start gap-2 rounded-lg px-3 py-2 text-[11.5px]", expired ? "bg-[var(--red-soft)] text-[var(--red)]" : "bg-[var(--bg-raised)] text-[var(--text-2)]")}>
        <Clock3 size={14} className="mt-0.5 shrink-0" />
        {expired ? "Предпросмотр устарел. Обновите его перед применением." : `Предпросмотр действует до ${fmtTimestamp(preview.expires_at)}.`}
      </div>
      {podChanges > 0 && (
        <div className="flex items-start gap-2 rounded-lg bg-[var(--yellow-soft)] px-3 py-2 text-[11.5px] text-[var(--yellow)]">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          Ресурсов, изменяющих Pod template: {podChanges}. Ожидается обновление Pod; точное поведение зависит от стратегии workload.
        </div>
      )}
      {preview.warnings.map((warning, index) => (
        <div key={index} className="flex items-start gap-2 rounded-lg bg-[var(--yellow-soft)] px-3 py-2 text-[11.5px] text-[var(--yellow)]">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />{warning}
        </div>
      ))}
      {startError && (
        <div className="rounded-lg bg-[var(--red-soft)] px-3 py-2 text-[11.5px] text-[var(--red)]">
          <div>{startError}</div>
          {!reconciling && canReconcile && <Btn className="mt-2" onClick={onReconcile}><RefreshCw size={12} /> Проверить статус запуска</Btn>}
        </div>
      )}
      <section className="min-w-0">
        <h3 className="mb-2 flex items-center gap-1.5 text-[12.5px] font-semibold"><FileDiff size={14} className="shrink-0 text-[var(--accent)]" aria-hidden />Изменение values <span className="font-normal text-[var(--text-3)]">· значения Secret и известные поля с учётными данными скрыты</span></h3>
        <CompactDiff before={preview.values_before} after={preview.values_after} empty="Values не изменились" />
      </section>
      <section className="min-w-0">
        <h3 className="mb-2 flex items-center gap-1.5 text-[12.5px] font-semibold"><Boxes size={14} className="shrink-0 text-[var(--accent)]" aria-hidden />Ресурсы · {preview.changes.length}</h3>
        {preview.changes.length === 0 ? (
          <div className="rounded-lg bg-[var(--bg-raised)] px-3 py-6 text-center text-[12px] text-[var(--text-3)]">Изменений ресурсов нет</div>
        ) : (
          <div className="space-y-1.5">
            {preview.changes.map((change, index) => {
              const open = !!openChanges[index];
              return (
                <div key={`${change.api_version}/${change.kind}/${change.namespace}/${change.name}/${index}`} className="min-w-0 overflow-hidden rounded-lg border border-[var(--panel-border)]">
                  <button
                    type="button"
                    onClick={() => setOpenChanges((current) => ({ ...current, [index]: !open }))}
                    className="flex w-full min-w-0 items-center gap-2 bg-[var(--bg-raised)] px-3 py-2 text-left hover:bg-[var(--bg-hover)]"
                  >
                    {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <Pill tone={change.action === "create" ? "green" : change.action === "delete" ? "red" : "blue"}>{change.action}</Pill>
                    <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">{change.api_version}</span>
                    <b className="shrink-0 text-[11.5px]">{change.kind}</b>
                    <span className="min-w-0 truncate text-[11.5px] text-[var(--text-2)]">{change.namespace || "cluster"}/{change.name}</span>
                    <span className="ml-auto flex shrink-0 gap-1">
                      {change.hook && <Pill tone="yellow">hook</Pill>}
                      {change.pod_template_changed && <Pill tone="yellow">Pod template</Pill>}
                    </span>
                  </button>
                  {open && <div className="p-2"><CompactDiff before={change.before} after={change.after} empty="Нет текстовых изменений" /></div>}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

function CompactDiff({ before, after, empty }: { before: string; after: string; empty: string }) {
  const diff = useMemo(() => diffText(before, after), [before, after]);
  const rows = useMemo(() => compactDiff(diff.lines, 2), [diff.lines]);
  const [part, setPart] = useState(0);
  const parts = Math.max(1, Math.ceil(rows.length / 400));
  const currentPart = Math.min(part, parts - 1);
  useEffect(() => setPart(0), [before, after]);
  if (!diff.changed) return <div className="rounded-lg bg-[var(--bg-raised)] px-3 py-3 text-[11.5px] text-[var(--text-3)]">{empty}</div>;
  return (
    <div className="min-w-0 overflow-auto rounded-lg bg-[var(--bg-app)] p-2 font-mono text-[10.5px] leading-[1.55] hairline selectable">
      <div className="mb-1 text-[10px] text-[var(--text-3)]"><span className="text-[var(--green)]">+{diff.additions}</span> · <span className="text-[var(--red)]">−{diff.deletions}</span></div>
      {rows.slice(currentPart * 400, (currentPart + 1) * 400).map((line, index) => (
        <div
          key={index}
          className={clsx("min-w-max whitespace-pre", line.kind === "add" ? "bg-[var(--green-soft)] text-[var(--green)]" : line.kind === "remove" ? "bg-[var(--red-soft)] text-[var(--red)]" : "text-[var(--text-3)]")}
        >
          {line.kind === "gap" ? `  … ${line.count} строк без изменений` : `${line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " "} ${line.text}`}
        </div>
      ))}
      {parts > 1 && (
        <div className="mt-2 flex items-center gap-2 text-[var(--text-3)]">
          <Btn disabled={currentPart === 0} onClick={() => setPart(currentPart - 1)}>Предыдущая часть diff</Btn>
          <span>Часть {currentPart + 1} из {parts}</span>
          <Btn disabled={currentPart + 1 >= parts} onClick={() => setPart(currentPart + 1)}>Следующая часть diff</Btn>
        </div>
      )}
    </div>
  );
}

function OperationProgress({ operation, loading, error }: { operation: HelmUpgradeStatus; loading: boolean; error: Error | null }) {
  const active = helmOperationActive(operation);
  return (
    <div className="space-y-4">
      <Scope ctx={operation.ctx} ns={operation.ns} name={operation.name} revision={operation.revision ?? "—"} />
      <div className={clsx("rounded-xl p-5", operation.phase === "complete" ? "bg-[var(--green-soft)]" : operation.phase === "failed" ? "bg-[var(--red-soft)]" : operation.phase === "uncertain" ? "bg-[var(--yellow-soft)]" : "bg-[var(--accent-soft)]")}>
        <div className="flex items-center gap-3">
          {active ? <LoaderCircle size={22} className="animate-spin text-[var(--accent)]" /> : operation.phase === "complete" ? <CheckCircle2 size={22} className="text-[var(--green)]" /> : <AlertTriangle size={22} className={operation.phase === "failed" ? "text-[var(--red)]" : "text-[var(--yellow)]"} />}
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[13px] font-semibold"><span>{helmUpgradePhaseLabel(operation.phase)}</span><Pill tone={phaseTone(operation.phase)}>{operation.phase}</Pill>{loading && <Spinner size={11} />}</div>
            <div className="mt-1 break-words text-[11.5px] text-[var(--text-2)]">{operation.message || "Ожидание статуса Helm…"}</div>
          </div>
        </div>
      </div>
      <div className="grid gap-2 text-[11.5px] text-[var(--text-2)] sm:grid-cols-2">
        <div className="rounded-lg bg-[var(--bg-raised)] px-3 py-2">ID операции: <b className="break-all text-[var(--text)]">{operation.id}</b></div>
        <div className="rounded-lg bg-[var(--bg-raised)] px-3 py-2">Начато: <b className="text-[var(--text)]">{fmtTimestamp(operation.started_at)}</b></div>
        {operation.finished_at && <div className="rounded-lg bg-[var(--bg-raised)] px-3 py-2">Завершено: <b className="text-[var(--text)]">{fmtTimestamp(operation.finished_at)}</b></div>}
        {operation.release_status && <div className="rounded-lg bg-[var(--bg-raised)] px-3 py-2">Статус release: <b className="text-[var(--text)]">{operation.release_status}</b></div>}
      </div>
      {error && <div className="rounded-lg bg-[var(--yellow-soft)] px-3 py-2 text-[11.5px] text-[var(--yellow)]">Не удалось обновить статус: {error.message}. Последний известный статус сохранён.</div>}
      {operation.phase === "uncertain" && <div className="flex items-start gap-2 rounded-lg bg-[var(--yellow-soft)] px-3 py-2 text-[11.5px] text-[var(--yellow)]"><ShieldCheck size={14} className="mt-0.5 shrink-0" />Результат нельзя подтвердить как успешный или неуспешный. Обновите release и проверьте состояние кластера перед новым действием.</div>}
    </div>
  );
}
