import assert from "node:assert/strict";
import { test } from "node:test";
import { resourceSearch, searchMatchRanges } from "../src/lib/resourceSearch";
import { matchFree, matchQuery, parseQuery, withTerm } from "../src/lib/query";
import { makeRowFields } from "../src/data/rowfields";
import { buildFacets, inapplicableKeys } from "../src/data/facets";
import { RES } from "../src/data/registry";
import type { K8sObject, SearchResource } from "../src/lib/api";

const indexed = (name: string, namespace = "prod"): SearchResource => ({ ...RES.pods.gvp, name, namespace });
const pod: K8sObject = {
  kind: "Pod", metadata: { name: "billing-api-0", namespace: "payments", labels: { app: "nginx", team: "platform" } },
  spec: { nodeName: "worker-2", containers: [{ name: "api", image: "registry.example/nginx:1.27", ports: [{ containerPort: 8080 }] }] },
  status: { phase: "Running", podIP: "10.0.0.25" },
};

test("palette rejects scattered letters, matches across gaps, and absent words", () => {
  assert.equal(resourceSearch("abc").score(indexed("api-backend-cache"), "east"), null);
  assert.equal(resourceSearch("bpp").score(indexed("web"), "east"), null);
  assert.equal(resourceSearch("billing missing").score(indexed("billing-api"), "east"), null);
  assert.equal(resourceSearch(".*").score(indexed("billing-api"), "east"), null);
});

test("palette accepts literal words in any order, case-insensitively, in displayed fields", () => {
  for (const query of [" API  billing ", "billing POD prod EAST", "PROD", "api"]) {
    assert.notEqual(resourceSearch(query).score(indexed("billing-api"), "east"), null, query);
  }
  assert.equal(resourceSearch(" ").score(indexed("billing-api"), "east"), null);
});

test("long names and matches beyond position 100 are not lost", () => {
  assert.notEqual(resourceSearch("target").score(indexed(`${"x".repeat(180)}-target`), "east"), null);
  assert.notEqual(resourceSearch("east").score(indexed("x".repeat(180)), "east"), null);
});

test("exact name ranks above prefix, substring and metadata-only matches", () => {
  const search = resourceSearch("api");
  const scores = [indexed("api"), indexed("api-0"), indexed("billing-api"), indexed("worker", "api")].map((r) => search.score(r, "east")!);
  for (let i = 1; i < scores.length; i++) assert.ok(scores[i - 1] > scores[i]);
});

test("highlighting treats regex punctuation literally and merges overlapping matches", () => {
  assert.deepEqual(searchMatchRanges("Nginx-nginx", ["nginx", "gin"]), [[0, 5], [6, 11]]);
  assert.deepEqual(searchMatchRanges("api.* [prod]", [".*", "[prod]", ""]), [[3, 5], [6, 12]]);
  assert.deepEqual(searchMatchRanges("api-backend-cache", ["abc"]), []);
});

test("several picked labels match rows carrying any of them", () => {
  const row = (labels: Record<string, string>) => makeRowFields(RES.pods)({ kind: "Pod", metadata: { name: "x", namespace: "ns", labels } } as K8sObject);
  const web = row({ app: "web" }), db = row({ app: "db", tier: "data" }), other = row({ app: "cache" });
  const both = parseQuery("label:app=web|app=db");
  assert.deepEqual([web, db, other].map((r) => matchQuery(both, r)), [true, true, false]);
  const keys = parseQuery("label:tier|missing");
  assert.deepEqual([web, db].map((r) => matchQuery(keys, r)), [false, true]);
  assert.equal(matchQuery(parseQuery("-label:app=web|app=db"), other), true);
});

test("table names do not match hidden labels, namespace, node, image, IP or port", () => {
  const fields = makeRowFields(RES.pods)(pod);
  for (const query of ["nginx", "payments", "platform", "worker-2", "1.27", "8080", "10.0.0.25", "big"]) {
    assert.equal(matchQuery(parseQuery(query), fields), false, query);
  }
  for (const query of ["BILLING", "api billing", "name:=billing-api-0", "billing ns:payments"]) {
    assert.equal(matchQuery(parseQuery(query), fields), true, query);
  }
  for (const query of ["name:=billing", "billing nginx", "billing ns:other"]) assert.equal(matchQuery(parseQuery(query), fields), false, query);
});

test("extended fields remain available through explicit filters and text:", () => {
  const fields = makeRowFields(RES.pods)(pod);
  for (const query of ["ns:payments", "label:app=nginx", "image:nginx", "port:8080", "ip:10.0.0.25", "node:worker-2", "text:nginx", "text:platform", "billing text:payments", "-text:absent"]) {
    assert.equal(matchQuery(parseQuery(query), fields), true, query);
  }
  for (const query of ["-text:nginx", "label:app=Nginx", "port:80", "text:absent"]) assert.equal(matchQuery(parseQuery(query), fields), false, query);
  const updated = withTerm("Billing text:Nginx", { key: "namespace", op: "~", value: "payments", negate: false });
  assert.equal(matchQuery(parseQuery(updated), fields), true);
  assert.ok(updated.includes("Billing"));
});

test("Service IP filters include addresses and are not reported as inapplicable", () => {
  const service: K8sObject = { kind: "Service", metadata: { name: "gateway" }, spec: { clusterIP: "10.0.0.25", externalIPs: ["10.1.2.3"] } };
  const fields = makeRowFields(RES.services);
  assert.equal(matchQuery(parseQuery("ip:10.1.2.3"), fields(service)), true);
  assert.equal(matchQuery(parseQuery("ip:=10.1.2"), fields(service)), false);
  assert.equal(inapplicableKeys([service], fields).has("ip"), false);
});

test("Events still search the visible reason and message", () => {
  const event: K8sObject = { kind: "Event", metadata: { name: "api.12345", namespace: "payments" }, reason: "BackOff", message: "Back-off restarting failed container" };
  const fields = makeRowFields(RES.events)(event);
  assert.equal(matchQuery(parseQuery("backoff failed"), fields), true);
  assert.equal(matchQuery(parseQuery("payments"), fields), false);
});

test("facets and list share narrowed free-text semantics", () => {
  const fields = makeRowFields(RES.pods);
  const query = parseQuery("nginx");
  const named: K8sObject = { ...pod, metadata: { ...pod.metadata, name: "nginx-0" } };
  assert.equal(matchFree(query, fields(pod)), false);
  assert.equal(matchFree(query, fields(named)), true);
  const facets = buildFacets([pod, named], RES.pods, query, fields, { selectedNamespaces: [], allNamespaces: ["payments"] });
  assert.equal(facets.facets.find((f) => f.id === "ns")?.options.find((o) => o.value === "payments")?.count, 1);
});

test("palette name mode excludes metadata while all-fields mode explains each match", () => {
  const item = { ...RES.pvs.gvp, name: "pvc-123", claim: "payments/data-crocs-0" };
  assert.equal(resourceSearch("crocs", false, "name").score(item, "east"), null);
  const all = resourceSearch("crocs", false, "all");
  assert.notEqual(all.score(item, "east"), null);
  assert.deepEqual(all.matches(item, "east"), [{ label: "Claim", value: "payments/data-crocs-0" }]);
  assert.equal(resourceSearch("^payments/.*crocs", true, "name").score(item, "east"), null);
  assert.notEqual(resourceSearch("^payments/.*crocs", true, "all").score(item, "east"), null);
  assert.equal(resourceSearch("prod", false, "name").score(indexed("web"), "east"), null);
  assert.deepEqual(resourceSearch("prod").matches(indexed("web"), "east"), [{ label: "Namespace", value: "prod" }]);
  const pvc = { ...RES.pvcs.gvp, name: "data-0", pv: "disk-crocs-data" };
  assert.deepEqual(resourceSearch("crocs").matches(pvc, "east"), [{ label: "PV", value: "disk-crocs-data" }]);
});

test("all-fields table mode keeps facets and explicit tokens consistent", () => {
  const fields = makeRowFields(RES.pods);
  const query = parseQuery("nginx", false, true);
  assert.equal(matchQuery(query, fields(pod)), true);
  assert.equal(matchQuery(parseQuery("nginx ns:other", false, true), fields(pod)), false);
  assert.equal(matchQuery(parseQuery("^worker-[0-9]+$", true, true), fields(pod)), true);
  assert.equal(matchQuery(parseQuery("^worker-[0-9]+$", true), fields(pod)), false);
  const facets = buildFacets([pod], RES.pods, query, fields, { selectedNamespaces: [], allNamespaces: ["payments"] });
  assert.equal(facets.facets.find((f) => f.id === "ns")?.options.find((o) => o.value === "payments")?.count, 1);
});
