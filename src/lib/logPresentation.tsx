import type { CSSProperties, ReactNode } from "react";
import { parseAnsi } from "./ansi";
import { isDarkColor, type LogAppearance } from "./consoleAppearance";

export function logSurfaceStyle(value: LogAppearance): CSSProperties {
  const darkLogSurface = isDarkColor(value.background);
  return {
    background: value.background,
    color: value.foreground,
    fontFamily: value.fontFamily,
    fontSize: value.fontSize,
    lineHeight: value.lineHeight,
    "--log-error": value.error,
    "--log-warning": value.warning,
    "--log-info": value.info,
    "--log-debug": value.debug,
    "--log-trace": value.trace,
    "--log-ansi-default-bg": value.background,
    "--log-ansi-default-fg": value.foreground,
    "--log-ansi-black": darkLogSurface ? "#3b4048" : "#343a40",
    "--log-ansi-green": darkLogSurface ? "#69db7c" : "#2b8a3e",
    "--log-ansi-cyan": darkLogSurface ? "#3bc9db" : "#0b7285",
    "--log-ansi-white": darkLogSurface ? "#ced4da" : "#868e96",
    "--log-ansi-bright-black": darkLogSurface ? "#7f8793" : "#5c6370",
    "--log-ansi-bright-red": `color-mix(in srgb, ${value.error} 82%, ${darkLogSurface ? "white" : "black"})`,
    "--log-ansi-bright-green": darkLogSurface ? "#8ce99a" : "#2f9e44",
    "--log-ansi-bright-yellow": `color-mix(in srgb, ${value.warning} 82%, ${darkLogSurface ? "white" : "black"})`,
    "--log-ansi-bright-blue": `color-mix(in srgb, ${value.info} 82%, ${darkLogSurface ? "white" : "black"})`,
    "--log-ansi-bright-magenta": `color-mix(in srgb, ${value.debug} 82%, ${darkLogSurface ? "white" : "black"})`,
    "--log-ansi-bright-cyan": darkLogSurface ? "#66d9e8" : "#1098ad",
    "--log-ansi-bright-white": darkLogSurface ? "#ffffff" : "#212529",
    fontVariantLigatures: "none",
  } as CSSProperties;
}

const LOG_LEVEL_PATTERN = "\\b(fatal|panic|error|err|exception|failed|failure|warn|warning|info|debug|trace)\\b";

function logLevelColor(value: string): string {
  switch (value.toLowerCase()) {
    case "fatal":
    case "panic":
    case "error":
    case "err":
    case "exception":
    case "failed":
    case "failure":
      return "var(--log-error)";
    case "warn":
    case "warning":
      return "var(--log-warning)";
    case "info":
      return "var(--log-info)";
    case "debug":
      return "var(--log-debug)";
    default:
      return "var(--log-trace)";
  }
}

function highlightLogLevels(text: string, keyPrefix: string): ReactNode {
  const expression = new RegExp(LOG_LEVEL_PATTERN, "gi");
  const parts: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  for (const match of text.matchAll(expression)) {
    const index = match.index;
    const value = match[0];
    if (index > cursor) parts.push(text.slice(cursor, index));
    parts.push(
      <span key={`${keyPrefix}-level-${key++}`} style={{ color: logLevelColor(value) }}>
        {value}
      </span>,
    );
    cursor = index + value.length;
  }
  if (parts.length === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function highlight(text: string, term: string): ReactNode {
  const trimmed = term.trim();
  if (!trimmed) return highlightLogLevels(text, "line");
  const expression = new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const parts: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  for (const match of text.matchAll(expression)) {
    const index = match.index;
    const value = match[0];
    if (index > cursor) parts.push(highlightLogLevels(text.slice(cursor, index), `search-${key}-before`));
    parts.push(
      <mark key={key++} className="rounded-[2px] bg-[var(--yellow)] text-black px-[1px]">
        {text.slice(index, index + value.length)}
      </mark>,
    );
    cursor = index + value.length;
  }
  if (parts.length === 0) return highlightLogLevels(text, "line");
  if (cursor < text.length) parts.push(highlightLogLevels(text.slice(cursor), "search-after"));
  return parts;
}

export function renderLogText(text: string, term: string): ReactNode {
  const segments = parseAnsi(text);
  if (segments.length === 1 && Object.keys(segments[0].style).length === 0) {
    return highlight(segments[0].text, term);
  }
  return segments.map((segment, index) => (
    <span key={`ansi-${index}`} style={segment.style as CSSProperties}>
      {highlight(segment.text, term)}
    </span>
  ));
}
