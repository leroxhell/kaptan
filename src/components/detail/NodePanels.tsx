import { useMemo, useState } from "react";
import { ChevronRight, Cpu, Gauge, ListChecks, Search, RotateCcw, ShieldAlert } from "lucide-react";
import { Section } from "./overviewParts";
import { Notice, Tile, Tiles } from "./cardKit";
import { RES } from "../../data/registry";
import { pool, useWatch } from "../../data/watch";
import { useNodeMetricsSnapshot, usePodMetricsSnapshot } from "../../data/queries";
import type { K8sObject } from "../../lib/api";
import { capacityPercent, nodePodsField, nodeReservations, podController, podUnlimited, nodePodMatches } from "../../lib/node";
import { metricIssue } from "../../lib/metrics";
import { fmtBytes, fmtCpu, fmtTimestamp, parseCpu, parseMem } from "../../lib/format";
import { nodeRoles, nodeStatus, podReadyCount, podStatus } from "../../lib/podstatus";
import { schedulingRequests } from "../../lib/scheduling";
import { podResources } from "../../lib/requests";
import { compileSearchPattern } from "../../lib/searchPattern";
import { objSessionId, useApp, type ObjRef } from "../../store/app";
import { Btn, Pill, inputCls, noAutoText } from "../../ui/prims";
import { CopyableValue } from "../../ui/CopyableValue";
import { RegexToggle } from "../../ui/RegexToggle";
import { PodDeleteButton } from "../PodDeleteButton";
import { FilterSelect } from "../../ui/FilterSelect";
import { useResizableColumns } from "../../ui/useResizableColumns";
import { nodeGpuInfo } from "../../lib/nodeGpu";
import { hasSelectionInside } from "../../lib/textSelection";
import { ContextMenu, useContextMenu } from "../../ui/ContextMenu";
import { RowActions } from "../actions";

const cpu = (n: number) => n === 0 ? "0m" : fmtCpu(n);
const mem = (n: number) => n === 0 ? "0 B" : fmtBytes(n);
const conditionDescriptions: Record<string, string> = {
  Ready: "Готовность ноды к работе с Pod.",
  MemoryPressure: "Нехватка доступной памяти на ноде.",
  DiskPressure: "Нехватка свободного места или inode на диске.",
  PIDPressure: "Нехватка доступных идентификаторов процессов (PID).",
  NetworkUnavailable: "Сеть ноды недоступна или настроена некорректно.",
};
const taintDescriptions: Record<string, string> = {
  NoExecute: "Запрещает размещение Pod без подходящего toleration и выселяет такие Pod с ноды. Поле tolerationSeconds в подходящем toleration задаёт задержку выселения.",
  NoSchedule: "Запрещает размещение новых Pod без подходящего toleration. Уже работающие Pod не выселяются.",
  PreferNoSchedule: "Планировщик старается не размещать на этой ноде Pod без подходящего toleration, но это не строгий запрет.",
};
function Value({ label, value }: { label: string; value: unknown }) {
  return <div className="min-w-0"><dt className="text-[11px] text-[var(--text-2)]">{label}</dt><dd className="mt-1 text-[12px]">{value != null && value !== "" ? <CopyableValue value={String(value)} /> : "—"}</dd></div>;
}
function PodsState({ ready, errors, ctx }: { ready: boolean; errors: { error: string }[]; ctx: string }) {
  return <div className="flex items-center gap-2 text-[11px]" role="status">
    <Pill tone={errors.length ? "red" : ready ? "green" : "yellow"}>{errors.length ? "Error" : ready ? "Live" : "Обновление"}</Pill>
    {!ready && <span className="text-[var(--text-3)]">Данные о Pod неполные: итоги и действия недоступны.</span>}
    {!!errors.length && <Btn onClick={() => pool.restart(ctx)}>Повторить</Btn>}
    {!!errors.length && <span className="text-[var(--red)] break-words">{errors[0].error}</span>}
  </div>;
}
export function NodeOverview({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const pods = useWatch(active ? [objRef.ctx] : [], RES.pods.gvp, [], true, nodePodsField(objRef.name));
  const snapshot = useNodeMetricsSnapshot(active ? [objRef.ctx] : []);
  const metric = snapshot.metrics.get(`${objRef.ctx}/${objRef.name}`);
  const issue = metricIssue(snapshot, objRef.ctx, `${objRef.ctx}/${objRef.name}`);
  const complete = pods.ready && !pods.errors.length;
  const reservations = useMemo(() => nodeReservations(pods.items, objRef.name), [pods.items, objRef.name]);
  const status = obj.status ?? {}, info = status.nodeInfo ?? {}, labels = obj.metadata.labels ?? {};
  const poolLabels = ["eks.amazonaws.com/nodegroup", "cloud.google.com/gke-nodepool", "kubernetes.azure.com/agentpool", "karpenter.sh/nodepool", "node.deckhouse.io/group"].filter((key) => labels[key]);
  const addresses: any[] = status.addresses ?? [];
  const podLimit = Number(status.allocatable?.pods);
  const ns = nodeStatus(obj);
  const pressure = (status.conditions ?? []).filter((c: any) => /Pressure$|Unavailable$/.test(c.type) && c.status === "True").map((c: any) => c.type);
  const cpuAlloc = parseCpu(status.allocatable?.cpu), memAlloc = parseMem(status.allocatable?.memory);
  const pctTone = (p: number | null): "gray" | "yellow" | "red" => p == null ? "gray" : p >= 95 ? "red" : p >= 80 ? "yellow" : "gray";
  const cpuPct = complete ? capacityPercent(reservations.requests.cpu, cpuAlloc) : null;
  const memPct = complete ? capacityPercent(reservations.requests.mem, memAlloc) : null;
  return <>
    <Tiles>
      <Tile label="Status"><Pill tone={ns.tone}>{ns.text.split(",")[0]}</Pill>{obj.spec?.unschedulable && <span className="ml-1.5 text-[11px] font-normal text-[var(--yellow)]">cordon</span>}</Tile>
      <Tile label="Pods" sub={Number.isFinite(podLimit) ? `из ${podLimit} слотов` : undefined} tone={Number.isFinite(podLimit) && reservations.count >= podLimit ? "red" : "gray"}>{complete ? reservations.count : "…"}</Tile>
      <Tile label="CPU requests" tone={pctTone(cpuPct)} sub={metric ? `usage ${cpu(metric.cpu)}` : undefined}>{cpuPct != null ? `${cpuPct}%` : "—"}</Tile>
      <Tile label="Memory requests" tone={pctTone(memPct)} sub={metric ? `usage ${mem(metric.mem)}` : undefined}>{memPct != null ? `${memPct}%` : "—"}</Tile>
    </Tiles>
    {ns.tone === "red" && <Notice tone="red">kubelet не сообщает Ready: новые Pod сюда не планируются, а работающие могут быть выселены после таймаута.</Notice>}
    {pressure.length > 0 && <Notice tone="red">Нода сообщает о нехватке ресурса: {pressure.join(", ")}. kubelet может начать выселять Pod.</Notice>}
    {obj.spec?.unschedulable && ns.tone !== "red" && <Notice tone="yellow">Нода в cordon: новые Pod сюда не планируются. Работающие Pod остаются, пока не выполнить drain.</Notice>}
    <Section icon={Gauge} title="Ресурсы ноды">
      <PodsState ready={complete} errors={pods.errors} ctx={objRef.ctx} />
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(225px,1fr))]">
        {([{ key: "cpu" as const, label: "CPU", format: cpu, parse: parseCpu, field: "cpu" }, { key: "mem" as const, label: "Memory", format: mem, parse: parseMem, field: "memory" }]).map(({ key, label, format, parse, field }) => {
          const cap = parse(status.capacity?.[field]), alloc = parse(status.allocatable?.[field]);
          const value = (n: number) => `${format(n)}${capacityPercent(n, alloc) != null ? ` · ${capacityPercent(n, alloc)}%` : ""}`;
          return <div key={key} className="rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-3 text-[12px]">
            <h4 className="mb-3 font-semibold">{label}</h4>
            <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-2 tabular-nums">
              <dt className="text-[var(--text-2)]">Capacity</dt><dd>{cap > 0 ? format(cap) : "—"}</dd>
              <dt className="text-[var(--text-2)]">Allocatable</dt><dd>{alloc > 0 ? format(alloc) : "—"}</dd>
              <dt className="text-[var(--text-2)]">Использование</dt><dd title={issue}>{metric ? value(metric[key]) : "—"}</dd>
              <dt className="text-[var(--text-2)]">Requests</dt><dd>{complete ? value(reservations.requests[key]) : "—"}</dd>
              <dt className="text-[var(--text-2)]">Limits (заданные)</dt><dd>{complete ? format(reservations.limits[key]) : "—"}</dd>
            </dl>
            {complete && reservations.unlimited[key] > 0 && <p className="mt-3 text-[var(--yellow)]">Pod с container без limit на {label}: {reservations.unlimited[key]}.</p>}
          </div>;
        })}
        <NodeGpuCard obj={obj} />
      </div>
      <p className="text-[12px]">Слоты Pod: <b>{complete ? reservations.count : "—"} / {podLimit > 0 ? podLimit : "—"}</b>{complete && podLimit > 0 && ` · свободно ${Math.max(0, podLimit - reservations.count)}`}{status.capacity?.pods != null && ` · capacity ${status.capacity.pods}`}</p>
      <p className="text-[11px] text-[var(--text-3)]">Проценты считаются от allocatable. Requests включают init containers, sidecars, overhead и резервы ожидающего resize. Завершённые Pod не учитываются. Limits — сумма заданных значений, а не ограничение на всю ноду.</p>
      <p className={`text-[11px] ${issue ? "text-[var(--yellow)]" : "text-[var(--text-3)]"}`} role="status">{issue ?? `Metrics: ${fmtTimestamp(metric?.timestamp)} · окно усреднения CPU ${metric?.window} · memory: working set`}</p>
    </Section>
    <Section icon={ShieldAlert} title="Планирование и ограничения (Taints)">
      <Pill tone={obj.spec?.unschedulable ? "yellow" : "green"}>{obj.spec?.unschedulable ? "Размещение новых Pod отключено · cordon" : "Планирование включено"}</Pill>
      {(obj.spec?.taints ?? []).length ? <div className="space-y-2">{obj.spec!.taints.map((t: any, index: number) => <div key={index} className="selectable rounded-md bg-[var(--bg-raised)] p-3 text-[12px] break-words"><CopyableValue value={`${t.key}${t.value ? `=${t.value}` : ""}:${t.effect}`} /><p className="text-[11px] text-[var(--text-3)]">{taintDescriptions[t.effect] ?? "Неизвестный эффект taint."}{t.timeAdded && ` Добавлено: ${fmtTimestamp(t.timeAdded)}`}</p></div>)}</div> : <p className="text-[12px] text-[var(--text-3)]">Ограничения taints не заданы.</p>}
    </Section>
    <Section icon={Cpu} title="Система и сеть">
      <dl className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(200px,1fr))]">
        <Value label="Роли" value={nodeRoles(obj)} /><Value label="ОС" value={info.osImage} /><Value label="Ядро" value={info.kernelVersion} /><Value label="Архитектура" value={info.architecture} /><Value label="Kubelet" value={info.kubeletVersion} /><Value label="Container runtime" value={info.containerRuntimeVersion} />
        <Value label="Зона" value={labels["topology.kubernetes.io/zone"] ?? labels["failure-domain.beta.kubernetes.io/zone"]} /><Value label="Регион" value={labels["topology.kubernetes.io/region"] ?? labels["failure-domain.beta.kubernetes.io/region"]} /><Value label="Provider ID" value={obj.spec?.providerID} />
        {poolLabels.map((key) => <Value key={key} label={key} value={labels[key]} />)}
        {addresses.map((a, i) => <Value key={i} label={a.type} value={a.address} />)}
        {(obj.spec?.podCIDRs ?? (obj.spec?.podCIDR ? [obj.spec.podCIDR] : [])).map((cidr: string) => <Value key={cidr} label="Pod CIDR" value={cidr} />)}
      </dl>
    </Section>
  </>;
}

export function NodeGpuCard({ obj }: { obj: K8sObject }) {
  const gpu = nodeGpuInfo(obj);
  if (!gpu) return null;
  const model = gpu.details.find((detail) => detail.source === "nvidia.com/gpu.product");
  const details = gpu.details.filter((detail) => detail !== model);
  return <section aria-label="GPU ноды" className="min-w-0 rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-3 text-[12px]">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><h4 className="font-semibold">GPU</h4><span className="text-[10px] text-[var(--text-3)]">Node status · labels</span></div>
    {model && <div className="mb-3 break-words" title={model.source}><CopyableValue value={model.value} /></div>}
    {gpu.resources.length ? <div className="space-y-3">{gpu.resources.map((r) => <div key={r.key}>
      <div className="mb-2 break-all text-[11px]"><CopyableValue value={r.key} /></div>
      <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-2 tabular-nums"><dt className="text-[var(--text-2)]">Capacity</dt><dd>{r.capacity ?? "—"}</dd><dt className="text-[var(--text-2)]">Allocatable</dt><dd>{r.allocatable ?? "—"}</dd></dl>
    </div>)}</div> : <p className="text-[var(--text-3)]">Нода помечена как GPU. GPU-ресурсы в Node status не опубликованы.</p>}
    <p className="mt-3 text-[11px] text-[var(--text-3)]">Allocatable — всего для Pod, включая занятое.{(gpu.shared || gpu.mig) && " MIG/shared — не число физических GPU."}</p>
    <details className="group mt-3 border-t border-[var(--border-subtle)] pt-2">
      <summary className="flex cursor-pointer list-none items-center gap-1 text-[11px] text-[var(--text-2)] outline-none hover:text-[var(--text)] focus-visible:ring-1 focus-visible:ring-[var(--accent)] [&::-webkit-details-marker]:hidden"><ChevronRight aria-hidden size={12} className="transition-transform group-open:rotate-90" />Подробнее о GPU</summary>
      {!!details.length && <dl className="mt-3 space-y-2">{details.map((detail) => <div key={detail.source} className="min-w-0" title={detail.source}><dt className="text-[11px] text-[var(--text-2)]">{detail.label}</dt><dd className="break-words"><CopyableValue value={detail.value} /></dd></div>)}</dl>}
      <p className="mt-3 text-[11px] text-[var(--text-3)]">Единицы Capacity/Allocatable зависят от режима device plugin. Загрузка GPU, занятая VRAM и температура требуют отдельного источника метрик (например, DCGM).</p>
    </details>
  </section>;
}

export function NodeConditions({ obj }: { obj: K8sObject }) {
  const status = obj.status ?? {};
  const conditions: any[] = ["Ready", "MemoryPressure", "DiskPressure", "PIDPressure"].map((type) => status.conditions?.find((c: any) => c.type === type) ?? { type, status: "Missing" });
  conditions.push(...(status.conditions ?? []).filter((c: any) => !conditions.some((item) => item.type === c.type)));
  return <Section icon={ListChecks} title="Состояния ноды (Conditions)">
      <p className="text-[11px] text-[var(--text-3)]">True — условие выполняется, False — не выполняется, Unknown — состояние неизвестно.</p>
      <div className="space-y-2">{conditions.map((c) => {
        const tone = c.status === "Unknown" || c.status === "Missing" ? "yellow" : c.type === "Ready" ? c.status === "True" ? "green" : "red" : ["MemoryPressure", "DiskPressure", "PIDPressure", "NetworkUnavailable"].includes(c.type) ? c.status === "True" ? "red" : "green" : "gray";
        return <div key={c.type} className="selectable rounded-lg border border-[var(--panel-border)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center gap-2"><b>{c.type}</b><Pill tone={tone}>{c.status === "Missing" ? "Нет данных" : c.status}</Pill><span className="text-[11px] text-[var(--text-3)]">Изменение состояния: {fmtTimestamp(c.lastTransitionTime)}</span>{c.lastHeartbeatTime && <span className="text-[11px] text-[var(--text-3)]">Последний сигнал kubelet: {fmtTimestamp(c.lastHeartbeatTime)}</span>}</div>
          {conditionDescriptions[c.type] && <p className="mt-2 text-[var(--text-3)]">{conditionDescriptions[c.type]}</p>}
          {c.reason && <p className="mt-2 font-medium break-words"><span className="text-[var(--text-3)]">Причина: </span>{c.reason}</p>}{c.message && <p className="mt-1 whitespace-pre-wrap break-words text-[var(--text-2)]"><span className="text-[var(--text-3)]">Сообщение Kubernetes: </span>{c.message}</p>}
        </div>;
      })}</div>
    </Section>;
}

type SortKey = "name" | "ns" | "controller" | "status" | "ready" | "restarts" | "cpu" | "mem" | "reqCpu" | "reqMem" | "limitCpu" | "limitMem";
const columns: { key: SortKey; title: string }[] = [
  { key: "name", title: "Pod" }, { key: "ns", title: "Namespace" }, { key: "controller", title: "Controller" }, { key: "status", title: "Status" }, { key: "ready", title: "Ready" }, { key: "restarts", title: "Restarts" }, { key: "cpu", title: "CPU usage" }, { key: "mem", title: "Memory usage" }, { key: "reqCpu", title: "CPU requests" }, { key: "reqMem", title: "Memory requests" }, { key: "limitCpu", title: "CPU limits" }, { key: "limitMem", title: "Memory limits" },
];
const defaultWidths: Record<SortKey, number> = { name: 260, ns: 140, controller: 190, status: 150, ready: 130, restarts: 90, cpu: 110, mem: 130, reqCpu: 130, reqMem: 145, limitCpu: 115, limitMem: 135 };
export function NodePodsTab({ objRef, active }: { objRef: ObjRef; active: boolean }) {
  const pods = useWatch(active ? [objRef.ctx] : [], RES.pods.gvp, [], true, nodePodsField(objRef.name));
  const metrics = usePodMetricsSnapshot(active ? [objRef.ctx] : []);
  const [search, setSearch] = useState(""), [regex, setRegex] = useState(false), [namespace, setNamespace] = useState(""), [state, setState] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "name", desc: false });
  const [page, setPage] = useState(0);
  const [menuPod, setMenuPod] = useState<K8sObject | null>(null);
  const menu = useContextMenu();
  const widths = useResizableColumns("node-pods", defaultWidths);
  const pattern = useMemo(() => regex ? compileSearchPattern(search) : null, [search, regex]);
  const complete = pods.ready && !pods.errors.length;
  const rows = useMemo(() => pods.items.filter((p) => p.spec?.nodeName === objRef.name).map((pod) => {
    const ready = podReadyCount(pod), readyCondition = pod.status?.conditions?.find((c: any) => c.type === "Ready"), status = podStatus(pod), requests = schedulingRequests(pod), limits = podResources(pod, "limits");
    const key = `${objRef.ctx}/${pod.metadata.namespace}/${pod.metadata.name}`, metric = metrics.metrics.get(key);
    return { pod, metric, issue: metricIssue(metrics, objRef.ctx, key), tone: status.tone,
      name: pod.metadata.name, ns: pod.metadata.namespace ?? "", controller: podController(pod), status: status.text,
      ready: readyCondition?.status === "True" ? 1 : readyCondition?.status === "False" ? 0 : -1, readyText: `${readyCondition?.status ?? "Unknown"} · ${ready.ready}/${ready.total}`, restarts: ready.restarts,
      cpu: metric?.cpu ?? -1, mem: metric?.mem ?? -1, reqCpu: requests.cpu, reqMem: requests.mem,
      limitCpu: podUnlimited(pod, "cpu") ? Infinity : limits.cpu, limitMem: podUnlimited(pod, "memory") ? Infinity : limits.mem,
    };
  }), [pods.items, objRef.name, objRef.ctx, metrics]);
  const shown = rows.filter((r) => (!namespace || r.ns === namespace) && (!state || r.status === state) && nodePodMatches(r, search, pattern)).sort((a, b) => {
    const av = a[sort.key], bv = b[sort.key]; const cmp = typeof av === "number" && typeof bv === "number" ? av === bv ? 0 : av < bv ? -1 : 1 : String(av).localeCompare(String(bv));
    return (sort.desc ? -cmp : cmp) || a.ns.localeCompare(b.ns) || a.name.localeCompare(b.name);
  });
  const currentPage = Math.min(page, Math.max(0, Math.ceil(shown.length / 50) - 1));
  const update = (fn: () => void) => { fn(); setPage(0); };
  return <div className="h-full min-h-0 flex flex-col gap-3 p-4 text-[12px]">
    <PodsState ready={complete} errors={pods.errors} ctx={objRef.ctx} />
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative !min-w-48 flex-1">
        <Search aria-hidden size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
        <input {...noAutoText} aria-label="Поиск Pod на ноде" aria-invalid={!!pattern?.error} placeholder="Pod, namespace, controller или статус…" className={`${inputCls} !pl-8 !pr-10`} value={search} onChange={(e) => update(() => setSearch(e.target.value))} />
        <div className="absolute right-1 top-1/2 -translate-y-1/2"><RegexToggle enabled={regex} onChange={(value) => update(() => setRegex(value))} /></div>
      </div>
      <FilterSelect aria-label="Namespace" className="max-w-48" value={namespace} onChange={(e) => update(() => setNamespace(e.target.value))}><option value="">Все namespaces</option>{[...new Set(rows.map((r) => r.ns))].sort().map((ns) => <option key={ns}>{ns}</option>)}</FilterSelect>
      <FilterSelect aria-label="Статус Pod" className="max-w-48" value={state} onChange={(e) => update(() => setState(e.target.value))}><option value="">Все статусы</option>{[...new Set(rows.map((r) => r.status))].sort().map((s) => <option key={s}>{s}</option>)}</FilterSelect>
    </div>
    {pattern?.error && <p role="alert" className="text-[var(--red)]">{pattern.error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-[11px] text-[var(--text-3)]">{shown.length} / {rows.length} Pods · Потяните границу заголовка, чтобы изменить ширину.</p><Btn variant="ghost" disabled={!widths.hasOverrides} onClick={widths.reset} title="Сбросить ширину всех колонок Pod на ноде"><RotateCcw size={12} />Сбросить ширину</Btn></div>
    <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--panel-border)]">
      <table className="table-fixed border-collapse whitespace-nowrap text-left tabular-nums [&_td]:overflow-hidden [&_td]:text-ellipsis" style={{ width: columns.reduce((sum, c) => sum + widths.widthOf(c.key), 88) }}>
      <colgroup>{columns.map((c) => <col key={c.key} style={{ width: widths.widthOf(c.key) }} />)}<col style={{ width: 88 }} /></colgroup>
      <thead className="sticky top-0 z-10 bg-[var(--bg-raised)]"><tr>{columns.map((c) => <th key={c.key} aria-sort={sort.key === c.key ? sort.desc ? "descending" : "ascending" : "none"} className="relative h-9 font-medium text-[var(--text-3)]"><button className="flex h-full w-full items-center gap-1 overflow-hidden px-3 text-left text-[11.5px] hover:text-[var(--text)]" title={c.title} onClick={() => update(() => setSort({ key: c.key, desc: sort.key === c.key ? !sort.desc : false }))}><span className="truncate">{c.title}</span>{sort.key === c.key && <span className="shrink-0">{sort.desc ? "↓" : "↑"}</span>}</button><span {...widths.handleProps(c.key, c.title)} /></th>)}<th className="sticky right-0 bg-[var(--bg-raised)] px-3 text-[11.5px]">Actions</th></tr></thead>
      <tbody>{shown.slice(currentPage * 50, currentPage * 50 + 50).map((r) => {
        const ref: ObjRef = { ctx: objRef.ctx, gvp: RES.pods.gvp, name: r.name, ns: r.ns, uid: r.pod.metadata.uid };
        return <tr
          key={r.pod.metadata.uid ?? `${r.ns}/${r.name}`}
          className="border-t border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
          onDoubleClick={(event) => {
            if (hasSelectionInside(event.currentTarget) || (event.target instanceof Element && event.target.closest("button:not([data-pod-name])"))) return;
            useApp.getState().openObject(ref);
            useApp.getState().pinObject(objSessionId(ref));
          }}
          onContextMenu={(event) => {
            if (hasSelectionInside(event.currentTarget) || (event.target instanceof Element && event.target.closest("button:not([data-pod-name])"))) return;
            setMenuPod(r.pod);
            menu.open(event);
          }}
        >
          <td className="px-3 py-2" title={r.name}><button data-pod-name className="select-none block max-w-full truncate text-[var(--accent)] hover:underline" onClick={() => useApp.getState().openObject(ref)}>{r.name}</button></td><td className="selectable px-3 py-2" title={r.ns}>{r.ns}</td><td className="selectable px-3 py-2" title={r.controller}>{r.controller}</td><td className="px-3 py-2" title={r.status}><Pill tone={r.tone}>{r.status}</Pill></td><td className="px-3 py-2" title={`Condition Ready у Pod · готовых container / всего container: ${r.readyText}`}>{r.readyText}</td><td className="px-3 py-2">{r.restarts}</td>
          <td className="px-3 py-2" title={r.issue ?? `Замер ${fmtTimestamp(r.metric?.timestamp)} · окно ${r.metric?.window}`}>{r.cpu >= 0 ? cpu(r.cpu) : "—"}</td><td className="px-3 py-2" title={r.issue}>{r.mem >= 0 ? mem(r.mem) : "—"}</td><td className="px-3 py-2">{cpu(r.reqCpu)}</td><td className="px-3 py-2">{mem(r.reqMem)}</td><td className="px-3 py-2">{r.limitCpu === Infinity ? "∞" : cpu(r.limitCpu)}</td><td className="px-3 py-2">{r.limitMem === Infinity ? "∞" : mem(r.limitMem)}</td>
          <td className="sticky right-0 bg-[var(--bg-content)] px-3 py-2"><PodDeleteButton objRef={ref} disabled={!active || !complete || !ref.uid || !!r.pod.metadata.deletionTimestamp} /></td>
        </tr>;
      })}</tbody></table>
      {!shown.length && <p className="p-5 text-[var(--text-3)]">{complete ? "На этой ноде нет подходящих Pod." : "Ожидание данных о Pod…"}</p>}
    </div>
    <p className="text-[11px] text-[var(--text-3)]">Usage: metrics-server, «—» при недоступных/устаревших данных. Requests учитывают resize. ∞ — есть container без limit.</p>
    <div className="flex items-center justify-between gap-2 pr-14 text-[11px]"><span>{currentPage * 50 + (shown.length ? 1 : 0)}–{Math.min(shown.length, (currentPage + 1) * 50)} из {shown.length}</span><div className="flex gap-2"><Btn disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Назад</Btn><Btn disabled={(currentPage + 1) * 50 >= shown.length} onClick={() => setPage(currentPage + 1)}>Вперёд</Btn></div></div>
    <ContextMenu pos={menu.pos} onClose={menu.close}>
      {menuPod && <RowActions obj={menuPod} res={RES.pods} />}
    </ContextMenu>
  </div>;
}
