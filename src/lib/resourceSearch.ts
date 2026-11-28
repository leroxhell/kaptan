import type { SearchResource } from "./api";
import { compileSearchPattern } from "./searchPattern";

export function searchWords(query: string): string[] {
  return [...new Set(query.toLowerCase().trim().split(/\s+/).filter(Boolean))];
}

export function matchesSearchWords(words: readonly string[], fields: readonly string[]): boolean {
  const lower = fields.map((field) => field.toLowerCase());
  return words.every((word) => lower.some((field) => field.includes(word)));
}

export interface SearchField { label: string; value: string }
export type SearchMode = "name" | "all";

export function matchingFields(fields: SearchField[], words: readonly string[], pattern?: ReturnType<typeof compileSearchPattern>): SearchField[] {
  if (!words.length || pattern?.error) return [];
  return fields.filter(({ value }) => pattern ? pattern.test(value) : words.some((word) => value.toLowerCase().includes(word)));
}

export function paletteFields(item: SearchResource, cluster: string, mode: SearchMode): SearchField[] {
  const fields = [{ label: "Имя", value: item.name }];
  if (mode === "all") fields.push(
    { label: "Тип", value: item.kind }, { label: "Namespace", value: item.namespace ?? "" },
    { label: "Кластер", value: cluster }, { label: "PV", value: item.pv ?? "" }, { label: "Claim", value: item.claim ?? "" },
  );
  return fields.filter((field) => !!field.value);
}

export function resourceSearch(query: string, regex = false, mode: SearchMode = "all") {
  const words = searchWords(query);
  const phrase = query.trim().toLowerCase();
  const pattern = regex ? compileSearchPattern(query.trim()) : undefined;
  return {
    words,
    error: pattern?.error ?? null,
    ranges: (text: string) => pattern ? pattern.ranges(text) : searchMatchRanges(text, words),
    matches: (item: SearchResource, cluster: string) => matchingFields(paletteFields(item, cluster, mode), words, pattern),
    score(item: SearchResource, cluster: string): number | null {
      if (!words.length) return null;
      const fields = paletteFields(item, cluster, mode).map((field) => field.value);
      if (pattern) {
        if (pattern.error) return null;
        if (pattern.test(item.name)) return 2;
        return fields.some((field) => pattern.test(field)) ? 0 : null;
      }
      const name = item.name.toLowerCase();
      if (!matchesSearchWords(words, fields)) return null;
      if (name === phrase) return 4;
      if (name.startsWith(phrase)) return 3;
      if (words.every((word) => name.includes(word))) return 2;
      return words.some((word) => name.includes(word)) ? 1 : 0;
    },
  };
}

export function searchMatchRanges(text: string, words: readonly string[]): [number, number][] {
  const lower = text.toLowerCase();
  const ranges: [number, number][] = [];
  for (const word of words) {
    if (!word) continue;
    for (let start = lower.indexOf(word); start !== -1; start = lower.indexOf(word, start + 1)) {
      ranges.push([start, start + word.length]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}
