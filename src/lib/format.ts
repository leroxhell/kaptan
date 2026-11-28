export function ageOf(ts?: string): string {
  if (!ts) return "—";
  const then = new Date(ts).getTime();
  if (Number.isNaN(then)) return "—";
  return duration(Date.now() - then);
}

export function duration(ms: number): string {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 && m < 10 ? `${m}m${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 365) return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
  const y = Math.floor(d / 365);
  return `${y}y ${d % 365}d`;
}

export function parseQuantity(q?: string | number): number {
  if (q === undefined || q === null || q === "") return 0;
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))((?:[eE][+-]?\d+)|[a-zA-Z]*)$/.exec(String(q).trim());
  if (!match) return 0;
  const scales: Record<string, number> = { "": 1, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6 };
  const scale = /^[eE][+-]?\d+$/.test(match[2]) ? 10 ** Number(match[2].slice(1)) : scales[match[2]];
  const value = Number(match[1]) * scale;
  return Number.isFinite(value) ? value : 0;
}
export function parseCpu(q?: string | number): number { return parseQuantity(q) * 1000; }
export function parseMem(q?: string | number): number { return parseQuantity(q); }

export function fmtCpu(millicores: number): string {
  if (millicores <= 0) return "—";
  if (millicores < 1000) return `${Math.round(millicores)}m`;
  return `${(millicores / 1000).toFixed(millicores >= 10000 ? 0 : 2)}`;
}

export function fmtBytes(bytes: number): string {
  if (bytes <= 0) return "—";
  const units = ["B", "Ki", "Mi", "Gi", "Ti"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
}

export function fmtTimestamp(ts?: string): string {
  if (!ts) return "—";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return d.toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

const COLOR_KEYS = ["#60a5fa", "#a78bfa", "#34d399", "#fbbf24", "#f472b6", "#22d3ee", "#fb923c", "#a3e635"];

export const CLUSTER_COLORS = [
  "#60a5fa", "#a78bfa", "#34d399", "#fbbf24", "#f472b6",
  "#22d3ee", "#fb923c", "#a3e635", "#f87171", "#818cf8",
];

export function colorHash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return COLOR_KEYS[Math.abs(h) % COLOR_KEYS.length];
}

type AliasMap = Record<string, { name?: string; color?: string }> | undefined;

export function clusterLabel(aliases: AliasMap, ctx: string): string {
  return aliases?.[ctx]?.name?.trim() || ctx;
}

export function clusterColor(aliases: AliasMap, ctx: string): string {
  return aliases?.[ctx]?.color || colorHash(ctx);
}
