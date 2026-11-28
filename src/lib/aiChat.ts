import { http, initApi, wsUrl, type GvpRef } from "./api";
import { AI_TIME_LIMIT_RANGE, AI_TOOL_CALLS_RANGE, cleanAiOptions, inRange, knowledgeError, type AiOptions } from "./aiOptions";
export { aiAutoBudget, aiBudget, AI_TIME_LIMIT_RANGE, AI_TOOL_CALLS_RANGE, cleanAiOptions, DEFAULT_AI_OPTIONS, knowledgeError, MAX_KNOWLEDGE_BYTES, type AiOptions } from "./aiOptions";
export interface AiSettings { base_url: string; model: string; options?: AiOptions }
export interface AiScope { contexts: string[]; namespaces: string[] }
export interface AiResourceTarget { ctx: string; kind: string; name: string; ns?: string | null; uid: string }
export interface AiSource { id: string; ctx: string; name: string; ns?: string | null; uid: string; gvp: GvpRef }
export interface AiHistory { role: "user" | "assistant"; content: string }
export interface AiEvidence { id: string; resource_id: string; kind: string; title: string; collected_at: string; text: string; truncated: boolean }
export interface AiStats { model_calls: number; tool_calls: number; cached_reads: number; partial_reads: number; input_tokens: number; output_tokens: number; usage_available: boolean; estimated_tokens: number; context_tokens: number; compactions: number; elapsed_ms: number }
export interface AiRequest { config: AiSettings & { api_key: string }; scope: AiScope; history: AiHistory[]; message: string; resume_id?: string; resource?: AiResourceTarget }
export type AiEvent =
  | { type: "status"; message: string }
  | { type: "tool"; id: number; name: string; label: string; state: "running" | "done" | "error" | "partial" | "skipped"; error?: string; reason?: string; cached?: boolean; details?: { label: string; state: "done" | "partial"; error?: string }[] }
  | { type: "checkpoint"; id: string; resumed: boolean; next_step: number }
  | { type: "evidence"; evidence: AiEvidence }
  | { type: "stats"; stats: AiStats }
  | { type: "sources"; sources: AiSource[] }
  | { type: "answer"; text: string; limited: boolean; limit_reason?: string }
  | { type: "draft"; text: string }
  | { type: "plan"; steps: AiPlanStep[] }
  | { type: "budget"; time_ms: number; tool_calls: number; evidence_count: number; evidence_bytes: number; resource_refs: number }
  | { type: "error"; message: string }
  | { type: "done" };

export interface AiPlanStep { step: string; status: "pending" | "in_progress" | "done" | "skipped" }
const MAX_BUDGET = { time_ms: 61 * 60_000, evidence_count: 512, evidence_bytes: 8 * 1024 * 1024, resource_refs: 1024 };

export const AI_SETTINGS_KEY = "kaptan.ai.provider.v1";
export const DEFAULT_AI_SETTINGS: AiSettings = { base_url: "", model: "" };
const bytes = (s: string) => new TextEncoder().encode(s).length;

export function isLocalAiHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const v6 = host.startsWith("[") ? host.slice(1, -1) : null;
  if (v6 !== null) return v6 === "::1" || /^f[cd][0-9a-f]{0,2}:/.test(v6) || /^fe[89ab][0-9a-f]:/.test(v6);
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return !host.includes(".") || [".localhost", ".local", ".lan", ".internal", ".home.arpa"].some((suffix) => host.endsWith(suffix));
}

export type AiSettingsField = "base_url" | "model" | "api_key" | "context_tokens" | "thinking" | "max_tool_calls" | "time_limit_minutes" | "knowledge";
export interface AiSettingsProblem { field: AiSettingsField; message: string }

function aiUrlProblem(base_url: string, allowRemoteHttp: boolean): string | null {
  try {
    const url = new URL(base_url.trim());
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return "Укажите абсолютный HTTP(S) base URL для API.";
    if (url.username || url.password || url.search || url.hash) return "API URL не может содержать учётные данные, query-параметры или фрагменты.";
    if (url.protocol === "http:" && !allowRemoteHttp && !isLocalAiHost(url.hostname)) return "Обычный http:// разрешён только для локальных AI-серверов и серверов в частной сети. Для удалённых адресов используйте https://.";
    if (url.pathname.replace(/\/+$/, "").endsWith("/chat/completions")) return "Укажите base URL, оканчивающийся на /v1, без /chat/completions.";
  } catch { return "Введите корректный base URL для API, например http://localhost:8000/v1."; }
  return null;
}

export function aiSettingsProblems(settings: AiSettings, { allowRemoteHttp = false } = {}): AiSettingsProblem[] {
  const problems: AiSettingsProblem[] = [];
  if (settings.options) {
    const { options } = settings;
    if (!Number.isInteger(options.context_tokens) || options.context_tokens < 8192 || options.context_tokens > 262144) problems.push({ field: "context_tokens", message: "Контекстное окно должно быть от 8192 до 262144 токенов. Укажите размер, настроенный на сервере." });
    if (!["server", "qwen_off"].includes(options.thinking)) problems.push({ field: "thinking", message: "Выберите режим рассуждений." });
    if (options.max_tool_calls !== undefined && !inRange(options.max_tool_calls, AI_TOOL_CALLS_RANGE)) problems.push({ field: "max_tool_calls", message: `Лимит вызовов инструментов должен быть от ${AI_TOOL_CALLS_RANGE[0]} до ${AI_TOOL_CALLS_RANGE[1]}.` });
    if (options.time_limit_minutes !== undefined && !inRange(options.time_limit_minutes, AI_TIME_LIMIT_RANGE)) problems.push({ field: "time_limit_minutes", message: `Лимит времени должен быть от ${AI_TIME_LIMIT_RANGE[0]} до ${AI_TIME_LIMIT_RANGE[1]} минут.` });
    if (options.knowledge !== undefined) { const error = knowledgeError(options.knowledge); if (error) problems.push({ field: "knowledge", message: error }); }
  }
  const url = aiUrlProblem(settings.base_url, allowRemoteHttp);
  if (url) problems.push({ field: "base_url", message: url });
  if (!settings.model.trim() || bytes(settings.model) > 200 || /[\u0000-\u001f\u007f]/.test(settings.model)) problems.push({ field: "model", message: "Введите имя модели, которое отдаёт ваш сервер." });
  if (bytes(settings.base_url) > 2048) problems.push({ field: "base_url", message: "API URL слишком длинный." });
  return problems;
}

export function validateAiSettings(settings: AiSettings, { allowRemoteHttp = false } = {}): string | null {
  return aiSettingsProblems(settings, { allowRemoteHttp })[0]?.message ?? null;
}

export function storedAiSettings(value: unknown): AiSettings {
  if (!value || typeof value !== "object") return { ...DEFAULT_AI_SETTINGS };
  const candidate = value as Record<string, unknown>;
  const result: AiSettings = { base_url: typeof candidate.base_url === "string" ? candidate.base_url : "", model: typeof candidate.model === "string" ? candidate.model : "" };
  const options = cleanAiOptions(candidate.options);
  if (options) result.options = options;
  return validateAiSettings(result, { allowRemoteHttp: true }) ? { ...DEFAULT_AI_SETTINGS } : result;
}
export function captureAiScope(contexts: string[], namespaces: string[]): AiScope {
  return { contexts: [...new Set(contexts)].sort(), namespaces: [...new Set(namespaces)].sort() };
}
export function sameAiScope(a: AiScope, b: AiScope): boolean {
  return JSON.stringify(captureAiScope(a.contexts, a.namespaces)) === JSON.stringify(captureAiScope(b.contexts, b.namespaces));
}
export function validateAiScope(scope: AiScope): string | null {
  if (!scope.contexts.length) return "Выберите в Kaptan хотя бы один context.";
  if (scope.contexts.length > 8 || scope.namespaces.length > 8 || scope.contexts.length * Math.max(1, scope.namespaces.length) > 32) return "Для одного анализа выберите до 8 context и до 8 namespace (не более 32 сочетаний) или все namespace.";
  return null;
}
export function aiHistory(history: AiHistory[]): AiHistory[] {
  const pairs: AiHistory[][] = [];
  for (let i = 0; i + 1 < history.length; i++) {
    if (history[i].role === "user" && history[i + 1].role === "assistant") { pairs.push([history[i], history[i + 1]]); i++; }
  }
  const result: AiHistory[] = []; let size = 0;
  for (const pair of pairs.slice(-10).reverse()) {
    const n = pair.reduce((sum, h) => sum + bytes(h.content), 0);
    if (size + n > 24000) break;
    result.unshift(...pair); size += n;
  }
  return result;
}
export function aiMessageError(text: string): string | null {
  return !text.trim() ? "Введите вопрос." : bytes(text) > 8000 ? "Вопрос слишком длинный (максимум 8000 байт UTF-8)." : null;
}

function decodeEvent(data: unknown, scope: AiScope, maxSources: number): AiEvent {
  if (typeof data !== "string" || data.length > 4_000_000) throw new Error("Некорректный ответ AI.");
  const v = JSON.parse(data);
  if (!v || typeof v !== "object") throw new Error("Некорректный ответ AI.");
  if (v.type === "status" || v.type === "error") { if (typeof v.message === "string") return v; }
  if (v.type === "answer" && typeof v.text === "string") return { type: "answer", text: v.text, limited: !!v.limited, ...(typeof v.limit_reason === "string" ? { limit_reason: v.limit_reason } : {}) };
  if (v.type === "done") return { type: "done" };
  if (v.type === "draft" && typeof v.text === "string" && bytes(v.text) <= 64_000) return { type: "draft", text: v.text };
  if (v.type === "plan" && Array.isArray(v.steps) && v.steps.length >= 1 && v.steps.length <= 12 && v.steps.every((s: AiPlanStep) => s && typeof s.step === "string" && s.step.length <= 400 && ["pending", "in_progress", "done", "skipped"].includes(s.status))) return { type: "plan", steps: v.steps };
  if (v.type === "budget" && (["time_ms", "tool_calls", "evidence_count", "evidence_bytes", "resource_refs"] as const).every((k) => Number.isSafeInteger(v[k]) && v[k] > 0)) {
    return { type: "budget", time_ms: Math.min(v.time_ms, MAX_BUDGET.time_ms), tool_calls: v.tool_calls, evidence_count: Math.min(v.evidence_count, MAX_BUDGET.evidence_count), evidence_bytes: Math.min(v.evidence_bytes, MAX_BUDGET.evidence_bytes), resource_refs: Math.min(v.resource_refs, MAX_BUDGET.resource_refs) };
  }
  if (v.type === "checkpoint" && typeof v.id === "string" && /^[a-f0-9]{32}$/.test(v.id) && typeof v.resumed === "boolean" && Number.isInteger(v.next_step) && v.next_step >= 0) return v;
  if (v.type === "evidence") {
    const e = v.evidence;
    if (e && /^E\d+$/.test(e.id) && /^R\d+$/.test(e.resource_id) && ["kind", "title", "collected_at", "text"].every((k) => typeof e[k] === "string") && bytes(e.text) <= 20000 && typeof e.truncated === "boolean") return v;
  }
  if (v.type === "stats" && v.stats && ["model_calls", "tool_calls", "cached_reads", "partial_reads", "input_tokens", "output_tokens", "estimated_tokens", "context_tokens", "compactions", "elapsed_ms"].every((k) => Number.isSafeInteger(v.stats[k]) && v.stats[k] >= 0) && typeof v.stats.usage_available === "boolean") return v;
  if (v.type === "tool" && Number.isInteger(v.id) && typeof v.name === "string" && typeof v.label === "string" && ["running", "done", "partial", "error", "skipped"].includes(v.state) &&
      (v.error == null || typeof v.error === "string") && (v.reason == null || typeof v.reason === "string") && (v.cached == null || typeof v.cached === "boolean") &&
      (v.details == null || (Array.isArray(v.details) && v.details.length <= 64 && v.details.every((d: Record<string, unknown>) => d && typeof d.label === "string" && ["done", "partial"].includes(String(d.state)) && (d.error == null || typeof d.error === "string"))))) return v;
  if (v.type === "sources" && Array.isArray(v.sources) && v.sources.length <= maxSources) {
    const valid = v.sources.every((s: AiSource) => s && /^R\d+$/.test(s.id) && typeof s.name === "string" && typeof s.uid === "string" && scope.contexts.includes(s.ctx) &&
      (s.ns == null || (typeof s.ns === "string" && (!scope.namespaces.length || scope.namespaces.includes(s.ns)))) && s.gvp &&
      ["group", "version", "kind", "plural"].every((k) => typeof s.gvp[k as keyof GvpRef] === "string") && typeof s.gvp.namespaced === "boolean" && s.gvp.namespaced === (s.ns != null));
    if (valid) return v;
  }
  throw new Error("Некорректный ответ AI или ответ вне выбранной области.");
}

export async function runAiTurn(request: AiRequest, onEvent: (event: AiEvent) => void, signal: AbortSignal): Promise<void> {
  await initApi();
  return runAiSocket(wsUrl("/api/ai/chat"), request, onEvent, signal);
}
export async function forgetAiInvestigations(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try { await http("/api/ai/forget", { method: "POST", body: JSON.stringify({ ids: [...new Set(ids)] }), signal: controller.signal }); }
  finally { clearTimeout(timer); }
}
export function runAiSocket(url: string, request: AiRequest, onEvent: (event: AiEvent) => void, signal: AbortSignal, createSocket = (u: string) => new WebSocket(u)): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException("Stopped", "AbortError")); return; }
    const socket = createSocket(url);
    let finished = false;
    let answered = false;
    let knownSources = new Set<string>();
    const evidenceSizes = new Map<string, number>();
    let limits = { evidence_count: 64, evidence_bytes: 512 * 1024, resource_refs: 120 };
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true; clearTimeout(timer); signal.removeEventListener("abort", abort);
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
      if (error) reject(error); else resolve();
    };
    const abort = () => finish(new DOMException("Stopped", "AbortError"));
    let timer = setTimeout(() => finish(new Error("Не удалось подключиться к AI-сервису Kaptan.")), 12_000);
    signal.addEventListener("abort", abort, { once: true });
    const deadline = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => finish(new Error("Анализ не завершился вовремя. Собранные snapshots доступны; задайте более узкий вопрос или увеличьте лимит времени в настройках AI.")), ms); };
    socket.onopen = () => {
      deadline(310_000);
      socket.send(JSON.stringify(request));
    };
    socket.onmessage = (frame) => {
      try {
        const event = decodeEvent(frame.data, request.scope, limits.resource_refs);
        if (event.type === "budget") { limits = event; deadline(event.time_ms + 60_000); }
        if (event.type === "checkpoint" && event.resumed) { knownSources.clear(); evidenceSizes.clear(); }
        if (event.type === "sources") knownSources = new Set(event.sources.map((s) => s.id));
        if (event.type === "evidence") {
          if (!knownSources.has(event.evidence.resource_id)) throw new Error("Evidence ссылается на неизвестный ресурс или ресурс вне выбранной области.");
          evidenceSizes.set(event.evidence.id, bytes(event.evidence.text));
          if (evidenceSizes.size > limits.evidence_count || [...evidenceSizes.values()].reduce((a, b) => a + b, 0) > limits.evidence_bytes) throw new Error("Собранные evidence превысили лимит хранения.");
        }
        if (event.type === "error") { finish(new Error(event.message)); return; }
        if (event.type === "answer") answered = true;
        if (event.type === "done" && !answered) { finish(new Error("Модель не вернула ответ.")); return; }
        onEvent(event);
        if (event.type === "done") finish();
      } catch (e) { finish(e instanceof Error ? e : new Error("Некорректный ответ AI.")); }
    };
    socket.onerror = () => finish(new Error("Не удалось подключиться к AI. Проверьте, что backend Kaptan запущен."));
    socket.onclose = () => finish(new Error("Соединение с AI закрылось до завершения ответа. Повторите, когда соединение восстановится."));
  });
}
