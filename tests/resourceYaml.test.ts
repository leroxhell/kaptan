import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject } from "../src/lib/api";
import { removeLiveResourceFields } from "../src/lib/resourceYaml";

test("a copied PVC drops controller binding state so it is not immediately Lost", () => {
  const live = {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: {
      name: "data",
      namespace: "payments",
      uid: "u1",
      resourceVersion: "7",
      annotations: {
        "pv.kubernetes.io/bind-completed": "yes",
        "pv.kubernetes.io/bound-by-controller": "yes",
        "volume.kubernetes.io/selected-node": "node-a",
        "volume.kubernetes.io/storage-provisioner": "ebs.csi.aws.com",
        "volume.beta.kubernetes.io/storage-provisioner": "ebs.csi.aws.com",
        "team.example.com/owner": "payments",
      },
    },
    spec: { accessModes: ["ReadWriteOnce"], volumeName: "pvc-123", resources: { requests: { storage: "1Gi" } } },
  } as unknown as K8sObject;
  const copy = removeLiveResourceFields(live) as any;
  assert.equal(copy.spec.volumeName, undefined);
  assert.deepEqual(copy.metadata.annotations, { "team.example.com/owner": "payments" });
  assert.equal(copy.metadata.uid, undefined);
  assert.equal((live as any).metadata.annotations["pv.kubernetes.io/bind-completed"], "yes");
});

test("non-PVC objects keep pv.kubernetes.io annotations", () => {
  const pv = { apiVersion: "v1", kind: "PersistentVolume", metadata: { name: "pv", annotations: { "pv.kubernetes.io/provisioned-by": "x" } }, spec: {} } as unknown as K8sObject;
  assert.equal((removeLiveResourceFields(pv) as any).metadata.annotations["pv.kubernetes.io/provisioned-by"], "x");
});
