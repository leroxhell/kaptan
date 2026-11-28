import type { ReactNode } from "react";
import { searchMatchRanges } from "../lib/resourceSearch";

export function SearchHighlight({ text, words = [], ranges }: { text: string; words?: readonly string[]; ranges?: [number, number][] }) {
  const parts: ReactNode[] = [];
  let from = 0;
  for (const [start, end] of ranges ?? searchMatchRanges(text, words)) {
    parts.push(text.slice(from, start));
    parts.push(<mark key={start} className="rounded-sm bg-[var(--accent-soft)] text-[var(--accent)] font-semibold">{text.slice(start, end)}</mark>);
    from = end;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}
