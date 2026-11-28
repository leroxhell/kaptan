import {
  ArrowDownToLine,
  Download,
  Copy,
  MessageCircle,
  Eraser,
  Pause,
  Play,
  RefreshCw,
  Search,
  WrapText,
} from "lucide-react";
import { clsx } from "clsx";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { K8sObject } from "../../lib/api";
import { LogStreams, MAX_LOG_STREAMS } from "../../lib/logStreams";
import { appendLogLines, MAX_LOG_LINES } from "../../lib/logBuffer";
import { useVirtualizer } from "@tanstack/react-virtual";
import { resolveLogAppearance } from "../../lib/consoleAppearance";
import { stripAnsi } from "../../lib/ansi";
import { logSurfaceStyle, renderLogText } from "../../lib/logPresentation";
import { useConsoleFont } from "../../ui/useConsoleFont";
import { useFindScope } from "../../lib/findScope";
import { colorHash } from "../../lib/format";
import { podsForWorkload } from "../../lib/workload";
import { RES } from "../../data/registry";
import { pool } from "../../data/watch";
import { useApp, type ObjRef } from "../../store/app";
import { IconBtn, noAutoText, Spinner } from "../../ui/prims";
import { selectorOf } from "./OverviewTab";
import { ContextMenu, useContextMenu } from "../../ui/ContextMenu";
import { MenuItem } from "../../ui/prims";
import { writeClipboardText } from "../../lib/clipboard";
import { selectedLogRange, uniqueLogSources, type SelectedLogs } from "../../lib/logSelection";
import { useAiPanel } from "../../store/aiPanel";

interface Line {
  pod: string;
  uid?: string;
  container: string;
  timestamp?: string;
  text: string;
  id: number;
}

type ContainerKind = "container" | "init" | "ephemeral";

interface ContainerOption {
  name: string;
  kind: ContainerKind;
}

type StreamStatus = "connecting" | "live" | "complete" | "disconnected" | "error";

interface StreamInfo {
  status: StreamStatus;
  error?: string;
}

interface StreamTarget {
  pod: string;
  container: string;
  key: string;
  uid?: string;
}

const MAX_LINES = MAX_LOG_LINES;
const ALL_CONTAINERS = "__all_containers__";

function usePodTargets(objRef: ObjRef, obj: K8sObject | null): { name: string; uid?: string; restarts: number }[] {
  const [bumpV, bump] = useState(0);
  const needJobs = objRef.gvp.kind === "CronJob";
  useEffect(() => {
    if (objRef.gvp.kind === "Pod") return;
    const unsubs = [pool.subscribe(objRef.ctx, RES.pods.gvp, () => bump((v) => v + 1), objRef.ns)];
    if (needJobs) unsubs.push(pool.subscribe(objRef.ctx, RES.jobs.gvp, () => bump((v) => v + 1), objRef.ns));
    return () => unsubs.forEach((unsubscribe) => unsubscribe());
  }, [objRef.ctx, objRef.ns, objRef.gvp.kind, needJobs]);

  return useMemo(() => {
    if (objRef.gvp.kind === "Pod") return [{ name: objRef.name, uid: obj?.metadata.uid ?? objRef.uid, restarts: [...(obj?.status?.containerStatuses ?? []), ...(obj?.status?.initContainerStatuses ?? [])].reduce((sum: number, c: any) => sum + (c.restartCount ?? 0), 0) }];
    if (!obj) return [];
    const inNs = (item: K8sObject) => (item.metadata.namespace ?? null) === (objRef.ns ?? null);
    const pods = [...pool.get(objRef.ctx, RES.pods.gvp, objRef.ns).items.values()].filter(inNs);
    const jobs = needJobs ? [...pool.get(objRef.ctx, RES.jobs.gvp, objRef.ns).items.values()].filter(inNs) : [];
    return podsForWorkload(obj, selectorOf(obj), pods, jobs).map((pod) => ({ name: pod.metadata.name, uid: pod.metadata.uid, restarts: [...(pod.status?.containerStatuses ?? []), ...(pod.status?.initContainerStatuses ?? [])].reduce((sum: number, c: any) => sum + (c.restartCount ?? 0), 0) }));
  }, [objRef, obj, needJobs, bumpV]);
}

function containerOptionsFor(objRef: ObjRef, obj: K8sObject | null): ContainerOption[] {
  const spec =
    objRef.gvp.kind === "Pod"
      ? obj?.spec
      : obj?.spec?.template?.spec ?? obj?.spec?.jobTemplate?.spec?.template?.spec;
  const raw: ContainerOption[] = [
    ...(spec?.containers ?? []).map((item: any) => ({ name: item.name, kind: "container" as const })),
    ...(spec?.initContainers ?? []).map((item: any) => ({ name: item.name, kind: "init" as const })),
    ...(spec?.ephemeralContainers ?? []).map((item: any) => ({ name: item.name, kind: "ephemeral" as const })),
  ];
  return raw.filter((item, index) => raw.findIndex((candidate) => candidate.name === item.name) === index);
}

const cappedAppend = appendLogLines<Line>;

function splitKubernetesTimestamp(value: string): Pick<Line, "timestamp" | "text"> {
  const match = /^(\d{4}-\d{2}-\d{2}T\S+)\s(.*)$/.exec(value);
  return match ? { timestamp: match[1], text: match[2] } : { text: value };
}

const factsCache = new WeakMap<Line, { text: string; error: boolean; warning: boolean }>();
function lineFacts(line: Line) {
  let facts = factsCache.get(line);
  if (!facts) {
    const text = stripAnsi(line.text).toLowerCase();
    facts = {
      text,
      error: /\b(error|err|fatal|panic|exception|fail(ed|ure)?)\b/.test(text) || text.startsWith("⚠"),
      warning: /\b(warn(ing)?)\b/.test(text),
    };
    factsCache.set(line, facts);
  }
  return facts;
}

function displayedLineText(line: Line, timestamps: boolean): string {
  return timestamps && line.timestamp ? `${line.timestamp} ${line.text}` : line.text;
}

export function LogsTab({
  objRef,
  obj,
  active = true,
}: {
  objRef: ObjRef;
  obj: K8sObject | null;
  active?: boolean;
}) {
  const theme = useApp((state) => state.theme);
  const savedAppearance = useApp((state) => state.logAppearance);
  const appearance = resolveLogAppearance(savedAppearance, theme);
  const font = useConsoleFont(appearance.fontFamily);
  const pods = usePodTargets(objRef, obj);
  const podsKey = JSON.stringify(pods.slice().sort((a, b) => a.name.localeCompare(b.name)));
  const containers = useMemo(() => containerOptionsFor(objRef, obj), [objRef, obj]);

  const [container, setContainer] = useState<string>("");
  const [paused, setPaused] = useState(false);
  const [timestamps, setTimestamps] = useState(false);
  const [previous, setPrevious] = useState(false);
  const [range, setRange] = useState<string>("300");
  const [wrap, setWrap] = useState(false);
  const [filter, setFilter] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [warningsOnly, setWarningsOnly] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [streams, setStreams] = useState<Record<string, StreamInfo>>({});
  const [retryKey, setRetryKey] = useState(0);
  const [pausedLineCount, setPausedLineCount] = useState(0);
  const [unreadLineCount, setUnreadLineCount] = useState(0);
  const menu = useContextMenu();
  const [selection, setSelection] = useState<SelectedLogs | null>(null);
  const selectionMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (menu.pos) selectionMenuRef.current?.querySelector<HTMLButtonElement>("button")?.focus(); }, [menu.pos]);
  const idRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const pausedRef = useRef(false);
  const pausedLinesRef = useRef<Line[]>([]);
  const activeRef = useRef(active);
  const inactiveLinesRef = useRef<Line[]>([]);
  activeRef.current = active;

  const selectedContainerExists = containers.some((item) => item.name === container);
  const activeContainer =
    container === ALL_CONTAINERS && containers.length > 1
      ? ALL_CONTAINERS
      : selectedContainerExists
        ? container
        : containers[0]?.name ?? "";
  const streamContainers = useMemo(
    () =>
      activeContainer === ALL_CONTAINERS
        ? containers.map((item) => item.name)
        : [activeContainer],
    [activeContainer, containers],
  );
  const targets = useMemo<StreamTarget[]>(() =>
    (JSON.parse(podsKey) as typeof pods).flatMap((pod) => streamContainers.map((container) => ({
      pod: pod.name, uid: pod.uid, container, key: JSON.stringify([pod.name, pod.uid, pod.restarts, container]),
    }))), [podsKey, streamContainers]);
  const targetKey = JSON.stringify(targets);
  const manager = useRef<LogStreams | null>(null);
  const sourceKey = JSON.stringify({
    ctx: objRef.ctx,
    ns: objRef.ns ?? "",
    containers: streamContainers,
    range,
    previous,
    resource: `${objRef.gvp.kind}/${objRef.name}`,
  });

  useEffect(() => { menu.close(); setSelection(null); }, [sourceKey, filter, errorsOnly, warningsOnly, active]);

  const clearBufferedLines = () => {
    pausedLinesRef.current = [];
    inactiveLinesRef.current = [];
    setPausedLineCount(0);
    setUnreadLineCount(0);
  };

  const clearLogs = () => {
    setLines([]);
    clearBufferedLines();
    stickRef.current = true;
  };

  const setPausedSafely = (next: boolean) => {
    pausedRef.current = next;
    setPaused(next);
    if (next) return;

    const pending = pausedLinesRef.current.splice(0, pausedLinesRef.current.length);
    setPausedLineCount(0);
    setUnreadLineCount(0);
    stickRef.current = true;
    if (pending.length) setLines((current) => cappedAppend(current, pending));
    requestAnimationFrame(() => {
      const element = scrollRef.current;
      if (element) element.scrollTop = element.scrollHeight;
    });
  };

  useEffect(() => {
    setLines([]);
    pausedLinesRef.current = [];
    inactiveLinesRef.current = [];
    setPausedLineCount(0);
    setUnreadLineCount(0);
    pausedRef.current = false;
    setPaused(false);
    stickRef.current = true;
  }, [sourceKey]);

  useEffect(() => {
    if (!active) return;
    const pending = inactiveLinesRef.current.splice(0, inactiveLinesRef.current.length);
    if (!pending.length) return;
    if (pausedRef.current) {
      pausedLinesRef.current = cappedAppend(pausedLinesRef.current, pending);
      setPausedLineCount(pausedLinesRef.current.length);
      return;
    }
    setLines((current) => cappedAppend(current, pending));
    if (!stickRef.current) {
      setUnreadLineCount((current) => Math.min(MAX_LINES, current + pending.length));
    }
  }, [active]);

  useEffect(() => {
    let buffer: Line[] = [];
    const flush = () => {
      if (!buffer.length) return;
      const chunk = buffer; buffer = [];
      if (!activeRef.current) { inactiveLinesRef.current = cappedAppend(inactiveLinesRef.current, chunk); return; }
      if (pausedRef.current) {
        pausedLinesRef.current = cappedAppend(pausedLinesRef.current, chunk);
        setPausedLineCount(pausedLinesRef.current.length); return;
      }
      setLines((current) => cappedAppend(current, chunk));
      if (!stickRef.current) setUnreadLineCount((current) => Math.min(MAX_LINES, current + chunk.length));
    };
    const streams = new LogStreams({ ctx: objRef.ctx, ns: objRef.ns ?? "", range, previous,
      line: (target, text) => {
        buffer.push({ pod: target.pod, uid: target.uid, container: target.container, ...splitKubernetesTimestamp(text), id: idRef.current++ });
        if (buffer.length >= 100) { buffer = cappedAppend([], buffer); flush(); }
      },
      status: (key, info) => setStreams((current) => ({ ...current, [key]: info })),
    });
    setStreams({});
    manager.current = streams;
    const timer = setInterval(flush, 150);
    return () => { streams.close(); clearInterval(timer); manager.current = null; };
  }, [sourceKey, retryKey]);

  useEffect(() => {
    const selected = targets.slice(0, MAX_LOG_STREAMS);
    setStreams((current) => Object.fromEntries(selected.map((t) => [t.key, current[t.key] ?? { status: "connecting" }])));
    manager.current?.reconcile(selected);
  }, [sourceKey, retryKey, targetKey]);

  useEffect(() => {
    if (stickRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [lines]);

  const shown = useMemo(() => {
    const term = filter.trim().toLowerCase();
    const severityFilter = errorsOnly || warningsOnly;
    if (!term && !severityFilter) return lines;
    return lines.filter((line) => {
      const facts = lineFacts(line);
      if (
        term &&
        !facts.text.includes(term) &&
        !line.pod.toLowerCase().includes(term) &&
        !line.container.toLowerCase().includes(term)
      ) {
        return false;
      }
      if (severityFilter && !((errorsOnly && facts.error) || (warningsOnly && facts.warning))) return false;
      return true;
    });
  }, [lines, filter, errorsOnly, warningsOnly]);

  const linePods = useMemo(() => new Set(lines.map((line) => line.pod)).size, [lines]);
  const multiPod = pods.length > 1 || linePods > 1;
  const multiContainer = streamContainers.filter(Boolean).length > 1;
  const streamValues = Object.values(streams);
  const liveStreams = streamValues.filter((stream) => stream.status === "live").length;
  const connectingStreams = streamValues.filter((stream) => stream.status === "connecting").length;
  const failedStreams = streamValues.filter(
    (stream) => stream.status === "error" || stream.status === "disconnected",
  );
  const completedStreams = streamValues.filter((stream) => stream.status === "complete").length;
  const connection = connectionState(
    Math.min(targets.length, MAX_LOG_STREAMS),
    liveStreams,
    connectingStreams,
    failedStreams.length,
    completedStreams,
    paused,
  );
  const connectionErrors = failedStreams.map((stream) => stream.error).filter(Boolean).join("\n");
  const newLineCount = paused ? pausedLineCount : unreadLineCount;

  const activeContainerOption = containers.find((item) => item.name === activeContainer);
  const restartCount =
    objRef.gvp.kind === "Pod" && obj && activeContainerOption
      ? restartCountFor(obj, activeContainerOption)
      : 0;
  const canShowPrevious = objRef.gvp.kind === "Pod" && activeContainer !== ALL_CONTAINERS && restartCount > 0;

  const jumpToBottom = () => {
    if (paused) {
      setPausedSafely(false);
      return;
    }
    stickRef.current = true;
    setUnreadLineCount(0);
    const element = scrollRef.current;
    if (element) element.scrollTo({ top: element.scrollHeight });
  };

  const changeContainer = (next: string) => {
    setPrevious(false);
    setContainer(next);
  };

  const reconnect = () => {
    setRetryKey((value) => value + 1);
  };

  const rootRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const findInLogs = useCallback(() => {
    filterRef.current?.focus();
    filterRef.current?.select();
  }, []);
  useFindScope(rootRef, findInLogs);

  return (
    <div ref={rootRef} className="flex h-full flex-col">
      <div className="flex items-center gap-2.5 px-5 py-2 shrink-0 flex-wrap">
        {containers.length > 1 && (
          <select
            value={activeContainer}
            onChange={(event) => changeContainer(event.target.value)}
            className="h-6.5 rounded-md bg-[var(--bg-raised)] hairline px-1.5 text-[12px]"
            style={{ height: 26 }}
            title="Container, чьи Logs показаны"
          >
            <option value={ALL_CONTAINERS}>Все containers</option>
            <ContainerOptions options={containers} kind="container" label="Containers" />
            <ContainerOptions options={containers} kind="init" label="Init containers" />
            <ContainerOptions options={containers} kind="ephemeral" label="Ephemeral containers" />
          </select>
        )}
        <div className="relative">
          <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
          <input
            {...noAutoText}
            ref={filterRef}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Поиск в Logs…"
            className="h-6.5 w-52 rounded-md bg-[var(--bg-raised)] hairline pl-6.5 pr-2 text-[12px] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]"
            style={{ height: 26, paddingLeft: 24 }}
          />
        </div>
        <select
          value={range}
          onChange={(event) => setRange(event.target.value)}
          title="История запрашивается для каждого источника. Буфер в памяти хранит до 8000 строк и 2 млн символов."
          className="h-6.5 rounded-md bg-[var(--bg-raised)] hairline px-1.5 text-[12px]"
          style={{ height: 26 }}
        >
          <option value="300">последние 300 строк</option>
          <option value="1000">последние 1000 строк</option>
          <option value="2000">последние 2000 строк</option>
          <option value="s300">последние 5 мин</option>
          <option value="s900">последние 15 мин</option>
          <option value="s3600">последний час</option>
        </select>
        <SevToggle label="Error" tone="red" active={errorsOnly} onClick={() => setErrorsOnly((value) => !value)} />
        <SevToggle
          label="Warning"
          tone="yellow"
          active={warningsOnly}
          onClick={() => setWarningsOnly((value) => !value)}
        />
        <button
          type="button"
          onClick={() => setPausedSafely(!paused)}
          disabled={targets.length === 0}
          className={clsx(
            "inline-flex h-[26px] items-center gap-1.5 rounded-md px-2 text-[12px] font-medium hairline transition-colors disabled:opacity-40",
            paused
              ? "bg-[var(--accent-soft)] text-[var(--accent)]"
              : "bg-[var(--bg-raised)] text-[var(--text-2)] hover:bg-[var(--bg-hover)]",
          )}
          title={paused ? "Resume и показать накопленные строки" : "Pause вывода без отключения от потока"}
        >
          {paused ? <Play size={12} /> : <Pause size={12} />}
          {paused ? "Resume" : "Pause"}
        </button>
        <label className="flex items-center gap-1.5 text-[12px] text-[var(--text-2)] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={timestamps}
            onChange={(event) => setTimestamps(event.target.checked)}
            className="accent-[var(--accent)]"
          />
          Метки времени
        </label>
        <div className="flex-1" />
        <span className="text-[11.5px] text-[var(--text-3)] tabular-nums">
          Pod: {pods.length} · строк: {shown.length}
        </span>
        <span
          className="inline-flex h-[22px] items-center gap-1.5 rounded-full px-2 text-[11.5px] font-medium"
          style={{ color: connection.color, background: connection.background }}
          title={connectionErrors || connection.label}
        >
          <span
            className={clsx("h-1.5 w-1.5 rounded-full", connection.pulse && "animate-pulse")}
            style={{ background: connection.color }}
          />
          {connection.label}
        </span>
        <IconBtn title="Переподключить потоки; загруженная история сохранится" onClick={reconnect} disabled={targets.length === 0}>
          <RefreshCw size={13} />
        </IconBtn>
        <IconBtn title="Перенос строк" active={wrap} onClick={() => setWrap((value) => !value)}>
          <WrapText size={13} />
        </IconBtn>
        <IconBtn title="Очистить" onClick={clearLogs}>
          <Eraser size={13} />
        </IconBtn>
        <IconBtn title="Прокрутить вниз" onClick={jumpToBottom}>
          <ArrowDownToLine size={13} />
        </IconBtn>
        <IconBtn
          title="Скачать показанные Logs"
          onClick={() => {
            const content = shown
              .map((line) => {
                const scope = [multiPod ? `[${line.pod}]` : "", multiContainer ? `[${line.container}]` : ""]
                  .filter(Boolean)
                  .join(" ");
                const text = stripAnsi(displayedLineText(line, timestamps));
                return scope ? `${scope} ${text}` : text;
              })
              .join("\n");
            const blob = new Blob([content], { type: "text/plain" });
            const anchor = document.createElement("a");
            anchor.href = URL.createObjectURL(blob);
            anchor.download = `${objRef.name}-${activeContainer === ALL_CONTAINERS ? "all-containers" : activeContainer || "logs"}-logs.txt`;
            anchor.click();
            URL.revokeObjectURL(anchor.href);
          }}
        >
          <Download size={13} />
        </IconBtn>
      </div>

      {objRef.gvp.kind === "Pod" && activeContainer !== ALL_CONTAINERS && (canShowPrevious || previous) && (
        <div className="flex shrink-0 items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--yellow-soft)] px-5 py-1.5 text-[11.8px] text-[var(--yellow)]">
          <span>
            {previous
              ? `Показаны Logs предыдущего запуска ${activeContainer}`
              : `Число restart у ${activeContainer}: ${restartCount}`}
          </span>
          <button
            type="button"
            onClick={() => setPrevious((value) => !value)}
            className="rounded px-1.5 py-0.5 font-medium hover:bg-[var(--bg-hover)]"
          >
            {previous ? "Вернуться к текущим Logs" : "Показать предыдущие Logs"}
          </button>
        </div>
      )}

      <div className="relative flex-1 min-h-0 border-t border-[var(--border-subtle)]">
        <div
          ref={scrollRef}
          aria-label="Logs container"
          onMouseDown={(event) => {
            if (event.button === 2 && selectedLogRange(event.currentTarget, window.getSelection())) event.preventDefault();
          }}
          onContextMenu={(event) => {
            const root = event.currentTarget;
            const selected = window.getSelection();
            const range = selectedLogRange(root, selected);
            if (!range || !selected) return;
            const ids = new Set([...root.querySelectorAll<HTMLElement>("[data-log-id]")].filter((row) => range.intersectsNode(row)).map((row) => Number(row.dataset.logId)));
            const sources = uniqueLogSources(shown.filter((line) => ids.has(line.id)).map(({ pod, container, uid }) => ({ pod, container, uid })));
            if (!sources.length) return;
            setSelection({ text: selected.toString(), ctx: objRef.ctx, namespace: objRef.ns ?? "", resource: { kind: objRef.gvp.kind, name: objRef.name }, previous, sources });
            menu.open(event);
          }}
          onWheel={(event) => { if (event.deltaY < 0) stickRef.current = false; }}
          onPointerDown={() => { stickRef.current = false; }}
          onKeyDown={(event) => { if (["ArrowUp", "PageUp", "Home"].includes(event.key)) stickRef.current = false; }}
          onScroll={(event) => {
            const element = event.currentTarget;
            const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
            if (atBottom) stickRef.current = true;
            if (atBottom) setUnreadLineCount(0);
          }}
          className="h-full overflow-auto bg-[var(--bg-app)] px-3 py-2 selectable"
          style={logSurfaceStyle(appearance)}
        >
          {font.error && <div role="status" className="mb-2 text-[11px] text-[var(--yellow)]">{font.error}</div>}
          {shown.length === 0 && (
            <div className="flex items-center gap-2 text-[var(--text-3)] text-[12.5px] p-3">
              {pods.length === 0 ? "Нет Pod для получения Logs" : connectingStreams > 0 ? <Spinner size={12} /> : null}
              {pods.length > 0 &&
                (connectingStreams > 0
                  ? "подключение…"
                  : lines.length > 0
                    ? "нет Logs, подходящих под фильтры"
                    : failedStreams.length > 0
                      ? "поток Logs отключён"
                      : "Logs пока нет")}
            </div>
          )}
          {targets.length > MAX_LOG_STREAMS && <div className="text-[var(--yellow)] text-[12px]">Потоки открыты для первых {MAX_LOG_STREAMS} из {targets.length} источников. Выберите Pod или container, чтобы сузить выборку.</div>}
          <LogBody
            scrollRef={scrollRef}
            followRef={stickRef}
            lineHeight={appearance.fontSize * appearance.lineHeight}
            fontKey={`${appearance.fontFamily}:${font.ready}`}
            shown={shown}
            showPod={multiPod}
            showContainer={multiContainer}
            wrap={wrap}
            filter={filter}
            timestamps={timestamps}
          />
        </div>

        {newLineCount > 0 && (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-white shadow-[var(--shadow)] hover:brightness-110"
          >
            {paused ? <Play size={12} /> : <ArrowDownToLine size={12} />}
            Новых строк: {newLineCount}
          </button>
        )}
      </div>
      <ContextMenu pos={active ? menu.pos : null} onClose={menu.close}>
        <div ref={selectionMenuRef} data-detail-keep-open role="group" aria-label="Действия с выделенными Logs" onMouseDown={(event) => event.preventDefault()} onKeyDown={(event) => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
          const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
          buttons[next]?.focus();
        }}>
          <MenuItem icon={<Copy size={13} />} onClick={() => {
            if (selection) void writeClipboardText(selection.text).then(() => useApp.getState().toast("ok", "Выделенный текст скопирован"), (error) => useApp.getState().toast("err", String(error)));
          }}>Копировать</MenuItem>
          <MenuItem icon={<MessageCircle size={13} />} onClick={() => {
            if (!selection) return;
            try { useAiPanel.getState().askAboutLogs(selection); }
            catch (error) { useApp.getState().toast("err", error instanceof Error ? error.message : String(error)); }
          }}>Спросить AI</MenuItem>
        </div>
      </ContextMenu>
    </div>
  );
}

function ContainerOptions({
  options,
  kind,
  label,
}: {
  options: ContainerOption[];
  kind: ContainerKind;
  label: string;
}) {
  const matching = options.filter((option) => option.kind === kind);
  if (matching.length === 0) return null;
  return (
    <optgroup label={label}>
      {matching.map((option) => (
        <option key={`${kind}/${option.name}`} value={option.name}>
          {option.name}
        </option>
      ))}
    </optgroup>
  );
}

function restartCountFor(obj: K8sObject, option: ContainerOption): number {
  const statuses =
    option.kind === "init"
      ? obj.status?.initContainerStatuses
      : option.kind === "ephemeral"
        ? obj.status?.ephemeralContainerStatuses
        : obj.status?.containerStatuses;
  const status = (statuses ?? []).find((item: any) => item.name === option.name);
  return Number(status?.restartCount ?? 0);
}

function connectionState(
  total: number,
  live: number,
  connecting: number,
  failed: number,
  complete: number,
  paused: boolean,
): { label: string; color: string; background: string; pulse: boolean } {
  if (total === 0) {
    return { label: "Нет Pod", color: "var(--text-3)", background: "var(--gray-soft)", pulse: false };
  }
  if (paused && live > 0) {
    return { label: "Paused", color: "var(--yellow)", background: "var(--yellow-soft)", pulse: false };
  }
  if (live === total) {
    return { label: "Live", color: "var(--green)", background: "var(--green-soft)", pulse: true };
  }
  if (live > 0) {
    return {
      label: `Live ${live}/${total}`,
      color: "var(--yellow)",
      background: "var(--yellow-soft)",
      pulse: true,
    };
  }
  if (connecting > 0) {
    return { label: "Подключение", color: "var(--blue)", background: "var(--blue-soft)", pulse: true };
  }
  if (failed > 0) {
    return { label: "Отключено", color: "var(--red)", background: "var(--red-soft)", pulse: false };
  }
  if (complete === total) {
    return { label: "Completed", color: "var(--text-2)", background: "var(--gray-soft)", pulse: false };
  }
  return { label: "Ожидание", color: "var(--text-3)", background: "var(--gray-soft)", pulse: false };
}

const LogBody = memo(function LogBody({
  scrollRef,
  followRef,
  lineHeight,
  fontKey,
  shown,
  showPod,
  showContainer,
  wrap,
  filter,
  timestamps,
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  followRef: React.RefObject<boolean>;
  lineHeight: number;
  fontKey: string;
  shown: Line[];
  showPod: boolean;
  showContainer: boolean;
  wrap: boolean;
  filter: string;
  timestamps: boolean;
}) {
  const virtual = useVirtualizer({ count: shown.length, getScrollElement: () => scrollRef.current,
    estimateSize: () => lineHeight, getItemKey: (index) => shown[index].id, overscan: 12 });
  useLayoutEffect(() => { virtual.measure(); }, [wrap, lineHeight, fontKey, timestamps, showPod, showContainer, virtual]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !wrap) return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width !== element.clientWidth) { width = element.clientWidth; virtual.measure(); }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [scrollRef, wrap, virtual]);
  const totalSize = virtual.getTotalSize();
  useLayoutEffect(() => {
    if (followRef.current && shown.length) virtual.scrollToIndex(shown.length - 1, { align: "end" });
  }, [shown.length, totalSize]);
  const rows = virtual.getVirtualItems();
  const columns = 1 + Number(showPod) + Number(showContainer);
  return (
    <table className="w-full border-collapse">
      <tbody>
        {rows[0]?.start > 0 && <tr aria-hidden="true"><td colSpan={columns} style={{ height: rows[0].start }} /></tr>}
        {rows.map((row) => { const line = shown[row.index]; return (
          <tr key={line.id} data-log-id={line.id} data-index={row.index} ref={virtual.measureElement} className="align-top hover:bg-[var(--bg-raised)]">
            {showPod && (
              <td
                className="pr-2 text-right text-[0.9em] whitespace-nowrap select-none pt-[0.1em] w-px"
                style={{ color: colorHash(line.pod) }}
                title={line.pod}
              >
                {line.pod.split("-").slice(-1)[0]}
                <span className="text-[var(--border)]"> │</span>
              </td>
            )}
            {showContainer && (
              <td
                className="pr-2 text-right text-[0.9em] whitespace-nowrap select-none pt-[0.1em] w-px"
                style={{ color: colorHash(line.container) }}
                title={line.container}
              >
                {line.container}
                <span className="text-[var(--border)]"> │</span>
              </td>
            )}
            <td
              className={wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"}
            >
              {renderLogText(displayedLineText(line, timestamps), filter)}
            </td>
          </tr>
        ); })}
        {rows.length > 0 && <tr aria-hidden="true"><td colSpan={columns} style={{ height: Math.max(0, virtual.getTotalSize() - rows[rows.length - 1].end) }} /></tr>}
      </tbody>
    </table>
  );
});

function SevToggle({
  label,
  tone,
  active,
  onClick,
}: {
  label: string;
  tone: "red" | "yellow";
  active: boolean;
  onClick: () => void;
}) {
  const color = tone === "red" ? "var(--red)" : "var(--yellow)";
  return (
    <button
      onClick={onClick}
      className={clsx(
        "flex items-center gap-1.5 rounded-md px-2 h-6.5 text-[12px] font-medium hairline transition-colors",
        active ? "" : "text-[var(--text-2)] hover:bg-[var(--bg-hover)]",
      )}
      style={{ height: 26, ...(active ? { background: `color-mix(in srgb, ${color} 16%, transparent)`, color } : {}) }}
    >
      <span className="h-2 w-2 rounded-full" style={{ background: color }} />
      {label}
    </button>
  );
}
