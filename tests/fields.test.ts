import assert from "node:assert/strict";
import { test } from "node:test";
import { addressesOf, extraSearchText, imagesOf, portsOf } from "../src/lib/fields";
import { selectorFor, selectorString } from "../src/lib/selectors";
import type { K8sObject } from "../src/lib/api";

const cr = {
  apiVersion: "rabbitmq.com/v1beta1",
  kind: "RabbitmqCluster",
  metadata: { name: "rmq", namespace: "mq" },
  spec: {
    tls: { secretName: "rmq-tls", caSecretName: "ca" },
    ports: "5672",
    containers: { main: {} },
    rules: { enabled: true },
    selector: "app=rmq",
  },
  status: { addresses: "10.0.0.1", loadBalancer: { ingress: {} } },
  subsets: {},
} as unknown as K8sObject;

test("tolerates non-array fields instead of throwing", () => {
  assert.deepEqual(addressesOf(cr), []);
  assert.deepEqual(portsOf(cr), []);
  assert.deepEqual(imagesOf(cr), []);
  assert.doesNotThrow(() => extraSearchText(cr));
});

test("ignores selectors that are not label maps", () => {
  assert.equal(selectorFor(cr), undefined);
  assert.equal(selectorString(selectorFor(cr)), null);
  const list = { ...cr, spec: { selector: ["a"] } } as unknown as K8sObject;
  assert.equal(selectorFor(list), undefined);
});

test("still reads ingress TLS hosts", () => {
  const ing = { metadata: { name: "i" }, spec: { tls: [{ hosts: ["a.example.com"] }] } } as unknown as K8sObject;
  assert.deepEqual(addressesOf(ing), ["a.example.com"]);
});
