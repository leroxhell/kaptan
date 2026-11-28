import { useMemo, useRef, useState } from "react";
import { MapPin } from "lucide-react";
import { PanelTitle } from "../../ui/panel";
import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { api } from "../../lib/api";
import { explainPlacement } from "../../lib/scheduling";
import { fmtBytes, fmtCpu } from "../../lib/format";
import { RES } from "../../data/registry";
import { useApp, type ObjRef } from "../../store/app";
import { Btn, Spinner, inputCls } from "../../ui/prims";

export function SchedulingPanel({ objRef, active }: { objRef: ObjRef; active: boolean }) {
  const [filter, setFilter] = useState("");
  const q = useQuery({
    queryKey: ["placement", objRef.ctx, objRef.ns, objRef.name, objRef.uid],
    enabled: false, retry: false, staleTime: Infinity, gcTime: 60_000, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const pod = await api.get(objRef.ctx, RES.pods.gvp, objRef.name, objRef.ns, false, signal);
      if (objRef.uid && pod.metadata.uid !== objRef.uid) throw new Error("Pod был пересоздан. Откройте актуальную карточку.");
      if (pod.spec?.nodeName || pod.status?.phase !== "Pending") return { pod, nodes: [], pods: null, errors: [], at: Date.now() };
      const [nodes, pods] = await Promise.allSettled([
        api.list(objRef.ctx, RES.nodes.gvp, { signal, maxItems: 10_000 }),
        api.list(objRef.ctx, RES.pods.gvp, { fields: "spec.nodeName!=", view: "scheduling", signal }),
      ]);
      signal.throwIfAborted();
      const errors: string[] = [];
      if (nodes.status === "rejected") errors.push(`Nodes: ${String(nodes.reason?.message ?? nodes.reason)}`);
      if (pods.status === "rejected") errors.push(`Pod всего кластера: ${String(pods.reason?.message ?? pods.reason)}`);
      return { pod, nodes: nodes.status === "fulfilled" ? nodes.value.items : [], pods: pods.status === "fulfilled" ? pods.value.items : null, errors, at: Date.now() };
    },
  });
  const report = useMemo(() => q.data ? explainPlacement(q.data.pod, q.data.nodes, q.data.pods) : null, [q.data]);
  const shown = report?.rows.filter((row) => `${row.node.metadata.name} ${row.reasons.join(" ")}`.toLowerCase().includes(filter.toLowerCase())) ?? [];
  const scroll = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({ count: shown.length, getScrollElement: () => scroll.current, estimateSize: () => 105, overscan: 4 });
  const assigned = q.data?.pod.spec?.nodeName;
  return <section className="mx-5 mt-4 rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-4">
    <div className="flex items-center justify-between gap-2"><PanelTitle as="h2" icon={MapPin}>Размещение по нодам</PanelTitle><Btn disabled={!active || q.isFetching} onClick={() => void q.refetch()}>{q.isFetching ? <Spinner size={12} /> : null}{q.data ? "Обновить разбор" : "Проверить ноды"}</Btn></div>
    <p className="mt-2 text-[12px] text-[var(--text-2)]">Проверка nodeSelector, required nodeAffinity, taints, cordon, CPU/memory requests и Pod-слотов. Запускается по запросу; для requests нужен доступ к Pod всех namespace этого контекста.</p>
    {q.error && <p role="alert" className="mt-3 text-[12px] text-[var(--red)]">Разбор не обновлён: {q.error.message}</p>}
    {q.data && <p className="mt-2 text-[11px] text-[var(--text-3)]">{objRef.ctx} · Снимок {new Date(q.data.at).toLocaleTimeString()} · Запрошено: CPU {fmtCpu(report!.requested.cpu)}, memory {fmtBytes(report!.requested.mem)}</p>}
    {assigned ? <p className="mt-3 text-[12px]">Pod уже назначен на ноду {assigned}. Причину Pending ищите в запуске контейнеров, volumes и Events.</p> : q.data?.pod.status?.phase && q.data.pod.status.phase !== "Pending" ? <p className="mt-3 text-[12px]">Pod больше не Pending: {q.data.pod.status.phase}.</p> : q.data && report && <>
      {q.data.errors.map((error) => <p key={error} role="alert" className="mt-2 break-words text-[12px] text-[var(--yellow)]">{error}</p>)}
      <div className="mt-3 text-[11px] text-[var(--text-3)]">{report.limitations.map((note) => <p key={note}>{note}</p>)}</div>
      <input aria-label="Фильтр нод для размещения" placeholder="Нода или причина…" value={filter} onChange={(event) => setFilter(event.target.value)} className={`${inputCls} my-3`} />
      {!report.rows.length && <p className="text-[12px]">{q.data.errors.some((error) => error.startsWith("Nodes:")) ? "Список нод недоступен — вывод о размещении невозможен." : "Ноды в полученном снимке не найдены."}</p>}
      {!!report.rows.length && !shown.length && <p className="text-[12px]">Нет совпадений с фильтром.</p>}
      <div ref={scroll} className="max-h-[420px] overflow-auto" style={{ height: shown.length ? Math.min(420, shown.length * 105) : 0 }} role="list" aria-label="Препятствия размещению по нодам">
        <div style={{ height: virtual.getTotalSize(), position: "relative" }}>{virtual.getVirtualItems().map((item) => { const row = shown[item.index]; return <div key={row.node.metadata.name} data-index={item.index} ref={virtual.measureElement} className="absolute left-0 top-0 w-full pb-2" style={{ transform: `translateY(${item.start}px)` }} role="listitem">
          <div className="rounded-md border border-[var(--panel-border)] p-3 text-[12px]">
            <button className="font-semibold hover:text-[var(--accent)]" onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.nodes.gvp, name: row.node.metadata.name, uid: row.node.metadata.uid })}>{row.node.metadata.name}</button>
            {row.reasons.map((reason) => <p key={reason} className="mt-1 break-words text-[var(--red)]">{reason}</p>)}
            {!row.reasons.length && <p className="mt-1 text-[var(--text-2)]">В проверенных условиях препятствий не найдено; размещение не гарантировано.</p>}
            {row.unknown.map((note) => <p key={note} className="mt-1 text-[var(--yellow)]">Не проверено / требует внимания: {note}</p>)}
          </div>
        </div>; })}</div>
      </div>
    </>}
  </section>;
}
