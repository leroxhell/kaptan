import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./api";

export function reportFrontend(level: "crash" | "warning", title: string, detail?: string): void {
  if (!isTauri()) return;
  const request = { level, title: title.slice(0, 300), detail: detail?.slice(0, 8000) ?? null };
  void invoke("frontend_report", request).catch(() => {});
}
