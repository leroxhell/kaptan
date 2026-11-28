import { create } from "zustand";
import { drainKey } from "./drains";

export interface DrainTarget { ctx: string; node: string; uid?: string }

export type DrainStop = "failed" | "cancelled" | "unknown" | "changed" | "unavailable";

export const needsNewLook = (stop: DrainStop) => stop === "changed" || stop === "unavailable";

export type DrainStep =
  | { state: "idle" }
  | { state: "verifying" }
  | { state: "starting"; opId: string }
  | { state: "running"; opId: string }
  | { state: "complete"; opId: string }
  | { state: "stopped"; opId?: string; stop: DrainStop; reason: string };

export interface DrainBatchRow { key: string; target: DrainTarget; included: boolean; step: DrainStep }

interface DrainBatchSlice {
  rows: DrainBatchRow[];
  running: boolean;
  stopRequested: boolean;
  same: (targets: DrainTarget[]) => boolean;
  prepare: (targets: DrainTarget[]) => void;
  setRow: (key: string, patch: Partial<DrainBatchRow>) => void;
  requestStop: () => void;
  unseenResult: boolean;
  seeResults: () => void;
}

export const rowKey = (target: DrainTarget) => drainKey(target.ctx, target.node, target.uid);

const freshRows = (targets: DrainTarget[]): DrainBatchRow[] =>
  targets.map((target) => ({ key: rowKey(target), target, included: true, step: { state: "idle" } }));

export const useDrainBatch = create<DrainBatchSlice>((set, get) => ({
  rows: [],
  running: false,
  stopRequested: false,
  unseenResult: false,
  same: (targets) => {
    const rows = get().rows;
    return rows.length === targets.length && rows.every((row, index) => row.key === rowKey(targets[index]));
  },
  prepare: (targets) => set((state) => (state.running ? {} : { rows: freshRows(targets), stopRequested: false, unseenResult: false })),
  setRow: (key, patch) => set((state) => ({ rows: state.rows.map((row) => (row.key === key ? { ...row, ...patch } : row)) })),
  requestStop: () => set({ stopRequested: true }),
  seeResults: () => set({ unseenResult: false }),
}));
