export function UsageBar({ used, total, label }: { used: number; total: number; label: string }) {
  const pct = Number.isFinite(used) && Number.isFinite(total) && total > 0 ? Math.max(0, Math.min(100, (used / total) * 100)) : 0;
  const color = pct > 90 ? "var(--red)" : pct > 75 ? "var(--yellow)" : "var(--green)";
  return (
    <span className="flex items-center gap-2">
      <span className="h-[5px] w-[46px] rounded-full bg-[var(--bg-active)] overflow-hidden shrink-0">
        <span className="block h-full rounded-full" style={{ width: `${pct}%`, background: color }} />
      </span>
      <span className="text-[var(--text-2)] tabular-nums text-[12px]">{label}</span>
    </span>
  );
}
