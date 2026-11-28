import { useEffect, useState } from "react";
import { Check, Circle, CircleAlert, CircleMinus } from "lucide-react";
import type { AiEvent, AiPlanStep, AiStats } from "../lib/aiChat";
import { Spinner } from "../ui/prims";

type Step = Extract<AiEvent, { type: "tool" }>;
export function AiInvestigation({ plan, steps, stats, busy, complete, status, startedAt, snapshots }: { plan?: AiPlanStep[]; steps: Step[]; stats?: AiStats; busy: boolean; complete?: boolean; status: string; startedAt: number; snapshots: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { if (!busy) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [busy]);
  const seconds = Math.max(0, Math.round(busy ? (now - startedAt) / 1000 : (stats?.elapsed_ms ?? 0) / 1000));
  const partial = steps.some((s) => ["error", "partial", "skipped"].includes(s.state));
  return <div className="rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] px-3 py-2.5">
    {plan && <ol aria-label="План проверки" className="mb-2 space-y-1 text-[11px]">{plan.map((p, i) => <li key={i} className="flex items-start gap-2">
      {p.status === "done" ? <Check size={12} className="mt-0.5 shrink-0 text-[var(--green)]" /> : p.status === "in_progress" && busy ? <Spinner size={12} /> : p.status === "skipped" ? <CircleMinus size={12} className="mt-0.5 shrink-0 text-[var(--text-3)]" /> : <Circle size={12} className="mt-0.5 shrink-0 text-[var(--text-3)]" />}
      <span className={p.status === "done" ? "text-[var(--text-3)] line-through decoration-[var(--text-3)]/50" : p.status === "skipped" ? "text-[var(--text-3)]" : "text-[var(--text)]"}>{p.step}</span>
    </li>)}</ol>}
    {busy && <div className="mb-2 flex items-start gap-2 text-[11px]" role="status"><Spinner size={13} /><span className="min-w-0 break-words text-[var(--text)]">{status || "Подготовка проверки…"}</span></div>}
    <details>
      <summary className="cursor-pointer text-[11px] text-[var(--text-2)]">{busy ? "Проверка" : !complete ? "Проверка прервана" : partial ? "Проверка · данные собраны частично" : "Проверка завершена"}<span className="ml-1 text-[var(--text-3)]"> · шагов: {steps.length} · снимков: {snapshots}{seconds > 0 ? ` · ${seconds} с` : ""}</span></summary>
      <div className="mt-3 space-y-2.5">{steps.map((step) => <div key={step.id} className="text-[11px]">
        <div className="flex items-start gap-2">{step.state === "running" ? <Spinner size={12} /> : ["error", "partial"].includes(step.state) ? <CircleAlert size={12} className="mt-0.5 shrink-0 text-[var(--yellow)]" /> : step.state === "skipped" ? <CircleMinus size={12} className="mt-0.5 shrink-0 text-[var(--text-3)]" /> : <Check size={12} className="mt-0.5 shrink-0 text-[var(--green)]" />}<span className="min-w-0 break-words text-[var(--text-2)]">{step.label}{step.cached ? " · снимок использован повторно" : step.state === "skipped" ? " · пропущен" : ""}</span></div>
        {step.details?.length ? <div className="ml-5 mt-1 space-y-0.5 text-[10px] text-[var(--text-3)]">{step.details.map((d, i) => <div key={i} className={d.state === "partial" ? "text-[var(--yellow)]" : ""}>{d.label}{d.error ? ` · ${d.error}` : d.state === "partial" ? " · частично" : " · собрано"}</div>)}</div> : null}
        {step.reason && <p className="ml-5 mt-1 break-words text-[var(--text-3)]">{step.reason}</p>}
        {step.error && <p className="ml-5 mt-1 break-words text-[var(--yellow)]">{step.error}</p>}
      </div>)}</div>
      {stats && <div className="mt-3 border-t border-[var(--border)] pt-2 text-[10px] leading-5 text-[var(--text-3)]">
        <div>Запросов к модели: {stats.model_calls} · повторных чтений: {stats.cached_reads}{stats.compactions ? ` · контекст сокращён в запросах: ${stats.compactions}` : ""}</div>
        <div>Оценка размера последнего запроса: ≈{stats.estimated_tokens.toLocaleString()} / {stats.context_tokens.toLocaleString()} токенов. Часть места зарезервирована для ответа.</div>
        {stats.usage_available && <div>Использование по данным сервера: входных токенов {stats.input_tokens.toLocaleString()} · выходных {stats.output_tokens.toLocaleString()}</div>}
      </div>}
    </details>
  </div>;
}
