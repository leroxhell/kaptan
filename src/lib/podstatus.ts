import type { K8sObject } from "./api";

export type Tone = "green" | "red" | "yellow" | "blue" | "gray";

export function podStatus(pod: K8sObject): { text: string; tone: Tone } {
  const status = pod.status ?? {};
  let text: string = status.phase ?? "Unknown";
  const metaDeleted = !!pod.metadata.deletionTimestamp;

  if (metaDeleted && status.reason === "NodeLost") return { text: "Unknown", tone: "gray" };
  if (metaDeleted && !["Succeeded", "Failed"].includes(status.phase)) return { text: "Terminating", tone: "yellow" };
  if (status.reason) text = status.reason;

  const inits: any[] = status.initContainerStatuses ?? [];
  for (let i = 0; i < inits.length; i++) {
    const cs = inits[i];
    const sidecar = pod.spec?.initContainers?.some((c: any) => c.name === cs.name && c.restartPolicy === "Always");
    if (sidecar ? cs.started === true : cs.state?.terminated?.exitCode === 0) continue;
    if (cs.state?.terminated) {
      text = cs.state.terminated.reason
        ? `Init:${cs.state.terminated.reason}`
        : cs.state.terminated.signal
          ? `Init:Signal:${cs.state.terminated.signal}`
          : `Init:ExitCode:${cs.state.terminated.exitCode}`;
    } else if (cs.state?.waiting?.reason && cs.state.waiting.reason !== "PodInitializing") {
      text = `Init:${cs.state.waiting.reason}`;
    } else {
      text = `Init:${i}/${inits.length}`;
    }
    return { text, tone: toneForStatus(text) };
  }

  const conts: any[] = status.containerStatuses ?? [];
  let hasRunningReady = false;
  for (let i = conts.length - 1; i >= 0; i--) {
    const cs = conts[i];
    if (cs.state?.waiting?.reason) text = cs.state.waiting.reason;
    else if (cs.state?.terminated?.reason && status.phase !== "Succeeded") text = cs.state.terminated.reason;
    else if (cs.state?.terminated && !cs.state.terminated.reason && status.phase !== "Succeeded")
      text = cs.state.terminated.signal
        ? `Signal:${cs.state.terminated.signal}`
        : `ExitCode:${cs.state.terminated.exitCode}`;
    if (cs.ready && cs.state?.running) hasRunningReady = true;
  }
  if (text === "Completed" && conts.some((cs) => cs.state?.running)) {
    text = (status.conditions ?? []).some((c: any) => c.type === "Ready" && c.status === "True") ? "Running" : "NotReady";
  }
  if (metaDeleted && status.phase !== "Succeeded" && status.phase !== "Failed") text = "Terminating";

  const count = podReadyCount(pod);
  const tone = toneForStatus(text, hasRunningReady && count.ready === count.total && !(status.conditions ?? []).some((c: any) => c.type === "Ready" && c.status !== "True"));
  return { text, tone: status.phase === "Failed" ? "red" : tone };
}

export function toneForStatus(text: string, ready = true): Tone {
  const t = text.toLowerCase();
  if (["running", "ready", "active", "bound", "deployed", "available", "true", "healthy", "established", "normal"].includes(t))
    return ready ? "green" : "yellow";
  if (t === "succeeded" || t === "completed") return "blue";
  if (
    t.includes("err") || t.includes("fail") || t.includes("crash") || t.includes("backoff") ||
    t.includes("evicted") || t.includes("invalid") || t.includes("unschedulable") || t.includes("lost") ||
    t === "notready" || t === "false" || t.includes("oomkill") || t.includes("exitcode") ||
    t.includes("signal:") || t.startsWith("outof") || t.includes("affinity") || t === "shutdown" ||
    t === "terminated" || t.includes("deadlineexceeded") || t === "containerstatusunknown" || t.includes("unexpectedadmission")
  )
    return "red";
  if (
    t.includes("pending") || t.includes("terminating") || t.includes("creating") || t.includes("init") ||
    t.includes("waiting") || t.includes("warning") || t.includes("progress") || t.includes("released") ||
    t.includes("superseded") || t.includes("uninstalling") || t.includes("scheduled")
  )
    return "yellow";
  if (t === "suspended" || t === "paused" || t === "released" || t === "unknown" || t === "idle") return "gray";
  return "gray";
}

export function podReadyCount(pod: K8sObject): { ready: number; total: number; restarts: number } {
  const conts: any[] = pod.status?.containerStatuses ?? [];
  const inits: any[] = pod.status?.initContainerStatuses ?? [];
  const sidecars: any[] = (pod.spec?.initContainers ?? []).filter((c: any) => c.restartPolicy === "Always");
  const total = ((pod.spec?.containers ?? []).length || conts.length) + sidecars.length;
  const ready = conts.filter((c) => c.ready).length + inits.filter((c) => c.ready && sidecars.some((s) => s.name === c.name)).length;
  const restarts = [...conts, ...inits].reduce((a, c) => a + (c.restartCount ?? 0), 0);
  return { ready, total, restarts };
}

export interface ContainerBox {
  name: string;
  tone: Tone;
  title: string;
  init?: boolean;
}

function boxFor(name: string, st: any, init: boolean): ContainerBox {
  if (!st) return { name, tone: "gray", title: `${name} — Pending`, init };
  const restarts = st.restartCount ?? 0;
  const suffix = restarts ? ` · перезапусков: ${restarts}` : "";
  const kind = init ? "init " : "";

  if (st.state?.running) {
    return st.ready
      ? { name, tone: "green", title: `${kind}${name} — Running, Ready${suffix}`, init }
      : { name, tone: "yellow", title: `${kind}${name} — Running, не Ready${suffix}`, init };
  }
  if (st.state?.waiting) {
    const reason: string = st.state.waiting.reason ?? "Waiting";
    const bad = /err|fail|crash|backoff|invalid|unknown/i.test(reason);
    return { name, tone: bad ? "red" : "yellow", title: `${kind}${name} — ${reason}${suffix}`, init };
  }
  if (st.state?.terminated) {
    const t = st.state.terminated;
    const ok = t.exitCode === 0;
    const reason = t.reason ?? (ok ? "Completed" : "Terminated");
    return {
      name,
      tone: ok ? "blue" : "red",
      title: `${kind}${name} — ${reason} (код выхода ${t.exitCode})${suffix}`,
      init,
    };
  }
  return { name, tone: "gray", title: `${kind}${name} — Unknown${suffix}`, init };
}

export function containerBoxes(pod: K8sObject): ContainerBox[] {
  const out: ContainerBox[] = [];

  const initSpecs: any[] = pod.spec?.initContainers ?? [];
  const initStatuses: any[] = pod.status?.initContainerStatuses ?? [];
  for (const c of initSpecs.length ? initSpecs : initStatuses) {
    const name = c.name;
    out.push(boxFor(name, initStatuses.find((s) => s.name === name), true));
  }

  const specs: any[] = pod.spec?.containers ?? [];
  const statuses: any[] = pod.status?.containerStatuses ?? [];
  for (const c of specs.length ? specs : statuses) {
    const name = c.name;
    out.push(boxFor(name, statuses.find((s) => s.name === name), false));
  }

  return out;
}

export function nodeStatus(node: K8sObject): { text: string; tone: Tone } {
  const conds: any[] = node.status?.conditions ?? [];
  const ready = conds.find((c) => c.type === "Ready");
  let text = ready?.status === "True" ? "Ready" : "NotReady";
  let tone: Tone = ready?.status === "True" ? "green" : "red";
  if (node.spec?.unschedulable) {
    text += ",SchedulingDisabled";
    if (tone === "green") tone = "yellow";
  }
  return { text, tone };
}

export function statusTextOf(kind: string, o: K8sObject): string {
  if (kind === "Pod") return podStatus(o).text;
  if (kind === "Node") return nodeStatus(o).text;
  const st: any = o.status ?? {};
  if (st.phase) return st.phase;
  const conds: any[] = st.conditions ?? [];
  const c = conds.find((x) => x.type === "Available" || x.type === "Ready");
  if (c) return c.status === "True" ? (c.type === "Available" ? "Available" : "Ready") : "NotReady";
  return "";
}

export function nodeRoles(node: K8sObject): string {
  const labels = node.metadata.labels ?? {};
  const roles = Object.keys(labels)
    .filter((k) => k.startsWith("node-role.kubernetes.io/"))
    .map((k) => k.split("/")[1])
    .filter(Boolean);
  return roles.length ? roles.sort().join(",") : labels["kubernetes.io/role"] || "—";
}
