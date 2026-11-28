import assert from "node:assert/strict";
import { test } from "node:test";
import { compileSearchPattern } from "../src/lib/searchPattern";
import { resourceSearch } from "../src/lib/resourceSearch";
import { matchQuery, parseQuery, withFreeText, withTerm, withoutTerm } from "../src/lib/query";
import { makeRowFields } from "../src/data/rowfields";
import { buildFacets } from "../src/data/facets";
import { RES } from "../src/data/registry";
import { useApp } from "../src/store/app";
import type { K8sObject } from "../src/lib/api";

test("regexp is opt-in, case-insensitive, and preserves anchors and escape casing", () => {
  const row = { name: "data-CROCS-123", namespace: "prod", labels: {} };
  assert.equal(matchQuery(parseQuery("crocs"), row), true);
  assert.equal(matchQuery(parseQuery("crocs|postgres"), row), false);
  for (const source of ["crocs", "crocs|postgres", "^data-.*[0-9]+$", String.raw`^\D+\d+$`]) {
    assert.equal(matchQuery(parseQuery(source, true), row), true, source);
  }
  for (const source of ["^crocs", "crocs$", String.raw`^\d+$`, "billing"]) {
    assert.equal(matchQuery(parseQuery(source, true), row), false, source);
  }
});

test("PVC regexp finds a bound PV substring without broadening scope to hidden fields", () => {
  const item: K8sObject = { kind: "PersistentVolumeClaim", metadata: { name: "data-db", namespace: "prod", labels: { app: "hidden-label" } }, spec: { volumeName: "disk-crocs-east-123", storageClassName: "hidden-class" }, status: { phase: "Bound" } };
  const row = makeRowFields(RES.pvcs)(item);
  for (const source of ["crocs", "crocs.*123$", "^disk-.*-123$ ns:prod", "crocs class:hidden-class"]) {
    assert.equal(matchQuery(parseQuery(source, true), row), true, source);
  }
  for (const source of ["^crocs", "hidden-.*", "crocs ns:staging", "data-db.*disk-crocs"]) {
    assert.equal(matchQuery(parseQuery(source, true), row), false, source);
  }
  assert.equal(matchQuery(parseQuery("pv:disk.*", true), row), false);
  assert.equal(matchQuery(parseQuery("pv:crocs", true), row), true);
});

test("regex and facet editing preserve one expression, whitespace, and escapes", () => {
  const source = String.raw`(?:Failed|Error)  reading\s+\D+`;
  const term = { key: "ns", op: "~" as const, value: "prod", negate: false };
  const edited = withTerm(source, term);
  assert.equal(parseQuery(edited, true).freePattern, source);
  assert.equal(withoutTerm(edited, term), source);
  const row = { name: "event-0", namespace: "prod", labels: {}, eventText: "Failed  reading data" };
  assert.equal(matchQuery(parseQuery(edited, true), row), true);
  assert.equal(matchQuery(parseQuery(edited, true), { ...row, eventText: "Failed reading data" }), false);
  assert.equal(withFreeText(edited, ""), "ns:prod");
  assert.equal(parseQuery(withFreeText(edited, String.raw`Error\s+reading`), true).freePattern, String.raw`Error\s+reading`);
});

test("palette regexp uses each displayed field independently, with matching highlight ranges", () => {
  const item = { ...RES.pods.gvp, name: "billing-api-12", namespace: "prod" };
  for (const source of ["api-[0-9]+$", "^Pod$", "^prod$", "^east$"]) {
    assert.notEqual(resourceSearch(source, true).score(item, "east"), null, source);
  }
  for (const source of ["^api", "api.*Pod", "^pods$", "east.*prod"]) {
    assert.equal(resourceSearch(source, true).score(item, "east"), null, source);
  }
  const search = resourceSearch("api-[0-9]+$", true);
  assert.deepEqual(search.ranges(item.name), [[8, 14]]);
  assert.deepEqual(resourceSearch("^Pod$", true).ranges("Pod"), [[0, 3]]);
  assert.deepEqual(compileSearchPattern("crocs").ranges("😀 crocs"), [[3, 8]]);
  for (let n = 0; n < 3; n++) assert.deepEqual(search.ranges(item.name), [[8, 14]]);
});

test("invalid or unsupported patterns return errors and never fall back to unrelated results", () => {
  const item = { ...RES.pods.gvp, name: "data-api", namespace: "prod" };
  for (const source of ["[", "(", "*", "\\", "api(?=x)", "(?<=x)api", String.raw`(a)\1`, "a".repeat(257), "a{1000}"]) {
    assert.ok(compileSearchPattern(source).error, source);
    assert.equal(compileSearchPattern(source).test("data-api"), false, source);
    assert.deepEqual(compileSearchPattern(source).ranges("data-api"), [], source);
    assert.ok(resourceSearch(source, true).error, source);
    assert.equal(resourceSearch(source, true).score(item, "east"), null, source);
    assert.equal(matchQuery(parseQuery(source, true), { name: item.name, namespace: "prod", labels: {} }), false, source);
  }
  assert.equal(compileSearchPattern("api").error, null);
});

test("nested repetition handles long non-matches and zero-width highlights terminate", () => {
  const start = performance.now();
  assert.equal(compileSearchPattern("(a+)+$").test("a".repeat(50_000) + "!"), false);
  assert.equal(compileSearchPattern("(a|aa)+$").test("a".repeat(50_000) + "!"), false);
  assert.ok(performance.now() - start < 2000, "adversarial matching must finish promptly");
  assert.deepEqual(compileSearchPattern("^").ranges("api"), []);
  assert.deepEqual(compileSearchPattern(".*").ranges("api"), [[0, 3]]);
  assert.ok(compileSearchPattern("a*").ranges("a ".repeat(1000)).length <= 128);
});

test("facet counts use the same regexp predicate as the resource table", () => {
  const items = ["api-12", "api-worker", "db-34"].map((name): K8sObject => ({ kind: "Pod", metadata: { name, namespace: "prod" }, status: { phase: "Running" } }));
  const fields = makeRowFields(RES.pods);
  for (const [pattern, count] of [["^api-[0-9]+$", 1], ["[", 0]] as const) {
    const query = parseQuery(pattern, true);
    assert.equal(items.filter((item) => matchQuery(query, fields(item))).length, count);
    const result = buildFacets(items, RES.pods, query, fields, { selectedNamespaces: [], allNamespaces: ["prod"] });
    assert.equal(result.facets.find((f) => f.id === "ns")?.options.find((o) => o.value === "prod")?.count ?? 0, count);
  }
});

test("regexp mode stays with its pinned tab and survives workspace serialization; old workspaces stay literal", (t) => {
  const before = useApp.getState();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v) } });
  t.after(() => { useApp.setState(before, true); if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor); else Reflect.deleteProperty(globalThis, "localStorage"); });
  useApp.setState({ view: { type: "list", res: "pvcs" }, resourceTabs: [{ res: "pvcs", pinned: false, search: "", searchRegex: false, searchAllFields: false, namespaces: [] }], savedWorkspaces: [], search: "", searchRegex: false, searchAllFields: false, namespaces: [], toast: () => {} });
  const app = useApp.getState();
  app.setSearch("crocs|postgres"); app.setSearchAllFields(true); app.setSearchRegex(true); app.pinResourceTab("pvcs");
  app.navigate({ type: "list", res: "pods" });
  assert.equal(useApp.getState().searchRegex, false);
  assert.equal(useApp.getState().searchAllFields, false);
  app.setSearch("api.*"); app.pinResourceTab("pods");
  app.navigate({ type: "list", res: "pvcs" });
  assert.equal(useApp.getState().searchRegex, true);
  assert.equal(useApp.getState().searchAllFields, true);
  assert.equal(useApp.getState().search, "crocs|postgres");
  app.saveWorkspace("Regexp test");
  const saved = JSON.parse(values.get("kaptan.workspaces")!);
  app.setSearchRegex(false);
  useApp.setState({ savedWorkspaces: saved }); app.applyWorkspace(saved[0].id);
  assert.equal(useApp.getState().searchRegex, true);
  assert.equal(useApp.getState().searchAllFields, true);
  app.navigate({ type: "list", res: "pods" });
  assert.equal(useApp.getState().searchRegex, false);
  assert.equal(useApp.getState().searchAllFields, false);
  for (const tab of saved[0].resourceTabs) { delete tab.searchRegex; delete tab.searchAllFields; }
  useApp.setState({ savedWorkspaces: saved }); app.applyWorkspace(saved[0].id);
  assert.equal(useApp.getState().searchRegex, false);
  assert.equal(useApp.getState().searchAllFields, false);
  assert.equal(useApp.getState().search, "crocs|postgres");
});
