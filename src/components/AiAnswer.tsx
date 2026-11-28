import { Children, cloneElement, isValidElement, memo, useMemo, type ReactElement, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { AiEvidence, AiSource } from "../lib/aiChat";
import type { EvidenceSelection } from "./AiEvidence";

const allowedElements = ["p", "strong", "em", "del", "code", "pre", "blockquote", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "br", "table", "thead", "tbody", "tr", "th", "td", "a"];
const remarkPlugins = [remarkGfm];
const noUrl = () => undefined;

export function evidenceReference(part: string, evidence: Map<string, AiEvidence>): EvidenceSelection | undefined {
  const match = /^\[(E\d+)(?::(\d+)(?:-(\d+))?)?\]$/.exec(part);
  const snapshot = match && evidence.get(match[1]);
  if (!match || !snapshot) return;
  const start = match[2] ? Number(match[2]) : undefined;
  const end = match[3] ? Number(match[3]) : start;
  if (start != null && (start < 1 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end! < start || end! > snapshot.text.split("\n").length)) return;
  return { evidence: snapshot, start, end };
}
function sourceReferences(children: ReactNode, sources: Map<string, AiSource>, open: (source: AiSource) => void, evidence: Map<string, AiEvidence>, openEvidence?: (selection: EvidenceSelection) => void): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === "string") return child.split(/(\[(?:R\d+(?:-(?:logs|events|yaml))?|E\d+(?::\d+(?:-\d+)?)?)\])/g).map((part, i) => {
      const selection = evidenceReference(part, evidence);
      if (selection && openEvidence) return <button type="button" key={i} className="rounded bg-[var(--accent-soft)] px-1 font-medium text-[var(--accent)] hover:underline" title={`Собранные данные · ${selection.evidence.title}`} onClick={() => openEvidence(selection)}>{part}</button>;
      const id = /^\[(R\d+)(?:-(?:logs|events|yaml))?\]$/.exec(part)?.[1];
      const source = id ? sources.get(id) : undefined;
      return source ? <button type="button" key={i} className="rounded px-0.5 font-medium text-[var(--accent)] hover:underline" title={`${source.ctx} · ${source.ns ?? "уровень кластера"} · ${source.name}`} onClick={() => open(source)}>{part}</button> : part;
    });
    if (!isValidElement(child)) return child;
    const element = child as ReactElement<{ children?: ReactNode; node?: { tagName?: string } }>;
    if (["code", "pre", "a", "button"].includes(element.props.node?.tagName ?? String(child.type))) return child;
    return cloneElement(element, {}, sourceReferences(element.props.children, sources, open, evidence, openEvidence));
  });
}

export const AiAnswer = memo(function AiAnswer({ text, sources, evidence, onOpenSource, onOpenEvidence }: { text: string; sources: AiSource[]; evidence?: AiEvidence[]; onOpenSource: (source: AiSource) => void; onOpenEvidence?: (selection: EvidenceSelection) => void }) {
  const components = useMemo<Components>(() => {
    const known = new Map(sources.map((s) => [s.id, s]));
    const snapshots = new Map((evidence ?? []).filter((e) => known.has(e.resource_id)).map((e) => [e.id, e]));
    const refs = (children: ReactNode) => sourceReferences(children, known, onOpenSource, snapshots, onOpenEvidence);
    const heading = ({ children }: { children?: ReactNode }) => <h3>{refs(children)}</h3>;
    return {
      p: ({ children }) => <p>{refs(children)}</p>,
      li: ({ children }) => <li>{refs(children)}</li>,
      h1: heading, h2: heading, h3: heading, h4: heading, h5: heading, h6: heading,
      td: ({ children }) => <td>{refs(children)}</td>,
      th: ({ children }) => <th>{refs(children)}</th>,
      table: ({ children }) => <div className="ai-answer-table" tabIndex={0} role="region" aria-label="Таблица в ответе AI"><table>{children}</table></div>,
      pre: ({ children }) => <pre tabIndex={0} aria-label="Фрагмент кода или лога">{children}</pre>,
      a: ({ children }) => <span>{children}</span>,
      code: ({ children }) => <code>{children}</code>,
    };
  }, [sources, evidence, onOpenSource, onOpenEvidence]);
  return <div className="ai-answer"><Markdown remarkPlugins={remarkPlugins} allowedElements={allowedElements} skipHtml urlTransform={noUrl} components={components}>{text}</Markdown></div>;
});
