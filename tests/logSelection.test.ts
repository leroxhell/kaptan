import assert from "node:assert/strict";
import { test } from "node:test";
import { logQuestion, selectedLogRange, type SelectedLogs } from "../src/lib/logSelection";
import { useAiPanel } from "../src/store/aiPanel";
import { aiMessageError, validateAiScope } from "../src/lib/aiChat";

const selection = (): SelectedLogs => ({ text: "ERROR connection refused\nretry exhausted", ctx: "prod-west", namespace: "payments", resource: { kind: "Deployment", name: "payments-api" }, previous: false, sources: [{ pod: "payments-api-1", container: "app", uid: "uid-1" }] });

test("selected logs carry the exact source, UID and previous run in a narrow immutable scope", () => {
  const source = selection(); source.previous = true;
  source.sources.push({ pod: "payments-api-2", container: "sidecar", uid: "uid-2" });
  const request = logQuestion(source);
  source.ctx = "other-cluster"; source.sources[0].pod = "other-pod"; source.text = "changed";
  assert.deepEqual(request.scope, { contexts: ["prod-west"], namespaces: ["payments"] });
  assert.ok(request.question.includes('"previous":true'));
  assert.ok(request.question.includes('"pod":"payments-api-1","container":"app","uid":"uid-1"'));
  assert.ok(request.question.includes('"pod":"payments-api-2","container":"sidecar","uid":"uid-2"'));
  assert.ok(request.question.endsWith("ERROR connection refused\nretry exhausted"));
  assert.equal(request.shortened, false);
  assert.equal(aiMessageError(request.question), null);
  assert.equal(validateAiScope(request.scope), null);
});

test("large Unicode log selections fit the AI byte budget and disclose truncation without modifying Copy text", () => {
  const source = selection(); source.text = "Ошибка 😀\n".repeat(4000);
  const original = source.text;
  const request = logQuestion(source);
  assert.equal(source.text, original);
  assert.equal(aiMessageError(request.question), null);
  assert.equal(request.shortened, true);
  assert.ok(request.question.includes("сокращён"));
  assert.ok(original.startsWith(request.excerpt));
  assert.ok(!request.excerpt.includes("\uFFFD"));
});

test("sources are deduplicated by pod/container/UID and many-source excerpts remain bounded", () => {
  const source = selection(); source.sources.push({ ...source.sources[0] });
  const request = logQuestion(source);
  assert.equal((request.question.match(/"uid":"uid-1"/g) ?? []).length, 1);
  source.sources = Array.from({ length: 24 }, (_, i) => ({ pod: `pod-${i}`, container: "app", uid: `uid-${i}` }));
  const many = logQuestion(source);
  assert.ok(many.question.includes('"additional_sources":16'));
  assert.ok(many.shortened);
  assert.equal(aiMessageError(many.question), null);
});

test("empty selections or missing source scope cannot become AI requests", () => {
  for (const change of [{ text: " \n" }, { ctx: "" }, { namespace: "" }, { sources: [] }]) {
    assert.throws(() => logQuestion({ ...selection(), ...change }));
  }
});

test("selection capture rejects other viewers, collapsed selections and multiple ranges", () => {
  const inside = {}, outside = {};
  const root = { contains: (node: unknown) => node === inside } as unknown as HTMLElement;
  const range = { startContainer: inside, endContainer: inside } as unknown as Range;
  const base = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range, toString: () => "error" } as unknown as Selection;
  assert.equal(selectedLogRange(root, base), range);
  assert.equal(selectedLogRange(root, null), null);
  for (const change of [{ isCollapsed: true }, { rangeCount: 2 }, { toString: () => "\n " }, { getRangeAt: () => ({ ...range, endContainer: outside }) }]) {
    assert.equal(selectedLogRange(root, { ...base, ...change } as Selection), null);
  }
});

test("pending snippets are queued once, bounded, cancellable and independent of later navigation", (t) => {
  const before = useAiPanel.getState(); t.after(() => useAiPanel.setState(before, true));
  useAiPanel.setState({ open: false, logQuestions: [] });
  const app = useAiPanel.getState(); const source = selection();
  app.askAboutLogs(source); source.ctx = "changed"; app.askAboutLogs(source);
  const [first, second] = useAiPanel.getState().logQuestions;
  assert.equal(useAiPanel.getState().open, true);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(first.scope.contexts, ["prod-west"]);
  assert.deepEqual(second.scope.contexts, ["changed"]);
  app.openSettings(); app.close(); app.openChat();
  assert.equal(useAiPanel.getState().logQuestions.length, 2);
  app.askAboutLogs(selection()); assert.throws(() => app.askAboutLogs(selection()));
  app.removeLogQuestion(first.id); app.removeLogQuestion(first.id);
  assert.equal(useAiPanel.getState().logQuestions.length, 2);
  assert.equal(useAiPanel.getState().logQuestions[0].id, second.id);
  app.clearLogQuestions(); assert.deepEqual(useAiPanel.getState().logQuestions, []);
});
