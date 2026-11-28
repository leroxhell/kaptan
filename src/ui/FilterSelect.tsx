import { ChevronDown } from "lucide-react";
import { clsx } from "clsx";
import type { SelectHTMLAttributes } from "react";

export function FilterSelect({ className, children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <span className={clsx("relative inline-flex h-8 min-w-0 shrink-0", className)}>
    <select {...props} className="h-full w-full min-w-0 cursor-pointer appearance-none rounded-md border border-[var(--panel-border)] bg-[var(--panel-bg)] bg-none pl-2.5 pr-8 text-[12px] text-[var(--text-2)] outline-none transition-colors hover:border-[var(--text-3)] focus-visible:border-[var(--accent)] focus-visible:ring-1 focus-visible:ring-[var(--accent)] disabled:cursor-default disabled:opacity-40" style={{ WebkitAppearance: "none", ...props.style }}>
      {children}
    </select>
    <ChevronDown aria-hidden size={13} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
  </span>;
}
