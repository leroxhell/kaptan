import { objectIdentity } from "../../lib/api";
import { draftKey, useDrafts } from "../drafts";
import type { AppSlice, HelmRef, ObjectsSlice, ObjRef, ObjSession } from "./types";

export function objSessionId(ref: ObjRef): string {
  return objectIdentity(ref.ctx, ref.gvp, ref.name, ref.ns);
}

export function helmSessionId(release: HelmRef): string {
  return ["helm", release.ctx, release.ns, release.name].map((part) => encodeURIComponent(part)).join("/");
}

export function sessionCtx(session: ObjSession): string | undefined {
  return session.ref?.ctx ?? session.helm?.ctx;
}

export const createObjectsSlice: AppSlice<ObjectsSlice> = (set, get) => {
  const reveal = (session: ObjSession, tab?: string) => {
    const objs = get().objs;
    const existing = objs.find((o) => o.id === session.id);
    if (existing) {
      const update = !!session.helm || !!tab;
      set({
        objs: update
          ? objs.map((o) => {
              if (o.id !== session.id) return o;
              const followed = session.helm && o.helm ? { ...o, helm: session.helm } : o;
              return tab ? { ...followed, tab } : followed;
            })
          : objs,
        objActive: session.id,
        objDrawerOpen: true,
      });
      return;
    }
    const at = objs.findIndex((o) => !o.pinned && !(o.ref && useDrafts.getState().drafts[draftKey(o.ref)]));
    const next = at >= 0 ? objs.map((o, i) => (i === at ? session : o)) : [...objs, session];
    set({ objs: next, objActive: session.id, objDrawerOpen: true });
  };

  return {
    objs: [],
    objActive: null,
    objDrawerOpen: false,
    openObject: (ref, tab) => reveal({ id: objSessionId(ref), ref, tab, pinned: false }, tab),
    openHelm: (helm, tab) => reveal({ id: helmSessionId(helm), helm, tab, pinned: false }, tab),
    hideObjectDrawer: () => set({ objDrawerOpen: false }),
    showObjectDrawer: () => set((s) => ({ objDrawerOpen: s.objs.length > 0 })),
    pinObject: (id) => set((s) => ({ objs: s.objs.map((o) => (o.id === id ? { ...o, pinned: true } : o)) })),
    focusObject: (id) => set({ objActive: id, objDrawerOpen: true }),
    closeObject: (id) =>
      set((s) => {
        const closing = s.objs.find((o) => o.id === id);
        if (closing?.ref && useDrafts.getState().drafts[draftKey(closing.ref)]) {
          setTimeout(() => get().toast("info", "Несохранённый черновик YAML", "Сохраните или отмените черновик YAML перед закрытием вкладки."), 0);
          return { objs: s.objs.map((o) => o.id === id ? { ...o, tab: "yaml", pinned: true } : o), objActive: id, objDrawerOpen: true };
        }
        const objs = s.objs.filter((o) => o.id !== id);
        const active = s.objActive === id ? (objs[objs.length - 1]?.id ?? null) : s.objActive;
        return { objs, objActive: active, objDrawerOpen: objs.length > 0 && s.objDrawerOpen };
      }),
    setObjTab: (id, tab) => set((s) => ({ objs: s.objs.map((o) => (o.id === id ? { ...o, tab } : o)) })),
    graph: null,
    openGraph: (graph) => set({ graph }),
    closeGraph: () => set({ graph: null }),
  };
};
