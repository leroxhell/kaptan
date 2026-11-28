import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { ageOf } from "../../lib/format";
import type { ObjRef } from "../../store/app";
import { Empty, Pill, Spinner } from "../../ui/prims";
import { eventCount, eventLastSeen } from "../../lib/events";

export function EventsTab({ objRef, uid, active = true }: { objRef: ObjRef; uid?: string; active?: boolean }) {
  const q = useQuery({
    queryKey: [
      "events",
      objRef.ctx,
      objRef.gvp.group,
      objRef.gvp.version,
      objRef.gvp.plural,
      objRef.gvp.kind,
      objRef.ns ?? null,
      objRef.name,
      uid ?? null,
    ],
    queryFn: () => api.events(objRef.ctx, { ns: objRef.ns ?? undefined, name: objRef.name, uid }),
    enabled: !!uid && active,
    refetchInterval: active ? 10_000 : false,
  });

  if (!uid || q.isLoading)
    return (
      <div className="flex items-center justify-center h-40">
        <Spinner />
      </div>
    );

  if (q.error) return <Empty title="Events недоступны" hint={q.error.message} />;
  const items = q.data?.items ?? [];

  if (!items.length) return <Empty title="Events нет" hint="В большинстве кластеров Events хранятся около часа." />;

  return (
    <div className="h-full overflow-y-auto px-5 py-3">
      {q.data?.truncated && <div className="mb-3 text-[var(--yellow)] text-[12px]">История Events превышает лимит сканирования. Показана только часть.</div>}
      <div className="space-y-1.5">
        {items.map((e: any) => (
          <div key={e.metadata.uid} className="rounded-[10px] bg-[var(--panel-bg)] hairline px-3 py-2">
            <div className="flex items-center gap-2">
              <Pill tone={e.type === "Warning" ? "yellow" : "gray"}>{e.type}</Pill>
              <span className="font-medium text-[12.5px]">{e.reason}</span>
              {eventCount(e) > 1 && <span className="text-[11.5px] text-[var(--text-3)]">×{eventCount(e)}</span>}
              <span className="flex-1" />
              <span className="text-[11.5px] text-[var(--text-3)] tabular-nums">
                {ageOf(eventLastSeen(e))} назад
              </span>
            </div>
            <div className="mt-1 text-[12.5px] text-[var(--text-2)] selectable">{e.message}</div>
            {e.source?.component && (
              <div className="mt-0.5 text-[11px] text-[var(--text-3)]">
                {e.source.component}
                {e.source.host ? ` на ${e.source.host}` : ""}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
