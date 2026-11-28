import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject } from "../src/lib/api";
import { diagnoseResource, type DiagnosticInput } from "../src/lib/diagnostics";
import { eventCount, eventLastSeen, eventLastSeenMs } from "../src/lib/events";
import { nodeTone } from "../src/lib/graph";

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const pod = (extra: any = {}): K8sObject => ({ kind: "Pod", apiVersion: "v1",
  metadata: { name: "app-0", namespace: "test", uid: "app-0", creationTimestamp: iso(4 * 3600_000) },
  spec: { containers: [{ name: "app" }] }, status: { phase: "Pending", conditions: [] }, ...extra });
const diagnose = (obj: K8sObject, extra: Partial<DiagnosticInput> = {}) => diagnoseResource({
  object: obj, kind: obj.kind!, pods: [], services: [], endpointSlices: [], jobs: [], nodes: [], secrets: [], events: [],
  podsReady: true, servicesReady: true, endpointSlicesReady: true, jobsReady: true, nodesReady: true, secretsReady: true, eventsReady: true, ...extra,
});

const schedulingEvent = () => ({ kind: "Event", apiVersion: "v1", type: "Warning", reason: "FailedScheduling",
  message: "0/3 nodes are available: 3 Insufficient cpu.", involvedObject: { kind: "Pod", name: "app-0" },
  metadata: { name: "app-0.1", namespace: "test", creationTimestamp: iso(3 * 3600_000) },
  lastTimestamp: null, eventTime: iso(3 * 3600_000), series: { count: 120, lastObservedTime: iso(30_000) } });

test("events.k8s.io series report their latest occurrence and full count", () => {
  const event = schedulingEvent();
  assert.equal(eventLastSeen(event), event.series.lastObservedTime);
  assert.equal(eventCount(event), 120);
  assert.equal(eventCount({ count: 4 }), 4);
  assert.equal(eventCount({}), 1);
  assert.ok(eventLastSeenMs({ lastTimestamp: "2026-09-01T10:00:00.5Z" }) > eventLastSeenMs({ lastTimestamp: "2026-09-01T10:00:00Z" }));
});

test("a scheduling failure that is still repeating is not reported as old", () => {
  const finding = diagnose(pod(), { events: [schedulingEvent() as any] }).findings.find((f) => f.id === "warning-events")!;
  assert.notEqual(finding.severity, "info");
  assert.match(finding.title, /Warning Events: 120$/);
  assert.doesNotMatch(finding.summary, /старше 15 минут/);
  assert.doesNotMatch(finding.evidence!.join("\n"), /3h/);
});

const job = (conditions: any[], status: any = {}): K8sObject => ({ kind: "Job", apiVersion: "batch/v1",
  metadata: { name: "migrate", namespace: "test", uid: "job-1", creationTimestamp: iso(3600_000) },
  spec: { completions: 1, backoffLimit: 3, template: { spec: { containers: [{ name: "m" }] } } }, status: { conditions, ...status } });
const attempt = (name: string, phase: string, reason?: string): K8sObject => ({ kind: "Pod", apiVersion: "v1",
  metadata: { name, namespace: "test", uid: name, creationTimestamp: iso(3000_000), ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", name: "migrate", uid: "job-1", controller: true }] },
  spec: { containers: [{ name: "m" }] },
  status: { phase, containerStatuses: [{ name: "m", ready: false, restartCount: 0, state: { terminated: { exitCode: phase === "Failed" ? 1 : 0, reason: reason ?? (phase === "Failed" ? "Error" : "Completed") } } }] } });

test("a Job that completed after a failed attempt is not critical", () => {
  const done = job([{ type: "Complete", status: "True" }], { succeeded: 1, failed: 1 });
  const report = diagnose(done, { pods: [attempt("migrate-a", "Failed"), attempt("migrate-b", "Succeeded")] });
  assert.equal(report.findings.find((f) => f.id === "unhealthy-pods"), undefined);
  assert.ok(report.passes.some((p) => p.id === "job-complete"));
  assert.equal(nodeTone("Job", done), "blue");
});

test("a Job that is still failing keeps its failed Pods flagged", () => {
  const failing = job([{ type: "Failed", status: "True", reason: "BackoffLimitExceeded" }], { failed: 4 });
  const report = diagnose(failing, { pods: [attempt("migrate-a", "Failed")] });
  assert.equal(report.findings.find((f) => f.id === "unhealthy-pods")?.severity, "critical");
  assert.equal(nodeTone("Job", failing), "red");
  assert.equal(nodeTone("Job", job([], { active: 1, failed: 2 })), "yellow");
});

const running = (containers: any[], initContainers: any[] = []): K8sObject => pod({ spec: { containers, initContainers },
  status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }], containerStatuses: containers.map((c) => ({ name: c.name, ready: true, restartCount: 0, state: { running: {} } })) } });
const limited = (name: string, memory: string) => ({ name, resources: { limits: { memory } } });
const nearLimit = (p: K8sObject, mem: number) => diagnose(p, { podMetric: { cpu: 0, mem } }).findings.some((f) => f.id === "memory-near-limit");

test("memory near limit only compares against a limit that bounds the whole Pod", () => {
  const Mi = 1024 * 1024;
  assert.equal(nearLimit(running([limited("app", "256Mi")]), 240 * Mi), true);
  assert.equal(nearLimit(running([limited("app", "256Mi"), { name: "proxy" }]), 550 * Mi), false);
  assert.equal(nearLimit(running([limited("app", "256Mi")], [{ name: "log", restartPolicy: "Always" }]), 550 * Mi), false);
  assert.equal(nearLimit(running([limited("app", "256Mi")], [{ name: "migrate" }]), 240 * Mi), true);
});
