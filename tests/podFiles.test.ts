import assert from "node:assert/strict";
import { test } from "node:test";
import type { K8sObject } from "../src/lib/api";
import {
  HELPER_LABEL, HELPER_MOUNT, browsingPod, downloadName, firstContainer, helperPlan, helperPodFor, helperPodName,
  joinPath, looksLike, parentPath, pickMount, podContainers, podIsRunning, pvcMounts, resolvePath, shortModified,
} from "../src/lib/podFiles";

const claim = { metadata: { name: "data", namespace: "prod", uid: "claim-uid" }, spec: { accessModes: ["ReadWriteOnce"] }, status: { phase: "Bound" } } as unknown as K8sObject;

const web = {
  metadata: { name: "web-1", namespace: "prod", uid: "pod-1" },
  spec: {
    nodeName: "node-a", tolerations: [{ key: "dedicated", operator: "Exists" }],
    volumes: [{ name: "data", claim: "data" }, { name: "token", claim: undefined }],
    containers: [{ name: "app", mounts: [{ volume: "data", path: "/var/data" }] }, { name: "side", mounts: [{ volume: "data", path: "/mnt", readOnly: true }, { volume: "token", path: "/token" }] }],
    initContainers: [{ name: "init", mounts: [{ volume: "data", path: "/scratch", subPath: "tmp" }] }],
  },
  status: { phase: "Running", containerStatuses: [{ name: "app", running: true }, { name: "side", running: false }], initContainerStatuses: [{ name: "init", running: false }] },
} as unknown as K8sObject;

const job = {
  metadata: { name: "migrate-abc", namespace: "prod", uid: "pod-2" },
  spec: { volumes: [{ name: "claim", claim: "data", readOnly: true }], containers: [{ name: "migrate", mounts: [{ volume: "claim", path: "/data" }] }] },
  status: { phase: "Succeeded", containerStatuses: [{ name: "migrate", running: false }] },
} as unknown as K8sObject;

test("a typed path is tidied, and for a volume kept under its mount", () => {
  assert.equal(joinPath("/", "var"), "/var");
  assert.equal(joinPath("/var/log", "app/../x/./"), "/var/log/x");
  assert.equal(parentPath("/var/log/app"), "/var/log");
  assert.equal(parentPath("/var"), "/");
  assert.equal(parentPath("/"), "/");
  assert.equal(resolvePath("/", " //etc/./passwd "), "/etc/passwd");
  assert.equal(resolvePath("/mnt/data", "/mnt/data/../etc"), null, "one step above the mount is the container, not the volume");
  assert.equal(resolvePath("/mnt/data", "mnt/data"), null, "a path that does not start with a slash is not a place");
  assert.equal(resolvePath("/mnt/data", "/mnt/database"), null);
  assert.equal(resolvePath("/mnt/data", "/mnt/data"), "/mnt/data");
});

test("a container that has finished cannot be read, and the first running one is opened first", () => {
  const whole = {
    ...web,
    status: {
      phase: "Running",
      containerStatuses: [{ name: "app", state: { running: { startedAt: "2026-11-24T10:00:00Z" } } }, { name: "side", state: { terminated: { exitCode: 0 } } }],
      initContainerStatuses: [{ name: "init", state: { terminated: { exitCode: 0 } } }],
      ephemeralContainerStatuses: [{ name: "debug", state: { running: { startedAt: "2026-11-24T10:00:00Z" } } }],
    },
  } as unknown as K8sObject & { spec: object };
  const withDebug = { ...whole, spec: { ...(whole.spec as object), ephemeralContainers: [{ name: "debug" }] } } as K8sObject;
  assert.deepEqual(podContainers(withDebug).map(({ name, running }) => [name, running]), [["app", true], ["side", false], ["init", false], ["debug", true]]);
  assert.equal(firstContainer(withDebug), "app");
  assert.equal(podIsRunning(web), true);
  assert.equal(podIsRunning(job), false);
  assert.equal(firstContainer({ ...web, spec: { containers: [{ name: "only" }] }, status: { phase: "Pending" } } as unknown as K8sObject), "only", "nothing runs yet: the first container there is");
  assert.equal(firstContainer({ ...web, spec: {} } as K8sObject), "", "no containers, no name to invent");
});

test("every place the claim is mounted is found, with whether it can be read now", () => {
  const mounts = pvcMounts(claim, [web, job]);
  assert.deepEqual(mounts.map(({ podName, container, path, running, readOnly, subPath }) => [podName, container, path, running, readOnly, subPath ?? null]), [
    ["web-1", "app", "/var/data", true, false, null],
    ["web-1", "side", "/mnt", false, true, null],
    ["web-1", "init", "/scratch", false, false, "tmp"],
    ["migrate-abc", "migrate", "/data", false, true, null],
  ]);
  assert.equal(new Set(mounts.map((mount) => mount.id)).size, 4, "every place has its own name in the list");
  assert.deepEqual(pvcMounts({ ...claim, metadata: { ...claim.metadata, name: "other" } }, [web, job]), []);
});

test("a volume opens through a running mount of the whole of it, unless another one is chosen", () => {
  const mounts = pvcMounts(claim, [web, job]);
  assert.equal(pickMount(mounts, "")?.id, mounts[0].id);
  const chosen = mounts[2];
  assert.equal(pickMount(mounts, chosen.id), chosen);
  const partial = pvcMounts(claim, [{ ...web, status: { phase: "Running", initContainerStatuses: [{ name: "init", running: true }] } } as K8sObject]);
  assert.equal(pickMount(partial, ""), partial.find((mount) => mount.subPath === "tmp"));
  assert.equal(pickMount([], ""), undefined);
});

test("the Pod made for reading is recognised by its label, whoever else mounts the claim", () => {
  const helper = browsingPod(claim, "busybox:1.37", { readOnly: false, node: "node-a" });
  assert.equal(helperPodFor(claim, [web, helper]), helper);
  assert.equal(helperPodFor(claim, [web, job]), undefined);
  assert.equal(helperPodFor(claim, [{ ...helper, metadata: { ...helper.metadata, labels: { [HELPER_LABEL]: "another-claim" } } } as K8sObject]), undefined);
  const running = {
    metadata: { name: (helper.metadata as { name: string }).name, namespace: "prod", uid: "helper-uid", labels: { [HELPER_LABEL]: "claim-uid" } },
    spec: { volumes: [{ name: "data", claim: "data" }], containers: [{ name: "files", mounts: [{ volume: "data", path: HELPER_MOUNT }] }] },
    status: { phase: "Running", containerStatuses: [{ name: "files", running: true }] },
  } as unknown as K8sObject;
  assert.deepEqual(pvcMounts(claim, [web, running]).map((mount) => mount.podName), ["web-1", "web-1", "web-1", running.metadata.name]);
});

test("a reading Pod goes to the Node a ReadWriteOnce volume is attached to, and nowhere else", () => {
  const plan = helperPlan(claim, [web, job]);
  assert.equal(plan.blocked, undefined);
  assert.equal(plan.node, "node-a");
  assert.deepEqual(plan.tolerations, [{ key: "dedicated", operator: "Exists" }]);
  assert.equal(plan.readOnly, false);

  const free = helperPlan({ ...claim, spec: { accessModes: ["ReadWriteMany"] } } as K8sObject, [web, job]);
  assert.equal(free.node, undefined, "a volume many Nodes may attach needs no pinning");
  assert.deepEqual(free.tolerations, []);
});

test("a reading Pod is not made where it cannot work", () => {
  const variant = (spec: object, status?: object) => ({ ...claim, spec: { ...claim.spec, ...spec }, status: status ? { ...claim.status, ...status } : claim.status }) as K8sObject;
  assert.equal(helperPlan(variant({ volumeMode: "Block" }), [web]).blocked, "block");
  assert.equal(helperPlan({ ...claim, metadata: { ...claim.metadata, deletionTimestamp: "2026-11-25T10:00:00Z" } } as K8sObject, [web]).blocked, "gone");
  assert.equal(helperPlan(variant({}, { phase: "Lost" }), [web]).blocked, "gone");
  assert.equal(helperPlan(variant({ accessModes: ["ReadWriteOncePod"] }), [web]).blocked, "single", "one Pod at a time holds such a volume");
  assert.equal(helperPlan(variant({ accessModes: ["ReadWriteOncePod"] }), [job]).blocked, undefined, "a finished Pod no longer holds it");
  assert.equal(helperPlan(variant({ accessModes: ["ReadOnlyMany"] }), [web]).readOnly, true);
});

test("the Pod made for reading holds nothing but the volume and belongs to the claim", () => {
  const pod = browsingPod(claim, "registry.internal/team/tools:1", { readOnly: true, node: "node-b", tolerations: [{ key: "t" }] });
  const spec = pod.spec as any;
  assert.equal(pod.kind, "Pod");
  assert.equal(helperPodName(claim), "pvc-files-claim-uid");
  assert.equal((pod.metadata as any).name, "pvc-files-claim-uid");
  assert.equal((pod.metadata as any).namespace, "prod");
  assert.equal((pod.metadata as any).labels[HELPER_LABEL], "claim-uid");
  assert.deepEqual((pod.metadata as any).ownerReferences, [{ apiVersion: "v1", kind: "PersistentVolumeClaim", name: "data", uid: "claim-uid" }]);
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.restartPolicy, "Never");
  assert.deepEqual(spec.containers, [{
    name: "files", image: "registry.internal/team/tools:1", command: ["sleep", "infinity"],
    resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { cpu: "100m", memory: "128Mi" } },
    securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } },
    volumeMounts: [{ name: "data", mountPath: "/volume", readOnly: true }],
  }]);
  assert.deepEqual(spec.volumes, [{ name: "data", persistentVolumeClaim: { claimName: "data", readOnly: true } }]);
  assert.deepEqual(spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchFields, [{ key: "metadata.name", operator: "In", values: ["node-b"] }]);
  assert.deepEqual(spec.tolerations, [{ key: "t" }]);

  const loose = browsingPod(claim, "busybox", { readOnly: false, tolerations: [] }).spec as any;
  assert.equal(loose.affinity, undefined);
  assert.equal(loose.containers[0].volumeMounts[0].readOnly, false);
});

test("what a listing shows is shortened only where it is safe", () => {
  assert.equal(shortModified("2026-11-24 10:11:39.123456789 +0000"), "2026-11-24 10:11");
  assert.equal(shortModified("Nov 24  2025"), "Nov 24 2025");
  assert.deepEqual([looksLike("app.yaml"), looksLike("server.log"), looksLike("notes.txt"), looksLike("worker-log")], ["code", "log", "file", "log"]);
  assert.equal(downloadName({ name: "dump", isDir: false }), "dump");
  assert.equal(downloadName({ name: "logs", isDir: true }), "logs.tar");
});
