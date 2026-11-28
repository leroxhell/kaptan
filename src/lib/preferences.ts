import { invoke } from "@tauri-apps/api/core";
import preferenceKeys from "../data/preferenceKeys.json";
import { cleanAiOptions } from "./aiOptions";
import { HELM_SOURCES_KEY, normalizeHelmSources } from "./helmSourceValidation";

export interface PreferencesSnapshot { schema: 1; values: Record<string, string> }
const keys = new Set(preferenceKeys);
const desktop = () => typeof window !== "undefined" && !!window.__TAURI_INTERNALS__;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStringArray = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === "string");
const isRecordArray = (value: unknown) => Array.isArray(value) && value.every(isRecord);

const SHAPES: Record<string, (value: unknown) => boolean> = {
  "kaptan.active": isStringArray,
  "kaptan.recentCtxs": isStringArray,
  "kaptan.favorites": isStringArray,
  "kaptan.filterMemory": (value) => value === "tab" || value === "shared",
  "kaptan.island": (value) => typeof value === "boolean",
  "kaptan.clusterAliases": (value) => isRecord(value) && Object.values(value).every(isRecord),
  "kaptan.columnWidths": (value) => isRecord(value) && Object.values(value).every((widths) =>
    isRecord(widths) && Object.values(widths).every((width) => typeof width === "number" && Number.isFinite(width))),
  "kaptan.workspaces": isRecordArray,
  "kaptan.portForwardProfiles": isRecordArray,
};

export function validPreference(key: string, value: unknown): boolean {
  return SHAPES[key]?.(value) ?? true;
}

function safeValue(key: string, raw: string): string | null {
  try {
    const value = JSON.parse(raw);
    if (!validPreference(key, value)) return null;
    if (key === HELM_SOURCES_KEY) return JSON.stringify(normalizeHelmSources(value));
    if (key === "kaptan.ai.provider.v1") {
      if (typeof value?.base_url !== "string" || typeof value?.model !== "string") return null;
      const url = new URL(value.base_url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
      const safeOptions = cleanAiOptions(value.options);
      return JSON.stringify({ base_url: value.base_url, model: value.model, ...(safeOptions ? { options: safeOptions } : {}) });
    }
    return raw;
  } catch { return null; }
}

export function capturePreferences(storage: Pick<Storage, "getItem">): PreferencesSnapshot {
  const values: Record<string, string> = {};
  for (const key of preferenceKeys) {
    const raw = storage.getItem(key);
    const safe = raw === null ? null : safeValue(key, raw);
    if (safe !== null) values[key] = safe;
  }
  return { schema: 1, values };
}

export function restorePreferences(storage: Pick<Storage, "getItem" | "setItem">, snapshot: PreferencesSnapshot | null) {
  if (!snapshot || snapshot.schema !== 1 || !snapshot.values || typeof snapshot.values !== "object") return;
  for (const [key, raw] of Object.entries(snapshot.values)) {
    if (!keys.has(key) || typeof raw !== "string" || storage.getItem(key) !== null) continue;
    const safe = safeValue(key, raw);
    if (safe !== null) storage.setItem(key, safe);
  }
}

let ready: Promise<void> | undefined;
let queue: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;

export async function initializePreferences(): Promise<void> {
  if (!desktop()) return;
  ready ??= invoke<PreferencesSnapshot | null>("load_preferences_backup")
    .then((snapshot) => restorePreferences(localStorage, snapshot))
    .catch((error) => { ready = undefined; throw error; });
  await ready;
}

export async function flushPreferences(): Promise<void> {
  if (!desktop()) return;
  clearTimeout(timer);
  await initializePreferences();
  const snapshot = capturePreferences(localStorage);
  const next = queue.catch(() => {}).then(() => invoke<void>("save_preferences_backup", { snapshot }));
  queue = next;
  await next;
}

export function savePreference(key: string, value: string) {
  localStorage.setItem(key, value);
  if (!desktop() || !keys.has(key)) return;
  clearTimeout(timer);
  timer = setTimeout(() => { void flushPreferences().catch(() => {
    console.warn("Kaptan preferences backup could not be saved.");
  }); }, 250);
}
