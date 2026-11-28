import type { AppSlice, FilterMemory, ListFilters, NavigationSlice, ResourceTabSession, View } from "./types";
import { loadJson, persist } from "./persist";

const HISTORY_CAP = 100;
const NO_FILTERS: ListFilters = { search: "", searchRegex: false, searchAllFields: false, namespaces: [] };

export function openResourceTab(tabs: ResourceTabSession[], res: string): ResourceTabSession[] {
  if (tabs.some((tab) => tab.res === res)) return tabs;
  const session: ResourceTabSession = { res, pinned: false, search: "", searchRegex: false, searchAllFields: false, namespaces: [] };
  const preview = tabs.findIndex((tab) => !tab.pinned);
  return preview >= 0 ? tabs.map((tab, index) => (index === preview ? session : tab)) : [...tabs, session];
}

export function filtersForView(view: View, tabs: ResourceTabSession[], memory: FilterMemory = "tab"): Partial<ListFilters> {
  if (memory === "shared") return {};
  if (view.type === "list") {
    const tab = tabs.find((candidate) => candidate.res === view.res);
    if (tab?.pinned) {
      return { search: tab.search ?? "", searchRegex: tab.searchRegex === true, searchAllFields: tab.searchAllFields === true, namespaces: [...(tab.namespaces ?? [])] };
    }
  }
  return { ...NO_FILTERS };
}

export function currentFilters(state: ListFilters): ListFilters {
  return { search: state.search, searchRegex: state.searchRegex, searchAllFields: state.searchAllFields, namespaces: [...state.namespaces] };
}

const activeList = (view: View) => (view.type === "list" ? view.res : null);

function withRememberedFilters(tabs: ResourceTabSession[], res: string | null, filters: Partial<ListFilters>): ResourceTabSession[] {
  if (!res) return tabs;
  const kept = filters.namespaces ? { ...filters, namespaces: [...filters.namespaces] } : filters;
  return tabs.map((tab) => (tab.res === res && tab.pinned ? { ...tab, ...kept } : tab));
}

const filterMemoryOf = (value: unknown): FilterMemory => (value === "shared" ? "shared" : "tab");

function pushHistory(history: View[], historyIdx: number, view: View): View[] {
  const next = history.slice(0, historyIdx + 1);
  next.push(view);
  if (next.length > HISTORY_CAP) next.shift();
  return next;
}

export const createNavigationSlice: AppSlice<NavigationSlice> = (set, get) => {
  const go = (delta: -1 | 1) => {
    const { history, historyIdx } = get();
    const idx = historyIdx + delta;
    if (idx < 0 || idx > history.length - 1) return;
    const view = history[idx];
    set((state) => {
      const resourceTabs = view.type === "list" ? openResourceTab(state.resourceTabs, view.res) : state.resourceTabs;
      return {
        historyIdx: idx,
        view,
        resourceTabs,
        ...filtersForView(view, resourceTabs, state.filterMemory),
      };
    });
  };

  const setFilters = (filters: Partial<ListFilters>) =>
    set((state) => ({
      ...filters,
      resourceTabs: state.filterMemory === "tab" ? withRememberedFilters(state.resourceTabs, activeList(state.view), filters) : state.resourceTabs,
    }));

  return {
    view: { type: "list", res: "pods" },
    history: [{ type: "list", res: "pods" }],
    historyIdx: 0,
    resourceTabs: [{ res: "pods", pinned: false, search: "", searchRegex: false, searchAllFields: false, namespaces: [] }],
    navigate: (v) => {
      const { view: currentView, history, historyIdx, resourceTabs, filterMemory } = get();
      if (v.type === "list" && currentView.type === "list" && v.res === currentView.res) {
        set({ resourceTabs: openResourceTab(resourceTabs, v.res) });
        return;
      }
      const h = pushHistory(history, historyIdx, v);
      const nextTabs = v.type === "list" ? openResourceTab(resourceTabs, v.res) : resourceTabs;
      set({
        view: v,
        history: h,
        historyIdx: h.length - 1,
        resourceTabs: nextTabs,
        ...filtersForView(v, nextTabs, filterMemory),
      });
    },
    back: () => go(-1),
    forward: () => go(1),
    pinResourceTab: (res) =>
      set((state) => {
        const tabs = openResourceTab(state.resourceTabs, res);
        const isActive = state.view.type === "list" && state.view.res === res;
        return {
          resourceTabs: tabs.map((tab) =>
            tab.res === res
              ? {
                  ...tab,
                  pinned: true,
                  search: isActive ? state.search : (tab.search ?? ""),
                  searchRegex: isActive ? state.searchRegex : tab.searchRegex === true,
                  searchAllFields: isActive ? state.searchAllFields : tab.searchAllFields === true,
                  namespaces: isActive ? [...state.namespaces] : [...(tab.namespaces ?? [])],
                }
              : tab,
          ),
        };
      }),
    closeResourceTab: (res) =>
      set((state) => {
        const index = state.resourceTabs.findIndex((tab) => tab.res === res);
        if (index < 0) return {};
        const resourceTabs = state.resourceTabs.filter((tab) => tab.res !== res);
        if (state.view.type !== "list" || state.view.res !== res) return { resourceTabs };

        const neighbour = resourceTabs[index] ?? resourceTabs[index - 1];
        const view: View = neighbour ? { type: "list", res: neighbour.res } : { type: "overview" };
        const history = pushHistory(state.history, state.historyIdx, view);
        return {
          resourceTabs,
          view,
          history,
          historyIdx: history.length - 1,
          ...filtersForView(view, resourceTabs, state.filterMemory),
        };
      }),

    namespaces: [],
    setNamespaces: (namespaces) => setFilters({ namespaces }),
    search: "",
    setSearch: (search) => setFilters({ search }),
    searchAllFields: false,
    setSearchAllFields: (searchAllFields) => setFilters({ searchAllFields }),
    searchRegex: false,
    setSearchRegex: (searchRegex) => setFilters({ searchRegex }),
    searchFocusNonce: 0,
    focusSearch: () => set((s) => ({ searchFocusNonce: s.searchFocusNonce + 1 })),
    filterMemory: filterMemoryOf(loadJson("kaptan.filterMemory", "tab")),
    setFilterMemory: (value) => {
      const filterMemory = filterMemoryOf(value);
      persist("kaptan.filterMemory", filterMemory);
      set((state) => {
        if (filterMemory !== "tab") return { filterMemory };
        return { filterMemory, resourceTabs: withRememberedFilters(state.resourceTabs, activeList(state.view), currentFilters(state)) };
      });
    },
  };
};
