import { currentFilters, filtersForView } from "./navigation";
import { DEFAULT_FAVORITES } from "../../data/nav";
import { sessionCtx } from "./objects";
import { loadJson, persist } from "./persist";
import type { AppSlice, PortForwardProfile, SavedWorkspace, View, WorkspacesSlice } from "./types";

const PAGES = new Set<string>(["overview", "problems", "rollouts", "helm"]);

const RETIRED_FAVORITES = new Set<string>(["databases"]);
export const keepKnownFavorites = (keys: readonly string[]): string[] => keys.filter((key) => !RETIRED_FAVORITES.has(key));

export const createWorkspacesSlice: AppSlice<WorkspacesSlice> = (set, get) => ({
  savedWorkspaces: loadJson("kaptan.workspaces", [] as SavedWorkspace[]),
  saveWorkspace: (rawName) => {
    const name = rawName.trim();
    if (!name) return;
    const state = get();
    const resourceTabs = state.resourceTabs.map((tab) => ({
      ...tab,
      pinned: true,
      search: tab.res === (state.view.type === "list" ? state.view.res : "") ? state.search : (tab.search ?? ""),
      searchRegex: tab.res === (state.view.type === "list" ? state.view.res : "") ? state.searchRegex : tab.searchRegex === true,
      searchAllFields: tab.res === (state.view.type === "list" ? state.view.res : "") ? state.searchAllFields : tab.searchAllFields === true,
      namespaces: tab.res === (state.view.type === "list" ? state.view.res : "") ? [...state.namespaces] : [...(tab.namespaces ?? [])],
    }));
    const objects = state.objs.map((session) => ({ ...session, pinned: true }));
    const workspace: SavedWorkspace = {
      id: `workspace-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      savedAt: new Date().toISOString(),
      active: [...state.active],
      view: state.view,
      resourceTabs,
      objects,
      columnWidths: structuredClone(state.columnWidths),
      ...(state.filterMemory === "shared" ? { filters: currentFilters(state) } : {}),
    };
    const savedWorkspaces = [workspace, ...state.savedWorkspaces];
    persist("kaptan.workspaces", savedWorkspaces);
    set({ savedWorkspaces });
    state.toast("ok", `Рабочее пространство «${name}» сохранено`);
  },
  applyWorkspace: (id) => {
    const state = get();
    const workspace = state.savedWorkspaces.find((candidate) => candidate.id === id);
    if (!workspace) return;
    const known = new Set(state.contexts.map((context) => context.name));
    const active = workspace.active.filter((context) => known.has(context));
    const fallback = state.active.filter((context) => known.has(context));
    const selected = active.length ? active : fallback;
    const objects = (workspace.objects ?? [])
      .filter((session) => { const ctx = sessionCtx(session); return ctx !== undefined && known.has(ctx); })
      .map((session) => ({ ...session, pinned: true }));
    const resourceTabs = (workspace.resourceTabs ?? []).map((tab) => ({ ...tab, pinned: true, search: tab.search ?? "", searchRegex: tab.searchRegex === true, searchAllFields: tab.searchAllFields === true, namespaces: [...(tab.namespaces ?? [])] }));
    let view = workspace.view ?? ({ type: "overview" } as View);
    if (view.type === "list") {
      const resourceKey = view.res;
      if (!resourceTabs.some((tab) => tab.res === resourceKey)) {
        view = resourceTabs[0] ? { type: "list", res: resourceTabs[0].res } : { type: "overview" };
      }
    } else if (view.type === "detail" && !known.has(view.ref.ctx)) {
      view = resourceTabs[0] ? { type: "list", res: resourceTabs[0].res } : { type: "overview" };
    } else if (view.type === "helm-detail" && !known.has(view.ctx)) {
      view = { type: "helm" };
    } else if (view.type === "compare") {
      const refs = view.refs.filter((ref) => known.has(ref.ctx));
      view = refs.length > 1 ? { type: "compare", refs } : refs.length === 1 ? { type: "detail", ref: refs[0] } : { type: "overview" };
    } else if (!PAGES.has(view.type)) {
      view = resourceTabs[0] ? { type: "list", res: resourceTabs[0].res } : { type: "overview" };
    }
    const columnWidths = structuredClone(workspace.columnWidths ?? {});
    persist("kaptan.active", selected);
    persist("kaptan.columnWidths", columnWidths);
    const recentCtxs = [...selected, ...state.recentCtxs.filter((context) => !selected.includes(context))].slice(0, 8);
    persist("kaptan.recentCtxs", recentCtxs);
    const filters = state.filterMemory === "shared" ? (workspace.filters ?? filtersForView(view, resourceTabs)) : filtersForView(view, resourceTabs, state.filterMemory);
    set({
      active: selected,
      recentCtxs,
      view,
      history: [view],
      historyIdx: 0,
      resourceTabs,
      objs: objects,
      objActive: objects[objects.length - 1]?.id ?? null,
      objDrawerOpen: objects.length > 0,
      columnWidths,
      workspacesOpen: false,
      ...filters,
    });
    state.toast("ok", `Рабочее пространство «${workspace.name}» восстановлено`);
  },
  deleteWorkspace: (id) => {
    const savedWorkspaces = get().savedWorkspaces.filter((workspace) => workspace.id !== id);
    persist("kaptan.workspaces", savedWorkspaces);
    set({ savedWorkspaces });
  },

  columnWidths: loadJson("kaptan.columnWidths", {} as Record<string, Record<string, number>>),
  setColumnWidth: (resKey, colId, px) => {
    const next = { ...get().columnWidths };
    const forRes = { ...(next[resKey] ?? {}) };
    if (px === null) delete forRes[colId];
    else forRes[colId] = Math.round(px);
    if (Object.keys(forRes).length === 0) delete next[resKey];
    else next[resKey] = forRes;
    persist("kaptan.columnWidths", next);
    set({ columnWidths: next });
  },
  resetColumnWidths: (resKey) => {
    const next = { ...get().columnWidths };
    delete next[resKey];
    persist("kaptan.columnWidths", next);
    set({ columnWidths: next });
  },
  favorites: keepKnownFavorites(loadJson("kaptan.favorites", DEFAULT_FAVORITES)),
  setFavorites: (keys) => {
    const favorites = [...new Set(keys)];
    persist("kaptan.favorites", favorites);
    set({ favorites });
  },
  toggleFavorite: (k) => {
    const { favorites, setFavorites } = get();
    setFavorites(favorites.includes(k) ? favorites.filter((x) => x !== k) : [...favorites, k]);
  },
  addFavorite: (k) => {
    const { favorites, setFavorites } = get();
    if (!favorites.includes(k)) setFavorites([...favorites, k]);
  },
  removeFavorite: (k) => get().setFavorites(get().favorites.filter((x) => x !== k)),
  moveFavorite: (k, by) => {
    const favorites = [...get().favorites];
    const from = favorites.indexOf(k);
    const to = from + by;
    if (from < 0 || to < 0 || to >= favorites.length) return;
    [favorites[from], favorites[to]] = [favorites[to], favorites[from]];
    get().setFavorites(favorites);
  },
  resetFavorites: () => get().setFavorites(DEFAULT_FAVORITES),

  portForwards: [],
  setPortForwards: (portForwards) => set({ portForwards }),
  portForwardProfiles: loadJson("kaptan.portForwardProfiles", [] as PortForwardProfile[]),
  savePortForwardProfile: (profile) => {
    const current = get().portForwardProfiles;
    const identity = `${profile.ctx}:${profile.ns}:${profile.kind}:${profile.resource}:${profile.remotePort}:${profile.localPort ?? "auto"}`;
    const existing = current.find((item) => `${item.ctx}:${item.ns}:${item.kind}:${item.resource}:${item.remotePort}:${item.localPort ?? "auto"}` === identity);
    const next = existing
      ? current.map((item) => item.id === existing.id ? { ...item, ...profile } : item)
      : [{ ...profile, id: `pf-profile-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` }, ...current];
    persist("kaptan.portForwardProfiles", next);
    set({ portForwardProfiles: next });
  },
  deletePortForwardProfile: (id) => {
    const next = get().portForwardProfiles.filter((profile) => profile.id !== id);
    persist("kaptan.portForwardProfiles", next);
    set({ portForwardProfiles: next });
  },
});
