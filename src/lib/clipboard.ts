import { isTauri } from "./api";
import { invoke } from "@tauri-apps/api/core";

export async function writeClipboardText(text: string): Promise<void> {
  let nativeError: unknown;
  if (isTauri()) {
    try {
      await invoke("write_clipboard_text", { text });
      return;
    } catch (error) {
      nativeError = error;
    }
  }

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
    }
  }

  const input = document.createElement("textarea");
  input.value = text;
  input.readOnly = true;
  input.setAttribute("aria-hidden", "true");
  input.style.position = "fixed";
  input.style.left = "-10000px";
  input.style.top = "0";
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange()) : [];
  document.body.appendChild(input);
  let copied = false;
  try {
    input.select();
    copied = document.execCommand("copy");
  } finally {
    input.remove();
    previousFocus?.focus({ preventScroll: true });
    if (selection) {
      selection.removeAllRanges();
      for (const range of ranges) if (range.commonAncestorContainer.isConnected) selection.addRange(range);
    }
  }
  if (!copied) {
    const reason = nativeError instanceof Error ? nativeError.message : nativeError ? String(nativeError) : "";
    throw new Error(reason ? `Системный буфер обмена недоступен: ${reason}` : "Системный буфер обмена отклонил копирование");
  }
}
