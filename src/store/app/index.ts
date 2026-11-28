import { create } from "zustand";
import { createClustersSlice } from "./clusters";
import { createNavigationSlice } from "./navigation";
import { createAppearanceSlice } from "./appearance";
import { createUiSlice } from "./ui";
import { createWorkspacesSlice } from "./workspaces";
import { createObjectsSlice } from "./objects";
import { createDockSlice } from "./dock";
import type { AppStore, View } from "./types";

export type {
  ObjRef,
  HelmRef,
  ObjSession,
  ResourceTabSession,
  CreateResourceRequest,
  SavedWorkspace,
  PortForwardProfile,
  DockSession,
  View,
  SettingsSection,
} from "./types";
export { helmSessionId, objSessionId } from "./objects";

export const useApp = create<AppStore>((...a) => ({
  ...createClustersSlice(...a),
  ...createNavigationSlice(...a),
  ...createAppearanceSlice(...a),
  ...createUiSlice(...a),
  ...createWorkspacesSlice(...a),
  ...createObjectsSlice(...a),
  ...createDockSlice(...a),
}));

export function navigate(v: View) {
  useApp.getState().navigate(v);
}
export function toast(kind: "ok" | "err" | "info", title: string, detail?: string) {
  useApp.getState().toast(kind, title, detail);
}

export function frontOrNewTerminal() {
  const s = useApp.getState();
  const last = [...s.dock].reverse().find((d) => d.kind === "term");
  if (last) {
    s.setDockOpen(true);
    s.focusDock(last.id);
  } else if (s.active[0]) {
    s.newTerminal(s.active[0]);
  }
}

if (import.meta.env.DEV) {
  (window as unknown as { __KAPTAN_STORE__?: unknown }).__KAPTAN_STORE__ = useApp;
}
