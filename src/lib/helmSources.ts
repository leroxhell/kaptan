import type { HelmChartSource } from "./helm";
import { savePreference } from "./preferences";
import { HELM_SOURCES_KEY, normalizeHelmSources } from "./helmSourceValidation";

export { HELM_SOURCES_KEY, normalizeHelmSources } from "./helmSourceValidation";

export function readHelmSource(ctx: string, ns: string, name: string): HelmChartSource | undefined {
  try { return normalizeHelmSources(JSON.parse(localStorage.getItem(HELM_SOURCES_KEY) ?? "{}"))[JSON.stringify([ctx, ns, name])]; }
  catch { return undefined; }
}

export function rememberHelmSource(ctx: string, ns: string, name: string, source: HelmChartSource): boolean {
  try {
    const current = normalizeHelmSources(JSON.parse(localStorage.getItem(HELM_SOURCES_KEY) ?? "{}"));
    const key = JSON.stringify([ctx, ns, name]);
    delete current[key];
    const safe = normalizeHelmSources({ ...current, [key]: source });
    if (!safe[key]) return false;
    savePreference(HELM_SOURCES_KEY, JSON.stringify(safe));
    return true;
  } catch { return false; }
}
