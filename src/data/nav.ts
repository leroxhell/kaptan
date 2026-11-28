export interface NavGroup {
  title: string;
  icon: string;
  items: { key: string; title: string }[];
}

export const NAV: NavGroup[] = [
  {
    title: "Cluster",
    icon: "cluster",
    items: [
      { key: "overview", title: "Overview" },
      { key: "problems", title: "Problems" },
      { key: "nodes", title: "Nodes" },
      { key: "namespaces", title: "Namespaces" },
      { key: "events", title: "Events" },
    ],
  },
  {
    title: "Helm",
    icon: "helm",
    items: [{ key: "helm", title: "Releases" }],
  },
  {
    title: "Workloads",
    icon: "workloads",
    items: [
      { key: "rollouts", title: "Rollouts" },
      { key: "pods", title: "Pods" },
      { key: "deployments", title: "Deployments" },
      { key: "statefulsets", title: "StatefulSets" },
      { key: "daemonsets", title: "DaemonSets" },
      { key: "replicasets", title: "ReplicaSets" },
      { key: "jobs", title: "Jobs" },
      { key: "cronjobs", title: "CronJobs" },
    ],
  },
  {
    title: "Networking",
    icon: "network",
    items: [
      { key: "services", title: "Services" },
      { key: "ingresses", title: "Ingresses" },
      { key: "endpoints", title: "Endpoints" },
      { key: "networkpolicies", title: "Network Policies" },
    ],
  },
  {
    title: "Storage",
    icon: "storage",
    items: [
      { key: "pvcs", title: "Persistent Volume Claims" },
      { key: "pvs", title: "Persistent Volumes" },
      { key: "storageclasses", title: "Storage Classes" },
    ],
  },
  {
    title: "Configuration",
    icon: "config",
    items: [
      { key: "configmaps", title: "ConfigMaps" },
      { key: "secrets", title: "Secrets" },
      { key: "hpa", title: "HPA" },
      { key: "pdb", title: "Disruption Budgets" },
      { key: "resourcequotas", title: "Resource Quotas" },
      { key: "limitranges", title: "Limit Ranges" },
    ],
  },
  {
    title: "Access Control",
    icon: "access",
    items: [
      { key: "serviceaccounts", title: "Service Accounts" },
      { key: "roles", title: "Roles" },
      { key: "rolebindings", title: "Role Bindings" },
      { key: "clusterroles", title: "Cluster Roles" },
      { key: "clusterrolebindings", title: "Cluster Role Bindings" },
    ],
  },
];

export const DEFAULT_FAVORITES = ["pods", "deployments", "services"];
