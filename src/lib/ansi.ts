export interface AnsiTextStyle {
  color?: string;
  backgroundColor?: string;
  fontWeight?: number;
  fontStyle?: "italic";
  textDecoration?: string;
  opacity?: number;
}

export interface AnsiSegment {
  text: string;
  style: AnsiTextStyle;
}

interface AnsiState {
  foreground?: string;
  background?: string;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
  hidden: boolean;
  strike: boolean;
}

const ANSI_NORMAL = [
  "var(--log-ansi-black)",
  "var(--log-error)",
  "var(--log-ansi-green)",
  "var(--log-warning)",
  "var(--log-info)",
  "var(--log-debug)",
  "var(--log-ansi-cyan)",
  "var(--log-ansi-white)",
] as const;

const ANSI_BRIGHT = [
  "var(--log-ansi-bright-black)",
  "var(--log-ansi-bright-red)",
  "var(--log-ansi-bright-green)",
  "var(--log-ansi-bright-yellow)",
  "var(--log-ansi-bright-blue)",
  "var(--log-ansi-bright-magenta)",
  "var(--log-ansi-bright-cyan)",
  "var(--log-ansi-bright-white)",
] as const;

const ANSI_OR_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

function initialState(): AnsiState {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
    hidden: false,
    strike: false,
  };
}

function renderedStyle(state: AnsiState): AnsiTextStyle {
  const style: AnsiTextStyle = {};
  if (state.inverse) {
    style.color = state.background ?? "var(--log-ansi-default-bg)";
    style.backgroundColor = state.foreground ?? "var(--log-ansi-default-fg)";
  } else {
    if (state.foreground) style.color = state.foreground;
    if (state.background) style.backgroundColor = state.background;
  }
  if (state.bold) style.fontWeight = 600;
  if (state.italic) style.fontStyle = "italic";
  if (state.underline || state.strike) {
    style.textDecoration = [state.underline ? "underline" : "", state.strike ? "line-through" : ""]
      .filter(Boolean)
      .join(" ");
  }
  if (state.hidden) style.opacity = 0;
  else if (state.dim) style.opacity = 0.62;
  return style;
}

function ansi256(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 8) return ANSI_NORMAL[index];
  if (index < 16) return ANSI_BRIGHT[index - 8];
  if (index < 232) {
    const value = index - 16;
    const levels = [0, 95, 135, 175, 215, 255];
    const red = levels[Math.floor(value / 36)];
    const green = levels[Math.floor((value % 36) / 6)];
    const blue = levels[value % 6];
    return `rgb(${red} ${green} ${blue})`;
  }
  const gray = 8 + (index - 232) * 10;
  return `rgb(${gray} ${gray} ${gray})`;
}

function rgb(red: number, green: number, blue: number): string | undefined {
  if (![red, green, blue].every((value) => Number.isFinite(value))) return undefined;
  const clamp = (value: number) => Math.min(255, Math.max(0, Math.round(value)));
  return `rgb(${clamp(red)} ${clamp(green)} ${clamp(blue)})`;
}

function applyExtendedColor(values: number[], index: number): { color?: string; end: number } {
  const mode = values[index + 1];
  if (mode === 5) return { color: ansi256(values[index + 2]), end: index + 2 };
  if (mode === 2) {
    let start = index + 2;
    if (!Number.isFinite(values[start])) start += 1;
    return { color: rgb(values[start], values[start + 1], values[start + 2]), end: start + 2 };
  }
  return { end: index };
}

function applySgr(body: string, state: AnsiState): AnsiState {
  const values = (body === "" ? ["0"] : body.split(/[;:]/)).map((value) =>
    value === "" ? Number.NaN : Number.parseInt(value, 10),
  );
  if (values.length === 1 && !Number.isFinite(values[0])) values[0] = 0;

  let next = { ...state };
  for (let index = 0; index < values.length; index += 1) {
    const code = Number.isFinite(values[index]) ? values[index] : 0;
    if (code === 0) next = initialState();
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4 || code === 21) next.underline = true;
    else if (code === 7) next.inverse = true;
    else if (code === 8) next.hidden = true;
    else if (code === 9) next.strike = true;
    else if (code === 22) {
      next.bold = false;
      next.dim = false;
    } else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 27) next.inverse = false;
    else if (code === 28) next.hidden = false;
    else if (code === 29) next.strike = false;
    else if (code >= 30 && code <= 37) next.foreground = ANSI_NORMAL[code - 30];
    else if (code === 38) {
      const extended = applyExtendedColor(values, index);
      if (extended.color) next.foreground = extended.color;
      index = extended.end;
    } else if (code === 39) next.foreground = undefined;
    else if (code >= 40 && code <= 47) next.background = ANSI_NORMAL[code - 40];
    else if (code === 48) {
      const extended = applyExtendedColor(values, index);
      if (extended.color) next.background = extended.color;
      index = extended.end;
    } else if (code === 49) next.background = undefined;
    else if (code >= 90 && code <= 97) next.foreground = ANSI_BRIGHT[code - 90];
    else if (code >= 100 && code <= 107) next.background = ANSI_BRIGHT[code - 100];
  }
  return next;
}

function controlStringEnd(value: string, start: number): number {
  for (let index = start; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 0x07) return index + 1;
    if (value.charCodeAt(index) === 0x9c) return index + 1;
    if (value.charCodeAt(index) === 0x1b && value[index + 1] === "\\") return index + 2;
  }
  return value.length;
}

function csiEnd(value: string, start: number): number {
  for (let index = start; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) return index;
  }
  return -1;
}

export function parseAnsi(value: string): AnsiSegment[] {
  if (!ANSI_OR_CONTROL.test(value)) return value ? [{ text: value, style: {} }] : [];
  const segments: AnsiSegment[] = [];
  let state = initialState();
  let buffer = "";

  const flush = () => {
    if (!buffer) return;
    segments.push({ text: buffer, style: renderedStyle(state) });
    buffer = "";
  };

  for (let index = 0; index < value.length; ) {
    const code = value.charCodeAt(index);

    if ((code === 0x1b && value[index + 1] === "[") || code === 0x9b) {
      const bodyStart = index + (code === 0x1b ? 2 : 1);
      const end = csiEnd(value, bodyStart);
      if (end < 0) break;
      flush();
      if (value[end] === "m") state = applySgr(value.slice(bodyStart, end), state);
      index = end + 1;
      continue;
    }

    if (code === 0x1b) {
      flush();
      const next = value[index + 1];
      if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
        index = controlStringEnd(value, index + 2);
      } else {
        index += next === "(" || next === ")" ? 3 : 2;
      }
      continue;
    }

    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      flush();
      index = controlStringEnd(value, index + 1);
      continue;
    }

    if ((code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      index += 1;
      continue;
    }

    buffer += value[index];
    index += 1;
  }

  flush();
  return segments;
}

export function stripAnsi(value: string): string {
  if (!ANSI_OR_CONTROL.test(value)) return value;
  return parseAnsi(value).map((segment) => segment.text).join("");
}
