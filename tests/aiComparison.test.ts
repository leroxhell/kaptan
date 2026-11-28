import assert from "node:assert/strict";
import { test } from "node:test";
import { compareAiEvidence, evidenceDiff } from "../src/lib/aiComparison";
import { resourceTarget, resourceScope, sameAiResource } from "../src/lib/aiResource";
import { RES } from "../src/data/registry";
import type { AiEvidence, AiSource } from "../src/lib/aiChat";

const source: AiSource = { id: "R1", ctx: "prod", ns: "payments", name: "api", uid: "pod-1", gvp: RES.pods.gvp };
const evidence: AiEvidence = { id: "E1", resource_id: "R1", kind: "yaml", title: "Pod · yaml", collected_at: "2026-09-08T09:00:00Z", truncated: false, text: "metadata:\n  resourceVersion: '1'\nstatus:\n  phase: Pending\n" };
const before = { sources: [source], evidence: [evidence] };

test("snapshot comparisons use resource identity, not turn-local R/E IDs", () => {
  const after = { sources: [{ ...source, id: "R7" }], evidence: [{ ...evidence, id: "E9", resource_id: "R7", text: evidence.text.replace("'1'", "'2'") }] };
  assert.equal(compareAiEvidence(before, after)[0].state, "same");
  after.evidence[0].text = evidence.text.replace("Pending", "Running");
  const [pair] = compareAiEvidence(before, after);
  assert.equal(pair.state, "changed");
  const diff = evidenceDiff(pair)!;
  assert.equal(diff.changed, true);
  assert.ok(diff.lines.some((l) => l.kind === "remove" && l.text.includes("Pending")));
  assert.ok(diff.lines.some((l) => l.kind === "add" && l.text.includes("Running")));
  assert.ok(!diff.lines.some((l) => l.text.includes("resourceVersion")));
  assert.ok(evidence.text.includes("resourceVersion"), "Original evidence must stay untouched");
});

test("missing reads, replaced UIDs and cross-context resources never look unchanged", () => {
  assert.equal(compareAiEvidence(before, { sources: [], evidence: [] })[0].state, "missing");
  const [replaced] = compareAiEvidence(before, { ...before, sources: [{ ...source, uid: "pod-2" }] });
  assert.equal(replaced.state, "replaced"); assert.equal(evidenceDiff(replaced), null);
  const different = compareAiEvidence(before, { ...before, sources: [{ ...source, ctx: "stage" }] });
  assert.deepEqual(different.map((p) => p.state), ["missing", "new"]);
  assert.deepEqual(compareAiEvidence({ sources: [], evidence: [evidence] }, { sources: [], evidence: [] }), []);
});

test("current/previous container log snapshots stay separate and use the latest read", () => {
  const current = { ...evidence, kind: "logs", title: "Current logs · api", truncated: true, text: "one\ntwo" };
  const previous = { ...current, id: "E2", title: "Previous logs · api", text: "crash" };
  const pairs = compareAiEvidence({ sources: [source], evidence: [current, previous] }, { sources: [source], evidence: [current, { ...current, id: "E3", text: "two\nthree" }] });
  assert.deepEqual(pairs.map((p) => p.state), ["changed", "missing"]);
  assert.equal(pairs[0].after?.id, "E3"); assert.equal(pairs[0].after?.truncated, true);
});

test("resource attachments capture an exact supported identity and narrow scope", () => {
  const target = resourceTarget(source);
  assert.deepEqual(resourceScope(target), { contexts: ["prod"], namespaces: ["payments"] });
  assert.ok(sameAiResource(target, { ...target }));
  assert.ok(!sameAiResource(target, { ...target, uid: "other" }));
  assert.ok(!sameAiResource(target, { ...target, ctx: "stage" }));
  assert.throws(() => resourceTarget({ ...source, uid: undefined }));
  assert.throws(() => resourceTarget({ ...source, gvp: { ...source.gvp, group: "untrusted.example" } }));
  assert.throws(() => resourceTarget({ ...source, ns: null }));
});
