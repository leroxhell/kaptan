import { objSessionId } from "./objects";
import { nextSeq } from "./persist";
import type { AppSlice, DockSession, DockSlice } from "./types";

const nextId = (p: string) => `${p}-${nextSeq()}`;

export const createDockSlice: AppSlice<DockSlice> = (set, get) => ({
  dockOpen: false,
  dock: [],
  dockSlots: [null, null],
  dockFocus: 0,
  setDockOpen: (dockOpen) => set({ dockOpen }),
  newTerminal: (ctx) => {
    const s: DockSession = { id: nextId("term"), kind: "term", ctx, gen: 0 };
    set((st) => ({ dock: [...st.dock, s], dockOpen: true }));
    get().focusDock(s.id);
  },
  openLogsInDock: (ref) => {
    const id = `logs:${objSessionId(ref)}`;
    if (!get().dock.some((d) => d.id === id)) {
      set((st) => ({ dock: [...st.dock, { id, kind: "logs", ref }], dockOpen: true }));
    } else set({ dockOpen: true });
    get().focusDock(id);
  },
  openShellInDock: (ref, container) => {
    const id = `exec:${objSessionId(ref)}${container ? `#${container}` : ""}`;
    if (!get().dock.some((d) => d.id === id)) {
      set((st) => ({ dock: [...st.dock, { id, kind: "exec", ref, container, gen: 0 }], dockOpen: true }));
    } else set({ dockOpen: true });
    get().focusDock(id);
  },
  focusDock: (id, slot) =>
    set((s) => {
      const target = slot ?? s.dockFocus;
      const other = target === 0 ? 1 : 0;
      const slots: [string | null, string | null] = [...s.dockSlots] as [string | null, string | null];
      if (slots[other] === id) slots[other] = slots[target];
      slots[target] = id;
      return { dockSlots: slots, dockFocus: target, dockOpen: true };
    }),
  setDockFocus: (dockFocus) => set({ dockFocus }),
  closeDockSession: (id) =>
    set((s) => {
      const dock = s.dock.filter((d) => d.id !== id);
      const slots = s.dockSlots.map((x) => (x === id ? null : x)) as [string | null, string | null];
      const spare = dock.find((d) => !slots.includes(d.id))?.id ?? null;
      if (!slots[0]) slots[0] = spare ?? slots[1] ?? null;
      if (slots[0] === slots[1]) slots[1] = null;
      return { dock, dockSlots: slots, dockOpen: dock.length > 0 && s.dockOpen };
    }),
  toggleDockSplit: () =>
    set((s) => {
      if (s.dockSlots[1]) return { dockSlots: [s.dockSlots[s.dockFocus] ?? s.dockSlots[0], null], dockFocus: 0 };
      const second = s.dock.find((d) => d.id !== s.dockSlots[0])?.id ?? null;
      if (!second) return {};
      return { dockSlots: [s.dockSlots[0], second], dockFocus: 1 };
    }),
  reconnectTerminal: (id) =>
    set((s) => ({
      dock: s.dock.map((d) =>
        d.id === id && (d.kind === "term" || d.kind === "exec") ? { ...d, gen: d.gen + 1 } : d,
      ),
    })),
});
