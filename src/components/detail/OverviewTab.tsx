import { NodeOverview } from "./NodePanels";
import { PodOverview } from "./PodOverview";
import { WorkloadOverview } from "./WorkloadOverview";
import { IngressOverview, ServiceOverview } from "./NetworkOverview";
import { ClusterOverview, hasClusterOverview } from "./ClusterOverview";
import { decodeSecretValue } from "../../lib/secretValue";
import { copyValue } from "../../ui/CopyableValue";
import { STORAGE_KINDS } from "../../lib/storage";
import { StorageOverview } from "./StoragePanels";
import { selectorFor, selectorString } from "../../lib/selectors";
import { ownerGvp } from "../../lib/podOwner";
import { Copy, Database, Eye, EyeOff, Tags } from "lucide-react";
import { useMemo, useState } from "react";
import type { K8sObject } from "../../lib/api";
import { ageOf, fmtBytes, fmtTimestamp } from "../../lib/format";
import { RES } from "../../data/registry";
import { useApp, type ObjRef } from "../../store/app";
import { Pill, Spinner } from "../../ui/prims";
import { PANEL, PanelTitle } from "../../ui/panel";
import { Card, LabelChips, Link, Notice, Row, Tile, Tiles } from "./cardKit";

export function OverviewTab({
  objRef,
  obj,
  full = true,
  active = true,
}: {
  objRef: ObjRef;
  obj: K8sObject | null;
  full?: boolean;
  active?: boolean;
}) {
  if (!obj)
    return (
      <div className="flex items-center justify-center h-40">
        <Spinner />
      </div>
    );
  const kind = objRef.gvp.kind;
  return (
    <div className="h-full overflow-y-auto px-5 py-4 space-y-5">
      {kind === "Pod" && <PodOverview active={active} obj={obj} objRef={objRef} full={full} />}
      {["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob"].includes(kind) && (
        <WorkloadOverview active={active} obj={obj} objRef={objRef} />
      )}
      {kind === "Service" && <ServiceOverview active={active} obj={obj} objRef={objRef} />}
      {kind === "Ingress" && <IngressOverview active={active} obj={obj} objRef={objRef} />}
      {kind === "ConfigMap" && <DataOverview obj={obj} secret={false} full={full} />}
      {kind === "Secret" && <DataOverview obj={obj} secret full={full} />}
      {kind === "Node" && <NodeOverview active={active} obj={obj} objRef={objRef} />}
      {STORAGE_KINDS.has(kind) && <StorageOverview obj={obj} objRef={objRef} full={full} />}
      {hasClusterOverview(kind) && <ClusterOverview obj={obj} objRef={objRef} active={active} />}
      <MetaSection obj={obj} objRef={objRef} />
    </div>
  );
}

function MetaSection({ obj, objRef }: { obj: K8sObject; objRef: ObjRef }) {
  const m = obj.metadata;
  const annotations = Object.entries(m.annotations ?? {});
  const finalizers: string[] = (m as any).finalizers ?? [];
  return (
    <Card title="Metadata" icon={Tags}>
      {m.deletionTimestamp && <div className="px-3 pb-1"><Notice tone="red">Удаляется с {fmtTimestamp(m.deletionTimestamp)}{finalizers.length ? `, ждёт finalizers: ${finalizers.join(", ")}` : ""}.</Notice></div>}
      <Row label="Создан">{fmtTimestamp(m.creationTimestamp)} <span className="text-[var(--text-2)]">· {ageOf(m.creationTimestamp)} назад</span></Row>
      {m.namespace && <Row label="Namespace"><Link onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp: RES.namespaces.gvp, name: m.namespace! })}>{m.namespace}</Link></Row>}
      {(m.ownerReferences ?? []).length > 0 && (
        <Row label="Controlled By">
          <div className="flex flex-wrap gap-x-3 gap-y-0.5">
            {(m.ownerReferences ?? []).map((o) => {
              const gvp = ownerGvp(o.kind);
              const label = <><span className="mr-1 text-[11px] text-[var(--text-2)]">{o.kind}</span>{o.name}</>;
              return gvp ? <Link key={o.uid ?? o.name} onClick={() => useApp.getState().openObject({ ctx: objRef.ctx, gvp, name: o.name, ns: gvp.namespaced ? m.namespace : undefined })}>{label}</Link> : <span key={o.uid ?? o.name}>{label}</span>;
            })}
          </div>
        </Row>
      )}
      <Row label="UID" mono copy={m.uid}>{m.uid}</Row>
      {finalizers.length > 0 && !m.deletionTimestamp && <Row label="Finalizers" mono>{finalizers.join(", ")}</Row>}
      <Row label="Labels"><LabelChips map={m.labels} /></Row>
      {annotations.length > 0 && (
        <Row label="Annotations">
          <details>
            <summary className="cursor-pointer text-[12px] text-[var(--text-2)] hover:text-[var(--text)]">{annotations.length} шт. — показать</summary>
            <div className="mt-1.5 space-y-1">
              {annotations.map(([k, v]) => (
                <div key={k} className="mono selectable break-all text-[11.5px]"><span className="text-[var(--text-2)]">{k}</span>=<span className="text-[var(--text)]">{v.length > 300 ? `${v.slice(0, 300)}… (${v.length} симв.)` : v}</span></div>
              ))}
            </div>
          </details>
        </Row>
      )}
    </Card>
  );
}

export function selectorOf(obj: K8sObject): string | null {
  return selectorString(selectorFor(obj));
}

const SECRET_TYPES: Record<string, string> = {
  "kubernetes.io/tls": "TLS-сертификат",
  "kubernetes.io/dockerconfigjson": "Доступ к registry",
  "kubernetes.io/service-account-token": "Токен ServiceAccount",
  "kubernetes.io/basic-auth": "Логин и пароль",
  "kubernetes.io/ssh-auth": "SSH-ключ",
  "helm.sh/release.v1": "Хранилище Helm release",
  Opaque: "Произвольные данные",
};

function DataOverview({ obj, secret, full }: { obj: K8sObject; secret: boolean; full: boolean }) {
  const entries = Object.entries(obj.data ?? {}).concat(Object.entries((obj as any).binaryData ?? {}));
  const size = entries.reduce((sum, [, v]) => sum + (secret ? Math.floor(String(v).length * 3 / 4) : new TextEncoder().encode(String(v)).length), 0);
  const type: string | undefined = secret ? (obj as any).type : undefined;
  const registries = useMemo(() => {
    if (type !== "kubernetes.io/dockerconfigjson" || !full) return [];
    const raw = obj.data?.[".dockerconfigjson"];
    const decoded = raw ? decodeSecretValue(String(raw)) : null;
    try { return decoded?.kind === "text" ? Object.keys(JSON.parse(decoded.text).auths ?? {}) : []; } catch { return []; }
  }, [type, full, obj]);
  return (
    <>
      <Tiles>
        <Tile label="Keys">{entries.length}</Tile>
        <Tile label="Размер" sub={size > 900 * 1024 ? "близко к лимиту 1 MiB" : undefined} tone={size > 900 * 1024 ? "yellow" : "gray"}>{full ? fmtBytes(size) : "…"}</Tile>
        {secret ? <Tile label="Type" title={type} sub={type && SECRET_TYPES[type] ? type : undefined}>{type ? SECRET_TYPES[type] ?? type : "—"}</Tile> : <Tile label="Immutable">{(obj as any).immutable ? <Pill tone="blue">Да</Pill> : "Нет"}</Tile>}
        <Tile label="Age" title={fmtTimestamp(obj.metadata.creationTimestamp)}>{ageOf(obj.metadata.creationTimestamp)}</Tile>
      </Tiles>
      {registries.length > 0 && <Notice tone="blue">Registry: {registries.join(", ")}</Notice>}
      <section>
        <PanelTitle as="h2" icon={Database} className="mb-2">Data · {entries.length}</PanelTitle>
        {!full && entries.length > 0 ? (
          <div className={`flex items-center gap-2 px-3 py-2 text-[12.5px] text-[var(--text-2)] ${PANEL}`}>
            <Spinner size={12} />
            Загрузка значений…
          </div>
        ) : (
          <div className="space-y-2">
            {entries.map(([k, v]) => (
              <DataEntry key={k} k={k} v={String(v)} secret={secret} />
            ))}
            {entries.length === 0 && <div className="text-[12.5px] text-[var(--text-2)]">Пусто</div>}
          </div>
        )}
      </section>
    </>
  );
}

function DataEntry({ k, v, secret }: { k: string; v: string; secret: boolean }) {
  const [show, setShow] = useState(false);
  const decoded = useMemo(() => (secret ? decodeSecretValue(v) : null), [secret, v]);
  const value = useMemo(() => {
    if (!decoded) return v;
    if (!show) return "•".repeat(Math.min(24, Math.max(8, v.length / 2)));
    if (decoded.kind === "text") return decoded.text;
    if (decoded.kind === "binary") return `<двоичные данные, ${decoded.bytes} байт — копируются в base64>`;
    return v;
  }, [decoded, show, v]);
  const lines = !secret ? v.split("\n").length : 0;

  return (
    <div className={`overflow-hidden ${PANEL}`}>
      <div className="flex h-8 items-center gap-1 border-b border-[var(--border-subtle)] px-3">
        <span className="mono flex-1 truncate text-[12px] font-medium text-[var(--text)]">{k}</span>
        {lines > 1 && <span className="text-[11px] text-[var(--text-3)]">{lines} строк</span>}
        {secret && (
          <button className="p-1 text-[var(--text-2)] hover:text-[var(--text)]" onClick={() => setShow((s) => !s)} title={show ? "Скрыть" : "Reveal"}>
            {show ? <EyeOff size={13} /> : <Eye size={13} />}
          </button>
        )}
        <button
          className="p-1 text-[var(--text-2)] hover:text-[var(--text)]"
          title="Копировать значение"
          onClick={() => {
            const raw = decoded?.kind === "text" ? decoded.text : v;
            void copyValue(raw, decoded?.kind === "binary" ? `Скопировано: ${k} (base64)` : `Скопировано: ${k}`);
          }}
        >
          <Copy size={13} />
        </button>
      </div>
      <pre className="mono selectable max-h-48 overflow-y-auto whitespace-pre-wrap break-all px-3 py-2 text-[12px] text-[var(--text-2)]">
        {value}
      </pre>
    </div>
  );
}
