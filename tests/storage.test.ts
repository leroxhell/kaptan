import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { api, ApiHttpError, type K8sObject } from "../src/lib/api";
import { STORAGE_GVP, expansionStatus, pvcPods, storageClassLabel, storageFindings, storageStatus, validateExpansion, waitingForConsumer } from "../src/lib/storage";
import { inspectStorage, storageDeleteSummary } from "../src/lib/storageInspection";
import { matchQuery, parseQuery } from "../src/lib/query";
import { makeRowFields } from "../src/data/rowfields";
import { buildFacets } from "../src/data/facets";
import { RES } from "../src/data/registry";

const pvc = (extra: Partial<K8sObject> = {}): K8sObject => ({ kind: "PersistentVolumeClaim", apiVersion: "v1", metadata: { name: "data-db", namespace: "prod", uid: "claim-uid", resourceVersion: "1" }, spec: { volumeName: "disk-east-123", storageClassName: "fast", resources: { requests: { storage: "10Gi" } }, accessModes: ["ReadWriteOnce"] }, status: { phase: "Bound", capacity: { storage: "10Gi" } }, ...extra });
const sc: K8sObject = { kind: "StorageClass", metadata: { name: "fast" }, allowVolumeExpansion: true, volumeBindingMode: "WaitForFirstConsumer" };
const pod = (namespace = "prod", ctx = "east"): K8sObject => ({ kind: "Pod", metadata: { name: "db-0", namespace, uid: "pod-uid" }, __ctx: ctx, spec: { volumes: [{ persistentVolumeClaim: { claimName: "data-db" } }], nodeName: "node-a" } });
const pv: K8sObject = { kind: "PersistentVolume", metadata: { name: "disk-east-123", uid: "pv-uid" }, spec: { persistentVolumeReclaimPolicy: "Delete", claimRef: { namespace: "prod", name: "data-db", uid: "claim-uid" } } };
const ref = { ctx: "east", gvp: STORAGE_GVP.PersistentVolumeClaim, name: "data-db", ns: "prod", uid: "claim-uid" };

test("PVC search matches bound PV by free text and pv token, together with class/ns filters", () => {
  const fields = makeRowFields(RES.pvcs)(pvc());
  for (const query of ["disk-east", "pv:disk-east", "pv:=disk-east-123 class:fast ns:prod", "DISK-EAST-123"]) assert.equal(matchQuery(parseQuery(query), fields), true, query);
  for (const query of ["pv:=disk-east", "pv:other", "disk-east ns:staging"]) assert.equal(matchQuery(parseQuery(query), fields), false, query);
});

test("PV search finds text copied from the Claim column, including namespace/name and middle substrings", () => {
  const item: K8sObject = { ...pv, spec: { ...pv.spec, claimRef: { namespace: "stage", name: "data-crocs-postgres-0", uid: "hidden-claim-uid" }, storageClassName: "hidden-class" }, metadata: { ...pv.metadata, labels: { app: "hidden-label" } } };
  const fields = makeRowFields(RES.pvs)(item);
  const column = RES.pvs.cols.find((col) => col.id === "claim")!;
  const visible = "stage/data-crocs-postgres-0";
  assert.ok(renderToStaticMarkup(column.render(item, {})).includes(visible));
  assert.equal(column.sort!(item, {}), visible);
  for (const query of ["crocs", "postgres", "STAGE/DATA-CROCS", visible, "stage crocs", "disk-east crocs", "crocs class:hidden-class", "text:crocs", "text:stage/data-crocs"]) {
    assert.equal(matchQuery(parseQuery(query), fields), true, query);
  }
  for (const query of ["missing", "crocs missing", "hidden-claim-uid", "hidden-label", "hidden-class", "name:crocs"]) {
    assert.equal(matchQuery(parseQuery(query), fields), false, query);
  }
});

test("PV Claim regexp uses the displayed namespace/name and stays consistent with facets across contexts", () => {
  const matching: K8sObject = { ...pv, __ctx: "east", spec: { ...pv.spec, claimRef: { namespace: "stage", name: "data-crocs-0" }, storageClassName: "fast" }, status: { phase: "Bound" } };
  const other: K8sObject = { ...matching, __ctx: "west", spec: { ...matching.spec, claimRef: { namespace: "stage", name: "data-other-0" } } };
  const fieldsOf = makeRowFields(RES.pvs);
  for (const pattern of ["crocs", "crocs|postgres", "^stage/data-crocs-[0-9]+$", "crocs-[0-9]+$ class:fast"]) {
    const query = parseQuery(pattern, true);
    assert.equal(matchQuery(query, fieldsOf(matching)), true, pattern);
    assert.equal(matchQuery(query, fieldsOf(other)), false, pattern);
    const facets = buildFacets([matching, other], RES.pvs, query, fieldsOf, { selectedNamespaces: [], allNamespaces: [] });
    assert.equal(facets.facets.find((facet) => facet.id === "class")?.options.find((option) => option.value === "fast")?.count, 1, pattern);
  }
  for (const pattern of ["^prod/", "crocs$", "[", "disk-east.*crocs"]) {
    assert.equal(matchQuery(parseQuery(pattern, true), fieldsOf(matching)), false, pattern);
  }
});

test("PV search tolerates missing Claim and keeps searching a visible Released claim without fetching PVC", () => {
  const fieldsOf = makeRowFields(RES.pvs);
  const column = RES.pvs.cols.find((col) => col.id === "claim")!;
  for (const claimRef of [undefined, null, {}, { namespace: "stage" }]) {
    const item = { ...pv, spec: { ...pv.spec, claimRef } };
    assert.ok(renderToStaticMarkup(column.render(item, {})).includes("—"));
    assert.equal(matchQuery(parseQuery("disk-east"), fieldsOf(item)), true);
    for (const regex of [false, true]) {
      assert.equal(matchQuery(parseQuery("undefined|null|crocs", regex), fieldsOf(item)), false);
      assert.equal(matchQuery(parseQuery("^$", regex), fieldsOf(item)), false);
    }
  }
  const released = { ...pv, status: { phase: "Released" } };
  assert.equal(matchQuery(parseQuery("prod/data-db"), fieldsOf(released)), true);
});

test("storage facets and visible status agree on termination, class and expansion", () => {
  const item = pvc({ metadata: { ...pvc().metadata, deletionTimestamp: "2026-09-05T00:00:00Z" }, status: { phase: "Bound", capacity: { storage: "5Gi" } } });
  const fields = makeRowFields(RES.pvcs);
  assert.equal(storageStatus(item), "Terminating");
  assert.equal(fields(item).status, "Terminating");
  const facets = buildFacets([item], RES.pvcs, parseQuery(""), fields, { selectedNamespaces: [], allNamespaces: ["prod"] });
  assert.equal(facets.facets.find((f) => f.id === "class")?.options[0].value, "fast");
  assert.equal(facets.facets.find((f) => f.id === "expansion")?.options[0].value, "Requested");
  assert.equal(storageClassLabel(pvc({ spec: { storageClassName: "" } })), "(none)");
  assert.equal(storageClassLabel(pvc({ spec: {} })), "(unset)");
});

test("Pending PVC does not report requested storage as allocated capacity", () => {
  const pending = pvc({ status: { phase: "Pending" } });
  const capacity = RES.pvcs.cols.find((col) => col.id === "capacity")!;
  assert.equal(capacity.sort!(pending, {}), -1);
  assert.equal(expansionStatus(pending), "—");
});

test("WaitForFirstConsumer requires known pod coverage and isolates namespace and cluster", () => {
  const claim = pvc({ __ctx: "east", status: { phase: "Pending" } });
  assert.equal(waitingForConsumer(claim, sc, [pod("other"), pod("prod", "west")], true), true);
  assert.equal(waitingForConsumer(claim, sc, [], false), false);
  assert.equal(waitingForConsumer(claim, undefined, [], true), false);
  assert.equal(waitingForConsumer(claim, sc, [pod()], true), false);
  assert.equal(pvcPods(claim, [pod(), pod("other"), pod("prod", "west")]).length, 1);
});

test("resize forbids shrink, invalid sizes, unavailable classes and deleting claims", () => {
  assert.equal(validateExpansion(pvc(), sc, "20Gi"), null);
  for (const size of ["10Gi", "5Gi", "-20Gi", "Infinity", "20foo", "0", "1e999"]) assert.ok(validateExpansion(pvc(), sc, size), size);
  assert.ok(validateExpansion(pvc(), null, "20Gi"));
  assert.ok(validateExpansion(pvc(), { ...sc, allowVolumeExpansion: false }, "20Gi"));
  assert.ok(validateExpansion(pvc({ status: { phase: "Pending" } }), sc, "20Gi"));
  assert.ok(validateExpansion(pvc({ metadata: { ...pvc().metadata, deletionTimestamp: "now" } }), sc, "20Gi"));
  assert.equal(expansionStatus(pvc({ status: { conditions: [{ type: "FileSystemResizePending", status: "True" }] } })), "FileSystemResizePending");
});

test("diagnostics distinguishes failed signals, stale bindings and attachment errors", () => {
  const findings = storageFindings({ object: pvc(), pv: { ...pv, spec: { ...pv.spec, claimRef: { ...pv.spec!.claimRef, uid: "old-uid" } } }, sc, pods: [], events: [], unavailable: ["VolumeAttachment: forbidden"], attachments: [{ kind: "VolumeAttachment", metadata: { name: "va" }, spec: { nodeName: "node-a" }, status: { attachError: { message: "Multi-Attach error" } } }], at: 0 });
  assert.ok(findings.some((f) => f.tone === "red" && f.title.includes("не совпадает")));
  assert.ok(findings.some((f) => f.tone === "red" && f.detail === "Multi-Attach error"));
  assert.ok(findings.some((f) => f.title === "Не удалось проверить"));
  assert.ok(findings.some((f) => f.title.includes("Reclaim policy: Delete")));
});

test("inspection keeps RBAC failures unknown and sends all reads to the source context", async (t) => {
  t.mock.method(api, "get", async (ctx, g, name, ns) => {
    assert.equal(ctx, "east");
    if (g.kind === "PersistentVolumeClaim") { assert.equal(ns, "prod"); return pvc(); }
    if (g.kind === "StorageClass") return sc;
    throw new ApiHttpError("forbidden", 403);
  });
  t.mock.method(api, "list", async (ctx, g, opts) => {
    assert.equal(ctx, "east"); assert.equal(g.kind, "Pod"); assert.equal(opts?.ns, "prod");
    return { items: [pod(), pod("other")] };
  });
  t.mock.method(api, "events", async (ctx) => { assert.equal(ctx, "east"); return { items: [] }; });
  const data = await inspectStorage(ref);
  assert.equal(data.pv, undefined);
  assert.equal(data.pods?.length, 1);
  assert.ok(data.unavailable.some((e) => e.includes("forbidden")));
  assert.equal(storageFindings(data).some((f) => f.title === "Связанный PV не найден"), false);
});

test("404 means absent and UID changes prevent stale actions", async (t) => {
  t.mock.method(api, "get", async (_ctx, g) => { if (g.kind === "PersistentVolumeClaim") return pvc(); throw new ApiHttpError("not found", 404); });
  t.mock.method(api, "list", async () => ({ items: [] }));
  t.mock.method(api, "events", async () => ({ items: [] }));
  assert.equal((await inspectStorage(ref)).pv, null);
  await assert.rejects(inspectStorage({ ...ref, uid: "old" }), /пересоздан/);
});

test("delete preview reports backing storage and consumers without loading unrelated events", async (t) => {
  t.mock.method(api, "get", async (_ctx, g) => g.kind === "PersistentVolumeClaim" ? pvc() : pv);
  t.mock.method(api, "list", async (_ctx, g) => { assert.equal(g.kind, "Pod"); return { items: [pod()] }; });
  t.mock.method(api, "events", async () => { throw new Error("must not request events"); });
  const summary = await storageDeleteSummary(ref);
  assert.ok(summary.some((line) => line.includes("Reclaim policy: Delete")));
  assert.ok(summary.some((line) => line.includes("Pod-потребитель: prod/db-0")));
});

test("bulk delete previews share namespace reads but never across contexts", async (t) => {
  let reads = 0;
  t.mock.method(api, "get", async (_ctx, g) => g.kind === "PersistentVolumeClaim" ? pvc() : pv);
  t.mock.method(api, "list", async () => { reads++; return { items: [] }; });
  const cache = new Map<string, Promise<K8sObject[]>>();
  await Promise.all([storageDeleteSummary(ref, cache), storageDeleteSummary(ref, cache)]);
  assert.equal(reads, 1);
  await storageDeleteSummary({ ...ref, ctx: "west" }, cache);
  assert.equal(reads, 2);
});

test("aborting inspection propagates cancellation instead of caching partial success", async (t) => {
  const controller = new AbortController();
  t.mock.method(api, "get", async (_ctx, g) => { if (g.kind === "PersistentVolumeClaim") return pvc(); controller.abort(); throw new Error("cancelled"); });
  await assert.rejects(inspectStorage(ref, controller.signal), (e: any) => e.name === "AbortError");
});
