import { terminalBytes } from "../lib/terminalBytes";
import { clsx } from "clsx";
import { ChevronDown, Columns2, Maximize2, Plus, RotateCw, ScrollText, SquareTerminal, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { useQuery } from "@tanstack/react-query";
import { api, initApi, objectQueryKey, wsUrl } from "../lib/api";
import { clusterColor, clusterLabel } from "../lib/format";
import { useApp, type DockSession, type ObjRef } from "../store/app";
import { Dropdown, IconBtn, Spinner } from "../ui/prims";
import { TabStrip, type TabItem } from "../ui/TabStrip";
import { LogsTab } from "./detail/LogsTab";
import { kbd as modKey } from "../lib/platform";
import { resolveTerminalAppearance } from "../lib/consoleAppearance";
import { readyTerminalFont, terminalOptions, updateTerminalAppearance } from "../lib/terminalAppearance";

const enc = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let raw = "";
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
};
const dec = terminalBytes;

const MIN_H = 160;
const MAX_FRAC = 0.8;

export function Dock() {
  const open = useApp((s) => s.dockOpen);
  const dock = useApp((s) => s.dock);
  const slots = useApp((s) => s.dockSlots);
  const focus = useApp((s) => s.dockFocus);
  const aliases = useApp((s) => s.clusterAliases);
  const active = useApp((s) => s.active);

  const [height, setHeight] = useState(320);
  const [ratio, setRatio] = useState(0.5);
  const dragging = useRef<null | "height" | "split">(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (dragging.current === "height") {
        setHeight(Math.min(window.innerHeight * MAX_FRAC, Math.max(MIN_H, window.innerHeight - e.clientY)));
      } else if (dragging.current === "split") {
        const r = bodyRef.current?.getBoundingClientRect();
        if (r) setRatio(Math.min(0.8, Math.max(0.2, (e.clientX - r.left) / r.width)));
      }
    };
    const up = () => (dragging.current = null);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, []);

  const split = slots[1] != null;

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || document.querySelector("[data-modal-open]")) return;
      if (!useApp.getState().dockOpen || !(e.target instanceof Element) || !e.target.closest("[data-dock]")) return;
      const st = useApp.getState();
      if (e.key === "\\") {
        e.preventDefault();
        st.toggleDockSplit();
        return;
      }
      if (e.shiftKey || e.altKey) return;
      const n = Number(e.key);
      if (n >= 1 && n <= 9 && st.dock[n - 1]) {
        e.preventDefault();
        st.focusDock(st.dock[n - 1].id);
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  const tabs: TabItem[] = useMemo(() => {
    const ctxOf = (d: DockSession) => (d.kind === "term" ? d.ctx : d.ref.ctx);
    const short = dock.map((d) => (d.kind === "term" ? clusterLabel(aliases, d.ctx) : d.ref.name));
    const key = dock.map((d, i) => `${d.kind}|${short[i]}`);
    const collides = new Set(key.filter((k, i) => key.indexOf(k) !== i));
    const nth = new Map<string, number>();

    return dock.map((d, i) => {
      const ctx = ctxOf(d);
      let label = short[i];
      if (collides.has(key[i])) {
        if (d.kind === "term") {
          const n = (nth.get(key[i]) ?? 0) + 1;
          nth.set(key[i], n);
          label = `${label} ${n}`;
        } else {
          label = `${clusterLabel(aliases, ctx)} · ${d.ref.ns ? `${d.ref.ns}/` : ""}${label}`;
        }
      }
      const where = d.kind === "term" ? "" : ` · ${d.ref.ns ? `${d.ref.ns}/` : ""}${d.ref.name}`;
      return {
        id: d.id,
        label,
        dot: d.kind === "logs" ? "var(--green)" : clusterColor(aliases, ctx),
        icon: d.kind === "logs" ? <ScrollText size={11} /> : <SquareTerminal size={11} />,
        title: `${d.kind === "term" ? "Терминал" : d.kind === "exec" ? "Shell" : "Logs"} · ${clusterLabel(aliases, ctx)}${where}`,
        kbd: i < 9 ? modKey(`${i + 1}`) : undefined,
      };
    });
  }, [dock, aliases]);

  if (dock.length === 0) return null;

  const paneStyle = (id: string): React.CSSProperties => {
    const slot = slots.indexOf(id);
    if (slot < 0) return { position: "absolute", inset: 0, visibility: "hidden", pointerEvents: "none" };
    if (!split) return { position: "absolute", inset: 0 };
    return slot === 0
      ? { position: "absolute", top: 0, bottom: 0, left: 0, width: `calc(${ratio * 100}% - 2px)` }
      : { position: "absolute", top: 0, bottom: 0, right: 0, width: `calc(${(1 - ratio) * 100}% - 2px)` };
  };

  return (
    <div data-dock
      className="flex shrink-0 flex-col border-t border-[var(--border)] bg-[var(--bg-app)]"
      aria-hidden={!open}
      style={
        open
          ? { height }
          :
            { height, position: "absolute", left: 0, bottom: 0, width: "100%", visibility: "hidden", pointerEvents: "none", zIndex: -1 }
      }
    >
      <div
        onMouseDown={() => (dragging.current = "height")}
        onDoubleClick={() => setHeight(320)}
        title="Перетащите, чтобы изменить высоту · двойной щелчок — сбросить"
        data-dock-resize
        className="group relative z-20 h-[6px] shrink-0 -mb-[6px] cursor-row-resize transition-colors hover:bg-[var(--accent)]/25"
      >
        <span className="pointer-events-none absolute left-1/2 top-[2px] h-[2px] w-8 -translate-x-1/2 rounded-full bg-[var(--border)] opacity-0 transition-opacity group-hover:opacity-100" />
      </div>
      <TabStrip
        tabs={tabs}
        activeIds={slots}
        onSelect={(id) => useApp.getState().focusDock(id)}
        onClose={(id) => useApp.getState().closeDockSession(id)}
        surface="var(--bg-app)"
        trailing={
          <div className="ml-auto flex items-center gap-0.5 pr-1.5 pl-2">
            <NewTerminalButton contexts={active} />
            <IconBtn
              title={split ? `Одна панель (${modKey("\\")})` : `Две панели рядом (${modKey("\\")})`}
              className="h-[22px] w-[22px]"
              active={split}
              disabled={!split && dock.length < 2}
              onClick={() => useApp.getState().toggleDockSplit()}
            >
              {split ? <Maximize2 size={12} /> : <Columns2 size={12} />}
            </IconBtn>
            <IconBtn title="Скрыть панель (Ctrl+`)" className="h-[22px] w-[22px]" onClick={() => useApp.getState().setDockOpen(false)}>
              <X size={13} />
            </IconBtn>
          </div>
        }
      />
      <div ref={bodyRef} className="relative min-h-0 flex-1">
        {dock.map((d) => {
          const slot = slots.indexOf(d.id);
          return (
            <div
              key={d.id}
              style={paneStyle(d.id)}
              onMouseDown={() => slot >= 0 && useApp.getState().setDockFocus(slot as 0 | 1)}
              className={clsx(
                "flex flex-col overflow-hidden bg-[var(--bg-app)]",
                split && slot >= 0 && slot === focus && "ring-1 ring-inset ring-[var(--accent)]/35",
              )}
            >
              <SessionBody session={d} active={open && slot >= 0} />
            </div>
          );
        })}
        {split && (
          <div
            onMouseDown={() => (dragging.current = "split")}
            style={{ position: "absolute", top: 0, bottom: 0, left: `calc(${ratio * 100}% - 2px)`, width: 4 }}
            className="z-10 cursor-col-resize bg-[var(--border)] hover:bg-[var(--accent)]/50"
          />
        )}
      </div>
    </div>
  );
}

function NewTerminalButton({ contexts }: { contexts: string[] }) {
  const aliases = useApp((s) => s.clusterAliases);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);

  if (contexts.length <= 1) {
    return (
      <IconBtn
        title="Новый терминал"
        className="h-[22px] w-[22px]"
        disabled={contexts.length === 0}
        onClick={() => contexts[0] && useApp.getState().newTerminal(contexts[0])}
      >
        <Plus size={13} />
      </IconBtn>
    );
  }
  return (
    <>
      <button
        ref={ref}
        title="Новый терминал"
        onClick={() => setOpen((o) => !o)}
        className="flex h-[22px] items-center gap-0.5 rounded-md px-1 text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
      >
        <Plus size={13} />
        <ChevronDown size={9} />
      </button>
      <Dropdown open={open} onClose={() => setOpen(false)} anchor={ref} align="right" width={190}>
        {contexts.map((c) => (
          <button
            key={c}
            onClick={() => {
              useApp.getState().newTerminal(c);
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 px-3 h-7 text-[12.5px] hover:bg-[var(--bg-hover)]"
          >
            <span className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: clusterColor(aliases, c) }} />
            <span className="truncate">{clusterLabel(aliases, c)}</span>
          </button>
        ))}
      </Dropdown>
    </>
  );
}

function SessionBody({ session, active }: { session: DockSession; active: boolean }) {
  if (session.kind === "term") {
    return <TerminalPane id={session.id} ctx={session.ctx} gen={session.gen} />;
  }
  if (session.kind === "exec") {
    return <ExecPane id={session.id} refObj={session.ref} initial={session.container} gen={session.gen} />;
  }
  return <LogsPane refObj={session.ref} active={active} />;
}

function useShellPane({
  deps,
  ready = true,
  focused,
  setup,
}: {
  deps: unknown[];
  ready?: boolean;
  focused: boolean;
  setup: (term: Terminal) => { path: string; onOpen?: (send: (m: unknown) => void, term: Terminal) => void };
}) {
  const theme = useApp((s) => s.theme);
  const savedAppearance = useApp((s) => s.terminalAppearance);
  const appearance = useMemo(() => resolveTerminalAppearance(savedAppearance, theme), [savedAppearance, theme]);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const resizeRef = useRef<(() => void) | null>(null);
  const [live, setLive] = useState(0);
  const setupRef = useRef(setup);
  setupRef.current = setup;

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !ready) return;

    let closed = false;
    let dispose: (() => void) | undefined;
    void (async () => {
      const state = useApp.getState();
      const initialAppearance = resolveTerminalAppearance(state.terminalAppearance, state.theme);
      const fontFamily = await readyTerminalFont(initialAppearance.fontFamily);
      if (closed) return;
      const term = new Terminal({
        ...terminalOptions(initialAppearance, fontFamily),
        cursorBlink: true,
        scrollback: 5000,
      });
      termRef.current = term;
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = "11";
      term.open(host);
      setLive((n) => n + 1);
      try {
        fit.fit();
      } catch {
      }

      const { path, onOpen } = setupRef.current(term);

      let ws: WebSocket | null = null;

      (async () => {
        await initApi();
        if (closed) return;
        const sock = new WebSocket(wsUrl(path));
        ws = sock;
        sock.onopen = () => onOpen?.((m) => sock.send(JSON.stringify(m)), term);
        sock.onmessage = (ev) => {
          try {
            const m = JSON.parse(ev.data);
            if (m.type === "o") term.write(dec(m.d));
            else if (m.type === "error") term.writeln(`\r\n\x1b[31m${m.message}\x1b[0m`);
            else if (m.type === "exit") term.writeln("\r\n\x1b[90m[сессия завершена — нажмите ⟳, чтобы переподключиться]\x1b[0m");
          } catch {
          }
        };
        sock.onclose = () => {
          if (!closed) term.writeln("\r\n\x1b[90m[соединение разорвано]\x1b[0m");
        };
      })();

      const sub = term.onData((d) => {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "i", d: enc(d) }));
      });
      const resizeTerminal = () => {
        if (host.clientHeight < 8 || host.clientWidth < 8) return;
        try {
          fit.fit();
        } catch {
        }
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "r", cols: term.cols, rows: term.rows }));
      };
      resizeRef.current = resizeTerminal;
      const obs = new ResizeObserver(resizeTerminal);
      obs.observe(host);

      dispose = () => {
        sub.dispose();
        obs.disconnect();
        ws?.close();
        term.dispose();
        termRef.current = null;
        if (resizeRef.current === resizeTerminal) resizeRef.current = null;
      };
    })();
    return () => { closed = true; dispose?.(); };
  }, [...deps, ready]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    let cancelled = false;
    void updateTerminalAppearance(term, appearance, () => !cancelled && termRef.current === term, () => resizeRef.current?.());
    return () => { cancelled = true; };
  }, [appearance, live]);

  useEffect(() => {
    if (focused) termRef.current?.focus();
  }, [focused, live]);

  return hostRef;
}

function useIsFocusedPane(id: string): boolean {
  return useApp((s) => s.dockOpen && s.dockSlots[s.dockFocus] === id);
}

function TerminalPane({ id, ctx, gen }: { id: string; ctx: string; gen: number }) {
  const aliases = useApp((s) => s.clusterAliases);

  const hostRef = useShellPane({
    deps: [ctx, gen],
    focused: useIsFocusedPane(id),
    setup: (term) => {
    const color = useApp.getState().theme === "dark" ? "\x1b[38;5;39m" : "\x1b[34m";
    const clusterName = clusterLabel(useApp.getState().clusterAliases, ctx);
    term.writeln(`${color}⎈ Терминал Kaptan — kubectl и helm работают с кластером "${clusterName}" (context ${ctx})\x1b[0m`);
    term.writeln("");
      const promptColor = clusterColor(useApp.getState().clusterAliases, ctx);
      const params = new URLSearchParams({ cols: String(term.cols), rows: String(term.rows), label: clusterName, ...(/^#[0-9a-f]{6}$/i.test(promptColor) ? { color: promptColor } : {}) });
      return { path: `/api/ctx/${encodeURIComponent(ctx)}/terminal?${params}` };
    },
  });

  return (
    <>
      <div className="flex h-[26px] shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-raised)] px-2.5">
        <span className="h-[6px] w-[6px] rounded-full" style={{ background: clusterColor(aliases, ctx) }} />
        <span className="mono truncate text-[11px] text-[var(--text-2)]">{clusterLabel(aliases, ctx)}</span>
        <div className="flex-1" />
        <IconBtn title="Переподключиться" className="h-[20px] w-[20px]" onClick={() => useApp.getState().reconnectTerminal(id)}>
          <RotateCw size={11} />
        </IconBtn>
      </div>
      <div ref={hostRef} className="min-h-0 flex-1 px-2 py-1" />
    </>
  );
}

function ExecPane({ id, refObj, initial, gen }: { id: string; refObj: ObjRef; initial?: string; gen: number }) {
  const aliases = useApp((s) => s.clusterAliases);
  const q = useQuery({
    queryKey: objectQueryKey(refObj.ctx, refObj.gvp, refObj.name, refObj.ns),
    queryFn: () => api.get(refObj.ctx, refObj.gvp, refObj.name, refObj.ns),
    retry: false,
  });
  const containers: string[] = useMemo(
    () => (q.data?.spec?.containers ?? []).map((c: { name: string }) => c.name),
    [q.data],
  );
  const [picked, setPicked] = useState(initial ?? "");
  const container = picked || containers[0] || "";
  const ready = !!container || q.isFetched;

  const hostRef = useShellPane({
    deps: [refObj.ctx, refObj.ns, refObj.name, container, gen],
    ready,
    focused: useIsFocusedPane(id),
    setup: () => {
      const params = new URLSearchParams({ ns: refObj.ns ?? "", pod: refObj.name });
      if (container) params.set("container", container);
      return {
        path: `/api/ctx/${encodeURIComponent(refObj.ctx)}/exec?${params}`,
        onOpen: (send, t) => {
          send({ t: "start", cmd: ["/bin/sh", "-c", "command -v bash >/dev/null 2>&1 && exec bash || exec sh"] });
          send({ t: "r", cols: t.cols, rows: t.rows });
        },
      };
    },
  });

  return (
    <>
      <div className="flex h-[26px] shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-raised)] px-2.5">
        <span className="h-[6px] w-[6px] rounded-full" style={{ background: clusterColor(aliases, refObj.ctx) }} />
        <span className="mono truncate text-[11px] text-[var(--text-2)]">
          {refObj.ns ? `${refObj.ns}/` : ""}
          {refObj.name}
        </span>
        {containers.length > 1 && (
          <select
            value={container}
            onChange={(e) => setPicked(e.target.value)}
            title="Container"
            className="mono h-[19px] rounded bg-[var(--bg-app)] hairline px-1 text-[10.5px] text-[var(--text-2)]"
          >
            {containers.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        )}
        <div className="flex-1" />
        {!ready && <Spinner size={11} />}
        <IconBtn title="Переподключиться" className="h-[20px] w-[20px]" onClick={() => useApp.getState().reconnectTerminal(id)}>
          <RotateCw size={11} />
        </IconBtn>
      </div>
      <div ref={hostRef} className="min-h-0 flex-1 px-2 py-1" />
    </>
  );
}

function LogsPane({ refObj, active }: { refObj: ObjRef; active: boolean }) {
  const q = useQuery({
    queryKey: objectQueryKey(refObj.ctx, refObj.gvp, refObj.name, refObj.ns),
    queryFn: () => api.get(refObj.ctx, refObj.gvp, refObj.name, refObj.ns),
    retry: false,
    refetchInterval: active ? 30_000 : false,
  });

  return (
    <>
      <div className="flex h-[26px] shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-raised)] px-2.5">
        <ScrollText size={11} className="text-[var(--text-3)]" />
        <span className="mono truncate text-[11px] text-[var(--text-2)]">
          {refObj.ns ? `${refObj.ns}/` : ""}
          {refObj.name}
        </span>
      </div>
      <div className="min-h-0 flex-1">
        {q.isLoading && !q.data ? (
          <div className="flex h-full items-center justify-center">
            <Spinner />
          </div>
        ) : (
          <LogsTab objRef={refObj} obj={q.data ?? null} active={active} />
        )}
      </div>
    </>
  );
}
