import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject } from "../src/lib/api";
import {
  namespaceDeleteImpact, referenceDeleteImpact, serviceDeleteImpact, sortImpact, workloadDeleteImpact,
} from "../src/lib/deleteImpact";

const obj = (kind: string, name: string, extra: Partial<K8sObject> = {}, ns = "prod"): K8sObject =>
  ({ kind, ...extra, metadata: { name, namespace: ns, uid: `${kind}-${name}`, ...(extra.metadata ?? {}) } });

const deployment = obj("Deployment", "api", { spec: { selector: { matchLabels: { app: "api", tier: "web" } }, template: { metadata: { labels: { app: "api", tier: "web" } } } } });
const apiPod = (name: string, ns = "prod") => obj("Pod", name, { metadata: { name, labels: { app: "api", tier: "web" } } }, ns);

test("Deployment delete lists its Pods, ReplicaSets and a Service it is the only backend of", () => {
  const lines = workloadDeleteImpact("Deployment", deployment, {
    pods: [apiPod("api-1"), apiPod("api-2"), apiPod("api-x", "stage"), obj("Pod", "db-0", { metadata: { name: "db-0", labels: { app: "db" } } })],
    services: [obj("Service", "api", { spec: { selector: { app: "api" } } }), obj("Service", "db", { spec: { selector: { app: "db" } } })],
    children: [obj("ReplicaSet", "api-7f", { metadata: { name: "api-7f", ownerReferences: [{ kind: "Deployment", name: "api", uid: "Deployment-api" }] } })],
    hpas: [obj("HorizontalPodAutoscaler", "api", { spec: { scaleTargetRef: { kind: "Deployment", name: "api" } } })],
    pdbs: [obj("PodDisruptionBudget", "api", { spec: { selector: { matchLabels: { app: "api" } } } })],
  });
  const text = lines.map((l) => l.text).join("\n");
  assert.match(text, /ReplicaSet \(1\)/);
  assert.match(text, /Pod \(2\): api-1, api-2/, "Pods in another namespace are never counted");
  assert.match(text, /Service prod\/api останется без endpoints/);
  assert.doesNotMatch(text, /Service prod\/db/);
  assert.match(text, /HorizontalPodAutoscaler prod\/api/);
  assert.match(text, /PodDisruptionBudget prod\/api/);
});

test("A Service shared with other Pods is a warning, not an outage", () => {
  const lines = workloadDeleteImpact("Deployment", deployment, {
    pods: [apiPod("api-1"), obj("Pod", "canary", { metadata: { name: "canary", labels: { app: "api" } } })],
    services: [obj("Service", "api", { spec: { selector: { app: "api" } } })],
  });
  const service = lines.find((l) => l.text.includes("Service prod/api"))!;
  assert.equal(service.tone, "warn");
  assert.match(service.text, /другие подходящие Pod: 1/);
});

test("StatefulSet says whether its claim PVCs survive", () => {
  const sts = (whenDeleted?: string) => obj("StatefulSet", "pg", { spec: { selector: { matchLabels: { app: "pg" } }, template: { metadata: { labels: { app: "pg" } } }, volumeClaimTemplates: [{ metadata: { name: "data" } }], persistentVolumeClaimRetentionPolicy: whenDeleted ? { whenDeleted } : undefined } });
  assert.equal(workloadDeleteImpact("StatefulSet", sts("Delete"), {}).find((l) => l.text.includes("volumeClaimTemplates"))!.tone, "danger");
  assert.equal(workloadDeleteImpact("StatefulSet", sts(), {}).find((l) => l.text.includes("volumeClaimTemplates"))!.tone, "info");
});

test("CronJob counts its running Jobs by owner UID", () => {
  const cron = obj("CronJob", "backup", { spec: { jobTemplate: { spec: { template: { metadata: { labels: { job: "backup" } } } } } } });
  const owned = { ownerReferences: [{ kind: "CronJob", name: "backup", uid: "CronJob-backup" }] };
  const lines = workloadDeleteImpact("CronJob", cron, {
    children: [
      obj("Job", "backup-1", { metadata: { name: "backup-1", ...owned }, status: { completionTime: "2026-11-01T00:00:00Z" } }),
      obj("Job", "backup-2", { metadata: { name: "backup-2", ...owned }, status: {} }),
      obj("Job", "backup-full-1", { metadata: { name: "backup-full-1", ownerReferences: [{ kind: "CronJob", name: "backup-full", uid: "other" }] } }),
    ],
  });
  assert.equal(lines[0].tone, "danger");
  assert.match(lines[0].text, /Job \(2\), из них выполняются сейчас: 1/);
});

test("Service delete names Ingress routes, LoadBalancer address and backends", () => {
  const service = obj("Service", "web", { spec: { type: "LoadBalancer", selector: { app: "web" } }, status: { loadBalancer: { ingress: [{ ip: "10.0.0.5" }] } } });
  const lines = serviceDeleteImpact(service, {
    ingresses: [
      obj("Ingress", "public", { spec: { rules: [{ host: "shop.example", http: { paths: [{ path: "/", backend: { service: { name: "web", port: { number: 80 } } } }, { path: "/api", backend: { service: { name: "api" } } }] } }] } }),
      obj("Ingress", "other-ns", { spec: { defaultBackend: { service: { name: "web" } } } }, "stage"),
    ],
    pods: [obj("Pod", "web-1", { metadata: { name: "web-1", labels: { app: "web" } } })],
  });
  const text = lines.map((l) => l.text).join("\n");
  assert.match(text, /Ingress prod\/public потеряет backend: shop.example\/\./);
  assert.doesNotMatch(text, /other-ns/);
  assert.match(text, /LoadBalancer \(10\.0\.0\.5\)/);
  assert.match(text, /до 1 Pod \(web-1\)/);
});

test("References that are optional everywhere are informational", () => {
  const lines = referenceDeleteImpact("Secret", [
    { kind: "Deployment", name: "api", usages: ["containers/api · env/PASSWORD"] },
    { kind: "Pod", name: "job-1", usages: ["volume/x · secret · optional"] },
  ]);
  assert.equal(lines[0].tone, "warn");
  assert.deepEqual(lines.slice(1).map((l) => l.tone), ["danger", "info"]);
  assert.deepEqual(referenceDeleteImpact("Secret", []), []);
});

test("Namespace delete summarises content and calls out PVCs", () => {
  const lines = namespaceDeleteImpact([{ kind: "Pod", count: 3 }, { kind: "Secret", count: 0 }, { kind: "PersistentVolumeClaim", count: 2 }]);
  assert.match(lines[0].text, /Pod 3, PersistentVolumeClaim 2/);
  assert.doesNotMatch(lines[0].text, /Secret/);
  assert.equal(lines.length, 2);
  assert.equal(namespaceDeleteImpact([{ kind: "Pod", count: 0 }])[0].tone, "info");
});

test("sortImpact puts the most severe first and keeps order inside a tone", () => {
  const sorted = sortImpact([{ tone: "info", text: "a" }, { tone: "danger", text: "b" }, { tone: "warn", text: "c" }, { tone: "danger", text: "d" }]);
  assert.deepEqual(sorted.map((l) => l.text), ["b", "d", "c", "a"]);
});
