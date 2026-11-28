export interface Rebased<T> {
  value: T;
  overridden: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => key in b && sameValue(a[key], b[key]));
  }
  return false;
}

const pointerKey = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");

function carry(base: unknown, edited: unknown, current: unknown, path: string, overridden: string[]): unknown {
  if (sameValue(base, edited)) return current;
  if (sameValue(base, current)) return edited;
  if (isPlainObject(base) && isPlainObject(edited) && isPlainObject(current)) {
    const out: Record<string, unknown> = { ...current };
    for (const key of Object.keys(base)) if (!(key in edited)) delete out[key];
    for (const key of Object.keys(edited)) out[key] = carry(base[key], edited[key], current[key], `${path}/${pointerKey(key)}`, overridden);
    return out;
  }
  overridden.push(path);
  return edited;
}

export function rebaseEdit<T>(base: T, edited: T, current: T): Rebased<T> {
  const overridden: string[] = [];
  return { value: carry(base, edited, current, "", overridden) as T, overridden };
}
