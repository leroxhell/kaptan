import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { confirmNodeScheduling, openNodeDrain, useDialogs } from "../src/components/actions";
import { api, type GvpRef, type K8sObject } from "../src/lib/api";
import { useApp, type ObjRef } from "../src/store/app";

const nodeGvp: GvpRef = { group: "", version: "v1", kind: "Node", plural: "nodes", namespaced: false };
const ref: ObjRef = { ctx: "prod-east", gvp: nodeGvp, name: "worker-7", uid: "node-uid" };

function node(uid = "node-uid", cordoned = false, deleting = false): K8sObject {
  return {
    apiVersion: "v1",
    kind: "Node",
    metadata: { name: ref.name, uid, ...(deleting ? { deletionTimestamp: "2026-09-10T12:00:00Z" } : {}) },
    spec: { unschedulable: cordoned },
  };
}

function isolateDialogs(t: TestContext) {
  useDialogs.setState({ confirm: undefined, drain: undefined, scale: undefined, portForward: undefined });
  t.mock.method(useApp.getState(), "toast", () => {});
  t.after(() => useDialogs.setState({ confirm: undefined, drain: undefined, scale: undefined, portForward: undefined }));
}

test("cordon preparation is read-only and the confirmed action is bound to exact identity", async (t) => {
  isolateDialogs(t);
  const originalRef = structuredClone(ref);
  let reads = 0;
  const writes: unknown[][] = [];
  t.mock.method(api, "get", async (ctx, gvp, name, ns) => {
    reads++;
    assert.deepEqual([ctx, gvp, name, ns], [ref.ctx, ref.gvp, ref.name, ref.ns]);
    return node();
  });
  t.mock.method(api, "nodeAction", async (...args: unknown[]) => { writes.push(args); return { ok: true }; });

  await confirmNodeScheduling(ref, false);

  assert.deepEqual(ref, originalRef);
  assert.equal(reads, 1);
  assert.deepEqual(writes, []);
  const confirm = useDialogs.getState().confirm;
  assert.equal(confirm?.confirmLabel, "Cordon");
  await confirm!.run();
  assert.equal(reads, 2);
  assert.deepEqual(writes, [["prod-east", "cordon", "worker-7", "node-uid"]]);
});

test("a recreated Node between preparation and confirmation blocks the write", async (t) => {
  isolateDialogs(t);
  let reads = 0;
  let writes = 0;
  t.mock.method(api, "get", async () => node(++reads === 1 ? "node-uid" : "replacement-uid"));
  t.mock.method(api, "nodeAction", async () => { writes++; return { ok: true }; });

  await confirmNodeScheduling(ref, false);
  const confirm = useDialogs.getState().confirm;
  assert.ok(confirm);
  await assert.rejects(confirm.run(), /пересоздана/);
  assert.equal(writes, 0);
});

test("a changed cordon state between preparation and confirmation blocks the write", async (t) => {
  isolateDialogs(t);
  let reads = 0;
  let writes = 0;
  t.mock.method(api, "get", async () => node("node-uid", ++reads > 1));
  t.mock.method(api, "nodeAction", async () => { writes++; return { ok: true }; });

  await confirmNodeScheduling(ref, false);
  const confirm = useDialogs.getState().confirm;
  assert.ok(confirm);
  await assert.rejects(confirm.run(), /Состояние планирования/);
  assert.equal(writes, 0);
});

test("unavailable and deleting Nodes do not open scheduling or drain dialogs", async (t) => {
  isolateDialogs(t);
  let unavailable = true;
  let writes = 0;
  t.mock.method(api, "get", async () => {
    if (unavailable) throw new Error("cluster unavailable");
    return node("node-uid", false, true);
  });
  t.mock.method(api, "nodeAction", async () => { writes++; return { ok: true }; });

  await confirmNodeScheduling(ref, false);
  await openNodeDrain(ref);
  assert.equal(useDialogs.getState().confirm, undefined);
  assert.equal(useDialogs.getState().drain, undefined);

  unavailable = false;
  await confirmNodeScheduling(ref, false);
  await openNodeDrain(ref);
  assert.equal(useDialogs.getState().confirm, undefined);
  assert.equal(useDialogs.getState().drain, undefined);
  assert.equal(writes, 0);
});

test("drain preparation only opens the UID-bound preview dialog", async (t) => {
  isolateDialogs(t);
  let writes = 0;
  t.mock.method(api, "get", async () => node());
  t.mock.method(api, "nodeAction", async () => { writes++; return { ok: true }; });

  await openNodeDrain(ref);

  assert.deepEqual(useDialogs.getState().drain, { ctx: "prod-east", node: "worker-7", uid: "node-uid" });
  assert.equal(useDialogs.getState().confirm, undefined);
  assert.equal(writes, 0);
});

test("a late Node preflight cannot replace a newer action", async (t) => {
  isolateDialogs(t);
  let resolveFirst!: (value: K8sObject) => void;
  let reads = 0;
  t.mock.method(api, "get", async () => ++reads === 1 ? new Promise<K8sObject>((resolve) => { resolveFirst = resolve; }) : node());
  const earlier = confirmNodeScheduling(ref, false);
  await openNodeDrain(ref);
  const preview = useDialogs.getState().drain;
  resolveFirst(node());
  await earlier;
  assert.equal(useDialogs.getState().confirm, undefined);
  assert.equal(useDialogs.getState().drain, preview);
});

test("opening another dialog invalidates an in-flight Node preparation", async (t) => {
  isolateDialogs(t);
  let resolveRead!: (value: K8sObject) => void;
  t.mock.method(api, "get", async () => new Promise<K8sObject>((resolve) => { resolveRead = resolve; }));
  const preparation = openNodeDrain(ref);
  const next = { title: "Another action", message: "Explicit user action", run: async () => {} };
  useDialogs.getState().setConfirm(next);
  resolveRead(node());
  await preparation;
  assert.equal(useDialogs.getState().confirm, next);
  assert.equal(useDialogs.getState().drain, undefined);
});
