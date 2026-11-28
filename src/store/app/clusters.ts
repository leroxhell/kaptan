import { sessionCtx } from "./objects";
import { persist, loadJson } from "./persist";
import type { AppSlice, ClustersSlice, View } from "./types";

export const createClustersSlice: AppSlice<ClustersSlice> = (set, get) => ({
  contexts: [],
  active: loadJson("kaptan.active", [] as string[]),
  recentCtxs: loadJson("kaptan.recentCtxs", [] as string[]),
  clusterAliases: loadJson("kaptan.clusterAliases", {} as Record<string, { name?: string; color?: string }>),
  setClusterAlias: (ctx, meta) => {
    const next = { ...get().clusterAliases };
    const merged = { ...next[ctx], ...meta };
    if (!merged.name?.trim()) delete merged.name;
    if (!merged.color) delete merged.color;
    if (Object.keys(merged).length === 0) delete next[ctx];
    else next[ctx] = merged;
    persist("kaptan.clusterAliases", next);
    set({ clusterAliases: next });
  },
  clearClusterAlias: (ctx) => {
    const next = { ...get().clusterAliases };
    delete next[ctx];
    persist("kaptan.clusterAliases", next);
    set({ clusterAliases: next });
  },
  forgetContext: (ctx) => {
    const current = get();
    const clusterAliases = { ...current.clusterAliases };
    const clusterInfo = { ...current.clusterInfo };
    const discovery = { ...current.discovery };
    delete clusterAliases[ctx];
    delete clusterInfo[ctx];
    delete discovery[ctx];

    const cleanView = (view: View): View => {
      if (view.type === "detail" && view.ref.ctx === ctx) return { type: "list", res: "pods" };
      if (view.type === "helm-detail" && view.ctx === ctx) return { type: "helm" };
      if (view.type === "compare") {
        const refs = view.refs.filter((ref) => ref.ctx !== ctx);
        if (refs.length > 1) return { type: "compare", refs };
        if (refs.length === 1) return { type: "detail", ref: refs[0] };
        return { type: "list", res: "pods" };
      }
      return view;
    };

    const objs = current.objs.filter((session) => sessionCtx(session) !== ctx);
    const objActive = objs.some((session) => session.id === current.objActive)
      ? current.objActive
      : (objs[objs.length - 1]?.id ?? null);
    const dock = current.dock.filter((session) =>
      session.kind === "term" ? session.ctx !== ctx : session.ref.ctx !== ctx,
    );
    const dockSlots = current.dockSlots.map((id) =>
      id && dock.some((session) => session.id === id) ? id : null,
    ) as [string | null, string | null];
    if (!dockSlots[0]) dockSlots[0] = dock.find((session) => !dockSlots.includes(session.id))?.id ?? null;
    if (!dockSlots[1] && current.dockSlots[1]) {
      dockSlots[1] = dock.find((session) => !dockSlots.includes(session.id))?.id ?? null;
    }

    const recentCtxs = current.recentCtxs.filter((name) => name !== ctx);
    persist("kaptan.clusterAliases", clusterAliases);
    persist("kaptan.recentCtxs", recentCtxs);
    set({
      clusterAliases,
      clusterInfo,
      discovery,
      recentCtxs,
      objs,
      objActive,
      objDrawerOpen: objs.length > 0 && current.objDrawerOpen,
      graph: current.graph?.ctx === ctx ? null : current.graph,
      dock,
      dockSlots,
      dockOpen: dock.length > 0 && current.dockOpen,
      portForwards: current.portForwards.filter((forward) => forward.ctx !== ctx),
      view: cleanView(current.view),
      history: current.history.map(cleanView),
      ...(current.createRequest?.ctx === ctx ? { createOpen: false, createRequest: null } : {}),
    });
  },
  clusterInfo: {},
  discovery: {},
  setContexts: (contexts) => {
    set({ contexts });
    const act = get().active.filter((a) => contexts.some((c) => c.name === a));
    if (act.length === 0) {
      const cur = contexts.find((c) => c.current) ?? contexts[0];
      if (cur) get().setActive([cur.name]);
      else get().setActive([]);
    } else if (act.length !== get().active.length) {
      get().setActive(act);
    }
  },
  setActive: (active) => {
    persist("kaptan.active", active);
    const prev = get().recentCtxs;
    const recentCtxs = [...active, ...prev.filter((c) => !active.includes(c))].slice(0, 8);
    persist("kaptan.recentCtxs", recentCtxs);
    set({ active, recentCtxs });
  },
  setClusterInfo: (ctx, info) =>
    set((s) => ({ clusterInfo: { ...s.clusterInfo, [ctx]: { ...s.clusterInfo[ctx], ...info } } })),
  setDiscovery: (ctx, r) => set((s) => ({ discovery: { ...s.discovery, [ctx]: r } })),
});
