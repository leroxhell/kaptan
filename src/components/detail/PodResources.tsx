import { ExternalLink, FileText, HardDrive, KeyRound, Link2 } from "lucide-react";
import { Section } from "./overviewParts";
import { useMemo } from "react";
import type { K8sObject } from "../../lib/api";
import { hasSelectionInside } from "../../lib/textSelection";
import { podResourceLinks, type PodResourceLink } from "../../lib/podResourceLinks";
import { RES } from "../../data/registry";
import { objSessionId, useApp, type ObjRef } from "../../store/app";
import { Pill } from "../../ui/prims";

const targets = { PersistentVolumeClaim: RES.pvcs.gvp, Secret: RES.secrets.gvp, ConfigMap: RES.configmaps.gvp };


function ResourceLink({ resource, podRef }: { resource: PodResourceLink; podRef: ObjRef }) {
  return <button type="button" disabled={!podRef.ns} aria-label={`Открыть ${resource.kind} ${resource.name}`}
    title={podRef.ns ? `${resource.kind} · ${podRef.ctx} · ${podRef.ns}/${resource.name}` : "Namespace Pod неизвестен"}
    className="selectable inline-flex max-w-full items-center gap-1 text-left text-[var(--accent)] hover:underline disabled:text-[var(--text-3)] disabled:no-underline"
    onClick={(event) => {
      if (!podRef.ns || (event.detail !== 0 && hasSelectionInside(event.currentTarget))) return;
      const target: ObjRef = { ctx: podRef.ctx, ns: podRef.ns, gvp: targets[resource.kind], name: resource.name };
      const app = useApp.getState();
      app.pinObject(objSessionId(podRef));
      app.openObject(target);
      app.pinObject(objSessionId(target));
    }}><span className="break-all">{resource.name}</span><ExternalLink aria-hidden size={11} className="shrink-0" /></button>;
}

export function PodResources({ obj, objRef, full }: { obj: K8sObject; objRef: ObjRef; full: boolean }) {
  const links = useMemo(() => podResourceLinks(obj), [obj]);
  const podRef = { ...objRef, ns: obj.metadata.namespace ?? objRef.ns };
  if (!full) return <Section icon={Link2} title="Связанные ресурсы"><p role="status" className="text-[12px] text-[var(--text-3)]">Для списка связей нужна полная спецификация Pod. Ожидаем её загрузку…</p></Section>;
  return <>
    {!!links.volumes.length && <Section icon={HardDrive} title="Volumes"><div className="space-y-1.5">
      {links.volumes.map((volume, index) => <div key={`${volume.name}/${index}`} className="space-y-1.5 rounded-[10px] bg-[var(--panel-bg)] hairline px-3 py-2 text-[12px]">
        <div className="flex flex-wrap items-center gap-2"><span className="selectable break-all font-medium">{volume.name}</span><Pill tone="gray">{volume.type}</Pill></div>
        {volume.path && <div className="selectable break-all text-[var(--text-3)]">{volume.path}</div>}
        {volume.resources.map((resource) => <div key={`${resource.kind}/${resource.name}`} className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="text-[11px] text-[var(--text-3)]">{resource.kind === "PersistentVolumeClaim" ? "PVC" : resource.kind}</span><ResourceLink resource={resource} podRef={podRef} /></div>)}
      </div>)}
    </div></Section>}
    {([{ title: "Secrets", items: links.secrets }, { title: "ConfigMaps", items: links.configMaps }]).map(({ title, items }) => <Section key={title} icon={title === "Secrets" ? KeyRound : FileText} title={title}>
      {items.length ? <div className="space-y-1.5">{items.map((resource) => <div key={resource.name} className="rounded-[10px] bg-[var(--panel-bg)] hairline px-3 py-2 text-[12px]">
        <ResourceLink resource={resource} podRef={podRef} />
        <p className="selectable mt-1 break-words text-[11px] text-[var(--text-3)]">{resource.usages.join("; ")}</p>
      </div>)}</div> : <p className="text-[12px] text-[var(--text-3)]">В спецификации Pod не указаны.</p>}
    </Section>)}
  </>;
}
