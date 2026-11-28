import { Copy, ExternalLink } from "lucide-react";
import { writeClipboardText } from "../lib/clipboard";
import { hasSelectionInside } from "../lib/textSelection";
import { openWebUrl, safeWebUrl } from "../lib/webUrl";
import { toast } from "../store/app";

export async function copyValue(value: string, title = "Скопировано") {
  try { await writeClipboardText(value); toast("ok", title); }
  catch (error) { toast("err", "Не удалось скопировать", String(error)); }
}

export function CopyableValue({ value, url, label = value }: { value: string; url?: string | null; label?: string }) {
  const href = url ? safeWebUrl(url) : null;
  return <span className="inline-flex max-w-full items-center gap-1.5 group" data-detail-keep-open>
    {href ? <a href={href} target="_blank" rel="noopener noreferrer" draggable={false}
      title={`Открыть ${href}`} className="selectable min-w-0 truncate text-[var(--accent)] hover:underline"
      onClick={(event) => {
        event.preventDefault(); event.stopPropagation();
        if (event.detail > 0 && hasSelectionInside(event.currentTarget)) return;
        void openWebUrl(href).catch((error) => toast("err", "Не удалось открыть браузер", String(error)));
      }} onDoubleClick={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onContextMenu={(event) => event.stopPropagation()}>{label}</a>
      : <span className="selectable min-w-0 truncate" title={value}>{label}</span>}
    {href && <ExternalLink size={10} className="shrink-0 text-[var(--text-3)]" aria-hidden />}
    <button type="button" title={href ? "Копировать URL" : "Копировать значение"} aria-label={href ? `Копировать URL ${value}` : `Копировать ${value}`}
      className="shrink-0 p-1 text-[var(--text-3)] hover:text-[var(--text)] focus-visible:text-[var(--accent)]"
      onClick={(event) => { event.stopPropagation(); void copyValue(value, href ? "URL скопирован" : "Скопировано"); }}
      onDoubleClick={(event) => event.stopPropagation()}><Copy size={11} /></button>
  </span>;
}
