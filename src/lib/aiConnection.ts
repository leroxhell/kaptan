import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./api";
import { AI_SETTINGS_KEY, DEFAULT_AI_SETTINGS, storedAiSettings, validateAiSettings, type AiSettings } from "./aiChat";
import { savePreference } from "./preferences";

export type AiConnection = AiSettings & { api_key: string };
export const aiConnectionStore = {
  desktop: isTauri,
  load: () => invoke<AiConnection | null>("load_ai_connection"),
  save: (connection: AiConnection) => invoke<void>("save_ai_connection", { connection }),
};

export function localAiSettings(): AiSettings {
  try { return storedAiSettings(JSON.parse(localStorage.getItem(AI_SETTINGS_KEY) ?? "null")); }
  catch { return { ...DEFAULT_AI_SETTINGS }; }
}

export function normalizeAiConnection(connection: AiConnection): AiConnection {
  const next: AiConnection = { base_url: connection.base_url.trim().replace(/\/+$/, ""), model: connection.model.trim(), api_key: connection.api_key.trim(), ...(connection.options ? { options: { context_tokens: connection.options.context_tokens, thinking: connection.options.thinking, ...(connection.options.max_tool_calls !== undefined ? { max_tool_calls: connection.options.max_tool_calls } : {}), ...(connection.options.time_limit_minutes !== undefined ? { time_limit_minutes: connection.options.time_limit_minutes } : {}), ...(connection.options.knowledge?.trim() ? { knowledge: connection.options.knowledge } : {}) } } : {}) };
  const error = validateAiSettings(next);
  if (error) throw new Error(error);
  const keyError = validateAiApiKey(next.api_key);
  if (keyError) throw new Error(keyError);
  return next;
}

export function validateAiApiKey(apiKey: string): string | null {
  return new TextEncoder().encode(apiKey).length > 8192 || /[\u0000-\u001f\u007f]/.test(apiKey) ? "Некорректный API key." : null;
}

export function sameAiEndpoint(a: string, b: string): boolean {
  try { return new URL(a.trim()).href.replace(/\/+$/, "") === new URL(b.trim()).href.replace(/\/+$/, ""); }
  catch { return a.trim() === b.trim(); }
}

export async function loadAiConnection(): Promise<AiConnection> {
  if (aiConnectionStore.desktop()) {
    const saved = await aiConnectionStore.load();
    if (saved) return normalizeAiConnection(saved);
  }
  return { ...localAiSettings(), api_key: "" };
}

export async function saveAiConnection(connection: AiConnection): Promise<{ connection: AiConnection; warning?: string }> {
  const next = normalizeAiConnection(connection);
  if (aiConnectionStore.desktop()) await aiConnectionStore.save(next);
  try { savePreference(AI_SETTINGS_KEY, JSON.stringify({ base_url: next.base_url, model: next.model, ...(next.options ? { options: next.options } : {}) })); }
  catch {
    if (!aiConnectionStore.desktop()) throw new Error("Не удалось сохранить настройки AI на этом устройстве.");
    return { connection: next, warning: "Подключение к AI сохранено в локальный файл, но копию в настройках интерфейса сохранить не удалось." };
  }
  return { connection: next };
}
