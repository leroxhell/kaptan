import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { closeCard, useDialogs } from "../src/components/actions";
import { objSessionId, useApp, type ObjRef } from "../src/store/app";
import type { GvpRef, K8sObject } from "../src/lib/api";
import { draftKey, useDrafts, type YamlDraft } from "../src/store/drafts";

const deployment: GvpRef = { group: "apps", version: "v1", kind: "Deployment", plural: "deployments", namespaced: true };
const web: ObjRef = { ctx: "prod", gvp: deployment, ns: "shop", name: "web" };
const api: ObjRef = { ...web, name: "api" };

const reset = () => {
  useApp.setState({ objs: [], objActive: null, objDrawerOpen: false });
  useDrafts.setState({ drafts: {} });
  useDialogs.setState({ confirm: undefined });
};

function isolate(t: TestContext) {
  reset();
  t.mock.method(useApp.getState(), "toast", () => {});
  t.after(reset);
}

function draftOf(ref: ObjRef, text = "replicas: 5"): YamlDraft {
  const object = { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: ref.name, namespace: ref.ns, resourceVersion: "1" }, spec: { replicas: 3 } } as unknown as K8sObject;
  return { ref, text, baseText: "replicas: 3", base: object };
}

test("a card with an unsaved edit asks before it closes, and only that card's edit goes", async (t) => {
  isolate(t);
  const s = useApp.getState();
  s.openObject(web);
  s.pinObject(objSessionId(web));
  s.openObject(api);
  useDrafts.getState().set(draftKey(web), draftOf(web));
  useDrafts.getState().set(draftKey(api), draftOf(api));

  closeCard(objSessionId(web));
  const ask = useDialogs.getState().confirm;
  assert.ok(ask, "the card stays open until the user chooses");
  assert.match(ask.message, /"shop\/web" в кластере prod/);
  assert.equal(ask.confirmLabel, "Отменить изменения и закрыть");
  assert.equal(ask.cancelLabel, "Оставить изменения", "«Отмена» would read as cancelling the edit this button keeps");
  assert.equal(ask.danger, true);
  assert.deepEqual(useApp.getState().objs.map((o) => o.id), [objSessionId(web), objSessionId(api)], "nothing is closed by the question itself");

  useDialogs.getState().setConfirm(undefined);
  assert.equal(useApp.getState().objs.length, 2);
  assert.ok(useDrafts.getState().drafts[draftKey(web)], "the edit is still there");

  closeCard(objSessionId(web));
  await useDialogs.getState().confirm!.run();
  assert.deepEqual(useApp.getState().objs.map((o) => o.id), [objSessionId(api)]);
  assert.equal(useDrafts.getState().drafts[draftKey(web)], undefined, "the closed card's edit is dropped with it");
  assert.ok(useDrafts.getState().drafts[draftKey(api)], "another card's edit is not");
});

test("a card without an edit closes at once — including one whose edit was undone back to the original", (t) => {
  isolate(t);
  useApp.getState().openObject(web);
  closeCard(objSessionId(web));
  assert.equal(useApp.getState().objs.length, 0);
  assert.equal(useDialogs.getState().confirm, undefined, "nothing to ask");

  reset();
  useApp.getState().openObject(web);
  const draft = draftOf(web);
  useDrafts.getState().set(draftKey(web), draft);
  useDrafts.getState().set(draftKey(web), { ...draft, text: draft.baseText });
  closeCard(objSessionId(web));
  assert.equal(useApp.getState().objs.length, 0, "text equal to what the cluster has is no edit");
  assert.equal(useDialogs.getState().confirm, undefined);
});

test("behind the dialog's back the store still refuses to drop an edit", (t) => {
  isolate(t);
  useApp.getState().openObject(web);
  useDrafts.getState().set(draftKey(web), draftOf(web));

  useApp.getState().closeObject(objSessionId(web));
  assert.equal(useApp.getState().objs.length, 1);
  assert.equal(useApp.getState().objs[0].tab, "yaml", "the card turns to its edit instead");
  assert.equal(useDrafts.getState().drafts[draftKey(web)]?.text, "replicas: 5");
});
