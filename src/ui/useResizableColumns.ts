import { useEffect, useRef, useState, type HTMLAttributes, type MouseEvent } from "react";
import { useApp } from "../store/app";

const MIN = 64, MAX = 960;
const clamp = (value: number) => Math.round(Math.max(MIN, Math.min(MAX, value)));

export function useResizableColumns(scope: string, defaults: Record<string, number>) {
  const saved = useApp((s) => s.columnWidths[scope]);
  const setWidth = useApp((s) => s.setColumnWidth);
  const reset = useApp((s) => s.resetColumnWidths);
  const [drag, setDrag] = useState<{ id: string; px: number } | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => { cleanup.current?.(); }, [scope]);

  const widthOf = (id: string) => {
    const value = drag?.id === id ? drag.px : saved?.[id];
    return clamp(typeof value === "number" && Number.isFinite(value) ? value : defaults[id]);
  };
  const start = (event: MouseEvent, id: string) => {
    if (event.button !== 0) return;
    event.preventDefault(); event.stopPropagation();
    cleanup.current?.();
    const x = event.clientX, width = widthOf(id);
    const cursor = document.body.style.cursor, userSelect = document.body.style.userSelect;
    const move = (e: globalThis.MouseEvent) => setDrag({ id, px: clamp(width + e.clientX - x) });
    const clear = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("blur", cancel);
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
      cleanup.current = null;
    };
    const cancel = () => { clear(); setDrag(null); };
    const up = (e: globalThis.MouseEvent) => {
      clear(); setWidth(scope, id, clamp(width + e.clientX - x)); setDrag(null);
    };
    cleanup.current = clear;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    window.addEventListener("blur", cancel);
  };
  const handleProps = (id: string, label: string): HTMLAttributes<HTMLSpanElement> => ({
    role: "separator", tabIndex: 0, "aria-orientation": "vertical",
    "aria-label": `Ширина колонки ${label}`, "aria-valuenow": widthOf(id), "aria-valuemin": MIN, "aria-valuemax": MAX,
    title: "Перетащите границу для изменения ширины. Двойной щелчок — сброс. Стрелки ← → — изменить, Home — сбросить.",
    className: "absolute right-0 top-0 z-20 h-full w-2 cursor-col-resize border-r border-[var(--border-subtle)] outline-none hover:border-[var(--accent)] hover:bg-[var(--accent-soft)] focus-visible:bg-[var(--accent-soft)] focus-visible:border-[var(--accent)]",
    onMouseDown: (event) => start(event, id),
    onClick: (event) => event.stopPropagation(),
    onDoubleClick: (event) => { event.preventDefault(); event.stopPropagation(); setWidth(scope, id, null); },
    onKeyDown: (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home"].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      setWidth(scope, id, event.key === "Home" ? null : clamp(widthOf(id) + (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 50 : 10)));
    },
  });
  return { widthOf, handleProps, hasOverrides: !!saved && Object.keys(saved).length > 0, reset: () => reset(scope) };
}
