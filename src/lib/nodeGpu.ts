import type { K8sObject } from "./api";

const gpuResource = /^(?:nvidia\.com\/(?:gpu(?:\.shared)?|mig-[a-z0-9.-]+)|amd\.com\/gpu)$/;
const value = (raw: unknown): string | null => typeof raw === "string" && raw.trim() ? raw : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : null;

export function nodeGpuInfo(node: K8sObject) {
  const labels = node.metadata.labels ?? {};
  const capacity = node.status?.capacity ?? {}, allocatable = node.status?.allocatable ?? {};
  const resources = [...new Set([...Object.keys(capacity), ...Object.keys(allocatable)])].filter((key) => gpuResource.test(key)).sort().map((key) => ({
    key, capacity: value(capacity[key]), allocatable: value(allocatable[key]),
  }));
  const detected = labels["node.deckhouse.io/group"] === "gpu" || Object.hasOwn(labels, "node.deckhouse.io/gpu")
    || !!value(labels["gpu.deckhouse.io/vendor"]) || labels["nvidia.com/gpu.present"] === "true"
    || !!value(labels["nvidia.com/gpu.product"]) || resources.length > 0;
  if (!detected) return null;

  const detailLabels = [
    ["Модель", "nvidia.com/gpu.product"],
    ["Производитель", "gpu.deckhouse.io/vendor"],
    ["Устройства по GFD", "nvidia.com/gpu.count"],
    ["Режим Deckhouse", "node.deckhouse.io/device-gpu.config"],
    ["Стратегия MIG", "nvidia.com/mig.strategy"],
    ["Профиль MIG (заданный)", "nvidia.com/mig.config"],
    ["Применение MIG", "nvidia.com/mig.config.state"],
    ["GPU sharing", "nvidia.com/gpu.sharing-strategy"],
    ["Реплики ресурса", "nvidia.com/gpu.replicas"],
  ];
  const details = detailLabels.flatMap(([label, source]) => {
    const text = value(labels[source]);
    return text === null ? [] : [{ label, source, value: text }];
  });
  const driverKey = value(labels["nvidia.com/cuda.driver-version.full"]) ? "nvidia.com/cuda.driver-version.full" : null;
  if (driverKey) details.push({ label: "Драйвер NVIDIA", source: driverKey, value: labels[driverKey] });
  const memory = value(labels["nvidia.com/gpu.memory"]);
  if (memory) details.push({ label: "Память устройства по GFD", source: "nvidia.com/gpu.memory", value: labels["nvidia.com/mig.strategy"] === "single" ? memory : `${memory} MiB` });
  const shared = resources.some((r) => r.key.endsWith(".shared")) || Number(labels["nvidia.com/gpu.replicas"]) > 1
    || ["TimeSlicing", "MPS"].includes(labels["node.deckhouse.io/device-gpu.config"])
    || ["time-slicing", "mps"].includes(labels["nvidia.com/gpu.sharing-strategy"]);
  const mig = resources.some((r) => r.key.startsWith("nvidia.com/mig-")) || ["single", "mixed"].includes(labels["nvidia.com/mig.strategy"]);
  return { resources, details, shared, mig };
}
