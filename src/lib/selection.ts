export function toggleAllShown(prev: Set<string>, filteredKeys: string[]): Set<string> {
  const anyShown = filteredKeys.some((k) => prev.has(k));
  const next = new Set(prev);
  for (const k of filteredKeys) {
    if (anyShown) next.delete(k);
    else next.add(k);
  }
  return next;
}

export function toggleRow(
  prev: Set<string>,
  filteredKeys: string[],
  idx: number,
  lastIdx: number | null,
  shift: boolean,
): Set<string> {
  const key = filteredKeys[idx];
  const next = new Set(prev);
  if (shift && lastIdx !== null) {
    const [a, b] = idx < lastIdx ? [idx, lastIdx] : [lastIdx, idx];
    const select = !prev.has(key);
    for (let i = a; i <= b; i++) {
      const k = filteredKeys[i];
      if (select) next.add(k);
      else next.delete(k);
    }
  } else if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  return next;
}

export function pruneSelection(prev: Set<string>, validKeys: Iterable<string>): Set<string> {
  if (prev.size === 0) return prev;
  const valid = validKeys instanceof Set ? validKeys : new Set(validKeys);
  const next = new Set<string>();
  for (const k of prev) if (valid.has(k)) next.add(k);
  return next;
}

export function resolveSelected<T>(checked: Set<string>, byKey: Map<string, T>): T[] {
  const out: T[] = [];
  for (const k of checked) {
    const o = byKey.get(k);
    if (o !== undefined) out.push(o);
  }
  return out;
}
