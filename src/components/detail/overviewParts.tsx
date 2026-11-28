import { clsx } from "clsx";
import { AlertTriangle, Copy, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ageOf } from "../../lib/format";
import type { Tone } from "../../lib/podstatus";
import { copyValue } from "../../ui/CopyableValue";
import { HoverCard, Pill } from "../../ui/prims";
import { PANEL, PanelTitle } from "../../ui/panel";

export function ConditionPills({ conds, toneOf }: { conds: any[]; toneOf: (c: any) => Tone }) {
  if (conds.length === 0) return null;
  return (
    <div className="mt-3 flex flex-wrap gap-1.5">
      {conds.map((c: any) => {
        const detail = [c.reason, c.message].filter(Boolean).join(" — ");
        const notable = c.status !== "True" && !!detail;
        const pill = (
          <Pill tone={toneOf(c)}>
            {c.type}
            {notable && <AlertTriangle size={10} className="ml-1 -mr-0.5 shrink-0" />}
          </Pill>
        );
        if (!notable) return <span key={c.type}>{pill}</span>;
        return (
          <HoverCard
            key={c.type}
            content={
              <div className="space-y-1">
                <div className="mono text-[11px] text-[var(--text-3)]">
                  {c.type} · {c.status}
                  {c.lastTransitionTime ? ` · ${ageOf(c.lastTransitionTime)}` : ""}
                </div>
                {c.reason && <div className="font-medium text-[var(--text)]">{c.reason}</div>}
                {c.message && <div className="selectable">{c.message}</div>}
              </div>
            }
          >
            {pill}
          </HoverCard>
        );
      })}
    </div>
  );
}

export function Section({ title, icon, trailing, children }: { title: ReactNode; icon?: LucideIcon; trailing?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <PanelTitle as="h2" icon={icon} trailing={trailing} className="mb-2">{title}</PanelTitle>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

export function Grid({ children }: { children: ReactNode; cols?: number }) {
  return (
    <div className={`overflow-hidden ${PANEL} divide-y divide-[var(--panel-border)]`}>
      {children}
    </div>
  );
}

function CopyBtn({ value }: { value: string }) {
  return (
    <button
      className="mt-[1px] shrink-0 text-[var(--text-3)] opacity-0 transition-opacity hover:text-[var(--text)] group-hover:opacity-100"
      title="Копировать"
      onClick={(e) => {
        e.stopPropagation();
        void copyValue(value);
      }}
    >
      <Copy size={12} />
    </button>
  );
}

export function KV({
  label,
  children,
  mono,
  copy,
}: {
  label: string;
  children?: ReactNode;
  span?: number;
  mono?: boolean;
  copy?: string;
}) {
  const empty = children === undefined || children === null || children === "";
  return (
    <div className="group flex items-start gap-3 px-3 py-[7px]">
      <div className="w-[150px] shrink-0 text-[11.5px] leading-5 text-[var(--text-2)]">{label}</div>
      <div
        className={clsx(
          "min-w-0 flex-1 text-[12.5px] leading-5 text-[var(--text)] break-words selectable",
          mono && "mono text-[12px]",
        )}
      >
        {empty ? <span className="text-[var(--text-3)]">—</span> : children}
      </div>
      {copy ? <CopyBtn value={copy} /> : null}
    </div>
  );
}
