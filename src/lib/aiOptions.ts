export interface AiOptions { context_tokens: number; thinking: "server" | "qwen_off"; max_tool_calls?: number; time_limit_minutes?: number; knowledge?: string }
export const MAX_KNOWLEDGE_BYTES = 16 * 1024;
export function knowledgeError(text: string): string | null {
  if (new TextEncoder().encode(text).length > MAX_KNOWLEDGE_BYTES) return `Знания команды: не больше ${MAX_KNOWLEDGE_BYTES / 1024} KiB текста.`;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return "Знания команды содержат управляющие символы.";
  return null;
}
export const DEFAULT_AI_OPTIONS: AiOptions = { context_tokens: 16384, thinking: "server" };
export const AI_TOOL_CALLS_RANGE = [8, 400] as const;
export const AI_TIME_LIMIT_RANGE = [2, 60] as const;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
export function aiAutoBudget(contextTokens: number): { toolCalls: number; minutes: number } {
  const ctx = clamp(Math.floor(contextTokens) || 16384, 8192, 262144);
  return { toolCalls: clamp(Math.floor(ctx / 2048), 24, 120), minutes: ctx < 32768 ? 5 : ctx < 131072 ? 10 : 20 };
}
export function aiBudget(options: AiOptions = DEFAULT_AI_OPTIONS): { toolCalls: number; minutes: number } {
  const auto = aiAutoBudget(options.context_tokens);
  return { toolCalls: options.max_tool_calls ?? auto.toolCalls, minutes: options.time_limit_minutes ?? auto.minutes };
}
export const inRange = (value: unknown, [lo, hi]: readonly [number, number]) => Number.isInteger(value) && Number(value) >= lo && Number(value) <= hi;

export function cleanAiOptions(options: unknown): AiOptions | undefined {
  if (!options || typeof options !== "object") return undefined;
  const o = options as Record<string, unknown>;
  if (!inRange(o.context_tokens, [8192, 262144]) || !["server", "qwen_off"].includes(String(o.thinking))) return undefined;
  return {
    context_tokens: Number(o.context_tokens),
    thinking: o.thinking as AiOptions["thinking"],
    ...(inRange(o.max_tool_calls, AI_TOOL_CALLS_RANGE) ? { max_tool_calls: Number(o.max_tool_calls) } : {}),
    ...(inRange(o.time_limit_minutes, AI_TIME_LIMIT_RANGE) ? { time_limit_minutes: Number(o.time_limit_minutes) } : {}),
    ...(typeof o.knowledge === "string" && o.knowledge.trim() && !knowledgeError(o.knowledge) ? { knowledge: o.knowledge } : {}),
  };
}
