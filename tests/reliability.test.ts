import assert from "node:assert/strict";
import { test } from "node:test";
import { labelsMatch, selectorString } from "../src/lib/selectors";
import { podsForWorkload } from "../src/lib/workload";
import { diagnosticPodsFor } from "../src/lib/diagnostics";
import { podStatus, podReadyCount } from "../src/lib/podstatus";
import { podNotReadyLongEnough, workloadSeverity, jobFailed } from "../src/lib/health";
import { parseCpu, parseMem } from "../src/lib/format";
import { podResources } from "../src/lib/requests";
import { settleLimited } from "../src/lib/concurrency";
import { terminalBytes } from "../src/lib/terminalBytes";
import { RecentLinks } from "../src/lib/recentLinks";
import { appendLogLines, boundedLogText, MAX_LOG_CHARS, MAX_LOG_LINES } from "../src/lib/logBuffer";
import { draftKey, useDrafts } from "../src/store/drafts";
import type { K8sObject, GvpRef } from "../src/lib/api";
const g: GvpRef = { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true };
const object = (name: string, extra: Partial<K8sObject> = {}): K8sObject => ({ kind: "Pod", apiVersion: "v1", metadata: { name, namespace: "prod", uid: name }, ...extra });

test("combined label requirements resolve exactly the same Pods in logs and diagnostics", () => {
  const selector = { matchLabels: { app: "web" }, matchExpressions: [{ key: "tier", operator: "In", values: ["frontend"] }, { key: "debug", operator: "DoesNotExist" }] };
  const owner = object("web", { kind: "Deployment", spec: { selector } });
  const front = object("front"); front.metadata.labels = { app: "web", tier: "frontend" };
  const back = object("back"); back.metadata.labels = { app: "web", tier: "backend" };
  const other = structuredClone(front); other.metadata.namespace = "other";
  const pods = [front, back, other];
  assert.equal(selectorString(selector), "app=web,tier in (frontend),!debug");
  assert.deepEqual(podsForWorkload(owner, selectorString(selector), pods, []), [front]);
  assert.deepEqual(diagnosticPodsFor(owner, "Deployment", pods, []), [front]);
  assert.equal(labelsMatch({}, { matchExpressions: [{ key: "missing", operator: "NotIn", values: ["x"] }] }), true);
  assert.equal(labelsMatch({}, { matchExpressions: [{ key: "missing", operator: "Surprise" }] }), false);
});

test("native sidecar must start, then participates in Pod readiness and restart counts", () => {
  const pod = object("mesh", { spec: { containers: [{ name: "app" }], initContainers: [{ name: "proxy", restartPolicy: "Always" }] }, status: { phase: "Running", initContainerStatuses: [{ name: "proxy", started: true, ready: true, restartCount: 2, state: { running: {} } }], containerStatuses: [{ name: "app", ready: true, state: { running: {} } }] } });
  assert.deepEqual(podStatus(pod), { text: "Running", tone: "green" });
  assert.deepEqual(podReadyCount(pod), { ready: 2, total: 2, restarts: 2 });
  pod.status!.initContainerStatuses[0].started = false;
  assert.match(podStatus(pod).text, /^Init:/);
  pod.metadata.deletionTimestamp = new Date().toISOString();
  assert.equal(podStatus(pod).text, "Terminating");
});

test("finished Pods and retrying Jobs do not produce false terminal failure alarms", () => {
  const pod = object("finished", { status: { phase: "Succeeded" } });
  pod.metadata.creationTimestamp = "2020-01-01T00:00:00Z";
  assert.equal(podNotReadyLongEnough(pod), false);
  pod.status = { phase: "Running", conditions: [{ type: "Ready", status: "False", lastTransitionTime: new Date().toISOString() }] };
  assert.equal(podNotReadyLongEnough(pod), false);
  pod.status.conditions[0].lastTransitionTime = "2020-01-01T00:00:00Z";
  assert.equal(podNotReadyLongEnough(pod), true);
  assert.equal(jobFailed(object("retry", { status: { failed: 1, active: 1 } })), false);
  assert.equal(jobFailed(object("failed", { status: { conditions: [{ type: "Failed", status: "True" }] } })), true);
  assert.equal(workloadSeverity(pod), "warning");
});

test("quantities and scheduling totals include Pod resources and runtime overhead", () => {
  assert.equal(parseCpu("5e-1"), 500); assert.equal(parseCpu("250000000n"), 250);
  assert.equal(parseMem("1Ei"), 1024 ** 6); assert.equal(parseMem("1.5e3"), 1500);
  assert.equal(parseMem(512), 512); assert.equal(parseMem("wrong"), 0);
  const pod = object("capacity", { spec: { containers: [{ resources: { requests: { cpu: "100m", memory: "1Mi" } } }], resources: { requests: { cpu: "1" } }, overhead: { cpu: "20m", memory: "2Mi" } } });
  assert.deepEqual(podResources(pod), { cpu: 1020, mem: 3 * 1024 ** 2 });
});

test("bulk work is bounded and returns failures in original order", async () => {
  let active = 0, peak = 0;
  const result = await settleLimited(Array.from({ length: 31 }, (_, i) => i), async (value) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve)); --active;
    if (value === 5) throw new Error("PDB"); return value * 2;
  }, 4);
  assert.equal(peak, 4); assert.equal(result[5].status, "rejected");
  assert.deepEqual(result[20], { status: "fulfilled", value: 40 });
});

test("terminal transport keeps split UTF-8 bytes for xterm's streaming decoder", () => {
  const bytes = new TextEncoder().encode("Привет 🌍");
  const decoder = new TextDecoder(); let text = "";
  for (const byte of bytes) text += decoder.decode(terminalBytes(btoa(String.fromCharCode(byte))), { stream: true });
  text += decoder.decode(); assert.equal(text, "Привет 🌍");
});

test("OS deep link duplicates expire", () => {
  const recent = new RecentLinks();
  assert.equal(recent.accept("kaptan://same", 100), true);
  assert.equal(recent.accept("kaptan://same", 101), false);
  assert.equal(recent.accept("kaptan://same", 2200), true);
});

test("log buffer bounds both tiny-line count and huge-line memory", () => {
  const huge = boundedLogText("x".repeat(1_000_000)); assert.match(huge, /строка обрезана/);
  const lines = appendLogLines([], Array.from({ length: 1000 }, () => ({ text: huge })));
  assert.ok(lines.reduce((total, line) => total + line.text.length, 0) <= MAX_LOG_CHARS);
  assert.equal(appendLogLines([], Array.from({ length: 20_000 }, () => ({ text: "x" }))).length, MAX_LOG_LINES);
});

test("YAML drafts stay isolated across contexts and API groups until explicit discard", () => {
  const ref = { ctx: "team/prod", gvp: g, ns: "prod", name: "app" };
  const key = draftKey(ref), base = object("app");
  useDrafts.getState().set(key, { ref, base, baseText: "old", text: "new" });
  assert.equal(useDrafts.getState().drafts[key].text, "new");
  assert.notEqual(key, draftKey({ ...ref, ctx: "team/dev" }));
  assert.notEqual(key, draftKey({ ...ref, gvp: { ...g, group: "custom.io" } }));
  useDrafts.getState().set(key, null); assert.equal(useDrafts.getState().drafts[key], undefined);
});

test("a completed YAML save cannot erase edits made in another view during the request", () => {
  const ref = { ctx: "prod", gvp: g, ns: "prod", name: "app" };
  const key = draftKey(ref), saved = { ref, base: object("app"), baseText: "old", text: "saved" };
  useDrafts.getState().set(key, saved);
  const newer = { ...saved, text: "newer edits" };
  useDrafts.getState().set(key, newer);
  useDrafts.getState().clearIfCurrent(key, saved);
  assert.equal(useDrafts.getState().drafts[key], newer);
  useDrafts.getState().clearIfCurrent(key, newer);
  assert.equal(useDrafts.getState().drafts[key], undefined);
});
