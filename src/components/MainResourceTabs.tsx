import { useMemo, type ReactNode } from "react";
import { ListFilter } from "lucide-react";
import { resolveRes } from "../data/registry";
import { navigate, useApp } from "../store/app";
import { TabStrip, type TabItem } from "../ui/TabStrip";
import { ResourceListPage } from "./ResourceList";

export function MainResourceTabs({ children }: { children?: ReactNode }) {
  const sessions = useApp((state) => state.resourceTabs);
  const view = useApp((state) => state.view);
  const activeRes = view.type === "list" ? view.res : null;

  const tabs: TabItem[] = useMemo(
    () =>
      sessions.map((session) => {
        const label = resolveRes(session.res)?.title ?? session.res;
        const hasSavedFilters = session.pinned && (!!session.search?.trim() || (session.namespaces?.length ?? 0) > 0);
        return {
          id: session.res,
          label,
          title: session.pinned
            ? `${label}${hasSavedFilters ? " · фильтры сохранены" : ""}`
            : `${label} · временная вкладка: двойной клик или булавка закрепят её`,
          icon: hasSavedFilters ? <ListFilter size={10.5} /> : undefined,
          provisional: !session.pinned,
          pinned: session.pinned,
        };
      }),
    [sessions],
  );

  return (
    <>
      {tabs.length > 0 && (
        <TabStrip
          tabs={tabs}
          activeIds={[activeRes]}
          onSelect={(res) => navigate({ type: "list", res })}
          onClose={(res) => useApp.getState().closeResourceTab(res)}
          onDoubleClick={(res) => useApp.getState().pinResourceTab(res)}
          onPin={(res) => useApp.getState().pinResourceTab(res)}
        />
      )}
      <div className="relative min-h-0 flex-1">
        {sessions.map((session) => {
          const active = activeRes === session.res;
          return (
            <div
              key={session.res}
              aria-hidden={!active}
              style={{
                position: "absolute",
                inset: 0,
                visibility: active ? "visible" : "hidden",
                pointerEvents: active ? "auto" : "none",
              }}
            >
              <ResourceListPage resKey={session.res} visible={active} />
            </div>
          );
        })}
        {!activeRes && <div className="absolute inset-0">{children}</div>}
      </div>
    </>
  );
}
