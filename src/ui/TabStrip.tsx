import { clsx } from "clsx";
import { Pin, X } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";

export interface TabItem {
  id: string;
  label: string;
  dot?: string;
  icon?: ReactNode;
  badge?: string;
  title?: string;
  provisional?: boolean;
  pinned?: boolean;
  kbd?: string;
}

export function TabStrip({
  tabs,
  activeIds,
  onSelect,
  onClose,
  onDoubleClick,
  onPin,
  surface = "var(--bg-content)",
  trailing,
}: {
  tabs: TabItem[];
  activeIds: (string | null)[];
  onSelect: (id: string) => void;
  onClose?: (id: string) => void;
  onDoubleClick?: (id: string) => void;
  onPin?: (id: string) => void;
  surface?: string;
  trailing?: ReactNode;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const activeKey = activeIds.join("\n");

  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    const tab = [...el.querySelectorAll<HTMLElement>('[role="tab"][aria-selected="true"]')].pop();
    if (!tab) return;
    const box = el.getBoundingClientRect();
    const rect = tab.getBoundingClientRect();
    const pad = 24;
    if (rect.left < box.left) el.scrollLeft -= box.left - rect.left + pad;
    else if (rect.right > box.right) el.scrollLeft += rect.right - box.right + pad;
  }, [activeKey, tabs.length]);

  return (
    <div
      ref={strip}
      role="tablist"
      onWheel={(e) => {
        const el = strip.current;
        if (el && Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) el.scrollLeft += e.deltaY;
      }}
      className="tab-strip select-none flex h-[32px] shrink-0 items-end gap-[2px] overflow-x-auto overflow-y-hidden border-b border-[var(--border)] bg-[var(--bg-sidebar)] px-1.5"
    >
      {tabs.map((t) => {
        const on = activeIds.includes(t.id);
        return (
          <div
            key={t.id}
            role="tab"
            aria-selected={on}
            title={t.title ?? t.label}
            onMouseDown={(e) => {
              if (e.button === 1 && onClose) {
                e.preventDefault();
                onClose(t.id);
              }
            }}
            onClick={() => onSelect(t.id)}
            onDoubleClick={() => onDoubleClick?.(t.id)}
            style={on ? { background: surface } : undefined}
            className={clsx(
              "group flex max-w-[210px] shrink-0 cursor-default items-center gap-1.5 rounded-t-[7px] border border-b-0 px-2.5 text-[11.5px] transition-colors",
              on
                ? "-mb-px h-[28px] border-[var(--border)] text-[var(--text)]"
                : "h-[27px] border-transparent text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
            )}
          >
            {t.pinned && <Pin size={11} aria-label="Закреплена" className="shrink-0 text-[var(--accent)]" />}
            {t.kbd && <span className="mono shrink-0 text-[9.5px] text-[var(--text-3)]">{t.kbd}</span>}
            {t.dot && <span className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: t.dot }} />}
            {t.icon && <span className="shrink-0 text-[var(--text-3)] [&>svg]:block">{t.icon}</span>}
            {t.badge && <span className="mono shrink-0 text-[9.5px] text-[var(--text-3)]">{t.badge}</span>}
            <span className={clsx("truncate", t.provisional && "italic")}>{t.label}</span>
            {t.provisional && onPin && (
              <button
                aria-label={`Закрепить ${t.label}`}
                title="Закрепить"
                onClick={(e) => {
                  e.stopPropagation();
                  onPin(t.id);
                }}
                onDoubleClick={(e) => e.stopPropagation()}
                className="-mr-0.5 shrink-0 rounded p-0.5 text-[var(--text-3)] opacity-0 transition-opacity hover:text-[var(--accent)] focus-visible:opacity-100 group-hover:opacity-100"
              >
                <Pin size={11} />
              </button>
            )}
            {onClose && (
              <button
                aria-label={`Закрыть ${t.label}`}
                title="Закрыть"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(t.id);
                }}
                className={clsx(
                  "-mr-1 shrink-0 rounded p-0.5 transition-opacity hover:text-[var(--text)] focus-visible:opacity-100",
                  on ? "opacity-60" : "opacity-0 group-hover:opacity-60",
                )}
              >
                <X size={10} />
              </button>
            )}
          </div>
        );
      })}
      {trailing && <div className="ml-auto flex self-center">{trailing}</div>}
    </div>
  );
}
