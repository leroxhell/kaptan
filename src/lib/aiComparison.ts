import { parse } from "yaml";
import type { AiEvidence, AiSource } from "./aiChat";
import { diffText, diffYaml } from "./yamlDiff";

export interface EvidenceRun { sources: AiSource[]; evidence: AiEvidence[] }
export interface EvidencePair { key: string; before?: AiEvidence; after?: AiEvidence; beforeSource?: AiSource; afterSource?: AiSource; state: "same" | "changed" | "new" | "missing" | "replaced" }
function normalized(e: AiEvidence): unknown {
  if (e.kind !== "yaml" || e.truncated) return e.text;
  try {
    const value = parse(e.text, { maxAliasCount: 0 });
    if (value && typeof value === "object" && value.metadata) delete value.metadata.resourceVersion;
    return value;
  } catch { return e.text; }
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function snapshots(run: EvidenceRun) {
  const sources = new Map(run.sources.map((s) => [s.id, s]));
  const result = new Map<string, { evidence: AiEvidence; source: AiSource }>();
  for (const evidence of run.evidence) {
    const source = sources.get(evidence.resource_id);
    if (!source) continue;
    const key = JSON.stringify([source.ctx, source.gvp.group, source.gvp.version, source.gvp.plural, source.gvp.kind, source.ns ?? null, source.name, evidence.kind, evidence.title]);
    result.set(key, { evidence, source });
  }
  return result;
}
export function compareAiEvidence(before: EvidenceRun, after: EvidenceRun): EvidencePair[] {
  const old = snapshots(before); const fresh = snapshots(after);
  return [...new Set([...old.keys(), ...fresh.keys()])].map((key) => {
    const a = old.get(key); const b = fresh.get(key);
    const state = !a ? "new" : !b ? "missing" : a.source.uid !== b.source.uid ? "replaced" : stable(normalized(a.evidence)) === stable(normalized(b.evidence)) ? "same" : "changed";
    return { key, before: a?.evidence, after: b?.evidence, beforeSource: a?.source, afterSource: b?.source, state };
  });
}
export function evidenceDiff(pair: EvidencePair) {
  if (!pair.before || !pair.after || pair.state === "replaced") return null;
  const before = normalized(pair.before); const after = normalized(pair.after);
  return typeof before === "string" && typeof after === "string" ? diffText(before, after) : diffYaml(before, after);
}
