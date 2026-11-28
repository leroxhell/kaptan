import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject } from "../src/lib/api";
import { podResourceLinks } from "../src/lib/podResourceLinks";

const pod = (spec: Record<string, unknown>): K8sObject => ({ kind: "Pod", metadata: { name: "api-0", namespace: "stage" }, spec });

test("Pod links include PVC, projected resources and every declared use without duplicate resources", () => {
  const result = podResourceLinks(pod({
    volumes: [
      { name: "data", persistentVolumeClaim: { claimName: "data-api" } },
      { name: "credentials", secret: { secretName: "app-settings" } },
      { name: "settings", configMap: { name: "app-settings" } },
      { name: "projection", projected: { sources: [{ secret: { name: "app-settings", optional: true } }, { secret: { name: "app-settings", optional: true } }, { configMap: { name: "app-settings" } }, { serviceAccountToken: { path: "token" } }] } },
    ],
    containers: [{ name: "api", env: [{ name: "PASSWORD", valueFrom: { secretKeyRef: { name: "app-settings", key: "password" } } }], envFrom: [{ configMapRef: { name: "app-settings" } }] }],
  }));
  assert.deepEqual(result.volumes[0].resources.map(({ kind, name }) => ({ kind, name })), [{ kind: "PersistentVolumeClaim", name: "data-api" }]);
  assert.equal(result.volumes[3].resources.length, 2);
  assert.equal(result.secrets.length, 1);
  assert.equal(result.configMaps.length, 1);
  assert.deepEqual(result.secrets[0].usages, ["volume/credentials · secret", "volume/projection · projected/secret · optional", "containers/api · env/PASSWORD"]);
  assert.deepEqual(result.configMaps[0].usages, ["volume/settings · configMap", "volume/projection · projected/configMap", "containers/api · envFrom"]);
});

test("Pod links include init/debug containers, CSI credentials and image pull secrets without reading values", () => {
  const result = podResourceLinks(pod({
    volumes: [{ name: "external", csi: { driver: "example.com", nodePublishSecretRef: { name: "csi-auth" } } }],
    containers: [{ name: "api", env: [{ name: "CONFIG", value: "do-not-interpret-as-secret" }, { name: "HOST", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } }] }],
    initContainers: [{ name: "prepare", envFrom: [{ secretRef: { name: "init-auth", optional: true } }] }],
    ephemeralContainers: [{ name: "debug", env: [{ name: "CONFIG", valueFrom: { configMapKeyRef: { name: "debug-config", key: "config" } } }] }],
    imagePullSecrets: [{ name: "registry-auth" }, { name: "registry-auth" }],
  }));
  assert.deepEqual(result.secrets.map((r) => r.name), ["csi-auth", "init-auth", "registry-auth"]);
  assert.deepEqual(result.configMaps[0].usages, ["ephemeralContainers/debug · env/CONFIG"]);
  assert.doesNotMatch(JSON.stringify(result), /do-not-interpret-as-secret|fieldPath/);
});

test("Pod links tolerate absent fields and do not invent resources from templates or token projections", () => {
  assert.deepEqual(podResourceLinks(pod({})), { volumes: [], secrets: [], configMaps: [] });
  const result = podResourceLinks(pod({
    serviceAccountName: "runner",
    volumes: [{ name: "scratch", ephemeral: { volumeClaimTemplate: { metadata: { name: "not-a-claim-name" } } } }, { name: "api-access", projected: { sources: [{ serviceAccountToken: { path: "token" } }, { secret: { name: "" } }] } }],
    containers: [null, { name: "api", envFrom: [null, { secretRef: {} }, { configMapRef: { name: 123 } }] }], imagePullSecrets: [null],
  }));
  assert.equal(result.volumes.length, 2);
  assert(result.volumes.every((v) => v.resources.length === 0));
  assert.deepEqual(result.secrets, []);
  assert.deepEqual(result.configMaps, []);
});
