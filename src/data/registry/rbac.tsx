import { colAge, colName, colNs, g } from "./columns";
import type { ResDef } from "./types";

export const RBAC: ResDef[] = [
  {
    key: "serviceaccounts",
    title: "Service Accounts",
    gvp: g("", "v1", "serviceaccounts", "ServiceAccount"),
    cols: [colName, colNs, colAge],
  },
  {
    key: "roles",
    title: "Roles",
    gvp: g("rbac.authorization.k8s.io", "v1", "roles", "Role"),
    cols: [colName, colNs, colAge],
  },
  {
    key: "rolebindings",
    title: "Role Bindings",
    gvp: g("rbac.authorization.k8s.io", "v1", "rolebindings", "RoleBinding"),
    cols: [
      colName,
      colNs,
      {
        id: "role",
        title: "Role",
        grow: true,
        sort: (o) => `${o.roleRef?.kind ?? ""}/${o.roleRef?.name ?? ""}`,
        render: (o) => <span className="text-[var(--text-2)] truncate">{o.roleRef?.kind}/{o.roleRef?.name}</span>,
      },
      colAge,
    ],
  },
  {
    key: "clusterroles",
    title: "Cluster Roles",
    gvp: g("rbac.authorization.k8s.io", "v1", "clusterroles", "ClusterRole", false),
    cols: [colName, colAge],
  },
  {
    key: "clusterrolebindings",
    title: "Cluster Role Bindings",
    gvp: g("rbac.authorization.k8s.io", "v1", "clusterrolebindings", "ClusterRoleBinding", false),
    cols: [
      colName,
      {
        id: "role",
        title: "Role",
        grow: true,
        sort: (o) => o.roleRef?.name ?? "",
        render: (o) => <span className="text-[var(--text-2)] truncate">{o.roleRef?.name}</span>,
      },
      colAge,
    ],
  },
];
