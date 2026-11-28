export function evalPath(obj: unknown, path?: string): unknown {
  if (!path) return undefined;
  let p = path.trim();
  if (p.startsWith("{")) p = p.slice(1, -1);
  if (p.startsWith("$")) p = p.slice(1);
  const parts = p
    .split(/[.[\]]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  let cur: any = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (/^\d+$/.test(part)) cur = cur[Number(part)];
    else if (part.startsWith("'") || part.startsWith('"')) cur = cur[part.slice(1, -1)];
    else cur = cur[part];
  }
  if (typeof cur === "object" && cur !== null) return JSON.stringify(cur);
  return cur;
}
