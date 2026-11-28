import { savePreference, validPreference } from "../../lib/preferences";
import { toast } from "./index";

export function loadJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    if (!v) return fallback;
    const parsed: unknown = JSON.parse(v);
    if (validPreference(key, parsed)) return parsed as T;
    console.warn(`Ignoring stored ${key}: unexpected shape`);
    return fallback;
  } catch {
    return fallback;
  }
}

let preferenceSaveFailed = false;
export function persist(key: string, value: unknown) {
  try { savePreference(key, JSON.stringify(value)); preferenceSaveFailed = false; }
  catch {
    if (!preferenceSaveFailed) toast("err", "Не удалось сохранить настройки", "Изменения действуют до конца сеанса. Локальное хранилище недоступно или переполнено.");
    preferenceSaveFailed = true;
  }
}

let appearanceSaveFailed = false;
export function saveAppearance(key: string, value: unknown) {
  try { savePreference(key, JSON.stringify(value)); appearanceSaveFailed = false; }
  catch {
    if (!appearanceSaveFailed) toast("err", "Не удалось сохранить оформление", "Изменения действуют до конца сеанса. Локальное хранилище недоступно или переполнено.");
    appearanceSaveFailed = true;
  }
}

let seq = 1;
export const nextSeq = () => seq++;
