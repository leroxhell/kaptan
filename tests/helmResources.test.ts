import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject, ResourceInfo } from "../src/lib/api";
import {
  helmResourceHealth,
  hasOwnerUid,
  parseHelmResourceManifests,
  relatedPodsByOwner,
  resolveHelmResourceRefs,
  summarizeHelmReadiness,
} from "../src/lib/helmResources";

const discovery: ResourceInfo[] = [
  { group: "apps", version: "v1", kind: "Deployment", plural: "deployments", namespaced: true, verbs: ["get", "list"] },
  { group: "apps", version: "v1", kind: "ReplicaSet", plural: "replicasets", namespaced: true, verbs: ["get", "list"] },
  { group: "", version: "v1", kind: "Pod", plural: "pods", namespaced: true, verbs: ["get", "list"] },
  { group: "", version: "v1", kind: "Namespace", plural: "namespaces", namespaced: false, verbs: ["get", "list"] },
];

function object(kind: string, name: string, extra: Partial<K8sObject> = {}): K8sObject {
  return { apiVersion: kind === "Deployment" || kind === "ReplicaSet" ? "apps/v1" : "v1", kind, metadata: { name, ...extra.metadata }, ...extra };
}

test("parses multi-document manifests and recursively expands bounded Kubernetes Lists", () => {
  const parsed = parseHelmResourceManifests(`
apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
---
apiVersion: v1
kind: List
items:
  - apiVersion: v1
    kind: Pod
    metadata: { name: web-test, namespace: tests }
  - apiVersion: v1
    kind: List
    items:
      - apiVersion: v1
        kind: Namespace
        metadata: { name: shared }
`, [{ name: "test", manifest: "apiVersion: v1\nkind: Pod\nmetadata: { name: hook-pod }" }]);

  assert.deepEqual(parsed.refs.map(({ apiVersion, kind, name, namespace, hook }) => ({ apiVersion, kind, name, namespace, hook })), [
    { apiVersion: "apps/v1", kind: "Deployment", name: "web", namespace: undefined, hook: false },
    { apiVersion: "v1", kind: "Pod", name: "web-test", namespace: "tests", hook: false },
    { apiVersion: "v1", kind: "Namespace", name: "shared", namespace: undefined, hook: false },
    { apiVersion: "v1", kind: "Pod", name: "hook-pod", namespace: undefined, hook: true },
  ]);
  assert.equal(parsed.truncated, false);
  assert.deepEqual(parsed.issues, []);
});

test("reports malformed YAML and malformed Kubernetes objects instead of returning a silent empty result", () => {
  const parsed = parseHelmResourceManifests(`
apiVersion: v1
kind: ConfigMap
metadata: {}
---
apiVersion: [broken
`);
  assert.equal(parsed.refs.length, 0);
  assert(parsed.issues.some((issue) => issue.includes("нужно поле metadata.name")));
  assert(parsed.issues.some((issue) => /flow|unexpected|missing/i.test(issue)));
});

test("enforces resource and document caps and surfaces truncation", () => {
  const list = parseHelmResourceManifests(`apiVersion: v1\nkind: List\nitems:\n${Array.from({ length: 4 }, (_, index) => `  - apiVersion: v1\n    kind: Pod\n    metadata: { name: pod-${index} }`).join("\n")}`, [], { maxResources: 2 });
  assert.equal(list.refs.length, 2);
  assert.equal(list.truncated, true);
  assert(list.issues.some((issue) => issue.includes("лимит ресурсов")));

  const documents = parseHelmResourceManifests("---\napiVersion: v1\nkind: Pod\nmetadata: { name: one }\n---\napiVersion: v1\nkind: Pod\nmetadata: { name: two }", [], { maxDocuments: 1 });
  assert.equal(documents.refs.length, 1);
  assert.equal(documents.truncated, true);
  assert(documents.issues.some((issue) => issue.includes("лимит документов")));
});

test("limits aliases and rejects cyclic List values", () => {
  const parsed = parseHelmResourceManifests("apiVersion: v1\nkind: List\nitems: &items\n  - apiVersion: v1\n    kind: List\n    items: *items");
  assert.equal(parsed.refs.length, 0);
  assert(parsed.issues.some((issue) => /циклическ|alias/i.test(issue)));
});

test("resolves exact apiVersion and kind through discovery, defaults namespaces only for namespaced resources", () => {
  const parsed = parseHelmResourceManifests(`
apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
---
apiVersion: v1
kind: Namespace
metadata: { name: shared, namespace: should-be-ignored }
---
apiVersion: apps/v2
kind: Deployment
metadata: { name: future }
`);
  const resolved = resolveHelmResourceRefs(parsed.refs, discovery, "production");
  assert.equal(resolved.resources.length, 2);
  assert.equal(resolved.resources[0].namespace, "production");
  assert.equal(resolved.resources[0].gvp.plural, "deployments");
  assert.equal(resolved.resources[1].namespace, null);
  assert(resolved.issues.some((issue) => issue.includes("apps/v2") && issue.includes("недоступен")));
});

test("health requires a positive readiness signal and keeps failed, progressing and unknown distinct", () => {
  const readyDeployment = object("Deployment", "web", {
    metadata: { name: "web", generation: 3 } as K8sObject["metadata"],
    spec: { replicas: 2 },
    status: { observedGeneration: 3, replicas: 2, readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2 },
  });
  assert.equal(helmResourceHealth(readyDeployment).state, "ready");

  const staleDeployment = { ...readyDeployment, status: { ...readyDeployment.status, observedGeneration: 2 } };
  assert.equal(helmResourceHealth(staleDeployment).state, "progressing");
  const failedDeployment = { ...readyDeployment, status: { conditions: [{ type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded" }] } };
  assert.equal(helmResourceHealth(failedDeployment).state, "failed");

  const oldReplicaDeployment = { ...readyDeployment, status: { ...readyDeployment.status, replicas: 3, unavailableReplicas: 1 } };
  assert.equal(helmResourceHealth(oldReplicaDeployment).state, "progressing");

  assert.equal(helmResourceHealth(object("Pod", "pending", { status: { phase: "Running" } })).state, "unknown");
  assert.equal(helmResourceHealth(object("Pod", "stale-pending", { status: { phase: "Pending", conditions: [{ type: "Ready", status: "True" }] } })).state, "progressing");
  assert.equal(helmResourceHealth(object("Pod", "stale-unknown", { status: { phase: "Unknown", conditions: [{ type: "Ready", status: "True" }] } })).state, "unknown");
  assert.equal(helmResourceHealth(object("Pod", "broken", { status: { phase: "Failed" } })).state, "failed");
  assert.equal(helmResourceHealth(object("Secret", "credentials")).state, "exists");
  assert.equal(helmResourceHealth(object("ConfigMap", "settings")).state, "exists");
  assert.equal(helmResourceHealth(object("Service", "web")).state, "exists");

  const custom = object("Widget", "sample", {
    apiVersion: "example.io/v1",
    metadata: { name: "sample", generation: 2 } as K8sObject["metadata"],
    status: { observedGeneration: 1, conditions: [{ type: "Ready", status: "True" }] },
  });
  assert.equal(helmResourceHealth(custom).state, "progressing");
  assert.equal(helmResourceHealth(object("Widget", "opaque", { apiVersion: "example.io/v1" })).state, "unknown");
});

test("readiness summary excludes existence-only resources and absent fetches from its denominator", () => {
  assert.deepEqual(summarizeHelmReadiness([
    { state: "ready", label: "Ready" },
    { state: "unknown", label: "Unknown" },
    { state: "exists", label: "Exists" },
    undefined,
  ]), { assessable: 2, ready: 1, failed: 0, unknown: 1, exists: 1 });
});

test("related Pods are accepted only through verified ownerReference UIDs", () => {
  const deployment = object("Deployment", "web", { metadata: { name: "web", uid: "deployment-uid" } });
  const ownedReplicaSet = object("ReplicaSet", "web-new", { metadata: { name: "web-new", uid: "rs-new", ownerReferences: [{ kind: "Deployment", name: "web", uid: "deployment-uid" }] } });
  const oldReplicaSet = object("ReplicaSet", "web-old", { metadata: { name: "web-old", uid: "rs-old", ownerReferences: [{ kind: "Deployment", name: "web", uid: "another-deployment" }] } });
  const ownedPod = object("Pod", "web-new-a", { metadata: { name: "web-new-a", ownerReferences: [{ kind: "ReplicaSet", name: "web-new", uid: "rs-new" }] } });
  const labelCollision = object("Pod", "unrelated", { metadata: { name: "unrelated", ownerReferences: [{ kind: "ReplicaSet", name: "web-old", uid: "rs-old" }] } });

  assert.equal(hasOwnerUid(ownedReplicaSet, "deployment-uid", "Deployment"), true);
  assert.equal(hasOwnerUid(oldReplicaSet, "deployment-uid", "Deployment"), false);
  assert.deepEqual(relatedPodsByOwner(deployment, [ownedPod, labelCollision], [ownedReplicaSet, oldReplicaSet]).map((pod) => pod.metadata.name), ["web-new-a"]);
});
