import { hasSelectionInside } from "../lib/textSelection";
import { settleLimited } from "../lib/concurrency";
import { clsx } from "clsx";
import { ArrowDown, ArrowUp, Boxes, ListFilter, Pause, Play, RefreshCw, Search, Trash2, Waypoints, X, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { api, type K8sObject } from "../lib/api";
import { usePodMetrics, useNodeMetricsSnapshot, useCrdColumns } from "../data/queries";
import { RES, refOf, resolveRes, type ResDef } from "../data/registry";
import { FilterButton } from "./FilterPanel";
import { pool, useTick, useWarm, useWatch, watchScopes } from "../data/watch";
import { isEarly, matchByName, nameOnlyFields, plural, useEarlySearch, type EarlySearch } from "../data/earlySearch";
import { navigate, objSessionId, toast, useApp, type ObjRef } from "../store/app";
import { Btn, Empty, Spinner } from "../ui/prims";
import { ContextMenu, useContextMenu } from "../ui/ContextMenu";
import { openNodeDrainBatch, RowActions, setNodesScheduling, useDialogs } from "./actions";
import { clusterColor, clusterLabel } from "../lib/format";
import { pruneSelection, resolveSelected, toggleAllShown as selToggleAll, toggleRow as selToggleRow } from "../lib/selection";
import { freeMatchFields, canonKey, isActive, matchQuery, parseQuery, serializeTerm } from "../lib/query";
import { makeRowFields } from "../data/rowfields";
import { inapplicableKeys } from "../data/facets";
import { KubernetesIcon } from "../ui/KubernetesIcon";
import { storageDeleteSummary } from "../lib/storageInspection";
import { scanDeleteImpact, supportsDeleteImpact } from "../lib/deleteImpactScan";
import { eventLastSeenMs } from "../lib/events";

const RESTARTABLE = new Set(["Deployment", "StatefulSet", "DaemonSet"]);
const NO_NAMESPACES: string[] = [];
const NAME_ONLY_COLS = new Set(["name", "cluster", "ns", "age"]);

export function ResourceListPage({ resKey, visible = true }: { resKey: string; visible?: boolean }) {
  const crdCols = useCrdColumns(resKey);
  const res = useMemo(() => resolveRes(resKey, crdCols), [resKey, crdCols]);
  if (!res) return <Empty title="Неизвестный ресурс" />;
  return <ResourceList res={res} visible={visible} />;
}

function ResourceList({ res, visible }: { res: ResDef; visible: boolean }) {
  const active = useApp((s) => s.active);
  const activeNamespaces = useApp((s) => s.namespaces);
  const activeSearch = useApp((s) => s.search);
  const activeSearchAllFields = useApp((s) => s.searchAllFields);
  const activeSearchRegex = useApp((s) => s.searchRegex);
  const tab = useApp((s) => s.resourceTabs.find((candidate) => candidate.res === res.key));
  const search = visible ? activeSearch : tab?.pinned ? (tab.search ?? "") : "";
  const searchAllFields = visible ? activeSearchAllFields : tab?.pinned ? tab.searchAllFields === true : false;
  const searchRegex = visible ? activeSearchRegex : tab?.pinned ? tab.searchRegex === true : false;
  const lastNamespaces = useRef(activeNamespaces);
  if (visible) lastNamespaces.current = activeNamespaces;
  const namespaces = visible
    ? activeNamespaces
    : tab?.pinned
      ? (tab.namespaces ?? NO_NAMESPACES)
      : lastNamespaces.current;
  const aliases = useApp((s) => s.clusterAliases);
  const multiCluster = active.length > 1;
  useTick(30_000, visible);
  const warm = useWarm(visible);

  const { items, ready, errors } = useWatch(active, res.gvp, res.gvp.namespaced ? namespaces : [], warm);
  const listStatus = errors.length > 0 ? "Error" : ready ? "Live" : "Updating";
  const listStatusLabel = listStatus === "Updating" ? "Обновление" : listStatus;
  const listStatusDescription = errors.length > 0
    ? `Список может быть неактуальным или неполным.\n${errors.map((error) => `${error.ctx}: ${error.error}`).join("\n")}`
    : ready
      ? "Список загружен во всех выбранных кластерах и namespace. Изменения поступают через watch."
      : active.length === 0
        ? "Выберите кластер для загрузки ресурсов."
        : "Загружаем список или восстанавливаем поток обновлений. Отображаемые данные могут быть неактуальны.";
  const nsWatch = useWatch(res.gvp.namespaced ? active : [], res.gvp.namespaced ? RES.namespaces.gvp : null, [], warm);
  const allNamespaces = useMemo(
    () => [...new Set(nsWatch.items.map((o) => o.metadata.name))],
    [nsWatch.items],
  );
  const podMetrics = usePodMetrics(visible && res.key === "pods" ? active : [], namespaces);
  const nodeMetricSnapshot = useNodeMetricsSnapshot(visible && res.key === "nodes" ? active : []);
  const nodeMetrics = nodeMetricSnapshot.metrics;
  const renderExtra = { podMetrics, nodeMetrics, nodeMetricSnapshot };
  const metricsRef = useRef(renderExtra);
  metricsRef.current = renderExtra;

  const [sortBy, setSortBy] = useState<{ id: string; dir: 1 | -1 } | null>(null);
  const metricsTick = sortBy?.id === "cpu" || sortBy?.id === "mem" ? renderExtra : null;
  const [selected, setSelected] = useState<string | null>(null);
  const [preparingDelete, setPreparingDelete] = useState(false);

  const query = useMemo(() => parseQuery(search, searchRegex, searchAllFields), [search, searchRegex, searchAllFields]);

  const early = useEarlySearch(
    active.flatMap((ctx) =>
      watchScopes(res.gvp, res.gvp.namespaced ? namespaces : []).map((ns) => ({ ctx, ns, ready: pool.get(ctx, res.gvp, ns).ready })),
    ),
    res.gvp,
    query,
    visible,
  );

  const rowFieldsOf = useMemo(() => makeRowFields(res), [res]);

  const filterActive = isActive(query) || (res.gvp.namespaced && namespaces.length > 0);

  const deadTerm = useMemo(() => {
    const dead = inapplicableKeys(items, rowFieldsOf);
    return query.terms.find((t) => !t.negate && dead.has(canonKey(t.key)));
  }, [items, rowFieldsOf, query]);

  const cols = useMemo(() => {
    const c = [...res.cols];
    if (multiCluster) {
      c.splice(1, 0, {
        id: "cluster",
        title: "Cluster",
        width: "110px",
        sort: (o: K8sObject) => clusterLabel(aliases, (o as any).__ctx ?? "").toLowerCase(),
        render: (o: K8sObject) => (
          <span className="truncate text-[12px] font-medium" style={{ color: clusterColor(aliases, (o as any).__ctx ?? "") }}>
            {clusterLabel(aliases, (o as any).__ctx ?? "")}
          </span>
        ),
      });
    }
    return c;
  }, [res, multiCluster, aliases]);

  const rowKeyOf = (o: K8sObject) => `${(o as any).__ctx ?? ""}/${o.metadata.uid}`;

  const filtered = useMemo(() => {
    let arr = items;
    if (isActive(query)) arr = arr.filter((o) => matchQuery(query, rowFieldsOf(o)));
    if (early.active) {
      const loaded = new Set(items.map(rowKeyOf));
      return [...arr, ...early.rows.filter((o) => !loaded.has(rowKeyOf(o)) && matchByName(query, o))]
        .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name) || ((a as any).__ctx ?? "").localeCompare((b as any).__ctx ?? ""));
    }
    const col = cols.find((c) => c.id === sortBy?.id);
    if (col?.sort && sortBy) {
      arr = arr
        .map((o) => [col.sort!(o, metricsRef.current), o] as const)
        .sort(([va, a], [vb, b]) => (va < vb ? -1 : va > vb ? 1 : 0) * sortBy.dir || a.metadata.name.localeCompare(b.metadata.name))
        .map(([, o]) => o);
    } else if (res.key === "events") {
      arr = [...arr].sort((a, b) => eventLastSeenMs(b) - eventLastSeenMs(a));
    } else {
      arr = [...arr].sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
    }
    return arr;
  }, [items, query, sortBy, res, cols, metricsTick, early]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 20,
  });

  const menu = useContextMenu();
  const [menuObj, setMenuObj] = useState<K8sObject | null>(null);

  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const lastClickIdx = useRef<number | null>(null);

  const byKey = useMemo(() => {
    const m = new Map<string, K8sObject>();
    for (const o of items) m.set(rowKeyOf(o), o);
    return m;
  }, [items]);

  useEffect(() => {
    setChecked((prev) => {
      const next = pruneSelection(prev, new Set(byKey.keys()));
      return next.size === prev.size ? prev : next;
    });
  }, [byKey]);

  useEffect(() => {
    setChecked(new Set());
    lastClickIdx.current = null;
  }, [res.key]);

  const filteredKeys = useMemo(() => filtered.filter((o) => !isEarly(o)).map(rowKeyOf), [filtered]);
  const selectedInView = filteredKeys.filter((k) => checked.has(k)).length;
  const allShownSelected = filteredKeys.length > 0 && selectedInView === filteredKeys.length;
  const someShownSelected = selectedInView > 0 && !allShownSelected;

  const toggleAllShown = () => setChecked((prev) => selToggleAll(prev, filteredKeys));

  const toggleRow = (idx: number, shift: boolean) => {
    setChecked((prev) => selToggleRow(prev, filteredKeys, idx, lastClickIdx.current, shift));
    lastClickIdx.current = idx;
  };

  const clearSelection = () => {
    setChecked(new Set());
    lastClickIdx.current = null;
  };

  const selectedObjs = () => resolveSelected(checked, byKey);

  const labelOf = (o: K8sObject) =>
    `${multiCluster ? clusterLabel(aliases, (o as any).__ctx ?? "") + " · " : ""}${
      o.metadata.namespace ? o.metadata.namespace + "/" : ""
    }${o.metadata.name}`;

  const bulkDelete = async () => {
    if (preparingDelete) return;
    const objs = selectedObjs();
    if (objs.length === 0) return;
    const kind = res.gvp.kind;
    let details = objs.map(labelOf);
    if (kind === "PersistentVolumeClaim" || kind === "PersistentVolume") {
      setPreparingDelete(true);
      try {
        const podLists = new Map<string, Promise<K8sObject[]>>();
        const results = await settleLimited(objs, (obj) => storageDeleteSummary(refOf(obj, res, active[0]), podLists), 3);
        const failed = results.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
        details = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
      } catch (error) { toast("err", "Не удалось подготовить delete", String(error)); return; }
      finally { setPreparingDelete(false); }
    }
    const impactRefs = objs.map((obj) => refOf(obj, res, active[0])).filter(supportsDeleteImpact);
    useDialogs.getState().setConfirm({
      title: `Delete ${kind} (${objs.length})`,
      confirmLabel: "Delete",
      message: `Выполнить delete для выбранных ${kind} (${objs.length})? Действие необратимо. Controller в Kubernetes также может удалить зависимые ресурсы и связанное хранилище.`,
      danger: true,
      items: details,
      impact: impactRefs.length ? (signal) => scanDeleteImpact(impactRefs, signal) : undefined,
      run: async () => {
        const results = await settleLimited(objs, (o) => {
            const r = refOf(o, res, active[0]);
            if (!r.uid) throw new Error("У ресурса нет UID. Обновите список перед delete.");
            return api.delete(r.ctx, r.gvp, r.name, r.ns, r.uid);
          });
        const failed = results
          .map((r, i) =>
            r.status === "rejected"
              ? { obj: objs[i], reason: String((r as PromiseRejectedResult).reason?.message ?? r) }
              : null,
          )
          .filter(Boolean) as { obj: K8sObject; reason: string }[];
        if (failed.length) {
          setChecked(new Set(failed.map((f) => rowKeyOf(f.obj))));
          toast(
            "err",
            `Delete выполнен для ${objs.length - failed.length} из ${objs.length}`,
            failed.map((f) => `${labelOf(f.obj)}: ${f.reason}`).join("\n"),
          );
        } else {
          clearSelection();
          toast("ok", `Delete выполнен: ${kind} (${objs.length})`);
        }
      },
    });
  };

  const bulkRestart = () => {
    const objs = selectedObjs();
    if (objs.length === 0) return;
    const kind = res.gvp.kind;
    useDialogs.getState().setConfirm({
      title: `Restart ${kind} (${objs.length})`,
      confirmLabel: "Restart",
      message: `Выполнить rollout restart только для этих ${kind} (${objs.length})?`,
      items: objs.map(labelOf),
      run: async () => {
        const results = await settleLimited(objs, (o) => {
            const r = refOf(o, res, active[0]);
            return api.restart(r.ctx, r.gvp, r.name, r.ns!, r.uid);
          });
        const failed = results
          .map((r, i) => (r.status === "rejected" ? `${labelOf(objs[i])}: ${String((r as PromiseRejectedResult).reason?.message ?? r)}` : null))
          .filter(Boolean) as string[];
        clearSelection();
        if (failed.length) toast("err", `Rollout restart запущен для ${objs.length - failed.length} из ${objs.length}`, failed.join("\n"));
        else toast("ok", `Rollout restart запущен: ${kind} (${objs.length})`);
      },
    });
  };

  const bulkScheduling = (cordoned: boolean) => {
    const objs = selectedObjs().filter((o) => !!o.spec?.unschedulable === cordoned);
    if (objs.length === 0) return;
    const label = cordoned ? "Uncordon" : "Cordon";
    useDialogs.getState().setConfirm({
      title: `${label} Node (${objs.length})`,
      confirmLabel: label,
      message: cordoned
        ? `Выполнить uncordon только для этих Node (${objs.length})? На них снова можно будет планировать новые Pod.`
        : `Выполнить cordon только для этих Node (${objs.length})? Новые Pod не будут на них планироваться, запущенные Pod продолжат работу.`,
      items: objs.map(labelOf),
      run: async () => {
        const results = await setNodesScheduling(objs.map((o) => ({ ref: refOf(o, res, active[0]), cordoned })));
        const failed = results
          .map((r, i) => (r.status === "rejected" ? { key: rowKeyOf(objs[i]), line: `${labelOf(objs[i])}: ${String((r as PromiseRejectedResult).reason?.message ?? r.reason)}` } : null))
          .filter(Boolean) as { key: string; line: string }[];
        if (failed.length) {
          setChecked(new Set(failed.map((f) => f.key)));
          toast("err", `${label} выполнен для ${objs.length - failed.length} из ${objs.length} Node`, failed.map((f) => f.line).join("\n"));
        } else {
          clearSelection();
          toast("ok", `${label} выполнен: Node (${objs.length})`);
        }
      },
    });
  };
  const bulkDrain = () => {
    const nodes = selectedObjs();
    if (nodes.length === 0) return;
    openNodeDrainBatch(nodes.map((o) => {
      const r = refOf(o, res, active[0]);
      return { ctx: r.ctx, node: o.metadata.name, uid: o.metadata.uid };
    }));
  };

  useEffect(() => {
    if (!visible) return;
    const h = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || (window.getSelection()?.toString() ?? "")) return;
      if (e.target instanceof Element && e.target.closest("input, textarea, button, a, select, summary, [contenteditable], .cm-editor, .xterm, [data-detail-drawer]")) return;
      if (document.querySelector("[data-modal-open]")) return;
      const idx = filtered.findIndex((o) => rowKeyOf(o) === selected);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = e.key === "ArrowDown" ? Math.min(filtered.length - 1, idx + 1) : Math.max(0, idx - 1);
        const obj = filtered[next];
        if (obj) {
          setSelected(rowKeyOf(obj));
          virt.scrollToIndex(next);
        }
      } else if (e.key === "Enter" && idx >= 0) {
        openDetail(filtered[idx], res);
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [visible, filtered, selected, res, virt]);

  const savedWidths = useApp((s) => s.columnWidths[res.key]);
  const setColumnWidth = useApp((s) => s.setColumnWidth);
  const resetColumnWidths = useApp((s) => s.resetColumnWidths);
  const [dragW, setDragW] = useState<{ id: string; px: number } | null>(null);
  const headRef = useRef<HTMLDivElement>(null);

  const widthOf = (id: string): number | undefined =>
    dragW?.id === id ? dragW.px : savedWidths?.[id];

  const MIN_COL = 56;
  const startResize = (e: React.MouseEvent, colId: string) => {
    e.preventDefault();
    e.stopPropagation();
    const cell = headRef.current?.querySelector<HTMLElement>(`[data-col="${colId}"]`);
    const startW = widthOf(colId) ?? cell?.getBoundingClientRect().width ?? 100;
    const startX = e.clientX;
    const move = (ev: MouseEvent) =>
      setDragW({ id: colId, px: Math.max(MIN_COL, startW + ev.clientX - startX) });
    const up = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setColumnWidth(res.key, colId, Math.max(MIN_COL, startW + ev.clientX - startX));
      setDragW(null);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const gridTemplate =
    "28px " +
    cols
      .map((c) => {
        const w = widthOf(c.id);
        if (w) return `${w}px`;
        return c.grow ? "minmax(180px, 1fr)" : `minmax(${c.width ?? "100px"}, ${c.width ?? "100px"})`;
      })
      .join(" ");

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="flex min-h-[42px] shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-4 py-1.5">
        <h1 className="max-w-full shrink-0 truncate text-[14.5px] font-semibold" title={res.title}>{res.title}</h1>
        <span className="shrink-0 text-[12px] text-[var(--text-3)] tabular-nums">
          {filterActive ? (
            early.active ? (
              <span className="text-[var(--text-2)]" title="Найдено по имени; полный список ещё загружается">{filtered.length}</span>
            ) : (
              <>
                <span className="text-[var(--text-2)]">{filtered.length}</span> из {items.length}
              </>
            )
          ) : (
            filtered.length
          )}
        </span>
        <FilterButton
          res={res}
          items={items}
          rowFieldsOf={rowFieldsOf}
          allNamespaces={allNamespaces}
          visible={visible}
        />
        <div className="flex-1" />
        <button
          disabled={!selected}
          title={selected ? "Показать граф связей" : "Выберите ресурс, чтобы построить граф"}
          onClick={() => {
            const o = filtered.find((x) => rowKeyOf(x) === selected);
            if (o) useApp.getState().openGraph(refOfObj(o, res));
          }}
          className={clsx(
            "flex shrink-0 items-center gap-1.5 rounded-md px-2 h-[24px] text-[11.5px] border transition-colors",
            selected
              ? "border-[var(--border)] text-[var(--text-2)] hover:text-[var(--text)] hover:bg-[var(--bg-raised)]"
              : "border-[var(--border-subtle)] text-[var(--text-3)] opacity-50 cursor-default",
          )}
        >
          <Waypoints size={12.5} />
          Граф
        </button>
        {savedWidths && Object.keys(savedWidths).length > 0 && (
          <button
            onClick={() => resetColumnWidths(res.key)}
            title="Вернуть ширину колонок по умолчанию"
            className="shrink-0 rounded-md px-2 h-[24px] text-[11.5px] text-[var(--text-3)] hover:text-[var(--text)] hover:bg-[var(--bg-raised)]"
          >
            Сбросить ширину
          </button>
        )}
        {errors.length > 0 && <Btn onClick={() => active.forEach((ctx) => pool.restart(ctx))}>Переподключиться</Btn>}
        {errors.map((e, index) => (
          <span key={`${e.ctx}:${index}`} className="text-[11.5px] text-[var(--red)] truncate" title={e.error}>
            {e.ctx}: {e.error}
          </span>
        ))}
        <span
          role="status"
          aria-live="polite"
          aria-label={`${listStatusLabel}. ${listStatusDescription}`}
          title={listStatusDescription}
          className={clsx(
            "ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full border border-current/20 px-2 py-1 text-[11px] font-medium",
            listStatus === "Live" ? "text-[var(--green)]" : listStatus === "Error" ? "text-[var(--red)]" : "text-amber-500",
          )}
        >
          <span aria-hidden="true" className={clsx("h-1.5 w-1.5 rounded-full bg-current", listStatus === "Updating" && "motion-safe:animate-pulse")} />
          {listStatusLabel}
        </span>
      </div>

      {query.pattern?.error && <div id={`list-regexp-error-${res.key}`} role="alert" className="shrink-0 px-4 pb-2 text-[12px] text-[var(--red)]">{query.pattern.error}</div>}
      <div className="min-h-0 flex-1 overflow-auto px-2" ref={scrollRef}>
        <div style={{ minWidth: "fit-content" }}>
          <div
            ref={headRef}
            className="grid sticky top-0 z-10 bg-[var(--bg-content)] border-b border-[var(--border)] px-2"
            style={{ gridTemplateColumns: gridTemplate }}
          >
            <div className="flex items-center justify-center h-[30px]">
              <input
                type="checkbox"
                aria-label="Выбрать все показанные"
                title={allShownSelected ? "Снять выбор с показанных" : "Выбрать все показанные"}
                className="cursor-pointer accent-[var(--accent)]"
                checked={allShownSelected}
                ref={(el) => {
                  if (el) el.indeterminate = someShownSelected;
                }}
                onChange={toggleAllShown}
                disabled={filteredKeys.length === 0}
              />
            </div>
            {cols.map((c, i) => (
              <div key={c.id} data-col={c.id} className="relative min-w-0">
                <button
                  disabled={!c.sort}
                  onClick={() =>
                    setSortBy((s) => (s?.id === c.id ? (s.dir === 1 ? { id: c.id, dir: -1 } : null) : { id: c.id, dir: 1 }))
                  }
                  className={clsx(
                    "flex w-full items-center gap-1 h-[30px] px-2 text-[11.5px] font-semibold text-[var(--text-2)] uppercase tracking-wide text-left",
                    c.sort && "hover:text-[var(--text-2)]",
                  )}
                >
                  <span className="truncate">{c.title}</span>
                  {sortBy?.id === c.id && (sortBy.dir === 1 ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                </button>
                {i < cols.length - 1 && (
                  <span
                    onMouseDown={(e) => startResize(e, c.id)}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      setColumnWidth(res.key, c.id, null);
                    }}
                    title="Перетащите, чтобы изменить ширину · двойной щелчок — сбросить"
                    className="absolute right-0 top-0 z-20 h-full w-[7px] translate-x-1/2 cursor-col-resize hover:bg-[var(--accent)]/40"
                  />
                )}
              </div>
            ))}
          </div>

          {!ready && errors.length === 0 && !early.active && active.length > 0 && (
            <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-4 py-2 text-[12px] text-[var(--text-2)]">
              <Spinner size={12} />
              Список загружается. Чтобы не ждать, введите имя в поиске: Kaptan найдёт его по именам.
            </div>
          )}
          {early.active && <EarlySearchNote early={early} matches={filtered.length} />}

          {ready && filtered.length === 0 && (
            <Empty
              icon={filterActive ? <ListFilter size={28} strokeWidth={1.5} /> : <Boxes size={28} strokeWidth={1.5} />}
              title={
                query.pattern?.error ? "Некорректное регулярное выражение" : deadTerm
                  ? `"${serializeTerm(deadTerm)}" не применим к ${res.title}`
                  : filterActive
                    ? "Под фильтры ничего не подходит"
                    : `Ресурсы ${res.title} не найдены`
              }
              hint={
                query.pattern?.error ? "Исправьте выражение или выключите .*, чтобы искать буквально." : deadTerm
                  ? `У строк ${res.gvp.kind} нет поля ${canonKey(deadTerm.key)}, поэтому фильтр скрывает все строки.`
                  : filterActive
                    ? "Уберите фильтр, чтобы расширить поиск."
                    : undefined
              }
              action={
                filterActive ? (
                  <Btn
                    onClick={() => {
                      useApp.getState().setSearch("");
                      useApp.getState().setNamespaces([]);
                    }}
                  >
                    Сбросить фильтры
                  </Btn>
                ) : undefined
              }
            />
          )}

          <div style={{ height: virt.getTotalSize(), position: "relative" }}>
            {virt.getVirtualItems().map((row) => {
              const o = filtered[row.index];
              const rowKey = rowKeyOf(o);
              const nameOnly = isEarly(o);
              return (
                <div
                  key={rowKey}
                  data-detail-keep-open
                  data-selected={selected === rowKey}
                  onClick={() => {
                    setSelected(rowKey);
                    openDetail(o, res);
                  }}
                  onDoubleClick={() => useApp.getState().pinObject(objSessionId(refOfObj(o, res)))}
                  onContextMenu={(e) => {
                    if (hasSelectionInside(e.currentTarget) || (e.target instanceof Element && e.target.closest("a, button"))) return;
                    setSelected(rowKey);
                    setMenuObj(o);
                    menu.open(e);
                  }}
                  className={clsx(
                    "grid absolute left-0 right-0 items-center rounded-md px-2 cursor-default",
                    checked.has(rowKey)
                      ? "bg-[var(--accent-soft)]"
                      : selected === rowKey
                        ? "bg-[var(--accent-soft)]"
                        : "hover:bg-[var(--bg-raised)]",
                  )}
                  style={{ gridTemplateColumns: gridTemplate, transform: `translateY(${row.start}px)`, height: 32 }}
                >
                  <div
                    className="flex items-center justify-center h-full"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleRow(row.index, (e as any).shiftKey);
                    }}
                  >
                    <input
                      type="checkbox"
                      aria-label={`Выбрать ${o.metadata.name}`}
                      className="cursor-pointer accent-[var(--accent)]"
                      checked={checked.has(rowKey)}
                      readOnly
                      tabIndex={-1}
                      disabled={nameOnly}
                      title={nameOnly ? "Дождитесь загрузки списка" : undefined}
                    />
                  </div>
                  {cols.map((c) => (
                    <div
                      key={c.id}
                      className={clsx(
                        "px-2 truncate text-[12.5px] flex items-center min-h-0",
                        c.id === "name" && "select-none",
                      )}
                    >
                      {nameOnly && !NAME_ONLY_COLS.has(c.id) ? (
                        <span className="text-[var(--text-3)]">—</span>
                      ) : (
                        c.render(o, renderExtra)
                      )}
                      {c.id === "name" && query.free.length > 0 && (
                        <SearchMatchReason fields={freeMatchFields(query, nameOnly ? nameOnlyFields(o) : rowFieldsOf(o))} />
                      )}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {checked.size > 0 && (
        <div className="shrink-0 flex items-center gap-3 border-t border-[var(--border)] bg-[var(--bg-content)] px-4 h-[46px]">
          <button
            onClick={clearSelection}
            title="Снять выбор" aria-label="Снять выбор"
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
          >
            <X size={14} />
          </button>
          <span className="min-w-0 truncate text-[12.5px] font-medium">
            Выбрано: {checked.size}
            {selectedInView < checked.size && (
              <span className="text-[var(--text-3)] font-normal"> (показано: {selectedInView}, скрыто фильтром: {checked.size - selectedInView})</span>
            )}
          </span>
          <div className="flex-1" />
          <button
            disabled={checked.size < 2 || checked.size > 3}
            title={
              checked.size < 2
                ? "Выберите 2 или 3 ресурса для сравнения"
                : checked.size > 3
                  ? "Сравнивать можно не больше 3 ресурсов"
                  : `Сравнить ресурсы: ${checked.size}`
            }
            onClick={() => {
              const refs = selectedObjs().map((o) => refOfObj(o, res));
              if (refs.length >= 2 && refs.length <= 3) navigate({ type: "compare", refs });
            }}
            className="flex items-center gap-1.5 rounded-md px-2.5 h-[28px] text-[12px] border border-[var(--border)] text-[var(--text-2)] hover:text-[var(--text)] hover:bg-[var(--bg-raised)] disabled:opacity-40 disabled:pointer-events-none"
          >
            <KubernetesIcon size={13} />
            Сравнить
          </button>
          {RESTARTABLE.has(res.gvp.kind) && (
            <BulkButton icon={<RefreshCw size={13} />} onClick={bulkRestart}>
              Restart
            </BulkButton>
          )}
          {res.gvp.kind === "Node" && (() => {
            const nodes = selectedObjs();
            const toCordon = nodes.filter((o) => !o.spec?.unschedulable).length;
            const toUncordon = nodes.length - toCordon;
            return (
              <>
                <BulkButton
                  icon={<Pause size={13} />}
                  disabled={toCordon === 0}
                  title={toCordon === 0 ? "Все выбранные Node уже в состоянии cordon" : undefined}
                  onClick={() => bulkScheduling(false)}
                >
                  Cordon {toCordon}
                </BulkButton>
                <BulkButton
                  icon={<Play size={13} />}
                  disabled={toUncordon === 0}
                  title={toUncordon === 0 ? "Среди выбранных Node нет узлов в состоянии cordon" : undefined}
                  onClick={() => bulkScheduling(true)}
                >
                  Uncordon {toUncordon}
                </BulkButton>
                <BulkButton icon={<Zap size={13} />} onClick={bulkDrain}>
                  Drain {nodes.length}
                </BulkButton>
              </>
            );
          })()}
          <button
            onClick={bulkDelete}
            disabled={preparingDelete}
            className="flex items-center gap-1.5 rounded-md px-2.5 h-[28px] text-[12px] bg-[var(--red)] text-white hover:opacity-90"
          >
            <Trash2 size={13} />
            {preparingDelete ? "Проверяем хранилище…" : `Delete ${checked.size}`}
          </button>
        </div>
      )}

      <ContextMenu pos={menu.pos} onClose={menu.close}>
        {menuObj && <RowActions obj={menuObj} res={res} limited={isEarly(menuObj)} />}
      </ContextMenu>
    </div>
  );
}

function refOfObj(o: K8sObject, res: ResDef): ObjRef {
  return refOf(o, res, useApp.getState().active[0]);
}

function BulkButton({ icon, title, disabled, onClick, children }: { icon: ReactNode; title?: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className="flex items-center gap-1.5 rounded-md px-2.5 h-[28px] text-[12px] border border-[var(--border)] text-[var(--text-2)] hover:text-[var(--text)] hover:bg-[var(--bg-raised)] disabled:opacity-40 disabled:pointer-events-none whitespace-nowrap"
    >
      {icon}
      {children}
    </button>
  );
}

export function openDetail(o: K8sObject, res: ResDef, tab?: string) {
  useApp.getState().openObject(refOfObj(o, res), tab);
}

export function openFullPage(o: K8sObject, res: ResDef) {
  useApp.getState().closeObject(objSessionId(refOfObj(o, res)));
  navigate({ type: "detail", ref: refOfObj(o, res) });
}

function SearchMatchReason({ fields }: { fields: ReturnType<typeof freeMatchFields> }) {
  const other = fields.filter((field) => field.label !== "Имя");
  if (!other.length) return null;
  const labels = [...new Set(other.map((field) => field.label))];
  return <span title={other.map((field) => `${field.label}: ${field.value}`).join("\n")} className="ml-2 shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">↳ {labels.slice(0, 2).join(", ")}{labels.length > 2 ? ` +${labels.length - 2}` : ""}</span>;
}

function EarlySearchNote({ early, matches }: { early: EarlySearch; matches: number }) {
  const read = plural(early.read, "объект", "объекта", "объектов");
  const found = plural(matches, "совпадение", "совпадения", "совпадений");
  const unread = early.failed.length
    ? ` Не удалось прочитать имена из ${early.failed.length > 1 ? `кластеров ${early.failed.join(", ")}` : `кластера ${early.failed[0]}`}.`
    : "";
  const text = early.checking
    ? `Поиск по имени, пока список загружается: проверено ${read}, ${found}.`
    : early.read === 0
      ? `По имени найти не удалось.${unread}`
      : matches > 0
        ? `По имени найдено: ${found} — проверены все ${read}. Остальные колонки появятся, когда список загрузится.${unread}`
        : `По имени ничего не найдено: проверены все ${read}. Список ещё загружается.${unread}`;
  return (
    <div role="status" className="flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--blue-soft)] px-4 py-1.5 text-[12px] text-[var(--blue)]">
      {early.checking ? <Spinner size={12} /> : <Search size={12} />}
      <span>{text}</span>
    </div>
  );
}
