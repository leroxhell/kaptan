import { matchesSearchWords, matchingFields, type SearchField } from "./resourceSearch";
import { compileSearchPattern, type SearchPattern } from "./searchPattern";
import { ownerMatches } from "./podOwner";

export type Op = "~" | "=" | ">" | "<" | ">=" | "<=";

export interface Term {
  key: string;
  op: Op;
  value: string;
  negate: boolean;
}

export interface ParsedQuery {
  free: string[];
  freeRaw: string[];
  freePattern: string;
  pattern?: SearchPattern;
  terms: Term[];
  allFields?: boolean;
}

const KEYS = new Set([
  "name", "text",
  "pv", "class", "reclaim", "expansion",
  "ns",
  "namespace",
  "status",
  "st",
  "type",
  "node",
  "owner",
  "ready",
  "restarts",
  "restart",
  "label",
  "l",
  "ip",
  "port",
  "p",
  "image",
  "img",
]);

export function parseQuery(raw: string, regex = false, allFields = false): ParsedQuery {
  const tokens = [...raw.matchAll(/\S+/g)];
  const terms: Term[] = [];
  const free: string[] = [];
  const freeRaw: string[] = [];
  let freePattern = "";
  let previousFreeEnd = -1;

  for (const token of tokens) {
    const tok = token[0];
    let body = tok;
    let negate = false;
    if ((body.startsWith("-") || body.startsWith("!")) && body.includes(":")) {
      negate = true;
      body = body.slice(1);
    }
    const ci = body.indexOf(":");
    if (ci > 0) {
      const key = body.slice(0, ci).toLowerCase();
      if (KEYS.has(key)) {
        let value = body.slice(ci + 1);
        let op: Op = "~";
        const m = value.match(/^(>=|<=|>|<|=)/);
        if (m) {
          op = m[1] as Op;
          value = value.slice(m[1].length);
        }
        terms.push({ key, op, value, negate });
        continue;
      }
    }
    free.push(tok.toLowerCase());
    freeRaw.push(tok);
    const gap = previousFreeEnd < 0 ? "" : raw.slice(previousFreeEnd, token.index);
    freePattern += (freePattern ? (/^\s*$/.test(gap) ? gap : " ") : "") + tok;
    previousFreeEnd = token.index + tok.length;
  }
  return { free, freeRaw, freePattern, terms, allFields, pattern: regex && freePattern ? compileSearchPattern(freePattern) : undefined };
}

const CANON: Record<string, string> = {
  st: "status",
  namespace: "ns",
  l: "label",
  p: "port",
  img: "image",
  restart: "restarts",
};

export function canonKey(key: string): string {
  return CANON[key] ?? key;
}

function caseSensitive(key: string): boolean {
  return canonKey(key) === "label" || canonKey(key) === "ip";
}

export function serializeTerm(t: Term): string {
  const op = t.op === "~" ? "" : t.op;
  return `${t.negate ? "-" : ""}${canonKey(t.key)}:${op}${t.value}`;
}

export function serializeQuery(pq: ParsedQuery): string {
  return [pq.freePattern, ...pq.terms.map(serializeTerm)].filter(Boolean).join(" ");
}

export function sameTerm(a: Term, b: Term): boolean {
  if (canonKey(a.key) !== canonKey(b.key)) return false;
  if (a.op !== b.op || a.negate !== b.negate) return false;
  return caseSensitive(a.key) ? a.value === b.value : a.value.toLowerCase() === b.value.toLowerCase();
}

export function sameTermIgnoringNegation(a: Term, b: Term): boolean {
  return sameTerm({ ...a, negate: false }, { ...b, negate: false });
}

export function hasTerm(pq: ParsedQuery, t: Term): boolean {
  return pq.terms.some((x) => sameTerm(x, t));
}

function rebuild(raw: string, edit: (terms: Term[]) => Term[]): string {
  const pq = parseQuery(raw);
  return serializeQuery({ ...pq, terms: edit(pq.terms) });
}

export function withTerm(raw: string, t: Term): string {
  return rebuild(raw, (terms) => (terms.some((x) => sameTerm(x, t)) ? terms : [...terms, t]));
}

export function withoutTerm(raw: string, t: Term): string {
  return rebuild(raw, (terms) => terms.filter((x) => !sameTermIgnoringNegation(x, t)));
}

export function toggleTerm(raw: string, t: Term): string {
  return hasTerm(parseQuery(raw), t) ? withoutTerm(raw, t) : withTerm(withoutTerm(raw, t), t);
}

export function setTermValues(raw: string, key: string, negate: boolean, values: string[], op: Op = "~"): string {
  const pq = parseQuery(raw);
  const k = canonKey(key);
  const at = pq.terms.findIndex((t) => canonKey(t.key) === k && t.negate === negate);
  const next = [...pq.terms];
  if (values.length === 0) {
    if (at >= 0) next.splice(at, 1);
  } else {
    const term: Term = { key: k, op, value: values.join("|"), negate };
    if (at >= 0) next[at] = term;
    else next.push(term);
  }
  return serializeQuery({ ...pq, terms: next });
}

export function termValues(pq: ParsedQuery, key: string, negate: boolean): string[] {
  const k = canonKey(key);
  const t = pq.terms.find((x) => canonKey(x.key) === k && x.negate === negate);
  return t ? t.value.split("|").filter(Boolean) : [];
}

export function withoutKey(raw: string, key: string): string {
  const k = canonKey(key);
  return rebuild(raw, (terms) => terms.filter((x) => canonKey(x.key) !== k));
}

export function freeTextOf(raw: string): string {
  return parseQuery(raw).freePattern;
}

export function withFreeText(raw: string, text: string): string {
  const pq = parseQuery(raw);
  const words = text.trim().split(/\s+/).filter(Boolean);
  return serializeQuery({ ...pq, freePattern: text.trim(), freeRaw: words, free: words.map((w) => w.toLowerCase()) });
}

const KEY_LABELS: Record<string, string> = {
  name: "Name",
  text: "Все поля",
  pv: "PV", class: "StorageClass", reclaim: "Reclaim", expansion: "Expansion",
  status: "Status",
  type: "Type",
  ns: "Namespace",
  node: "Node",
  owner: "Controlled By",
  ready: "Ready",
  restarts: "Restarts",
  label: "Label",
  ip: "IP",
  port: "Port",
  image: "Image",
};

export function describeTerm(t: Term): { field: string; rel: string; relLabel: string; value: string } {
  const field = KEY_LABELS[canonKey(t.key)] ?? canonKey(t.key);
  const parts = t.value.split("|").filter(Boolean);
  if (parts.length > 1) {
    return {
      field,
      rel: t.negate ? "is none of" : "is any of",
      relLabel: t.negate ? "— ни одно из" : "— одно из",
      value: `${parts[0]} +${parts.length - 1}`,
    };
  }
  const plain = t.op === "~" || t.op === "=";
  const rel = plain ? (t.negate ? "is not" : "is") : t.negate ? `not ${t.op}` : t.op;
  const relLabel = plain ? (t.negate ? "≠" : "=") : t.negate ? `не ${t.op}` : t.op;
  return { field, rel, relLabel, value: t.value };
}

export function isActive(pq: ParsedQuery): boolean {
  return pq.free.length > 0 || pq.terms.length > 0;
}

export interface RowFields {
  name: string;
  namespace: string;
  labels: Record<string, string>;
  status: string;
  node?: string;
  owner?: string;
  ready?: boolean;
  restarts?: number;
  ip?: string;
  addresses?: string[];
  type?: string;
  ports?: number[];
  images?: string[];
  searchText?: string;
  eventText?: string;
  pv?: string;
  claim?: string;
  class?: string;
  reclaim?: string;
  expansion?: string;
}

function numCompare(a: number, op: Op, b: number): boolean {
  if (Number.isNaN(b)) return false;
  switch (op) {
    case ">":
      return a > b;
    case "<":
      return a < b;
    case ">=":
      return a >= b;
    case "<=":
      return a <= b;
    default:
      return a === b;
  }
}

function matchLabel(labels: Record<string, string>, value: string): boolean {
  const eq = value.indexOf("=");
  if (eq >= 0) {
    const k = value.slice(0, eq);
    const v = value.slice(eq + 1);
    return labels[k] === v;
  }
  return Object.prototype.hasOwnProperty.call(labels, value);
}

export function matchTerm(t: Term, r: RowFields): boolean {
  const vLower = t.value.toLowerCase();

  const strHit = (hay: string | null | undefined): boolean => {
    const alts = vLower.split("|").filter(Boolean);
    if (alts.length === 0) return true;
    if (!hay) return false;
    const h = hay.toLowerCase();
    return alts.some((v) => (t.op === "=" ? h === v : h.includes(v)));
  };

  switch (t.key) {
    case "name": return strHit(r.name);
    case "text": return strHit(`${r.name} ${r.namespace} ${r.pv ?? ""} ${r.claim ?? ""} ${Object.entries(r.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(" ")} ${r.searchText ?? ""}`);
    case "pv": return strHit(r.pv);
    case "class": return strHit(r.class);
    case "reclaim": return strHit(r.reclaim);
    case "expansion": return strHit(r.expansion);
    case "ns":
    case "namespace":
      return strHit(r.namespace);
    case "status":
    case "st":
      return strHit(r.status);
    case "type":
      return strHit(r.type);
    case "node":
      return strHit(r.node);
    case "owner": {
      const alts = t.value.split("|").filter(Boolean);
      if (alts.length === 0) return true;
      return alts.some((value) => ownerMatches(r.owner, value, t.op === "="));
    }
    case "ready":
      return r.ready !== undefined && String(r.ready) === vLower;
    case "restart":
    case "restarts":
      return r.restarts !== undefined && numCompare(r.restarts, t.op, Number(t.value));
    case "label":
    case "l": {
      const alts = t.value.split("|").filter(Boolean);
      if (alts.length === 0) return true;
      return alts.some((alt) => matchLabel(r.labels, alt));
    }
    case "ip":
      return [r.ip, ...(r.addresses ?? [])].some(strHit);
    case "port":
    case "p": {
      const want = Number(t.value);
      if (Number.isNaN(want)) return false;
      return (r.ports ?? []).some((p) => numCompare(p, t.op === "~" ? "=" : t.op, want));
    }
    case "image":
    case "img":
      return (r.images ?? []).some((i) => i.toLowerCase().includes(vLower));
    default:
      return false;
  }
}

export function rowSearchFields(r: RowFields, allFields = false): SearchField[] {
  const fields = [{ label: "Имя", value: r.name }, { label: "PV", value: r.pv !== r.name ? r.pv ?? "" : "" }, { label: "Claim", value: r.claim ?? "" }, { label: "Событие", value: r.eventText ?? "" }];
  if (allFields) fields.push(
    { label: "Namespace", value: r.namespace }, { label: "Статус", value: r.status }, { label: "Node", value: r.node ?? "" },
    { label: "Тип", value: r.type ?? "" }, { label: "StorageClass", value: r.class ?? "" }, { label: "Reclaim", value: r.reclaim ?? "" },
    { label: "Расширение", value: r.expansion ?? "" },
    ...Object.entries(r.labels).map(([key, value]) => ({ label: "Label", value: `${key}=${value}` })),
    ...(r.images ?? []).map((value) => ({ label: "Image", value })),
    ...(r.ports ?? []).map((value) => ({ label: "Port", value: String(value) })),
    ...[r.ip, ...(r.addresses ?? [])].filter((v): v is string => !!v).map((value) => ({ label: "IP", value })),
    { label: "Другие поля", value: r.searchText ?? "" },
  );
  return fields.filter(({ value }) => !!value);
}
export function freeMatchFields(pq: ParsedQuery, r: RowFields): SearchField[] {
  return matchingFields(rowSearchFields(r, pq.allFields), pq.free, pq.pattern);
}
export function matchFree(pq: ParsedQuery, r: RowFields): boolean {
  if (!pq.free.length) return true;
  const fields = rowSearchFields(r, pq.allFields).map(({ value }) => value);
  if (pq.pattern) return !pq.pattern.error && fields.some((field) => pq.pattern!.test(field));
  return matchesSearchWords(pq.free, fields);
}

export function matchQuery(pq: ParsedQuery, r: RowFields): boolean {
  if (!matchFree(pq, r)) return false;
  for (const t of pq.terms) {
    const ok = matchTerm(t, r);
    if (t.negate ? ok : !ok) return false;
  }
  return true;
}
