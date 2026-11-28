import type { K8sObject } from "./api";

export type PodResourceKind = "PersistentVolumeClaim" | "Secret" | "ConfigMap";
export interface PodResourceLink { kind: PodResourceKind; name: string; usages: string[] }
export interface PodVolumeLink { name: string; type: string; path?: string; resources: PodResourceLink[] }

const list = (value: unknown): any[] => Array.isArray(value) ? value : [];
const nameOf = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;

export function podResourceLinks(pod: K8sObject) {
  const spec = pod.spec ?? {};
  const references = new Map<string, PodResourceLink>();
  const add = (kind: PodResourceKind, rawName: unknown, via: string): PodResourceLink | undefined => {
    const name = nameOf(rawName);
    if (!name) return;
    const key = `${kind}/${name}`;
    const ref = references.get(key) ?? { kind, name, usages: [] };
    if (!ref.usages.includes(via)) ref.usages.push(via);
    references.set(key, ref);
    return ref;
  };
  const optional = (ref: any) => ref?.optional === true ? " · optional" : "";
  const volumes: PodVolumeLink[] = list(spec.volumes).filter(Boolean).map((volume, index) => {
    const name = nameOf(volume.name) ?? `volume ${index + 1}`;
    const resources: PodResourceLink[] = [];
    const attach = (kind: PodResourceKind, rawName: unknown, source: string, options?: any) => {
      const ref = add(kind, rawName, `volume/${name} · ${source}${optional(options)}`);
      if (ref && !resources.includes(ref)) resources.push(ref);
    };
    attach("PersistentVolumeClaim", volume.persistentVolumeClaim?.claimName, "PVC");
    attach("Secret", volume.secret?.secretName, "secret", volume.secret);
    attach("ConfigMap", volume.configMap?.name, "configMap", volume.configMap);
    for (const source of list(volume.projected?.sources)) {
      attach("Secret", source?.secret?.name, "projected/secret", source?.secret);
      attach("ConfigMap", source?.configMap?.name, "projected/configMap", source?.configMap);
    }
    attach("Secret", volume.csi?.nodePublishSecretRef?.name, "CSI nodePublishSecretRef");
    attach("Secret", volume.azureFile?.secretName, "azureFile");
    for (const driver of ["cephfs", "cinder", "flexVolume", "iscsi", "rbd", "scaleIO", "storageos"]) {
      attach("Secret", volume[driver]?.secretRef?.name, driver);
    }
    return { name, type: Object.keys(volume).find((key) => key !== "name" && volume[key] != null) ?? "?", path: nameOf(volume.hostPath?.path), resources };
  });
  for (const group of ["containers", "initContainers", "ephemeralContainers"] as const) {
    for (const container of list(spec[group])) {
      if (!container) continue;
      const via = `${group}/${nameOf(container.name) ?? "?"}`;
      for (const env of list(container.env)) {
        const valueFrom = env?.valueFrom;
        add("Secret", valueFrom?.secretKeyRef?.name, `${via} · env/${env?.name ?? "?"}${optional(valueFrom?.secretKeyRef)}`);
        add("ConfigMap", valueFrom?.configMapKeyRef?.name, `${via} · env/${env?.name ?? "?"}${optional(valueFrom?.configMapKeyRef)}`);
      }
      for (const env of list(container.envFrom)) {
        add("Secret", env?.secretRef?.name, `${via} · envFrom${optional(env?.secretRef)}`);
        add("ConfigMap", env?.configMapRef?.name, `${via} · envFrom${optional(env?.configMapRef)}`);
      }
    }
  }
  for (const secret of list(spec.imagePullSecrets)) add("Secret", secret?.name, "imagePullSecrets");
  const all = [...references.values()];
  return { volumes, secrets: all.filter((ref) => ref.kind === "Secret"), configMaps: all.filter((ref) => ref.kind === "ConfigMap") };
}
