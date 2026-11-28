export const isMacOS =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

export const MOD = isMacOS ? "⌘" : "Ctrl+";
export const SHIFT = isMacOS ? "⇧" : "Shift+";

export const kbd = (key: string) => `${MOD}${key}`;
