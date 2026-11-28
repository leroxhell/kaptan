import type { GvpRef, K8sObject } from "./api";
import { podStatus, type Tone } from "./podstatus";

export const GRAPH_KINDS = [
  "pods",
  "deployments",
  "replicasets",
  "statefulsets",
  "daemonsets",
  "jobs",
  "cronjobs",
  "services",
  "ingresses",
  "pvcs",
  "configmaps",
  "secrets",
  "hpa",
] as const;

export interface GraphNode {
  id: string;
  kind: string;
  name: string;
  ns?: string | null;
  gvp?: GvpRef;
  obj?: K8sObject;
  tone?: Tone;
  focus?: boolean;
  rank: number;
  x: number;
  y: number;
}

export interface GraphEdge {
  from: string;
  to: string;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: number;
}

export const NODE_W = 190;
export const NODE_H = 40;
const COL_GAP = 90;
const ROW_GAP = 14;
const MAX_NODES = 150;

const HELM_NAME = "meta.helm.sh/release-name";
const HELM_NS = "meta.helm.sh/release-namespace";

const RANK: Record<string, number> = {
  HelmRelease: 0,
  Ingress: 0,
  HorizontalPodAutoscaler: 0,
  CronJob: 0,
  Service: 1,
  Deployment: 1,
  StatefulSet: 1,
  DaemonSet: 1,
  ReplicaSet: 2,
  Job: 2,
  Pod: 3,
  PersistentVolumeClaim: 4,
  ConfigMap: 4,
  Secret: 4,
};

function selectorMatches(selector: Record<string, string>, labels: Record<string, string> | undefined): boolean {
  if (!labels) return false;
  for (const [k, v] of Object.entries(selector)) if (labels[k] !== v) return false;
  return true;
}

export function nodeTone(kind: string, obj: K8sObject | undefined): Tone | undefined {
  if (!obj) return undefined;
  const st: any = obj.status ?? {};
  const spec: any = obj.spec ?? {};
  switch (kind) {
    case "Pod":
      return podStatus(obj).tone;
    case "Deployment":
    case "StatefulSet": {
      const want = spec.replicas ?? 0;
      const got = st.readyReplicas ?? 0;
      return want === 0 ? "gray" : got >= want ? "green" : "yellow";
    }
    case "DaemonSet": {
      const want = st.desiredNumberScheduled ?? 0;
      const got = st.numberReady ?? 0;
      return want === 0 ? "gray" : got >= want ? "green" : "yellow";
    }
    case "ReplicaSet": {
      const want = spec.replicas ?? 0;
      const got = st.readyReplicas ?? 0;
      return want === 0 ? "gray" : got >= want ? "green" : "yellow";
    }
    case "Job": {
      const condition = (type: string) => (st.conditions ?? []).some((c: any) => c.type === type && c.status === "True");
      if (condition("Failed")) return "red";
      if (condition("Complete")) return "blue";
      if ((st.active ?? 0) > 0) return "yellow";
      if ((st.failed ?? 0) > 0) return "red";
      return (st.succeeded ?? 0) > 0 ? "blue" : "gray";
    }
    default:
      return undefined;
  }
}

export function buildGraph(
  focusObj: K8sObject,
  focusGvp: GvpRef,
  kindData: Record<string, K8sObject[]>,
  gvps: Record<string, GvpRef>,
  maxNodes = MAX_NODES,
): Graph {
  const focusUid = focusObj.metadata.uid!;

  interface Entry {
    obj: K8sObject;
    gvp: GvpRef;
  }
  const byUid = new Map<string, Entry>();
  const byKindNsName = new Map<string, Entry>();
  const add = (obj: K8sObject, gvp: GvpRef) => {
    const uid = obj.metadata.uid;
    if (!uid) return;
    if (gvp.kind === "Secret" && (obj as any).type === "helm.sh/release.v1" && uid !== focusUid) return;
    if (!byUid.has(uid)) {
      byUid.set(uid, { obj, gvp });
      byKindNsName.set(`${gvp.kind}/${obj.metadata.namespace ?? ""}/${obj.metadata.name}`, { obj, gvp });
    }
  };
  for (const key of Object.keys(kindData)) {
    const gvp = gvps[key];
    if (!gvp) continue;
    for (const o of kindData[key]) add(o, gvp);
  }
  add(focusObj, focusGvp);

  const adj = new Map<string, Set<string>>();
  const edges: GraphEdge[] = [];
  const seenEdge = new Set<string>();
  const helmNodes = new Map<string, { name: string; ns: string }>();
  const link = (from: string, to: string) => {
    if (from === to) return;
    const ek = `${from}→${to}`;
    if (seenEdge.has(ek)) return;
    seenEdge.add(ek);
    edges.push({ from, to });
    if (!adj.has(from)) adj.set(from, new Set());
    if (!adj.has(to)) adj.set(to, new Set());
    adj.get(from)!.add(to);
    adj.get(to)!.add(from);
  };
  const idOf = (uid: string) => `k8s:${uid}`;

  const podsByNs = new Map<string, Entry[]>();
  for (const e of byUid.values()) {
    if (e.gvp.kind === "Pod") {
      const ns = e.obj.metadata.namespace ?? "";
      if (!podsByNs.has(ns)) podsByNs.set(ns, []);
      podsByNs.get(ns)!.push(e);
    }
  }

  for (const [uid, { obj, gvp }] of byUid) {
    const id = idOf(uid);
    const ns = obj.metadata.namespace ?? "";

    for (const ref of (obj.metadata as any).ownerReferences ?? []) {
      if (ref.uid && byUid.has(ref.uid)) link(idOf(ref.uid), id);
    }

    const ann: any = (obj.metadata as any).annotations ?? {};
    const rel = ann[HELM_NAME];
    if (rel) {
      const relNs = ann[HELM_NS] ?? ns;
      const hid = `helm:${relNs}/${rel}`;
      helmNodes.set(hid, { name: rel, ns: relNs });
      link(hid, id);
    }

    if (gvp.kind === "Service") {
      const sel = (obj.spec as any)?.selector;
      if (sel && Object.keys(sel).length) {
        for (const p of podsByNs.get(ns) ?? []) {
          if (selectorMatches(sel, p.obj.metadata.labels)) link(id, idOf(p.obj.metadata.uid!));
        }
      }
    }

    if (gvp.kind === "Ingress") {
      const spec: any = obj.spec ?? {};
      const backends: string[] = [];
      if (spec.defaultBackend?.service?.name) backends.push(spec.defaultBackend.service.name);
      for (const r of spec.rules ?? [])
        for (const p of r.http?.paths ?? []) if (p.backend?.service?.name) backends.push(p.backend.service.name);
      for (const b of backends) {
        const svc = byKindNsName.get(`Service/${ns}/${b}`);
        if (svc) link(id, idOf(svc.obj.metadata.uid!));
      }
    }

    if (gvp.kind === "Pod") {
      for (const v of (obj.spec as any)?.volumes ?? []) {
        const targets: [string, string | undefined][] = [
          ["PersistentVolumeClaim", v.persistentVolumeClaim?.claimName],
          ["ConfigMap", v.configMap?.name],
          ["Secret", v.secret?.secretName],
        ];
        for (const [k, n] of targets) {
          if (!n) continue;
          const t = byKindNsName.get(`${k}/${ns}/${n}`);
          if (t) link(id, idOf(t.obj.metadata.uid!));
        }
      }
    }

    if (gvp.kind === "HorizontalPodAutoscaler") {
      const t = (obj.spec as any)?.scaleTargetRef;
      if (t?.kind && t?.name) {
        const target = byKindNsName.get(`${t.kind}/${ns}/${t.name}`);
        if (target) link(id, idOf(target.obj.metadata.uid!));
      }
    }
  }

  const start = idOf(focusUid);
  const keep = new Set<string>([start]);
  const queue = [start];
  let truncated = 0;
  while (queue.length) {
    const cur = queue.shift()!;
    for (const nb of adj.get(cur) ?? []) {
      if (keep.has(nb)) continue;
      if (keep.size >= maxNodes) {
        truncated++;
        continue;
      }
      keep.add(nb);
      queue.push(nb);
    }
  }

  const nodes: GraphNode[] = [];
  for (const id of keep) {
    if (id.startsWith("helm:")) {
      const h = helmNodes.get(id)!;
      nodes.push({ id, kind: "HelmRelease", name: h.name, ns: h.ns, rank: RANK.HelmRelease, x: 0, y: 0 });
    } else {
      const e = byUid.get(id.slice(4))!;
      nodes.push({
        id,
        kind: e.gvp.kind,
        name: e.obj.metadata.name,
        ns: e.obj.metadata.namespace,
        gvp: e.gvp,
        obj: e.obj,
        tone: nodeTone(e.gvp.kind, e.obj),
        focus: id === start,
        rank: RANK[e.gvp.kind] ?? 1,
        x: 0,
        y: 0,
      });
    }
  }
  const keptEdges = edges.filter((e) => keep.has(e.from) && keep.has(e.to));

  layout(nodes, keptEdges);
  return { nodes, edges: keptEdges, truncated };
}

function layout(nodes: GraphNode[], edges: GraphEdge[]) {
  const ranks = [...new Set(nodes.map((n) => n.rank))].sort((a, b) => a - b);
  const colOf = new Map(ranks.map((r, i) => [r, i]));
  const cols: GraphNode[][] = ranks.map(() => []);
  for (const n of nodes) cols[colOf.get(n.rank)!].push(n);
  for (const c of cols) c.sort((a, b) => `${a.kind}/${a.ns}/${a.name}`.localeCompare(`${b.kind}/${b.ns}/${b.name}`));

  const neighbors = new Map<string, string[]>();
  for (const e of edges) {
    if (!neighbors.has(e.from)) neighbors.set(e.from, []);
    if (!neighbors.has(e.to)) neighbors.set(e.to, []);
    neighbors.get(e.from)!.push(e.to);
    neighbors.get(e.to)!.push(e.from);
  }

  const index = new Map<string, number>();
  const reindex = () => cols.forEach((c) => c.forEach((n, i) => index.set(n.id, i)));
  reindex();

  for (let pass = 0; pass < 4; pass++) {
    const order = pass % 2 === 0 ? cols : [...cols].reverse();
    for (const c of order) {
      const scored = c.map((n) => {
        const nb = (neighbors.get(n.id) ?? []).map((id) => index.get(id)).filter((v): v is number => v !== undefined);
        return { n, s: nb.length ? nb.reduce((a, b) => a + b, 0) / nb.length : index.get(n.id)! };
      });
      scored.sort((a, b) => a.s - b.s);
      c.splice(0, c.length, ...scored.map((x) => x.n));
      reindex();
    }
  }

  const tallest = Math.max(...cols.map((c) => c.length));
  cols.forEach((c, ci) => {
    const offset = ((tallest - c.length) * (NODE_H + ROW_GAP)) / 2;
    c.forEach((n, ri) => {
      n.x = ci * (NODE_W + COL_GAP);
      n.y = offset + ri * (NODE_H + ROW_GAP);
    });
  });
}
