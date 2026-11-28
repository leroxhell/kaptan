import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject } from "../src/lib/api";
import { ownerMatches, podOwner, podOwnerKey } from "../src/lib/podOwner";
import { matchQuery, parseQuery } from "../src/lib/query";
import { makeRowFields } from "../src/data/rowfields";
import { buildFacets } from "../src/data/facets";
import { RES } from "../src/data/registry";

const pod = (name: string, owner?: { kind: string; name: string; apiVersion?: string }, labels: Record<string, string> = {}): K8sObject => ({
  kind: "Pod", apiVersion: "v1",
  metadata: { name, namespace: "ns", uid: name, labels, ownerReferences: owner ? [{ apiVersion: owner.apiVersion ?? "apps/v1", ...owner, uid: `${owner.name}-uid`, controller: true } as any] : undefined },
  spec: { containers: [{ name: "c" }] }, status: { phase: "Running" },
});
const web = pod("web-7d9f8-abcde", { kind: "ReplicaSet", name: "web-7d9f8" }, { "pod-template-hash": "7d9f8" });
const db = pod("db-0", { kind: "StatefulSet", name: "db" });
const exporter = pod("node-exporter-x1", { kind: "DaemonSet", name: "node-exporter" });
const migrate = pod("migrate-kx2", { kind: "Job", name: "migrate", apiVersion: "batch/v1" });
const mirror = pod("etcd-node-1", { kind: "Node", name: "node-1", apiVersion: "v1" });
const bare = pod("debug");
const plainRs = pod("rs-pod", { kind: "ReplicaSet", name: "legacy-rs" });

test("a Deployment's Pod is attributed to the Deployment, not its ReplicaSet", () => {
  assert.deepEqual(podOwner(web), { kind: "Deployment", name: "web", via: { kind: "ReplicaSet", name: "web-7d9f8" } });
  assert.deepEqual(podOwner(plainRs), { kind: "ReplicaSet", name: "legacy-rs" });
  assert.equal(podOwnerKey(db), "StatefulSet/db");
  assert.equal(podOwnerKey(migrate), "Job/migrate");
  assert.equal(podOwnerKey(mirror), "Node/node-1");
  assert.equal(podOwner(bare), null);
  assert.equal(podOwner(pod("x", { kind: "ReplicaSet", name: "api-123" }, { "pod-template-hash": "999" }))?.kind, "ReplicaSet");
});

test("owner: filters by exact kind, by kind/name, or for Pods without a controller", () => {
  assert.equal(ownerMatches("DaemonSet/node-exporter", "Node", false), false);
  assert.equal(ownerMatches("Node/node-1", "node", false), true);
  assert.equal(ownerMatches("Deployment/web", "deployment/we", false), true);
  assert.equal(ownerMatches("Deployment/web", "deployment/we", true), false);
  assert.equal(ownerMatches(undefined, "none", false), true);
  const rows = [web, db, exporter, migrate, mirror, bare].map((o) => ({ name: o.metadata.name, f: makeRowFields(RES.pods)(o) }));
  const names = (q: string) => rows.filter((r) => matchQuery(parseQuery(q), r.f)).map((r) => r.name);
  assert.deepEqual(names("owner:Deployment"), ["web-7d9f8-abcde"]);
  assert.deepEqual(names("owner:Job|StatefulSet"), ["db-0", "migrate-kx2"]);
  assert.deepEqual(names("owner:Node"), ["etcd-node-1"]);
  assert.deepEqual(names("owner:none"), ["debug"]);
  assert.deepEqual(names("-owner:Deployment|DaemonSet|Node|none"), ["db-0", "migrate-kx2"]);
});

test("the Controlled By facet counts Pods per controller kind", () => {
  const items = [web, db, exporter, migrate, mirror, bare];
  const result = buildFacets(items, RES.pods, parseQuery(""), makeRowFields(RES.pods), { selectedNamespaces: [], allNamespaces: ["ns"] });
  const facet = result.facets.find((f: any) => f.id === "owner") as any;
  assert.ok(facet, "owner facet present for Pods");
  const counts = Object.fromEntries(facet.options.map((o: any) => [o.value, o.count]));
  assert.deepEqual(counts, { Deployment: 1, StatefulSet: 1, DaemonSet: 1, Job: 1, Node: 1, none: 1 });
  assert.equal(facet.options.find((o: any) => o.value === "none").label, "Без контроллера");
  const deployments = buildFacets([], RES.deployments, parseQuery(""), makeRowFields(RES.deployments), { selectedNamespaces: [], allNamespaces: [] });
  assert.equal(deployments.facets.some((f: any) => f.id === "owner"), false);
});
