import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openNodeDrainBatch, setNodesScheduling, useDialogs } from "../src/components/actions";
import { ApiHttpError, api, type DrainPreview, type DrainStatus, type GvpRef, type K8sObject } from "../src/lib/api";
import { sameEvictions } from "../src/lib/drain";
import { drainQueuedNode, runDrainQueue } from "../src/lib/drainQueue";
import { useApp, type ObjRef } from "../src/store/app";
import { useActivity } from "../src/store/activity";
import { needsNewLook, rowKey, useDrainBatch } from "../src/store/drainBatch";
import { drainKey, useDrains } from "../src/store/drains";

const nodeGvp: GvpRef = { group: "", version: "v1", kind: "Node", plural: "nodes", namespaced: false };
const target = (node: string) => ({ ctx: "prod-east", node, uid: `uid-${node}` });
const nodeNames = ["a", "b", "c"];

function node(name: string, cordoned = false): K8sObject {
  return { apiVersion: "v1", kind: "Node", metadata: { name, uid: `uid-${name}` }, spec: { unschedulable: cordoned } };
}

function preview(uids: string[], nodeUid: string): DrainPreview {
  return {
    inspection: {
      collectedAt: "2026-11-25T12:00:00Z",
      errors: [],
      pods: uids.map((uid) => ({
        ns: "prod", name: `web-${uid}`, uid, skip: null, terminating: false,
        controller: { kind: "ReplicaSet", name: "web", replicas: 3, readyReplicas: 3 }, pdbs: [], storage: [], warnings: [], unknown: [],
      })),
    },
    nodeUid, approvedUids: uids, ok: true, total: uids.length, evictable: uids.length, skipped: [], unmanaged: [], emptyDir: [],
  };
}

const status = (id: string, node: string, phase: DrainStatus["phase"]): DrainStatus => ({
  id, ctx: "prod-east", node, phase, total: 1, remaining: phase === "running" ? 1 : 0, evicted: phase === "running" ? 0 : 1, skipped: 0,
  message: phase === "complete" ? "Drain выполнен: все одобренные Pod завершены."
    : phase === "failed" ? "Drain не выполнен: Pod web-new не было в одобренном предпросмотре."
    : "Drain остановлен.",
});

interface Note { kind: string; title: string; detail?: string }

function setup(t: TestContext) {
  const notes: Note[] = [];
  const clean = () => {
    useDialogs.setState({ confirm: undefined, drain: undefined, drainBatch: undefined, scale: undefined, portForward: undefined });
    useDrains.setState({ entries: {} });
    useDrainBatch.setState({ rows: [], running: false, stopRequested: false, unseenResult: false });
    useActivity.setState({ pending: {} });
  };
  clean();
  t.mock.method(useApp.getState(), "toast", (kind: string, title: string, detail?: string) => { notes.push({ kind, title, detail }); });
  t.after(clean);
  return notes;
}

interface Rules {
  fresh?: Record<string, DrainPreview | Error>;
  start?: (name: string, id: string) => Promise<DrainStatus>;
  status?: (name: string, id: string) => Promise<DrainStatus>;
}

function world(t: TestContext, pods: Record<string, string[]>, rules: Rules = {}) {
  const seen = { started: [] as { name: string; id: string }[], previewed: [] as string[] };
  const owner = new Map<string, string>();
  t.mock.method(api, "drainPreview", async (_ctx: string, name: string, uid?: string) => {
    seen.previewed.push(name);
    const fresh = rules.fresh?.[name];
    if (fresh instanceof Error) throw fresh;
    return fresh ?? preview(pods[name] ?? [], uid ?? `uid-${name}`);
  });
  t.mock.method(api, "startDrain", async (_ctx: string, name: string, _approved: DrainPreview, id: string) => {
    owner.set(id, name);
    seen.started.push({ name, id });
    return rules.start ? rules.start(name, id) : status(id, name, "running");
  });
  t.mock.method(api, "drainStatus", async (id: string) => {
    const name = owner.get(id) ?? "?";
    return rules.status ? rules.status(name, id) : status(id, name, "complete");
  });
  return seen;
}

const reviewed = (names: string[], pods: Record<string, string[]>) =>
  Object.fromEntries(names.map((name) => [rowKey(target(name)), preview(pods[name] ?? [], `uid-${name}`)]));
const fast = (isOpen: () => boolean = () => false) => {
  let n = 0;
  return { sleep: async () => {}, uuid: () => `op-${++n}`, isOpen };
};
const open = (names: string[]) => openNodeDrainBatch(names.map(target));
const steps = () => useDrainBatch.getState().rows.map((row) => row.step.state);
const row = (name: string) => useDrainBatch.getState().rows[nodeNames.indexOf(name)].step;
const entry = (name: string) => useDrains.getState().entries[drainKey("prod-east", name, `uid-${name}`)];
const titles = (notes: Note[]) => notes.map((note) => note.title);

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await settle();
  assert.ok(condition(), "the queue reached the expected point");
}

test("several Nodes are cordoned or uncordonned, each checked again right before its own write", async (t) => {
  const refs: ObjRef[] = nodeNames.map((name) => ({ ctx: "prod-east", gvp: nodeGvp, name, uid: `uid-${name}` }));
  const live: Record<string, K8sObject> = { a: node("a"), b: node("b"), c: node("c") };
  const writes: unknown[][] = [];
  t.mock.method(api, "get", async (_ctx: string, _gvp: GvpRef, name: string) => live[name]);
  t.mock.method(api, "nodeAction", async (...args: unknown[]) => { writes.push(args); return { ok: true }; });

  const results = await setNodesScheduling(refs.map((ref) => ({ ref, cordoned: false })));
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled", "fulfilled"]);
  assert.deepEqual(writes, [["prod-east", "cordon", "a", "uid-a"], ["prod-east", "cordon", "b", "uid-b"], ["prod-east", "cordon", "c", "uid-c"]]);

  for (const object of Object.values(live)) object.spec!.unschedulable = true;
  live.b.spec!.unschedulable = false;
  writes.length = 0;
  const uncordon = await setNodesScheduling(refs.map((ref) => ({ ref, cordoned: true })));
  assert.deepEqual(uncordon.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.match(String(uncordon[1].reason?.message), /Состояние планирования/);
  assert.deepEqual(writes, [["prod-east", "uncordon", "a", "uid-a"], ["prod-east", "uncordon", "c", "uid-c"]]);
});

test("the drain queue opens for the chosen Nodes, shows a running one as it is, and starts a finished one over", (t) => {
  const notes = setup(t);
  open(["a", "b"]);
  assert.deepEqual(useDialogs.getState().drainBatch, [target("a"), target("b")]);
  assert.deepEqual(useDrainBatch.getState().rows.map((r) => r.key), [rowKey(target("a")), rowKey(target("b"))]);

  useDrainBatch.setState({ running: true });
  useDrainBatch.getState().setRow(rowKey(target("a")), { step: { state: "complete", opId: "op-1" }, included: false });
  open(["a", "b"]);
  assert.equal(row("a").state, "complete");

  useDrainBatch.setState({ running: false });
  open(["a", "b"]);
  assert.deepEqual(steps(), ["idle", "idle"]);
  assert.equal(useDrainBatch.getState().rows.every((r) => r.included), true);

  open(["c"]);
  assert.deepEqual(useDrainBatch.getState().rows.map((r) => r.target.node), ["c"]);
  assert.deepEqual(notes, []);
});

test("while a queue runs, other Nodes bring it back instead of replacing it", (t) => {
  const notes = setup(t);
  open(["a", "b"]);
  useDrainBatch.setState({ running: true });
  useDialogs.getState().setDrainBatch(undefined);

  open(["c"]);
  assert.deepEqual(useDrainBatch.getState().rows.map((r) => r.target.node), ["a", "b"]);
  assert.deepEqual(useDialogs.getState().drainBatch, [target("a"), target("b")]);
  assert.equal(notes.length, 1);
  assert.match(notes[0].title, /Другая очередь Drain ещё выполняется/);
});

test("a fresh preview passes only when it evicts exactly the Pods that were read", () => {
  const read = preview(["p2", "p1"], "uid-a");
  assert.equal(sameEvictions(read, preview(["p1", "p2"], "uid-a")), true, "the order of the Pods is not the point");
  assert.equal(sameEvictions(read, preview(["p1"], "uid-a")), false, "a Pod is gone");
  assert.equal(sameEvictions(read, preview(["p1", "p2", "p3"], "uid-a")), false, "a Pod appeared");
  assert.equal(sameEvictions(read, preview(["p1", "p2"], "uid-new")), false, "the Node was recreated");
  assert.deepEqual((["changed", "unavailable", "failed", "unknown"] as const).map(needsNewLook), [true, true, false, false]);
});

test("the queue drains one Node at a time, and the next starts only when the previous one completed", async (t) => {
  const notes = setup(t);
  const pods = { a: ["a1"], b: ["b1"], c: ["c1"] };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const seen = world(t, pods, { status: async (name, id) => { if (name === "a") await gate; return status(id, name, "complete"); } });
  open(nodeNames);
  const run = runDrainQueue(reviewed(nodeNames, pods), fast());
  await until(() => seen.started.length === 1);
  await settle();
  assert.deepEqual(seen.started.map((s) => s.name), ["a"], "b does not start while a is still draining");
  assert.deepEqual(steps(), ["running", "idle", "idle"]);
  assert.equal(entry("a")?.batch, true, "the single-Node window leaves a queued operation alone");
  assert.equal(entry("a")?.starting, false);

  release();
  await run;
  assert.deepEqual(seen.started.map((s) => s.name), nodeNames);
  assert.deepEqual(steps(), ["complete", "complete", "complete"]);
  assert.deepEqual(seen.previewed, nodeNames, "each Node is checked again right before its own turn");
  assert.equal(useDrainBatch.getState().running, false);
  assert.deepEqual(titles(notes), [
    "Drain выполнен: a · prod-east", "Drain выполнен: b · prod-east", "Drain выполнен: c · prod-east", "Drain выполнен: Node (3)",
  ], "a closed window hears about every Node, and then the whole queue");
});

test("with its window open the queue announces only the summary", async (t) => {
  const notes = setup(t);
  const pods = { a: ["a1"], b: ["b1"] };
  world(t, pods);
  open(["a", "b"]);
  useDialogs.getState().setDrainBatch(["a", "b"].map(target));
  await runDrainQueue(reviewed(["a", "b"], pods), fast(() => true));
  assert.deepEqual(titles(notes), ["Drain выполнен: Node (2)"]);
});

test("a Node whose Pods changed since they were read is not started, and the queue stops there", async (t) => {
  const notes = setup(t);
  const pods = { a: ["a1"], b: ["b1"], c: ["c1"] };
  const seen = world(t, pods, { fresh: { b: preview(["b1", "b2"], "uid-b") } });
  open(nodeNames);
  await runDrainQueue(reviewed(nodeNames, pods), fast());

  assert.deepEqual(seen.started.map((s) => s.name), ["a"], "nothing is sent for a Node that is not what was read");
  assert.deepEqual(steps(), ["complete", "stopped", "idle"]);
  const b = row("b");
  assert.equal(b.state === "stopped" && b.stop, "changed");
  assert.equal(entry("b"), undefined, "no operation exists for it");
  assert.equal(notes.at(-1)?.title, "Очередь Drain остановлена на b · prod-east");
  assert.match(notes.at(-1)?.detail ?? "", /Drain не запускался\.[\s\S]*Не запущены: c\./);
});

test("a Node that cannot be checked before its turn stops the queue without a request", async (t) => {
  setup(t);
  const pods = { a: ["a1"], b: ["b1"] };
  const seen = world(t, pods, { fresh: { b: new ApiHttpError("Идентичность ноды изменилась; откройте ноду заново", 409) } });
  open(["a", "b"]);
  await runDrainQueue(reviewed(["a", "b"], pods), fast());

  assert.deepEqual(seen.started.map((s) => s.name), ["a"]);
  const b = row("b");
  assert.equal(b.state === "stopped" && b.stop, "unavailable");
  assert.match(b.state === "stopped" ? b.reason : "", /Не удалось проверить ноду перед запуском: Идентичность ноды изменилась/);
});

test("a drain that fails stops the queue and leaves the waiting Nodes untouched", async (t) => {
  const notes = setup(t);
  const pods = { a: ["a1"], b: ["b1"], c: ["c1"] };
  const seen = world(t, pods, { status: async (name, id) => status(id, name, name === "b" ? "failed" : "complete") });
  open(nodeNames);
  await runDrainQueue(reviewed(nodeNames, pods), fast());

  assert.deepEqual(seen.started.map((s) => s.name), ["a", "b"]);
  assert.deepEqual(steps(), ["complete", "stopped", "idle"]);
  const b = row("b");
  assert.equal(b.state === "stopped" && b.stop, "failed");
  assert.match(b.state === "stopped" ? b.reason : "", /Drain не выполнен: Pod web-new/);
  assert.equal(b.state === "stopped" && b.opId, seen.started[1].id);
  assert.equal(entry("b")?.status?.phase, "failed");
  assert.equal(notes.at(-1)?.title, "Очередь Drain остановлена на b · prod-east");
  assert.match(notes.at(-1)?.detail ?? "", /Не запущены: c\./);
});

test("stopping the queue lets the Node being drained finish and starts nothing more; the rest can be continued", async (t) => {
  const notes = setup(t);
  const pods = { a: ["a1"], b: ["b1"], c: ["c1"] };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held = true;
  const seen = world(t, pods, { status: async (name, id) => { if (held && name === "a") await gate; return status(id, name, "complete"); } });
  open(nodeNames);
  const run = runDrainQueue(reviewed(nodeNames, pods), fast());
  await until(() => seen.started.length === 1);
  useDrainBatch.getState().requestStop();
  assert.equal(useDrainBatch.getState().stopRequested, true);
  release();
  await run;

  assert.deepEqual(seen.started.map((s) => s.name), ["a"]);
  assert.deepEqual(steps(), ["complete", "idle", "idle"]);
  assert.equal(notes.at(-1)?.kind, "info");
  assert.equal(notes.at(-1)?.title, "Очередь Drain остановлена");
  assert.match(notes.at(-1)?.detail ?? "", /Drain выполнен для 1 из 3 Node\. Не запущены: b, c\./);

  held = false;
  await runDrainQueue(reviewed(nodeNames, pods), fast());
  assert.deepEqual(seen.started.map((s) => s.name), nodeNames);
  assert.deepEqual(steps(), ["complete", "complete", "complete"]);
  assert.equal(useDrainBatch.getState().stopRequested, false);
});

test("a cancelled drain stops the queue with the reason the backend gave", async (t) => {
  setup(t);
  const pods = { a: ["a1"], b: ["b1"], c: ["c1"] };
  const seen = world(t, pods, { start: async (name, id) => status(id, name, name === "b" ? "cancelled" : "running") });
  open(nodeNames);
  await runDrainQueue(reviewed(nodeNames, pods), fast());

  assert.deepEqual(seen.started.map((s) => s.name), ["a", "b"]);
  assert.deepEqual(steps(), ["complete", "stopped", "idle"]);
  const b = row("b");
  assert.equal(b.state === "stopped" && b.stop, "cancelled");
  assert.equal(b.state === "stopped" && b.reason, "Drain остановлен.");
});

test("a Node whose drain may or may not have started stops the queue and is handed to the single-Node window", async (t) => {
  setup(t);
  const pods = { a: ["a1"], b: ["b1"], c: ["c1"] };
  const seen = world(t, pods, {
    start: async (name, id) => {
      if (name === "b") throw new TypeError("fetch failed");
      return status(id, name, "running");
    },
  });
  open(nodeNames);
  await runDrainQueue(reviewed(nodeNames, pods), fast());

  assert.deepEqual(seen.started.map((s) => s.name), ["a", "b"]);
  assert.deepEqual(steps(), ["complete", "stopped", "idle"]);
  assert.equal(row("b").state === "stopped" && row("b").stop, "unknown");
  assert.equal(entry("b")?.batch, false, "the single-Node window's monitor keeps asking about it");
  assert.equal(entry("b")?.rejected, false, "the backend did not refuse it, so nobody may assume it never ran");
  assert.equal(entry("b")?.starting, false);
  assert.equal(entry("b")?.requestError, "fetch failed");
});

test("a request the backend refuses stops the queue and is not retried", async (t) => {
  setup(t);
  const pods = { a: ["a1"], b: ["b1"] };
  const seen = world(t, pods, {
    start: async (name, id) => {
      if (name === "b") throw new ApiHttpError("Drain для этой ноды в этом context уже выполняется", 409);
      return status(id, name, "running");
    },
  });
  open(["a", "b"]);
  await runDrainQueue(reviewed(["a", "b"], pods), fast());

  assert.deepEqual(seen.started.map((s) => s.name), ["a", "b"]);
  assert.deepEqual(steps(), ["complete", "stopped"]);
  const b = row("b");
  assert.equal(b.state === "stopped" && b.stop, "failed");
  assert.match(b.state === "stopped" ? b.reason : "", /Drain не выполнен: Drain для этой ноды в этом context уже выполняется/);
  assert.equal(entry("b")?.rejected, true);
  assert.equal(entry("b")?.batch, true);
});

test("a Node switched off in the queue is passed over, and a second run cannot start over a running one", async (t) => {
  setup(t);
  const pods = { a: ["a1"], b: ["b1"], c: ["c1"] };
  const seen = world(t, pods);
  open(nodeNames);
  useDrainBatch.getState().setRow(rowKey(target("b")), { included: false });
  await runDrainQueue(reviewed(nodeNames, pods), fast());
  assert.deepEqual(seen.started.map((s) => s.name), ["a", "c"]);
  assert.deepEqual(steps(), ["complete", "idle", "complete"]);

  t.mock.method(api, "drainStatus", async () => { throw new Error("offline"); });
  useDrainBatch.getState().setRow(rowKey(target("b")), { included: true });
  let n = 100;
  const slow = { sleep: () => new Promise<void>(() => {}), uuid: () => `op-${++n}`, isOpen: () => false };
  const held = runDrainQueue(reviewed(nodeNames, pods), slow);
  await until(() => seen.started.length === 3);
  await runDrainQueue(reviewed(nodeNames, pods), fast());
  assert.equal(useDrainBatch.getState().running, true);
  assert.deepEqual(seen.started.map((s) => s.name), ["a", "c", "b"]);
  void held;
});

test("a queued Node without a read preview is not started, and one whose status cannot be read ends as unknown", async (t) => {
  setup(t);
  world(t, { a: ["a1"] }, { status: async () => { throw new Error("connection reset"); } });
  assert.deepEqual(await drainQueuedNode(target("a"), undefined), { outcome: "unavailable", message: "нет предпросмотра" });

  const result = await drainQueuedNode(target("a"), preview(["a1"], "uid-a"), fast());
  assert.equal(result.outcome, "unknown");
  assert.match(result.outcome === "unknown" || result.outcome === "rejected" ? result.message : "", /connection reset/);
  assert.equal(entry("a")?.batch, false);
});

test("a queue that ends with its window out of the way leaves its result to come back to, and opening the window settles it", async (t) => {
  setup(t);
  const pods = { a: ["a1"], b: ["b1"] };
  const seen = world(t, pods);
  open(["a", "b"]);
  await runDrainQueue(reviewed(["a", "b"], pods), fast(() => true));
  assert.equal(useDrainBatch.getState().unseenResult, false);

  useDrainBatch.setState({ rows: [], unseenResult: false });
  open(["a", "b"]);
  await runDrainQueue(reviewed(["a", "b"], pods), fast(() => false));
  assert.equal(useDrainBatch.getState().unseenResult, true);
  assert.equal(seen.started.length, 4);

  useDrainBatch.getState().seeResults();
  assert.deepEqual(steps(), ["complete", "complete"]);
  assert.equal(useDrainBatch.getState().unseenResult, false);

  useDrainBatch.setState({ rows: [], unseenResult: false });
  open(["a"]);
  let inView = true;
  const seenWhileRunning = world(t, pods, { status: async () => { inView = false; return status("x", "x", "complete"); } });
  await runDrainQueue(reviewed(["a"], pods), fast(() => inView));
  assert.equal(useDrainBatch.getState().unseenResult, true);
  assert.equal(seenWhileRunning.started.length, 1);
  open(["c"]);
  assert.equal(useDrainBatch.getState().unseenResult, false);
});
