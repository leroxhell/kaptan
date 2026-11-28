import { useEffect, type RefObject } from "react";

const ATTR = "data-find-scope";
const handlers = new WeakMap<Element, () => void>();
let lastScope: Element | null = null;

function scopeOf(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest(`[${ATTR}]`) : null;
}

if (typeof document !== "undefined") {
  const remember = (event: Event) => { lastScope = scopeOf(event.target); };
  document.addEventListener("pointerdown", remember, true);
  document.addEventListener("focusin", remember, true);
}

type Target = RefObject<HTMLElement | null> | (() => HTMLElement | null | undefined);

export function useFindScope(target: Target, onFind: () => void, enabled = true) {
  useEffect(() => {
    const el = typeof target === "function" ? target() : target.current;
    if (!el || !enabled) return;
    el.setAttribute(ATTR, "");
    handlers.set(el, onFind);
    return () => {
      el.removeAttribute(ATTR);
      handlers.delete(el);
      if (lastScope === el) lastScope = null;
    };
  }, [target, onFind, enabled]);
}

export function routeFind(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return true;
  const focused = scopeOf(document.activeElement);
  const scope = focused ?? (lastScope?.isConnected ? lastScope : null);
  const handler = scope && handlers.get(scope);
  if (!handler) return false;
  event.preventDefault();
  handler();
  return true;
}
