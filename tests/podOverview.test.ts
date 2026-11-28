import assert from "node:assert/strict";
import { test } from "node:test";
import { podPorts } from "../src/lib/networking";
import { podLimit } from "../src/lib/requests";
import type { K8sObject } from "../src/lib/api";

const pod = (spec: any): K8sObject => ({ kind: "Pod", metadata: { name: "p", namespace: "ns" }, spec });

test("podPorts lists app and native sidecar ports, skips plain init containers, marks UDP", () => {
  const ports = podPorts(pod({
    initContainers: [
      { name: "migrate", ports: [{ containerPort: 9999 }] },
      { name: "proxy", restartPolicy: "Always", ports: [{ containerPort: 15090, name: "metrics" }] },
    ],
    containers: [{ name: "app", ports: [{ containerPort: 8080, name: "http" }, { containerPort: 53, protocol: "UDP" }, { containerPort: 0 }] }],
  }));
  assert.deepEqual(ports.map((p) => [p.container, p.port, p.protocol, p.forwardable]), [
    ["app", 8080, "TCP", true],
    ["app", 53, "UDP", false],
    ["proxy", 15090, "TCP", true],
  ]);
});

test("podLimit is null when any running container has no limit", () => {
  const limited = pod({ containers: [{ name: "a", resources: { limits: { cpu: "500m", memory: "512Mi" } } }, { name: "b", resources: { limits: { cpu: "250m", memory: "256Mi" } } }] });
  assert.equal(podLimit(limited, "cpu"), 750);
  assert.equal(podLimit(limited, "memory"), 768 * 1024 * 1024);
  const partial = pod({ containers: [{ name: "a", resources: { limits: { cpu: "500m" } } }, { name: "b" }] });
  assert.equal(podLimit(partial, "cpu"), null);
  assert.equal(podLimit(partial, "memory"), null);
  const podLevel = pod({ resources: { limits: { memory: "1Gi" } }, containers: [{ name: "a" }] });
  assert.equal(podLimit(podLevel, "memory"), 1024 ** 3);
});
