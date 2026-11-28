import { clsx } from "clsx";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export const PANEL = "rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)]";

export function PanelTitle({ icon: Icon, children, as: Tag = "h3", className, trailing }: { icon?: LucideIcon; children: ReactNode; as?: "h2" | "h3"; className?: string; trailing?: ReactNode }) {
  return (
    <Tag className={clsx("flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text)]", className)}>
      {Icon && <Icon size={14} className="shrink-0 text-[var(--accent)]" aria-hidden />}
      <span className="min-w-0 truncate">{children}</span>
      {trailing && <span className="ml-auto flex shrink-0 items-center gap-1.5 font-normal">{trailing}</span>}
    </Tag>
  );
}

export function Panel({ title, icon, trailing, children, className }: { title?: ReactNode; icon?: LucideIcon; trailing?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={clsx("min-w-0", PANEL, className)}>
      {title && <PanelTitle icon={icon} trailing={trailing} className="px-3 pb-1.5 pt-2.5">{title}</PanelTitle>}
      {children}
    </div>
  );
}

export function GroupLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx("text-[11.5px] font-semibold text-[var(--text-2)]", className)}>{children}</div>;
}
