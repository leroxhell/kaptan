import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { TerminalAppearance } from "../lib/consoleAppearance";
import { readyTerminalFont, terminalOptions, updateTerminalAppearance } from "../lib/terminalAppearance";

export default function TerminalAppearancePreview({ value }: { value: TerminalAppearance }) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<{ term: Terminal; resize: () => void } | null>(null);
  const current = useRef(value); current.current = value;
  const [live, setLive] = useState(0);
  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    void (async () => {
      const initial = current.current;
      const font = await readyTerminalFont(initial.fontFamily);
      if (disposed || !host.current) return;
      const term = new Terminal({ ...terminalOptions(initial, font), rows: 11, disableStdin: true, cursorBlink: false, scrollback: 0 });
      const fit = new FitAddon(); term.loadAddon(fit); term.open(host.current);
      if (term.textarea) { term.textarea.tabIndex = -1; term.textarea.setAttribute("aria-label", "Предпросмотр терминала (только пример вывода)"); }
      const resize = () => {
        if (!host.current || host.current.clientWidth <= 8) return;
        const dimensions = fit.proposeDimensions();
        if (dimensions) term.resize(dimensions.cols, Math.max(11, dimensions.rows));
      };
      resize(); instance.current = { term, resize }; setLive((n) => n + 1);
      const observer = new ResizeObserver(resize); observer.observe(host.current);
      cleanup = () => { observer.disconnect(); instance.current = null; term.dispose(); };
    })();
    return () => { disposed = true; cleanup?.(); };
  }, []);
  useEffect(() => {
    const active = instance.current;
    if (!active) return;
    let cancelled = false;
    const isCurrent = () => !cancelled && instance.current === active;
    void updateTerminalAppearance(active.term, value, isCurrent, active.resize).then(() => {
      if (!isCurrent()) return;
      const term = active.term;
      term.reset();
      term.write([
        "\x1b[34mТерминал Kaptan · предпросмотр\x1b[0m",
        "AaBb 0O 1lI {} => Жж Бб",
        "\x1b[32moperator\x1b[0m $ kubectl get pods",
        "NAME       READY  STATUS",
        "api-7d9f   1/1    \x1b[32mRunning\x1b[0m",
        "worker-55  0/1    \x1b[33mPending\x1b[0m",
        "legacy-6c  0/1    \x1b[31mError\x1b[0m",
        "\x1b[35mDEBUG\x1b[0m \x1b[36mconnected\x1b[0m",
        "Пример выделения",
        "\x1b[32moperator\x1b[0m $ ",
      ].join("\r\n"), () => {
        if (isCurrent()) term.select(0, term.buffer.active.baseY + term.buffer.active.cursorY - 1, 16);
      });
    });
    return () => { cancelled = true; };
  }, [value, live]);

  return <div ref={host} data-terminal-preview className="h-full min-h-[245px] overflow-hidden rounded-lg border border-black/15 shadow-inner" style={{ background: value.background }} />;
}
