const BUILTIN_API_GROUPS: ReadonlySet<string> = new Set([
  "", "apps", "batch", "networking.k8s.io", "storage.k8s.io", "rbac.authorization.k8s.io",
  "policy", "autoscaling", "apiextensions.k8s.io", "apiregistration.k8s.io", "coordination.k8s.io",
  "discovery.k8s.io", "events.k8s.io", "flowcontrol.apiserver.k8s.io", "node.k8s.io",
  "scheduling.k8s.io", "certificates.k8s.io", "admissionregistration.k8s.io", "authentication.k8s.io",
  "authorization.k8s.io", "metrics.k8s.io", "resource.k8s.io", "internal.apiserver.k8s.io",
  "storagemigration.k8s.io",
]);

export function isBuiltinApiGroup(group: string): boolean {
  return BUILTIN_API_GROUPS.has(group);
}
