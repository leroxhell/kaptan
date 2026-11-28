import { useMemo, useState } from "react";
import { PanelTitle } from "../../ui/panel";
import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef } from "react";
import { Link2, RefreshCw } from "lucide-react";
import { scanReferences } from "../../lib/references";
import { useApp, type ObjRef } from "../../store/app";
import { Btn, Spinner, inputCls } from "../../ui/prims";

export function UsedByTab({ objRef, active }: { objRef: ObjRef; active: boolean }) {
  const [filter, setFilter] = useState("");
  const q = useQuery({
    queryKey: ["used-by", objRef.ctx, objRef.gvp.group, objRef.gvp.kind, objRef.ns, objRef.name],
    queryFn: ({ signal }) => scanReferences(objRef, signal), enabled: active,
    retry: false, staleTime: 30_000, gcTime: 60_000, refetchOnWindowFocus: false,
  });
  const shown = useMemo(() => (q.data?.consumers ?? []).filter(({ ref, usages }) =>
    `${ref.gvp.kind} ${ref.name} ${usages.join(" ")}`.toLowerCase().includes(filter.toLowerCase())), [q.data, filter]);
  const scroll = useRef<HTMLDivElement>(null);
  const rows = useVirtualizer({ count: shown.length, getScrollElement: () => scroll.current, estimateSize: () => 78, overscan: 5 });
  return <div className="flex h-full min-h-0 flex-col px-5 py-4">
    <div className="flex items-center justify-between gap-2">
      <div><PanelTitle as="h2" icon={Link2}>Используется в</PanelTitle><p className="text-[11px] text-[var(--text-3)]">{objRef.ctx} · namespace {objRef.ns}</p></div>
      <Btn disabled={q.isFetching || !active} onClick={() => void q.refetch()}><RefreshCw size={12} />Обновить</Btn>
    </div>
    <p className="my-3 text-[12px] text-[var(--text-2)]">Прямые ссылки в Pod, шаблонах workloads и поддерживаемых ресурсах. Шаблоны и созданные из них Pod показаны отдельно. Произвольные CRD и обращения из кода приложения не проверяются.</p>
    {q.isFetching && <div className="mb-2 flex items-center gap-2 text-[12px]"><Spinner size={12} />Поиск ссылок…</div>}
    {q.error && <p role="alert" className="mb-2 text-[12px] text-[var(--red)]">Не удалось обновить: {q.error.message}</p>}
    {!!q.data?.errors.length && <div role="alert" className="mb-3 rounded-lg bg-[var(--yellow-soft)] p-3 text-[12px] text-[var(--yellow)]"><b>Неполная проверка</b><p>Часть ресурсов недоступна. Отсутствие ссылок в результатах не означает, что ресурс не используется.</p>{q.data.errors.map((error) => <p key={error} className="mt-1 break-words">{error}</p>)}</div>}
    {q.data && <div className="mb-2 text-[11px] text-[var(--text-3)]">Найдено ресурсов: {q.data.consumers.length} · Проверено типов: {q.data.checked.length} · Снимок {new Date(q.data.at).toLocaleTimeString()}</div>}
    <input aria-label="Фильтр потребителей" placeholder="Имя, тип ресурса или способ использования…" className={`${inputCls} mb-3`} value={filter} onChange={(event) => setFilter(event.target.value)} />
    {q.data && !shown.length && <p className="py-5 text-[12px] text-[var(--text-3)]">{filter ? "Нет совпадений с фильтром." : "Прямые ссылки в проверенных ресурсах не найдены. Это не подтверждение, что ресурс можно удалить."}</p>}
    <div ref={scroll} className="min-h-0 flex-1 overflow-auto" role="list" aria-label="Ресурсы-потребители">
      <div style={{ height: rows.getTotalSize(), position: "relative" }}>
        {rows.getVirtualItems().map((row) => { const item = shown[row.index]; return <div key={`${item.ref.gvp.kind}/${item.ref.name}`} data-index={row.index} ref={rows.measureElement} role="listitem" className="absolute left-0 top-0 w-full pb-2" style={{ transform: `translateY(${row.start}px)` }}>
          <div className="rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-3">
            <div className="flex items-center justify-between gap-2"><button className="min-w-0 truncate text-left text-[12px] font-semibold hover:text-[var(--accent)]" onClick={() => useApp.getState().openObject(item.ref)}>{item.ref.gvp.kind} · {item.ref.name}</button><div className="flex shrink-0 gap-1">{!["ServiceAccount", "Ingress", "ReplicationController"].includes(item.ref.gvp.kind) && <Btn onClick={() => useApp.getState().openObject(item.ref, "logs")}>Logs</Btn>}<Btn onClick={() => useApp.getState().openObject(item.ref, "yaml")}>YAML</Btn></div></div>
            <p className="mt-1 break-words text-[11px] text-[var(--text-2)]">{item.usages.join("; ")}</p>
          </div>
        </div>; })}
      </div>
    </div>
  </div>;
}
