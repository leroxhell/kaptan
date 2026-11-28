import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api, type GvpRef, type K8sObject } from "../lib/api";
import { canonKey, matchTerm, type ParsedQuery, type RowFields } from "../lib/query";
import { matchesSearchWords } from "../lib/resourceSearch";

const NAME_ONLY_KEYS = new Set(["name", "ns", "label"]);

export type EarlyObject = K8sObject & { __early: true };
export const isEarly = (o: K8sObject): o is EarlyObject => (o as EarlyObject).__early === true;

export function nameOnlyFields(o: K8sObject): RowFields {
  return { name: o.metadata.name, namespace: o.metadata.namespace ?? "", labels: o.metadata.labels ?? {}, status: "" };
}

export function searchableByName(query: ParsedQuery): boolean {
  return query.free.length > 0 && query.terms.every((term) => NAME_ONLY_KEYS.has(canonKey(term.key)));
}

export function plural(n: number, one: string, few: string, many: string): string {
  const tens = n % 10;
  const hundreds = n % 100;
  return `${n} ${tens === 1 && hundreds !== 11 ? one : tens >= 2 && tens <= 4 && (hundreds < 12 || hundreds > 14) ? few : many}`;
}

export function matchByName(query: ParsedQuery, o: K8sObject): boolean {
  const fields = nameOnlyFields(o);
  const named = query.pattern ? !query.pattern.error && query.pattern.test(fields.name) : matchesSearchWords(query.free, [fields.name]);
  if (!named) return false;
  for (const term of query.terms) {
    const ok = matchTerm(term, fields);
    if (term.negate ? ok : !ok) return false;
  }
  return true;
}

export interface NameScope {
  ctx: string;
  ns?: string;
  ready: boolean;
}

export interface EarlySearch {
  active: boolean;
  rows: EarlyObject[];
  checking: boolean;
  failed: string[];
  read: number;
}

const EMPTY: EarlySearch = { active: false, rows: [], checking: false, failed: [], read: 0 };
const NAMES = ["name-index"] as const;
const EXACT = ["name-exact"] as const;

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

export function useEarlySearch(scopes: NameScope[], g: GvpRef, query: ParsedQuery, enabled: boolean): EarlySearch {
  const queryClient = useQueryClient();
  const pending = scopes.filter((scope) => !scope.ready);
  const scopeKey = pending.map(({ ctx, ns }) => `${ctx}/${ns ?? ""}`).join("|");
  const active = enabled && pending.length > 0 && searchableByName(query);
  const typed = !query.pattern && query.freeRaw.length === 1 ? query.freeRaw[0] : undefined;
  const exactName = useDebounced(typed, 250);

  const names = useQueries({
    queries: pending.map(({ ctx, ns }) => {
      const key = [...NAMES, ctx, g, ns] as const;
      return {
        queryKey: key,
        queryFn: async ({ signal }: { signal: AbortSignal }) => {
          let items: K8sObject[] = [];
          await api.listNames(ctx, g, { ns, signal }, (page) => {
            items = items.concat(page);
            queryClient.setQueryData(key, { items, complete: false });
          });
          return { items, complete: true };
        },
        enabled: active,
        staleTime: 30_000,
        gcTime: 60_000,
        retry: 1,
      };
    }),
  });
  const exact = useQueries({
    queries: pending.map(({ ctx, ns }) => ({
      queryKey: [...EXACT, ctx, g, ns, exactName ?? ""] as const,
      queryFn: ({ signal }: { signal: AbortSignal }) => api.list(ctx, g, { view: "metadata", ns, fields: `metadata.name=${exactName}`, signal }),
      enabled: active && !!exactName,
      staleTime: 10_000,
      gcTime: 60_000,
      retry: false,
    })),
  });

  const signature = [
    active ? "on" : "off", scopeKey, exactName ?? "",
    names.map((r) => `${r.status}:${r.dataUpdatedAt}:${r.data?.complete ? "c" : ""}:${r.data?.items.length ?? -1}`).join(","),
    exact.map((r) => `${r.status}:${r.dataUpdatedAt}:${r.data?.items.length ?? -1}`).join(","),
  ].join(";");

  const early = useMemo(() => {
    if (!active) return EMPTY;
    const rows = new Map<string, EarlyObject>();
    const add = (result: (typeof exact)[number], ctx: string) => {
      for (const o of result.data?.items ?? []) {
        const key = `${ctx}/${o.metadata.uid}`;
        if (!rows.has(key)) rows.set(key, { ...o, __ctx: ctx, __early: true } as EarlyObject);
      }
    };
    exact.forEach((result, index) => add(result, pending[index].ctx));
    names.forEach((result, index) => add(result, pending[index].ctx));
    return {
      active: true,
      rows: [...rows.values()],
      checking: names.some((result) => !result.isError && !result.data?.complete),
      failed: names.flatMap((result, index) => (result.isError ? [pending[index].ctx] : [])),
      read: names.reduce((sum, result) => sum + (result.data?.items.length ?? 0), 0),
    };
  }, [signature]);

  useEffect(() => {
    const live = new Set(pending.map(({ ctx, ns }) => JSON.stringify([...NAMES, ctx, g, ns])));
    void queryClient.cancelQueries({ queryKey: NAMES, predicate: (query) => !live.has(JSON.stringify(query.queryKey)) });
    if (!active) void queryClient.cancelQueries({ queryKey: EXACT });
  }, [active, scopeKey, queryClient]);

  return early;
}
