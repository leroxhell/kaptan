import { compileSearchPattern } from "../src/lib/searchPattern";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject, DrainPreview } from "../src/lib/api";
import { diagnoseResource, type DiagnosticInput } from "../src/lib/diagnostics";
import { nodeRoles, nodeStatus } from "../src/lib/podstatus";
import { nodeReservations, capacityPercent, nodePodMatches } from "../src/lib/node";
import { metricSnapshot, metricIssue } from "../src/lib/metrics";
import { drainKey, drainPhase, useDrains } from "../src/store/drains";
import { nodeGpuInfo } from "../src/lib/nodeGpu";

const node = (): K8sObject => ({ kind: "Node", metadata: { name: "worker-a", uid: "node-a" }, spec: {}, status: { allocatable: { cpu: "2", memory: "4Gi", pods: "110" }, conditions: [{ type: "Ready", status: "True" }, ...["MemoryPressure", "DiskPressure", "PIDPressure"].map((type) => ({ type, status: "False" }))] } });
const pod = (): K8sObject => ({ kind: "Pod", metadata: { name: "api", namespace: "prod", uid: "pod-a" }, spec: { nodeName: "worker-a", containers: [{ name: "app", resources: { requests: { cpu: "1", memory: "1Gi" }, limits: { memory: "2Gi" } } }] }, status: { phase: "Running", containerStatuses: [{ name: "app", ready: true, allocatedResources: { cpu: "3", memory: "2Gi" }, resources: { requests: { cpu: "2", memory: "1Gi" } } }] } });
const diagnose = (object = node(), extra: Partial<DiagnosticInput> = {}) => diagnoseResource({ kind: "Node", object, pods: [], jobs: [], nodes: [], services: [], endpointSlices: [], secrets: [], events: [], podsReady: true, jobsReady: true, nodesReady: true, servicesReady: true, endpointSlicesReady: true, secretsReady: true, eventsReady: true, ...extra });

test("GPU group without advertised devices stays unknown instead of reporting zero GPUs", () => {
  const n = node();
  assert.equal(nodeGpuInfo(n), null);
  n.metadata.labels = { "node.deckhouse.io/group": "gpu" };
  const gpu = nodeGpuInfo(n)!;
  assert.deepEqual(gpu.resources, []);
  assert.deepEqual(gpu.details, []);
  n.metadata.labels = { "node.deckhouse.io/gpu": "" };
  assert(nodeGpuInfo(n));
  n.metadata.labels = { "nvidia.com/gpu.present": "false" };
  assert.equal(nodeGpuInfo(n), null);
});

test("GPU capacity, allocatable and MIG/shared units stay distinct", () => {
  const n = node();
  n.status!.capacity = { "nvidia.com/gpu": "8", "nvidia.com/mig-1g.5gb": "14", "example.com/network-device": "100" };
  n.status!.allocatable = { "nvidia.com/gpu": "0" };
  n.metadata.labels = { "nvidia.com/gpu.product": "A100-SXM4-40GB", "nvidia.com/mig.strategy": "mixed" };
  const gpu = nodeGpuInfo(n)!;
  assert.deepEqual(gpu.resources, [{ key: "nvidia.com/gpu", capacity: "8", allocatable: "0" }, { key: "nvidia.com/mig-1g.5gb", capacity: "14", allocatable: null }]);
  assert(gpu.mig);
  assert(!gpu.shared);
  n.status!.capacity = { "nvidia.com/gpu.shared": "80" };
  n.status!.allocatable = { "nvidia.com/gpu.shared": "80" };
  n.metadata.labels = { "nvidia.com/gpu.count": "8", "node.deckhouse.io/device-gpu.config": "TimeSlicing" };
  const shared = nodeGpuInfo(n)!;
  assert(shared.shared);
  assert.equal(shared.resources[0].capacity, "80");
  assert.equal(shared.details.find((d) => d.source === "nvidia.com/gpu.count")?.value, "8");
});

test("GPU metadata preserves its source and never turns declared memory into usage", () => {
  const n = node();
  n.metadata.labels = { "node.deckhouse.io/group": "gpu", "nvidia.com/gpu.memory": "40960", "nvidia.com/cuda.driver-version.full": "550.107.02" };
  const details = nodeGpuInfo(n)!.details;
  assert.equal(details.find((d) => d.source === "nvidia.com/gpu.memory")?.value, "40960 MiB");
  assert.equal(details.find((d) => d.source === "nvidia.com/cuda.driver-version.full")?.value, "550.107.02");
  assert(!("usage" in nodeGpuInfo(n)!));
});

test("Node diagnostics do not pass requests or pressure checks when evidence is incomplete", () => {
  assert(!diagnose(node(), { podsReady: false, pods: [pod()] }).passes.some((p) => p.id === "node-requests"));
  assert(diagnose(node(), { podsReady: false }).findings.some((f) => f.id === "node-capacity-unknown"));
  assert(diagnose().passes.some((p) => p.id === "pressure"));
  for (const state of ["Unknown", undefined]) {
    const n = node(); n.status!.conditions = n.status!.conditions.filter((c: any) => c.type !== "MemoryPressure");
    if (state) n.status!.conditions.push({ type: "MemoryPressure", status: state });
    const report = diagnose(n);
    assert(!report.passes.some((p) => p.id === "pressure"));
    assert(report.findings.some((f) => f.id === "pressure-unknown"));
  }
});
test("Node reservations use resize allocation, exclude completed and other-node Pods, retain terminating Pods", () => {
  const p = pod(), completed = pod(), other = pod(); completed.status!.phase = "Succeeded"; other.spec!.nodeName = "worker-b";
  p.metadata.deletionTimestamp = "2026-09-10T00:00:00Z";
  const result = nodeReservations([p, completed, other], "worker-a");
  assert.equal(result.count, 1); assert.equal(result.requests.cpu, 3000); assert.equal(result.requests.mem, 2 * 1024 ** 3);
  assert.deepEqual(result.unlimited, { cpu: 1, mem: 0 });
  assert(diagnose(node(), { pods: [p] }).findings.some((f) => f.id === "requests-overcommitted"));
});
test("NotReady remains critical when cordoned; missing roles are not invented", () => {
  const n = node(); n.spec!.unschedulable = true; n.status!.conditions[0].status = "False";
  assert.equal(nodeStatus(n).tone, "red"); assert.match(nodeStatus(n).text, /SchedulingDisabled/);
  assert.equal(nodeRoles(n), "—"); n.metadata.labels = { "kubernetes.io/role": "custom" }; assert.equal(nodeRoles(n), "custom");
  n.metadata.labels["node-role.kubernetes.io/control-plane"] = ""; assert.equal(nodeRoles(n), "control-plane");
});
test("Capacity percentage never divides by missing or invalid allocatable", () => {
  for (const cap of [0, -1, NaN, Infinity]) assert.equal(capacityPercent(500, cap), null);
  assert.equal(capacityPercent(0, 2000), 0); assert.equal(capacityPercent(3000, 2000), 150);
});
test("Retained metrics disappear on errors and expired samples never become zero usage", () => {
  const now = Date.now(); const sample = { metadata: { name: "worker-a" }, timestamp: new Date(now - 10_000).toISOString(), window: "15s", usage: { cpu: "500m", memory: "1Gi" } };
  const data = { items: [sample] };
  assert.equal(metricSnapshot([{ ctx: "a", data }], "nodes", now).metrics.get("a/worker-a")?.cpu, 500);
  const failed = metricSnapshot([{ ctx: "a", data, error: new Error("403 Forbidden") }, { ctx: "b", data }], "nodes", now);
  assert(!failed.metrics.has("a/worker-a")); assert(failed.metrics.has("b/worker-a")); assert.match(metricIssue(failed, "a", "a/worker-a")!, /403/);
  assert.equal(metricSnapshot([{ ctx: "a", data }], "nodes", now + 150_000).metrics.size, 0);
  for (const timestamp of [undefined, "invalid", new Date(now + 60_000).toISOString()]) assert.equal(metricSnapshot([{ ctx: "a", data: { items: [{ ...sample, timestamp }] } }], "nodes", now).metrics.size, 0);
  assert.equal(metricSnapshot([{ ctx: "a", data: { items: [{ ...sample, usage: { cpu: "1" } }] } }], "nodes", now).metrics.size, 0);
});
test("Pod metrics keep a good namespace sample when another namespace is forbidden", () => {
  const s = metricSnapshot([{ ctx: "a", error: new Error("other namespace denied") }, { ctx: "a", data: { items: [{ metadata: { name: "api", namespace: "prod" }, timestamp: new Date().toISOString(), containers: [{ usage: { cpu: "0", memory: "0" } }] }] } }], "pods");
  assert.equal(s.metrics.get("a/prod/api")?.cpu, 0); assert.equal(metricIssue(s, "a", "a/prod/api"), undefined);
});
test("Drain distinguishes early 404, uncertain acceptance and completion, scoped by node identity", () => {
  const key = drainKey("a", "worker", "uid-1"), store = useDrains.getState();
  const op = { id: "op-1", ctx: "a", node: "worker", preview: { nodeUid: "uid-1" } as DrainPreview, starting: true, startedAt: Date.now() };
  store.put(key, op); store.update(key, op.id, { statusError: "404" });
  assert.equal(drainPhase(useDrains.getState().entries[key]), "starting");
  store.update(key, op.id, { starting: false, requestError: "Connection reset" });
  assert.equal(drainPhase(useDrains.getState().entries[key]), "unknown");
  assert.equal(useDrains.getState().entries[key].id, "op-1");
  assert.equal(useDrains.getState().entries[drainKey("b", "worker", "uid-1")], undefined);
  assert.equal(useDrains.getState().entries[drainKey("a", "worker", "uid-2")], undefined);
  store.update(key, "older-id", { rejected: true }); assert.equal(useDrains.getState().entries[key].rejected, undefined);
  store.update(key, op.id, { statusError: undefined, status: { id: "op-1", ctx: "a", node: "worker", phase: "running", total: 1, remaining: 1, evicted: 0, skipped: 0, message: "" } });
  assert.equal(drainPhase(useDrains.getState().entries[key]), "running");
  store.update(key, op.id, { status: { ...useDrains.getState().entries[key].status!, phase: "complete" } });
  assert.equal(drainPhase(useDrains.getState().entries[key]), "finished"); store.remove(key);
});

test("Node Pod search uses literal substrings and regexp anchors for each visible field", () => {
  const row = { name: "api-01", ns: "prod", controller: "ReplicaSet/web", status: "Running" };
  assert(nodePodMatches(row, "pi-0", null)); assert(nodePodMatches(row, "PROD/api", null));
  assert(nodePodMatches(row, "", compileSearchPattern("^api-01$")));
  assert(!nodePodMatches(row, "api-02", null));
  assert(!nodePodMatches(row, "", compileSearchPattern("[")));
});
