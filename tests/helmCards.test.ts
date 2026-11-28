import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DetailDrawer } from "../src/components/DetailDrawer";
import { HelmPage } from "../src/components/HelmPage";
import type { ContextInfo, GvpRef, K8sObject } from "../src/lib/api";
import { helmDetailKey } from "../src/lib/helm";
import { helmSessionId, objSessionId, useApp, type HelmRef, type ObjRef, type SavedWorkspace } from "../src/store/app";
import { draftKey, useDrafts } from "../src/store/drafts";

const pod: GvpRef = { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true };
const web: ObjRef = { ctx: "prod", gvp: pod, ns: "shop", name: "web-1" };
const api: ObjRef = { ctx: "prod", gvp: pod, ns: "shop", name: "api-1" };
const billing: HelmRef = { ctx: "prod", ns: "billing", name: "billing-api", revision: 7, storageKey: "secret" };
const latest = { ctx: billing.ctx, ns: billing.ns, name: billing.name };
const staged = { ...latest, ctx: "stage" };

const cards = () => useApp.getState().objs.map((session) => session.id);
const pin = (id: string) => useApp.getState().pinObject(id);
const context = (name: string): ContextInfo => ({ name, cluster: name, server: `https://${name}.example`, user: "u", namespace: null, current: false, source: "system", removable: false });

function isolate(t: TestContext) {
  useApp.setState({ objs: [], objActive: null, objDrawerOpen: false });
  useDrafts.setState({ drafts: {} });
  t.mock.method(useApp.getState(), "toast", () => {});
  t.after(() => {
    useApp.setState({ objs: [], objActive: null, objDrawerOpen: false });
    useDrafts.setState({ drafts: {} });
  });
}

function memoryStorage(t: TestContext) {
  const data = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  return data;
}

test("a release and an object never share a panel identity", () => {
  assert.notEqual(helmSessionId(billing), objSessionId(web));
  assert.notEqual(helmSessionId(billing), helmSessionId(staged));
  assert.notEqual(helmSessionId(billing), helmSessionId({ ...billing, ns: "other" }));
  assert.equal(helmSessionId({ ...billing, revision: 8 }), helmSessionId(billing), "a revision is not another card");
  assert.notEqual(helmSessionId({ ...billing, ctx: "a/b", ns: "c" }), helmSessionId({ ...billing, ctx: "a", ns: "b/c" }));
});

test("a release card takes the same single preview slot as an object card", (t) => {
  isolate(t);
  const s = useApp.getState();
  s.openObject(web);
  s.openHelm(billing);
  assert.deepEqual(cards(), [helmSessionId(billing)]);
  assert.equal(useApp.getState().objActive, helmSessionId(billing));
  assert.equal(useApp.getState().objDrawerOpen, true);

  useApp.getState().openObject(api);
  assert.deepEqual(cards(), [objSessionId(api)], "the next plain click replaces the release preview too");
});

test("a pinned release card stays, whatever is opened next", (t) => {
  isolate(t);
  useApp.getState().openHelm(billing);
  pin(helmSessionId(billing));
  useApp.getState().openObject(web);
  assert.deepEqual(cards(), [helmSessionId(billing), objSessionId(web)]);
  assert.equal(useApp.getState().objActive, objSessionId(web));
});

test("clicking an open release brings its card to the front and follows the listed revision", (t) => {
  isolate(t);
  const s = useApp.getState();
  s.openObject(web);
  pin(objSessionId(web));
  s.openHelm(billing);
  s.focusObject(objSessionId(web));

  s.openHelm(latest);
  let state = useApp.getState();
  assert.equal(state.objs.length, 2, "no second card for the same release");
  assert.equal(state.objActive, helmSessionId(billing));
  assert.deepEqual(state.objs[1].helm, latest);
  assert.equal(state.objs[1].pinned, false, "following a revision does not pin the card");

  s.openHelm({ ...billing, revision: 8 });
  assert.equal(useApp.getState().objs[1].helm?.revision, 8);
});

test("the card's tab belongs to the release session, like an object's", (t) => {
  isolate(t);
  useApp.getState().openHelm(billing, "history");
  assert.equal(useApp.getState().objs[0].tab, "history");
  useApp.getState().setObjTab(helmSessionId(billing), "manifest");
  assert.equal(useApp.getState().objs[0].tab, "manifest");
});

test("a YAML draft protects its card from a release card as it does from another object", (t) => {
  isolate(t);
  useDrafts.getState().set(draftKey(web), { ref: web, text: "spec: 2", baseText: "spec: 1", base: { kind: "Pod", metadata: { name: "web-1" } } as K8sObject });
  useApp.getState().openObject(web);
  useApp.getState().openHelm(billing);
  assert.deepEqual(cards(), [objSessionId(web), helmSessionId(billing)]);
});

test("forgetting a cluster closes its release cards and leaves the others", (t) => {
  isolate(t);
  memoryStorage(t);
  useApp.setState({ contexts: [context("prod"), context("stage")], recentCtxs: ["prod", "stage"] });
  const s = useApp.getState();
  s.openObject(web);
  pin(objSessionId(web));
  s.openHelm(latest);
  pin(helmSessionId(latest));
  s.openHelm(staged);

  useApp.getState().forgetContext("prod");
  assert.deepEqual(cards(), [helmSessionId(staged)]);
  assert.equal(useApp.getState().objActive, helmSessionId(staged));
});

test("a workspace saves and restores release cards next to object cards", (t) => {
  isolate(t);
  const storage = memoryStorage(t);
  useApp.setState({ contexts: [context("prod")], view: { type: "helm" }, resourceTabs: [] });
  const s = useApp.getState();
  s.openHelm(billing, "history");
  pin(helmSessionId(billing));
  s.openObject(web, "yaml");
  s.saveWorkspace("On-call");

  const saved = JSON.parse(storage.get("kaptan.workspaces")!) as SavedWorkspace[];
  assert.deepEqual(saved[0].objects.map((session) => session.id), [helmSessionId(billing), objSessionId(web)]);
  assert.ok(saved[0].objects.every((session) => session.pinned));

  useApp.setState({ objs: [], objActive: null, objDrawerOpen: false, savedWorkspaces: saved });
  useApp.getState().applyWorkspace(saved[0].id);
  const restored = useApp.getState();
  assert.deepEqual(restored.objs.map((session) => session.id), [helmSessionId(billing), objSessionId(web)]);
  assert.deepEqual(restored.objs[0].helm, billing);
  assert.equal(restored.objs[0].tab, "history");
  assert.equal(restored.objActive, objSessionId(web));
  assert.equal(restored.objDrawerOpen, true);
});

test("a workspace restores cards saved before release cards existed and drops what cannot be shown", (t) => {
  isolate(t);
  memoryStorage(t);
  const workspace: SavedWorkspace = {
    id: "ws-legacy",
    name: "Old",
    savedAt: "2026-09-01T00:00:00.000Z",
    active: ["prod"],
    view: { type: "list", res: "pods" },
    resourceTabs: [{ res: "pods", pinned: true, search: "", searchRegex: false, searchAllFields: false, namespaces: [] }],
    columnWidths: {},
    objects: [
      { id: objSessionId(web), ref: web, pinned: true },
      JSON.parse(JSON.stringify({ id: helmSessionId(latest), helm: latest, pinned: true })),
      { id: helmSessionId({ ...latest, ctx: "removed" }), helm: { ...latest, ctx: "removed" }, pinned: true },
      { id: "broken", pinned: true },
    ] as unknown as SavedWorkspace["objects"],
  };
  useApp.setState({ contexts: [context("prod")], savedWorkspaces: [workspace] });
  useApp.getState().applyWorkspace(workspace.id);
  assert.deepEqual(cards(), [objSessionId(web), helmSessionId(latest)]);
});

function readLiveStore(t: TestContext) {
  t.mock.method(React, "useSyncExternalStore", ((_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()) as typeof React.useSyncExternalStore);
}

function drawerHtml(t: TestContext, releaseStatus?: string) {
  readLiveStore(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { innerWidth: 1280 } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const client = new QueryClient();
  if (releaseStatus) {
    client.setQueryData(helmDetailKey(billing.ctx, billing.ns, billing.name, billing.revision, billing.storageKey), {
      summary: { ...billing, status: releaseStatus },
    });
  }
  return renderToStaticMarkup(h(QueryClientProvider, { client, children: h(DetailDrawer) }));
}

test("a release gets a tab of its own in the panel, with its status", (t) => {
  isolate(t);
  useApp.getState().openHelm(billing);
  const html = drawerHtml(t, "failed");
  assert.match(html, /title="Helm Release · billing\/billing-api"/);
  assert.match(html, /background:var\(--red\)/, "the tab dot follows the card's status");
  assert.match(html, />helm</, "the badge tells the release from an object card");
  assert.match(html, /Закрепить вкладку/, "an unpinned release card is a preview like any other");
});

test("the tab dot stays neutral until the card reports a status", (t) => {
  isolate(t);
  useApp.getState().openHelm(billing);
  assert.match(drawerHtml(t), /background:var\(--text-3\)/);
  assert.match(drawerHtml(t, "deployed"), /background:var\(--green\)/);
});

test("only object cards are offered for comparison", (t) => {
  isolate(t);
  const s = useApp.getState();
  s.openObject(web);
  pin(objSessionId(web));
  s.openObject(api);
  pin(objSessionId(api));
  s.openHelm(billing);
  assert.match(drawerHtml(t), /Сравнить открытые ресурсы: 2/);

  isolate(t);
  useApp.getState().openObject(web);
  pin(objSessionId(web));
  useApp.getState().openHelm(billing);
  pin(helmSessionId(billing));
  useApp.getState().openHelm(staged);
  assert.doesNotMatch(drawerHtml(t), /Сравнить открытые ресурсы/);
});

test("the list marks the release whose card is in front and keeps its name unselected", (t) => {
  isolate(t);
  readLiveStore(t);
  useApp.setState({ active: ["prod"], namespaces: [], search: "", objActive: helmSessionId(billing) });
  const client = new QueryClient();
  client.setQueryData(["helm", "prod", ""], {
    releases: [
      { name: billing.name, namespace: billing.ns, revision: 12, status: "deployed", updated: "2026-11-24T10:00:00.000Z", storage_key: billing.storageKey },
      { name: "nginx-ingress", namespace: "ingress", revision: 41, status: "deployed", updated: "2026-11-24T10:00:00.000Z", storage_key: "secret" },
    ],
  });
  const html = renderToStaticMarkup(h(QueryClientProvider, { client, children: h(HelmPage) }));
  const rowOf = (name: string) => {
    const end = html.indexOf(`>${name}</div>`);
    assert.ok(end > 0, `${name} is listed`);
    return html.slice(html.lastIndexOf("<div data-detail-keep-open", end), end);
  };
  assert.match(rowOf(billing.name), /class="[^"]*select-none[^"]*"$/, "the name is not selectable");
  assert.match(rowOf(billing.name), /bg-\[var\(--accent-soft\)\]/, "the row of the card in front is highlighted");
  assert.doesNotMatch(rowOf("nginx-ingress"), /accent-soft/);
});
