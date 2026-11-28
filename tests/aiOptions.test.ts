import assert from "node:assert/strict";
import { test } from "node:test";
import { aiAutoBudget, aiBudget, cleanAiOptions } from "../src/lib/aiOptions";
import { storedAiSettings, validateAiSettings } from "../src/lib/aiChat";

test("automatic limits match the backend budget for small and large windows", () => {
  assert.deepEqual(aiAutoBudget(16384), { toolCalls: 24, minutes: 5 });
  assert.deepEqual(aiAutoBudget(65536), { toolCalls: 32, minutes: 10 });
  assert.deepEqual(aiAutoBudget(262144), { toolCalls: 120, minutes: 20 });
  assert.deepEqual(aiBudget({ context_tokens: 32768, thinking: "server", max_tool_calls: 200, time_limit_minutes: 30 }), { toolCalls: 200, minutes: 30 });
});

test("options keep valid overrides and drop invalid or unknown fields", () => {
  assert.deepEqual(cleanAiOptions({ context_tokens: 131072, thinking: "qwen_off", max_tool_calls: 150, time_limit_minutes: 15, extra: 1 }), { context_tokens: 131072, thinking: "qwen_off", max_tool_calls: 150, time_limit_minutes: 15 });
  assert.deepEqual(cleanAiOptions({ context_tokens: 131072, thinking: "server", max_tool_calls: 5000, time_limit_minutes: 0 }), { context_tokens: 131072, thinking: "server" });
  assert.equal(cleanAiOptions({ context_tokens: 100, thinking: "server" }), undefined);
  const stored = storedAiSettings({ base_url: "http://localhost:8000/v1", model: "qwen", options: { context_tokens: 262144, thinking: "server", max_tool_calls: 300 } });
  assert.equal(stored.options?.max_tool_calls, 300);
  assert.match(validateAiSettings({ base_url: "http://localhost:8000/v1", model: "qwen", options: { context_tokens: 16384, thinking: "server", time_limit_minutes: 90 } }) ?? "", /Лимит времени/);
});

test("team knowledge is kept when valid and dropped when oversized or binary", () => {
  assert.equal(cleanAiOptions({ context_tokens: 16384, thinking: "server", knowledge: "DC = topology.kubernetes.io/zone\n\tprod = *-prod" })?.knowledge, "DC = topology.kubernetes.io/zone\n\tprod = *-prod");
  assert.equal(cleanAiOptions({ context_tokens: 16384, thinking: "server", knowledge: "x".repeat(17 * 1024) })?.knowledge, undefined);
  assert.equal(cleanAiOptions({ context_tokens: 16384, thinking: "server", knowledge: "bell\u0007" })?.knowledge, undefined);
  assert.equal(cleanAiOptions({ context_tokens: 16384, thinking: "server", knowledge: "   " })?.knowledge, undefined);
});
