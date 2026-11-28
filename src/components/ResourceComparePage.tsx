import { useQueries } from "@tanstack/react-query";
import { clsx } from "clsx";
import { ArrowLeft, ChevronDown, Info, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { RES } from "../data/registry";
import { statusKeyOf } from "../data/rowfields";
import { imagesOf } from "../lib/fields";
import { ageOf } from "../lib/format";
import { api, objectQueryKey, type K8sObject } from "../lib/api";
import { podReadyCount, toneForStatus } from "../lib/podstatus";
import { diffYaml, type DiffLine, type YamlDiff } from "../lib/yamlDiff";
import { objSessionId, useApp, type ObjRef } from "../store/app";
import { KubernetesIcon } from "../ui/KubernetesIcon";
import { Btn, Empty, Pill, Spinner } from "../ui/prims";

interface CompareRow {
  label: string;
  values: string[];
  status?: boolean;
}

interface CompareSection {
  title: string;
  rows: CompareRow[];
}

interface PairedLine {
  kind: "line";
  left?: DiffLine;
  right?: DiffLine;
  changed: boolean;
}

interface PairedGap {
  kind: "gap";
  count: number;
}

type PairedDiffRow = PairedLine | PairedGap;

const EMPTY = "—";

function resourceStatus(object: K8sObject, ref: ObjRef): string {
  const def = Object.values(RES).find(
    (candidate) =>
      candidate.gvp.group === ref.gvp.group &&
      candidate.gvp.version === ref.gvp.version &&
      candidate.gvp.plural === ref.gvp.plural &&
      candidate.gvp.kind === ref.gvp.kind,
  );
  if (def) return statusKeyOf(def)(object) || EMPTY;
  if (typeof object.status?.phase === "string") return object.status.phase;
  const condition = object.status?.conditions?.find(
    (item: any) => item?.status === "False" || item?.status === "Unknown",
  );
  return condition?.reason ?? condition?.type ?? EMPTY;
}

function readyValue(object: K8sObject): string {
  if (object.kind === "Pod") {
    const ready = podReadyCount(object);
    return ready.total ? `${ready.ready} / ${ready.total}` : EMPTY;
  }
  const ready = object.status?.readyReplicas ?? object.status?.availableReplicas;
  const total = object.status?.replicas ?? object.spec?.replicas;
  if (ready != null || total != null) return `${ready ?? 0} / ${total ?? 0}`;
  const condition = object.status?.conditions?.find((item: any) => item?.type === "Ready" || item?.type === "Available");
  return condition?.status ? String(condition.status) : EMPTY;
}

function restartValue(object: K8sObject): string {
  const statuses = object.status?.containerStatuses;
  if (!Array.isArray(statuses)) return EMPTY;
  return String(statuses.reduce((total: number, item: any) => total + Number(item?.restartCount ?? 0), 0));
}

function podSpec(object: K8sObject): Record<string, any> {
  return object.spec?.jobTemplate?.spec?.template?.spec ?? object.spec?.template?.spec ?? object.spec ?? {};
}

function containerValue(object: K8sObject, group: "requests" | "limits", resource: "cpu" | "memory"): string {
  const spec = podSpec(object);
  const containers = [...(spec.containers ?? []), ...(spec.initContainers ?? [])];
  const values = containers
    .map((container: any) => {
      const value = container?.resources?.[group]?.[resource];
      if (value == null) return null;
      return containers.length > 1 ? `${container.name}: ${String(value)}` : String(value);
    })
    .filter((value: string | null): value is string => !!value);
  return values.length ? values.join(" · ") : EMPTY;
}

function labelsValue(object: K8sObject): string {
  const labels = Object.entries(object.metadata.labels ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return labels.length ? labels.map(([key, value]) => `${key}=${value}`).join(" · ") : EMPTY;
}

function overviewSections(objects: K8sObject[], refs: ObjRef[]): CompareSection[] {
  const row = (label: string, read: (object: K8sObject, ref: ObjRef) => string, status = false): CompareRow => ({
    label,
    values: objects.map((object, index) => read(object, refs[index])),
    status,
  });

  const sections: CompareSection[] = [
    {
      title: "Идентификация",
      rows: [
        row("Кластер", (_object, ref) => ref.ctx),
        row("Namespace", (object) => object.metadata.namespace ?? EMPTY),
        row("Версия API", (object) => object.apiVersion ?? EMPTY),
        row("Age", (object) => (object.metadata.creationTimestamp ? ageOf(object.metadata.creationTimestamp) : EMPTY)),
      ],
    },
    {
      title: "Состояние",
      rows: [
        row("Status", resourceStatus, true),
        row("Ready", readyValue),
        row("Restarts", restartValue),
        row("Node", (object) => podSpec(object).nodeName ?? EMPTY),
      ],
    },
    {
      title: "Конфигурация",
      rows: [
        row("Образы", (object) => imagesOf(object).join(" · ") || EMPTY),
        row("Replicas", (object) => (object.spec?.replicas == null ? EMPTY : String(object.spec.replicas))),
        row("CPU requests", (object) => containerValue(object, "requests", "cpu")),
        row("Memory requests", (object) => containerValue(object, "requests", "memory")),
        row("CPU limits", (object) => containerValue(object, "limits", "cpu")),
        row("Memory limits", (object) => containerValue(object, "limits", "memory")),
        row("ServiceAccount", (object) => podSpec(object).serviceAccountName ?? EMPTY),
        row("Labels", labelsValue),
      ],
    },
  ];

  return sections
    .map((section) => ({
      ...section,
      rows: section.rows.filter((candidate) => candidate.values.some((value) => value !== EMPTY)),
    }))
    .filter((section) => section.rows.length > 0);
}

function differingIndexes(values: string[]): Set<number> {
  const counts = new Map<string, number>();
  values.forEach((value) => counts.set(value, (counts.get(value) ?? 0) + 1));
  if (counts.size <= 1) return new Set();
  const max = Math.max(...counts.values());
  const baselines = [...counts.entries()].filter(([, count]) => count === max).map(([value]) => value);
  if (baselines.length !== 1) return new Set(values.map((_value, index) => index));
  return new Set(values.map((value, index) => (value === baselines[0] ? -1 : index)).filter((index) => index >= 0));
}

function normalizeForComparison(object: K8sObject): K8sObject {
  const clean = structuredClone(object);
  const metadata = clean.metadata as Record<string, any>;
  delete clean.__ctx;
  delete clean.status;
  delete metadata.name;
  delete metadata.namespace;
  delete metadata.uid;
  delete metadata.resourceVersion;
  delete metadata.creationTimestamp;
  delete metadata.generation;
  delete metadata.managedFields;
  delete metadata.selfLink;
  if (metadata.annotations) {
    delete metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"];
    delete metadata.annotations["deployment.kubernetes.io/revision"];
    if (Object.keys(metadata.annotations).length === 0) delete metadata.annotations;
  }
  return clean;
}

function pairDiff(diff: YamlDiff, compact: boolean): PairedDiffRow[] {
  const paired: PairedLine[] = [];
  let index = 0;
  while (index < diff.lines.length) {
    const line = diff.lines[index];
    if (line.kind === "same") {
      paired.push({ kind: "line", left: line, right: line, changed: false });
      index += 1;
      continue;
    }

    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (index < diff.lines.length && diff.lines[index].kind !== "same") {
      const changed = diff.lines[index];
      if (changed.kind === "remove") removed.push(changed);
      else added.push(changed);
      index += 1;
    }
    const count = Math.max(removed.length, added.length);
    for (let offset = 0; offset < count; offset += 1) {
      paired.push({ kind: "line", left: removed[offset], right: added[offset], changed: true });
    }
  }

  if (!compact || !diff.changed) return paired;
  const visible = paired.map((row, rowIndex) => {
    if (row.changed) return true;
    const from = Math.max(0, rowIndex - 3);
    const to = Math.min(paired.length, rowIndex + 4);
    return paired.slice(from, to).some((candidate) => candidate.changed);
  });
  const rows: PairedDiffRow[] = [];
  let rowIndex = 0;
  while (rowIndex < paired.length) {
    if (visible[rowIndex]) {
      rows.push(paired[rowIndex]);
      rowIndex += 1;
      continue;
    }
    const start = rowIndex;
    while (rowIndex < paired.length && !visible[rowIndex]) rowIndex += 1;
    rows.push({ kind: "gap", count: rowIndex - start });
  }
  return rows;
}

export function ResourceComparePage({ initialRefs }: { initialRefs: ObjRef[] }) {
  const [refs, setRefs] = useState(() => initialRefs.slice(0, 3));
  const [tab, setTab] = useState<"overview" | "yaml">("overview");
  const [highlight, setHighlight] = useState(true);
  const [onlyChanges, setOnlyChanges] = useState(true);
  const [leftIndex, setLeftIndex] = useState(0);
  const [rightIndex, setRightIndex] = useState(1);

  const queries = useQueries({
    queries: refs.map((ref) => ({
      queryKey: objectQueryKey(ref.ctx, ref.gvp, ref.name, ref.ns),
      queryFn: () => api.get(ref.ctx, ref.gvp, ref.name, ref.ns),
      refetchInterval: 10_000,
    })),
  });
  const dataVersion = queries.map((query) => query.dataUpdatedAt).join(",");
  const objects = useMemo(() => queries.map((query) => query.data), [dataVersion]);
  const loading = queries.some((query) => query.isLoading);
  const errors = queries.map((query, index) => (query.error ? `${refs[index].name}: ${query.error.message}` : null)).filter(Boolean) as string[];
  const sections = useMemo(
    () => (objects.every((object): object is K8sObject => !!object) ? overviewSections(objects, refs) : []),
    [objects, refs],
  );

  useEffect(() => {
    if (leftIndex >= refs.length) setLeftIndex(0);
    if (rightIndex >= refs.length || rightIndex === leftIndex) setRightIndex(leftIndex === 0 ? 1 : 0);
  }, [leftIndex, refs.length, rightIndex]);

  const left = objects[leftIndex];
  const right = objects[rightIndex];
  const yamlDiff = useMemo(
    () => (left && right ? diffYaml(normalizeForComparison(left), normalizeForComparison(right)) : null),
    [left, right],
  );
  const yamlRows = useMemo(() => (yamlDiff ? pairDiff(yamlDiff, onlyChanges) : []), [onlyChanges, yamlDiff]);

  if (refs.length < 2) {
    return (
      <Empty
        icon={<KubernetesIcon size={28} />}
        title="Выберите хотя бы два ресурса"
        hint="Вернитесь к списку ресурсов и отметьте 2 или 3 строки."
        action={<Btn onClick={() => useApp.getState().back()}>Назад к списку</Btn>}
      />
    );
  }

  const kinds = [...new Set(refs.map((ref) => ref.gvp.kind))];
  const matrixStyle = {
    minWidth: Math.max(760, 150 + refs.length * 230),
    gridTemplateColumns: `150px repeat(${refs.length}, minmax(210px, 1fr))`,
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-[50px] shrink-0 items-center gap-2.5 border-b border-[var(--border)] px-4">
        <button
          onClick={() => useApp.getState().back()}
          title="Назад к списку ресурсов"
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
        >
          <ArrowLeft size={14} />
        </button>
        <KubernetesIcon size={18} className="text-[var(--accent)]" />
        <div>
          <h1 className="text-[14px] font-semibold">Сравнение ресурсов</h1>
          <div className="text-[10.5px] text-[var(--text-3)]">
            {kinds.length === 1 ? kinds[0] : "Ресурсы"}: {refs.length} · текущие значения
          </div>
        </div>
        <div className="flex-1" />
        {errors.length > 0 && (
          <span className="max-w-[42%] truncate text-[11px] text-[var(--red)]" title={errors.join("\n")}>
            Недоступно: {errors.length}
          </span>
        )}
      </div>

      <div role="tablist" className="flex h-[36px] shrink-0 items-end gap-5 border-b border-[var(--border-subtle)] px-4">
        <button
          role="tab"
          aria-selected={tab === "overview"}
          onClick={() => setTab("overview")}
          className={clsx(
            "h-9 border-b-2 px-0.5 text-[11.5px] font-medium",
            tab === "overview" ? "border-[var(--accent)] text-[var(--text)]" : "border-transparent text-[var(--text-3)]",
          )}
        >
          Overview
        </button>
        <button
          role="tab"
          aria-selected={tab === "yaml"}
          onClick={() => setTab("yaml")}
          className={clsx(
            "flex h-9 items-center gap-1.5 border-b-2 px-0.5 text-[11.5px] font-medium",
            tab === "yaml" ? "border-[var(--accent)] text-[var(--text)]" : "border-transparent text-[var(--text-3)]",
          )}
        >
          YAML Diff
          {yamlDiff?.changed && (
            <span className="rounded-full bg-[var(--accent-soft)] px-1.5 text-[9px] text-[var(--accent)]">
              {yamlDiff.additions + yamlDiff.deletions}
            </span>
          )}
        </button>
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center"><Spinner /></div>
      ) : tab === "overview" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-4 text-[10.5px] text-[var(--text-3)]">
            <span>Поля выровнены для всех ресурсов</span>
            <label className="ml-auto flex items-center gap-1.5 text-[var(--text-2)]">
              <input type="checkbox" checked={highlight} onChange={(event) => setHighlight(event.target.checked)} className="accent-[var(--accent)]" />
              Подсвечивать различия
            </label>
          </div>
          <div className="min-h-0 flex-1 overflow-auto selectable">
            <div className="grid sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--bg-content)]" style={matrixStyle}>
              <div className="flex items-center px-4 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-2)]">Resource</div>
              {refs.map((ref) => (
                <div key={objSessionId(ref)} className="flex min-w-0 items-center gap-2 border-l border-[var(--border)] px-3 py-2">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent)]">
                    <KubernetesIcon size={14} />
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-[11.5px] font-semibold" title={ref.name}>{ref.name}</div>
                    <div className="truncate text-[9.5px] text-[var(--text-3)]">{ref.ctx} · {ref.ns ?? "уровень кластера"}</div>
                  </div>
                  <button
                    disabled={refs.length <= 2}
                    onClick={() => setRefs((current) => current.filter((candidate) => objSessionId(candidate) !== objSessionId(ref)))}
                    title={refs.length <= 2 ? "Для сравнения нужно не меньше двух ресурсов" : `Убрать ${ref.name}`}
                    className="ml-auto flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)] disabled:opacity-25 disabled:pointer-events-none"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>

            {sections.map((section) => (
              <div key={section.title}>
                <div className="flex h-7 items-center border-b border-[var(--border-subtle)] bg-[var(--bg-raised)] px-4 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-2)]">
                  {section.title}
                </div>
                {section.rows.map((row) => {
                  const changedIndexes = differingIndexes(row.values);
                  const different = changedIndexes.size > 0;
                  return (
                    <div key={row.label} className="grid min-h-10 border-b border-[var(--border-subtle)]" style={matrixStyle}>
                      <div className="flex items-center gap-2 px-4 text-[10.5px] text-[var(--text-3)]">
                        <span>{row.label}</span>
                        {different && <span className="ml-auto text-[7.5px] font-semibold tracking-wide text-[var(--accent)]">DIFF</span>}
                      </div>
                      {row.values.map((value, index) => {
                        const valueDifferent = changedIndexes.has(index);
                        return (
                          <div
                            key={`${row.label}-${objSessionId(refs[index])}`}
                            title={value}
                            className={clsx(
                              "flex min-w-0 items-center border-l border-[var(--border)] px-3 py-2 text-[11.5px]",
                              highlight && valueDifferent && "bg-[var(--accent-soft)] shadow-[inset_2px_0_0_var(--accent)]",
                            )}
                          >
                            {row.status ? (
                              <Pill tone={value === EMPTY ? "gray" : toneForStatus(value)}>{value}</Pill>
                            ) : (
                              <span className={clsx("break-words", value === EMPTY && "text-[var(--text-3)]")}>{value}</span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] px-4 py-1.5">
            <PairSelect label="Слева" refs={refs} value={leftIndex} other={rightIndex} onChange={setLeftIndex} />
            <span className="text-[var(--text-3)]">↔</span>
            <PairSelect label="Справа" refs={refs} value={rightIndex} other={leftIndex} onChange={setRightIndex} />
            <label className="ml-auto flex items-center gap-1.5 text-[10.5px] text-[var(--text-2)]">
              <input type="checkbox" checked={onlyChanges} onChange={(event) => setOnlyChanges(event.target.checked)} className="accent-[var(--accent)]" />
              Только изменения
            </label>
            {yamlDiff && (
              <span className="text-[10.5px]">
                <span className="text-[var(--green)]">+{yamlDiff.additions}</span>
                <span className="ml-2 text-[var(--red)]">−{yamlDiff.deletions}</span>
              </span>
            )}
          </div>

          {!left || !right ? (
            <div className="flex flex-1 items-center justify-center"><Spinner /></div>
          ) : yamlDiff && !yamlDiff.changed ? (
            <Empty title="Различий в YAML нет" hint="Статус, имена, namespaces и метаданные, которыми управляет сервер, намеренно не сравниваются." />
          ) : (
            <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-app)] selectable">
              <div className="min-w-[860px]">
                <div className="grid sticky top-0 z-10 grid-cols-2 border-b border-[var(--border)] bg-[var(--bg-content)]">
                  {[refs[leftIndex], refs[rightIndex]].map((ref) => (
                    <div key={objSessionId(ref)} className="flex h-10 items-center gap-2 border-r border-[var(--border)] px-3">
                      <KubernetesIcon size={13} className="text-[var(--accent)]" />
                      <span className="truncate text-[11px] font-semibold">{ref.name}</span>
                      <span className="ml-auto text-[9px] text-[var(--text-3)]">{ref.ctx} · {ref.ns ?? "уровень кластера"}</span>
                    </div>
                  ))}
                </div>
                <div className="mono text-[11px] leading-[1.6]">
                  {yamlRows.map((row, index) => {
                    if (row.kind === "gap") {
                      return (
                        <div key={`gap-${index}`} className="border-b border-[var(--border-subtle)] bg-[var(--bg-raised)] py-1 text-center text-[9.5px] text-[var(--text-3)]">
                          ··· строк без изменений: {row.count} ···
                        </div>
                      );
                    }
                    return (
                      <div key={`line-${index}`} className="grid min-h-[21px] grid-cols-2 border-b border-[var(--border-subtle)]">
                        <DiffCell line={row.left} side="left" changed={row.changed} />
                        <DiffCell line={row.right} side="right" changed={row.changed} />
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          <div className="flex h-8 shrink-0 items-center gap-2 border-t border-[var(--border-subtle)] px-4 text-[9.5px] text-[var(--text-3)]">
            <Info size={11} />
            Сравнение только для чтения · статус, идентификаторы и поля, которыми управляет сервер, скрыты
          </div>
        </div>
      )}
    </div>
  );
}

function PairSelect({
  label,
  refs,
  value,
  other,
  onChange,
}: {
  label: string;
  refs: ObjRef[];
  value: number;
  other: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="flex items-center gap-1.5 text-[9.5px] text-[var(--text-3)]">
      {label}
      <span className="relative">
        <select
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
          className="h-7 max-w-[210px] appearance-none rounded-md border border-[var(--border)] bg-[var(--bg-raised)] pl-2 pr-7 text-[10.5px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
        >
          {refs.map((ref, index) => (
            <option key={objSessionId(ref)} value={index} disabled={index === other}>{ref.name}</option>
          ))}
        </select>
        <ChevronDown size={11} className="pointer-events-none absolute right-2 top-2 text-[var(--text-3)]" />
      </span>
    </label>
  );
}

function DiffCell({ line, side, changed }: { line?: DiffLine; side: "left" | "right"; changed: boolean }) {
  const active = changed && !!line;
  return (
    <div
      className={clsx(
        "flex min-w-0 border-r border-[var(--border)]",
        active && side === "left" && "bg-[var(--red-soft)] text-[var(--red)]",
        active && side === "right" && "bg-[var(--green-soft)] text-[var(--green)]",
      )}
    >
      <span className="w-11 shrink-0 border-r border-[var(--border-subtle)] px-2 text-right text-[var(--text-3)]">
        {side === "left" ? line?.beforeLine ?? "" : line?.afterLine ?? ""}
      </span>
      <span className="w-6 shrink-0 text-center">{active ? (side === "left" ? "−" : "+") : " "}</span>
      <pre className="min-w-max whitespace-pre pr-3 text-inherit">{line?.text || " "}</pre>
    </div>
  );
}
