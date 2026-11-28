import { markLatestReleaseNotesSeen, shouldShowLatestReleaseNotes } from "../../lib/releaseNotes";
import { nextSeq } from "./persist";
import type { AppSlice, UiSlice } from "./types";

let toastId = 1;

export const createUiSlice: AppSlice<UiSlice> = (set, get) => ({
  paletteOpen: false,
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  settingsOpen: false,
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  settingsSection: "appearance",
  setSettingsSection: (settingsSection) => set({ settingsSection }),
  openSettings: (section = get().settingsSection) => set({ settingsOpen: true, settingsSection: section }),
  whatsNewOpen: shouldShowLatestReleaseNotes(),
  setWhatsNewOpen: (whatsNewOpen) => {
    if (!whatsNewOpen) markLatestReleaseNotesSeen();
    set({ whatsNewOpen });
  },
  workspacesOpen: false,
  setWorkspacesOpen: (workspacesOpen) => set({ workspacesOpen }),
  createOpen: false,
  setCreateOpen: (createOpen) => set({ createOpen, ...(createOpen ? { createRequest: null } : {}) }),
  createRequest: null,
  openCreateResource: (request) =>
    set({
      createOpen: true,
      createRequest: { ...request, id: nextSeq() },
    }),

  toasts: [],
  toast: (kind, title, detail) => {
    const id = toastId++;
    set((s) => ({ toasts: [...s.toasts, { id, kind, title, detail }] }));
    setTimeout(() => get().dismissToast(id), kind === "err" ? 8000 : 4000);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
});
