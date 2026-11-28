import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject } from "../src/lib/api";
import { diagnoseResource, type DiagnosticInput } from "../src/lib/diagnostics";
import { endpointCounts, ingressBackends, ingressServicePort, ingressUrl, legacyEndpoints, podBackendReady,
  serviceSlices, serviceExternalAddresses, tcpForwardPorts, serviceForwardUnavailable, ingressClass } from "../src/lib/networking";
import { addressesOf } from "../src/lib/fields";
import { safeWebUrl } from "../src/lib/webUrl";

const object = (kind: string, name: string, extra: Partial<K8sObject> = {}): K8sObject => ({ kind, apiVersion: "v1",
  metadata: { name, namespace: "test", uid: name, creationTimestamp: "2020-01-01T00:00:00Z" }, ...extra });
const service = () => object("Service", "api", { spec: { selector: { app: "api" }, ports: [
  { name: "http", port: 80, targetPort: "http" }, { name: "metrics", port: 9090, targetPort: 9090 }] } });
const pod = () => object("Pod", "api-0", { metadata: { name: "api-0", namespace: "test", labels: { app: "api" } },
  spec: { containers: [{ name: "app" }] }, status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }],
    containerStatuses: [{ name: "app", ready: true }] } });
const slice = (name = "http", port = 8080) => object("EndpointSlice", `api-${name}`, {
  metadata: { name: `api-${name}`, namespace: "test", labels: { "kubernetes.io/service-name": "api" } },
  addressType: "IPv4", ports: [{ name, port, protocol: "TCP" }], endpoints: [{ addresses: ["10.0.0.1"], conditions: { ready: true } }],
});
const ingress = (backend: any = { service: { name: "api", port: { name: "http" } } }) => object("Ingress", "public", {
  spec: { rules: [{ host: "api.example.test", http: { paths: [{ path: "/api", pathType: "Prefix", backend }] } }] },
  status: { loadBalancer: { ingress: [{ ip: "1.2.3.4" }] } },
});
const diagnose = (obj: K8sObject, extra: Partial<DiagnosticInput> = {}) => diagnoseResource({
  object: obj, kind: obj.kind!, pods: [pod()], services: [service()], endpointSlices: [slice()], jobs: [], nodes: [], secrets: [], events: [],
  podsReady: true, servicesReady: true, endpointSlicesReady: true, jobsReady: true, nodesReady: true, secretsReady: true, eventsReady: true, ...extra,
});

test("Service readiness includes Pod Ready gates, phase and deletion", () => {
  const p = pod(); assert.equal(podBackendReady(p), true);
  p.status!.conditions[0].status = "False";
  assert.equal(podBackendReady(p), false);
  const report = diagnose(service(), { pods: [p] });
  assert(report.findings.some((f) => f.id === "no-ready-pods"));
  assert(!report.passes.some((f) => f.id === "selected-pods"));
  p.status!.conditions[0].status = "True"; p.metadata.deletionTimestamp = new Date().toISOString();
  assert.equal(podBackendReady(p), false);
  delete p.metadata.deletionTimestamp; p.status!.phase = "Succeeded";
  assert.equal(podBackendReady(p), false);
});

test("Ingress checks its actual Service port, not a healthy metrics or UDP port", () => {
  assert(diagnose(ingress(), { endpointSlices: [slice("metrics", 9090)] }).findings.some((f) => f.id.startsWith("backend-empty-")));
  const udp = slice(); udp.ports[0].protocol = "UDP";
  assert(diagnose(ingress(), { endpointSlices: [udp] }).findings.some((f) => f.id.startsWith("backend-empty-")));
  assert(!diagnose(ingress()).findings.some((f) => f.severity === "critical"));
  const svc = service(); svc.spec!.ports[0] = { name: "http", port: 80, targetPort: 8081 };
  assert(diagnose(ingress(), { services: [svc] }).findings.some((f) => f.id.startsWith("backend-empty-")));
});

test("Every Service port is checked even if another port has ready endpoints", () => {
  const report = diagnose(service());
  assert(report.findings.some((f) => f.title.startsWith("metrics/TCP:")));
  assert(report.passes.some((f) => f.title.startsWith("http/TCP:")));
});

test("EndpointSlice duplicates, multi-address endpoints and conflicting readiness are counted honestly", () => {
  const one = slice(), two = structuredClone(one); two.metadata.name = "duplicate";
  assert.deepEqual(endpointCounts([one, two]), { total: 1, ready: 1, draining: 0 });
  two.endpoints[0].conditions.ready = false;
  assert.equal(endpointCounts([one, two]).ready, 0);
  two.endpoints[0].addresses = ["10.0.0.2", "10.0.0.3"];
  assert.equal(endpointCounts([one, two]).total, 3);
  const differentPort = slice("http", 8081);
  assert.equal(endpointCounts([one, differentPort], service().spec!.ports[0]).total, 2);
  delete one.endpoints[0].conditions.ready;
  assert.equal(endpointCounts([one]).ready, 1);
});

test("EndpointSlice selection is namespace and Service exact; unnamed ports resolve", () => {
  const same = slice(), other = slice(); other.metadata.namespace = "other";
  assert.deepEqual(serviceSlices("api", "test", [same, other]), [same]);
  same.ports = [{ port: 8080 }];
  assert.equal(endpointCounts([same], { port: 80, targetPort: 8080 }).ready, 1);
  assert.equal(ingressServicePort(service(), "80"), undefined);
  assert.equal(ingressServicePort(service(), 80)?.name, "http");
});

test("Valid ExternalName and portless headless Services do not get a no-ports failure", () => {
  for (const spec of [{ type: "ExternalName", externalName: "db.example.test" }, { clusterIP: "None" }])
    assert(!diagnose(object("Service", "api", { spec })).findings.some((f) => f.id === "no-ports"));
  const external = object("Service", "api", { spec: { type: "ExternalName", externalName: "db.example.test" } });
  assert(!diagnose(ingress(), { services: [external], endpointSlices: [] }).findings.some((f) => f.severity === "critical"));
  assert(!diagnose(ingress(), { services: [external] }).passes.some((f) => f.id === "routes"));
  external.spec!.selector = { app: "ignored" };
  assert(!diagnose(external, { pods: [] }).findings.some((f) => f.severity === "critical"));
});

test("Ingress resource and default backends are represented without inventing a missing Service", () => {
  const obj = ingress({ resource: { apiGroup: "storage.example.test", kind: "Bucket", name: "assets" } });
  assert.equal(ingressBackends(obj)[0].resource?.name, "assets");
  assert(!diagnose(obj).findings.some((f) => f.severity === "critical"));
  assert(!diagnose(obj).passes.some((f) => f.id === "routes"));
  obj.spec = { defaultBackend: { resource: { kind: "Bucket", name: "fallback" } } };
  assert.equal(ingressBackends(obj)[0].path, "(default)");
});

test("Terminating serving endpoints and publishNotReadyAddresses do not promise application health", () => {
  const ep = slice(); ep.endpoints[0].conditions = { ready: false, serving: true, terminating: true };
  const f = diagnose(ingress(), { endpointSlices: [ep] }).findings.find((f) => f.id.startsWith("backend-empty-"));
  assert.equal(f?.severity, "warning");
  const svc = service(); svc.spec!.publishNotReadyAddresses = true;
  const p = pod(); p.status!.conditions[0].status = "False";
  const report = diagnose(svc, { pods: [p] });
  assert.equal(report.findings.find((f) => f.id === "no-ready-pods")?.severity, "warning");
  assert(report.findings.some((f) => f.id === "publish-not-ready"));
});

test("Ingress URLs respect TLS host coverage and do not turn patterns into concrete URLs", () => {
  const obj = ingress();
  assert.equal(ingressUrl(obj, "api.example.test", "/api"), "http://api.example.test/api");
  obj.spec!.tls = [{ hosts: ["*.example.test"] }];
  assert.equal(ingressUrl(obj, "api.example.test", "/api"), "https://api.example.test/api");
  assert.equal(ingressUrl(obj, "a.b.example.test"), "http://a.b.example.test/");
  for (const [host, path] of [["*.example.test", "/"], ["*", "/"], ["api.example.test", "/(.*)"], ["evil.test@other.test", "/"], ["api.example.test", "/a\\b"]])
    assert.equal(ingressUrl(obj, host, path), null);
});

test("Only explicit web URLs without embedded credentials can be opened", () => {
  assert.equal(safeWebUrl("https://example.test/api"), "https://example.test/api");
  for (const url of ["javascript:alert(1)", "file:///tmp/a", "kaptan://a", "//example.test", "https://user:pass@example.test", "https://example.test\n.evil", "https://example.test\\evil"])
    assert.equal(safeWebUrl(url), null);
});

test("Network addresses include ExternalName, all external IPs and unready endpoints; IPv6 is unambiguous", () => {
  const svc = service(); svc.spec!.externalName = "db.example.test"; svc.spec!.externalIPs = ["10.0.0.1"];
  svc.status = { loadBalancer: { ingress: [{ ip: "10.0.0.1" }, { hostname: "lb.example.test" }] } };
  assert.deepEqual(serviceExternalAddresses(svc), ["10.0.0.1", "lb.example.test"]);
  assert(addressesOf(svc).includes("db.example.test"));
  const ep = object("Endpoints", "api", { subsets: [{ addresses: [{ ip: "2001:db8::1" }], ports: [{ port: 80 }] },
    { notReadyAddresses: [{ ip: "10.0.0.2" }], ports: [] }] });
  assert.deepEqual(legacyEndpoints(ep), [{ address: "[2001:db8::1]:80/TCP", ready: true }, { address: "10.0.0.2", ready: false }]);
  assert(addressesOf(ep).includes("10.0.0.2"));
  const ing = ingress(); ing.metadata.annotations = { "kubernetes.io/ingress.class": "legacy" };
  assert.equal(ingressClass(ing), "legacy"); ing.spec!.ingressClassName = "modern";
  assert.equal(ingressClass(ing), "modern");
});

test("Port forward choices exclude UDP, deduplicate and include native sidecars", () => {
  const svc = service(); svc.spec!.ports = [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }];
  assert.deepEqual(tcpForwardPorts(svc, "Service"), [53]);
  assert.equal(serviceForwardUnavailable(svc), undefined);
  delete svc.spec!.selector; assert(serviceForwardUnavailable(svc));
  const p = pod(); p.spec = { containers: [{ ports: [{ containerPort: 53, protocol: "UDP" }] }],
    initContainers: [{ restartPolicy: "Always", ports: [{ containerPort: 9090 }] }, { ports: [{ containerPort: 8080 }] }] };
  assert.deepEqual(tcpForwardPorts(p, "Pod"), [9090]);
});
