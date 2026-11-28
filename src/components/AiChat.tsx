import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Copy, ExternalLink, MessageCircle, Plus, Settings2, ShieldCheck, Square, X } from "lucide-react";
import { AiComparison } from "./AiComparison";
import { resourceRef, resourceScope, sameAiResource } from "../lib/aiResource";
const AiAnswer = lazy(() => import("./AiAnswer").then((m) => ({ default: m.AiAnswer })));
import { AiEvidenceView, type EvidenceSelection } from "./AiEvidence";
import { AiInvestigation } from "./AiInvestigation";
import { AiConnectionForm } from "./AiConnectionForm";
import { ReadOnlyBadge } from "../ui/ReadOnlyBadge";
import { writeClipboardText } from "../lib/clipboard";
import { useApp } from "../store/app";
import { useAiPanel, type PendingLogQuestion } from "../store/aiPanel";
import { useAiSettings } from "../store/aiSettings";
import { Btn, IconBtn, Spinner } from "../ui/prims";
import { aiHistory, aiMessageError, captureAiScope, forgetAiInvestigations, runAiTurn, sameAiScope, validateAiScope, validateAiSettings, type AiPlanStep, type AiResourceTarget, type AiEvidence, type AiStats, type AiEvent, type AiHistory, type AiScope, type AiSource } from "../lib/aiChat";

type Step = Extract<AiEvent, { type: "tool" }>;
interface Turn { id: string; resource?: AiResourceTarget; comparisonId?: string; question: string; answer: string; draft?: string; plan?: AiPlanStep[]; steps: Step[]; sources: AiSource[]; scope: AiScope; evidence: AiEvidence[]; stats?: AiStats; resumeId?: string; startedAt: number; log?: PendingLogQuestion; error?: string; stopped?: boolean; limited?: boolean; limitReason?: string; complete?: boolean; at: string }

const CONTINUE_QUESTION = "Продолжи предыдущее расследование: проверь то, что не успел, и дополни вывод. Не повторяй уже проверенное.";

export default function AiChat() {
  const active = useApp((s) => s.active);
  const namespaces = useApp((s) => s.namespaces);
  const open = useAiPanel((s) => s.open);
  const closeChat = useAiPanel((s) => s.close);
  const settingsRequest = useAiPanel((s) => s.settingsRequest);
  const logQuestions = useAiPanel((s) => s.logQuestions);
  const pendingLog = logQuestions[0];
  const attached = useAiPanel((s) => s.resource);
  const seenSettingsRequest = useRef(0);
  const settings = useAiSettings((s) => s.settings);
  const apiKey = useAiSettings((s) => s.apiKey);
  const connectionReady = useAiSettings((s) => s.ready);
  const loadError = useAiSettings((s) => s.loadError);
  const revision = useAiSettings((s) => s.revision);
  const [showSettings, setShowSettings] = useState(!useAiSettings.getState().settings.model);
  const [scope, setScope] = useState<AiScope | null>(null);
  const [scopeSelection, setScopeSelection] = useState<AiScope | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { useAiPanel.getState().setBusy(busy); }, [busy]);
  const [runningIndex, setRunningIndex] = useState<number | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [selectedEvidence, setSelectedEvidence] = useState<(EvidenceSelection & { source?: AiSource }) | null>(null);
  const evidenceHandlers = useRef(new WeakMap<AiSource[], (selection: EvidenceSelection) => void>());
  const openEvidenceFor = useCallback((sources: AiSource[]) => {
    let handler = evidenceHandlers.current.get(sources);
    if (!handler) {
      handler = (selection) => setSelectedEvidence({ ...selection, source: sources.find((s) => s.id === selection.evidence.resource_id) });
      evidenceHandlers.current.set(sources, handler);
    }
    return handler;
  }, []);
  const [comparison, setComparison] = useState<{ before: string; after: string } | null>(null);
  const [copiedTurn, setCopiedTurn] = useState<number | null>(null);
  const controller = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const currentScope = useMemo(() => captureAiScope(active, namespaces), [active, namespaces]);
  const composerScope = attached ? resourceScope(attached) : scope ?? currentScope;
  const shownScope = busy && runningIndex != null ? turns[runningIndex]?.scope ?? composerScope : composerScope;
  const comparedBefore = comparison ? turns.find((t) => t.id === comparison.before) : undefined;
  const comparedAfter = comparison ? turns.find((t) => t.id === comparison.after) : undefined;
  const changed = !attached && !!scopeSelection && !sameAiScope(scopeSelection, currentScope);
  const scopeError = validateAiScope(composerScope);

  useEffect(() => { if (open) void useAiSettings.getState().load(); }, [open]);
  useEffect(() => {
    if (!connectionReady) return;
    setShowSettings(!useAiSettings.getState().settings.model || seenSettingsRequest.current > 0);
  }, [connectionReady]);
  const seenRevision = useRef(revision);
  useEffect(() => {
    if (seenRevision.current === revision) return;
    seenRevision.current = revision;
    reset(false);
  }, [revision]);

  useEffect(() => {
    if (seenSettingsRequest.current === settingsRequest || busy) return;
    seenSettingsRequest.current = settingsRequest;
    setShowSettings(true); setError("");
  }, [settingsRequest, busy]);

  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (!attached) return;
    setInput((value) => value || "Проанализируй состояние ресурса. Если есть проблема — кратко объясни причину и что проверить.");
    setError(""); inputRef.current?.focus();
  }, [attached]);
  useEffect(() => {
    if (open && !showSettings) inputRef.current?.focus();
  }, [open, showSettings]);
  useEffect(() => {
    if (nearBottom.current) messagesRef.current?.scrollTo({ top: messagesRef.current.scrollHeight });
  }, [turns, status, open]);

  const reset = (clearPending = true) => {
    controller.current?.abort(); controller.current = null;
    setSelectedEvidence(null); setComparison(null); setBusy(false); setRunningIndex(null); setTurns([]); setScope(null); setScopeSelection(null); setStatus(""); setError(""); nearBottom.current = true;
    void forgetAiInvestigations(turns.flatMap((t) => t.resumeId ? [t.resumeId] : [])).catch(() => setError("Чат очищен локально, но backend не смог удалить данные для восстановления. Они станут недоступны через 5 минут."));
    if (clearPending) { useAiPanel.getState().clearLogQuestions(); useAiPanel.getState().clearResource(); }
  };
  const updateTurn = (index: number, change: (turn: Turn) => Turn) => setTurns((all) => all.map((t, i) => i === index ? change(t) : t));
  const send = async (log?: PendingLogQuestion, resumeIndex?: number, recheckIndex?: number, followUp?: { question: string; from: Turn }) => {
    if (controller.current || busy || (resumeIndex == null && recheckIndex == null && !log && !followUp && changed) || !connectionReady) return;
    const resuming = resumeIndex == null ? undefined : turns[resumeIndex];
    const rechecking = recheckIndex == null ? undefined : turns[recheckIndex];
    if (recheckIndex != null && !rechecking?.resource) return;
    const target = followUp ? followUp.from.resource : resuming ? resuming.resource : rechecking ? rechecking.resource : log ? undefined : attached ?? undefined;
    const question = followUp?.question ?? resuming?.question ?? rechecking?.question ?? log?.question ?? input.trim();
    const targetScope = followUp?.from.scope ?? resuming?.scope ?? rechecking?.scope ?? log?.scope ?? (target ? resourceScope(target) : composerScope);
    const validation = validateAiSettings(settings) ?? validateAiScope(targetScope) ?? aiMessageError(question);
    if (validation) { setError(validation); if (validateAiSettings(settings)) setShowSettings(true); return; }
    const captured = captureAiScope(targetScope.contexts, targetScope.namespaces);
    const history: AiHistory[] = log || rechecking ? [] : turns.filter((t) => t.complete && sameAiScope(t.scope, captured) && sameAiResource(t.resource, target)).flatMap((t) => [{ role: "user" as const, content: t.question }, { role: "assistant" as const, content: t.answer }]);
    let nextTurns = resuming ? turns : turns.slice(-19);
    if (rechecking && !nextTurns.includes(rechecking)) nextTurns = [rechecking, ...turns.slice(-18)];
    const index = resumeIndex ?? nextTurns.length;
    const c = new AbortController(); controller.current = c;
    setRunningIndex(index);
    if (log) useAiPanel.getState().removeLogQuestion(log.id);
    else if (!resuming && !rechecking && !followUp) setInput("");
    setScope(captured); setScopeSelection(currentScope); setBusy(true); setError(""); setStatus("Подключение…"); nearBottom.current = true;
    if (resuming) updateTurn(index, (t) => ({ ...t, error: undefined, stopped: false, answer: "", draft: undefined, complete: false, limited: false, limitReason: undefined, startedAt: Date.now() }));
    else setTurns([...nextTurns, { id: crypto.randomUUID(), resource: target, comparisonId: rechecking?.id, question, answer: "", steps: [], sources: [], evidence: [], startedAt: Date.now(), scope: captured, log, at: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }]);
    try {
      await runAiTurn({ config: { ...settings, api_key: apiKey }, scope: captured, history: resuming ? [] : aiHistory(history), message: question, ...(target ? { resource: target } : {}), ...(resuming?.resumeId ? { resume_id: resuming.resumeId } : {}) }, (event) => {
        if (controller.current !== c) return;
        if (event.type === "status") setStatus(event.message);
        else if (event.type === "tool") {
          if (event.state === "running") setStatus(event.label);
          updateTurn(index, (t) => ({ ...t, steps: [...t.steps.filter((s) => s.id !== event.id), event].sort((a, b) => a.id - b.id) }));
        } else if (event.type === "sources") updateTurn(index, (t) => ({ ...t, sources: event.sources }));
        else if (event.type === "answer") updateTurn(index, (t) => ({ ...t, answer: event.text, draft: undefined, limited: event.limited, limitReason: event.limit_reason }));
        else if (event.type === "draft") updateTurn(index, (t) => ({ ...t, draft: event.text || undefined }));
        else if (event.type === "plan") updateTurn(index, (t) => ({ ...t, plan: event.steps }));
        else if (event.type === "checkpoint") updateTurn(index, (t) => ({ ...t, resumeId: event.id, ...(event.resumed ? { evidence: [], sources: [], steps: t.steps.filter((s) => s.id < event.next_step) } : {}) }));
        else if (event.type === "evidence") updateTurn(index, (t) => ({ ...t, evidence: [...t.evidence.filter((e) => e.id !== event.evidence.id), event.evidence] }));
        else if (event.type === "stats") updateTurn(index, (t) => ({ ...t, stats: event.stats }));
        else if (event.type === "done") updateTurn(index, (t) => ({ ...t, complete: true, resumeId: undefined }));
      }, c.signal);
    } catch (e) {
      if (controller.current === c) updateTurn(index, (t) => ({ ...t, draft: undefined, stopped: c.signal.aborted, error: c.signal.aborted ? undefined : e instanceof Error ? e.message : String(e), steps: t.steps.map((s) => s.state === "running" ? { ...s, state: "error", error: c.signal.aborted ? "Остановлено" : "Прервано" } : s) }));
    } finally {
      if (controller.current === c) { controller.current = null; setBusy(false); setRunningIndex(null); setStatus(""); inputRef.current?.focus(); }
    }
  };
  useEffect(() => {
    if (open && pendingLog && connectionReady && !busy && !showSettings) void send(pendingLog);
  }, [open, pendingLog, connectionReady, busy, showSettings]);
  useEffect(() => { if (copiedTurn == null) return; const timer = setTimeout(() => setCopiedTurn(null), 1800); return () => clearTimeout(timer); }, [copiedTurn]);
  const copyAnswer = async (index: number) => {
    try { await writeClipboardText(turns[index].answer); setCopiedTurn(index); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось скопировать ответ."); }
  };
  const viewSource = useCallback((s: AiSource) => { useApp.getState().openObject(s); closeChat(); }, [closeChat]);
  const sourceQuestion = (s: AiSource) => {
    try { useAiPanel.getState().attachResource(s); inputRef.current?.focus(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const editTurn = (turn: Turn) => {
    if (turn.resource) useAiPanel.getState().attachResource(resourceRef(turn.resource));
    else useAiPanel.getState().clearResource();
    setScope(turn.scope); setScopeSelection(currentScope); setInput(turn.question); inputRef.current?.focus();
  };


  return <>
    <aside id="ai-assistant-panel" role="region" aria-label="AI-ассистент" hidden={!open} data-detail-keep-open className="ai-chat-panel fixed bottom-9 right-4 z-40 flex w-[500px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--bg-content)] text-[var(--text)] shadow-2xl" style={{ height: "min(760px, calc(100dvh - 76px))" }}>
      <div inert={!!selectedEvidence || !!comparison} className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] px-4 py-3">
        <MessageCircle size={18} className="text-[var(--accent)]" /><strong className="text-[13px]">AI-ассистент</strong>
        <ReadOnlyBadge />
        <span className="flex-1" />
        <IconBtn title="Новый чат (очищает переписку)" onClick={() => reset()} disabled={busy}><Plus size={16} /></IconBtn>
        <IconBtn title="Настройки AI" onClick={() => useApp.getState().openSettings("ai")}><Settings2 size={16} /></IconBtn>
        <IconBtn title="Закрыть AI-ассистента" onClick={closeChat}><X size={17} /></IconBtn>
      </header>
      {!!logQuestions.length && <div role="status" className="shrink-0 border-b border-[var(--border)] bg-[var(--accent-soft)] px-4 py-2 text-[11px]">
        <div>Фрагментов в очереди: {logQuestions.length}. {showSettings ? "Сохраните настройки — анализ начнётся автоматически." : busy ? "Анализ начнётся после текущего ответа." : "Подготовка анализа…"}</div>
        {logQuestions.map((q) => <div key={q.id} className="mt-1 flex items-center gap-2"><span title={q.origin} className="min-w-0 flex-1 truncate">{q.origin}</span><button type="button" aria-label="Отменить анализ выделенного фрагмента" className="shrink-0 underline" onClick={() => useAiPanel.getState().removeLogQuestion(q.id)}>Отменить</button></div>)}
      </div>}
      {showSettings ? <div className="min-h-0 flex-1 overflow-auto p-4 text-[12px]">
        <h2 className="mb-1 text-[14px] font-semibold">Подключение модели</h2>
        <p className="mb-4 leading-relaxed text-[var(--text-2)]">OpenAI-совместимый Chat Completions API. Модель и сервер должны поддерживать function calling.</p>
        <AiConnectionForm onSaved={() => setShowSettings(false)} />
      </div> : <>
        <div className="shrink-0 border-b border-[var(--border)] bg-[var(--bg-raised)] px-4 py-2.5 text-[11px]">
          <div className="truncate font-medium" title={settings.model}>{settings.model || "Модель не настроена"}</div>
          <details className="mt-1 text-[var(--text-2)]"><summary className="cursor-pointer">context: {shownScope.contexts.length} · {shownScope.namespaces.length ? shownScope.namespaces.join(", ") : "Все namespaces"}</summary><div className="mt-1 max-h-24 overflow-auto break-all">{shownScope.contexts.map((c) => <div key={c}>{c}</div>)}<div className="mt-1 text-[var(--text-3)]">Включая кластерные ресурсы. Область зафиксирована для этого анализа и уточняющих вопросов.</div></div></details>
          {busy && attached && !sameAiResource(turns[runningIndex ?? -1]?.resource, attached) && <p className="mt-1 text-[var(--yellow)]">Внизу прикреплён ресурс для следующего вопроса. Текущая проверка продолжает работать в своей области.</p>}
          {changed && <div className="mt-2 text-[var(--yellow)]">Выбор изменился. {busy ? "Этот анализ использует исходную область." : "Начните новый чат, чтобы использовать текущий выбор."}{!busy && <button type="button" onClick={() => reset()} className="ml-1 underline">Новый чат</button>}</div>}
          {scopeError && <div className="mt-2 text-[var(--yellow)]">{scopeError}</div>}
        </div>
        <div ref={messagesRef} onScroll={(e) => { const el = e.currentTarget; nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90; }} className="min-h-0 flex-1 overflow-auto overscroll-contain px-4 py-4" aria-busy={busy}>
          {!turns.length && <div className="flex min-h-full flex-col justify-center gap-4 pb-6">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]"><ShieldCheck size={22} /></div>
            <div><h2 className="text-[15px] font-semibold">{attached ? "Ресурс прикреплён" : "Разберитесь в проблеме с данными кластера"}</h2><p className="mt-2 text-[12px] leading-relaxed text-[var(--text-2)]">{attached ? "Напишите вопрос об этом объекте. Kaptan проверит его UID, соберёт диагностику и передаст модели данные именно этого ресурса." : "Спросите о ресурсе. Ассистент найдёт его, соберёт связанную диагностику и кратко объяснит проблему со ссылками на конкретные данные."}</p></div>
            {(attached ? ["Почему не работает?", "Проверь текущее состояние и укажи проблемы, если они есть."] : ["Почему Pod payments-api не запускается?", "Почему PVC data-postgres-0 в Pending?"]).map((q) => <button key={q} type="button" onClick={() => { setInput(q); inputRef.current?.focus(); }} className="rounded-lg border border-[var(--border)] px-3 py-2.5 text-left text-[12px] hover:bg-[var(--bg-hover)]">{q}</button>)}
            <p className="text-[11px] leading-relaxed text-[var(--text-3)]">Отправляя вопрос, вы разрешаете сбор данных в указанной выше области и передачу очищенных данных настроенной модели. Изменить кластер ассистент не может.</p>
          </div>}
          {turns.map((turn, index) => <article key={turn.id} className="mb-6 space-y-3 text-[12px]">
            <div className="ml-8 rounded-xl rounded-br-sm bg-[var(--accent-soft)] px-3 py-2.5 whitespace-pre-wrap break-words">{turn.log ? <>
              <div>Объясни выделенный фрагмент лога.</div>
              <div className="mt-1 break-all text-[10px] text-[var(--text-2)]">{turn.log.origin}</div>
              <details className="mt-2"><summary className="cursor-pointer text-[11px]">Выделенный фрагмент{turn.log.shortened ? " · сокращён" : ""}</summary><pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px]">{turn.log.excerpt}</pre></details>
            </> : <>{turn.resource && <ResourceAttachment resource={turn.resource} />}<div>{turn.question}</div></>}</div>
            <div className="flex items-center gap-2 text-[10px] text-[var(--text-3)]"><ShieldCheck size={12} /> Kaptan AI <span>{turn.at}</span></div>
            {(turn.steps.length > 0 || (busy && index === runningIndex) || turn.stats) && <AiInvestigation plan={turn.plan} complete={turn.complete} steps={turn.steps} stats={turn.stats} busy={busy && index === runningIndex} status={status} startedAt={turn.startedAt} snapshots={turn.evidence.length} />}
            {!turn.answer && turn.draft && <Suspense fallback={<p className="whitespace-pre-wrap text-[12.5px]">{turn.draft}</p>}><div aria-live="off" className="ai-draft"><AiAnswer text={turn.draft} sources={turn.sources} evidence={turn.evidence} onOpenSource={viewSource} onOpenEvidence={openEvidenceFor(turn.sources)} /></div></Suspense>}
            {turn.answer && <><Suspense fallback={<p className="whitespace-pre-wrap text-[12.5px]">{turn.answer}</p>}><AiAnswer text={turn.answer} sources={turn.sources} evidence={turn.evidence} onOpenSource={viewSource} onOpenEvidence={openEvidenceFor(turn.sources)} /></Suspense><button type="button" onClick={() => void copyAnswer(index)} className="flex items-center gap-1.5 text-[10px] text-[var(--text-3)] hover:text-[var(--text)]"><Copy size={11} />{copiedTurn === index ? "Скопировано" : "Копировать ответ"}</button></>}
            {!!turn.evidence.length && <details className="text-[11px]"><summary className="cursor-pointer text-[var(--text-2)]">Собранные данные · {turn.evidence.length}</summary><div className="mt-2 max-h-44 space-y-1 overflow-auto">{turn.evidence.map((e) => <button key={e.id} type="button" onClick={() => setSelectedEvidence({ evidence: e, source: turn.sources.find((s) => s.id === e.resource_id) })} className="block w-full rounded border border-[var(--border)] px-2 py-1.5 text-left hover:bg-[var(--bg-hover)]"><span className="text-[var(--accent)]">[{e.id}]</span> {e.title}<span className="ml-1 text-[var(--text-3)]">· {turn.sources.find((s) => s.id === e.resource_id)?.name ?? e.resource_id}</span></button>)}</div></details>}
            {turn.resource && !(busy && index === runningIndex) && <div className="flex flex-wrap items-center gap-3 text-[11px]">
              <button type="button" disabled={busy || !connectionReady} onClick={() => void send(undefined, undefined, index)} className="rounded-md border border-[var(--border)] px-2.5 py-1.5 text-[var(--accent)] hover:bg-[var(--bg-hover)] disabled:opacity-40">Проверить ещё раз</button>
              {turn.comparisonId && turns.some((t) => t.id === turn.comparisonId) && <button type="button" onClick={() => setComparison({ before: turn.comparisonId!, after: turn.id })} className="text-[var(--accent)] underline">Показать изменения после проверки</button>}
            </div>}
            {turn.limited && <p className="text-[11px] text-[var(--yellow)]">{turn.limitReason ?? "Ответ или проверка упёрлись в лимит. Задайте более узкий уточняющий вопрос, чтобы получить больше данных."}</p>}
            {turn.limited && turn.complete && index === turns.length - 1 && <button type="button" disabled={busy || !connectionReady} onClick={() => void send(undefined, undefined, undefined, { question: CONTINUE_QUESTION, from: turn })} className="rounded-md border border-[var(--border)] px-3 py-2 text-[11px] text-[var(--accent)] hover:bg-[var(--bg-hover)] disabled:opacity-40">Продолжить расследование</button>}
            {turn.error && <div role="alert" className="rounded-md bg-[var(--red-soft)] p-3 text-[var(--red)]">{turn.error}{turn.log ? <button type="button" className="mt-2 block underline disabled:opacity-40" disabled={busy || !connectionReady} onClick={() => { void send(turn.log); }}>Повторить анализ фрагмента</button> : <button type="button" className="mt-2 block underline" disabled={busy} onClick={() => editTurn(turn)}>Изменить и повторить</button>}</div>}
            {(turn.error || turn.stopped) && turn.resumeId && <button type="button" disabled={busy || !connectionReady} onClick={() => void send(undefined, index)} className="rounded-md border border-[var(--border)] px-3 py-2 text-[11px] text-[var(--accent)] hover:bg-[var(--bg-hover)] disabled:opacity-40">Продолжить с собранными данными</button>}
            {turn.stopped && <p className="text-[var(--text-3)]">Анализ остановлен. Данные больше не собираются.</p>}
            {!!turn.sources.length && <details className="text-[11px]"><summary className="cursor-pointer text-[var(--text-2)]">Найденные ресурсы · {turn.sources.length}</summary><div className="mt-2 max-h-52 space-y-1.5 overflow-auto">{turn.sources.map((s) => <div key={s.id} className="rounded-md border border-[var(--border)] p-2"><button type="button" onClick={() => viewSource(s)} className="flex max-w-full items-center gap-1.5 text-left text-[var(--accent)]"><ExternalLink size={11} className="shrink-0" /><span className="break-all">[{s.id}] {s.gvp.kind} / {s.name}</span></button><div className="mt-0.5 break-all text-[var(--text-3)]">{s.ctx} · {s.ns ?? "уровень кластера"}</div><button type="button" className="mt-1 text-[var(--text-2)] underline disabled:opacity-40" disabled={busy} onClick={() => sourceQuestion(s)}>Спросить об этом ресурсе</button></div>)}</div></details>}
          </article>)}
        </div>
        <form className="shrink-0 border-t border-[var(--border)] p-3" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          {attached && <ResourceAttachment resource={attached} onRemove={() => { useAiPanel.getState().clearResource(); setScope(currentScope); setScopeSelection(currentScope); }} />}
          <textarea ref={inputRef} aria-label="Сообщение AI-ассистенту" placeholder="Спросите о Pod, workload или storage…" value={input} rows={3} maxLength={8000} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} className="w-full resize-none rounded-lg bg-[var(--bg-raised)] px-3 py-2 text-[12px] outline-none ring-inset focus:ring-1 focus:ring-[var(--accent)]" />
          <div className="mt-2 flex items-center gap-2"><span className="flex-1 text-[10px] text-[var(--text-3)]">Только чтение · Enter — отправить · Shift+Enter — новая строка</span>{busy ? <Btn onClick={() => { useAiPanel.getState().clearLogQuestions(); controller.current?.abort(); }}><Square size={12} /> Остановить</Btn> : <Btn type="submit" variant="primary" disabled={!input.trim() || !!scopeError || changed || !connectionReady}><ArrowUp size={14} /> Отправить</Btn>}</div>
        </form>
      </>}
      {!connectionReady && <div className="shrink-0 border-t border-[var(--border)] px-4 py-2 text-[11px]" role={loadError ? "alert" : "status"}>{loadError ? <>{loadError}<button className="ml-2 text-[var(--accent)] underline" onClick={() => void useAiSettings.getState().load(true)}>Повторить</button></> : <span className="flex items-center gap-2"><Spinner size={12} />Загрузка сохранённых настроек AI…</span>}</div>}
      {error && <div role="alert" className="shrink-0 border-t border-[var(--border)] px-4 py-2 text-[11px] text-[var(--red)]">{error}</div>}
      </div>
      {comparedBefore && comparedAfter && <div inert={!!selectedEvidence} className="absolute inset-0 z-10"><AiComparison before={comparedBefore} after={comparedAfter} onClose={() => setComparison(null)} onEvidence={(evidence, source) => setSelectedEvidence({ evidence, source })} /></div>}
      {selectedEvidence && <AiEvidenceView selection={selectedEvidence} source={selectedEvidence.source} onClose={() => setSelectedEvidence(null)} onOpenSource={(s) => { setSelectedEvidence(null); viewSource(s); }} />}
    </aside>
  </>;
}

function ResourceAttachment({ resource, onRemove }: { resource: AiResourceTarget; onRemove?: () => void }) {
  return <div className="mb-2 flex min-w-0 items-start gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-raised)] px-2.5 py-2 text-[11px]">
    <ShieldCheck size={13} className="mt-0.5 shrink-0 text-[var(--accent)]" />
    <div className="min-w-0 flex-1"><div className="break-all font-medium">{resource.kind} · {resource.name}</div><div className="mt-0.5 break-all text-[10px] text-[var(--text-2)]">{resource.ctx} · {resource.ns ?? "уровень кластера"}</div><div title={resource.uid} className="mt-0.5 truncate text-[10px] text-[var(--text-3)]">UID: {resource.uid}</div></div>
    {onRemove && <button type="button" aria-label="Убрать прикреплённый ресурс" onClick={onRemove} className="shrink-0 rounded p-1 hover:bg-[var(--bg-hover)]"><X size={13} /></button>}
  </div>;
}
