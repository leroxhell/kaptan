import { clsx } from "clsx";
import { Boxes, Gauge, MapPin, Network as NetworkIcon } from "lucide-react";
import type { K8sObject } from "../../lib/api";
import { ageOf, fmtBytes, fmtCpu, fmtTimestamp, parseCpu, parseMem } from "../../lib/format";
import { podPorts } from "../../lib/networking";
import { ownerGvp, podOwner } from "../../lib/podOwner";
import { podReadyCount, podStatus, toneForStatus } from "../../lib/podstatus";
import { podLimit, podResources } from "../../lib/requests";
import { usePodMetrics } from "../../data/queries";
import { RES } from "../../data/registry";
import { useApp, type ObjRef } from "../../store/app";
import { Pill } from "../../ui/prims";
import { PodResources } from "./PodResources";
import { PortForwardButton } from "./PortForwardButton";
import { PANEL, PanelTitle } from "../../ui/panel";
import { Card, Columns, Link, Meter, Row, Tile, Tiles } from "./cardKit";
import { ConditionPills } from "./overviewParts";

export function PodOverview({ obj, objRef, active, full }: { obj: K8sObject; objRef: ObjRef; active: boolean; full: boolean }) {
  const st = podStatus(obj);
  const { ready, total, restarts } = podReadyCount(obj);
  const last = lastRestart(obj);
  const conds: any[] = obj.status?.conditions ?? [];
  const containers = orderedContainers(obj);

  return (
    <>
      <Tiles>
        <Tile label="Status" title={[obj.status?.reason, obj.status?.message].filter(Boolean).join(" — ") || undefined}>
          <Pill tone={st.tone}>{st.text}</Pill>
        </Tile>
        <Tile label="Ready" tone={ready === total ? "gray" : "yellow"}>
          {ready}/{total}
        </Tile>
        <Tile
          label="Restarts"
          tone={restarts > 0 ? "yellow" : "gray"}
          sub={last ? `${last.reason} · ${ageOf(last.at)} назад` : undefined}
          title={last ? `container ${last.container}: ${last.reason}, ExitCode ${last.exitCode}, ${fmtTimestamp(last.at)}` : undefined}
        >
          {restarts}
        </Tile>
        <Tile label="Age" title={fmtTimestamp(obj.metadata.creationTimestamp)}>
          {ageOf(obj.metadata.creationTimestamp)}
        </Tile>
      </Tiles>

      <Columns>
        <Placement obj={obj} objRef={objRef} />
        <Network obj={obj} objRef={objRef} />
      </Columns>

      <Usage obj={obj} objRef={objRef} active={active} />

      {conds.length > 0 && (
        <div className="-mt-2">
          <ConditionPills conds={conds} toneOf={(c) => (c.status === "True" ? "green" : "gray")} />
        </div>
      )}

      <section>
        <PanelTitle icon={Boxes} as="h2" className="mb-2">Containers · {containers.length}</PanelTitle>
        <div className="space-y-2">
          {containers.map(({ c, role, status }) => (
            <ContainerCard key={`${role}/${c.name}`} c={c} role={role} st={status} />
          ))}
        </div>
      </section>

      <PodResources obj={obj} objRef={objRef} full={full} />
    </>
  );
}

function Placement({ obj, objRef }: { obj: K8sObject; objRef: ObjRef }) {
  const node = obj.spec?.nodeName;
  const owner = podOwner(obj);
  const gvp = owner ? ownerGvp(owner.kind) : null;
  const priority = obj.spec?.priorityClassName;
  return (
    <Card title="Размещение" icon={MapPin}>
      <Row label="Node">
        {node ? (
          <Link onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.nodes.gvp, name: node })}>{node}</Link>
        ) : (
          <span className="text-[var(--text-3)]">не назначена</span>
        )}
      </Row>
      <Row label="Controlled By">
        {owner &&
          (gvp ? (
            <Link
              title={owner.via ? `через ${owner.via.kind} ${owner.via.name}` : undefined}
              onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp, name: owner.name, ns: gvp.namespaced ? obj.metadata.namespace : undefined })}
            >
              <span className="mr-1.5 text-[11px] text-[var(--text-3)]">{owner.kind}</span>
              {owner.name}
            </Link>
          ) : (
            <span>
              <span className="mr-1.5 text-[11px] text-[var(--text-3)]">{owner.kind}</span>
              {owner.name}
            </span>
          ))}
      </Row>
      <Row label="QoS">{obj.status?.qosClass}</Row>
      <Row label="Priority">
        {priority || obj.spec?.priority !== undefined ? (
          <>
            {priority ?? "—"}
            {obj.spec?.priority !== undefined && <span className="ml-1.5 text-[var(--text-3)]">{obj.spec.priority}</span>}
          </>
        ) : null}
      </Row>
      <Row label="Service Account">{obj.spec?.serviceAccountName}</Row>
      <Row label="Restart Policy">{obj.spec?.restartPolicy}</Row>
    </Card>
  );
}

function Network({ obj, objRef }: { obj: K8sObject; objRef: ObjRef }) {
  const ports = podPorts(obj);
  const forwardable = ports.filter((p) => p.forwardable).map((p) => p.port);
  const manyContainers = new Set(ports.map((p) => p.container)).size > 1;
  const running = obj.status?.phase === "Running" && !obj.metadata.deletionTimestamp;
  return (
    <Card title="Сеть" icon={NetworkIcon}>
      <Row label="Pod IP" mono copy={obj.status?.podIP}>
        {obj.status?.podIP}
      </Row>
      <Row label="Host IP" mono copy={obj.status?.hostIP}>
        {obj.status?.hostIP}
      </Row>
      <div className="px-3 pb-1 pt-1.5 text-[11.5px] text-[var(--text-2)]">Ports</div>
      {ports.length === 0 ? (
        <div className="px-3 pb-1 text-[12px] text-[var(--text-3)]">Container ports не объявлены</div>
      ) : (
        ports.map((p) => (
          <div key={`${p.container}/${p.port}/${p.protocol}`} className="flex min-h-[28px] items-center gap-2 px-3 py-0.5">
            <span className="mono text-[12px] text-[var(--text)]">
              {p.port}
              <span className="text-[var(--text-3)]">/{p.protocol}</span>
            </span>
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-2)]" title={`container ${p.container}`}>
              {[p.name, manyContainers ? p.container : null].filter(Boolean).join(" · ")}
            </span>
            {p.forwardable && running ? (
              <PortForwardButton objRef={objRef} port={p.port} ports={forwardable} />
            ) : (
              <span className="text-[11px] text-[var(--text-3)]" title={p.forwardable ? "Pod не в состоянии Running" : "Port forward поддерживает только TCP"}>
                {p.forwardable ? "Pod не Running" : "только TCP"}
              </span>
            )}
          </div>
        ))
      )}
    </Card>
  );
}

function Usage({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const metrics = usePodMetrics(active ? [objRef.ctx] : []);
  const m = metrics.get(`${objRef.ctx}/${obj.metadata.namespace}/${obj.metadata.name}`);
  const requests = podResources(obj, "requests");
  const cpuLimit = podLimit(obj, "cpu");
  const memLimit = podLimit(obj, "memory");
  return (
    <Card title="Ресурсы" icon={Gauge} className="@container">
      <div className="grid grid-cols-1 gap-x-6 gap-y-2 px-3 pb-1 pt-0.5 @min-[540px]:grid-cols-2">
        <Meter label="CPU" used={m?.cpu} request={requests.cpu} limit={cpuLimit} fmt={fmtCpu} />
        <Meter label="Memory" used={m?.mem} request={requests.mem} limit={memLimit} fmt={fmtBytes} />
      </div>
      {!m && <div className="px-3 pt-1 text-[11px] text-[var(--text-3)]">Usage недоступен: нет данных metrics-server для этого Pod.</div>}
    </Card>
  );
}

type Role = "init" | "sidecar" | "app";
const MESH_PROXIES = new Set(["istio-proxy", "linkerd-proxy"]);

function orderedContainers(obj: K8sObject): { c: any; role: Role; status?: any }[] {
  const inits: any[] = obj.spec?.initContainers ?? [];
  const initStatuses: any[] = obj.status?.initContainerStatuses ?? [];
  const statuses: any[] = obj.status?.containerStatuses ?? [];
  return [
    ...inits.map((c) => ({ c, role: (c.restartPolicy === "Always" ? "sidecar" : "init") as Role, status: initStatuses.find((s) => s.name === c.name) })),
    ...(obj.spec?.containers ?? []).map((c: any) => ({
      c,
      role: (MESH_PROXIES.has(c.name) ? "sidecar" : "app") as Role,
      status: statuses.find((s) => s.name === c.name),
    })),
  ];
}

function lastRestart(obj: K8sObject): { container: string; reason: string; exitCode?: number; at: string } | null {
  let best: { container: string; reason: string; exitCode?: number; at: string } | null = null;
  for (const s of [...(obj.status?.containerStatuses ?? []), ...(obj.status?.initContainerStatuses ?? [])]) {
    const t = s.lastState?.terminated;
    if (!t?.finishedAt) continue;
    if (!best || t.finishedAt > best.at) best = { container: s.name, reason: t.reason ?? "Terminated", exitCode: t.exitCode, at: t.finishedAt };
  }
  return best;
}

function probeText(p: any): string {
  const how = p.httpGet
    ? `GET ${p.httpGet.scheme === "HTTPS" ? "https" : "http"}://:${p.httpGet.port}${p.httpGet.path ?? "/"}`
    : p.tcpSocket
      ? `TCP :${p.tcpSocket.port}`
      : p.exec
        ? `exec ${(p.exec.command ?? []).join(" ")}`
        : p.grpc
          ? `gRPC :${p.grpc.port}`
          : "?";
  return `${how} — первая через ${p.initialDelaySeconds ?? 0}s, каждые ${p.periodSeconds ?? 10}s, timeout ${p.timeoutSeconds ?? 1}s, failureThreshold ${p.failureThreshold ?? 3}`;
}

function quantityPair(c: any, resource: "cpu" | "memory"): string {
  const req = c.resources?.requests?.[resource];
  const lim = c.resources?.limits?.[resource];
  if (req === undefined && lim === undefined) return "—";
  const fmt = (q: string) => (resource === "cpu" ? fmtCpu(parseCpu(q)) : fmtBytes(parseMem(q)));
  return `${req !== undefined ? fmt(req) : "—"} / ${lim !== undefined ? fmt(lim) : "нет limit"}`;
}

function ContainerCard({ c, role, st }: { c: any; role: Role; st?: any }) {
  const state = st?.state ?? {};
  const stateName = state.running ? "Running" : state.waiting ? (state.waiting.reason ?? "Waiting") : state.terminated ? (state.terminated.reason ?? "Terminated") : "Unknown";
  const tone = toneForStatus(stateName, st?.ready ?? false);
  const lastTerm = st?.lastState?.terminated;
  const waitingMessage = state.waiting?.message ?? state.terminated?.message;
  const probes: [string, any][] = [
    ["startup", c.startupProbe],
    ["liveness", c.livenessProbe],
    ["readiness", c.readinessProbe],
  ];
  const restarts = st?.restartCount ?? 0;

  return (
    <div className={PANEL}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 pt-2.5">
        <span className="mono text-[12.5px] font-semibold text-[var(--text)] selectable">{c.name}</span>
        {role !== "app" && (
          <span className="rounded-[5px] border border-[var(--border)] px-1.5 text-[10.5px] text-[var(--text-3)]">
            {role === "sidecar" ? "sidecar" : "init container"}
          </span>
        )}
        <Pill tone={tone}>{stateName}</Pill>
        {st?.ready && <span className="text-[11.5px] text-[var(--text-3)]">Ready</span>}
        <span className="flex-1" />
        <span className={clsx("text-[11.5px]", restarts > 0 ? "text-[var(--yellow)]" : "text-[var(--text-3)]")}>Restarts {restarts}</span>
      </div>
      {waitingMessage && <div className="mx-3 mt-1.5 rounded-md bg-[var(--yellow-soft)] px-2 py-1 text-[11.5px] text-[var(--yellow)] selectable">{waitingMessage}</div>}
      <div className="pb-1.5 pt-1">
        <Row label="Image" mono copy={c.image}>
          {c.image}
        </Row>
        {state.running && <Row label="Запущен">{`${ageOf(state.running.startedAt)} назад`}</Row>}
        {lastTerm && (
          <Row label="Последний restart">
            <span className="text-[var(--yellow)]">{lastTerm.reason ?? "Terminated"}</span>
            <span className="text-[var(--text-3)]">
              {" "}
              · ExitCode {lastTerm.exitCode}
              {lastTerm.finishedAt ? ` · ${ageOf(lastTerm.finishedAt)} назад` : ""}
            </span>
          </Row>
        )}
        {(c.command || c.args) && (
          <Row label="Command" mono>
            {[...(c.command ?? []), ...(c.args ?? [])].join(" ")}
          </Row>
        )}
        {(c.resources?.requests || c.resources?.limits) && (
          <Row label="Requests / limits">
            <span className="mono text-[12px]">
              <span className="text-[var(--text-3)]">CPU </span>
              {quantityPair(c, "cpu")}
              <span className="text-[var(--text-3)]"> · Memory </span>
              {quantityPair(c, "memory")}
            </span>
          </Row>
        )}
        {probes.some(([, p]) => p) && (
          <Row label="Probes">
            <span className="flex flex-wrap gap-1">
              {probes
                .filter(([, p]) => p)
                .map(([name, p]) => (
                  <span key={name} title={probeText(p)} className="rounded-[5px] bg-[var(--gray-soft)] px-1.5 py-[1px] text-[11px] text-[var(--text-2)]">
                    {name}
                    <span className="mono ml-1 text-[var(--text-3)]">{probeTarget(p)}</span>
                  </span>
                ))}
            </span>
          </Row>
        )}
      </div>
    </div>
  );
}

function probeTarget(p: any): string {
  if (p.httpGet) return `${p.httpGet.path ?? "/"} :${p.httpGet.port}`;
  if (p.tcpSocket) return `tcp :${p.tcpSocket.port}`;
  if (p.grpc) return `grpc :${p.grpc.port}`;
  if (p.exec) return "exec";
  return "";
}
