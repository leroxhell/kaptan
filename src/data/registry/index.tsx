import type { GvpRef, K8sObject } from "../../lib/api";
import { colAge, colName, colNs } from "./columns";
import type { Col, ResDef } from "./types";
import { WORKLOADS } from "./workloads";
import { NETWORK } from "./network";
import { CONFIG_DATA, CONFIG_POLICIES } from "./config";
import { STORAGE } from "./storage";
import { RBAC } from "./rbac";
import { CLUSTER } from "./cluster";

export type { Col, RenderExtra, ResDef } from "./types";
export { colName, colNs, colAge, statusPill } from "./columns";
export { ContainerSquares } from "../../ui/ContainerSquares";
export { UsageBar } from "../../ui/UsageBar";
export { NAV, type NavGroup } from "../nav";

export function refOf(o: K8sObject, res: ResDef, activeCtx: string): { ctx: string; gvp: GvpRef; name: string; ns: string | null; uid?: string } {
  return {
    ctx: (o as any).__ctx ?? activeCtx,
    gvp: res.gvp,
    name: o.metadata.name,
    uid: o.metadata.uid,
    ns: o.metadata.namespace ?? null,
  };
}

export const RES: Record<string, ResDef> = {};

for (const d of [...WORKLOADS, ...NETWORK, ...CONFIG_DATA, ...STORAGE, ...CONFIG_POLICIES, ...RBAC, ...CLUSTER]) {
  RES[d.key] = d;
}

export function resolveRes(key: string, crdCols?: Col[]): ResDef | null {
  if (RES[key]) return RES[key];
  if (key.startsWith("crd:")) {
    const [group, version, plural, kind, namespaced] = key.slice(4).split("/");
    const cols: Col[] = [colName];
    if (namespaced === "true") cols.push(colNs);
    if (crdCols) cols.push(...crdCols);
    cols.push(colAge);
    return {
      key,
      title: kind,
      gvp: { group, version, plural, kind, namespaced: namespaced === "true" },
      cols,
    };
  }
  return null;
}
