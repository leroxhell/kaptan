import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { isTauri } from "./api";
import { isMacOS } from "./platform";

export interface IslandCluster {
  name: string;
  label: string;
  color: string;
  active: boolean;
  ok: boolean | null;
  version: string | null;
}

export interface IslandUi {
  open: boolean;
  clusters: IslandCluster[];
  notch: { width: number; height: number };
}

export interface IslandStatus {
  supported: boolean;
  notch: { width: number; height: number } | null;
  enabled: boolean;
}

export const ISLAND_UI_EVENT = "island://ui";
export const ISLAND_SELECT_EVENT = "island://select";
export const ISLAND_TOGGLE_EVENT = "island://toggle";
export const HOVER_EVENT = "island://hover";

export const islandSupported = () => isTauri() && isMacOS;

export function isIslandWindow(): boolean {
  if (typeof window === "undefined") return false;
  if (new URLSearchParams(window.location.search).get("window") === "island") return true;
  return isTauri() && getCurrentWebviewWindow().label === "island";
}

export function islandStatus(): Promise<IslandStatus> {
  return invoke<IslandStatus>("island_status");
}

export function configureIsland(enabled: boolean): Promise<IslandStatus> {
  return invoke<IslandStatus>("island_configure", { enabled });
}

export function setIslandClusters(clusters: IslandCluster[]): Promise<unknown> {
  return invoke("island_clusters", { clusters });
}

export function islandSnapshot(): Promise<IslandUi> {
  return invoke<IslandUi>("island_snapshot");
}

export function islandPanelHeight(height: number): Promise<unknown> {
  return invoke("island_panel_height", { height });
}

export function islandPick(ctx: string, add: boolean): Promise<unknown> {
  return invoke("island_pick", { ctx, add });
}
