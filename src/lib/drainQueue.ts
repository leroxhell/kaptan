import { api, ApiHttpError, type DrainPreview, type DrainStatus } from "./api";
import { sameEvictions } from "./drain";
import { beginActivity } from "../store/activity";
import { toast } from "../store/app";
import { drainKey, useDrains } from "../store/drains";
import { useDrainBatch, type DrainStep, type DrainTarget } from "../store/drainBatch";

export interface QueueDeps {
  sleep?: (ms: number) => Promise<void>;
  uuid?: () => string;
  now?: () => number;
  isOpen?: () => boolean;
  onStep?: (step: DrainStep) => void;
}

export type QueuedResult =
  | { outcome: "complete" | "failed" | "cancelled"; opId: string; message: string }
  | { outcome: "rejected" | "unknown"; opId: string; message: string }
  | { outcome: "unavailable"; message: string }
  | { outcome: "changed" };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const STATUS_ATTEMPTS = 20;

async function waitForEnd(key: string, id: string, deps: QueueDeps): Promise<DrainStatus | undefined> {
  const sleep = deps.sleep ?? pause;
  for (let failures = 0; ; ) {
    let status: DrainStatus;
    try {
      status = await api.drainStatus(id);
    } catch (error) {
      failures++;
      useDrains.getState().update(key, id, { statusError: errorText(error) });
      if (failures >= STATUS_ATTEMPTS) return undefined;
      await sleep(5_000);
      continue;
    }
    useDrains.getState().update(key, id, { status, statusError: undefined });
    if (status.phase !== "running") return status;
    await sleep(1_500);
  }
}

export async function drainQueuedNode(target: DrainTarget, reviewed: DrainPreview | undefined, deps: QueueDeps = {}): Promise<QueuedResult> {
  if (!reviewed) return { outcome: "unavailable", message: "нет предпросмотра" };
  let fresh: DrainPreview;
  try {
    fresh = await api.drainPreview(target.ctx, target.node, reviewed.nodeUid);
  } catch (error) {
    return { outcome: "unavailable", message: errorText(error) };
  }
  if (!sameEvictions(reviewed, fresh)) return { outcome: "changed" };

  const id = deps.uuid?.() ?? crypto.randomUUID();
  const key = drainKey(target.ctx, target.node, fresh.nodeUid);
  const finish = beginActivity(`Drain ${target.ctx} · ${target.node}`);
  useDrains.getState().put(key, {
    id, ctx: target.ctx, node: target.node, preview: fresh, starting: true, startedAt: deps.now?.() ?? Date.now(), batch: true,
  });
  try {
    let first: DrainStatus;
    try {
      deps.onStep?.({ state: "starting", opId: id });
      first = await api.startDrain(target.ctx, target.node, fresh, id);
    } catch (error) {
      const message = errorText(error);
      const rejected = error instanceof ApiHttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
      useDrains.getState().update(key, id, { requestError: message, rejected });
      if (!rejected) useDrains.getState().update(key, id, { batch: false });
      return { outcome: rejected ? "rejected" : "unknown", opId: id, message };
    } finally {
      useDrains.getState().update(key, id, { starting: false });
    }
    useDrains.getState().update(key, id, { status: first, statusError: undefined });
    deps.onStep?.({ state: "running", opId: id });
    const status = first.phase === "running" ? await waitForEnd(key, id, deps) : first;
    if (!status || status.phase === "running") {
      useDrains.getState().update(key, id, { batch: false });
      return { outcome: "unknown", opId: id, message: useDrains.getState().entries[key]?.statusError ?? "статус не получен" };
    }
    return { outcome: status.phase, opId: id, message: status.message };
  } finally {
    finish();
  }
}

const UNKNOWN =
  "Статус неизвестен: запрос мог быть принят. Откройте Drain для этой ноды, чтобы проверить ту же операцию.";

export async function runDrainQueue(reviewed: Record<string, DrainPreview | undefined>, deps: QueueDeps = {}) {
  const batch = useDrainBatch;
  if (batch.getState().running) return;
  batch.setState({ running: true, stopRequested: false });
  const visible = () => deps.isOpen?.() ?? true;
  const keys = batch.getState().rows.filter((row) => row.included && row.step.state === "idle").map((row) => row.key);
  let completed = 0;
  let stopped: { label: string; reason: string } | undefined;
  try {
    for (const key of keys) {
      const row = batch.getState().rows.find((candidate) => candidate.key === key);
      if (!row || batch.getState().stopRequested) break;
      const label = `${row.target.node} · ${row.target.ctx}`;
      batch.getState().setRow(key, { step: { state: "verifying" } });
      const result = await drainQueuedNode(row.target, reviewed[key], { ...deps, onStep: (step) => batch.getState().setRow(key, { step }) });
      if (result.outcome === "complete") {
        completed++;
        batch.getState().setRow(key, { step: { state: "complete", opId: result.opId } });
        if (!visible()) toast("ok", `Drain выполнен: ${label}`);
        continue;
      }
      if (result.outcome === "changed" || result.outcome === "unavailable") {
        const reason = result.outcome === "changed"
          ? "Состав Pod на ноде изменился после предпросмотра. Drain не запускался."
          : `Не удалось проверить ноду перед запуском: ${result.message}`;
        batch.getState().setRow(key, { step: { state: "stopped", stop: result.outcome, reason } });
        stopped = { label, reason };
        if (!visible()) toast("err", `Drain не запущен: ${label}`, reason);
        break;
      }
      const reason = result.outcome === "unknown"
        ? UNKNOWN
        : result.outcome === "rejected" ? `Drain не выполнен: ${result.message}` : result.message;
      batch.getState().setRow(key, { step: { state: "stopped", opId: result.opId, stop: result.outcome === "rejected" ? "failed" : result.outcome, reason } });
      stopped = { label, reason };
      if (!visible()) {
        toast(
          "err",
          result.outcome === "cancelled" ? `Drain остановлен: ${label}`
            : result.outcome === "unknown" ? `Статус Drain неизвестен: ${label}`
            : `Drain не выполнен: ${label}`,
          reason,
        );
      }
      break;
    }
  } finally {
    batch.setState({ running: false });
  }
  if (!visible()) batch.setState({ unseenResult: true });
  const waiting = batch.getState().rows.filter((row) => row.included && row.step.state === "idle");
  const notStarted = waiting.length ? `Не запущены: ${waiting.map((row) => row.target.node).join(", ")}.` : "";
  if (stopped) toast("err", `Очередь Drain остановлена на ${stopped.label}`, [stopped.reason, notStarted].filter(Boolean).join("\n"));
  else if (waiting.length) toast("info", "Очередь Drain остановлена", [`Drain выполнен для ${completed} из ${keys.length} Node.`, notStarted].join(" "));
  else toast("ok", `Drain выполнен: Node (${completed})`);
}
