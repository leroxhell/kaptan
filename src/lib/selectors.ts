import type { K8sObject } from "./api";

export interface LabelSelector {
  matchLabels?: Record<string, string>;
  matchExpressions?: { key: string; operator: string; values?: string[] }[];
}

export function labelsMatch(labels: Record<string, string> | undefined, selector: LabelSelector | Record<string, string> | undefined): boolean {
  if (!selector) return false;
  const actual = labels ?? {};
  const structured = "matchLabels" in selector || "matchExpressions" in selector;
  const requirements = selector as LabelSelector;
  const equalities = structured ? requirements.matchLabels ?? {} : selector as Record<string, string>;
  if (!Object.entries(equalities).every(([key, value]) => actual[key] === value)) return false;
  for (const { key, operator, values = [] } of Array.isArray(requirements.matchExpressions) ? requirements.matchExpressions : []) {
    const present = Object.hasOwn(actual, key);
    switch (operator) {
      case "In": if (!present || !values.includes(actual[key])) return false; break;
      case "NotIn": if (present && values.includes(actual[key])) return false; break;
      case "Exists": if (!present) return false; break;
      case "DoesNotExist": if (present) return false; break;
      default: return false;
    }
  }
  return true;
}

export function selectorFor(object: K8sObject): LabelSelector | Record<string, string> | undefined {
  const selector = object.spec?.selector;
  return selector && typeof selector === "object" && !Array.isArray(selector) && Object.keys(selector).length ? selector : undefined;
}

export function selectorString(selector: LabelSelector | Record<string, string> | undefined): string | null {
  if (!selector) return null;
  const structured = "matchLabels" in selector || "matchExpressions" in selector;
  const requirements = selector as LabelSelector;
  const parts = Object.entries(structured ? requirements.matchLabels ?? {} : selector as Record<string, string>)
    .map(([key, value]) => `${key}=${value}`);
  for (const { key, operator, values = [] } of Array.isArray(requirements.matchExpressions) ? requirements.matchExpressions : []) {
    if (operator === "In" || operator === "NotIn") parts.push(`${key} ${operator === "In" ? "in" : "notin"} (${values.join(",")})`);
    else if (operator === "Exists") parts.push(key);
    else if (operator === "DoesNotExist") parts.push(`!${key}`);
    else return null;
  }
  return parts.join(",") || null;
}
