import type { K8sObject } from "./api";

const num = (v: unknown): number | undefined => {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return undefined;
};

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

function pushAll(out: Set<number>, ...vals: unknown[]) {
  for (const v of vals) {
    const n = num(v);
    if (n !== undefined) out.add(n);
  }
}

export function portsOf(o: K8sObject): number[] {
  const out = new Set<number>();
  const spec: any = o.spec ?? {};

  for (const p of arr(spec.ports)) {
    pushAll(out, p?.port, p?.targetPort, p?.nodePort);
  }

  const containerSets: any[][] = [
    arr(spec.containers),
    arr(spec.initContainers),
    arr(spec.template?.spec?.containers),
    arr(spec.jobTemplate?.spec?.template?.spec?.containers),
  ];
  for (const set of containerSets) {
    for (const c of set) {
      for (const p of arr(c?.ports)) pushAll(out, p?.containerPort, p?.hostPort);
    }
  }

  for (const r of arr(spec.rules)) {
    for (const p of arr(r?.http?.paths)) pushAll(out, p?.backend?.service?.port?.number);
  }
  pushAll(out, spec.defaultBackend?.service?.port?.number);

  for (const s of arr((o as any).subsets)) {
    for (const p of arr(s?.ports)) pushAll(out, p?.port);
  }
  for (const p of arr((o as any).ports)) pushAll(out, p?.port);

  return [...out];
}

export function imagesOf(o: K8sObject): string[] {
  const spec: any = o.spec ?? {};
  const sets: any[][] = [
    arr(spec.containers),
    arr(spec.initContainers),
    arr(spec.template?.spec?.containers),
    arr(spec.template?.spec?.initContainers),
    arr(spec.jobTemplate?.spec?.template?.spec?.containers),
  ];
  const out = new Set<string>();
  for (const set of sets) {
    for (const c of set) if (typeof c?.image === "string") out.add(c.image);
  }
  return [...out];
}

export function addressesOf(o: K8sObject): string[] {
  const out = new Set<string>();
  const spec: any = o.spec ?? {};
  const status: any = o.status ?? {};

  const add = (v: unknown) => {
    if (typeof v === "string" && v && v !== "None") out.add(v);
  };

  add(status.podIP);
  add(spec.clusterIP);
  for (const ip of arr(spec.clusterIPs)) add(ip);
  for (const ip of arr(spec.externalIPs)) add(ip);
  add(spec.loadBalancerIP);
  add(spec.externalName);
  for (const ing of arr(status.loadBalancer?.ingress)) {
    add(ing?.ip);
    add(ing?.hostname);
  }
  for (const a of arr(status.addresses)) add(a?.address);
  for (const r of arr(spec.rules)) add(r?.host);
  for (const t of arr(spec.tls)) for (const h of arr(t?.hosts)) add(h);
  for (const s of arr((o as any).subsets)) {
    for (const a of [...(arr(s?.addresses)), ...(arr(s?.notReadyAddresses))]) add(a?.ip);
  }
  for (const ep of arr((o as any).endpoints)) for (const a of arr(ep?.addresses)) add(a);

  return [...out];
}

export function extraSearchText(o: K8sObject): string {
  const spec: any = o.spec ?? {};
  const status: any = o.status ?? {};
  const bits: (string | undefined)[] = [
    ...imagesOf(o),
    ...addressesOf(o),
    ...portsOf(o).map(String),
    spec.type,
    spec.storageClassName,
    spec.volumeName,
    spec.ingressClassName,
    spec.nodeName,
    spec.schedule,
    spec.serviceAccountName,
    spec.scaleTargetRef?.name,
    status.nodeInfo?.kubeletVersion,
    (o as any).type,
    ...Object.keys((o as any).data ?? {}),
    ...Object.keys((o as any).binaryData ?? {}),
  ];
  return bits.filter((b): b is string => typeof b === "string" && b.length > 0).join(" ");
}
