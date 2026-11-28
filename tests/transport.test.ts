import assert from "node:assert/strict";
import { test } from "node:test";
import { api, http, ApiHttpError, type GvpRef } from "../src/lib/api";
import { MAX_LINGERING, WARM_MS, WatchPool, watchScopes, withContext } from "../src/data/watch";
import { LogStreams } from "../src/lib/logStreams";
import { beginActivity, hasActivity, useActivity } from "../src/store/activity";
Object.assign(globalThis, { location: { protocol: "http:", host: "localhost:1420" } });
const g: GvpRef = { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
class Socket {
  static all: Socket[] = [];
  onmessage?: (event: any) => void; onopen?: () => void; onclose?: () => void; onerror?: () => void;
  closed = false;
  constructor(public url: string) { Socket.all.push(this); }
  close() { this.closed = true; this.onclose?.(); }
  message(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

test("HTTP uses opaque context segments, UID preconditions and follows list pagination", async (t) => {
  const calls: { url: string; init?: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: any, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const body = String(url).includes("/list?") ? String(url).includes("continue=") ? { items: [{ metadata: { name: "last" } }] } : { items: [{ metadata: { name: "first" } }], continue: "a/b+=" } : { ok: true };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  await api.ping("team/prod?east#%");
  assert.match(calls[0].url, /team%2Fprod%3Feast%23%25\/ping$/);
  await api.delete("team/prod", g, "app", "prod", "expected-uid");
  assert.match(calls[1].url, /uid=expected-uid/); assert.equal(calls[1].init?.method, "DELETE");
  const list = await api.list("team/prod", g, { ns: "prod" });
  assert.deepEqual(list.items.map((o) => o.metadata.name), ["first", "last"]);
  assert.match(calls.at(-1)!.url, /continue=a%2Fb%2B%3D/);
});

test("forbidden HTTP requests stay errors and are never silently retried", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return new Response('{"error":"forbidden"}', { status: 403 }); });
  await assert.rejects(http("/denied"), (error: any) => error instanceof ApiHttpError && error.status === 403);
  assert.equal(calls, 1);
});

test("inspection views require backend acknowledgement rather than accepting trimmed objects", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response('{"items":[]}'));
  await assert.rejects(api.list("prod", g, { view: "references" }), /не поддерживает/);
});

test("in-flight writes and background drain work independently protect closing and release on errors", async (t) => {
  const finishDrain = beginActivity("Drain prod");
  t.mock.method(globalThis, "fetch", async () => {
    assert.equal(Object.keys(useActivity.getState().pending).length, 2);
    return new Response('{"error":"conflict"}', { status: 409 });
  });
  await assert.rejects(http("/write", { method: "POST" }), (error: any) => error.status === 409);
  assert.equal(Object.keys(useActivity.getState().pending).length, 1);
  finishDrain(); finishDrain(); assert.equal(hasActivity(), false);
});

test("watch pool shares identical scopes, isolates namespaces and releases hidden scopes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); Socket.all = [];
  Object.assign(globalThis, { WebSocket: Socket });
  const pool = new WatchPool();
  const a = pool.subscribe("team/prod", g, () => {}, "one");
  const b = pool.subscribe("team/prod", g, () => {}, "one");
  const c = pool.subscribe("team/prod", g, () => {}, "two");
  await flush(); assert.equal(Socket.all.length, 2);
  assert.match(Socket.all[0].url, /team%2Fprod\/watch/);
  assert.match(Socket.all[0].url, /ns=one/);
  Socket.all[0].message({ type: "snapshot", objects: [{ metadata: { name: "app", uid: "u" } }] });
  assert.equal(pool.get("team/prod", g, "one").items.size, 1);
  assert.equal(pool.get("team/prod", g, "two").items.size, 0);
  a(); b(); c(); t.mock.timers.tick(WARM_MS + 1);
  assert.ok(Socket.all.every((socket) => socket.closed));
  assert.deepEqual(watchScopes(g, ["two", "one", "one"]), ["one", "two"]);
});

test("a scope the user left stays live for a while, reconnects, and only the most recent ones are kept", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); Socket.all = []; Object.assign(globalThis, { WebSocket: Socket });
  const pool = new WatchPool();
  const leave = pool.subscribe("prod", g, () => {}, "pods");
  await flush(); Socket.all[0].message({ type: "snapshot", objects: [{ metadata: { name: "app", uid: "u" } }] });
  leave(); t.mock.timers.tick(10 * 60_000);
  assert.equal(Socket.all[0].closed, false, "still live ten minutes after leaving");
  Socket.all[0].message({ type: "apply", object: { metadata: { name: "new", uid: "n" } } });
  const back = pool.subscribe("prod", g, () => {}, "pods");
  assert.equal(pool.get("prod", g, "pods").items.size, 2);
  assert.equal(pool.get("prod", g, "pods").ready, true);
  await flush(); assert.equal(Socket.all.length, 1);
  back();
  Socket.all[0].close(); t.mock.timers.tick(30_000); await flush();
  assert.equal(Socket.all.length, 2);
  for (let i = 0; i < MAX_LINGERING + 3; i++) { const off = pool.subscribe("prod", g, () => {}, `ns-${i}`); await flush(); off(); }
  const open = Socket.all.filter((s) => !s.closed).length;
  assert.equal(open, MAX_LINGERING);
  assert.equal(Socket.all[1].closed, true, "the oldest lingering stream is closed first");
  t.mock.timers.tick(WARM_MS + 1);
  assert.ok(Socket.all.every((socket) => socket.closed));
});

test("permanent watch errors stop retries until an explicit reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); Socket.all = []; Object.assign(globalThis, { WebSocket: Socket });
  const pool = new WatchPool(), unsubscribe = pool.subscribe("prod", g, () => {});
  await flush(); Socket.all[0].message({ type: "error", message: "forbidden", retry: false }); Socket.all[0].close();
  t.mock.timers.tick(60_000); await flush(); assert.equal(Socket.all.length, 1);
  pool.restart("prod"); await flush(); assert.equal(Socket.all.length, 2);
  unsubscribe(); t.mock.timers.tick(WARM_MS + 1);
});

test("unchanged watch objects keep their identity so row caches hit", () => {
  const a = { metadata: { name: "a", uid: "a" } } as any, b = { metadata: { name: "b", uid: "b" } } as any;
  const first = withContext(a, "prod");
  assert.equal(first.__ctx, "prod");
  assert.equal(withContext(a, "prod"), first);
  assert.notEqual(withContext(b, "prod"), first);
  assert.equal(a.__ctx, undefined);
});

test("returning to the window reconnects dropped watches without waiting out the backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); Socket.all = []; Object.assign(globalThis, { WebSocket: Socket });
  const pool = new WatchPool(), unsubscribe = pool.subscribe("prod", g, () => {});
  await flush(); Socket.all[0].close();
  t.mock.timers.tick(100); await flush(); assert.equal(Socket.all.length, 1);
  pool.resumeNow(); await flush(); assert.equal(Socket.all.length, 2);
  t.mock.timers.tick(60_000); await flush(); assert.equal(Socket.all.length, 2);
  pool.resumeNow(); await flush(); assert.equal(Socket.all.length, 2);
  unsubscribe(); t.mock.timers.tick(WARM_MS + 1);
});

test("rollout preserves surviving log connections and resumes without duplicating the timestamp boundary", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); Socket.all = []; Object.assign(globalThis, { WebSocket: Socket });
  const lines: string[] = [], manager = new LogStreams({ ctx: "team/prod", ns: "prod", range: "300", previous: false, line: (_, line) => lines.push(line), status: () => {} });
  const a = { pod: "app-a", uid: "uid-a", container: "app", key: "a" }, b = { ...a, pod: "app-b", key: "b" };
  manager.reconcile([a]); await flush(); const original = Socket.all[0];
  const line = "2026-09-04T00:00:00.123456789Z repeated";
  original.message({ type: "line", text: line });
  manager.reconcile([a, b]); await flush(); assert.equal(Socket.all.length, 2); assert.equal(original.closed, false);
  original.close(); t.mock.timers.tick(30_000); await flush();
  const resumed = Socket.all.at(-1)!; assert.match(resumed.url, /sinceTime=2026-09-04/);
  resumed.message({ type: "line", text: line }); resumed.message({ type: "line", text: line });
  assert.deepEqual(lines, [line, line]);
  manager.close(); assert.ok(Socket.all.every((socket) => socket.closed));
});

test("Node Pod watches share exact selectors and isolate nodes, contexts and unfiltered tables", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); Socket.all = []; Object.assign(globalThis, { WebSocket: Socket });
  const pool = new WatchPool();
  const off = [pool.subscribe("prod", g, () => {}, undefined, "spec.nodeName=a"), pool.subscribe("prod", g, () => {}, undefined, "spec.nodeName=a"), pool.subscribe("prod", g, () => {}, undefined, "spec.nodeName=b"), pool.subscribe("stage", g, () => {}, undefined, "spec.nodeName=a"), pool.subscribe("prod", g, () => {})];
  await flush(); assert.equal(Socket.all.length, 4);
  assert.equal(new URL(Socket.all[0].url).searchParams.get("fields"), "spec.nodeName=a");
  Socket.all[0].message({ type: "snapshot", objects: [{ metadata: { uid: "a" } }] });
  assert.equal(pool.get("prod", g, undefined, "spec.nodeName=a").items.size, 1);
  for (const [ctx, fields] of [["prod", "spec.nodeName=b"], ["stage", "spec.nodeName=a"], ["prod", undefined]]) assert.equal(pool.get(ctx!, g, undefined, fields).items.size, 0);
  Socket.all[0].message({ type: "error", message: "forbidden", retry: false }); Socket.all[0].close();
  pool.restart("prod"); await flush(); assert.equal(new URL(Socket.all.at(-1)!.url).searchParams.get("fields"), "spec.nodeName=a");
  off.forEach((f) => f()); t.mock.timers.tick(WARM_MS + 1); await flush();
});
