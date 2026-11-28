import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { create } from "zustand";
import type { ContextInfo } from "../lib/api";
import { clusterColor, clusterLabel } from "../lib/format";
import {
  ISLAND_SELECT_EVENT,
  ISLAND_TOGGLE_EVENT,
  configureIsland,
  islandSupported,
  setIslandClusters,
  type IslandCluster,
  type IslandStatus,
} from "../lib/island";
import { useApp } from "../store/app";

export const useIslandStatus = create<{ status: IslandStatus | null }>(() => ({ status: null }));

type ClusterView = [ContextInfo[], Record<string, { name?: string; color?: string }>, string[], Record<string, { ok?: boolean; version?: string }>];

export function islandClustersOf([contexts, aliases, active, info]: ClusterView): IslandCluster[] {
  return contexts.map((context) => ({
    name: context.name,
    label: clusterLabel(aliases, context.name),
    color: clusterColor(aliases, context.name),
    active: active.includes(context.name),
    ok: info[context.name]?.ok ?? null,
    version: info[context.name]?.version ?? null,
  }));
}

export function toggled(active: string[], ctx: string): string[] {
  return active.includes(ctx) ? active.filter((name) => name !== ctx) : [...active, ctx];
}

export function IslandBridge() {
  const enabled = useApp((s) => s.island);
  const view = useApp((s) => JSON.stringify([s.contexts, s.clusterAliases, s.active, s.clusterInfo]));

  useEffect(() => {
    if (!islandSupported()) return;
    configureIsland(enabled)
      .then((status) => useIslandStatus.setState({ status }))
      .catch(() => useIslandStatus.setState({ status: null }));
  }, [enabled]);

  useEffect(() => {
    if (!islandSupported()) return;
    const timer = setTimeout(() => {
      void setIslandClusters(islandClustersOf(JSON.parse(view) as ClusterView)).catch(() => {});
    }, 120);
    return () => clearTimeout(timer);
  }, [view]);

  useEffect(() => {
    if (!islandSupported()) return;
    const listening = [
      listen<string>(ISLAND_SELECT_EVENT, ({ payload }) => useApp.getState().setActive([payload])),
      listen<string>(ISLAND_TOGGLE_EVENT, ({ payload }) => {
        const { active, setActive } = useApp.getState();
        setActive(toggled(active, payload));
      }),
    ];
    return () => {
      for (const promise of listening) void promise.then((stop: UnlistenFn) => stop()).catch(() => {});
    };
  }, []);

  return null;
}
