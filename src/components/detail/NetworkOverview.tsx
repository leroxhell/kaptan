import { Boxes, Globe, Lock, Network, Route } from "lucide-react";
import { useMemo } from "react";
import type { K8sObject } from "../../lib/api";
import { ageOf, fmtTimestamp } from "../../lib/format";
import { ingressBackends, ingressClass, ingressUrl, podBackendReady, serviceExternalAddresses, serviceForwardUnavailable } from "../../lib/networking";
import { podReadyCount, podStatus } from "../../lib/podstatus";
import { RES } from "../../data/registry";
import { useWarm, useWatch } from "../../data/watch";
import { useApp, type ObjRef } from "../../store/app";
import { CopyableValue } from "../../ui/CopyableValue";
import { Pill } from "../../ui/prims";
import { Card, Columns, LabelChips, Link, ListCard, Notice, ObjectRow, ReadState, Row, Tile, Tiles } from "./cardKit";
import { PortForwardButton } from "./PortForwardButton";

function selects(selector: Record<string, string> | undefined, pod: K8sObject): boolean {
  return !!selector && Object.keys(selector).length > 0 && Object.entries(selector).every(([k, v]) => pod.metadata.labels?.[k] === v);
}

export function ServiceOverview({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const ns = obj.metadata.namespace ?? objRef.ns ?? null;
  const spec = obj.spec ?? {};
  const external = spec.type === "ExternalName";
  const selector: Record<string, string> | undefined = external ? undefined : spec.selector;
  const hasSelector = !!selector && Object.keys(selector).length > 0;
  const warm = useWarm(active);
  const pods = useWatch([objRef.ctx], RES.pods.gvp, ns ? [ns] : [], warm && hasSelector);
  const ingresses = useWatch([objRef.ctx], RES.ingresses.gvp, ns ? [ns] : [], warm);
  const matched = useMemo(() => pods.items.filter((p) => (p.metadata.namespace ?? null) === ns && selects(selector, p)), [pods.items, selector, ns]);
  const readyCount = matched.filter(podBackendReady).length;
  const routes = useMemo(() => ingresses.items.filter((i) => ingressBackends(i).some((r) => r.service === obj.metadata.name)), [ingresses.items, obj.metadata.name]);
  const clusterIPs: string[] = (spec.clusterIPs ?? [spec.clusterIP]).filter((ip: string) => ip && ip !== "None");
  const dns = ns ? `${obj.metadata.name}.${ns}.svc.cluster.local` : obj.metadata.name;
  const tcpPorts: number[] = (spec.ports ?? []).filter((p: any) => (p.protocol ?? "TCP") === "TCP").map((p: any) => p.port);
  const forwardBlocked = serviceForwardUnavailable(obj);
  const backendsKnown = hasSelector && pods.ready && !pods.errors.length;

  return (
    <>
      <Tiles>
        <Tile label="Type"><Pill tone="blue">{spec.type ?? "ClusterIP"}</Pill></Tile>
        <Tile label="Endpoints Ready" tone={!hasSelector ? "gray" : readyCount === 0 ? "red" : readyCount < matched.length ? "yellow" : "gray"} sub={hasSelector ? `Pod под selector: ${matched.length}` : external ? "ExternalName" : "без selector"}>
          {hasSelector ? (backendsKnown ? `${readyCount}/${matched.length}` : "…") : "—"}
        </Tile>
        <Tile label="Ports">{(spec.ports ?? []).length}</Tile>
        <Tile label="Age" title={fmtTimestamp(obj.metadata.creationTimestamp)}>{ageOf(obj.metadata.creationTimestamp)}</Tile>
      </Tiles>
      {backendsKnown && matched.length === 0 && <Notice tone="red">Ни один Pod не подходит под selector — трафик Service никуда не уходит. Проверьте labels Pod и selector.</Notice>}
      {backendsKnown && matched.length > 0 && readyCount === 0 && <Notice tone="red">Pod под selector есть ({matched.length}), но ни один не Ready — запросы к Service не обслуживаются.</Notice>}

      <Columns>
        <Card title="Адреса" icon={Globe}>
          {external ? <Row label="External name" mono copy={spec.externalName}>{spec.externalName}</Row> : <>
            <Row label="DNS" mono copy={dns}>{dns}</Row>
            <Row label="Cluster IP" mono copy={clusterIPs.join(", ")}>{clusterIPs.length ? clusterIPs.join(", ") : spec.clusterIP === "None" ? "None (headless)" : ""}</Row>
          </>}
          {serviceExternalAddresses(obj).length > 0 && <Row label="Внешние" mono copy={serviceExternalAddresses(obj).join(", ")}>{serviceExternalAddresses(obj).join(", ")}</Row>}
          {spec.type === "LoadBalancer" && !serviceExternalAddresses(obj).length && <Row label="Внешние"><span className="text-[var(--yellow)]">LoadBalancer ещё не выдал адрес</span></Row>}
          {hasSelector && <Row label="Selector"><LabelChips map={selector} /></Row>}
          {spec.sessionAffinity && spec.sessionAffinity !== "None" && <Row label="Session affinity">{spec.sessionAffinity}</Row>}
          {spec.externalTrafficPolicy && <Row label="External traffic">{spec.externalTrafficPolicy}</Row>}
          {spec.publishNotReadyAddresses && <Row label="Not-ready адреса"><span className="text-[var(--yellow)]">публикуются — трафик может идти на Pod без Ready</span></Row>}
        </Card>
        <Card title="Ports" icon={Network}>
          {(spec.ports ?? []).map((p: any) => (
            <div key={`${p.port}/${p.protocol}`} className="flex min-h-[28px] items-center gap-2 px-3 py-0.5">
              <span className="mono text-[12px] text-[var(--text)]">{p.port}<span className="text-[var(--text-3)]">/{p.protocol ?? "TCP"}</span></span>
              <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-2)]">{[p.name, `→ ${p.targetPort ?? p.port}`, p.nodePort && `nodePort ${p.nodePort}`].filter(Boolean).join(" · ")}</span>
              {(p.protocol ?? "TCP") === "TCP" && !forwardBlocked ? <PortForwardButton objRef={objRef} port={p.port} ports={tcpPorts} kind="service" /> : <span className="text-[11px] text-[var(--text-3)]" title={forwardBlocked}>{(p.protocol ?? "TCP") === "TCP" ? "нет selector" : "только TCP"}</span>}
            </div>
          ))}
          {!(spec.ports ?? []).length && <div className="px-3 py-1 text-[12px] text-[var(--text-3)]">Порты не объявлены</div>}
        </Card>
      </Columns>

      {hasSelector && <div className="space-y-2">
        <ReadState ready={pods.ready} errors={pods.errors} ctx={objRef.ctx} label="Pods" />
        <ListCard title="Backends" icon={Boxes} count={matched.length} empty={pods.ready ? "Под selector нет Pod" : "Загрузка…"}>
          {[...matched].sort((a, b) => Number(podBackendReady(a)) - Number(podBackendReady(b))).slice(0, 50).map((p) => {
            const st = podStatus(p); const rc = podReadyCount(p);
            return <ObjectRow key={p.metadata.uid} name={p.metadata.name} status={st.text} tone={st.tone} age={p.metadata.creationTimestamp}
              detail={<span className={podBackendReady(p) ? "" : "text-[var(--yellow)]"}>{podBackendReady(p) ? "в балансировке" : "не Ready — без трафика"} · {rc.ready}/{rc.total}</span>}
              onOpen={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.pods.gvp, name: p.metadata.name, ns: p.metadata.namespace })} />;
          })}
        </ListCard>
      </div>}
      {!hasSelector && !external && <Notice tone="blue">Selector не задан: endpoints управляются вручную или другим controller.</Notice>}

      {routes.length > 0 && <ListCard title="Ingress к этому Service" icon={Route} count={routes.length}>
        {routes.map((i) => <ObjectRow key={i.metadata.uid} name={i.metadata.name} detail={ingressBackends(i).filter((r) => r.service === obj.metadata.name).map((r) => `${r.host || "*"}${r.path}`).join(", ")}
          onOpen={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.ingresses.gvp, name: i.metadata.name, ns: i.metadata.namespace })} />)}
      </ListCard>}
    </>
  );
}

export function IngressOverview({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const ns = obj.metadata.namespace ?? objRef.ns ?? null;
  const routes = useMemo(() => ingressBackends(obj), [obj]);
  const warm = useWarm(active);
  const needs = routes.some((r) => !!r.service);
  const services = useWatch([objRef.ctx], RES.services.gvp, ns ? [ns] : [], warm && needs);
  const pods = useWatch([objRef.ctx], RES.pods.gvp, ns ? [ns] : [], warm && needs);
  const byName = useMemo(() => new Map(services.items.filter((s) => (s.metadata.namespace ?? null) === ns).map((s) => [s.metadata.name, s])), [services.items, ns]);
  const backendState = (name: string): { ready: number; total: number } | null => {
    const svc = byName.get(name);
    if (!svc) return null;
    const matched = pods.items.filter((p) => (p.metadata.namespace ?? null) === ns && selects(svc.spec?.selector, p));
    return { ready: matched.filter(podBackendReady).length, total: matched.length };
  };
  const known = services.ready && pods.ready && !services.errors.length && !pods.errors.length;
  const addresses: string[] = (obj.status?.loadBalancer?.ingress ?? []).map((i: any) => i.ip || i.hostname).filter(Boolean);
  const hosts = [...new Set(routes.map((r) => r.host).filter(Boolean))];
  const broken = known ? routes.filter((r) => r.service && (!byName.get(r.service) || backendState(r.service)?.ready === 0)) : [];
  const tls: any[] = obj.spec?.tls ?? [];

  return (
    <>
      <Tiles>
        <Tile label="Class">{ingressClass(obj) || "—"}</Tile>
        <Tile label="Адрес" tone={addresses.length ? "gray" : "yellow"} sub={addresses.length ? undefined : "controller не назначил"}>{addresses[0] ?? "нет"}</Tile>
        <Tile label="Маршруты" tone={broken.length ? "red" : "gray"} sub={hosts.length ? `${hosts.length} host` : undefined}>{broken.length ? `${broken.length} из ${routes.length} без backend` : routes.length}</Tile>
        <Tile label="Age" title={fmtTimestamp(obj.metadata.creationTimestamp)}>{ageOf(obj.metadata.creationTimestamp)}</Tile>
      </Tiles>
      {broken.length > 0 && <Notice tone="red">Без работающего backend: {broken.map((r) => `${r.host || "*"}${r.path} → ${r.service}`).join(", ")}. Такие запросы получат 503/404 от controller.</Notice>}
      {needs && <ReadState ready={services.ready && pods.ready} errors={[...services.errors, ...pods.errors]} ctx={objRef.ctx} label="Services и Pods" />}

      <ListCard title="Маршруты" icon={Route} count={routes.length} empty="Правил нет">
        {routes.map((r, i) => {
          const url = ingressUrl(obj, r.host, r.path);
          const svc = r.service ? byName.get(r.service) : undefined;
          const state = r.service && known ? backendState(r.service) : null;
          return (
            <div key={i} className="space-y-0.5 px-3 py-1.5 text-[12px]">
              <div className="mono"><CopyableValue value={url ?? `${r.host}${r.path}`} url={url ?? undefined} /></div>
              <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                <span className="text-[var(--text-3)]">→</span>
                {r.resource ? <span className="mono text-[var(--text-2)]">{r.resource.kind}/{r.resource.name}</span>
                  : svc ? <Link onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.services.gvp, name: svc.metadata.name, ns: svc.metadata.namespace })}><span className="mono">{r.service}:{r.port}</span></Link>
                  : <span className="mono text-[var(--red)]">{r.service ? `${r.service}:${r.port ?? "?"}` : "backend не настроен"}</span>}
                {r.pathType && <span className="text-[var(--text-3)]">{r.pathType}</span>}
                {r.service && known && !svc && <Pill tone="red">Service не найден</Pill>}
                {state && <Pill tone={state.ready === 0 ? "red" : state.ready < state.total ? "yellow" : "green"}>{state.ready}/{state.total} Ready</Pill>}
              </div>
            </div>
          );
        })}
      </ListCard>

      {tls.length > 0 && <Card title="TLS" icon={Lock}>
        {tls.map((t, i) => <Row key={i} label={t.secretName ?? "без Secret"}>
          {t.secretName ? <Link onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.secrets.gvp, name: t.secretName, ns: objRef.ns })}>{(t.hosts ?? []).join(", ") || "все host"}</Link> : (t.hosts ?? []).join(", ")}
        </Row>)}
      </Card>}
    </>
  );
}
