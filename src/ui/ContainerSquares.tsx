import type { K8sObject } from "../lib/api";
import { containerBoxes, type Tone } from "../lib/podstatus";
import { HoverCard } from "./prims";

const BOX_COLOR: Record<Tone, string> = {
  green: "var(--green)",
  red: "var(--red)",
  yellow: "var(--yellow)",
  blue: "var(--blue)",
  gray: "var(--text-3)",
};

const MAX_BOXES = 8;

export function ContainerSquares({ pod }: { pod: K8sObject }) {
  const boxes = containerBoxes(pod);
  if (!boxes.length) return <span className="text-[var(--text-3)]">—</span>;
  const shown = boxes.slice(0, MAX_BOXES);
  const hidden = boxes.length - shown.length;

  return (
    <span className="flex items-center gap-[3px]">
      {shown.map((box, index) => {
        const separator = box.title.indexOf(" — ");
        const status = separator >= 0 ? box.title.slice(separator + 3) : box.title;
        return (
          <HoverCard
            key={`${box.name}-${index}`}
            delayMs={160}
            width={280}
            focusable={false}
            content={
              <div className="flex items-start gap-2">
                <span
                  className="mt-1 shrink-0 rounded-[2px]"
                  style={{
                    width: 9,
                    height: 9,
                    background: box.init ? "transparent" : BOX_COLOR[box.tone],
                    border: box.init ? `1.5px solid ${BOX_COLOR[box.tone]}` : undefined,
                  }}
                />
                <div className="min-w-0">
                  <div className="truncate font-medium text-[var(--text)]">
                    {box.init ? "Init container" : "Container"} · {box.name}
                  </div>
                  <div className="text-[var(--text-2)]">{status}</div>
                </div>
              </div>
            }
          >
            <span
              aria-label={box.title}
              className="shrink-0 rounded-[2px]"
              style={{
                width: 9,
                height: 9,
                background: box.init ? "transparent" : BOX_COLOR[box.tone],
                border: box.init ? `1.5px solid ${BOX_COLOR[box.tone]}` : undefined,
              }}
            />
          </HoverCard>
        );
      })}
      {hidden > 0 && <span className="text-[10.5px] text-[var(--text-3)] tabular-nums">+{hidden}</span>}
    </span>
  );
}
