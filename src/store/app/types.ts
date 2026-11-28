import type { StateCreator } from "zustand";
import type { ContextInfo, GvpRef, PortForward, ResourceInfo } from "../../lib/api";
import type { SavedLogAppearance, SavedTerminalAppearance } from "../../lib/consoleAppearance";
import type { AppColorThemeId, ThemeMode } from "../../lib/appAppearance";

export interface ObjRef {
  uid?: string;
  ctx: string;
  gvp: GvpRef;
  name: string;
  ns?: string | null;
}

export interface HelmRef {
  ctx: string;
  ns: string;
  name: string;
  revision?: number;
  storageKey?: string;
}

interface SessionBase {
  id: string;
  tab?: string;
  pinned: boolean;
}

export interface ObjectSession extends SessionBase {
  ref: ObjRef;
  helm?: undefined;
}

export interface HelmSession extends SessionBase {
  ref?: undefined;
  helm: HelmRef;
}

export type ObjSession = ObjectSession | HelmSession;

export interface ListFilters {
  search: string;
  searchRegex: boolean;
  searchAllFields: boolean;
  namespaces: string[];
}

export type FilterMemory = "tab" | "shared";

export interface ResourceTabSession {
  res: string;
  pinned: boolean;
  search: string;
  searchRegex: boolean;
  searchAllFields: boolean;
  namespaces: string[];
}

export interface CreateResourceRequest {
  id: number;
  text: string;
  ctx: string;
  source?: string;
}

export interface SavedWorkspace {
  id: string;
  name: string;
  savedAt: string;
  active: string[];
  view: View;
  resourceTabs: ResourceTabSession[];
  objects: ObjSession[];
  columnWidths: Record<string, Record<string, number>>;
  filters?: ListFilters;
}

export interface PortForwardProfile {
  id: string;
  name: string;
  ctx: string;
  ns: string;
  kind: "pod" | "service";
  resource: string;
  remotePort: number;
  localPort?: number;
  scheme: "http" | "https";
}

export type DockSession =
  | { id: string; kind: "term"; ctx: string; gen: number }
  | { id: string; kind: "logs"; ref: ObjRef }
  | { id: string; kind: "exec"; ref: ObjRef; container?: string; gen: number };

export type View =
  | { type: "overview" }
  | { type: "problems" }
  | { type: "rollouts" }
  | { type: "list"; res: string }
  | { type: "detail"; ref: ObjRef; tab?: string }
  | { type: "compare"; refs: ObjRef[] }
  | { type: "helm" }
  | { type: "helm-detail"; ctx: string; ns: string; name: string; revision?: number; storageKey?: string };

export interface Toast {
  id: number;
  kind: "ok" | "err" | "info";
  title: string;
  detail?: string;
}

export interface ClustersSlice {
  contexts: ContextInfo[];
  active: string[];
  recentCtxs: string[];
  clusterAliases: Record<string, { name?: string; color?: string }>;
  setClusterAlias: (ctx: string, meta: { name?: string; color?: string }) => void;
  clearClusterAlias: (ctx: string) => void;
  forgetContext: (ctx: string) => void;
  clusterInfo: Record<string, { version?: string; ok?: boolean; error?: string; credentialWarning?: boolean }>;
  discovery: Record<string, ResourceInfo[]>;
  setContexts: (c: ContextInfo[]) => void;
  setActive: (a: string[]) => void;
  setClusterInfo: (ctx: string, info: { version?: string; ok?: boolean; error?: string; credentialWarning?: boolean }) => void;
  setDiscovery: (ctx: string, r: ResourceInfo[]) => void;
}

export interface NavigationSlice {
  view: View;
  history: View[];
  historyIdx: number;
  navigate: (v: View) => void;
  back: () => void;
  forward: () => void;
  resourceTabs: ResourceTabSession[];
  pinResourceTab: (res: string) => void;
  closeResourceTab: (res: string) => void;

  namespaces: string[];
  setNamespaces: (n: string[]) => void;
  search: string;
  searchRegex: boolean;
  searchAllFields: boolean;
  setSearch: (s: string) => void;
  setSearchRegex: (enabled: boolean) => void;
  setSearchAllFields: (enabled: boolean) => void;
  searchFocusNonce: number;
  focusSearch: () => void;
  filterMemory: FilterMemory;
  setFilterMemory: (value: FilterMemory) => void;
}

export interface AppearanceSlice {
  theme: "dark" | "light";
  setTheme: (t: "dark" | "light") => void;
  themeMode: ThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
  syncSystemTheme: () => void;
  colorTheme: AppColorThemeId;
  setColorTheme: (theme: AppColorThemeId) => void;
  logAppearance: SavedLogAppearance;
  setLogAppearance: (value: SavedLogAppearance) => void;
  terminalAppearance: SavedTerminalAppearance;
  setTerminalAppearance: (value: SavedTerminalAppearance) => void;
  island: boolean;
  setIsland: (enabled: boolean) => void;
}

export type SettingsSection = "appearance" | "lists" | "console" | "ai" | "clusters" | "about";

export interface UiSlice {
  paletteOpen: boolean;
  setPaletteOpen: (o: boolean) => void;
  settingsOpen: boolean;
  setSettingsOpen: (o: boolean) => void;
  settingsSection: SettingsSection;
  setSettingsSection: (section: SettingsSection) => void;
  openSettings: (section?: SettingsSection) => void;
  whatsNewOpen: boolean;
  setWhatsNewOpen: (o: boolean) => void;
  workspacesOpen: boolean;
  setWorkspacesOpen: (o: boolean) => void;
  createOpen: boolean;
  setCreateOpen: (o: boolean) => void;
  createRequest: CreateResourceRequest | null;
  openCreateResource: (request: Omit<CreateResourceRequest, "id">) => void;

  toasts: Toast[];
  toast: (kind: Toast["kind"], title: string, detail?: string) => void;
  dismissToast: (id: number) => void;
}

export interface WorkspacesSlice {
  savedWorkspaces: SavedWorkspace[];
  saveWorkspace: (name: string) => void;
  applyWorkspace: (id: string) => void;
  deleteWorkspace: (id: string) => void;
  favorites: string[];
  toggleFavorite: (k: string) => void;
  setFavorites: (keys: string[]) => void;
  addFavorite: (key: string) => void;
  removeFavorite: (key: string) => void;
  moveFavorite: (key: string, by: -1 | 1) => void;
  resetFavorites: () => void;
  columnWidths: Record<string, Record<string, number>>;
  setColumnWidth: (resKey: string, colId: string, px: number | null) => void;
  resetColumnWidths: (resKey: string) => void;

  portForwards: PortForward[];
  setPortForwards: (p: PortForward[]) => void;
  portForwardProfiles: PortForwardProfile[];
  savePortForwardProfile: (profile: Omit<PortForwardProfile, "id">) => void;
  deletePortForwardProfile: (id: string) => void;
}

export interface ObjectsSlice {
  objs: ObjSession[];
  objActive: string | null;
  objDrawerOpen: boolean;
  openObject: (ref: ObjRef, tab?: string) => void;
  openHelm: (release: HelmRef, tab?: string) => void;
  hideObjectDrawer: () => void;
  showObjectDrawer: () => void;
  pinObject: (id: string) => void;
  focusObject: (id: string) => void;
  closeObject: (id: string) => void;
  setObjTab: (id: string, tab: string) => void;
  graph: ObjRef | null;
  openGraph: (ref: ObjRef) => void;
  closeGraph: () => void;
}

export interface DockSlice {
  dockOpen: boolean;
  dock: DockSession[];
  dockSlots: [string | null, string | null];
  dockFocus: 0 | 1;
  setDockOpen: (o: boolean) => void;
  newTerminal: (ctx: string) => void;
  openLogsInDock: (ref: ObjRef) => void;
  openShellInDock: (ref: ObjRef, container?: string) => void;
  focusDock: (id: string, slot?: 0 | 1) => void;
  setDockFocus: (slot: 0 | 1) => void;
  closeDockSession: (id: string) => void;
  toggleDockSplit: () => void;
  reconnectTerminal: (id: string) => void;
}

export type AppStore = ClustersSlice &
  NavigationSlice &
  AppearanceSlice &
  UiSlice &
  WorkspacesSlice &
  ObjectsSlice &
  DockSlice;

export type AppSlice<T> = StateCreator<AppStore, [], [], T>;
