import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RowActions, confirmJobRerun, useDialogs } from "../src/components/actions";
import { RES } from "../src/data/registry";
import { api, type GvpRef, type K8sObject } from "../src/lib/api";
import { useApp, type ObjRef } from "../src/store/app";

const jobGvp: GvpRef = { group: "batch", version: "v1", kind: "Job", plural: "jobs", namespaced: true };
const ref: ObjRef = { ctx: "prod", gvp: jobGvp, ns: "ops", name: "backup-1" };

function isolate(t: TestContext) {
  useDialogs.setState({ confirm: undefined });
  t.mock.method(useApp.getState(), "toast", () => {});
  t.after(() => useDialogs.setState({ confirm: undefined }));
}

test("Job rerun binds to the live UID and sends a DNS-safe suffix", async (t) => {
  isolate(t);
  t.mock.method(api, "get", async () => ({ metadata: { name: "backup-1", uid: "job-uid" } }) as K8sObject);
  const calls: unknown[][] = [];
  t.mock.method(api, "job", async (...args: unknown[]) => { calls.push(args); return { ok: true, job: "backup-1-rerun-x" }; });

  await confirmJobRerun(ref);
  const confirm = useDialogs.getState().confirm!;
  assert.equal(confirm.confirmLabel, "Запустить");
  assert.equal(calls.length, 0, "opening the dialog must not create anything");
  await confirm.run();
  const [ctx, action, body] = calls[0] as [string, string, { name: string; ns: string; uid: string; suffix: string }];
  assert.deepEqual([ctx, action, body.name, body.ns, body.uid], ["prod", "rerun", "backup-1", "ops", "job-uid"]);
  assert.match(body.suffix, /^rerun-[a-z0-9]{1,5}$/);
});

function menuItems(kind: "jobs" | "cronjobs", obj: K8sObject): string[] {
  const html = renderToStaticMarkup(h(RowActions, { obj: { ...obj, __ctx: "prod" } as K8sObject, res: RES[kind] }));
  return [...html.matchAll(/<button[^>]*>(?:<[^>]+>)*([^<]+)/g)].map((m) => m[1].trim()).filter(Boolean);
}

test("run actions sit right under Подробнее in the Job and CronJob menus", () => {
  const job = menuItems("jobs", { kind: "Job", metadata: { name: "backup-1", namespace: "ops", uid: "j" } });
  assert.deepEqual(job.slice(0, 2), ["Подробнее", "Запустить заново"]);
  const cron = menuItems("cronjobs", { kind: "CronJob", metadata: { name: "backup", namespace: "ops", uid: "c" }, spec: { suspend: true } });
  assert.deepEqual(cron.slice(0, 3), ["Подробнее", "Trigger сейчас", "Resume"]);
});
