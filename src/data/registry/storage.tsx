import { storageStatus, storageClassLabel, expansionStatus, defaultStorageClass, pvClaimLabel } from "../../lib/storage";
import { parseMem } from "../../lib/format";
import { toneForStatus } from "../../lib/podstatus";
import { Pill } from "../../ui/prims";
import { colAge, colName, colNs, g, statusPill } from "./columns";
import type { ResDef } from "./types";

export const STORAGE: ResDef[] = [
  {
    key: "pvcs",
    title: "Persistent Volume Claims",
    gvp: g("", "v1", "persistentvolumeclaims", "PersistentVolumeClaim"),
    cols: [
      colName,
      colNs,
      {
        id: "status",
        title: "Status",
        width: "90px",
        sort: storageStatus,
        render: (o) => statusPill(storageStatus(o), toneForStatus(storageStatus(o))),
      },
      {
        id: "volume",
        title: "Volume",
        grow: true,
        sort: (o) => o.spec?.volumeName ?? "",
        render: (o) => <span className="text-[var(--text-3)] truncate mono text-[12px]">{o.spec?.volumeName ?? "—"}</span>,
      },
      { id: "requested", title: "Requested", width: "90px", sort: (o) => parseMem(o.spec?.resources?.requests?.storage), render: (o) => <span>{o.spec?.resources?.requests?.storage ?? "—"}</span> },
      { id: "expansion", title: "Expansion", width: "140px", sort: expansionStatus, render: (o) => <span title={expansionStatus(o)}>{expansionStatus(o)}</span> },
      {
        id: "capacity",
        title: "Capacity",
        width: "80px",
        sort: (o) => parseMem(o.status?.capacity?.storage) || -1,
        render: (o) => <span className="tabular-nums text-[var(--text-2)]">{o.status?.capacity?.storage ?? "—"}</span>,
      },
      {
        id: "class",
        title: "StorageClass",
        width: "110px",
        sort: (o) => storageClassLabel(o),
        render: (o) => <span className="text-[var(--text-2)] truncate">{storageClassLabel(o)}</span>,
      },
      { id: "access", title: "Access modes", width: "140px", sort: (o) => (o.spec?.accessModes ?? []).join(", "), render: (o) => <span>{(o.spec?.accessModes ?? []).join(", ") || "—"}</span> },
      colAge,
    ],
  },
  {
    key: "pvs",
    title: "Persistent Volumes",
    gvp: g("", "v1", "persistentvolumes", "PersistentVolume", false),
    cols: [
      colName,
      {
        id: "capacity",
        title: "Capacity",
        width: "80px",
        sort: (o) => parseMem(o.spec?.capacity?.storage) || -1,
        render: (o) => <span className="tabular-nums text-[var(--text-2)]">{o.spec?.capacity?.storage ?? "—"}</span>,
      },
      {
        id: "status",
        title: "Status",
        width: "100px",
        sort: storageStatus,
        render: (o) => statusPill(storageStatus(o), toneForStatus(storageStatus(o))),
      },
      {
        id: "claim",
        title: "Claim",
        grow: true,
        sort: pvClaimLabel,
        render: (o) => (
          <span className="text-[var(--text-2)] truncate">
            {pvClaimLabel(o) || "—"}
          </span>
        ),
      },
      {
        id: "class",
        title: "StorageClass",
        width: "120px",
        sort: (o) => storageClassLabel(o),
        render: (o) => <span className="text-[var(--text-2)] truncate">{storageClassLabel(o)}</span>,
      },
      { id: "access", title: "Access modes", width: "140px", sort: (o) => (o.spec?.accessModes ?? []).join(", "), render: (o) => <span>{(o.spec?.accessModes ?? []).join(", ") || "—"}</span> },
      { id: "reclaim", title: "Reclaim", width: "90px", sort: (o) => o.spec?.persistentVolumeReclaimPolicy ?? "", render: (o) => <span>{o.spec?.persistentVolumeReclaimPolicy ?? "—"}</span> },
      colAge,
    ],
  },
  {
    key: "storageclasses",
    title: "Storage Classes",
    gvp: g("storage.k8s.io", "v1", "storageclasses", "StorageClass", false),
    cols: [
      colName,
      {
        id: "provisioner",
        title: "Provisioner",
        grow: true,
        sort: (o) => (o as any).provisioner ?? "",
        render: (o) => <span className="text-[var(--text-2)] truncate">{(o as any).provisioner}</span>,
      },
      {
        id: "reclaim",
        title: "Reclaim",
        width: "90px",
        sort: (o) => (o as any).reclaimPolicy ?? "Delete",
        render: (o) => <span className="text-[var(--text-2)]">{(o as any).reclaimPolicy ?? "Delete"}</span>,
      },
      {
        id: "default",
        title: "Default",
        width: "70px",
        sort: (o) => (defaultStorageClass(o) ? 1 : 0),
        render: (o) =>
          defaultStorageClass(o) ? (
            <Pill tone="blue">default</Pill>
          ) : null,
      },
      { id: "binding", title: "Binding mode", width: "160px", sort: (o) => o.volumeBindingMode ?? "Immediate", render: (o) => <span>{o.volumeBindingMode ?? "Immediate"}</span> },
      { id: "expansion", title: "Expansion", width: "100px", sort: (o) => o.allowVolumeExpansion ? 1 : 0, render: (o) => <span>{o.allowVolumeExpansion === true ? "Allowed" : "Disabled"}</span> },
      colAge,
    ],
  },
];
