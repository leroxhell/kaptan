import { parseCpu, parseMem } from "./format";
import type { K8sObject } from "./api";

export interface Res {
  cpu: number;
  mem: number;
}

interface Container {
  name?: string;
  restartPolicy?: string;
  resources?: { requests?: { cpu?: string; memory?: string }; limits?: { cpu?: string; memory?: string } };
}

const zero = (): Res => ({ cpu: 0, mem: 0 });
const add = (a: Res, b: Res): Res => ({ cpu: a.cpu + b.cpu, mem: a.mem + b.mem });
const maxOf = (a: Res, b: Res): Res => ({ cpu: Math.max(a.cpu, b.cpu), mem: Math.max(a.mem, b.mem) });

function of(c: Container, which: "requests" | "limits"): Res {
  const q = c.resources?.[which];
  return { cpu: parseCpu(q?.cpu), mem: parseMem(q?.memory) };
}

export function podResources(pod: K8sObject, which: "requests" | "limits" = "requests"): Res {
  const containers: Container[] = pod.spec?.containers ?? [];
  const inits: Container[] = pod.spec?.initContainers ?? [];

  const sidecars = inits.filter((c) => c.restartPolicy === "Always");
  const running = containers.reduce((a, c) => add(a, of(c, which)), zero());
  const sidecarSum = sidecars.reduce((a, c) => add(a, of(c, which)), zero());

  let peak = add(running, sidecarSum);

  let before = zero();
  for (const c of inits) {
    if (c.restartPolicy === "Always") {
      before = add(before, of(c, which));
      continue;
    }
    peak = maxOf(peak, add(before, of(c, which)));
  }
  const podLevel = pod.spec?.resources?.[which];
  if (podLevel?.cpu !== undefined) peak.cpu = parseCpu(podLevel.cpu);
  if (podLevel?.memory !== undefined) peak.mem = parseMem(podLevel.memory);
  const overhead = pod.spec?.overhead;
  if (which === "requests" || peak.cpu > 0) peak.cpu += parseCpu(overhead?.cpu);
  if (which === "requests" || peak.mem > 0) peak.mem += parseMem(overhead?.memory);
  return peak;
}

export function holdsCapacity(pod: K8sObject): boolean {
  const phase = pod.status?.phase;
  if (phase === "Succeeded" || phase === "Failed") return false;
  return !!pod.spec?.nodeName;
}

export function totalRequests(pods: K8sObject[]): Res {
  let t = zero();
  for (const p of pods) {
    if (!holdsCapacity(p)) continue;
    t = add(t, podResources(p, "requests"));
  }
  return t;
}

export function podLimit(pod: K8sObject, resource: "cpu" | "memory"): number | null {
  const podLevel = pod.spec?.resources?.limits?.[resource];
  if (podLevel !== undefined) return resource === "cpu" ? parseCpu(podLevel) : parseMem(podLevel);
  const running: Container[] = [
    ...(pod.spec?.containers ?? []),
    ...(pod.spec?.initContainers ?? []).filter((c: Container) => c.restartPolicy === "Always"),
  ];
  if (!running.length || running.some((c) => c.resources?.limits?.[resource] === undefined)) return null;
  const limits = podResources(pod, "limits");
  return resource === "cpu" ? limits.cpu : limits.mem;
}
