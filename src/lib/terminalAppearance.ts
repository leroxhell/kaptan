import type { ITerminalOptions, Terminal } from "@xterm/xterm";
import { terminalPalette, type TerminalAppearance } from "./consoleAppearance";
import { loadConsoleFont, SYSTEM_MONO, withSymbolFallbacks } from "./consoleFonts";

export function terminalOptions(value: TerminalAppearance, fontFamily = value.fontFamily): ITerminalOptions {
  return {
    fontFamily: withSymbolFallbacks(fontFamily),
    fontSize: value.fontSize,
    lineHeight: value.lineHeight,
    fontWeight: 400,
    fontWeightBold: 700,
    theme: terminalPalette(value),
    allowProposedApi: true,
  };
}

export async function readyTerminalFont(fontFamily: string): Promise<string> {
  try { await loadConsoleFont(fontFamily); return fontFamily; }
  catch { return SYSTEM_MONO; }
}

export async function updateTerminalAppearance(
  term: Pick<Terminal, "options" | "rows" | "clearTextureAtlas" | "refresh">,
  value: TerminalAppearance,
  isCurrent: () => boolean,
  resize: () => void,
) {
  const fontFamily = await readyTerminalFont(value.fontFamily);
  if (!isCurrent()) return;
  term.options = terminalOptions(value, fontFamily);
  term.clearTextureAtlas();
  term.refresh(0, term.rows - 1);
  resize();
}
