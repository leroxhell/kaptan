import type { HelmChartSource } from "./helm";

export const HELM_SOURCES_KEY = "kaptan.helm.sources.v1";

export function normalizeHelmSources(value: unknown): Record<string, HelmChartSource> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const safe: Record<string, HelmChartSource> = {};
  for (const [key, raw] of Object.entries(value).slice(-100)) {
    try {
      const target: unknown = JSON.parse(key);
      if (!Array.isArray(target) || target.length !== 3 || target.some((p) => typeof p !== "string" || !p || p.length > 1024)) continue;
      if (!raw || typeof raw !== "object" || typeof raw.reference !== "string" || raw.reference.length > 2048) continue;
      const reference = raw.reference;
      const segment = (s: string) => /^(?!\.{1,2}$)[a-zA-Z0-9_.][a-zA-Z0-9_.-]*$/.test(s);
      const safeUrl = (s: string, schemes: string[]) => {
        const url = new URL(s);
        return schemes.includes(url.protocol) && !!url.hostname && !url.username && !url.password && !url.search && !url.hash;
      };
      const repository = typeof raw.repository === "string" ? raw.repository : undefined;
      if (repository) {
        if (repository.length > 2048 || !safeUrl(repository, ["http:", "https:"]) || !segment(reference)) continue;
      } else if (reference.startsWith("oci://")) {
        if (!safeUrl(reference, ["oci:"]) || !new URL(reference).pathname.split("/").slice(1).every(segment)) continue;
      } else if (reference.split("/").length !== 2 || !reference.split("/").every(segment)) continue;
      safe[key] = { reference, ...(repository ? { repository } : {}) };
    } catch {}
  }
  return safe;
}
