import { create } from "zustand";
import type { DrainPreview, DrainStatus } from "../lib/api";
export interface DrainOperation {
  id: string; ctx: string; node: string; preview: DrainPreview; starting: boolean; startedAt: number;
  status?: DrainStatus; statusError?: string; requestError?: string; rejected?: boolean;
  batch?: boolean;
}
export function drainKey(ctx: string, node: string, uid?: string) { return JSON.stringify([ctx, node, uid ?? null]); }
export const useDrains = create<{
  entries: Record<string, DrainOperation>;
  put: (key: string, entry: DrainOperation) => void;
  update: (key: string, id: string, patch: Partial<DrainOperation>) => void;
  remove: (key: string) => void;
}>((set) => ({
  entries: {},
  put: (key, entry) => set((s) => ({ entries: { ...s.entries, [key]: entry } })),
  update: (key, id, patch) => set((s) => s.entries[key]?.id === id ? { entries: { ...s.entries, [key]: { ...s.entries[key], ...patch } } } : s),
  remove: (key) => set((s) => { const entries = { ...s.entries }; delete entries[key]; return { entries }; }),
}));
export function drainPhase(op?: DrainOperation): "idle" | "starting" | "unknown" | "running" | "finished" {
  if (!op) return "idle";
  if (op.starting) return "starting";
  if (op.rejected || (op.status && op.status.phase !== "running")) return "finished";
  return op.statusError || !op.status ? "unknown" : "running";
}
