import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject } from "../src/lib/api";
import { podStatus, toneForStatus } from "../src/lib/podstatus";
import { deploymentRolloutState } from "../src/lib/workload";

const pod = (status: any, extra: any = {}): K8sObject => ({ kind: "Pod", apiVersion: "v1",
  metadata: { name: "p", namespace: "ns", ...extra.metadata }, spec: { containers: [{ name: "a" }, { name: "b" }], ...extra.spec }, status });
const running = { running: { startedAt: "2026-09-01T00:00:00Z" } };

test("a Pod with one container done and another running is not Completed", () => {
  const status = { phase: "Running", conditions: [{ type: "Ready", status: "False" }], containerStatuses: [
    { name: "a", ready: false, state: { terminated: { exitCode: 0, reason: "Completed" } } },
    { name: "b", ready: true, state: running }] };
  assert.deepEqual(podStatus(pod(status)), { text: "NotReady", tone: "red" });
  status.conditions[0].status = "True";
  assert.equal(podStatus(pod(status)).text, "Running");
});

test("the first container's reason wins, as in kubectl", () => {
  const status = { phase: "Running", containerStatuses: [
    { name: "a", ready: false, state: { waiting: { reason: "CrashLoopBackOff" } } },
    { name: "b", ready: false, state: { waiting: { reason: "ImagePullBackOff" } } }] };
  assert.equal(podStatus(pod(status)).text, "CrashLoopBackOff");
});

test("kubelet rejections and terminations are failures, not grey or yellow", () => {
  for (const reason of ["OutOfcpu", "OutOfmemory", "NodeAffinity", "Shutdown", "Terminated", "DeadlineExceeded", "ContainerStatusUnknown", "UnexpectedAdmissionError"]) {
    assert.equal(podStatus(pod({ phase: "Failed", reason })).tone, "red", reason);
    assert.equal(toneForStatus(reason), "red", reason);
  }
  assert.equal(toneForStatus("Signal:9"), "red");
  assert.equal(toneForStatus("Init:Signal:15"), "red");
  assert.equal(podStatus(pod({ phase: "Failed", reason: "SomethingNew" })).tone, "red");
  assert.equal(toneForStatus("PodInitializing"), "yellow");
  assert.equal(toneForStatus("Init:0/2"), "yellow");
});

test("init containers killed by a signal and Pods on a lost node", () => {
  const init = pod({ phase: "Pending", initContainerStatuses: [{ name: "i", state: { terminated: { exitCode: 137, signal: 9 } } }] }, { spec: { initContainers: [{ name: "i" }] } });
  assert.deepEqual(podStatus(init), { text: "Init:Signal:9", tone: "red" });
  const lost = pod({ phase: "Running", reason: "NodeLost" }, { metadata: { deletionTimestamp: "2026-09-01T00:00:00Z" } });
  assert.equal(podStatus(lost).text, "Unknown");
});

test("a Deployment mid-rollout is progressing even with enough ready replicas", () => {
  const deployment = (status: any, extra: any = {}) => ({ kind: "Deployment", apiVersion: "apps/v1",
    metadata: { name: "web", namespace: "ns", generation: 2 }, spec: { replicas: 3, ...extra }, status }) as K8sObject;
  const done = { observedGeneration: 2, replicas: 3, updatedReplicas: 3, readyReplicas: 3, availableReplicas: 3 };
  assert.equal(deploymentRolloutState(deployment(done)), "ready");
  assert.equal(deploymentRolloutState(deployment({ ...done, updatedReplicas: 1, replicas: 4 })), "progressing");
  assert.equal(deploymentRolloutState(deployment({ ...done, observedGeneration: 1 })), "progressing");
  assert.equal(deploymentRolloutState(deployment({ ...done, conditions: [{ type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded" }] })), "failed");
  assert.equal(deploymentRolloutState(deployment(done, { paused: true })), "paused");
  assert.equal(deploymentRolloutState(deployment({}, { replicas: 0 })), "idle");
});
