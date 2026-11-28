import assert from "node:assert/strict";
import { test } from "node:test";
import { workloadState } from "../src/components/detail/WorkloadOverview";
import type { K8sObject } from "../src/lib/api";

const o = (spec: any, status: any, metadata: any = {}): K8sObject => ({ metadata: { name: "x", ...metadata }, spec, status });

test("workload cards name the state a person would act on", () => {
  assert.equal(workloadState("Deployment", o({ replicas: 2 }, { replicas: 2, readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2 })).text, "Available");
  assert.equal(workloadState("Deployment", o({ replicas: 3 }, { readyReplicas: 1, updatedReplicas: 3 })).text, "Progressing");
  assert.equal(workloadState("Deployment", o({ replicas: 1, paused: true }, {})).text, "Paused");
  assert.equal(workloadState("Deployment", o({ replicas: 2 }, { conditions: [{ type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded" }] })).tone, "red");
  assert.equal(workloadState("StatefulSet", o({ replicas: 3 }, { readyReplicas: 3, currentRevision: "a", updateRevision: "b" })).text, "Updating");
  assert.equal(workloadState("StatefulSet", o({ replicas: 3 }, { readyReplicas: 0 })).text, "Unavailable");
  assert.equal(workloadState("DaemonSet", o({}, { desiredNumberScheduled: 3, numberReady: 3, updatedNumberScheduled: 3 })).text, "Ready");
  assert.equal(workloadState("Job", o({}, { conditions: [{ type: "Failed", status: "True" }] })).text, "Failed");
  assert.equal(workloadState("Job", o({}, { conditions: [{ type: "Complete", status: "True" }] })).text, "Complete");
  assert.equal(workloadState("CronJob", o({ suspend: true }, {})).text, "Suspended");
  assert.equal(workloadState("CronJob", o({}, { active: [{ name: "j" }] })).text, "Running");
});
