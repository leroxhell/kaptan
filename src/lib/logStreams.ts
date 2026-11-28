import { initApi, wsUrl } from "./api";
import { boundedLogText } from "./logBuffer";
export interface LogTarget { pod: string; uid?: string; container: string; key: string }
export interface LogStreamInfo { status: "connecting" | "live" | "complete" | "disconnected" | "error"; error?: string }
export const MAX_LOG_STREAMS = 24;
interface Connection { target: LogTarget; socket?: WebSocket; timer?: ReturnType<typeof setTimeout>; stopped: boolean; attempt: number; cursor?: string; boundary: Map<string, number> }

export class LogStreams {
  private connections = new Map<string, Connection>();
  private closed = false;
  constructor(private readonly options: {
    ctx: string; ns: string; range: string; previous: boolean;
    line: (target: LogTarget, text: string) => void;
    status: (key: string, info: LogStreamInfo) => void;
  }) {}
  reconcile(targets: LogTarget[]) {
    if (this.closed) return;
    const selected = targets.slice(0, MAX_LOG_STREAMS);
    const keys = new Set(selected.map((target) => target.key));
    for (const [key, connection] of this.connections) if (!keys.has(key)) {
      this.stop(connection); this.connections.delete(key);
    }
    for (const target of selected) if (!this.connections.has(target.key)) {
      const connection: Connection = { target, stopped: false, attempt: 0, boundary: new Map() };
      this.connections.set(target.key, connection);
      void this.connect(connection);
    }
  }
  close() { this.closed = true; this.connections.forEach((c) => this.stop(c)); this.connections.clear(); }
  private stop(c: Connection) { c.stopped = true; clearTimeout(c.timer); c.socket?.close(); }
  private retry(c: Connection) {
    if (this.closed || c.stopped || this.options.previous) return;
    const delay = Math.min(30_000, 750 * 2 ** Math.min(c.attempt++, 6)) * (0.8 + Math.random() * 0.4);
    c.timer = setTimeout(() => void this.connect(c), delay);
  }
  private async connect(c: Connection) {
    if (this.closed || c.stopped) return;
    const { target } = c, o = this.options;
    const status = (info: LogStreamInfo) => { if (!this.closed && !c.stopped) o.status(target.key, info); };
    status({ status: "connecting" });
    try {
      await initApi();
      if (this.closed || c.stopped) return;
      const params = new URLSearchParams({ ns: o.ns, pod: target.pod, follow: String(!o.previous), timestamps: "true", previous: String(o.previous) });
      if (target.uid) params.set("uid", target.uid);
      if (target.container) params.set("container", target.container);
      if (c.cursor) params.set("sinceTime", c.cursor);
      else if (o.range.startsWith("s")) params.set("since", o.range.slice(1));
      else params.set("tail", o.range);
      const replay = new Map(c.boundary);
      const resumeTime = c.cursor;
      let terminal = false;
      const socket = new WebSocket(wsUrl(`/api/ctx/${encodeURIComponent(o.ctx)}/logs?${params}`));
      c.socket = socket;
      socket.onopen = () => status({ status: "live" });
      socket.onerror = () => status({ status: "disconnected", error: "Не удалось подключиться — повторная попытка…" });
      socket.onclose = () => {
        if (terminal || this.closed || c.stopped) return;
        status({ status: "disconnected", error: "Соединение потеряно — продолжение с последней отметки времени…" });
        this.retry(c);
      };
      socket.onmessage = (event) => {
        if (this.closed || c.stopped) return;
        let message: any;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message.type === "line") {
          const raw = boundedLogText(String(message.text ?? ""));
          const timestamp = /^(\d{4}-\d{2}-\d{2}T\S+)\s/.exec(raw)?.[1];
          if (timestamp === resumeTime && (replay.get(raw) ?? 0) > 0) {
            replay.set(raw, replay.get(raw)! - 1); return;
          }
          if (timestamp) {
            if (timestamp !== c.cursor) { c.cursor = timestamp; c.boundary.clear(); }
            if (c.boundary.has(raw) || c.boundary.size < 8) c.boundary.set(raw, (c.boundary.get(raw) ?? 0) + 1);
          }
          c.attempt = 0;
          o.line(target, raw);
        } else if (message.type === "eof") {
          terminal = true; status({ status: "complete" });
        } else if (message.type === "error") {
          terminal = message.retry === false;
          status({ status: "error", error: String(message.message ?? "Поток логов прервался") });
        }
      };
    } catch (error) {
      status({ status: "error", error: String(error) }); this.retry(c);
    }
  }
}
