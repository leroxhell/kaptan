import { create } from "zustand";
import type { K8sObject } from "../lib/api";
import type { ObjRef } from "./app";
import { objectIdentity } from "../lib/resourceIdentity";

export interface YamlDraft { ref: ObjRef; text: string; baseText: string; base: K8sObject }
export const draftKey = (ref: ObjRef) => objectIdentity(ref.ctx, ref.gvp, ref.name, ref.ns);
export const useDrafts = create<{
  drafts: Record<string, YamlDraft>;
  listOpen: boolean;
  showList: (open: boolean) => void;
  set: (key: string, draft: YamlDraft | null) => void;
  clearIfCurrent: (key: string, expected: YamlDraft | null) => void;
}>((set) => ({
  drafts: {},
  listOpen: false,
  showList: (listOpen) => set({ listOpen }),
  clearIfCurrent: (key, expected) => set((state) => {
    if (state.drafts[key] !== expected) return state;
    const drafts = { ...state.drafts }; delete drafts[key]; return { drafts };
  }),
  set: (key, draft) => set((state) => {
    const drafts = { ...state.drafts };
    if (draft && draft.text !== draft.baseText) drafts[key] = draft;
    else delete drafts[key];
    return { drafts };
  }),
}));
export function hasDrafts() { return Object.keys(useDrafts.getState().drafts).length > 0; }
