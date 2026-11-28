import assert from "node:assert/strict";
import { test } from "node:test";
import { api, type GvpRef, type K8sObject } from "../src/lib/api";
import { matchByName, nameOnlyFields, plural, searchableByName } from "../src/data/earlySearch";
import { parseQuery } from "../src/lib/query";

Object.assign(globalThis, { location: { protocol: "http:", host: "localhost:1420" } });
const pods: GvpRef = { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true };

const named = (name: string, namespace = "prod", labels: Record<string, string> = { app: "web", tier: "api" }) =>
  ({
    apiVersion: "v1", kind: "Pod",
    metadata: { name, namespace, uid: `uid-${namespace}-${name}`, resourceVersion: "12", creationTimestamp: "2026-11-20T08:00:00Z", labels },
  }) as K8sObject;
const apiPod = (name: string) => named(`api-7d9k2-${name}`, "prod", { app: "api" });
const web = (name: string, namespace = "prod") => named(`web-64b7c-${name}`, namespace);
const stage = (name: string) => named(`web-64b7c-${name}`, "stage");

test("names are asked for page by page and reported as each one arrives", async (t) => {
  const urls: string[] = [];
  const pages: K8sObject[][] = [];
  t.mock.method(globalThis, "fetch", async (url: any) => {
    urls.push(String(url));
    const last = String(url).includes("continue=");
    return new Response(JSON.stringify({ items: last ? [named("last")] : [named("first")], ...(last ? {} : { continue: "a/b+=" }), view: "metadata" }), { status: 200 });
  });
  const listed = await api.listNames("prod-east", pods, { ns: "prod" }, (page) => { pages.push(page); });

  assert.match(urls[0], /\/list\?.*ns=prod.*&view=metadata&limit=1000/, "metadata only, in the largest pages the backend allows");
  assert.match(urls.at(-1)!, /continue=a%2Fb%2B%3D/);
  assert.deepEqual(pages.map((page) => page.map((o) => o.metadata.name)), [["first"], ["last"]], "the first page is handed over before the second is requested");
  assert.deepEqual(listed.items.map((o) => o.metadata.name), ["first", "last"]);
});

test("a backend without the metadata view is refused instead of handing over full objects", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return new Response(JSON.stringify({ items: [{ metadata: { name: "a" }, spec: { containers: [] } }] }), { status: 200 }); });
  await assert.rejects(api.listNames("prod-east", pods), /Backend не поддерживает этот режим проверки/);
  assert.equal(calls, 1);
});

test("an exact name goes to the cluster as a field selector, and a plain list is unchanged", async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: any) => {
    urls.push(String(url));
    const metadata = String(url).includes("view=metadata");
    return new Response(JSON.stringify({ items: [named("web")], ...(metadata ? { view: "metadata" } : {}) }), { status: 200 });
  });
  await api.list("prod-east", pods, { view: "metadata", fields: "metadata.name=web" });
  assert.match(urls[0], /fields=metadata\.name%3Dweb/);
  urls.length = 0;
  await api.list("prod-east", pods);
  assert.doesNotMatch(urls[0], /view=|limit=/, "the table's own list asks for what it always did");
});

test("a query can be answered from names alone only when every term is about names, namespaces or labels", () => {
  assert.equal(searchableByName(parseQuery("api-7d9k2")), true);
  assert.equal(searchableByName(parseQuery("api ns:prod label:app=web -label:tier=cache name:=api-7d9k2-abcde")), true);
  assert.equal(searchableByName(parseQuery("api", true)), true, "a regexp is tested against the name");
  assert.equal(searchableByName(parseQuery("api", false, true)), true, "All fields still contains the name");
  assert.equal(searchableByName(parseQuery("ns:prod")), false, "nothing to look for by name");
  assert.equal(searchableByName(parseQuery("")), false);
  for (const query of ["api status:Running", "api image:nginx", "api owner:Deployment", "api node:worker-1", "api restarts:>3", "api type:Opaque", "api text:nginx", "api -status:Running"]) {
    assert.equal(searchableByName(parseQuery(query)), false, query);
  }
});

test("a name-only row matches by name, and by the terms its metadata can answer", () => {
  const rows = [apiPod("abcde"), web("fghij"), stage("uvwxy"), named("Cache", "prod", { cache: "Redis" })];
  const names = (search: string, regex = false) => rows.filter((o) => matchByName(parseQuery(search, regex), o)).map((o) => o.metadata.name);

  assert.deepEqual(names("7D9K2"), ["api-7d9k2-abcde"], "words are matched without regard to case");
  assert.deepEqual(names("web abcde"), [], "every word has to be in the one name");
  assert.deepEqual(names("web"), ["web-64b7c-fghij", "web-64b7c-uvwxy"]);
  assert.deepEqual(names("web ns:stage"), ["web-64b7c-uvwxy"]);
  assert.deepEqual(names("web -ns:stage"), ["web-64b7c-fghij"]);
  assert.deepEqual(names("64b7c ns:prod|stage name:=web-64b7c-uvwxy"), ["web-64b7c-uvwxy"], "either of, and an exact name");
  assert.deepEqual(names("web label:app=web"), ["web-64b7c-fghij", "web-64b7c-uvwxy"]);
  assert.deepEqual(names("cache label:cache=redis"), [], "labels keep their case");
  assert.deepEqual(names("cache label:cache=Redis"), ["Cache"]);
  assert.deepEqual(names("^web-64b7c-u", true), ["web-64b7c-uvwxy"]);
  assert.deepEqual(names("api", false, true), ["api-7d9k2-abcde"], "All fields changes nothing while only the name is there");

  const fields = nameOnlyFields(web("fghij"));
  assert.equal(fields.status, "", "a name-only row has no status, and does not pretend to one");
  assert.deepEqual(fields.labels, { app: "web", tier: "api" });
  assert.equal(fields.images, undefined);
});

test("a count comes with the right form of its noun", () => {
  const objects = (n: number) => plural(n, "объект", "объекта", "объектов");
  assert.deepEqual([1, 2, 4, 5, 11, 12, 14, 21, 22, 24, 25, 101, 111, 124].map(objects), [
    "1 объект", "2 объекта", "4 объекта", "5 объектов", "11 объектов", "12 объектов", "14 объектов", "21 объект", "22 объекта", "24 объекта", "25 объектов", "101 объект", "111 объектов", "124 объекта",
  ]);
  assert.equal(plural(0, "совпадение", "совпадения", "совпадений"), "0 совпадений");
});
