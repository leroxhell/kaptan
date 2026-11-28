import assert from "node:assert/strict";
import { test } from "node:test";
import { aiHistory, aiMessageError, captureAiScope, runAiSocket, sameAiScope, storedAiSettings, validateAiScope, validateAiSettings, type AiEvent, type AiRequest } from "../src/lib/aiChat";

const request: AiRequest = { config: { base_url: "https://llm.internal/v1", model: "local-model", api_key: "session-key" }, scope: { contexts: ["prod"], namespaces: ["payments"] }, history: [], message: "Почему api-0 не работает?" };
class Socket {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = []; closed = 0;
  send(text: string) { this.sent.push(text); }
  close() { this.closed++; }
  receive(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
}
function connection() {
  const socket = new Socket(); const controller = new AbortController(); const events: AiEvent[] = [];
  const promise = runAiSocket("ws://fixture/ai", request, (e) => events.push(e), controller.signal, () => socket as unknown as WebSocket);
  return { socket, controller, events, promise };
}

test("AI settings never retain API keys and reject credential-bearing URLs", () => {
  assert.deepEqual(storedAiSettings({ ...request.config, password: "secret" }), { base_url: request.config.base_url, model: request.config.model });
  for (const base_url of ["file:///tmp", "https://user:pass@llm/v1", "https://llm/v1?token=secret", "https://llm/v1#secret", "https://llm/v1/chat/completions"]) assert.ok(validateAiSettings({ base_url, model: "x" }));
  assert.equal(validateAiSettings({ base_url: "http://localhost:8000/v1", model: "test" }), null);
  for (const base_url of ["http://127.0.0.1:11434/v1", "http://192.168.1.20:8000/v1", "http://172.20.0.2/v1", "http://[::1]:8000/v1", "http://[fd00::1]/v1", "http://ollama:11434/v1", "http://gpu.lan/v1", "https://api.example.com/v1"]) assert.equal(validateAiSettings({ base_url, model: "x" }), null, base_url);
  for (const base_url of ["http://api.example.com/v1", "http://8.8.8.8/v1", "http://172.32.0.1/v1", "http://[2001:db8::1]/v1"]) assert.ok(validateAiSettings({ base_url, model: "x" }), base_url);
  assert.equal(storedAiSettings({ base_url: "http://api.example.com/v1", model: "x" }).base_url, "http://api.example.com/v1");
});

test("AI history keeps complete turns within UTF-8 byte and message limits", () => {
  const pair = [{ role: "user" as const, content: "Привет" }, { role: "assistant" as const, content: "Я".repeat(2500) }];
  const history = aiHistory([...Array.from({ length: 15 }, () => pair).flat(), { role: "user", content: "incomplete" }]);
  assert.equal(history.length, 8);
  assert.ok(history.reduce((sum, h) => sum + new TextEncoder().encode(h.content).length, 0) <= 24000);
  assert.equal(aiMessageError("Я".repeat(4000)), null); assert.ok(aiMessageError("Я".repeat(4001)));
});

test("scope capture is independent of mutable selections and order", () => {
  const contexts = ["b", "a", "a"]; const captured = captureAiScope(contexts, ["prod"]);
  contexts.push("new"); assert.deepEqual(captured.contexts, ["a", "b"]);
  assert.ok(sameAiScope(captured, { contexts: ["b", "a"], namespaces: ["prod"] }));
  assert.equal(sameAiScope(captured, { contexts: ["a"], namespaces: ["prod"] }), false);
  assert.ok(validateAiScope({ contexts: [], namespaces: [] }));
  assert.ok(validateAiScope({ contexts: Array.from({ length: 8 }, (_, i) => String(i)), namespaces: ["a", "b", "c", "d", "e"] }));
});

test("AI transport sends one request and completes only after an answer", async () => {
  const { socket, events, promise } = connection();
  socket.onopen?.(); assert.deepEqual(JSON.parse(socket.sent[0]), request);
  socket.receive({ type: "status", message: "Reading…" });
  socket.receive({ type: "answer", text: "Evidence [R1]", limited: false });
  socket.receive({ type: "done" }); await promise;
  assert.equal(events.length, 3); assert.equal(socket.closed, 1); assert.equal(socket.onmessage, null);
});

test("Stop cancels the socket and discards delayed responses", async () => {
  const { socket, controller, events, promise } = connection(); socket.onopen?.();
  controller.abort(); await assert.rejects(promise, { name: "AbortError" });
  socket.receive({ type: "answer", text: "late" }); assert.equal(events.length, 0); assert.equal(socket.closed, 1);
});

test("unexpected disconnects and provider errors do not become successful answers", async () => {
  const a = connection(); a.socket.onclose?.(); await assert.rejects(a.promise, /закрылось до завершения/);
  const b = connection(); b.socket.receive({ type: "error", message: "HTTP 401" }); await assert.rejects(b.promise, /401/);
  const c = connection(); c.socket.receive({ type: "done" }); await assert.rejects(c.promise, /не вернула ответ/);
});

test("out-of-scope resource references are rejected before they can become links", async () => {
  const c = connection(); c.socket.receive({ type: "sources", sources: [{ id: "R1", ctx: "other-prod", name: "api", ns: "payments", uid: "1", gvp: { kind: "Pod", group: "", version: "v1", plural: "pods", namespaced: true } }] });
  await assert.rejects(c.promise, /вне выбранной области/); assert.equal(c.events.length, 0);
});

test("skipped reads and exact limit reasons survive transport without failing the answer", async () => {
  const c = connection();
  const reason = "Evidence limit reached (96 KiB).";
  c.socket.receive({ type: "tool", id: 15, name: "read_resource", label: "Read YAML · R6", state: "skipped", reason });
  c.socket.receive({ type: "answer", text: "Partial evidence [R1]", limited: true, limit_reason: reason });
  c.socket.receive({ type: "done" });
  await c.promise;
  assert.equal(c.events[0].type, "tool");
  assert.deepEqual(c.events[1], { type: "answer", text: "Partial evidence [R1]", limited: true, limit_reason: reason });
});

test("local model options are validated and only explicit safe fields are persisted", () => {
  const options = { context_tokens: 32768, thinking: "qwen_off" as const };
  assert.deepEqual(storedAiSettings({ ...request.config, options: { ...options, api_key: "hidden" } }), { base_url: request.config.base_url, model: request.config.model, options });
  assert.equal(validateAiSettings({ ...request.config, options }), null);
  for (const context_tokens of [0, 4096, 262145, Infinity, NaN, 8192.5]) assert.ok(validateAiSettings({ ...request.config, options: { ...options, context_tokens } }));
});

test("evidence and recovery are accepted only with validated resource references", async () => {
  const evidence = { id: "E1", resource_id: "R1", kind: "logs", title: "Previous logs", collected_at: "2026-09-08T10:00:00Z", text: "connection refused", truncated: false };
  const a = connection();
  a.socket.receive({ type: "evidence", evidence });
  await assert.rejects(a.promise, /неизвестный ресурс или ресурс вне/);
  const b = connection();
  b.socket.receive({ type: "checkpoint", id: "a".repeat(32), resumed: true, next_step: 2 });
  b.socket.receive({ type: "sources", sources: [{ id: "R1", ctx: "prod", ns: "payments", name: "api-0", uid: "pod-1", gvp: { kind: "Pod", group: "", version: "v1", plural: "pods", namespaced: true } }] });
  b.socket.receive({ type: "evidence", evidence });
  b.socket.receive({ type: "tool", id: 2, name: "inspect_resource", label: "Inspect R1", state: "partial", cached: false, details: [{ label: "Events", state: "partial", error: "HTTP 403" }] });
  b.socket.receive({ type: "answer", text: "Cause [E1]", limited: false }); b.socket.receive({ type: "done" });
  await b.promise; assert.equal(b.events.length, 6);
});

test("the backend budget raises source and evidence limits; drafts and plans are accepted", async () => {
  const source = (i: number) => ({ id: `R${i}`, ctx: "prod", name: `pod-${i}`, ns: "payments", uid: `u${i}`, gvp: { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true } });
  const small = connection(); small.socket.onopen?.();
  small.socket.receive({ type: "sources", sources: Array.from({ length: 200 }, (_, i) => source(i + 1)) });
  await assert.rejects(small.promise);

  const { socket, events, promise } = connection(); socket.onopen?.();
  socket.receive({ type: "budget", time_ms: 1_200_000, tool_calls: 120, evidence_count: 512, evidence_bytes: 4 * 1024 * 1024, resource_refs: 1024 });
  socket.receive({ type: "sources", sources: Array.from({ length: 200 }, (_, i) => source(i + 1)) });
  socket.receive({ type: "plan", steps: [{ step: "Найти проблемы", status: "in_progress" }, { step: "Объяснить", status: "pending" }] });
  socket.receive({ type: "draft", text: "| Pod | Status |" });
  for (let i = 1; i <= 80; i++) socket.receive({ type: "evidence", evidence: { id: `E${i}`, resource_id: `R${i}`, kind: "yaml", title: "Pod · yaml", collected_at: "now", text: "status: Running", truncated: false } });
  socket.receive({ type: "answer", text: "| Pod | Status |\n|---|---|", limited: false });
  socket.receive({ type: "done" });
  await promise;
  assert.ok(events.some((e) => e.type === "plan" && e.steps.length === 2));
  assert.ok(events.some((e) => e.type === "draft"));
  assert.equal(events.filter((e) => e.type === "evidence").length, 80);

  const bad = connection(); bad.socket.onopen?.();
  bad.socket.receive({ type: "plan", steps: [{ step: "x", status: "hacked" }] });
  await assert.rejects(bad.promise);
});
