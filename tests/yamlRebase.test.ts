import assert from "node:assert/strict";
import { test } from "node:test";
import { rebaseEdit, sameValue } from "../src/lib/yamlRebase";

const deployment = (spec: Record<string, unknown>, status: Record<string, unknown>) => ({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", resourceVersion: "10" }, spec, status });

test("an edit is carried over to the newer version: what was not touched comes from the cluster, what was edited stays", () => {
  const base = deployment({ replicas: 3, template: { labels: { app: "web" }, image: "web:1.27" } }, { readyReplicas: 3 });
  const edited = deployment({ replicas: 3, template: { labels: { app: "web" }, image: "web:1.28" } }, { readyReplicas: 3 });
  const current = { ...deployment({ replicas: 8, template: { labels: { app: "web", tier: "api" }, image: "web:1.27" } }, { readyReplicas: 8 }), metadata: { name: "web", resourceVersion: "11" } };

  const { value, overridden } = rebaseEdit(base, edited, current);
  assert.deepEqual(value.spec, { replicas: 8, template: { labels: { app: "web", tier: "api" }, image: "web:1.28" } });
  assert.deepEqual(value.status, { readyReplicas: 8 }, "status was not touched, so it is the cluster's");
  assert.equal(value.metadata.resourceVersion, "11", "the edit now stands on the new version");
  assert.deepEqual(overridden, []);
});

test("a field the user removed is removed, one they added is added", () => {
  const base = { a: 1, b: 2, nested: { x: 1, y: 2 } };
  const edited = { a: 1, nested: { x: 1, z: 3 } };
  const current = { a: 1, b: 2, nested: { x: 9, y: 2 }, extra: true };
  assert.deepEqual(rebaseEdit(base, edited, current).value, { a: 1, nested: { x: 9, z: 3 }, extra: true });
});

test("with nothing changed the cluster's version stands, and with the cluster unchanged the edit does", () => {
  const base = { a: 1 };
  const edited = { a: 1 };
  const current = { a: 5, b: 6 };
  assert.deepEqual(rebaseEdit(base, edited, current).value, current);
  assert.deepEqual(rebaseEdit(base, { a: 2 }, base).value, { a: 2 });
  assert.deepEqual(rebaseEdit(base, { a: 2 }, base).overridden, []);
});

test("a field changed on both sides keeps the user's value, and the place is named", () => {
  const base = { spec: { replicas: 3, "template/spec": { paused: false }, note: "a/b~c" }, list: [1, 2, 3] };
  const edited = { spec: { replicas: 5, "template/spec": { paused: true }, note: "mine" }, list: [3, 2, 1] };
  const current = { spec: { replicas: 7, "template/spec": { paused: false, extra: 1 }, note: "theirs" }, list: [1, 2, 3, 4] };
  const { value, overridden } = rebaseEdit(base, edited, current);
  assert.deepEqual(value, { spec: { replicas: 5, "template/spec": { paused: true, extra: 1 }, note: "mine" }, list: [3, 2, 1] }, "a list the user edited is replaced whole, as the editor shows it");
  assert.deepEqual(overridden, ["/spec/replicas", "/spec/note", "/list"]);
});

test("a value that changed shape is the user's, and a change on one side alone is never a clash", () => {
  const base = { a: { x: 1 }, b: 1 };
  assert.deepEqual(rebaseEdit(base, { a: [1, 2], b: 1 }, { a: { x: 2 }, b: 1 }).overridden, ["/a"], "an object became a list on one side and changed on the other");
  assert.deepEqual(rebaseEdit(base, { a: { x: 1 }, b: 2 }, { a: { x: 2 }, b: 1 }).overridden, [], "different fields changed on each side");
  assert.deepEqual(rebaseEdit({ a: null }, { a: 1 }, { a: 2 }).value, { a: 1 });
});

test("two values are the same in content whatever the order of their keys", () => {
  assert.equal(sameValue({ a: 1, b: [1, { c: 2, d: 3 }] }, { b: [1, { d: 3, c: 2 }], a: 1 }), true);
  assert.equal(sameValue({ a: 1, b: undefined }, { a: 1 }), false);
  assert.equal(sameValue([1, 2], [2, 1]), false);
  assert.equal(sameValue("1", 1), false);
});
