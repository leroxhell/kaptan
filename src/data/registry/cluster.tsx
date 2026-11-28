import { ageOf, fmtBytes, fmtCpu, parseCpu, parseMem } from "../../lib/format";
import { nodeRoles, nodeStatus, toneForStatus } from "../../lib/podstatus";
import { eventCount, eventLastSeen, eventLastSeenMs } from "../../lib/events";
import { colAge, colName, colNs, g, nodeUsageCell, statusPill } from "./columns";
import type { ResDef } from "./types";

export const CLUSTER: ResDef[] = [
  {
    key: "nodes",
    title: "Nodes",
    gvp: g("", "v1", "nodes", "Node", false),
    cols: [
      colName,
      {
        id: "status",
        title: "Status",
        width: "150px",
        sort: (o) => nodeStatus(o).text,
        render: (o) => {
          const s = nodeStatus(o);
          return statusPill(s.text, s.tone);
        },
      },
      {
        id: "roles",
        title: "Roles",
        width: "130px",
        sort: (o) => nodeRoles(o),
        render: (o) => <span className="text-[var(--text-2)] truncate">{nodeRoles(o)}</span>,
      },
      { id: "cpu", title: "CPU", width: "110px", ...nodeUsageCell("cpu", (o) => parseCpu(o.status?.allocatable?.cpu), fmtCpu) },
      { id: "mem", title: "Memory", width: "110px", ...nodeUsageCell("mem", (o) => parseMem(o.status?.allocatable?.memory), fmtBytes) },
      {
        id: "version",
        title: "Version",
        width: "110px",
        sort: (o) => String(o.status?.nodeInfo?.kubeletVersion ?? "").replace(/\d+/g, (n: string) => n.padStart(5, "0")),
        render: (o) => <span className="text-[var(--text-2)] mono text-[12px]">{o.status?.nodeInfo?.kubeletVersion}</span>,
      },
      colAge,
    ],
  },
  {
    key: "namespaces",
    title: "Namespaces",
    gvp: g("", "v1", "namespaces", "Namespace", false),
    cols: [
      colName,
      {
        id: "status",
        title: "Status",
        width: "100px",
        sort: (o) => o.status?.phase ?? "",
        render: (o) => statusPill(o.status?.phase ?? "?", toneForStatus(o.status?.phase ?? "")),
      },
      colAge,
    ],
  },
  {
    key: "events",
    title: "Events",
    gvp: g("", "v1", "events", "Event"),
    searchText: (o) => `${(o as any).reason ?? ""} ${(o as any).message ?? ""} ${(o as any).involvedObject?.name ?? ""}`,
    cols: [
      {
        id: "type",
        title: "Type",
        width: "80px",
        sort: (o) => (o as any).type ?? "",
        render: (o) => {
          const t = (o as any).type;
          return statusPill(t ?? "?", t === "Warning" ? "yellow" : "gray");
        },
      },
      {
        id: "reason",
        title: "Reason",
        width: "170px",
        sort: (o) => (o as any).reason ?? "",
        render: (o) => <span className="font-medium truncate">{(o as any).reason}</span>,
      },
      colNs,
      {
        id: "object",
        title: "Object",
        width: "200px",
        sort: (o) => {
          const io = (o as any).involvedObject ?? {};
          return `${io.kind ?? ""}/${io.name ?? ""}`;
        },
        render: (o) => {
          const io = (o as any).involvedObject ?? {};
          return (
            <span className="text-[var(--text-2)] truncate">
              <span className="text-[var(--text-3)]">{io.kind}/</span>
              {io.name}
            </span>
          );
        },
      },
      {
        id: "message",
        title: "Message",
        grow: true,
        sort: (o) => (o as any).message ?? "",
        render: (o) => <span className="text-[var(--text-2)] truncate">{(o as any).message}</span>,
      },
      {
        id: "count",
        title: "Count",
        width: "56px",
        sort: (o) => eventCount(o),
        render: (o) => <span className="tabular-nums text-[var(--text-2)]">{eventCount(o)}</span>,
      },
      {
        id: "last",
        title: "Last Seen",
        width: "90px",
        sort: (o) => eventLastSeenMs(o),
        render: (o) => (
          <span className="text-[var(--text-2)] tabular-nums">
            {ageOf(eventLastSeen(o))} ago
          </span>
        ),
      },
    ],
  },
];
