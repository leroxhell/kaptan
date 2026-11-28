import assert from "node:assert/strict";
import { test } from "node:test";
import { explainPlacement, nodeAffinityMatches, schedulingRequests, tolerates } from "../src/lib/scheduling";
import { consumersOf, scanReferences, REFERENCE_SOURCES } from "../src/lib/references";
import { api, type K8sObject } from "../src/lib/api";

const pod = (spec: Record<string, any> = {}): K8sObject => ({ apiVersion: "v1", kind: "Pod", metadata: { name: "pending", namespace: "prod", uid: "pending" }, spec: { containers: [{ name: "app", resources: { requests: { cpu: "1", memory: "1Gi" } } }], ...spec }, status: { phase: "Pending" } });
const node = (name = "worker", spec = {}): K8sObject => ({ kind: "Node", apiVersion: "v1", metadata: { name, labels: { pool: "apps", generation: "12" } }, spec, status: { allocatable: { cpu: "4", memory: "8Gi", pods: "10" } } });

test("node affinity implements OR terms, AND expressions, numeric and metadata.name matching", () => {
  const target = pod({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [
    { matchExpressions: [{ key: "pool", operator: "In", values: ["db"] }] },
    { matchExpressions: [{ key: "generation", operator: "Gt", values: ["9"] }], matchFields: [{ key: "metadata.name", operator: "In", values: ["worker"] }] },
  ] } } } });
  assert.equal(nodeAffinityMatches(target, node()), true);
  assert.equal(nodeAffinityMatches(target, node("other")), false);
  target.spec!.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms = [{}];
  assert.equal(nodeAffinityMatches(target, node()), false);
  target.spec!.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms = [{ matchFields: [{ key: "spec.unknown", operator: "In", values: ["x"] }] }];
  assert.equal(nodeAffinityMatches(target, node()), null);
});

test("taints respect matching effects, wildcard Exists, values and soft preferences", () => {
  const taint = { key: "dedicated", value: "db", effect: "NoSchedule" };
  assert.equal(tolerates(taint, [{ key: "dedicated", value: "apps" }]), false);
  assert.equal(tolerates(taint, [{ key: "dedicated", operator: "Exists", effect: "NoExecute" }]), false);
  assert.equal(tolerates(taint, [{ operator: "Exists" }]), true);
  assert.equal(tolerates(taint, [{ key: "dedicated", value: "db" }]), true);
  assert.equal(explainPlacement(pod(), [node("worker", { taints: [{ ...taint, effect: "PreferNoSchedule" }] })], []).rows[0].reasons.length, 0);
});

test("resource fit accounts for other namespaces and terminating Pods, releases completed Jobs", () => {
  const occupied = pod({ nodeName: "worker", containers: [{ name: "busy", resources: { requests: { cpu: "3500m", memory: "7.5Gi" } } }] });
  occupied.metadata = { name: "busy", namespace: "other", uid: "busy", deletionTimestamp: "2026-09-05T00:00:00Z" };
  const result = explainPlacement(pod(), [node()], [occupied]);
  assert.equal(result.rows[0].available?.cpu, 500);
  assert.ok(result.rows[0].reasons.some((reason) => reason.includes("CPU")));
  assert.ok(result.rows[0].reasons.some((reason) => reason.includes("памяти")));
  occupied.status = { phase: "Succeeded" };
  assert.equal(explainPlacement(pod(), [node()], [occupied]).rows[0].reasons.length, 0);
});

test("resizing reservations include actual and allocated requests without mutating the Pod", () => {
  const target = pod({ overhead: { cpu: "100m" } });
  target.status!.containerStatuses = [{ name: "app", allocatedResources: { cpu: "2" }, resources: { requests: { cpu: "3" } } }];
  assert.equal(schedulingRequests(target).cpu, 3100);
  assert.equal(target.spec!.containers[0].resources.requests.cpu, "1");
  target.spec!.resources = { requests: { cpu: "4" } };
  target.status!.allocatedResources = { cpu: "5" };
  assert.equal(schedulingRequests(target).cpu, 5100);
});

test("native sidecar and sequential init peaks contribute to scheduler reservations", () => {
  const target = pod({ initContainers: [
    { name: "sidecar", restartPolicy: "Always", resources: { requests: { cpu: "200m" } } },
    { name: "init", resources: { requests: { cpu: "2" } } },
  ], overhead: { cpu: "10m" } });
  assert.equal(schedulingRequests(target).cpu, 2210);
});

test("scheduler reservations round fractional millicores up after summing", () => {
  assert.equal(schedulingRequests(pod({ containers: [{ name: "a", resources: { requests: { cpu: "0.1m" } } }, { name: "b", resources: { requests: { cpu: "0.1m" } } }] })).cpu, 1);
});

test("RBAC failure never becomes zero reserved CPU or a successful placement verdict", () => {
  const result = explainPlacement(pod({ nodeSelector: { pool: "db" } }), [node()], null);
  assert.equal(result.rows[0].available, undefined);
  assert.ok(result.rows[0].unknown.some((reason) => reason.includes("Requests")));
  assert.ok(result.rows[0].reasons.some((reason) => reason.includes("nodeSelector")));
  assert.ok(result.limitations.some((reason) => reason.includes("Нет полного списка")));
});

test("cordon toleration, pod-slot limits and scheduling gates are explained", () => {
  const target = pod({ tolerations: [{ key: "node.kubernetes.io/unschedulable", effect: "NoSchedule", operator: "Exists" }], schedulingGates: [{ name: "example/ready" }] });
  const worker = node("worker", { unschedulable: true }); worker.status!.allocatable.pods = "0";
  const reasons = explainPlacement(target, [worker], []).rows[0].reasons;
  assert.ok(!reasons.some((reason) => reason.includes("cordoned")));
  assert.ok(reasons.some((reason) => reason.includes("Pod-слоты")));
  assert.ok(reasons.some((reason) => reason.includes("example/ready")));
});

test("reference consumers use exact namespace/kind/name and preserve selected context", () => {
  const target = { ctx: "team/prod", name: "settings", ns: "prod", gvp: { ...REFERENCE_SOURCES[0], kind: "ConfigMap", plural: "configmaps" } };
  const source = { ...pod(), references: [
    { kind: "ConfigMap", name: "settings", via: "envFrom" }, { kind: "ConfigMap", name: "settings", via: "envFrom" },
    { kind: "Secret", name: "settings", via: "wrong kind" }, { kind: "ConfigMap", name: "settings-copy", via: "wrong name" },
  ] };
  const foreign = { ...source, metadata: { ...source.metadata, namespace: "other" } };
  const result = consumersOf(target, REFERENCE_SOURCES[0], [source, foreign]);
  assert.equal(result.length, 1); assert.deepEqual(result[0].usages, ["envFrom"]);
  assert.equal(result[0].ref.ctx, "team/prod");
  assert.deepEqual(consumersOf({ ...target, gvp: { ...target.gvp, group: "custom.io" } }, REFERENCE_SOURCES[0], [source]), []);
});

test("reference scanning is namespace-scoped, bounded and reports denied sources", async (t) => {
  let active = 0, peak = 0;
  t.mock.method(api, "list", async (ctx, source, opts) => {
    assert.equal(ctx, "team/prod"); assert.equal(opts?.ns, "prod"); assert.equal(opts?.view, "references");
    peak = Math.max(peak, ++active); await new Promise((resolve) => setImmediate(resolve)); active--;
    if (source.kind === "Job") throw new Error("403 forbidden");
    return { items: [] };
  });
  const result = await scanReferences({ ctx: "team/prod", ns: "prod", name: "config", gvp: { ...REFERENCE_SOURCES[0], kind: "ConfigMap" } }, new AbortController().signal);
  assert.equal(peak, 4); assert.equal(result.checked.length, 7); assert.deepEqual(result.errors, ["Job: 403 forbidden"]);
});

test("cancelled reference scans do not start queued requests", async (t) => {
  let calls = 0; t.mock.method(api, "list", async () => { calls++; return { items: [] }; });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(scanReferences({ ctx: "prod", ns: "prod", name: "config", gvp: { ...REFERENCE_SOURCES[0], kind: "ConfigMap" } }, controller.signal));
  assert.equal(calls, 0);
});
