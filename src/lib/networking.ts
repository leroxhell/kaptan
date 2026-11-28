import type { K8sObject } from "./api";

export function podBackendReady(pod: K8sObject): boolean {
  return !pod.metadata.deletionTimestamp && pod.status?.phase === "Running" &&
    (pod.status?.conditions ?? []).some((c: any) => c.type === "Ready" && c.status === "True");
}

export interface ServicePort {
  name?: string;
  port: number;
  targetPort?: number | string;
  protocol?: string;
}

export function ingressServicePort(service: K8sObject, wanted: string | number | undefined): ServicePort | undefined {
  return (service.spec?.ports ?? []).find((p: ServicePort) =>
    (p.protocol ?? "TCP") === "TCP" && (typeof wanted === "number" ? p.port === wanted : !!wanted && p.name === wanted));
}

export function serviceSlices(serviceName: string, namespace: string | null, slices: K8sObject[]): K8sObject[] {
  return slices.filter((s) => (s.metadata.namespace ?? null) === namespace &&
    s.metadata.labels?.["kubernetes.io/service-name"] === serviceName);
}

export function endpointCounts(slices: K8sObject[], servicePort?: ServicePort) {
  const endpoints = new Map<string, { ready: boolean; draining: boolean }>();
  for (const slice of slices) {
    const ports: any[] = servicePort ? (slice.ports ?? []).filter((p: any) => {
      if ((p.name ?? "") !== (servicePort.name ?? "") || (p.protocol ?? "TCP") !== (servicePort.protocol ?? "TCP")) return false;
      const target = servicePort.targetPort ?? servicePort.port;
      return p.port == null || (Number.isInteger(p.port) && p.port > 0 &&
        (typeof target === "string" || p.port === target));
    }) : [null];
    for (const ep of slice.endpoints ?? []) for (const address of ep.addresses ?? []) for (const port of ports) {
      const key = JSON.stringify([slice.addressType, address, port?.port ?? null, port?.protocol ?? "TCP"]);
      const state = { ready: ep.conditions?.ready !== false,
        draining: ep.conditions?.terminating === true && ep.conditions?.serving === true };
      const previous = endpoints.get(key);
      endpoints.set(key, previous ? { ready: previous.ready && state.ready, draining: previous.draining && state.draining } : state);
    }
  }
  return { total: endpoints.size, ready: [...endpoints.values()].filter((e) => e.ready).length,
    draining: [...endpoints.values()].filter((e) => e.draining).length };
}

export interface IngressRoute {
  host: string;
  path: string;
  pathType?: string;
  service?: string;
  port?: string | number;
  resource?: { name: string; kind: string; apiGroup?: string };
}

export function ingressBackends(object: K8sObject): IngressRoute[] {
  const routes: IngressRoute[] = [];
  const add = (backend: any, host: string, path: string, pathType?: string) => {
    routes.push({ host, path, pathType, service: backend?.service?.name,
      port: backend?.service?.port?.number ?? backend?.service?.port?.name, resource: backend?.resource });
  };
  for (const rule of object.spec?.rules ?? []) for (const p of rule.http?.paths ?? [])
    add(p.backend, rule.host ?? "*", p.path ?? "/", p.pathType);
  if (object.spec?.defaultBackend) add(object.spec.defaultBackend, "*", "(default)");
  return routes;
}

export function ingressClass(object: K8sObject): string {
  return object.spec?.ingressClassName ?? object.metadata.annotations?.["kubernetes.io/ingress.class"] ?? "";
}

export function ingressUrl(object: K8sObject, host: string, path = "/"): string | null {
  if (!/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(host) || !path.startsWith("/") || /[\s\\?#*()[\]{}|^$]/.test(path)) return null;
  const tls = (object.spec?.tls ?? []).some((t: any) => (t.hosts ?? []).some((h: string) => {
    if (h.toLowerCase() === host.toLowerCase()) return true;
    return h.startsWith("*.") && host.split(".").length === h.split(".").length && host.toLowerCase().endsWith(h.slice(1).toLowerCase());
  }));
  return `${tls ? "https" : "http"}://${host}${path}`;
}

export function serviceExternalAddresses(object: K8sObject): string[] {
  return [...new Set<string>([...(object.spec?.externalIPs ?? []),
    ...(object.status?.loadBalancer?.ingress ?? []).flatMap((i: any) => [i.ip, i.hostname])].filter(Boolean))];
}

export function legacyEndpoints(object: K8sObject): { address: string; ready: boolean }[] {
  return (object.subsets ?? []).flatMap((s: any) =>
    [...(s.addresses ?? []).map((a: any) => ({ ...a, ready: true })),
      ...(s.notReadyAddresses ?? []).map((a: any) => ({ ...a, ready: false }))]
      .flatMap((a: any) => (s.ports?.length ? s.ports : [{}]).map((p: any) => ({
        address: `${p.port && a.ip.includes(":") ? `[${a.ip}]` : a.ip}${p.port ? `:${p.port}/${p.protocol ?? "TCP"}` : ""}`,
        ready: a.ready,
      }))));
}

export function tcpForwardPorts(object: K8sObject, kind: "Pod" | "Service"): number[] {
  const ports = kind === "Service" ? object.spec?.ports ?? [] :
    [...(object.spec?.containers ?? []), ...(object.spec?.initContainers ?? []).filter((c: any) => c.restartPolicy === "Always")]
      .flatMap((c: any) => c.ports ?? []);
  return [...new Set<number>(ports.filter((p: any) => (p.protocol ?? "TCP") === "TCP")
    .map((p: any) => kind === "Service" ? p.port : p.containerPort)
    .filter((p: any) => Number.isInteger(p) && p > 0 && p <= 65535))];
}

export function serviceForwardUnavailable(object: K8sObject): string | undefined {
  if (object.spec?.type === "ExternalName" || !Object.keys(object.spec?.selector ?? {}).length)
    return "Для Port forward нужен Service с selector на Pod";
  if (!tcpForwardPorts(object, "Service").length) return "Port forward поддерживает только TCP-порты";
}

export interface PodPort {
  container: string;
  port: number;
  protocol: string;
  name?: string;
  forwardable: boolean;
}

export function podPorts(pod: K8sObject): PodPort[] {
  const containers = [
    ...(pod.spec?.containers ?? []),
    ...(pod.spec?.initContainers ?? []).filter((c: any) => c.restartPolicy === "Always"),
  ];
  return containers.flatMap((c: any) =>
    (c.ports ?? [])
      .filter((p: any) => Number.isInteger(p.containerPort) && p.containerPort > 0 && p.containerPort <= 65535)
      .map((p: any) => {
        const protocol = p.protocol ?? "TCP";
        return { container: c.name, port: p.containerPort, protocol, name: p.name, forwardable: protocol === "TCP" };
      }),
  );
}
