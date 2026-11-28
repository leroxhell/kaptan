import { ingressClass, ingressUrl, legacyEndpoints, serviceExternalAddresses } from "../../lib/networking";
import { CopyableValue } from "../../ui/CopyableValue";
import { colAge, colName, colNs, g } from "./columns";
import type { ResDef } from "./types";

function ipSortKey(v?: string): string {
  if (!v) return "";
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v);
  return m
    ? `1${m[1].padStart(3, "0")}.${m[2].padStart(3, "0")}.${m[3].padStart(3, "0")}.${m[4].padStart(3, "0")}`
    : `2${v.toLowerCase()}`;
}

export const NETWORK: ResDef[] = [
  {
    key: "services",
    title: "Services",
    gvp: g("", "v1", "services", "Service"),
    cols: [
      colName,
      colNs,
      {
        id: "type",
        title: "Type",
        width: "110px",
        sort: (o) => o.spec?.type ?? "",
        render: (o) => <span className="text-[var(--text-2)]">{o.spec?.type}</span>,
      },
      {
        id: "clusterip",
        title: "Cluster IP",
        width: "110px",
        sort: (o) => ipSortKey(o.spec?.clusterIP),
        render: (o) => <span className="mono text-[12px] text-[var(--text-2)]">{o.spec?.clusterIP}</span>,
      },
      {
        id: "external",
        title: "External IP",
        width: "120px",
        sort: (o) => ipSortKey(serviceExternalAddresses(o)[0]),
        render: (o) => <span className="mono text-[12px] text-[var(--text-2)] truncate" title={serviceExternalAddresses(o).join(", ")}>{serviceExternalAddresses(o).join(", ") || "—"}</span>,
      },
      {
        id: "ports",
        title: "Ports",
        width: "150px",
        sort: (o) => {
          const p = Number(o.spec?.ports?.[0]?.port);
          return Number.isFinite(p) ? p : -1;
        },
        render: (o) => (
          <span className="mono text-[12px] text-[var(--text-2)] truncate">
            {(o.spec?.ports ?? [])
              .map((p: any) => `${p.port}${p.nodePort ? ":" + p.nodePort : ""}/${p.protocol ?? "TCP"}`)
              .join(", ")}
          </span>
        ),
      },
      colAge,
    ],
  },
  {
    key: "ingresses",
    title: "Ingresses",
    gvp: g("networking.k8s.io", "v1", "ingresses", "Ingress"),
    cols: [
      colName,
      colNs,
      {
        id: "class",
        title: "Class",
        width: "100px",
        sort: ingressClass,
        render: (o) => <span className="text-[var(--text-2)]" title={!o.spec?.ingressClassName && ingressClass(o) ? "Legacy ingress.class annotation" : undefined}>{ingressClass(o) || "—"}</span>,
      },
      {
        id: "hosts",
        title: "Hosts",
        grow: true,
        sort: (o) => o.spec?.rules?.[0]?.host ?? "*",
        render: (o) => <span className="flex items-center gap-2 overflow-hidden">
          {[...new Set<string>((o.spec?.rules ?? []).map((r: any) => r.host ?? "*"))].map((host) =>
            <CopyableValue key={host} label={host} value={ingressUrl(o, host) ?? host} url={ingressUrl(o, host)} />)}
          {!(o.spec?.rules ?? []).length && "*"}
        </span>,
      },
      {
        id: "address",
        title: "Address",
        width: "130px",
        sort: (o) => {
          const i = o.status?.loadBalancer?.ingress?.[0];
          return ipSortKey(i && (i.ip || i.hostname));
        },
        render: (o) => (
          <span className="mono text-[12px] text-[var(--text-2)]">
            {(o.status?.loadBalancer?.ingress ?? []).map((i: any) => i.ip || i.hostname).join(", ") || "—"}
          </span>
        ),
      },
      colAge,
    ],
  },
  {
    key: "endpoints",
    title: "Endpoints",
    gvp: g("", "v1", "endpoints", "Endpoints"),
    cols: [
      colName,
      colNs,
      {
        id: "endpoints",
        title: "Endpoints",
        grow: true,
        sort: (o) => legacyEndpoints(o).length,
        render: (o) => {
          const endpoints = legacyEndpoints(o);
          const labels = endpoints.map((e) => `${e.address}${e.ready ? "" : " (не Ready)"}`);
          return <span className="mono text-[12px] text-[var(--text-2)] truncate" title={labels.join(", ")}>
            {labels.slice(0, 4).join(", ") || "—"}{labels.length > 4 ? ` +${labels.length - 4} ещё` : ""}
          </span>;
        },
      },
      colAge,
    ],
  },
  {
    key: "networkpolicies",
    title: "Network Policies",
    gvp: g("networking.k8s.io", "v1", "networkpolicies", "NetworkPolicy"),
    cols: [colName, colNs, {
      id: "types",
      title: "Policy Types",
      width: "140px",
      sort: (o) => (o.spec?.policyTypes ?? []).join(", "),
      render: (o) => <span className="text-[var(--text-2)]">{(o.spec?.policyTypes ?? []).join(", ")}</span>,
    }, colAge],
  },
];
