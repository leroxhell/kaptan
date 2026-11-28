import { metricSnapshot } from "../lib/metrics";
import { useTick } from "./watch";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { api, type GvpRef } from "../lib/api";
import { evalPath } from "../lib/jsonpath";
import { useApp } from "../store/app";
import type { Col } from "./registry";

const warmed = new Set<string>();

export function prewarmContext(ctx: string) {
  if (!ctx || warmed.has(ctx)) return;
  warmed.add(ctx);
  const { setClusterInfo, setDiscovery } = useApp.getState();
  api
    .ping(ctx)
    .then((r) => setClusterInfo(ctx, { ok: true, error: undefined, version: r.version, credentialWarning: r.credentialWarning }))
    .catch((e) => {
      warmed.delete(ctx);
      setClusterInfo(ctx, { ok: false, error: String(e.message ?? e) });
    });
  api
    .discovery(ctx)
    .then((r) => setDiscovery(ctx, r.resources))
    .catch(() => warmed.delete(ctx));
}

export function useBootstrap() {
  const setContexts = useApp((s) => s.setContexts);
  const setClusterInfo = useApp((s) => s.setClusterInfo);
  const setDiscovery = useApp((s) => s.setDiscovery);
  const active = useApp((s) => s.active);

  useQuery({
    queryKey: ["contexts"],
    queryFn: async () => {
      const r = await api.contexts();
      setContexts(r.contexts);
      const recent = useApp.getState().recentCtxs;
      recent.slice(0, 8).forEach((c) => {
        if (r.contexts.some((x) => x.name === c)) prewarmContext(c);
      });
      return r.contexts;
    },
    refetchInterval: 60_000,
  });

  useEffect(() => {
    let stop = false;
    const retries = new Map<string, ReturnType<typeof setTimeout>>();
    const check = (ctx: string, confirming = false) => {
      clearTimeout(retries.get(ctx));
      retries.delete(ctx);
      if (document.hidden) return;
      api
        .ping(ctx)
        .then((r) => !stop && setClusterInfo(ctx, { ok: true, error: undefined, version: r.version, credentialWarning: r.credentialWarning }))
        .catch((e) => {
          if (stop) return;
          if (!confirming) { retries.set(ctx, setTimeout(() => check(ctx, true), PING_CONFIRM_MS)); return; }
          if (!document.hidden) setClusterInfo(ctx, { ok: false, error: String(e.message ?? e) });
        });
    };
    for (const ctx of active) {
      warmed.add(ctx);
      check(ctx);
      api
        .discovery(ctx)
        .then((r) => !stop && setDiscovery(ctx, r.resources))
        .catch(() => {});
    }
    const t = setInterval(() => active.forEach((ctx) => check(ctx)), 30_000);
    const onVisible = () => { if (!document.hidden) active.forEach((ctx) => check(ctx)); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stop = true;
      clearInterval(t);
      retries.forEach(clearTimeout);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active.join(","), setClusterInfo, setDiscovery]);
}

const PING_CONFIRM_MS = 2_000;

export function usePodMetricsSnapshot(ctxs: string[], namespaces: string[] = []) {
  const tick = useTick(15_000, ctxs.length > 0);
  const scopes = ctxs.flatMap((ctx) => (namespaces.length ? [...new Set(namespaces)].sort() : [undefined]).map((ns) => ({ ctx, ns })));
  const queries = useQueries({ queries: scopes.map(({ ctx, ns }) => ({
    queryKey: ["podmetrics", ctx, ns ?? null], queryFn: () => api.metrics(ctx, "pods", ns), refetchInterval: 15_000, retry: false,
  })) });
  return useMemo(() => metricSnapshot(queries.map((q, i) => ({ ctx: scopes[i].ctx, data: q.data, error: q.error, isPending: q.isPending })), "pods"), [tick, JSON.stringify(scopes), queries.map((q) => `${q.status}/${q.dataUpdatedAt}/${q.errorUpdatedAt}`).join(",")]);
}
export function usePodMetrics(ctxs: string[], namespaces: string[] = []) {
  return usePodMetricsSnapshot(ctxs, namespaces).metrics;
}

const nodeMetricsQuery = (ctx: string) => ({
  queryKey: ["nodemetrics", ctx],
  queryFn: () => api.metrics(ctx, "nodes"),
  refetchInterval: 15_000,
  retry: false,
});

export function useNodeMetricsState(ctxs: string[]): { pending: boolean; failed: boolean } {
  const queries = useQueries({ queries: ctxs.map(nodeMetricsQuery) });
  return {
    pending: queries.some((q) => q.isPending),
    failed: queries.length > 0 && queries.every((q) => q.isError),
  };
}

export function useNodeMetricsSnapshot(ctxs: string[]) {
  const tick = useTick(15_000, ctxs.length > 0);
  const queries = useQueries({ queries: ctxs.map(nodeMetricsQuery) });
  return useMemo(() => metricSnapshot(queries.map((q, i) => ({ ctx: ctxs[i], data: q.data, error: q.error, isPending: q.isPending })), "nodes"), [tick, JSON.stringify(ctxs), queries.map((q) => `${q.status}/${q.dataUpdatedAt}/${q.errorUpdatedAt}`).join(",")]);
}
export function useNodeMetrics(ctxs: string[]) {
  return useNodeMetricsSnapshot(ctxs).metrics;
}

const CRD_GVP: GvpRef = {
  group: "apiextensions.k8s.io",
  version: "v1",
  plural: "customresourcedefinitions",
  kind: "CustomResourceDefinition",
  namespaced: false,
};

export function useCrdColumns(resKey: string): Col[] | undefined {
  const active = useApp((s) => s.active);
  const isCrd = resKey.startsWith("crd:");
  const [group, version, plural] = isCrd ? resKey.slice(4).split("/") : ["", "", ""];

  const { data } = useQuery({
    queryKey: ["crd-def", active[0], group, plural],
    enabled: isCrd && active.length > 0,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: () => api.get(active[0], CRD_GVP, `${plural}.${group}`),
  });

  return useMemo(() => {
    if (!isCrd || !data) return undefined;
    const ver = (data.spec?.versions ?? []).find((v: any) => v.name === version) ?? data.spec?.versions?.[0];
    const cols: Col[] = [];
    for (const pc of ver?.additionalPrinterColumns ?? []) {
      if (pc.priority && pc.priority > 0) continue;
      if (pc.name === "Age") continue;
      cols.push({
        id: `pc-${pc.name}`,
        title: pc.name,
        width: "120px",
        render: (o) => {
          const v = evalPath(o, pc.jsonPath);
          return <span className="text-[var(--text-2)] truncate">{v === undefined || v === null ? "—" : String(v)}</span>;
        },
      });
    }
    return cols;
  }, [data, isCrd, version]);
}

export function useHelmCli() {
  return useQuery({ queryKey: ["helm-cli"], queryFn: api.helmCli, staleTime: Infinity });
}
