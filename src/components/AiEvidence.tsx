import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, ExternalLink } from "lucide-react";
import type { AiEvidence, AiSource } from "../lib/aiChat";
import { writeClipboardText } from "../lib/clipboard";
import { Btn, IconBtn } from "../ui/prims";
import { useApp } from "../store/app";
import { resolveLogAppearance } from "../lib/consoleAppearance";
import { useConsoleFont } from "../ui/useConsoleFont";

export interface EvidenceSelection { evidence: AiEvidence; start?: number; end?: number }

export function AiEvidenceView({ selection, source, onClose, onOpenSource }: { selection: EvidenceSelection; source?: AiSource; onClose: () => void; onOpenSource: (source: AiSource) => void }) {
  const { evidence, start, end } = selection;
  const theme = useApp((s) => s.theme);
  const savedAppearance = useApp((s) => s.logAppearance);
  const appearance = resolveLogAppearance(savedAppearance, theme);
  const font = useConsoleFont(appearance.fontFamily);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const first = useRef<HTMLSpanElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    close.current?.focus();
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => { first.current?.scrollIntoView({ block: "center" }); }, [evidence.id, start, font.ready]);
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 1800); return () => clearTimeout(timer); }, [copied]);
  const copy = async () => {
    try { await writeClipboardText(evidence.text); setCopied(true); setError(""); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось скопировать снимок."); }
  };
  const time = new Date(evidence.collected_at);
  return <section className="absolute inset-0 z-10 flex min-h-0 flex-col bg-[var(--bg-content)]" aria-label="Собранные данные" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
    <header className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] p-3">
      <button ref={close} type="button" aria-label="Назад к проверке" onClick={onClose} className="rounded p-1.5 hover:bg-[var(--bg-hover)]"><ArrowLeft size={17} /></button>
      <div className="min-w-0 flex-1"><strong className="block truncate text-[12px]">[{evidence.id}] {evidence.title}</strong><span className="text-[10px] text-[var(--text-3)]">Собрано {Number.isNaN(time.getTime()) ? evidence.collected_at : time.toLocaleString()}</span></div>
      <IconBtn title={copied ? "Скопировано" : "Копировать снимок"} onClick={() => void copy()}>{copied ? <Check size={15} /> : <Copy size={15} />}</IconBtn>
    </header>
    <div className="shrink-0 border-b border-[var(--border)] px-4 py-2 text-[11px] text-[var(--text-2)]">
      {source && <><div className="break-all">{source.ctx} · {source.ns ?? "уровень кластера"} · {source.name}</div><div className="mt-1 break-all text-[10px] text-[var(--text-3)]">UID: {source.uid}</div></>}
      <p className="mt-1">Сохранённый снимок из этой проверки.{evidence.truncated ? " Ограниченный фрагмент: часть данных могла не попасть в снимок." : ""}</p>
    </div>
    <pre tabIndex={0} aria-label="Снимок данных с номерами строк" className="min-h-0 flex-1 overflow-auto py-3" style={{ fontFamily: appearance.fontFamily, fontSize: appearance.fontSize, lineHeight: appearance.lineHeight }}>{evidence.text.split("\n").map((line, i) => <span ref={i + 1 === start ? first : undefined} key={i} className={`flex min-w-max px-3 ${start && i + 1 >= start && i + 1 <= (end ?? start) ? "bg-[var(--accent-soft)]" : ""}`}><span aria-hidden="true" className="mr-4 inline-block w-8 shrink-0 select-none text-right text-[var(--text-3)]">{i + 1}</span><span>{line || " "}{"\n"}</span></span>)}</pre>
    <footer className="shrink-0 border-t border-[var(--border)] p-3">{source && <Btn onClick={() => onOpenSource(source)}><ExternalLink size={13} /> Открыть текущий ресурс</Btn>}{error && <p role="alert" className="mt-2 text-[11px] text-[var(--red)]">{error}</p>}</footer>
  </section>;
}
