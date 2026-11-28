import { openUrl } from "@tauri-apps/plugin-opener";
import { isTauri } from "./api";

export function safeWebUrl(value: string): string | null {
  if (!/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password && ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

export async function openWebUrl(value: string): Promise<void> {
  const url = safeWebUrl(value);
  if (!url) throw new Error("Можно открывать только HTTP- и HTTPS-адреса");
  if (isTauri()) await openUrl(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}
