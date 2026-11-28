import { create } from "zustand";
import { logQuestion, type LogQuestion, type SelectedLogs } from "../lib/logSelection";
import { resourceTarget } from "../lib/aiResource";
import type { AiResourceTarget } from "../lib/aiChat";

export interface PendingLogQuestion extends LogQuestion { id: number }
let nextLogQuestion = 0;
export const useAiPanel = create<{
  open: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  settingsRequest: number;
  openChat: () => void;
  openSettings: () => void;
  close: () => void;
  logQuestions: PendingLogQuestion[];
  askAboutLogs: (selection: SelectedLogs) => void;
  removeLogQuestion: (id: number) => void;
  clearLogQuestions: () => void;
  resource: AiResourceTarget | null;
  attachResource: (ref: Parameters<typeof resourceTarget>[0]) => void;
  clearResource: () => void;
}>((set, get) => ({
  open: false,
  busy: false,
  setBusy: (busy) => { if (get().busy !== busy) set({ busy }); },
  settingsRequest: 0,
  openChat: () => set({ open: true }),
  openSettings: () => set((state) => ({ open: true, settingsRequest: state.settingsRequest + 1 })),
  close: () => set({ open: false }),
  logQuestions: [],
  askAboutLogs: (selection) => {
    if (get().logQuestions.length >= 3) throw new Error("Уже ожидают анализа три фрагмента. Дождитесь ответа или отмените один из них в чате.");
    const request = { ...logQuestion(selection), id: ++nextLogQuestion };
    set((state) => ({ open: true, logQuestions: [...state.logQuestions, request] }));
  },
  removeLogQuestion: (id) => set((state) => ({ logQuestions: state.logQuestions.filter((q) => q.id !== id) })),
  clearLogQuestions: () => set({ logQuestions: [] }),
  resource: null,
  attachResource: (ref) => set({ open: true, resource: resourceTarget(ref) }),
  clearResource: () => set({ resource: null }),
}));
