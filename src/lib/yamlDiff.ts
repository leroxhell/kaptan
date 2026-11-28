import { stringify } from "yaml";

export type DiffLineKind = "same" | "add" | "remove";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  beforeLine?: number;
  afterLine?: number;
}

export interface DiffGap {
  kind: "gap";
  count: number;
}

export interface YamlDiff {
  lines: DiffLine[];
  additions: number;
  deletions: number;
  changed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function orderLike(reference: unknown, value: unknown): unknown {
  if (Array.isArray(value)) {
    const base = Array.isArray(reference) ? reference : [];
    return value.map((item, i) => orderLike(base[i], item));
  }
  if (!isRecord(value)) return value;

  const base = isRecord(reference) ? reference : {};
  const existing = Object.keys(base).filter((key) => Object.hasOwn(value, key));
  const added = Object.keys(value)
    .filter((key) => !Object.hasOwn(base, key))
    .sort();
  return Object.fromEntries([...existing, ...added].map((key) => [key, orderLike(base[key], value[key])]));
}

function yamlLines(reference: unknown, value: unknown): string[] {
  const rendered = stringify(orderLike(reference, value), { indent: 2, indentSeq: true, lineWidth: 0 }).replace(/\n$/, "");
  return rendered ? rendered.split("\n") : [];
}

function numberLines(lines: Omit<DiffLine, "beforeLine" | "afterLine">[]): DiffLine[] {
  let beforeLine = 1;
  let afterLine = 1;
  return lines.map((line) => {
    if (line.kind === "same") {
      const out = { ...line, beforeLine, afterLine };
      beforeLine += 1;
      afterLine += 1;
      return out;
    }
    if (line.kind === "remove") {
      const out = { ...line, beforeLine };
      beforeLine += 1;
      return out;
    }
    const out = { ...line, afterLine };
    afterLine += 1;
    return out;
  });
}

function largeDiff(before: string[], after: string[]): DiffLine[] {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const raw: Omit<DiffLine, "beforeLine" | "afterLine">[] = [];
  before.slice(0, prefix).forEach((text) => raw.push({ kind: "same", text }));
  before.slice(prefix, before.length - suffix).forEach((text) => raw.push({ kind: "remove", text }));
  after.slice(prefix, after.length - suffix).forEach((text) => raw.push({ kind: "add", text }));
  if (suffix) before.slice(before.length - suffix).forEach((text) => raw.push({ kind: "same", text }));
  return numberLines(raw);
}

function lineDiff(before: string[], after: string[]): DiffLine[] {
  if ((before.length + 1) * (after.length + 1) > 4_000_000) return largeDiff(before, after);

  const lcs = Array.from({ length: before.length + 1 }, () => new Uint32Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = before[i] === after[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const raw: Omit<DiffLine, "beforeLine" | "afterLine">[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      raw.push({ kind: "same", text: before[i] });
      i += 1;
      j += 1;
    } else if (j >= after.length || (i < before.length && lcs[i + 1][j] >= lcs[i][j + 1])) {
      raw.push({ kind: "remove", text: before[i] });
      i += 1;
    } else {
      raw.push({ kind: "add", text: after[j] });
      j += 1;
    }
  }
  return numberLines(raw);
}

export function diffYaml(original: unknown, edited: unknown): YamlDiff {
  const lines = lineDiff(yamlLines(original, original), yamlLines(original, edited));
  const additions = lines.filter((line) => line.kind === "add").length;
  const deletions = lines.filter((line) => line.kind === "remove").length;
  return { lines, additions, deletions, changed: additions + deletions > 0 };
}

export function diffText(before: string, after: string): YamlDiff {
  const lines = lineDiff(before.split("\n"), after.split("\n"));
  const additions = lines.filter((line) => line.kind === "add").length;
  const deletions = lines.filter((line) => line.kind === "remove").length;
  return { lines, additions, deletions, changed: additions + deletions > 0 };
}

export function compactDiff(lines: DiffLine[], context = 3): (DiffLine | DiffGap)[] {
  const visible = lines.map((line, i) => {
    if (line.kind !== "same") return true;
    const from = Math.max(0, i - context);
    const to = Math.min(lines.length, i + context + 1);
    return lines.slice(from, to).some((candidate) => candidate.kind !== "same");
  });

  const out: (DiffLine | DiffGap)[] = [];
  let i = 0;
  while (i < lines.length) {
    if (visible[i]) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    const start = i;
    while (i < lines.length && !visible[i]) i += 1;
    out.push({ kind: "gap", count: i - start });
  }
  return out;
}
