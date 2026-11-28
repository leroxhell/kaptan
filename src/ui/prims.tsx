import { clsx } from "clsx";
import { X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Tone } from "../lib/podstatus";

export function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  const map: Record<Tone, string> = {
    green: "bg-[var(--green-soft)] text-[var(--green)]",
    red: "bg-[var(--red-soft)] text-[var(--red)]",
    yellow: "bg-[var(--yellow-soft)] text-[var(--yellow)]",
    blue: "bg-[var(--blue-soft)] text-[var(--blue)]",
    gray: "bg-[var(--gray-soft)] text-[var(--text-2)]",
  };
  return (
    <span className={clsx("inline-flex items-center rounded-[5px] px-1.5 py-[1px] text-[11.5px] font-medium whitespace-nowrap", map[tone])}>
      {children}
    </span>
  );
}

export function Btn({
  children,
  onClick,
  variant = "default",
  disabled,
  className,
  title,
  type,
  "aria-label": ariaLabel,
}: {
  children: ReactNode;
  onClick?: (e: React.MouseEvent) => void;
  variant?: "default" | "primary" | "danger" | "ghost";
  disabled?: boolean;
  className?: string;
  title?: string;
  type?: "button" | "submit";
  "aria-label"?: string;
}) {
  const styles = {
    default: "bg-[var(--bg-raised)] hover:bg-[var(--bg-hover)] text-[var(--text)] hairline",
    primary: "bg-[var(--accent)] hover:brightness-110 text-white",
    danger: "bg-[var(--red)] hover:brightness-110 text-white",
    ghost: "hover:bg-[var(--bg-hover)] text-[var(--text-2)] hover:text-[var(--text)]",
  };
  return (
    <button
      type={type ?? "button"}
      title={title}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        "select-none inline-flex items-center gap-1.5 rounded-md px-2.5 h-7 text-[12.5px] font-medium transition-colors disabled:opacity-40 disabled:pointer-events-none whitespace-nowrap",
        styles[variant],
        className,
      )}
    >
      {children}
    </button>
  );
}

export function IconBtn({
  children,
  onClick,
  title,
  className,
  active,
  disabled,
}: {
  children: ReactNode;
  onClick?: (e: React.MouseEvent) => void;
  title?: string;
  className?: string;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        "select-none inline-flex items-center justify-center rounded-md h-7 w-7 transition-colors disabled:opacity-35 disabled:pointer-events-none",
        active
          ? "bg-[var(--accent-soft)] text-[var(--accent)]"
          : "text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  width = 480,
  footer,
  tall = false,
  label,
  initialFocus = "field",
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  width?: number;
  footer?: ReactNode;
  tall?: boolean;
  label?: string;
  initialFocus?: "field" | "panel";
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose); closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const focusable = () => [...(panel?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]') ?? [])].filter((element) => element.getClientRects().length);
    if (!panel?.contains(document.activeElement)) {
      const field = initialFocus !== "field" ? undefined : [...(panel?.querySelectorAll<HTMLElement>("[data-modal-body] :is(input, textarea, select):not([disabled])") ?? [])]
        .find((element) => element.getClientRects().length);
      (field ?? panel)?.focus();
    }
    const h = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[data-modal-open]');
      if (dialogs[dialogs.length - 1] !== panel?.parentElement) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); closeRef.current(); }
      else if (e.key === "Tab") {
        const elements = focusable(), first = elements[0] ?? panel, last = elements.at(-1) ?? panel;
        if (!panel?.contains(document.activeElement) || (e.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          e.preventDefault(); (e.shiftKey ? last : first)?.focus();
        }
      }
    };
    window.addEventListener("keydown", h, true);
    return () => { window.removeEventListener("keydown", h, true); if (previous?.isConnected) previous.focus(); };
  }, [open]);
  if (!open) return null;
  return createPortal(
    <div
      className={clsx("fixed inset-0 z-50 flex items-start justify-center bg-black/50", tall ? "pt-[5vh]" : "pt-[12vh]")}
      onMouseDown={onClose}
      data-modal-open
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label ?? (typeof title === "string" ? title : "Диалог")}
        tabIndex={-1}
        className={clsx(
          "modal-in rounded-xl bg-[var(--bg-content)] hairline shadow-[var(--shadow)] flex flex-col",
          tall ? "max-h-[90vh]" : "max-h-[76vh]",
        )}
        style={{ width, maxWidth: "calc(100vw - 32px)" }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 h-11 border-b border-[var(--border-subtle)] shrink-0">
          <div className="font-semibold text-[13.5px]">{title}</div>
          <IconBtn onClick={onClose} title="Закрыть">
            <X size={15} />
          </IconBtn>
        </div>
        <div data-modal-body className="p-4 overflow-y-auto">{children}</div>
        {footer && <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-[var(--border-subtle)] shrink-0">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Dropdown({
  open,
  onClose,
  anchor,
  children,
  header,
  align = "left",
  width,
}: {
  open: boolean;
  onClose: () => void;
  anchor: React.RefObject<HTMLElement | null>;
  children: ReactNode;
  header?: ReactNode;
  align?: "left" | "right";
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<React.CSSProperties | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const a = anchor.current;
      if (!a) return;
      const r = a.getBoundingClientRect();
      const M = 8;
      const w = width ?? r.width;
      const below = window.innerHeight - r.bottom - 6 - M;
      const above = r.top - 6 - M;
      const up = below < 140 && above > below;
      setPos({
        position: "absolute",
        ...(up ? { bottom: window.innerHeight - r.top + 6 } : { top: r.bottom + 6 }),
        ...(align === "left"
          ? { left: Math.max(M, Math.min(r.left, window.innerWidth - w - M)) }
          : { right: Math.max(M, Math.min(window.innerWidth - r.right, window.innerWidth - w - M)) }),
        width,
        maxHeight: Math.max(120, Math.min(window.innerHeight * 0.6, up ? above : below)),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, anchor, align, width]);

  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", k, true);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("keydown", k, true);
      window.removeEventListener("blur", onClose);
    };
  }, [open, onClose]);

  if (!open || !pos) return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[60]"
      data-modal-open
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        style={pos}
        className="fade-in flex flex-col overflow-hidden rounded-lg bg-[var(--bg-raised)] hairline shadow-[var(--shadow)]"
      >
        {header && <div className="shrink-0">{header}</div>}
        <div className="min-h-0 flex-1 overflow-y-auto py-1">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

export function MenuItem({
  children,
  onClick,
  danger,
  disabled,
  icon,
}: {
  children: ReactNode;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        "select-none flex w-full items-center gap-2 px-3 h-[30px] text-left text-[12.5px] disabled:opacity-40",
        danger ? "text-[var(--red)] hover:bg-[var(--red-soft)]" : "text-[var(--text)] hover:bg-[var(--bg-hover)]",
      )}
    >
      {icon && <span className="text-[var(--text-3)] [&>svg]:block">{icon}</span>}
      {children}
    </button>
  );
}

export function MenuSep() {
  return <div className="my-1 h-px bg-[var(--border-subtle)]" />;
}

export function Spinner({ size = 16 }: { size?: number }) {
  return (
    <span
      className="inline-block animate-spin rounded-full border-2 border-[var(--text-3)] border-t-transparent"
      style={{ width: size, height: size }}
    />
  );
}

export function Empty({
  icon,
  title,
  hint,
  action,
}: {
  icon?: ReactNode;
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center py-20 gap-2 text-center">
      {icon && <div className="text-[var(--text-3)] mb-1">{icon}</div>}
      <div className="text-[var(--text-2)] font-medium">{title}</div>
      {hint && <div className="text-[var(--text-3)] text-[12px] max-w-[360px]">{hint}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  "aria-label": ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: string;
  "aria-label"?: string;
}) {
  return (
    <label className="flex shrink-0 cursor-pointer select-none items-center gap-2">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        onClick={() => onChange(!checked)}
        style={{ width: 32, height: 18 }}
        className={clsx(
          "relative shrink-0 rounded-full transition-colors",
          checked ? "bg-[var(--accent)]" : "bg-[var(--bg-active)]",
        )}
      >
        <span
          className="absolute rounded-full bg-white transition-all"
          style={{ top: 2, width: 14, height: 14, left: checked ? 16 : 2 }}
        />
      </button>
      {label && <span className="text-[12.5px] text-[var(--text-2)]">{label}</span>}
    </label>
  );
}

export function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  const id = useId();
  const caption = "mb-1 block text-[12px] font-medium text-[var(--text-2)]";
  if (htmlFor) {
    return (
      <div className="block mb-3">
        <label htmlFor={htmlFor} className={caption}>{label}</label>
        {children}
      </div>
    );
  }
  return (
    <div role="group" aria-labelledby={id} className="block mb-3">
      <div id={id} className={caption}>{label}</div>
      {children}
    </div>
  );
}

export const inputCls =
  "w-full h-8 rounded-md bg-[var(--bg-raised)] hairline px-2.5 text-[12.5px] text-[var(--text)] placeholder:text-[var(--text-3)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]";

export const noAutoText = {
  autoCorrect: "off",
  autoCapitalize: "off",
  autoComplete: "off",
  spellCheck: false,
} as const;

export function HoverCard({
  content,
  children,
  delayMs = 0,
  width = 380,
  focusable = true,
}: {
  content: ReactNode;
  children: ReactNode;
  delayMs?: number;
  width?: number;
  focusable?: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showNow = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const M = 8;
    const estimatedHeight = 64;
    const below = r.bottom + 6;
    setPos({
      top: below + estimatedHeight <= window.innerHeight - M ? below : Math.max(M, r.top - estimatedHeight - 6),
      left: Math.max(M, Math.min(r.left, window.innerWidth - width - M)),
    });
  };

  const show = () => {
    if (timer.current) clearTimeout(timer.current);
    if (delayMs <= 0) showNow();
    else
      timer.current = setTimeout(() => {
        timer.current = null;
        showNow();
      }, delayMs);
  };

  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setPos(null);
  };

  const scheduleHide = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (popup.current?.matches(":hover")) return;
      const selection = window.getSelection();
      if (popup.current && selection && !selection.isCollapsed && selection.containsNode(popup.current, true)) return;
      hide();
    }, 200);
  };

  useEffect(() => {
    if (!pos) return;
    const dismiss = (event: MouseEvent) => {
      if (!popup.current?.contains(event.target as Node) && !ref.current?.contains(event.target as Node)) hide();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") hide(); };
    window.addEventListener("mousedown", dismiss);
    window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("mousedown", dismiss); window.removeEventListener("keydown", escape); };
  }, [!!pos]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return (
    <>
      <span
        ref={ref}
        onMouseEnter={show}
        onMouseLeave={scheduleHide}
        onFocus={focusable ? showNow : undefined}
        onBlur={focusable ? scheduleHide : undefined}
        tabIndex={focusable ? 0 : undefined}
        className="inline-flex items-center outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent)] rounded-sm"
      >
        {children}
      </span>
      {pos &&
        createPortal(
          <div
            ref={popup}
            role="tooltip"
            data-detail-keep-open
            onMouseEnter={() => { if (timer.current) clearTimeout(timer.current); }}
            onMouseLeave={scheduleHide}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.stopPropagation()}
            style={{ position: "fixed", top: pos.top, left: pos.left, width, zIndex: 80 }}
            className="fade-in selectable max-h-[60vh] overflow-auto rounded-lg bg-[var(--bg-raised)] hairline shadow-[var(--shadow)] px-3 py-2 text-[12px] leading-[1.5] text-[var(--text-2)]"
          >
            {content}
          </div>,
          document.body,
        )}
    </>
  );
}
