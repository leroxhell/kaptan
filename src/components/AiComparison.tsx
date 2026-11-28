import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { compareAiEvidence, evidenceDiff, type EvidencePair, type EvidenceRun } from "../lib/aiComparison";
import { compactDiff } from "../lib/yamlDiff";
import type { AiEvidence, AiSource } from "../lib/aiChat";

const labels = { same: "Без изменений в снимке", changed: "Снимок изменился", new: "Получен впервые", missing: "Не получен повторно", replaced: "Другой UID — ресурс пересоздан" };
export function AiComparison({ before, after, onClose, onEvidence }: { before: EvidenceRun; after: EvidenceRun; onClose: () => void; onEvidence: (e: AiEvidence, s?: AiSource) => void }) {
  const pairs = useMemo(() => compareAiEvidence(before, after), [before, after]);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    close.current?.focus();
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  return <section aria-label="Изменения между проверками" className="absolute inset-0 z-10 flex min-h-0 flex-col bg-[var(--bg-content)]" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
    <header className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] p-3"><button ref={close} type="button" aria-label="Назад к ответу AI" onClick={onClose} className="rounded p-1.5 hover:bg-[var(--bg-hover)]"><ArrowLeft size={17} /></button><strong className="text-[12px]">Изменения между проверками</strong></header>
    <div className="shrink-0 border-b border-[var(--border)] px-4 py-3 text-[11px] text-[var(--text-2)]">Сравниваются сохранённые данные двух проверок. Отсутствующий снимок означает, что данные не получены. Logs и Events ограничены окном сбора; исчезновение строки не означает устранение ошибки. В YAML игнорируется resourceVersion.</div>
    <div className="min-h-0 flex-1 space-y-2 overflow-auto p-3">
      {!pairs.length && <p className="text-[12px] text-[var(--text-3)]">Нет снимков для сравнения. Проверьте ошибки сбора данных.</p>}
      {pairs.map((pair) => <SnapshotChange key={pair.key} pair={pair} onEvidence={onEvidence} />)}
    </div>
  </section>;
}
function SnapshotChange({ pair, onEvidence }: { pair: EvidencePair; onEvidence: (e: AiEvidence, s?: AiSource) => void }) {
  const [open, setOpen] = useState(false);
  const diff = useMemo(() => open ? evidenceDiff(pair) : null, [open, pair]);
  const lines = useMemo(() => diff ? compactDiff(diff.lines) : [], [diff]);
  const source = pair.afterSource ?? pair.beforeSource;
  return <div className="rounded-lg border border-[var(--border)] p-3 text-[11px]">
    <div className="break-all font-medium">{source?.name} · {(pair.after ?? pair.before)?.title}</div>
    <div className="mt-1 break-all text-[10px] text-[var(--text-3)]">{source?.ctx} · {source?.ns ?? "уровень кластера"}</div>
    <div className={`mt-1 ${pair.state === "missing" || pair.state === "replaced" ? "text-[var(--yellow)]" : "text-[var(--text-2)]"}`}>{labels[pair.state]}</div>
    {(pair.before?.truncated || pair.after?.truncated) && <p className="mt-1 text-[10px] text-[var(--yellow)]">Сравнение доступных фрагментов; часть данных могла не попасть в снимок.</p>}
    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-2 text-[var(--accent)]">
      {pair.before && <button type="button" className="underline" onClick={() => onEvidence(pair.before!, pair.beforeSource)}>До · {new Date(pair.before.collected_at).toLocaleTimeString()}</button>}
      {pair.after && <button type="button" className="underline" onClick={() => onEvidence(pair.after!, pair.afterSource)}>После · {new Date(pair.after.collected_at).toLocaleTimeString()}</button>}
      {pair.state === "changed" && <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="underline">{open ? "Скрыть diff" : "Показать diff"}</button>}
    </div>
    {open && diff && <div className="mt-3"><div className="mb-1 text-[10px] text-[var(--text-3)]">+{diff.additions} / −{diff.deletions}</div><pre tabIndex={0} className="max-h-72 overflow-auto rounded bg-[var(--bg-raised)] p-2 font-mono text-[10px] leading-relaxed">{lines.slice(0, 300).map((line, i) => <span key={i} className={`block min-w-max ${line.kind === "add" ? "text-[var(--green)]" : line.kind === "remove" ? "text-[var(--red)]" : "text-[var(--text-3)]"}`}>{line.kind === "gap" ? `… ${line.count} строк без изменений` : `${line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " "} ${line.text}`}</span>)}</pre>{lines.length > 300 && <p className="mt-1 text-[10px] text-[var(--text-3)]">Первые 300 строк diff. Полные доступные снимки — по кнопкам «До» и «После».</p>}</div>}
  </div>;
}
