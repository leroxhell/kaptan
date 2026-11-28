import { Check } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "../lib/api";
import { MOD } from "../lib/platform";
import {
  HOVER_EVENT,
  ISLAND_UI_EVENT,
  islandPanelHeight,
  islandPick,
  islandSnapshot,
  type IslandCluster,
  type IslandUi,
} from "../lib/island";

const SHUT: IslandUi = { open: false, clusters: [], notch: { width: 179, height: 32 } };
const ROW = 30;

const PREVIEW: IslandUi = {
  open: false,
  notch: { width: 179, height: 32 },
  clusters: [
    { name: "prod-east", label: "Production", color: "#0ea5e9", active: true, ok: true, version: "v1.31.4" },
    { name: "staging", label: "Staging", color: "#22c55e", active: false, ok: true, version: "v1.30.8" },
    { name: "dev-sandbox", label: "dev-sandbox", color: "#f59e0b", active: false, ok: false, version: null },
  ],
};

export function IslandApp() {
  const [ui, setUi] = useState<IslandUi>(SHUT);
  const list = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const preview = !isTauri();
  const setOpen = (open: boolean) => setUi((current) => (current.open === open ? current : { ...current, open }));
  const [hovered, setHovered] = useState<number | null>(null);
  const lastHovered = useRef(0);
  if (hovered !== null) lastHovered.current = hovered;
  useEffect(() => {
    if (!isTauri()) return;
    const listening = listen<number | null>(HOVER_EVENT, ({ payload }) => setHovered(payload));
    return () => { void listening.then((stop) => stop()).catch(() => {}); };
  }, []);

  useLayoutEffect(() => {
    if (!isTauri()) {
      setUi(PREVIEW);
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      unlisten = await listen<IslandUi>(ISLAND_UI_EVENT, (event) => setUi(event.payload));
      if (disposed) {
        unlisten();
        return;
      }
      setUi(await islandSnapshot());
    })().catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    let reported = 0;
    const report = () => {
      const next = Math.ceil(ui.notch.height + element.offsetHeight);
      setHeight(next);
      if (isTauri() && next !== reported) {
        reported = next;
        void islandPanelHeight(next).catch(() => {});
      }
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ui.notch.height]);

  const [picked, setPicked] = useState<string | null>(null);
  const pick = (name: string, add: boolean) => {
    setPicked(name);
    window.setTimeout(() => setPicked((current) => (current === name ? null : current)), 260);
    if (preview) {
      setUi((current) => ({
        ...current,
        clusters: current.clusters.map((cluster) => ({
          ...cluster,
          active: add ? (cluster.name === name ? !cluster.active : cluster.active) : cluster.name === name,
        })),
      }));
      return;
    }
    void islandPick(name, add).catch(() => {});
  };

  const shape = { "--notch-w": `${ui.notch.width}px`, "--notch-h": `${ui.notch.height}px`, "--island-h": height ? `${height}px` : undefined } as CSSProperties;
  return (
    <>
      {preview && (
        <>
          <div aria-hidden="true" className="island-preview" style={shape} />
          {!ui.open && <div aria-hidden="true" className="island-collar" style={shape} onMouseEnter={() => setOpen(true)} />}
        </>
      )}
      <div className="island" data-open={ui.open} style={shape} onMouseLeave={preview ? () => setOpen(false) : undefined}>
      <div ref={list} className="island-list" role="listbox" aria-label="Кластеры" onMouseLeave={() => setHovered(null)}>
        {ui.clusters.length > 0 && (
          <div
            aria-hidden="true"
            className="island-highlight"
            data-on={hovered !== null}
            style={{ transform: `translateY(${lastHovered.current * ROW}px)` }}
          />
        )}
        {ui.clusters.map((cluster, index) => (
          <IslandRow
            key={cluster.name}
            cluster={cluster}
            index={index}
            picked={picked === cluster.name}
            onPick={pick}
            onHover={setHovered}
          />
        ))}
        {ui.clusters.length === 0 && <div className="island-empty">Context не настроены</div>}
      </div>
      </div>
    </>
  );
}

function IslandRow({
  cluster,
  index,
  picked,
  onPick,
  onHover,
}: {
  cluster: IslandCluster;
  index: number;
  picked: boolean;
  onPick: (name: string, add: boolean) => void;
  onHover: (index: number | null) => void;
}) {
  const letter = (cluster.label.trim().slice(0, 1) || "?").toUpperCase();
  return (
    <button
      type="button"
      role="option"
      aria-selected={cluster.active}
      className="island-row"
      data-active={cluster.active}
      data-picked={picked}
      style={{ "--i": index } as CSSProperties}
      title={`Перейти на кластер ${cluster.label} · ${MOD} — добавить или убрать из показа`}
      onMouseEnter={() => onHover(index)}
      onClick={(event) => onPick(cluster.name, event.metaKey || event.ctrlKey)}
    >
      <span className="island-badge" style={{ background: cluster.color }}>
        {letter}
      </span>
      <span className="island-label">{cluster.label}</span>
      {cluster.ok === false && <span className="island-dot" data-tone="red" title="Кластер недоступен" />}
      {cluster.ok === true && <span className="island-dot" data-tone="green" />}
      <span className="island-check">{cluster.active && <Check size={12} strokeWidth={3} />}</span>
    </button>
  );
}
