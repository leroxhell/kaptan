import { http } from "./api";

export interface HelmChartSource {
  reference: string;
  repository?: string;
}

export interface HelmPreviewRequest {
  ns: string;
  name: string;
  expected_revision: number;
  values_yaml: string;
  source: HelmChartSource;
  timeout_seconds: number;
}

export interface HelmChange {
  api_version: string;
  kind: string;
  namespace: string;
  name: string;
  action: "create" | "update" | "delete";
  before: string;
  after: string;
  pod_template_changed: boolean;
  hook: boolean;
}

export interface HelmUpgradePreview {
  id: string;
  ctx: string;
  ns: string;
  name: string;
  revision: number;
  chart: string;
  chart_version: string;
  source: HelmChartSource;
  timeout_seconds: number;
  expires_at: string;
  values_before: string;
  values_after: string;
  changes: HelmChange[];
  warnings: string[];
}

export interface HelmUpgradeStatus {
  id: string;
  ctx: string;
  ns: string;
  name: string;
  phase: "checking" | "running" | "complete" | "failed" | "uncertain";
  message: string;
  revision?: number | null;
  release_status?: string | null;
  started_at: string;
  finished_at?: string | null;
  resource_manifest?: string;
  hooks?: { name: string; manifest: string }[];
}

export interface HelmReleaseValues {
  ctx: string;
  ns: string;
  name: string;
  revision: number;
  values_yaml: string;
  computed_yaml: string;
}

export const helmApi = {
  values: (ctx: string, ns: string, name: string, revision: number, signal: AbortSignal) => {
    const query = new URLSearchParams({ ns, name, revision: String(revision) });
    return http<HelmReleaseValues>(`/api/ctx/${encodeURIComponent(ctx)}/helm/values?${query}`, { signal }, 50_000);
  },
  preview: (ctx: string, body: HelmPreviewRequest, signal?: AbortSignal) =>
    http<HelmUpgradePreview>(`/api/ctx/${encodeURIComponent(ctx)}/helm/upgrade/preview`, { method: "POST", body: JSON.stringify(body), signal }),
  start: (ctx: string, previewId: string) =>
    http<HelmUpgradeStatus>(`/api/ctx/${encodeURIComponent(ctx)}/helm/upgrade`, { method: "POST", body: JSON.stringify({ preview_id: previewId }), signal: AbortSignal.timeout(30_000) }),
  status: (id: string) => http<HelmUpgradeStatus>(`/api/helm/upgrades/${encodeURIComponent(id)}`),
  operations: () => http<{ operations: HelmUpgradeStatus[] }>("/api/helm/upgrades"),
};

export function helmOperationActive(status: HelmUpgradeStatus | undefined): boolean {
  return status?.phase === "checking" || status?.phase === "running";
}

export const helmDetailKey = (ctx: string, ns: string, name: string, revision?: number, storageKey?: string) =>
  ["helm-detail", ctx, ns, name, revision ?? "latest", storageKey ?? ""] as const;
