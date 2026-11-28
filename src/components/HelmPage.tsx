import { clsx } from "clsx";
import { History, Package, Pencil, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type HelmReleaseMeta } from "../lib/api";
import { helmApi, helmDetailKey, helmOperationActive, type HelmUpgradeStatus } from "../lib/helm";
import { ageOf, clusterColor, clusterLabel, fmtTimestamp } from "../lib/format";
import { toneForStatus } from "../lib/podstatus";
import { parseQuery } from "../lib/query";
import { useHelmCli } from "../data/queries";
import { helmSessionId, navigate, toast, useApp, type HelmRef } from "../store/app";
import { Btn, Empty, Pill, Spinner } from "../ui/prims";
import { clusterName, useDialogs } from "./actions";
import { YamlEditor } from "./detail/YamlEditor";
import { useTick } from "../data/watch";
import { stringifyYaml } from "../lib/resourceYaml";
import { HelmUpgradeDialog, helmUpgradePhaseLabel } from "./HelmUpgradeDialog";
import { HelmResources } from "./HelmResources";

export function HelmPage() {
  const active = useApp((s) => s.active);
  const namespaces = useApp((s) => s.namespaces);
  const activeCard = useApp((s) => s.objActive);
  const search = useApp((s) => s.search);
  const words = useMemo(() => parseQuery(search).free, [search]);
  const aliases = useApp((s) => s.clusterAliases);
  const multi = active.length > 1;
  const namespaceKey = useMemo(() => namespaces.slice().sort().join(","), [namespaces]);
  useTick(30_000);

  const queries = useQueries({
    queries: active.map((ctx) => ({
      queryKey: ["helm", ctx, namespaceKey],
      queryFn: () => api.helmReleases(ctx, namespaces),
      refetchInterval: 120_000,
      staleTime: 30_000,
      retry: false,
    })),
  });

  const releases = useMemo(() => {
    const all: (HelmReleaseMeta & { __ctx: string })[] = [];
    queries.forEach((q, i) => {
      for (const r of q.data?.releases ?? []) {
        const hay = `${r.name} ${r.namespace} ${r.status} ${r.revision}`.toLowerCase();
        if (words.some((w) => !hay.includes(w))) continue;
        all.push({ ...r, __ctx: active[i] });
      }
    });
    return all.sort((a, b) => (a.namespace + a.name).localeCompare(b.namespace + b.name));
  }, [queries.map((q) => q.dataUpdatedAt).join(","), namespaces.join(","), search, active.join(",")]);

  const loading = queries.some((q) => q.isLoading);
  const refreshing = queries.some((q) => q.isFetching);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 px-4 h-[42px] shrink-0">
        <h1 className="text-[14.5px] font-semibold">Helm Releases</h1>
        <span className="text-[12px] text-[var(--text-3)] tabular-nums">{releases.length}</span>
        {loading && <Spinner size={12} />}
        <div className="flex-1" />
        <Btn disabled={refreshing || queries.length === 0} onClick={() => queries.forEach((query) => void query.refetch())}>
          <RefreshCw size={12} className={refreshing ? "animate-spin" : undefined} />
          Обновить
        </Btn>
      </div>
      <div className="flex-1 overflow-auto px-2 pb-2">
        {releases.length === 0 && !loading && <Empty icon={<Package size={28} strokeWidth={1.5} />} title="Helm release не найдены" />}
        <div
          className="grid sticky top-0 z-10 bg-[var(--bg-content)] border-b border-[var(--border)] px-2"
          style={{ gridTemplateColumns: gridCols(multi) }}
        >
          {["Name", ...(multi ? ["Cluster"] : []), "Namespace", "Revision", "Status", "Updated"].map((h) => (
            <div key={h} className="h-[30px] px-2 flex items-center text-[11.5px] font-semibold text-[var(--text-2)] uppercase tracking-wide">
              {h}
            </div>
          ))}
        </div>
        {releases.map((r) => {
          const ref = releaseRef(r);
          const id = helmSessionId(ref);
          return (
            <div
              key={`${r.__ctx}/${r.namespace}/${r.name}`}
              data-detail-keep-open
              onClick={() => useApp.getState().openHelm(ref)}
              onDoubleClick={() => useApp.getState().pinObject(id)}
              className={clsx(
                "grid items-center rounded-md px-2 cursor-default",
                activeCard === id ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--bg-raised)]",
              )}
              style={{ gridTemplateColumns: gridCols(multi), height: 32 }}
            >
              <div className="px-2 truncate text-[12.5px] font-medium select-none">{r.name}</div>
              {multi && (
                <div className="px-2 truncate text-[12px] font-medium" style={{ color: clusterColor(aliases, r.__ctx) }}>
                  {clusterLabel(aliases, r.__ctx)}
                </div>
              )}
              <div className="px-2 truncate text-[12.5px] text-[var(--text-2)]">{r.namespace}</div>
              <div className="px-2 text-[12.5px] text-[var(--text-2)] tabular-nums">{r.revision}</div>
              <div className="px-2">
                <Pill tone={toneForStatus(r.status)}>{r.status}</Pill>
              </div>
              <div className="px-2 text-[12.5px] text-[var(--text-2)] tabular-nums truncate">
                {ageOf(r.updated) === "—" ? "—" : `${ageOf(r.updated)} назад`}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function releaseRef(r: HelmReleaseMeta & { __ctx: string }): HelmRef {
  return { ctx: r.__ctx, ns: r.namespace, name: r.name, revision: r.revision, storageKey: r.storage_key };
}

const TAB_LABELS = { values: "Values", manifest: "Manifest", resources: "Ресурсы", notes: "Notes", history: "История" } as const;
type HelmTab = keyof typeof TAB_LABELS;
const asHelmTab = (tab?: string): HelmTab => (tab && tab in TAB_LABELS ? (tab as HelmTab) : "values");

function gridCols(multi: boolean) {
  return [
    "minmax(160px, 1.2fr)",
    ...(multi ? ["110px"] : []),
    "minmax(130px, 0.8fr)",
    "70px",
    "110px",
    "110px",
  ].join(" ");
}

export function HelmDetailPage({
  ctx,
  ns,
  name,
  revision,
  storageKey,
  initialTab,
  onTabChange,
  onResolveLatest,
  onUninstalled,
}: {
  ctx: string;
  ns: string;
  name: string;
  revision?: number;
  storageKey?: string;
  initialTab?: string;
  onTabChange?: (tab: string) => void;
  onResolveLatest?: () => void;
  onUninstalled?: () => void;
}) {
  const aliases = useApp((s) => s.clusterAliases);
  const [tab, setTabState] = useState<HelmTab>(asHelmTab(initialTab));
  const setTab = (t: HelmTab) => {
    setTabState(t);
    onTabChange?.(t);
  };
  useEffect(() => {
    if (initialTab) setTabState(asHelmTab(initialTab));
  }, [initialTab]);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [operationOpen, setOperationOpen] = useState(false);
  const helmCli = useHelmCli();
  const qc = useQueryClient();
  const d = useDialogs.getState();
  const historyKey = ["helm-history", ctx, ns, name] as const;
  const loadHistory = () => api.helmHistory(ctx, ns, name);

  const q = useQuery({
    queryKey: helmDetailKey(ctx, ns, name, revision, storageKey),
    queryFn: () => api.helmDetail(ctx, ns, name, revision, storageKey),
    staleTime: revision !== undefined ? Infinity : 30_000,
    retry: false,
  });

  const historyQuery = useQuery({
    queryKey: historyKey,
    queryFn: loadHistory,
    enabled: tab === "history",
    staleTime: 30_000,
    retry: false,
  });

  const detail = q.data;
  const valuesYaml = useMemo(
    () => (detail?.values && Object.keys(detail.values ?? {}).length ? stringifyYaml(detail.values) : ""),
    [detail],
  );
  const operationsKey = ["helm-upgrade-operations"] as const;
  const operationsQuery = useQuery({
    queryKey: operationsKey,
    queryFn: helmApi.operations,
    retry: false,
    refetchInterval: (query) => query.state.data?.operations.some(helmOperationActive) ? 1_500 : 10_000,
  });
  const latestOperation = useMemo(
    () => (operationsQuery.data?.operations ?? [])
      .filter((operation) => operation.ctx === ctx && operation.ns === ns && operation.name === name)
      .slice()
      .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))[0],
    [operationsQuery.dataUpdatedAt, operationsQuery.data, ctx, ns, name],
  );
  const activeUpgrade = helmOperationActive(latestOperation);
  const plannedResources = !!latestOperation?.resource_manifest && (activeUpgrade || latestOperation.phase === "uncertain");
  const operationStateKnown = operationsQuery.isSuccess;
  const operationLocked = activeUpgrade || !operationStateKnown;
  const terminalHandled = useRef(new Set<string>());
  const operationsInitialized = useRef(false);
  const refreshLatestAfterOperation = useRef(false);

  const resolveLatest = () => (onResolveLatest ? onResolveLatest() : navigate({ type: "helm-detail", ctx, ns, name }));

  useEffect(() => {
    if (!operationsQuery.isSuccess) return;
    if (!operationsInitialized.current) {
      operationsInitialized.current = true;
      if (latestOperation && !helmOperationActive(latestOperation)) terminalHandled.current.add(latestOperation.id);
      return;
    }
    if (!latestOperation || helmOperationActive(latestOperation) || terminalHandled.current.has(latestOperation.id)) return;
    terminalHandled.current.add(latestOperation.id);
    void Promise.all([
      qc.invalidateQueries({ queryKey: ["helm-detail", ctx, ns, name] }),
      qc.invalidateQueries({ queryKey: historyKey }),
      qc.invalidateQueries({ queryKey: ["helm", ctx] }),
    ]);
    if (revision !== undefined || storageKey) {
      if (upgradeOpen) refreshLatestAfterOperation.current = true;
      else resolveLatest();
    }
    toast(
      latestOperation.phase === "complete" ? "ok" : latestOperation.phase === "failed" ? "err" : "info",
      latestOperation.phase === "complete"
        ? `Upgrade выполнен: ${name}`
        : latestOperation.phase === "failed"
          ? `Upgrade не выполнен: ${name}`
          : `${helmUpgradePhaseLabel(latestOperation.phase)}: ${name}`,
      latestOperation.message,
    );
  }, [operationsQuery.isSuccess, latestOperation, qc, ctx, ns, name, historyKey, revision, storageKey, upgradeOpen, resolveLatest]);

  const rememberOperation = useCallback((next: HelmUpgradeStatus) => {
    qc.setQueryData<{ operations: HelmUpgradeStatus[] }>(operationsKey, (current) => {
      const operations = current?.operations ?? [];
      const index = operations.findIndex((operation) => operation.id === next.id);
      return { operations: index < 0 ? [next, ...operations] : operations.map((operation, i) => i === index ? next : operation) };
    });
  }, [qc]);

  const closeUpgrade = () => {
    setUpgradeOpen(false);
    setOperationOpen(false);
    if (refreshLatestAfterOperation.current) {
      refreshLatestAfterOperation.current = false;
      resolveLatest();
    }
  };

  const statusAllowsUpgrade = !!detail && ["deployed", "failed"].includes(detail.summary.status.toLowerCase());
  const upgradeDisabledReason = !helmCli.data?.available
    ? "helm CLI не найден"
    : !operationStateKnown
      ? "Не удалось проверить, выполняется ли операция Helm"
    : activeUpgrade
      ? "Upgrade уже выполняется"
      : !statusAllowsUpgrade
        ? "Upgrade доступен только для последней revision release в статусе deployed или failed"
        : "Edit user values с проверкой изменений перед Upgrade";

  const beginRollback = async () => {
    const currentRevision = detail?.summary.revision ?? revision;
    if (!currentRevision) return toast("info", "Данные release ещё загружаются");

    let history = historyQuery.data?.history;
    if (!history) {
      try {
        history = (await qc.fetchQuery({ queryKey: historyKey, queryFn: loadHistory, staleTime: 30_000 })).history;
      } catch (error: any) {
        return toast("err", "Не удалось загрузить историю release", error?.message);
      }
    }
    const previous = history.filter((item) => item.revision < currentRevision).at(-1);
    if (!previous) return toast("info", "Нет предыдущей revision");

    d.setConfirm({
      title: `Rollback ${name}`,
      confirmLabel: "Rollback",
      message: `Выполнить rollback для release "${ns}/${name}" в кластере ${clusterName(ctx)} до revision ${previous.revision}?`,
      run: async () => {
        const result = await api.helmRollback(ctx, ns, name, previous.revision);
        toast("ok", `Rollback выполнен: ${name}`, result.output);
        await Promise.all([
          qc.invalidateQueries({ queryKey: ["helm-detail", ctx, ns, name] }),
          qc.invalidateQueries({ queryKey: historyKey }),
          qc.invalidateQueries({ queryKey: ["helm", ctx] }),
        ]);
        resolveLatest();
      },
    });
  };

  return (
    <>
    <div className="flex h-full flex-col">
      <div className="px-5 pt-3 shrink-0">
        <div className="text-[11.5px] text-[var(--text-3)]">
          {clusterLabel(aliases, ctx)} · <span className="text-[var(--accent)]">Helm Release</span>
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="min-w-0 truncate text-[17px] font-bold" title={`${ns} / ${name}`}>
              {ns} / {name}
            </h1>
            {detail && <Pill tone={toneForStatus(detail.summary.status)}>{detail.summary.status}</Pill>}
            {q.isLoading && <Spinner size={13} />}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Btn
              variant="primary"
              disabled={!helmCli.data?.available || !statusAllowsUpgrade || operationLocked || q.isLoading}
              title={upgradeDisabledReason}
              onClick={() => { setOperationOpen(false); setUpgradeOpen(true); }}
            >
              <Pencil size={12} />
              Edit values
            </Btn>
            <Btn
              disabled={!helmCli.data?.available || q.isLoading || operationLocked}
              title={!operationStateKnown ? "Не удалось проверить, выполняется ли операция Helm" : activeUpgrade ? "Upgrade уже выполняется" : helmCli.data?.available ? "Rollback до предыдущей revision" : "helm CLI не найден"}
              onClick={() => void beginRollback()}
            >
              <RotateCcw size={12} />
              Rollback
            </Btn>
            <Btn
              variant="danger"
              disabled={!helmCli.data?.available || operationLocked}
              title={!operationStateKnown ? "Не удалось проверить, выполняется ли операция Helm" : activeUpgrade ? "Upgrade уже выполняется" : helmCli.data?.available ? "" : "helm CLI не найден"}
              onClick={() =>
                d.setConfirm({
                  title: `Uninstall ${name}`,
                  confirmLabel: "Uninstall",
                  message: `Выполнить uninstall для Helm release "${ns}/${name}" в кластере ${clusterName(ctx)}? Все его ресурсы будут удалены.`,
                  danger: true,
                  run: async () => {
                    const r = await api.helmUninstall(ctx, ns, name);
                    toast("ok", `Uninstall выполнен: ${name}`, r.output);
                    qc.invalidateQueries({ queryKey: ["helm", ctx] });
                    if (onUninstalled) onUninstalled();
                    else navigate({ type: "helm" });
                  },
                })
              }
            >
              <Trash2 size={12} />
              Uninstall
            </Btn>
          </div>
        </div>

        {detail && (
          <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-[12px] text-[var(--text-2)]">
            <span>
              Chart: <b>{detail.summary.chart} {detail.summary.chart_version}</b>
            </span>
            <span>Версия приложения: {detail.summary.app_version || "—"}</span>
            <span>Revision: {detail.summary.revision}</span>
            <span>Обновлён: {fmtTimestamp(detail.summary.updated)}</span>
          </div>
        )}

        {latestOperation && (
          <button
            type="button"
            onClick={() => { setOperationOpen(true); setUpgradeOpen(true); }}
            className={clsx(
              "mt-2 flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-[11.5px]",
              latestOperation.phase === "complete"
                ? "bg-[var(--green-soft)] text-[var(--green)]"
                : latestOperation.phase === "failed"
                  ? "bg-[var(--red-soft)] text-[var(--red)]"
                  : latestOperation.phase === "uncertain"
                    ? "bg-[var(--yellow-soft)] text-[var(--yellow)]"
                    : "bg-[var(--accent-soft)] text-[var(--accent)]",
            )}
          >
            {activeUpgrade && <Spinner size={12} />}
            <b className="shrink-0">{helmUpgradePhaseLabel(latestOperation.phase)}</b>
            <span className="min-w-0 flex-1 truncate text-[var(--text-2)]">{latestOperation.message}</span>
            <span className="shrink-0 text-[var(--text-3)]">Открыть</span>
          </button>
        )}

        <div className="mt-2.5 flex gap-4 overflow-x-auto border-b border-[var(--border-subtle)]">
          {(["values", "manifest", "resources", "notes", "history"] as const).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={clsx(
                "relative shrink-0 whitespace-nowrap pb-2 text-[12.5px] font-medium",
                tab === t ? "text-[var(--text)]" : "text-[var(--text-3)] hover:text-[var(--text-2)]",
              )}
            >
              {TAB_LABELS[t]}
              {tab === t && <span className="absolute inset-x-0 -bottom-px h-[2px] rounded-full bg-[var(--text)]" />}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-hidden">
        {q.isLoading ? (
          <div className="flex h-full items-center justify-center"><Spinner size={16} /></div>
        ) : q.isError ? (
          <Empty
            icon={<Package size={28} strokeWidth={1.5} />}
            title="Не удалось загрузить данные release"
            hint={(q.error as Error)?.message}
            action={<Btn onClick={() => void q.refetch()}>Повторить</Btn>}
          />
        ) : (
          <>
            {(tab === "values" || tab === "manifest") && (
              <div className="h-full overflow-hidden">
                <YamlEditor
                  value={tab === "values" ? (valuesYaml || "# user values не заданы") : (detail?.manifest ?? "")}
                  readOnly
                  height="100%"
                  basicSetup={{ foldGutter: true, highlightActiveLine: false, lineNumbers: true }}
                />
              </div>
            )}
            {tab === "notes" && (
              <pre className="h-full overflow-auto px-5 py-3 mono text-[12px] leading-relaxed text-[var(--text-2)] whitespace-pre-wrap selectable">
                {detail?.notes || "Notes нет"}
              </pre>
            )}
            {tab === "resources" && detail && (
              <div className="flex h-full min-h-0 flex-col">
                {plannedResources && (
                  <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)] px-4 py-1.5 text-[10.5px] text-[var(--accent)]">
                    Ресурсы из подтверждённого плана · состояние читается из кластера
                  </div>
                )}
                <div className="min-h-0 flex-1">
                  <HelmResources
                    ctx={ctx}
                    ns={ns}
                    manifest={plannedResources ? latestOperation.resource_manifest! : detail.manifest}
                    hooks={plannedResources ? latestOperation.hooks : (detail as typeof detail & { hooks?: { name?: string; manifest: string }[] }).hooks}
                  />
                </div>
              </div>
            )}
            {tab === "history" && (
              <div className="h-full overflow-auto px-5 py-3">
                {historyQuery.isLoading && (
                  <div className="flex h-24 items-center justify-center"><Spinner size={14} /></div>
                )}
                {historyQuery.isError && (
                  <Empty
                    icon={<History size={26} strokeWidth={1.5} />}
                    title="Не удалось загрузить историю release"
                    hint={(historyQuery.error as Error)?.message}
                    action={<Btn onClick={() => void historyQuery.refetch()}>Повторить</Btn>}
                  />
                )}
                {!historyQuery.isLoading && !historyQuery.isError && historyQuery.data?.history.length === 0 && (
                  <Empty icon={<History size={26} strokeWidth={1.5} />} title="История release не найдена" />
                )}
                <div className="space-y-1.5">
                  {(historyQuery.data?.history ?? []).slice().reverse().map((item) => {
                    const current = item.revision === detail?.summary.revision;
                    return (
                      <div key={item.storage_key} className="flex items-center gap-3 rounded-[10px] bg-[var(--panel-bg)] hairline px-3 py-2">
                        <History size={13} className="text-[var(--text-3)] shrink-0" />
                        <span className="font-medium text-[12.5px] w-10 tabular-nums">#{item.revision}</span>
                        <Pill tone={toneForStatus(item.status)}>{item.status}</Pill>
                        {current && <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent)]">Текущая</span>}
                        <span className="flex-1" />
                        <span className="text-[11.5px] text-[var(--text-3)] tabular-nums">{fmtTimestamp(item.updated)}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
    {detail && (
      <HelmUpgradeDialog
        open={upgradeOpen}
        onClose={closeUpgrade}
        ctx={ctx}
        ns={ns}
        name={name}
        revision={detail.summary.revision}
        chart={detail.summary.chart}
        chartVersion={detail.summary.chart_version}
        knownOperation={latestOperation}
        operation={activeUpgrade || operationOpen ? latestOperation : undefined}
        onOperation={rememberOperation}
        onShowResources={() => { setTab("resources"); closeUpgrade(); }}
      />
    )}
    </>
  );
}
