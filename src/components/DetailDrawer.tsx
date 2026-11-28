import { AlertTriangle, Maximize2, PanelRightClose, PanelRightOpen, Pin, X } from "lucide-react";
import { skipToken, useQueries, useQueryClient, type UseQueryOptions } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { HelmReleaseDetail } from "../lib/api";
import { navigate, useApp, type HelmRef, type ObjSession } from "../store/app";
import { draftKey, useDrafts } from "../store/drafts";
import { closeCard } from "./actions";
import { toneForStatus } from "../lib/podstatus";
import { pool } from "../data/watch";
import { statusKeyOf } from "../data/rowfields";
import { RES } from "../data/registry";
import { helmDetailKey } from "../lib/helm";
import { Btn, IconBtn, Spinner } from "../ui/prims";
import { Guard } from "./Guard";
import { TabStrip, type TabItem } from "../ui/TabStrip";
import { KubernetesIcon } from "../ui/KubernetesIcon";
import { kindShortName } from "../lib/resourceIdentity";

const DetailPage = lazy(() => import("./detail/DetailPage").then((m) => ({ default: m.DetailPage })));
const HelmDetailPage = lazy(() => import("./HelmPage").then((m) => ({ default: m.HelmDetailPage })));

function CardFallback({ error, session, retry }: { error: Error; session: ObjSession; retry: () => void }) {
  const client = useQueryClient();
  const key = session.ref ? draftKey(session.ref) : null;
  const draft = useDrafts((s) => (key ? !!s.drafts[key] : false));
  const [loading, setLoading] = useState(false);
  const showAgain = async () => {
    const ctx = session.ref?.ctx ?? session.helm?.ctx;
    setLoading(true);
    try {
      await client.refetchQueries({ predicate: (query) => query.queryKey.includes(ctx) });
      retry();
    } finally {
      setLoading(false);
    }
  };
  const discard = () => { if (key) useDrafts.getState().set(key, null); };
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <AlertTriangle size={24} className="text-[var(--red)]" />
      <div className="text-[13.5px] font-semibold">Эту карточку не удалось показать</div>
      <pre className="max-w-lg overflow-auto rounded-md bg-[var(--bg-raised)] px-3 py-2 text-left text-[11px] text-[var(--text-3)]">{error.message}</pre>
      <div className="text-[12px] text-[var(--text-2)]">Кластер не затронут. Остальное приложение работает.</div>
      <div className="flex items-center gap-2">
        <Btn onClick={() => void showAgain()} disabled={loading} title="Заново запросить ресурс и показать карточку">
          {loading && <Spinner size={11} />}
          Показать снова
        </Btn>
        {draft && <Btn onClick={() => { discard(); void showAgain(); }} disabled={loading}>Отменить изменения</Btn>}
        <Btn variant={draft ? "danger" : "default"} onClick={() => { discard(); useApp.getState().closeObject(session.id); }}>
          {draft ? "Удалить изменения и закрыть" : "Закрыть карточку"}
        </Btn>
      </div>
    </div>
  );
}

const MIN_W = 460;
const MAX_FRAC = 0.9;
const MIN_LIST_W = 280;

const TONE_VAR: Record<string, string> = {
  green: "var(--green)",
  red: "var(--red)",
  yellow: "var(--yellow)",
  blue: "var(--blue)",
  gray: "var(--text-3)",
};

const listenToHelmDetail = (helm: HelmRef): UseQueryOptions<HelmReleaseDetail> => ({
  queryKey: helmDetailKey(helm.ctx, helm.ns, helm.name, helm.revision, helm.storageKey),
  queryFn: skipToken,
});

export function DetailDrawer({ hidden = false }: { hidden?: boolean }) {
  const objs = useApp((s) => s.objs);
  const activeId = useApp((s) => s.objActive);
  const open = useApp((s) => s.objDrawerOpen);
  const [width, setWidth] = useState(() => Math.max(MIN_W, Math.min(760, Math.round(window.innerWidth * 0.56))));
  const dragging = useRef(false);

  useEffect(() => {
    if (!activeId) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector(".modal-in")) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      const editable = target?.closest<HTMLElement>("input, textarea, select, [contenteditable=true], .cm-editor, .xterm");
      if (editable) {
        if (!editable.classList.contains("xterm")) (document.activeElement as HTMLElement | null)?.blur();
        return;
      }
      e.stopPropagation();
      closeCard(activeId);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [activeId]);

  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!dragging.current) return;
      setWidth(Math.min(window.innerWidth * MAX_FRAC, Math.max(MIN_W, window.innerWidth - e.clientX)));
    };
    const up = () => (dragging.current = false);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, []);

  const helmStatuses = useQueries({
    queries: objs.flatMap((o) => (o.helm ? [listenToHelmDetail(o.helm)] : [])),
    combine: (results) => results.map((result) => result.data?.summary.status),
  });

  const tabs: TabItem[] = useMemo(() => {
    let helmIndex = 0;
    return objs.map((o) => {
      if (o.helm) {
        const status = helmStatuses[helmIndex++];
        return {
          id: o.id,
          label: o.helm.name,
          badge: "helm",
          dot: status ? (TONE_VAR[toneForStatus(status)] ?? "var(--text-3)") : "var(--text-3)",
          title: `Helm Release · ${o.helm.ns}/${o.helm.name}`,
          provisional: !o.pinned,
          pinned: o.pinned,
        };
      }
      let dot = "var(--text-3)";
      const res = Object.values(RES).find(
        (r) =>
          r.gvp.plural === o.ref.gvp.plural &&
          r.gvp.group === o.ref.gvp.group &&
          r.gvp.version === o.ref.gvp.version &&
          r.gvp.kind === o.ref.gvp.kind,
      );
      if (res) {
        for (const obj of pool.get(o.ref.ctx, o.ref.gvp, o.ref.ns).items.values()) {
          if (obj.metadata.name === o.ref.name && (obj.metadata.namespace ?? null) === (o.ref.ns ?? null)) {
            const text = statusKeyOf(res)(obj);
            if (text) dot = TONE_VAR[toneForStatus(text)] ?? dot;
            break;
          }
        }
      }
      return {
        id: o.id,
        label: o.ref.name,
        badge: kindShortName(o.ref.gvp.kind),
        dot,
        title: `${o.ref.gvp.kind} · ${o.ref.ns ? o.ref.ns + "/" : ""}${o.ref.name}`,
        provisional: !o.pinned,
        pinned: o.pinned,
      };
    });
  }, [objs, helmStatuses]);

  if (objs.length === 0) return null;
  const active = objs.find((o) => o.id === activeId) ?? objs[objs.length - 1];
  const activeNs = active.ref?.ns ?? active.helm?.ns;
  const activeKind = active.ref ? active.ref.gvp.kind : "Helm Release";
  const comparable = objs.flatMap((o) => (o.ref ? [o.ref] : []));

  return (
    <>
      {open || hidden ? null : (
        <div
          data-detail-keep-open
          className="flex w-[30px] shrink-0 flex-col items-center gap-1 border-l border-[var(--border)] bg-[var(--bg-sidebar)] py-1.5"
        >
          <IconBtn title="Развернуть карточки" className="h-6 w-6" onClick={() => useApp.getState().showObjectDrawer()}>
            <PanelRightOpen size={14} />
          </IconBtn>
          <div className="my-0.5 h-px w-4 bg-[var(--border)]" />
          <div className="flex min-h-0 flex-col items-center gap-0.5 overflow-y-auto">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                title={t.title}
                aria-label={`Открыть ${t.title}`}
                onClick={() => useApp.getState().focusObject(t.id)}
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-[var(--bg-hover)] ${t.id === active?.id ? "bg-[var(--bg-hover)]" : ""}`}
              >
                <span className="h-[7px] w-[7px] rounded-full" style={{ background: t.dot }} />
              </button>
            ))}
          </div>
        </div>
      )}
      <div
        role="dialog"
        aria-modal="false"
        aria-hidden={hidden || !open}
        data-detail-drawer
        className={`${hidden || !open ? "hidden " : ""}relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-[var(--border)] bg-[var(--bg-content)] fade-in`}
        style={{ width, maxWidth: `max(0px, calc(100% - ${MIN_LIST_W}px))` }}
      >
        <div className="relative flex h-full min-h-0 flex-col">
          <div
            onMouseDown={() => (dragging.current = true)}
            className="absolute left-0 top-0 z-10 h-full w-[5px] -translate-x-1/2 cursor-col-resize hover:bg-[var(--accent)]/30"
          />
          <TabStrip
            tabs={tabs}
            activeIds={[active?.id ?? null]}
            onSelect={(id) => useApp.getState().focusObject(id)}
            onClose={closeCard}
            onDoubleClick={(id) => useApp.getState().pinObject(id)}
            onPin={(id) => useApp.getState().pinObject(id)}
          />
          <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-[var(--border-subtle)] px-2.5">
            <span className="mono truncate text-[11px] text-[var(--text-3)]">
              {activeKind}
              {activeNs ? ` · ${activeNs}` : ""}
            </span>
            <div className="flex-1" />
            {active && !active.pinned && (
              <IconBtn
                title="Закрепить вкладку (или двойной клик по вкладке)"
                className="h-6 w-6"
                onClick={() => useApp.getState().pinObject(active.id)}
              >
                <Pin size={12} />
              </IconBtn>
            )}
            {comparable.length >= 2 && comparable.length <= 3 && (
              <IconBtn
                title={`Сравнить открытые ресурсы: ${comparable.length}`}
                className="h-6 w-6"
                onClick={() => navigate({ type: "compare", refs: comparable })}
              >
                <KubernetesIcon size={13} />
              </IconBtn>
            )}
            <IconBtn
              title="Открыть на всю страницу"
              className="h-6 w-6"
              onClick={() => {
                if (!active) return;
                useApp.getState().closeObject(active.id);
                if (active.helm) navigate({ type: "helm-detail", ...active.helm });
                else if (active.ref) navigate({ type: "detail", ref: active.ref });
              }}
            >
              <Maximize2 size={13} />
            </IconBtn>
            <IconBtn title="Свернуть карточки" className="h-6 w-6" onClick={() => useApp.getState().hideObjectDrawer()}>
              <PanelRightClose size={13} />
            </IconBtn>
            <IconBtn title="Закрыть (Esc)" className="h-6 w-6" onClick={() => active && closeCard(active.id)}>
              <X size={14} />
            </IconBtn>
          </div>
          <div className="relative min-h-0 flex-1">
            {objs.map((o) => {
              const helm = o.helm;
              return (
                <div
                  key={o.id}
                  style={{
                    position: "absolute",
                    inset: 0,
                    visibility: o.id === active?.id ? "visible" : "hidden",
                    pointerEvents: o.id === active?.id ? "auto" : "none",
                  }}
                >
                  <Guard fallback={(error, retry) => <CardFallback error={error} session={o} retry={retry} />}>
                  <Suspense
                    fallback={
                      <div className="flex h-40 items-center justify-center">
                        <Spinner />
                      </div>
                    }
                  >
                    {helm ? (
                      <HelmDetailPage
                        ctx={helm.ctx}
                        ns={helm.ns}
                        name={helm.name}
                        revision={helm.revision}
                        storageKey={helm.storageKey}
                        initialTab={o.tab}
                        onTabChange={(t) => useApp.getState().setObjTab(o.id, t)}
                        onResolveLatest={() => useApp.getState().openHelm({ ctx: helm.ctx, ns: helm.ns, name: helm.name })}
                        onUninstalled={() => useApp.getState().closeObject(o.id)}
                      />
                    ) : o.ref ? (
                      <DetailPage
                        objRef={o.ref}
                        initialTab={o.tab}
                        active={open && !hidden && o.id === active?.id}
                        onTabChange={(t) => useApp.getState().setObjTab(o.id, t)}
                      />
                    ) : null}
                  </Suspense>
                  </Guard>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
