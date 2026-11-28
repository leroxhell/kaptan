import { Boxes, CalendarClock, FileCode2, Gauge, GitBranch, History, Play, RefreshCw, Scale3d } from "lucide-react";
import { useMemo } from "react";
import type { K8sObject } from "../../lib/api";
import { ageOf, duration, fmtBytes, fmtCpu, fmtTimestamp } from "../../lib/format";
import { podReadyCount, podStatus, type Tone } from "../../lib/podstatus";
import { podLimit, podResources } from "../../lib/requests";
import { selectorFor, selectorString } from "../../lib/selectors";
import { deploymentRolloutState, podsForWorkload } from "../../lib/workload";
import { usePodMetrics } from "../../data/queries";
import { RES } from "../../data/registry";
import { useWarm, useWatch } from "../../data/watch";
import { useApp, type ObjRef } from "../../store/app";
import { Pill } from "../../ui/prims";
import { confirmCronJobTrigger, confirmRestart, useDialogs } from "../actions";
import { Card, Columns, LabelChips, Link, ListCard, Meter, Notice, ObjectRow, ReadState, Row, Tile, Tiles } from "./cardKit";
import { ConditionPills } from "./overviewParts";

type Kind = "Deployment" | "StatefulSet" | "DaemonSet" | "ReplicaSet" | "Job" | "CronJob";

export function workloadState(kind: string, obj: K8sObject): { text: string; tone: Tone } {
  const s = obj.status ?? {}, spec = obj.spec ?? {};
  const cond = (type: string) => (s.conditions ?? []).find((c: any) => c.type === type);
  switch (kind) {
    case "Deployment": {
      const state = deploymentRolloutState(obj);
      return { paused: { text: "Paused", tone: "blue" as Tone }, failed: { text: "Failed", tone: "red" as Tone }, idle: { text: "Scaled to 0", tone: "gray" as Tone }, ready: { text: "Available", tone: "green" as Tone }, progressing: { text: "Progressing", tone: "yellow" as Tone } }[state];
    }
    case "StatefulSet":
    case "ReplicaSet": {
      const desired = spec.replicas ?? 1, ready = s.readyReplicas ?? 0;
      if (desired === 0) return { text: "Scaled to 0", tone: "gray" };
      if (kind === "StatefulSet" && s.updateRevision && s.currentRevision && s.updateRevision !== s.currentRevision) return { text: "Updating", tone: "yellow" };
      return ready >= desired ? { text: "Ready", tone: "green" } : ready === 0 ? { text: "Unavailable", tone: "red" } : { text: "Progressing", tone: "yellow" };
    }
    case "DaemonSet": {
      const desired = s.desiredNumberScheduled ?? 0, ready = s.numberReady ?? 0;
      if (desired === 0) return { text: "No nodes", tone: "gray" };
      if ((s.updatedNumberScheduled ?? desired) < desired) return { text: "Updating", tone: "yellow" };
      return ready >= desired ? { text: "Ready", tone: "green" } : { text: "Progressing", tone: "yellow" };
    }
    case "Job":
      if (cond("Failed")?.status === "True") return { text: "Failed", tone: "red" };
      if (cond("Complete")?.status === "True") return { text: "Complete", tone: "green" };
      if (spec.suspend) return { text: "Suspended", tone: "blue" };
      return { text: "Running", tone: "yellow" };
    case "CronJob":
      if (spec.suspend) return { text: "Suspended", tone: "blue" };
      return (s.active ?? []).length ? { text: "Running", tone: "yellow" } : { text: "Scheduled", tone: "green" };
  }
  return { text: "—", tone: "gray" };
}

function podTemplate(obj: K8sObject): any {
  return obj.spec?.jobTemplate?.spec?.template ?? obj.spec?.template ?? {};
}

export function WorkloadOverview({ obj, objRef, active }: { obj: K8sObject; objRef: ObjRef; active: boolean }) {
  const kind = objRef.gvp.kind as Kind;
  const warm = useWarm(active);
  const ns = objRef.ns ? [objRef.ns] : [];
  const { items, ready, errors } = useWatch([objRef.ctx], RES.pods.gvp, ns, warm && kind !== "CronJob");
  const jobsWatch = useWatch(warm && (kind === "CronJob") ? [objRef.ctx] : [], RES.jobs.gvp, ns);
  const setsWatch = useWatch(warm && kind === "Deployment" ? [objRef.ctx] : [], RES.replicasets.gvp, ns);
  const metrics = usePodMetrics(active && kind !== "CronJob" ? [objRef.ctx] : [], ns);
  const scalable = kind === "Deployment" || kind === "StatefulSet";
  const hpas = useWatch(warm && scalable ? [objRef.ctx] : [], RES.hpa.gvp, ns);
  const pdbs = useWatch(warm && scalable ? [objRef.ctx] : [], RES.pdb.gvp, ns);
  const hpa = hpas.items.find((h) => h.metadata.namespace === obj.metadata.namespace && h.spec?.scaleTargetRef?.kind === kind && h.spec?.scaleTargetRef?.name === obj.metadata.name);
  const templateLabels = obj.spec?.template?.metadata?.labels ?? {};
  const pdb = pdbs.items.find((b) => b.metadata.namespace === obj.metadata.namespace && Object.keys(b.spec?.selector?.matchLabels ?? {}).length > 0 && Object.entries(b.spec?.selector?.matchLabels ?? {}).every(([k, v]) => templateLabels[k] === v));
  const selector = selectorString(selectorFor(obj));
  const pods = useMemo(() => kind === "CronJob" ? [] : podsForWorkload(obj, selector, items, []), [items, selector, obj, kind]);
  const state = workloadState(kind, obj);
  const conds: any[] = obj.status?.conditions ?? [];
  const problem = conds.find((c) => (c.type === "Progressing" && c.status === "False") || c.type === "ReplicaFailure" && c.status === "True" || (c.type === "Failed" && c.status === "True"));

  return (
    <>
      <SummaryTiles kind={kind} obj={obj} state={state} />
      {problem && <Notice tone="red"><b>{problem.reason ?? problem.type}</b>{problem.message ? ` — ${problem.message}` : ""}</Notice>}
      {obj.spec?.paused && <Notice tone="blue">Rollout приостановлен (Paused): изменения шаблона не применяются, пока его не возобновят.</Notice>}

      <Columns>
        {kind === "Job" ? <JobCard obj={obj} objRef={objRef} /> : kind === "CronJob" ? <ScheduleCard obj={obj} objRef={objRef} /> : <RolloutCard kind={kind} obj={obj} objRef={objRef} hpa={hpa} pdb={pdb} />}
        <TemplateCard obj={obj} selector={selector} />
      </Columns>

      {kind !== "CronJob" && pods.length > 0 && <UsageCard obj={obj} pods={pods} metrics={metrics} ctx={objRef.ctx} />}

      {conds.length > 0 && <ConditionPills conds={conds} toneOf={(c) => c.status === "True" ? (["Available", "Progressing", "Complete"].includes(c.type) ? "green" : "yellow") : "red"} />}

      {kind === "CronJob"
        ? <JobsCard cron={obj} objRef={objRef} jobs={jobsWatch.items} ready={jobsWatch.ready} errors={jobsWatch.errors} />
        : <PodsCard pods={pods} objRef={objRef} ready={ready} errors={errors} />}

      {kind === "Deployment" && <RevisionsCard deployment={obj} objRef={objRef} sets={setsWatch.items} />}
    </>
  );
}

function SummaryTiles({ kind, obj, state }: { kind: Kind; obj: K8sObject; state: { text: string; tone: Tone } }) {
  const s = obj.status ?? {}, spec = obj.spec ?? {};
  const statusTile = <Tile label="Status"><Pill tone={state.tone}>{state.text}</Pill></Tile>;
  const age = <Tile label="Age" title={fmtTimestamp(obj.metadata.creationTimestamp)}>{ageOf(obj.metadata.creationTimestamp)}</Tile>;
  if (kind === "Job") {
    const completions = spec.completions ?? 1;
    const end = s.completionTime ? Date.parse(s.completionTime) : Date.now();
    const took = s.startTime ? duration(end - Date.parse(s.startTime)) : "—";
    return <Tiles>{statusTile}
      <Tile label="Succeeded" tone={(s.succeeded ?? 0) >= completions ? "green" : "gray"}>{s.succeeded ?? 0}/{completions}</Tile>
      <Tile label="Failed" tone={(s.failed ?? 0) > 0 ? "red" : "gray"} sub={`backoffLimit ${spec.backoffLimit ?? 6}`}>{s.failed ?? 0}</Tile>
      <Tile label={s.completionTime ? "Длительность" : "Идёт"} sub={s.startTime ? `старт ${ageOf(s.startTime)} назад` : undefined}>{took}</Tile>
    </Tiles>;
  }
  if (kind === "CronJob") {
    return <Tiles>{statusTile}
      <Tile label="Schedule" sub={spec.timeZone}><span className="mono text-[13px]">{spec.schedule}</span></Tile>
      <Tile label="Last schedule" sub={s.lastSuccessfulTime ? `успешно ${ageOf(s.lastSuccessfulTime)} назад` : undefined}>{s.lastScheduleTime ? `${ageOf(s.lastScheduleTime)} назад` : "—"}</Tile>
      <Tile label="Active Job" tone={(s.active ?? []).length ? "yellow" : "gray"}>{(s.active ?? []).length}</Tile>
    </Tiles>;
  }
  const desired = kind === "DaemonSet" ? s.desiredNumberScheduled ?? 0 : spec.replicas ?? 1;
  const readyN = kind === "DaemonSet" ? s.numberReady ?? 0 : s.readyReplicas ?? 0;
  const updated = kind === "DaemonSet" ? s.updatedNumberScheduled : kind === "ReplicaSet" ? s.availableReplicas : s.updatedReplicas;
  return <Tiles>{statusTile}
    <Tile label={kind === "DaemonSet" ? "Ready на нодах" : "Ready"} tone={readyN >= desired ? "gray" : "yellow"}>{readyN}/{desired}</Tile>
    <Tile label={kind === "ReplicaSet" ? "Available" : "Up-to-date"} tone={(updated ?? 0) >= desired ? "gray" : "yellow"}>{updated ?? 0}/{desired}</Tile>
    {age}
  </Tiles>;
}

function RolloutCard({ kind, obj, objRef, hpa, pdb }: { kind: Kind; obj: K8sObject; objRef: ObjRef; hpa?: K8sObject; pdb?: K8sObject }) {
  const spec = obj.spec ?? {}, s = obj.status ?? {};
  const generation = (obj.metadata as any).generation;
  const applied = generation === undefined || (s.observedGeneration ?? 0) >= generation;
  const strategy = kind === "Deployment" ? spec.strategy : spec.updateStrategy;
  const rolling = strategy?.rollingUpdate;
  const scalable = kind !== "DaemonSet";
  const restartable = kind !== "ReplicaSet";
  return (
    <Card title="Rollout" icon={GitBranch}>
      <Row label="Strategy">
        {strategy?.type ?? (kind === "Deployment" ? "RollingUpdate" : "—")}
        {rolling && <span className="ml-1.5 text-[var(--text-2)]">{[rolling.maxSurge != null && `maxSurge ${rolling.maxSurge}`, rolling.maxUnavailable != null && `maxUnavailable ${rolling.maxUnavailable}`, rolling.partition != null && `partition ${rolling.partition}`].filter(Boolean).join(" · ")}</span>}
      </Row>
      {kind === "Deployment" && <Row label="Revision">{obj.metadata.annotations?.["deployment.kubernetes.io/revision"]}</Row>}
      {kind === "StatefulSet" && <>
        <Row label="Service">{spec.serviceName && <Link onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.services.gvp, name: spec.serviceName, ns: objRef.ns })}>{spec.serviceName}</Link>}</Row>
        <Row label="Pod management">{spec.podManagementPolicy ?? "OrderedReady"}</Row>
        <Row label="Revision">{s.updateRevision && s.currentRevision && s.updateRevision !== s.currentRevision ? <span className="text-[var(--yellow)]">{s.currentRevision} → {s.updateRevision}</span> : s.currentRevision}</Row>
      </>}
      {kind === "DaemonSet" && <>
        <Row label="Ноды">{`${s.currentNumberScheduled ?? 0} запущено · ${s.numberAvailable ?? 0} available`}{(s.numberMisscheduled ?? 0) > 0 && <span className="ml-1.5 text-[var(--yellow)]">{s.numberMisscheduled} не на своих нодах</span>}</Row>
      </>}
      <Row label="Generation">{applied ? <span>применена {generation ?? ""}</span> : <span className="text-[var(--yellow)]">{s.observedGeneration ?? 0} из {generation}: controller ещё не обработал изменения</span>}</Row>
      {spec.minReadySeconds ? <Row label="minReadySeconds">{spec.minReadySeconds}s</Row> : null}
      {kind === "Deployment" && <Row label="Deadline">{spec.progressDeadlineSeconds ?? 600}s</Row>}
      {hpa && <Row label="Autoscaling"><Link onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.hpa.gvp, name: hpa.metadata.name, ns: objRef.ns })}>HPA {hpa.metadata.name}</Link><span className="ml-1.5 text-[var(--text-2)]">{hpa.spec?.minReplicas ?? 1}–{hpa.spec?.maxReplicas} · сейчас {hpa.status?.currentReplicas ?? "—"}</span></Row>}
      {pdb && <Row label="Disruption"><Link onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.pdb.gvp, name: pdb.metadata.name, ns: objRef.ns })}>PDB {pdb.metadata.name}</Link><span className={`ml-1.5 ${(pdb.status?.disruptionsAllowed ?? 0) === 0 ? "text-[var(--red)]" : "text-[var(--text-2)]"}`}>можно прервать {pdb.status?.disruptionsAllowed ?? 0}</span></Row>}
      {(scalable || restartable) && (
        <div className="flex flex-wrap gap-3 px-3 pb-1 pt-1.5 text-[12px]">
          {scalable && <button type="button" className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline" onClick={() => useDialogs.getState().setScale({ ref: objRef, current: spec.replicas ?? 0 })}><Scale3d size={12} />Scale…</button>}
          {restartable && <button type="button" className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline" onClick={() => confirmRestart(objRef, kind)}><RefreshCw size={12} />Rollout restart</button>}
        </div>
      )}
    </Card>
  );
}

function JobCard({ obj, objRef }: { obj: K8sObject; objRef: ObjRef }) {
  const spec = obj.spec ?? {};
  const owner = obj.metadata.ownerReferences?.find((o) => o.kind === "CronJob");
  return (
    <Card title="Параметры" icon={GitBranch}>
      <Row label="Completions">{`${spec.completions ?? 1} · parallelism ${spec.parallelism ?? 1}`}{spec.completionMode === "Indexed" && <span className="ml-1.5 text-[var(--text-2)]">Indexed</span>}</Row>
      <Row label="backoffLimit">{spec.backoffLimit ?? 6}</Row>
      {spec.activeDeadlineSeconds ? <Row label="Deadline">{spec.activeDeadlineSeconds}s</Row> : null}
      {spec.ttlSecondsAfterFinished != null && <Row label="TTL после завершения">{spec.ttlSecondsAfterFinished}s</Row>}
      {owner && <Row label="CronJob"><Link onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.cronjobs.gvp, name: owner.name, ns: objRef.ns })}>{owner.name}</Link></Row>}
    </Card>
  );
}

function ScheduleCard({ obj, objRef }: { obj: K8sObject; objRef: ObjRef }) {
  const spec = obj.spec ?? {};
  return (
    <Card title="Расписание" icon={CalendarClock}>
      <Row label="Schedule" mono copy={spec.schedule}>{spec.schedule}</Row>
      <Row label="Time zone">{spec.timeZone ?? "время controller-manager"}</Row>
      <Row label="Concurrency">{spec.concurrencyPolicy ?? "Allow"}</Row>
      {spec.startingDeadlineSeconds != null && <Row label="Starting deadline">{spec.startingDeadlineSeconds}s</Row>}
      <Row label="История">{`успешных ${spec.successfulJobsHistoryLimit ?? 3} · неудачных ${spec.failedJobsHistoryLimit ?? 1}`}</Row>
      <div className="flex flex-wrap gap-3 px-3 pb-1 pt-1.5 text-[12px]">
        <button type="button" className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline" onClick={() => confirmCronJobTrigger(objRef)}><Play size={12} />Trigger сейчас</button>
      </div>
    </Card>
  );
}

function TemplateCard({ obj, selector }: { obj: K8sObject; selector: string | null }) {
  const tpl = podTemplate(obj);
  const spec = tpl.spec ?? {};
  const containers: any[] = spec.containers ?? [];
  const pvcs = (spec.volumes ?? []).map((v: any) => v.persistentVolumeClaim?.claimName).filter(Boolean);
  const claimTemplates: string[] = (obj.spec?.volumeClaimTemplates ?? []).map((t: any) => `${t.metadata?.name} (${t.spec?.resources?.requests?.storage ?? "?"})`);
  const pod = { spec } as K8sObject;
  const req = podResources(pod, "requests");
  const cpuLim = podLimit(pod, "cpu"), memLim = podLimit(pod, "memory");
  return (
    <Card title="Шаблон Pod" icon={FileCode2}>
      {containers.map((c) => (
        <Row key={c.name} label={c.name} mono copy={c.image}>
          {c.image}
          {(c.ports ?? []).length > 0 && <span className="ml-1.5 text-[var(--text-2)]">:{(c.ports ?? []).map((p: any) => p.containerPort).join(",")}</span>}
        </Row>
      ))}
      <Row label="На один Pod"><span className="mono text-[12px]">CPU {req.cpu ? fmtCpu(req.cpu) : "—"} / {cpuLim ? fmtCpu(cpuLim) : "нет limit"} · Memory {req.mem ? fmtBytes(req.mem) : "—"} / {memLim ? fmtBytes(memLim) : "нет limit"}</span></Row>
      {selector && <Row label="Selector"><LabelChips map={Object.fromEntries(selector.split(",").map((p) => p.split("=") as [string, string]))} /></Row>}
      {spec.serviceAccountName && <Row label="Service Account">{spec.serviceAccountName}</Row>}
      {spec.nodeSelector && <Row label="nodeSelector"><LabelChips map={spec.nodeSelector} /></Row>}
      {(spec.tolerations ?? []).length > 0 && <Row label="Tolerations">{spec.tolerations.length}</Row>}
      {pvcs.length > 0 && <Row label="PVC">{pvcs.join(", ")}</Row>}
      {claimTemplates.length > 0 && <Row label="PVC templates">{claimTemplates.join(", ")}</Row>}
    </Card>
  );
}

function UsageCard({ obj, pods, metrics, ctx }: { obj: K8sObject; pods: K8sObject[]; metrics: Map<string, { cpu: number; mem: number }>; ctx: string }) {
  const live = pods.filter((p) => !p.metadata.deletionTimestamp && !["Succeeded", "Failed"].includes(p.status?.phase));
  const used = live.reduce((a, p) => { const m = metrics.get(`${ctx}/${p.metadata.namespace}/${p.metadata.name}`); return m ? { cpu: a.cpu + m.cpu, mem: a.mem + m.mem, n: a.n + 1 } : a; }, { cpu: 0, mem: 0, n: 0 });
  const template = { spec: podTemplate(obj).spec ?? {} } as K8sObject;
  const per = podResources(template, "requests");
  const cpuLim = podLimit(template, "cpu"), memLim = podLimit(template, "memory");
  const n = live.length;
  return (
    <Card title={`Ресурсы · ${n} Pod`} icon={Gauge} className="@container">
      <div className="grid grid-cols-1 gap-x-6 gap-y-2 px-3 pb-1 pt-0.5 @min-[540px]:grid-cols-2">
        <Meter label="CPU" used={used.n ? used.cpu : undefined} request={per.cpu * n} limit={cpuLim != null ? cpuLim * n : null} fmt={fmtCpu} />
        <Meter label="Memory" used={used.n ? used.mem : undefined} request={per.mem * n} limit={memLim != null ? memLim * n : null} fmt={fmtBytes} />
      </div>
      {!used.n && <div className="px-3 pt-1 text-[11px] text-[var(--text-3)]">Usage недоступен: нет данных metrics-server.</div>}
    </Card>
  );
}

function PodsCard({ pods, objRef, ready, errors }: { pods: K8sObject[]; objRef: ObjRef; ready: boolean; errors: { ctx: string; error: string }[] }) {
  const sorted = useMemo(() => [...pods].sort((a, b) => Number(podStatus(a).tone === "green") - Number(podStatus(b).tone === "green") || a.metadata.name.localeCompare(b.metadata.name)), [pods]);
  const counts = useMemo(() => { const m = new Map<string, number>(); for (const p of pods) m.set(podStatus(p).text, (m.get(podStatus(p).text) ?? 0) + 1); return [...m].map(([k, v]) => `${v} ${k}`).join(" · "); }, [pods]);
  return (
    <div className="space-y-2">
      <ReadState ready={ready} errors={errors} ctx={objRef.ctx} label="Pods" />
      <ListCard title="Pods" icon={Boxes} count={pods.length} trailing={counts ? <span className="text-[11px] text-[var(--text-2)]">{counts}</span> : undefined} empty={ready ? "Подходящих Pod нет" : "Загрузка…"}>
        {sorted.slice(0, 50).map((p) => {
          const st = podStatus(p); const rc = podReadyCount(p);
          return <ObjectRow key={p.metadata.uid} name={p.metadata.name} status={st.text} tone={st.tone} age={p.metadata.creationTimestamp}
            detail={<>{rc.ready}/{rc.total}{rc.restarts ? <span className="text-[var(--yellow)]"> · {rc.restarts} restarts</span> : null}{p.spec?.nodeName ? ` · ${p.spec.nodeName}` : ""}</>}
            onOpen={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.pods.gvp, name: p.metadata.name, ns: p.metadata.namespace })} />;
        })}
      </ListCard>
      {pods.length > 50 && <div className="text-[11px] text-[var(--text-3)]">Показаны 50 из {pods.length}: проблемные первыми.</div>}
    </div>
  );
}

function JobsCard({ cron, objRef, jobs, ready, errors }: { cron: K8sObject; objRef: ObjRef; jobs: K8sObject[]; ready: boolean; errors: { ctx: string; error: string }[] }) {
  const owned = useMemo(() => jobs.filter((j) => (j.metadata.ownerReferences ?? []).some((o) => o.uid === cron.metadata.uid))
    .sort((a, b) => (b.metadata.creationTimestamp ?? "").localeCompare(a.metadata.creationTimestamp ?? "")), [jobs, cron]);
  return (
    <div className="space-y-2">
      <ReadState ready={ready} errors={errors} ctx={objRef.ctx} label="Jobs" />
      <ListCard title="Jobs" icon={History} count={owned.length} empty={ready ? "Job ещё не запускались или уже удалены по history limit" : "Загрузка…"}>
        {owned.slice(0, 20).map((j) => {
          const st = workloadState("Job", j);
          const took = j.status?.startTime ? duration((j.status.completionTime ? Date.parse(j.status.completionTime) : Date.now()) - Date.parse(j.status.startTime)) : "";
          return <ObjectRow key={j.metadata.uid} name={j.metadata.name} status={st.text} tone={st.tone} age={j.metadata.creationTimestamp} detail={took}
            onOpen={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.jobs.gvp, name: j.metadata.name, ns: j.metadata.namespace })} />;
        })}
      </ListCard>
    </div>
  );
}

function RevisionsCard({ deployment, objRef, sets }: { deployment: K8sObject; objRef: ObjRef; sets: K8sObject[] }) {
  const revision = (r: K8sObject) => Number(r.metadata.annotations?.["deployment.kubernetes.io/revision"] ?? 0);
  const owned = useMemo(() => sets.filter((r) => (r.metadata.ownerReferences ?? []).some((o) => o.uid === deployment.metadata.uid)).sort((a, b) => revision(b) - revision(a)), [sets, deployment]);
  if (!owned.length) return null;
  const current = deployment.metadata.annotations?.["deployment.kubernetes.io/revision"];
  return (
    <ListCard title="История rollout" icon={History} count={owned.length}>
      {owned.slice(0, 8).map((r) => {
        const images = (r.spec?.template?.spec?.containers ?? []).map((c: any) => String(c.image).split("/").pop()).join(", ");
        const isCurrent = String(revision(r)) === current;
        return <ObjectRow key={r.metadata.uid} name={`#${revision(r)} · ${images}`} status={isCurrent ? "текущая" : undefined} tone="blue" age={r.metadata.creationTimestamp}
          detail={`${r.status?.readyReplicas ?? 0}/${r.spec?.replicas ?? 0}`} title={r.metadata.name}
          onOpen={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.replicasets.gvp, name: r.metadata.name, ns: r.metadata.namespace })} />;
      })}
    </ListCard>
  );
}
