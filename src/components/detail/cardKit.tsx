import { clsx } from "clsx";
import { ChevronRight, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ageOf } from "../../lib/format";
import type { Tone } from "../../lib/podstatus";
import { pool } from "../../data/watch";
import { copyValue } from "../../ui/CopyableValue";
import { PANEL, PanelTitle } from "../../ui/panel";
import { Pill, Spinner } from "../../ui/prims";

export const TONE_TEXT: Record<Tone, string> = {
  green: "text-[var(--green)]",
  red: "text-[var(--red)]",
  yellow: "text-[var(--yellow)]",
  blue: "text-[var(--blue)]",
  gray: "text-[var(--text)]",
};

export function Tiles({ children }: { children: ReactNode }) {
  return (
    <div className="@container">
      <div className="grid grid-cols-2 gap-2 @min-[420px]:grid-cols-4">{children}</div>
    </div>
  );
}

export function Columns({ children }: { children: ReactNode }) {
  return (
    <div className="@container">
      <div className="grid grid-cols-1 gap-3 @min-[540px]:grid-cols-2">{children}</div>
    </div>
  );
}

export function Tile({ label, children, tone = "gray", sub, title }: { label: string; children: ReactNode; tone?: Tone; sub?: string; title?: string }) {
  return (
    <div title={title} className={clsx("min-w-0 px-3 py-2", PANEL)}>
      <div className="text-[11px] text-[var(--text-2)]">{label}</div>
      <div className={clsx("mt-0.5 flex min-h-[22px] items-center text-[15px] font-semibold leading-6", TONE_TEXT[tone])}>{children}</div>
      {sub && <div className="truncate text-[11px] text-[var(--text-2)]">{sub}</div>}
    </div>
  );
}

export function Card({ title, icon, children, className, trailing }: { title: string; icon: LucideIcon; children: ReactNode; className?: string; trailing?: ReactNode }) {
  return (
    <div className={clsx("min-w-0", PANEL, className)}>
      <PanelTitle icon={icon} trailing={trailing} className="px-3 pb-1.5 pt-2.5">{title}</PanelTitle>
      <div className="pb-1.5">{children}</div>
    </div>
  );
}

export function Row({ label, children, copy, mono }: { label: string; children?: ReactNode; copy?: string; mono?: boolean }) {
  const empty = children === undefined || children === null || children === "";
  return (
    <div className="group flex items-start gap-3 px-3 py-[5px]">
      <div className="w-[104px] shrink-0 text-[11.5px] leading-5 text-[var(--text-2)]">{label}</div>
      <div className={clsx("min-w-0 flex-1 break-words text-[12.5px] leading-5 text-[var(--text)] selectable", mono && "mono text-[12px]")}>
        {empty ? <span className="text-[var(--text-3)]">—</span> : children}
      </div>
      {copy && (
        <button
          type="button"
          title="Копировать"
          onClick={() => void copyValue(copy)}
          className="mt-[1px] shrink-0 text-[11px] text-[var(--text-3)] opacity-0 transition-opacity hover:text-[var(--text)] group-hover:opacity-100"
        >
          Копировать
        </button>
      )}
    </div>
  );
}

export function Link({ onClick, children, title }: { onClick: () => void; children: ReactNode; title?: string }) {
  return (
    <button type="button" title={title} onClick={onClick} className="max-w-full truncate text-left text-[var(--accent)] hover:underline">
      {children}
    </button>
  );
}

export function Meter({ label, used, request, limit, fmt }: { label: string; used?: number; request: number; limit: number | null; fmt: (n: number) => string }) {
  const max = limit ?? Math.max(used ?? 0, request) * 1.25;
  const pct = (n: number) => (max > 0 ? Math.min(100, (n / max) * 100) : 0);
  const ratio = limit && used !== undefined ? used / limit : 0;
  const fill = ratio >= 0.95 ? "var(--red)" : ratio >= 0.8 ? "var(--yellow)" : "var(--accent)";
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="text-[var(--text-2)]">{label}</span>
        <span className="mono truncate text-[11.5px] text-[var(--text-3)]">
          <span className="text-[var(--text)]">{used !== undefined ? fmt(used) : "—"}</span>
          {" · requests "}
          {request > 0 ? fmt(request) : "—"}
          {" · limits "}
          {limit ? fmt(limit) : "нет"}
        </span>
      </div>
      <div className="relative mt-1.5 h-[6px] rounded-full bg-[var(--bg-active)]" title={limit ? `${Math.round(ratio * 100)}% от limit` : "limit не задан"}>
        {used !== undefined && <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${pct(used)}%`, background: fill }} />}
        {request > 0 && (
          <div className="absolute -inset-y-[3px] w-[2px] rounded-full bg-[var(--text-2)]" style={{ left: `calc(${pct(request)}% - 1px)` }} title={`requests ${fmt(request)}`} />
        )}
      </div>
    </div>
  );
}

export function ObjectRow({ name, status, tone, detail, age, onOpen, title }: { name: string; status?: string; tone?: Tone; detail?: ReactNode; age?: string; onOpen?: () => void; title?: string }) {
  const body = (
    <>
      {status && <Pill tone={tone ?? "gray"}>{status}</Pill>}
      <span className="mono min-w-0 flex-1 truncate text-[12px] text-[var(--text)]">{name}</span>
      {detail && <span className="shrink-0 truncate text-[11.5px] text-[var(--text-2)]">{detail}</span>}
      {age && <span className="w-10 shrink-0 text-right text-[11px] tabular-nums text-[var(--text-3)]">{ageOf(age)}</span>}
      {onOpen && <ChevronRight size={13} className="shrink-0 text-[var(--text-3)]" />}
    </>
  );
  return onOpen ? (
    <button type="button" title={title} onClick={onOpen} className="flex w-full items-center gap-2 px-3 py-[5px] text-left hover:bg-[var(--bg-hover)]">{body}</button>
  ) : (
    <div title={title} className="flex items-center gap-2 px-3 py-[5px]">{body}</div>
  );
}

export function ListCard({ title, icon, count, children, empty, trailing }: { title: string; icon: LucideIcon; count?: number; children: ReactNode; empty?: ReactNode; trailing?: ReactNode }) {
  const hasRows = Array.isArray(children) ? children.some(Boolean) : !!children;
  return (
    <div className={clsx("min-w-0", PANEL)}>
      <PanelTitle icon={icon} trailing={trailing} className="px-3 pb-1.5 pt-2.5">{count === undefined ? title : `${title} · ${count}`}</PanelTitle>
      <div className="divide-y divide-[var(--border-subtle)] pb-1">{hasRows ? children : <div className="px-3 py-1.5 text-[12px] text-[var(--text-3)]">{empty ?? "Нет"}</div>}</div>
    </div>
  );
}

export function LabelChips({ map, max }: { map?: Record<string, string>; max?: number }) {
  const entries = Object.entries(map ?? {});
  if (!entries.length) return <span className="text-[var(--text-3)]">—</span>;
  const shown = max ? entries.slice(0, max) : entries;
  return (
    <div className="flex flex-wrap gap-1">
      {shown.map(([k, v]) => (
        <span key={k} className="mono selectable rounded-[5px] bg-[var(--gray-soft)] px-1.5 py-[1px] text-[11px] text-[var(--text-2)]">{k}={v}</span>
      ))}
      {max && entries.length > max && <span className="text-[11px] text-[var(--text-3)]">+{entries.length - max}</span>}
    </div>
  );
}

export function ReadState({ ready, errors, ctx, label }: { ready: boolean; errors: { error: string }[]; ctx: string; label: string }) {
  if (errors.length) return <div role="status" className="rounded-md bg-[var(--yellow-soft)] p-2 text-[12px] text-[var(--yellow)]">
    <div>{label}: {errors.map((e) => e.error).join("; ")}</div>
    <div className="mt-1">Показанные данные могут быть устаревшими. <button onClick={() => pool.restart(ctx)} className="underline">Переподключиться</button></div>
  </div>;
  if (!ready) return <div role="status" className="flex items-center gap-2 text-[12px] text-[var(--text-2)]"><Spinner size={12} />Обновление: {label}…</div>;
  return null;
}

export function Notice({ tone = "yellow", children }: { tone?: "yellow" | "red" | "blue"; children: ReactNode }) {
  const cls = tone === "red" ? "bg-[var(--red-soft)] text-[var(--red)]" : tone === "blue" ? "bg-[var(--blue-soft)] text-[var(--blue)]" : "bg-[var(--yellow-soft)] text-[var(--yellow)]";
  return <div className={clsx("rounded-[10px] px-3 py-2 text-[12px] leading-relaxed selectable", cls)}>{children}</div>;
}

export function copyText(value: string) { void copyValue(value); }
