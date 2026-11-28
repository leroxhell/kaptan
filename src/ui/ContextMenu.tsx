import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Pos {
  x: number;
  y: number;
}

export function useContextMenu() {
  const [pos, setPos] = useState<Pos | null>(null);
  const open = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setPos({ x: e.clientX, y: e.clientY });
  };
  const close = () => setPos(null);
  return { pos, open, close };
}

export function ContextMenu({ pos, onClose, children }: { pos: Pos | null; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [adjusted, setAdjusted] = useState<Pos | null>(null);

  useEffect(() => {
    if (!pos) {
      setAdjusted(null);
      return;
    }
    const h = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", h);
    window.addEventListener("keydown", k);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", h);
      window.removeEventListener("keydown", k);
      window.removeEventListener("blur", onClose);
    };
  }, [pos, onClose]);

  useLayoutEffect(() => {
    if (!pos || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const margin = 8;
    let { x, y } = pos;
    if (x + r.width > window.innerWidth - margin) x = window.innerWidth - r.width - margin;
    if (y + r.height > window.innerHeight - margin) {
      y = Math.min(pos.y - r.height, window.innerHeight - r.height - margin);
    }
    setAdjusted({ x: Math.max(margin, x), y: Math.max(margin, y) });
  }, [pos]);

  if (!pos) return null;
  const at = adjusted ?? pos;
  return createPortal(
    <div
      ref={ref}
      style={{
        position: "fixed",
        left: at.x,
        top: at.y,
        zIndex: 70,
        maxHeight: "calc(100vh - 16px)",
      }}
      className="fade-in min-w-[190px] overflow-y-auto rounded-lg bg-[var(--bg-raised)] hairline shadow-[var(--shadow)] py-1"
      onClick={onClose}
    >
      {children}
    </div>,
    document.body,
  );
}
