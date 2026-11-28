import { clsx } from "clsx";
import { RefreshCw, Waypoints, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { api, objectQueryKey, type GvpRef, type K8sObject } from "../lib/api";
import { buildGraph, GRAPH_KINDS, NODE_H, NODE_W, type Graph, type GraphNode } from "../lib/graph";
import { clusterColor, clusterLabel } from "../lib/format";
import { RES } from "../data/registry";
import { useApp, type ObjRef } from "../store/app";
import { Empty, Spinner } from "../ui/prims";

const KIND_COLOR: Record<string, string> = {
  HelmRelease: "#0ea5e9",
  Deployment: "#6366f1",
  ReplicaSet: "#818cf8",
  StatefulSet: "#8b5cf6",
  DaemonSet: "#a78bfa",
  Pod: "#34d399",
  Job: "#84cc16",
  CronJob: "#65a30d",
  Service: "#f59e0b",
  Ingress: "#fb923c",
  PersistentVolumeClaim: "#14b8a6",
  ConfigMap: "#94a3b8",
  Secret: "#f43f5e",
  HorizontalPodAutoscaler: "#22d3ee",
};
const color = (kind: string) => KIND_COLOR[kind] ?? "#9ca3af";

const TONE_COLOR: Record<string, string> = {
  green: "var(--green)",
  red: "var(--red)",
  yellow: "var(--yellow)",
  blue: "var(--blue)",
  gray: "var(--text-3)",
};

const PAD = 60;

export function GraphView({ target }: { target: ObjRef }) {
  const closeGraph = useApp((s) => s.closeGraph);
  const aliases = useApp((s) => s.clusterAliases);
  const ctx = target.ctx;

  const focusQuery = useQuery({
    queryKey: objectQueryKey(target.ctx, target.gvp, target.name, target.ns),
    queryFn: () => api.get(target.ctx, target.gvp, target.name, target.ns),
    staleTime: 15_000,
    retry: false,
  });
  const relatedQueries = useQueries({
    queries: GRAPH_KINDS.map((key) => {
      const gvp = RES[key].gvp;
      return {
        queryKey: ["graph-related", ctx, key, gvp.namespaced ? (target.ns ?? "all") : "cluster"],
        queryFn: () => api.list(ctx, gvp, { ns: gvp.namespaced ? (target.ns ?? undefined) : undefined }),
        staleTime: 30_000,
        retry: false,
      };
    }),
  });

  const kindData: Record<string, K8sObject[]> = {};
  const gvps: Record<string, GvpRef> = {};
  for (const [index, key] of GRAPH_KINDS.entries()) {
    const gvp = RES[key].gvp;
    kindData[key] = relatedQueries[index].data?.items ?? [];
    gvps[key] = gvp;
  }
  const allReady = focusQuery.isFetched && relatedQueries.every((query) => query.isFetched);
  const failed = (focusQuery.isError ? 1 : 0) + relatedQueries.filter((query) => query.isError).length;
  const refreshing = focusQuery.isFetching || relatedQueries.some((query) => query.isFetching);

  const isStandard = GRAPH_KINDS.some(
    (k) => RES[k].gvp.group === target.gvp.group && RES[k].gvp.plural === target.gvp.plural,
  );

  const focusObj = useMemo(() => {
    if (focusQuery.data) return focusQuery.data;
    const list = isStandard
      ? kindData[
          GRAPH_KINDS.find((k) => RES[k].gvp.group === target.gvp.group && RES[k].gvp.plural === target.gvp.plural)!
        ]
      : [];
    return list.find(
      (o) => o.metadata.name === target.name && (o.metadata.namespace ?? null) === (target.ns ?? null),
    );
  }, [focusQuery.data, isStandard, ...relatedQueries.map((query) => query.dataUpdatedAt), target]);

  if (focusObj && isStandard) {
    const focusKey = GRAPH_KINDS.find(
      (key) => RES[key].gvp.group === target.gvp.group && RES[key].gvp.plural === target.gvp.plural,
    );
    if (focusKey) {
      kindData[focusKey] = [
        focusObj,
        ...kindData[focusKey].filter(
          (item) =>
            item.metadata.name !== target.name ||
            (item.metadata.namespace ?? null) !== (target.ns ?? null),
        ),
      ];
    }
  }

  const graph: Graph | null = useMemo(() => {
    if (!focusObj) return null;
    return buildGraph(focusObj, target.gvp, kindData, gvps);
  }, [focusObj, ...relatedQueries.map((query) => query.dataUpdatedAt)]);

  const canvasRef = useRef<HTMLDivElement>(null);
  const [t, setT] = useState({ x: 0, y: 0, k: 1 });
  const drag = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const userMoved = useRef(false);

  const bounds = useMemo(() => {
    if (!graph || graph.nodes.length === 0) return { w: 1, h: 1 };
    return {
      w: Math.max(...graph.nodes.map((n) => n.x)) + NODE_W + PAD * 2,
      h: Math.max(...graph.nodes.map((n) => n.y)) + NODE_H + PAD * 2,
    };
  }, [graph]);

  const fit = () => {
    if (!canvasRef.current) return;
    const box = canvasRef.current.getBoundingClientRect();
    const k = Math.min(1, Math.min(box.width / bounds.w, box.height / bounds.h));
    setT({ x: (box.width - bounds.w * k) / 2, y: (box.height - bounds.h * k) / 2, k });
  };

  useEffect(() => {
    if (!graph || graph.nodes.length === 0 || userMoved.current) return;
    fit();
  }, [graph, bounds]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && closeGraph();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [closeGraph]);

  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    userMoved.current = true;
    const box = canvasRef.current!.getBoundingClientRect();
    const mx = e.clientX - box.left;
    const my = e.clientY - box.top;
    setT((prev) => {
      const k = Math.min(2.5, Math.max(0.12, prev.k * Math.exp(-e.deltaY * 0.0016)));
      return { k, x: mx - ((mx - prev.x) / prev.k) * k, y: my - ((my - prev.y) / prev.k) * k };
    });
  };

  const [hover, setHover] = useState<string | null>(null);
  const connected = useMemo(() => {
    if (!hover || !graph) return null;
    const s = new Set<string>([hover]);
    for (const e of graph.edges) {
      if (e.from === hover) s.add(e.to);
      if (e.to === hover) s.add(e.from);
    }
    return s;
  }, [hover, graph]);

  const open = (n: GraphNode) => {
    closeGraph();
    if (n.kind === "HelmRelease") {
      useApp.getState().openHelm({ ctx, ns: n.ns ?? "default", name: n.name });
    } else if (n.gvp) {
      useApp.getState().openObject({ ctx, gvp: n.gvp, name: n.name, ns: n.ns ?? null });
    }
  };

  const kindsPresent = useMemo(
    () => (graph ? [...new Set(graph.nodes.map((n) => n.kind))] : []),
    [graph],
  );

  const edgePaths = useMemo(() => {
    if (!graph) return [];
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    return graph.edges.map((e) => {
      const a = byId.get(e.from)!;
      const b = byId.get(e.to)!;
      const [from, to] = a.x <= b.x ? [a, b] : [b, a];
      const x1 = PAD + from.x + NODE_W;
      const y1 = PAD + from.y + NODE_H / 2;
      const x2 = PAD + to.x;
      const y2 = PAD + to.y + NODE_H / 2;
      const mid = Math.max(30, (x2 - x1) / 2);
      return { d: `M ${x1} ${y1} C ${x1 + mid} ${y1}, ${x2 - mid} ${y2}, ${x2} ${y2}`, from: e.from, to: e.to };
    });
  }, [graph]);

  return (
    <div className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-[2px]" data-modal-open onClick={closeGraph}>
      <div
        className="absolute inset-[3%] flex flex-col rounded-xl border border-[var(--border)] bg-[var(--bg-content)] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex h-[46px] shrink-0 items-center gap-2.5 border-b border-[var(--border-subtle)] px-4">
          <Waypoints size={15} className="text-[var(--accent)]" />
          <span className="text-[13.5px] font-semibold">
            {target.gvp.kind}
            <span className="text-[var(--text-2)] font-normal"> / {target.name}</span>
          </span>
          {target.ns && (
            <span className="rounded-md bg-[var(--bg-raised)] px-1.5 py-0.5 text-[11px] text-[var(--text-2)]">
              {target.ns}
            </span>
          )}
          <span className="text-[11.5px] font-medium" style={{ color: clusterColor(aliases, ctx) }}>
            {clusterLabel(aliases, ctx)}
          </span>
          <div className="flex-1" />
          {graph && (
            <span className="text-[11.5px] text-[var(--text-3)] tabular-nums">
              ресурсов: {graph.nodes.length} · связей: {graph.edges.length}
              {graph.truncated > 0 && ` · скрыто: ${graph.truncated}`}
            </span>
          )}
          {failed > 0 && (
            <span className="text-[11px] text-[var(--yellow)]" title="Часть связанных типов ресурсов прочитать не удалось">
              Неполный граф · недоступно: {failed}
            </span>
          )}
          <button
            disabled={refreshing}
            onClick={() => {
              void Promise.all([
                focusQuery.refetch(),
                ...relatedQueries.map((query) => query.refetch()),
              ]);
            }}
            title="Обновить данные графа"
            className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[11.5px] text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)] disabled:opacity-50"
          >
            <RefreshCw size={12} className={refreshing ? "animate-spin" : undefined} />
            Обновить
          </button>
          <button
            onClick={closeGraph}
            title="Закрыть"
            aria-label="Закрыть"
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
          >
            <X size={14} />
          </button>
        </div>

        <div
          ref={canvasRef}
          className="select-none relative flex-1 overflow-hidden cursor-grab active:cursor-grabbing bg-[var(--bg-sidebar)]"
          onWheel={onWheel}
          onDoubleClick={() => {
            userMoved.current = false;
            fit();
          }}
          onMouseDown={(e) => {
            drag.current = { x: e.clientX, y: e.clientY, tx: t.x, ty: t.y };
          }}
          onMouseMove={(e) => {
            if (!drag.current) return;
            userMoved.current = true;
            setT((p) => ({ ...p, x: drag.current!.tx + e.clientX - drag.current!.x, y: drag.current!.ty + e.clientY - drag.current!.y }));
          }}
          onMouseUp={() => (drag.current = null)}
          onMouseLeave={() => (drag.current = null)}
        >
          {!graph && (
            <div className="flex h-full items-center justify-center">
              {allReady ? (
                <Empty title="Ресурс не найден" hint="Возможно, он был удалён, пока открывался граф." />
              ) : (
                <Spinner />
              )}
            </div>
          )}

          {graph && (
            <div
              style={{ transform: `translate(${t.x}px, ${t.y}px) scale(${t.k})`, transformOrigin: "0 0" }}
              className="absolute left-0 top-0"
            >
              <svg width={bounds.w} height={bounds.h} className="absolute left-0 top-0 pointer-events-none">
                {edgePaths.map((e, i) => {
                  const hot = hover !== null && (e.from === hover || e.to === hover);
                  return (
                    <path
                      key={i}
                      d={e.d}
                      fill="none"
                      stroke={hot ? "var(--accent)" : "var(--border)"}
                      strokeWidth={hot ? 1.8 : 1.2}
                      opacity={connected && !hot ? 0.25 : 0.9}
                    />
                  );
                })}
              </svg>

              {graph.nodes.map((n) => {
                const dim = connected && !connected.has(n.id);
                return (
                  <div
                    key={n.id}
                    onMouseEnter={() => setHover(n.id)}
                    onMouseLeave={() => setHover(null)}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={() => open(n)}
                    title={`${n.kind} ${n.ns ? n.ns + "/" : ""}${n.name} — нажмите, чтобы открыть`}
                    className={clsx(
                      "selectable absolute flex cursor-pointer flex-col justify-center rounded-lg border bg-[var(--bg-raised)] px-2.5 transition-[opacity,border-color,box-shadow] duration-100",
                      n.focus
                        ? "border-[var(--accent)] shadow-[0_0_0_1.5px_var(--accent)]"
                        : "border-[var(--border)] hover:border-[var(--text-3)]",
                      dim && "opacity-30",
                    )}
                    style={{
                      left: PAD + n.x,
                      top: PAD + n.y,
                      width: NODE_W,
                      height: NODE_H,
                      borderLeftWidth: 3,
                      borderLeftColor: color(n.kind),
                    }}
                  >
                    <div className="flex items-center gap-1.5 leading-none">
                      <span className="text-[9.5px] font-semibold uppercase tracking-wide" style={{ color: color(n.kind) }}>
                        {n.kind === "HelmRelease" ? "Helm Release" : n.kind}
                      </span>
                      {n.tone && (
                        <span
                          className="h-[7px] w-[7px] rounded-full shrink-0"
                          style={{ background: TONE_COLOR[n.tone] }}
                        />
                      )}
                    </div>
                    <div className="truncate text-[12px] text-[var(--text)] leading-tight" title={n.name}>
                      {n.name}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {graph && (
            <div className="absolute bottom-2.5 left-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-[var(--bg-content)]/85 px-2.5 py-1.5 backdrop-blur border border-[var(--panel-border)]">
              {kindsPresent.map((k) => (
                <span key={k} className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-2)]">
                  <span className="h-[8px] w-[8px] rounded-[3px]" style={{ background: color(k) }} />
                  {k}
                </span>
              ))}
            </div>
          )}
          <div className="absolute bottom-2.5 right-3 text-[10.5px] text-[var(--text-3)]">
            Прокрутка — масштаб · перетаскивание — сдвиг · щелчок по узлу — открыть
          </div>
        </div>
      </div>
    </div>
  );
}
