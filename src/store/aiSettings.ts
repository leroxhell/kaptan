import { create } from "zustand";
import { loadAiConnection, localAiSettings, saveAiConnection } from "../lib/aiConnection";
import type { AiSettings } from "../lib/aiChat";
import { beginActivity } from "./activity";

export const useAiSettings = create<{
  settings: AiSettings;
  apiKey: string;
  ready: boolean;
  loadError: string;
  revision: number;
  load: (again?: boolean) => Promise<void>;
  save: (draft: AiSettings, apiKey: string) => Promise<{ warning?: string }>;
}>((set, get) => {
  let loading: Promise<void> | null = null;
  const load = (again = false): Promise<void> => {
    if (get().ready && !again) return Promise.resolve();
    if (loading && !again) return loading;
    set({ loadError: "" });
    loading = loadAiConnection()
      .then((connection) => {
        set({
          settings: { base_url: connection.base_url, model: connection.model, ...(connection.options ? { options: connection.options } : {}) },
          apiKey: connection.api_key,
          ready: true,
        });
      })
      .catch((cause) => {
        set({ loadError: cause instanceof Error ? cause.message : String(cause) });
      })
      .finally(() => { loading = null; });
    return loading;
  };
  return {
    settings: localAiSettings(),
    apiKey: "",
    ready: false,
    loadError: "",
    revision: 0,
    load,
    save: async (draft, apiKey) => {
      const finish = beginActivity("Сохранение настроек AI");
      try {
        const { connection, warning } = await saveAiConnection({ ...draft, api_key: apiKey });
        set({
          settings: { base_url: connection.base_url, model: connection.model, ...(connection.options ? { options: connection.options } : {}) },
          apiKey: connection.api_key,
          ready: true,
          revision: get().revision + 1,
        });
        return { warning };
      } finally {
        finish();
      }
    },
  };
});
