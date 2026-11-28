import type { K8sObject } from "../lib/api";
import { canonKey, matchFree, matchTerm, type ParsedQuery, type RowFields, type Term } from "../lib/query";
import { toneForStatus, type Tone } from "../lib/podstatus";
import type { ResDef } from "./registry";

export type FacetId = "class" | "reclaim" | "expansion" | "status" | "type" | "ns" | "node" | "owner" | "ready" | "restarts" | "label" | "image";

export interface FacetOption {
  id: string;
  label: string;
  count?: number;
  tone?: Tone;
  usable: boolean;
  title?: string;
  value?: string;
  token?: string;
  term?: Term;
}

export interface Facet {
  id: FacetId;
  key: string;
  title: string;
  mode: "values" | "terms" | "namespaces";
  options: FacetOption[];
  hidden: number;
  drill?: boolean;
}

export interface Preset {
  id: string;
  label: string;
  term: Term;
  count?: number;
}

export interface FacetResult {
  facets: Facet[];
  presets: Preset[];
  capped: boolean;
}

const FACET_SCAN_CAP = 20_000;
const TOP = 6;
const LABEL_CAP = 2000;

export function facetToken(
  value: string,
  all: string[],
  allLower: string[] = all.map((v) => v.toLowerCase()),
): { token: string; usable: boolean } {
  const overMatches = (probe: string) => {
    const p = probe.toLowerCase();
    for (let i = 0; i < all.length; i++) {
      if (all[i] !== value && allLower[i].includes(p)) return true;
    }
    return false;
  };

  if (!/\s/.test(value)) return { token: overMatches(value) ? `=${value}` : value, usable: true };

  const first = value.split(/\s+/)[0];
  return { token: first, usable: first.length > 0 && !overMatches(first) };
}

export function stripEq(token: string): string {
  return token.startsWith("=") ? token.slice(1) : token;
}

export function imageRepo(img: string): string {
  let s = img;
  const at = s.indexOf("@");
  if (at >= 0) s = s.slice(0, at);
  const colon = s.lastIndexOf(":");
  if (colon > 0 && !s.slice(colon + 1).includes("/")) s = s.slice(0, colon);
  return s;
}

const LABEL_DENY = new Set([
  "pod-template-hash",
  "controller-revision-hash",
  "pod-template-generation",
  "controller-uid",
  "batch.kubernetes.io/controller-uid",
  "job-name",
  "batch.kubernetes.io/job-name",
  "statefulset.kubernetes.io/pod-name",
  "apps.kubernetes.io/pod-index",
]);

const t = (key: string, value: string, negate = false, op: Term["op"] = "~"): Term => ({ key, op, value, negate });

const PRESETS: Record<string, Preset[]> = {
  Pod: [
    { id: "not-running", label: "Не Running", term: t("status", "Running", true) },
    { id: "not-ready", label: "Не Ready", term: t("ready", "false") },
    { id: "crashloop", label: "CrashLoopBackOff", term: t("status", "CrashLoopBackOff") },
    { id: "restarts", label: "Есть перезапуски", term: t("restarts", "0", false, ">") },
    { id: "pending", label: "Pending", term: t("status", "Pending") },
  ],
  Deployment: [
    { id: "not-available", label: "Не Available", term: t("status", "Available", true) },
    { id: "progressing", label: "Progressing", term: t("status", "Progressing") },
    { id: "scaled-zero", label: "Scale до 0", term: t("status", "Scaled") },
    { id: "paused", label: "Paused", term: t("status", "Paused") },
  ],
  Job: [
    { id: "failed", label: "Failed", term: t("status", "Failed") },
    { id: "incomplete", label: "Не завершены", term: t("status", "Complete", true) },
    { id: "running", label: "Running", term: t("status", "Running") },
  ],
  Node: [
    { id: "not-ready", label: "Не Ready", term: t("status", "NotReady") },
    { id: "cordoned", label: "Cordon", term: t("status", "SchedulingDisabled") },
  ],
  PersistentVolumeClaim: [
    { id: "lost", label: "Lost", term: t("status", "Lost") },
    { id: "terminating", label: "Terminating", term: t("status", "Terminating") },
    { id: "expanding", label: "Расширяются", term: t("expansion", "—", true) },
    { id: "not-bound", label: "Не Bound", term: t("status", "Bound", true) },
    { id: "pending", label: "Pending", term: t("status", "Pending") },
  ],
  PersistentVolume: [
    { id: "terminating", label: "Terminating", term: t("status", "Terminating") },
    { id: "not-bound", label: "Не Bound", term: t("status", "Bound", true) },
    { id: "released", label: "Released", term: t("status", "Released") },
  ],
  Namespace: [{ id: "terminating", label: "Terminating", term: t("status", "Terminating") }],
  Event: [{ id: "warnings", label: "Только Warning", term: t("type", "Warning") }],
};

const READY_TERMS: { id: string; label: string; term: Term }[] = [
  { id: "ready", label: "Ready", term: t("ready", "true") },
  { id: "not-ready", label: "Не Ready", term: t("ready", "false") },
];

const RESTART_TERMS: { id: string; label: string; term: Term }[] = [
  { id: "any-restarts", label: "Были перезапуски", term: t("restarts", "0", false, ">") },
  { id: "many-restarts", label: "Перезапусков >5", term: t("restarts", "5", false, ">") },
];

export function termHolds(term: Term, r: RowFields): boolean {
  const ok = matchTerm(term, r);
  return term.negate ? !ok : ok;
}

export function inapplicableKeys(items: K8sObject[], rowFieldsOf: (o: K8sObject) => RowFields): Set<string> {
  const out = new Set<string>();
  const n = Math.min(items.length, 200);
  if (n === 0) return out;

  const seen = { status: false, type: false, node: false, ready: false, restarts: false, ip: false, image: false };
  for (let i = 0; i < n; i++) {
    const f = rowFieldsOf(items[i]);
    if (f.status) seen.status = true;
    if (f.type) seen.type = true;
    if (f.node) seen.node = true;
    if (f.ready !== undefined) seen.ready = true;
    if (f.restarts !== undefined) seen.restarts = true;
    if (f.ip || f.addresses?.length) seen.ip = true;
    if (f.images?.length) seen.image = true;
  }
  for (const [k, v] of Object.entries(seen)) if (!v) out.add(k);
  return out;
}

function facetIdOfKey(key: string): FacetId | null {
  const k = canonKey(key);
  switch (k) {
    case "class": return "class";
    case "reclaim": return "reclaim";
    case "expansion": return "expansion";
    case "status":
      return "status";
    case "type":
      return "type";
    case "ns":
      return "ns";
    case "node":
      return "node";
    case "owner":
      return "owner";
    case "ready":
      return "ready";
    case "restarts":
      return "restarts";
    case "label":
      return "label";
    case "image":
      return "image";
    default:
      return null;
  }
}

const TONE_RANK: Record<Tone, number> = { red: 0, yellow: 1, gray: 2, blue: 3, green: 4 };

type Tally = Map<string, number>;

export function buildFacets(
  items: K8sObject[],
  res: ResDef,
  pq: ParsedQuery,
  rowFieldsOf: (o: K8sObject) => RowFields,
  opts: { selectedNamespaces: string[]; allNamespaces: string[] },
): FacetResult {
  const tallies: Record<string, Tally> = {
    class: new Map(), reclaim: new Map(), expansion: new Map(),
    status: new Map(),
    type: new Map(),
    ns: new Map(),
    node: new Map(),
    owner: new Map(),
    label: new Map(),
    image: new Map(),
  };
  const termCounts = new Map<string, number>();
  const presets = PRESETS[res.gvp.kind] ?? [];

  let hasStatus = false;
  let hasType = false;
  let hasNode = false;
  let hasReady = false;
  let hasRestarts = false;
  let hasLabels = false;
  let hasImages = false;

  const scan = Math.min(items.length, FACET_SCAN_CAP);
  const capped = items.length > FACET_SCAN_CAP;

  const bump = (m: Tally, v: string) => m.set(v, (m.get(v) ?? 0) + 1);

  for (let i = 0; i < scan; i++) {
    const f = rowFieldsOf(items[i]);

    if (f.status) hasStatus = true;
    if (f.type) hasType = true;
    if (f.node) hasNode = true;
    if (f.ready !== undefined) hasReady = true;
    if (f.restarts !== undefined) hasRestarts = true;
    if (f.images?.length) hasImages = true;
    if (Object.keys(f.labels).length) hasLabels = true;

    if (!matchFree(pq, f)) continue;

    let fails = 0;
    let failedFacet: FacetId | null = null;
    let failedUnfaceted = false;
    for (const term of pq.terms) {
      if (!termHolds(term, f)) {
        fails++;
        if (fails > 1) break;
        const fid = facetIdOfKey(term.key);
        if (fid) failedFacet = fid;
        else failedUnfaceted = true;
      }
    }
    if (fails > 1 || failedUnfaceted) continue;
    const only: FacetId | null = fails === 1 ? failedFacet : null;

    const open = (id: FacetId) => only === null || only === id;

    for (const key of ["class", "reclaim", "expansion"] as const) if (open(key) && f[key]) bump(tallies[key], f[key]!);
    if (open("status") && f.status) bump(tallies.status, f.status);
    if (open("type") && f.type) bump(tallies.type, f.type);
    if (open("ns") && f.namespace) bump(tallies.ns, f.namespace);
    if (open("node") && f.node) bump(tallies.node, f.node);
    if (open("owner") && res.gvp.kind === "Pod") bump(tallies.owner, f.owner ? f.owner.slice(0, f.owner.indexOf("/")) : "none");
    if (open("image")) for (const img of f.images ?? []) bump(tallies.image, imageRepo(img));
    if (open("label") && tallies.label.size < LABEL_CAP) {
      for (const [k, v] of Object.entries(f.labels)) {
        if (LABEL_DENY.has(k)) continue;
        bump(tallies.label, `${k}=${v}`);
      }
    }

    if (open("ready")) for (const o of READY_TERMS) if (termHolds(o.term, f)) bump(termCounts, o.id);
    if (open("restarts")) for (const o of RESTART_TERMS) if (termHolds(o.term, f)) bump(termCounts, o.id);
    for (const p of presets) {
      const fid = facetIdOfKey(p.term.key);
      if ((only === null || only === fid) && termHolds(p.term, f)) bump(termCounts, `preset:${p.id}`);
    }
  }

  const facets: Facet[] = [];

  const valueFacet = (
    id: FacetId,
    key: string,
    title: string,
    tally: Tally,
    order: (a: [string, number], b: [string, number]) => number,
    labelOf: (v: string) => string = (v) => v,
    toneOf?: (v: string) => Tone,
  ): Facet => {
    const all = [...tally.keys()];
    const allLower = all.map((v) => v.toLowerCase());
    const entries = [...tally.entries()].sort(order);
    const options: FacetOption[] = entries.map(([value, count]) => {
      const { token, usable } = facetToken(value, all, allLower);
      return {
        id: value,
        label: labelOf(value),
        value,
        token,
        count,
        usable,
        tone: toneOf?.(value),
        title: usable ? value : `«${value}» нельзя записать как токен фильтра.`,
      };
    });
    return { id, key, title, mode: "values", options, hidden: Math.max(0, options.length - TOP) };
  };

  const byCountThenName = (a: [string, number], b: [string, number]) =>
    b[1] - a[1] || a[0].localeCompare(b[0]);

  for (const key of ["class", "reclaim", "expansion"] as const) if (tallies[key].size) facets.push(valueFacet(key, key, key === "class" ? "StorageClass" : key === "reclaim" ? "Reclaim policy" : "Expansion", tallies[key], byCountThenName));
  if (hasStatus && tallies.status.size) {
    facets.push(
      valueFacet(
        "status",
        "status",
        "Status",
        tallies.status,
        (a, b) =>
          TONE_RANK[toneForStatus(a[0])] - TONE_RANK[toneForStatus(b[0])] || byCountThenName(a, b),
        undefined,
        (v) => toneForStatus(v),
      ),
    );
  }
  if (hasType && tallies.type.size) {
    facets.push(valueFacet("type", "type", "Type", tallies.type, byCountThenName));
  }

  if (res.gvp.namespaced) {
    const sel = new Set(opts.selectedNamespaces);
    const names = new Set<string>([...tallies.ns.keys(), ...opts.allNamespaces, ...sel]);
    const options: FacetOption[] = [...names]
      .map((n) => ({
        id: n,
        label: n,
        value: n,
        count: sel.size > 0 && !sel.has(n) ? undefined : (tallies.ns.get(n) ?? 0),
        usable: true,
      }))
      .sort((a, b) => (b.count ?? -1) - (a.count ?? -1) || a.label.localeCompare(b.label));
    facets.push({
      id: "ns",
      key: "",
      title: "Namespace",
      mode: "namespaces",
      options,
      hidden: Math.max(0, options.length - TOP),
    });
  }

  if (hasReady) {
    facets.push({
      id: "ready",
      key: "ready",
      title: "Ready",
      mode: "terms",
      options: READY_TERMS.map((o) => ({ ...o, count: termCounts.get(o.id) ?? 0, usable: true })),
      hidden: 0,
    });
  }
  if (hasRestarts) {
    facets.push({
      id: "restarts",
      key: "restarts",
      title: "Restarts",
      mode: "terms",
      options: RESTART_TERMS.map((o) => ({ ...o, count: termCounts.get(o.id) ?? 0, usable: true })),
      hidden: 0,
    });
  }
  if (tallies.owner.size) {
    facets.push(valueFacet("owner", "owner", "Controlled By", tallies.owner, byCountThenName, (v) => (v === "none" ? "Без контроллера" : v)));
  }
  if (hasNode && tallies.node.size) {
    facets.push(valueFacet("node", "node", "Node", tallies.node, byCountThenName));
  }
  if (hasImages && tallies.image.size) {
    facets.push(
      valueFacet("image", "image", "Image", tallies.image, byCountThenName, (v) => v.split("/").pop() || v),
    );
  }
  if (hasLabels && tallies.label.size) {
    facets.push(labelFacet(tallies.label, scan));
  }

  return {
    facets,
    presets: presets.map((p) => ({ ...p, count: termCounts.get(`preset:${p.id}`) ?? 0 })),
    capped,
  };
}

function labelFacet(tally: Tally, rowCount: number): Facet {
  const byKey = new Map<string, Map<string, number>>();
  for (const [pair, count] of tally) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const k = pair.slice(0, eq);
    const v = pair.slice(eq + 1);
    if (/\s/.test(k) || /\s/.test(v)) continue;
    let m = byKey.get(k);
    if (!m) byKey.set(k, (m = new Map()));
    m.set(v, count);
  }

  const keys = [...byKey.entries()].filter(([, values]) => {
    if (values.size > 20) return false;
    if (values.size === 1 && [...values.values()][0] >= rowCount) return false;
    return true;
  });

  const options: FacetOption[] = keys
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .map(([k, values]) => ({
      id: k,
      label: k,
      value: k,
      token: k,
      count: [...values.values()].reduce((s, n) => s + n, 0),
      usable: true,
      title: `Есть label «${k}»`,
    }));

  return {
    id: "label",
    key: "label",
    title: "Label",
    mode: "values",
    options,
    hidden: Math.max(0, options.length - TOP),
    drill: true,
  };
}

export function labelValuesOf(
  items: K8sObject[],
  rowFieldsOf: (o: K8sObject) => RowFields,
  key: string,
): FacetOption[] {
  const tally: Tally = new Map();
  const scan = Math.min(items.length, FACET_SCAN_CAP);
  for (let i = 0; i < scan; i++) {
    const v = rowFieldsOf(items[i]).labels[key];
    if (v !== undefined && !/\s/.test(v)) tally.set(v, (tally.get(v) ?? 0) + 1);
  }
  return [...tally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([v, count]) => ({
      id: `${key}=${v}`,
      label: v,
      value: `${key}=${v}`,
      token: `${key}=${v}`,
      count,
      usable: true,
    }));
}
