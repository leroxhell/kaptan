import { ArrowDownToLine, ArrowUpFromLine, Boxes, Gauge, KeyRound, Link2, ListChecks, Network, Scale, ShieldCheck, Target, UserRound, Users } from "lucide-react";
import { useMemo } from "react";
import type { GvpRef, K8sObject } from "../../lib/api";
import { ageOf, fmtBytes, fmtCpu, fmtTimestamp, parseCpu, parseMem } from "../../lib/format";
import { podStatus } from "../../lib/podstatus";
import { labelsMatch } from "../../lib/selectors";
import { RES } from "../../data/registry";
import { useWarm, useWatch } from "../../data/watch";
import { useApp, type ObjRef } from "../../store/app";
import { Pill } from "../../ui/prims";
import { Card, Columns, LabelChips, Link, ListCard, Notice, ObjectRow, ReadState, Row, Tile, Tiles } from "./cardKit";
import { ConditionPills } from "./overviewParts";
import { workloadState } from "./WorkloadOverview";

const KINDS = new Set(["Namespace", "HorizontalPodAutoscaler", "PodDisruptionBudget", "NetworkPolicy", "ServiceAccount", "Role", "ClusterRole", "RoleBinding", "ClusterRoleBinding", "ResourceQuota", "LimitRange", "Endpoints"]);
export const hasClusterOverview = (kind: string) => KINDS.has(kind);

const age = (obj: K8sObject) => <Tile label="Age" title={fmtTimestamp(obj.metadata.creationTimestamp)}>{ageOf(obj.metadata.creationTimestamp)}</Tile>;
const open = (ctx: string, gvp: GvpRef, name: string, ns?: string | null) => () => useApp.getState().openObject({ ctx, gvp, name, ns: gvp.namespaced ? ns ?? undefined : undefined });
const gvpOfKind = (kind: string): GvpRef | undefined => Object.values(RES).find((r) => r.gvp.kind === kind)?.gvp;

export function ClusterOverview({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  switch (objRef.gvp.kind) {
    case "Namespace": return <NamespaceCard obj={obj} objRef={objRef} active={active} />;
    case "HorizontalPodAutoscaler": return <HpaCard obj={obj} objRef={objRef} />;
    case "PodDisruptionBudget": return <PdbCard obj={obj} objRef={objRef} active={active} />;
    case "NetworkPolicy": return <NetworkPolicyCard obj={obj} objRef={objRef} active={active} />;
    case "ServiceAccount": return <ServiceAccountCard obj={obj} objRef={objRef} active={active} />;
    case "Role": case "ClusterRole": return <RoleCard obj={obj} objRef={objRef} active={active} />;
    case "RoleBinding": case "ClusterRoleBinding": return <BindingCard obj={obj} objRef={objRef} active={active} />;
    case "ResourceQuota": return <QuotaCard obj={obj} />;
    case "LimitRange": return <LimitRangeCard obj={obj} />;
    case "Endpoints": return <EndpointsCard obj={obj} objRef={objRef} />;
  }
  return null;
}

function NamespaceCard({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const warm = useWarm(active);
  const ns = [obj.metadata.name];
  const pods = useWatch([objRef.ctx], RES.pods.gvp, ns, warm);
  const deployments = useWatch([objRef.ctx], RES.deployments.gvp, ns, warm);
  const statefulsets = useWatch([objRef.ctx], RES.statefulsets.gvp, ns, warm);
  const quotas = useWatch([objRef.ctx], RES.resourcequotas.gvp, ns, warm);
  const inNs = (items: K8sObject[]) => items.filter((i) => i.metadata.namespace === obj.metadata.name);
  const podList = inNs(pods.items);
  const unhealthy = podList.filter((p) => !p.metadata.deletionTimestamp && p.status?.phase !== "Succeeded" && podStatus(p).tone !== "green");
  const workloads = [...inNs(deployments.items).map((d) => ["Deployment", d] as const), ...inNs(statefulsets.items).map((s) => ["StatefulSet", s] as const)];
  const degraded = workloads.filter(([k, w]) => !["green", "gray", "blue"].includes(workloadState(k, w).tone));
  const terminating = obj.status?.phase === "Terminating";
  return (
    <>
      <Tiles>
        <Tile label="Status"><Pill tone={terminating ? "yellow" : "green"}>{obj.status?.phase ?? "Active"}</Pill></Tile>
        <Tile label="Pods" tone={unhealthy.length ? "yellow" : "gray"} sub={unhealthy.length ? `${unhealthy.length} с проблемами` : undefined}>{pods.ready ? podList.length : "…"}</Tile>
        <Tile label="Workloads" tone={degraded.length ? "yellow" : "gray"} sub={degraded.length ? `${degraded.length} не готовы` : undefined}>{deployments.ready && statefulsets.ready ? workloads.length : "…"}</Tile>
        {age(obj)}
      </Tiles>
      {terminating && <Notice tone="yellow">Namespace удаляется. Если это длится долго — посмотрите conditions ниже: обычно мешают finalizers ресурсов внутри.</Notice>}
      {(obj.status?.conditions ?? []).length > 0 && <ConditionPills conds={obj.status?.conditions ?? []} toneOf={(c) => c.status === "True" ? "red" : "green"} />}
      <ReadState ready={pods.ready} errors={pods.errors} ctx={objRef.ctx} label="Pods" />
      {inNs(quotas.items).map((q) => <QuotaCard key={q.metadata.uid} obj={q} title={`Квота ${q.metadata.name}`} />)}
      {unhealthy.length > 0 && <ListCard title="Pod с проблемами" icon={Boxes} count={unhealthy.length}>
        {unhealthy.slice(0, 15).map((p) => { const st = podStatus(p); return <ObjectRow key={p.metadata.uid} name={p.metadata.name} status={st.text} tone={st.tone} age={p.metadata.creationTimestamp} onOpen={open(objRef.ctx, RES.pods.gvp, p.metadata.name, p.metadata.namespace)} />; })}
      </ListCard>}
      {degraded.length > 0 && <ListCard title="Workloads не готовы" icon={Boxes} count={degraded.length}>
        {degraded.map(([k, w]) => { const st = workloadState(k, w); return <ObjectRow key={w.metadata.uid} name={`${k} ${w.metadata.name}`} status={st.text} tone={st.tone} detail={`${w.status?.readyReplicas ?? 0}/${w.spec?.replicas ?? 0}`} onOpen={open(objRef.ctx, (k === "Deployment" ? RES.deployments : RES.statefulsets).gvp, w.metadata.name, w.metadata.namespace)} />; })}
      </ListCard>}
    </>
  );
}

function metricLine(spec: any, current: any): { name: string; target: string; now: string; pct?: number } {
  const type = spec.type;
  const src = spec[type.charAt(0).toLowerCase() + type.slice(1)] ?? {};
  const cur = current?.[type.charAt(0).toLowerCase() + type.slice(1)] ?? {};
  const name = type === "Resource" || type === "ContainerResource" ? `${src.name}${src.container ? ` · ${src.container}` : ""}` : src.metric?.name ?? type;
  const t = src.target ?? {};
  if (t.type === "Utilization") {
    const now = cur.current?.averageUtilization;
    return { name, target: `${t.averageUtilization}%`, now: now != null ? `${now}%` : "—", pct: now != null ? now / t.averageUtilization : undefined };
  }
  const target = t.averageValue ?? t.value ?? "—";
  const now = cur.current?.averageValue ?? cur.current?.value ?? "—";
  return { name, target: String(target), now: String(now) };
}

function HpaCard({ obj, objRef }: { obj: K8sObject; objRef: ObjRef }) {
  const spec = obj.spec ?? {}, s = obj.status ?? {};
  const target = spec.scaleTargetRef ?? {};
  const targetGvp = gvpOfKind(target.kind);
  const metrics: any[] = spec.metrics ?? [];
  const conds: any[] = s.conditions ?? [];
  const inactive = conds.find((c) => c.type === "ScalingActive" && c.status === "False");
  const limited = conds.find((c) => c.type === "ScalingLimited" && c.status === "True");
  const atMax = (s.currentReplicas ?? 0) >= (spec.maxReplicas ?? Infinity);
  return (
    <>
      <Tiles>
        <Tile label="Replicas" sub={`желаемо ${s.desiredReplicas ?? "—"}`}>{s.currentReplicas ?? "—"}</Tile>
        <Tile label="Min / Max" tone={atMax ? "yellow" : "gray"} sub={atMax ? "упёрся в max" : undefined}>{spec.minReplicas ?? 1} / {spec.maxReplicas}</Tile>
        <Tile label="Последнее масштабирование">{s.lastScaleTime ? `${ageOf(s.lastScaleTime)} назад` : "—"}</Tile>
        {age(obj)}
      </Tiles>
      {inactive && <Notice tone="red"><b>{inactive.reason}</b> — {inactive.message}</Notice>}
      {limited && !inactive && <Notice tone="yellow"><b>{limited.reason}</b> — {limited.message}</Notice>}
      <Columns>
        <Card title="Target" icon={Target}>
          <Row label={target.kind}>{targetGvp ? <Link onClick={open(objRef.ctx, targetGvp, target.name, objRef.ns)}>{target.name}</Link> : target.name}</Row>
          {spec.behavior?.scaleDown?.stabilizationWindowSeconds != null && <Row label="Stabilization ↓">{spec.behavior.scaleDown.stabilizationWindowSeconds}s</Row>}
          {spec.behavior?.scaleUp?.stabilizationWindowSeconds != null && <Row label="Stabilization ↑">{spec.behavior.scaleUp.stabilizationWindowSeconds}s</Row>}
        </Card>
        <Card title="Метрики" icon={Gauge}>
          {metrics.map((m, i) => {
            const line = metricLine(m, (s.currentMetrics ?? [])[i]);
            const over = line.pct !== undefined && line.pct > 1;
            return <Row key={i} label={line.name}><span className={over ? "text-[var(--yellow)]" : ""}>{line.now}</span><span className="text-[var(--text-2)]"> из цели {line.target}</span></Row>;
          })}
          {!metrics.length && <div className="px-3 py-1 text-[12px] text-[var(--text-2)]">Метрики не заданы (по умолчанию CPU 80%)</div>}
        </Card>
      </Columns>
      {conds.length > 0 && <ConditionPills conds={conds} toneOf={(c) => c.type === "ScalingLimited" ? (c.status === "True" ? "yellow" : "green") : c.status === "True" ? "green" : "red"} />}
    </>
  );
}

function useSelectedPods(objRef: ObjRef, obj: K8sObject, active: boolean, selector: any) {
  const warm = useWarm(active);
  const ns = obj.metadata.namespace ? [obj.metadata.namespace] : [];
  const pods = useWatch([objRef.ctx], RES.pods.gvp, ns, warm && !!selector);
  const matched = useMemo(() => {
    if (!selector) return [];
    const empty = !Object.keys(selector.matchLabels ?? {}).length && !(selector.matchExpressions ?? []).length;
    return pods.items.filter((p) => p.metadata.namespace === obj.metadata.namespace && (empty || labelsMatch(p.metadata.labels, selector)));
  }, [pods.items, selector, obj.metadata.namespace]);
  return { ...pods, matched };
}

function PdbCard({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const spec = obj.spec ?? {}, s = obj.status ?? {};
  const pods = useSelectedPods(objRef, obj, active, spec.selector);
  const allowed = s.disruptionsAllowed ?? 0;
  return (
    <>
      <Tiles>
        <Tile label="Можно прервать" tone={allowed === 0 ? "red" : "green"} sub={allowed === 0 ? "eviction заблокирован" : undefined}>{allowed}</Tile>
        <Tile label="Healthy" tone={(s.currentHealthy ?? 0) < (s.desiredHealthy ?? 0) ? "yellow" : "gray"} sub={`нужно ${s.desiredHealthy ?? "—"}`}>{s.currentHealthy ?? 0}</Tile>
        <Tile label="Pod под защитой">{s.expectedPods ?? pods.matched.length}</Tile>
        {age(obj)}
      </Tiles>
      {allowed === 0 && <Notice tone="red">Сейчас ни один Pod нельзя выселить: здоровых ровно столько, сколько требует правило. Drain нод с этими Pod будет ждать, пока не появится запас (больше реплик или ослабленное правило).</Notice>}
      <Columns>
        <Card title="Правило" icon={ShieldCheck}>
          {spec.minAvailable != null && <Row label="minAvailable">{spec.minAvailable}</Row>}
          {spec.maxUnavailable != null && <Row label="maxUnavailable">{spec.maxUnavailable}</Row>}
          <Row label="Selector"><LabelChips map={spec.selector?.matchLabels} /></Row>
          {spec.unhealthyPodEvictionPolicy && <Row label="Unhealthy Pod">{spec.unhealthyPodEvictionPolicy}</Row>}
        </Card>
        <SelectedPods pods={pods.matched} objRef={objRef} ready={pods.ready} errors={pods.errors} />
      </Columns>
    </>
  );
}

function SelectedPods({ pods, objRef, ready, errors, title = "Pods" }: { pods: K8sObject[]; objRef: ObjRef; ready: boolean; errors: { ctx: string; error: string }[]; title?: string }) {
  return (
    <div className="space-y-2">
      <ReadState ready={ready} errors={errors} ctx={objRef.ctx} label="Pods" />
      <ListCard title={title} icon={Boxes} count={pods.length} empty={ready ? "Pod нет" : "Загрузка…"}>
        {pods.slice(0, 20).map((p) => { const st = podStatus(p); return <ObjectRow key={p.metadata.uid} name={p.metadata.name} status={st.text} tone={st.tone} age={p.metadata.creationTimestamp} onOpen={open(objRef.ctx, RES.pods.gvp, p.metadata.name, p.metadata.namespace)} />; })}
      </ListCard>
    </div>
  );
}

function peerText(peer: any): string {
  if (peer.ipBlock) return `IP ${peer.ipBlock.cidr}${(peer.ipBlock.except ?? []).length ? ` кроме ${peer.ipBlock.except.join(", ")}` : ""}`;
  const parts: string[] = [];
  const sel = (s: any) => Object.entries(s?.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`).join(",") || "все";
  if (peer.namespaceSelector) parts.push(`namespace: ${sel(peer.namespaceSelector)}`);
  if (peer.podSelector) parts.push(`Pod: ${sel(peer.podSelector)}`);
  return parts.join(" · ") || "любой";
}
const portsText = (ports: any[]) => (ports ?? []).map((p) => `${p.port ?? "все"}${p.endPort ? `-${p.endPort}` : ""}/${p.protocol ?? "TCP"}`).join(", ") || "все порты";

function NetworkPolicyCard({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const spec = obj.spec ?? {};
  const types: string[] = spec.policyTypes ?? ["Ingress", ...(spec.egress ? ["Egress"] : [])];
  const pods = useSelectedPods(objRef, obj, active, spec.podSelector ?? {});
  const ingress: any[] = spec.ingress ?? [], egress: any[] = spec.egress ?? [];
  const rules = (list: any[], dir: "from" | "to") => list.map((r, i) => <Row key={i} label={`Правило ${i + 1}`}>{(r[dir] ?? []).map(peerText).join("; ") || "отовсюду"} <span className="text-[var(--text-2)]">· {portsText(r.ports)}</span></Row>);
  return (
    <>
      <Tiles>
        <Tile label="Направления">{types.join(" + ")}</Tile>
        <Tile label="Pod под правилом">{pods.ready ? pods.matched.length : "…"}</Tile>
        <Tile label="Ingress правил" tone={types.includes("Ingress") && !ingress.length ? "red" : "gray"} sub={types.includes("Ingress") && !ingress.length ? "весь входящий запрещён" : undefined}>{ingress.length}</Tile>
        <Tile label="Egress правил" tone={types.includes("Egress") && !egress.length ? "red" : "gray"} sub={types.includes("Egress") && !egress.length ? "весь исходящий запрещён" : undefined}>{egress.length}</Tile>
      </Tiles>
      <Card title="Применяется к" icon={Target}>
        <Row label="Pod selector">{Object.keys(spec.podSelector?.matchLabels ?? {}).length ? <LabelChips map={spec.podSelector.matchLabels} /> : <span>все Pod namespace {obj.metadata.namespace}</span>}</Row>
      </Card>
      <Columns>
        {types.includes("Ingress") && <Card title="Входящий трафик" icon={ArrowDownToLine}>{ingress.length ? rules(ingress, "from") : <div className="px-3 py-1 text-[12px] text-[var(--red)]">Запрещён весь входящий трафик</div>}</Card>}
        {types.includes("Egress") && <Card title="Исходящий трафик" icon={ArrowUpFromLine}>{egress.length ? rules(egress, "to") : <div className="px-3 py-1 text-[12px] text-[var(--red)]">Запрещён весь исходящий трафик, включая DNS</div>}</Card>}
      </Columns>
      <SelectedPods pods={pods.matched} objRef={objRef} ready={pods.ready} errors={pods.errors} title="Pod под правилом" />
    </>
  );
}

function useBindings(objRef: ObjRef, active: boolean, namespace?: string) {
  const warm = useWarm(active);
  const rb = useWatch([objRef.ctx], RES.rolebindings.gvp, namespace ? [namespace] : [], warm);
  const crb = useWatch([objRef.ctx], RES.clusterrolebindings.gvp, [], warm);
  return { items: [...rb.items, ...crb.items], ready: rb.ready && crb.ready, errors: [...rb.errors, ...crb.errors] };
}

function bindingRow(b: K8sObject, objRef: ObjRef, detail: string) {
  const gvp = (b.kind === "ClusterRoleBinding" || !b.metadata.namespace ? RES.clusterrolebindings : RES.rolebindings).gvp;
  return <ObjectRow key={b.metadata.uid} name={`${gvp.kind} ${b.metadata.namespace ? `${b.metadata.namespace}/` : ""}${b.metadata.name}`} detail={detail} onOpen={open(objRef.ctx, gvp, b.metadata.name, b.metadata.namespace)} />;
}

function ServiceAccountCard({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const ns = obj.metadata.namespace;
  const warm = useWarm(active);
  const pods = useWatch([objRef.ctx], RES.pods.gvp, ns ? [ns] : [], warm);
  const bindings = useBindings(objRef, active, ns);
  const using = pods.items.filter((p) => p.metadata.namespace === ns && (p.spec?.serviceAccountName ?? "default") === obj.metadata.name);
  const mine = bindings.items.filter((b) => (b.subjects ?? []).some((s: any) => s.kind === "ServiceAccount" && s.name === obj.metadata.name && (s.namespace ?? b.metadata.namespace) === ns));
  const pull: any[] = obj.imagePullSecrets ?? [];
  return (
    <>
      <Tiles>
        <Tile label="Pods используют">{pods.ready ? using.length : "…"}</Tile>
        <Tile label="Bindings" sub="права через RoleBinding">{bindings.ready ? mine.length : "…"}</Tile>
        <Tile label="Token в Pod" sub="automountServiceAccountToken">{obj.automountServiceAccountToken === false ? "нет" : "да"}</Tile>
        {age(obj)}
      </Tiles>
      <Columns>
        <ListCard title="Права" icon={ShieldCheck} count={mine.length} empty={bindings.ready ? "RoleBinding на этот ServiceAccount нет — прав сверх default нет" : "Загрузка…"}>
          {mine.map((b) => bindingRow(b, objRef, `${b.roleRef?.kind} ${b.roleRef?.name}`))}
        </ListCard>
        <Card title="Secrets" icon={KeyRound}>
          {pull.map((s) => <Row key={s.name} label="imagePullSecret"><Link onClick={open(objRef.ctx, RES.secrets.gvp, s.name, ns)}>{s.name}</Link></Row>)}
          {(obj.secrets ?? []).map((s: any) => <Row key={s.name} label="Secret"><Link onClick={open(objRef.ctx, RES.secrets.gvp, s.name, ns)}>{s.name}</Link></Row>)}
          {!pull.length && !(obj.secrets ?? []).length && <div className="px-3 py-1 text-[12px] text-[var(--text-2)]">Нет</div>}
        </Card>
      </Columns>
      <SelectedPods pods={using} objRef={objRef} ready={pods.ready} errors={pods.errors} title="Pods с этим ServiceAccount" />
    </>
  );
}

function RulesCard({ rules, title = "Rules" }: { rules: any[]; title?: string }) {
  return (
    <Card title={`${title} · ${rules.length}`} icon={ListChecks}>
      {rules.map((r, i) => {
        const verbs: string[] = r.verbs ?? [];
        const resources: string[] = r.resources ?? (r.nonResourceURLs ?? []);
        const wildcard = verbs.includes("*") || resources.includes("*");
        const writes = verbs.some((v) => ["create", "update", "patch", "delete", "deletecollection", "*", "escalate", "bind", "impersonate"].includes(v));
        return (
          <Row key={i} label={(r.apiGroups ?? [""]).map((g: string) => g || "core").join(", ")}>
            <span className="mono text-[12px]">{resources.join(", ") || "—"}</span>
            {(r.resourceNames ?? []).length > 0 && <span className="text-[var(--text-2)]"> ({r.resourceNames.join(", ")})</span>}
            <span className={wildcard ? "text-[var(--red)]" : writes ? "text-[var(--yellow)]" : "text-[var(--text-2)]"}> · {verbs.join(", ")}</span>
          </Row>
        );
      })}
      {!rules.length && <div className="px-3 py-1 text-[12px] text-[var(--text-2)]">Rules нет</div>}
    </Card>
  );
}

function RoleCard({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const rules: any[] = obj.rules ?? [];
  const bindings = useBindings(objRef, active, obj.metadata.namespace);
  const kind = objRef.gvp.kind;
  const mine = bindings.items.filter((b) => b.roleRef?.kind === kind && b.roleRef?.name === obj.metadata.name && (kind === "ClusterRole" || b.metadata.namespace === obj.metadata.namespace));
  const wildcard = rules.some((r) => (r.verbs ?? []).includes("*") && (r.resources ?? []).includes("*"));
  return (
    <>
      <Tiles>
        <Tile label="Rules">{rules.length}</Tile>
        <Tile label="Bindings">{bindings.ready ? mine.length : "…"}</Tile>
        <Tile label="Уровень" tone={wildcard ? "red" : "gray"} sub={wildcard ? "полный доступ" : undefined}>{wildcard ? "admin" : kind === "ClusterRole" ? "кластер" : "namespace"}</Tile>
        {age(obj)}
      </Tiles>
      {obj.aggregationRule && <Notice tone="blue">Агрегированная роль: rules собираются из ClusterRole с labels {(obj.aggregationRule.clusterRoleSelectors ?? []).map((s: any) => Object.entries(s.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`).join(",")).join("; ")}.</Notice>}
      <RulesCard rules={rules} />
      <ListCard title="Кому выдана" icon={Users} count={mine.length} empty={bindings.ready ? "Никому: binding на эту роль нет" : "Загрузка…"}>
        {mine.map((b) => bindingRow(b, objRef, (b.subjects ?? []).map((s: any) => `${s.kind} ${s.name}`).slice(0, 3).join(", ")))}
      </ListCard>
    </>
  );
}

function BindingCard({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const role = obj.roleRef ?? {};
  const warm = useWarm(active);
  const roleGvp = role.kind === "ClusterRole" ? RES.clusterroles.gvp : RES.roles.gvp;
  const roles = useWatch([objRef.ctx], roleGvp, role.kind === "Role" && obj.metadata.namespace ? [obj.metadata.namespace] : [], warm);
  const bound = roles.items.find((r) => r.metadata.name === role.name && (role.kind === "ClusterRole" || r.metadata.namespace === obj.metadata.namespace));
  const subjects: any[] = obj.subjects ?? [];
  return (
    <>
      <Tiles>
        <Tile label="Роль" sub={role.kind}><span className="truncate text-[13px]">{role.name}</span></Tile>
        <Tile label="Subjects">{subjects.length}</Tile>
        <Tile label="Действует" sub={obj.metadata.namespace ? `namespace ${obj.metadata.namespace}` : undefined}>{obj.metadata.namespace ? "namespace" : "весь кластер"}</Tile>
        {age(obj)}
      </Tiles>
      {roles.ready && !bound && <Notice tone="red">{role.kind} {role.name} не найдена — binding не даёт никаких прав.</Notice>}
      <Columns>
        <ListCard title="Subjects" icon={UserRound} count={subjects.length}>
          {subjects.map((s, i) => <ObjectRow key={i} name={`${s.kind} ${s.namespace ? `${s.namespace}/` : ""}${s.name}`}
            onOpen={s.kind === "ServiceAccount" ? open(objRef.ctx, RES.serviceaccounts.gvp, s.name, s.namespace ?? obj.metadata.namespace) : undefined} />)}
        </ListCard>
        <Card title="Роль" icon={Link2}>
          <Row label={role.kind}><Link onClick={open(objRef.ctx, roleGvp, role.name, obj.metadata.namespace)}>{role.name}</Link></Row>
        </Card>
      </Columns>
      {bound && <RulesCard rules={bound.rules ?? []} title="Даёт права" />}
    </>
  );
}

function quotaValue(key: string, v: string): number {
  if (key.includes("memory") || key.includes("storage")) return parseMem(v);
  if (key.includes("cpu")) return parseCpu(v);
  return Number(v) || 0;
}
function quotaText(key: string, n: number): string {
  if (key.includes("memory") || key.includes("storage")) return fmtBytes(n);
  if (key.includes("cpu")) return fmtCpu(n);
  return String(n);
}

function QuotaCard({ obj, title }: { obj: K8sObject; title?: string }) {
  const hard: Record<string, string> = obj.status?.hard ?? obj.spec?.hard ?? {};
  const used: Record<string, string> = obj.status?.used ?? {};
  const rows = Object.keys(hard).map((k) => { const h = quotaValue(k, hard[k]), u = quotaValue(k, used[k] ?? "0"); return { k, h, u, pct: h > 0 ? u / h : 0 }; }).sort((a, b) => b.pct - a.pct);
  return (
    <>
      {!title && <Tiles>
        <Tile label="Ресурсов">{rows.length}</Tile>
        <Tile label="Максимум" tone={rows[0]?.pct >= 1 ? "red" : rows[0]?.pct >= 0.8 ? "yellow" : "gray"} sub={rows[0]?.k}>{rows[0] ? `${Math.round(rows[0].pct * 100)}%` : "—"}</Tile>
        <Tile label="Исчерпано" tone={rows.some((r) => r.pct >= 1) ? "red" : "gray"}>{rows.filter((r) => r.pct >= 1).length}</Tile>
        {age(obj)}
      </Tiles>}
      <Card title={title ?? "Использование"} icon={Scale}>
        <div className="space-y-2 px-3 pb-1.5 pt-0.5">
          {rows.map((r) => (
            <div key={r.k}>
              <div className="flex items-baseline justify-between text-[12px]"><span className="mono text-[var(--text-2)]">{r.k}</span><span className="mono text-[11.5px]"><span className="text-[var(--text)]">{quotaText(r.k, r.u)}</span><span className="text-[var(--text-3)]"> / {quotaText(r.k, r.h)}</span></span></div>
              <div className="mt-1 h-[6px] rounded-full bg-[var(--bg-active)]"><div className="h-full rounded-full" style={{ width: `${Math.min(100, r.pct * 100)}%`, background: r.pct >= 1 ? "var(--red)" : r.pct >= 0.8 ? "var(--yellow)" : "var(--accent)" }} /></div>
            </div>
          ))}
          {!rows.length && <div className="text-[12px] text-[var(--text-2)]">Ограничений нет</div>}
        </div>
      </Card>
    </>
  );
}

function LimitRangeCard({ obj }: { obj: K8sObject }) {
  const limits: any[] = obj.spec?.limits ?? [];
  const fmt = (m?: Record<string, string>) => Object.entries(m ?? {}).map(([k, v]) => `${k} ${v}`).join(" · ") || "—";
  return (
    <>
      {limits.map((l, i) => (
        <Card key={i} title={l.type} icon={Scale}>
          <Row label="default limit">{fmt(l.default)}</Row>
          <Row label="default request">{fmt(l.defaultRequest)}</Row>
          <Row label="min">{fmt(l.min)}</Row>
          <Row label="max">{fmt(l.max)}</Row>
          {l.maxLimitRequestRatio && <Row label="limit / request">{fmt(l.maxLimitRequestRatio)}</Row>}
        </Card>
      ))}
      <Notice tone="blue">Значения по умолчанию подставляются в container без своих requests и limits при создании Pod; уже работающие Pod не меняются.</Notice>
    </>
  );
}

function EndpointsCard({ obj, objRef }: { obj: K8sObject; objRef: ObjRef }) {
  const subsets: any[] = obj.subsets ?? [];
  const ready = subsets.flatMap((s) => (s.addresses ?? []).map((a: any) => ({ ...a, ready: true })));
  const notReady = subsets.flatMap((s) => (s.notReadyAddresses ?? []).map((a: any) => ({ ...a, ready: false })));
  const ports = [...new Set(subsets.flatMap((s) => (s.ports ?? []).map((p: any) => `${p.port}/${p.protocol ?? "TCP"}`)))];
  return (
    <>
      <Tiles>
        <Tile label="Ready" tone={ready.length ? "gray" : "red"}>{ready.length}</Tile>
        <Tile label="Не Ready" tone={notReady.length ? "yellow" : "gray"}>{notReady.length}</Tile>
        <Tile label="Ports"><span className="mono text-[13px]">{ports.join(", ") || "—"}</span></Tile>
        {age(obj)}
      </Tiles>
      <ListCard title="Адреса" icon={Network} count={ready.length + notReady.length} empty="Адресов нет: под Service нет Ready Pod">
        {[...notReady, ...ready].slice(0, 50).map((a, i) => (
          <ObjectRow key={i} name={a.ip} status={a.ready ? "Ready" : "NotReady"} tone={a.ready ? "green" : "yellow"} detail={[a.targetRef?.name, a.nodeName].filter(Boolean).join(" · ")}
            onOpen={a.targetRef?.kind === "Pod" ? open(objRef.ctx, RES.pods.gvp, a.targetRef.name, a.targetRef.namespace) : undefined} />
        ))}
      </ListCard>
    </>
  );
}
