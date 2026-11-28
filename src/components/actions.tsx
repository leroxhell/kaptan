import { tcpForwardPorts, serviceForwardUnavailable } from "../lib/networking";
import {
  Cable, ClipboardCopy, Columns2, Copy, CopyPlus, Eye, FileCode2, Link2, Pause, Play, RefreshCw, Scale3d,
  RotateCw, ScrollText, SquareTerminal, Trash2, Waypoints, Zap,
} from "lucide-react";
import { create } from "zustand";
import { api, type K8sObject } from "../lib/api";
import { refOf as refOfBase, type ResDef } from "../data/registry";
import { navigate, objSessionId, toast, useApp, type ObjRef } from "../store/app";
import { MenuItem, MenuSep } from "../ui/prims";
import { settleLimited } from "../lib/concurrency";
import { useDrainBatch, type DrainTarget } from "../store/drainBatch";
import { draftKey, useDrafts } from "../store/drafts";
import { writeClipboardText } from "../lib/clipboard";
import { completeResourceDocument, resourceCopyName, stringifyResource } from "../lib/resourceYaml";
import { buildResourceDeepLink } from "../lib/deepLinks";
import { storageDeleteSummary } from "../lib/storageInspection";
import { clusterLabel } from "../lib/format";
import { scanDeleteImpact, supportsDeleteImpact } from "../lib/deleteImpactScan";
import type { DeleteImpact } from "../lib/deleteImpact";

interface DialogState {
  confirm?: {
    title: string;
    message: string;
    danger?: boolean;
    confirmLabel?: string;
    cancelLabel?: string;
    items?: string[];
    impact?: (signal: AbortSignal) => Promise<DeleteImpact>;
    run: () => Promise<void>;
  };
  scale?: { ref: ObjRef; current: number };
  drain?: { ctx: string; node: string; uid?: string };
  drainBatch?: DrainTarget[];
  portForward?: { ref: ObjRef; ports: number[]; kind: "pod" | "service" };
  setConfirm: (c: DialogState["confirm"]) => void;
  setScale: (s: DialogState["scale"]) => void;
  setDrain: (d: DialogState["drain"]) => void;
  setDrainBatch: (d: DrainTarget[] | undefined) => void;
  setPortForward: (p: DialogState["portForward"]) => void;
}

let nodePreparation = 0;
export const useDialogs = create<DialogState>((set) => ({
  setConfirm: (confirm) => { nodePreparation++; set({ confirm }); },
  setScale: (scale) => { nodePreparation++; set({ scale }); },
  setDrain: (drain) => { nodePreparation++; set({ drain }); },
  setDrainBatch: (drainBatch) => { nodePreparation++; set({ drainBatch }); },
  setPortForward: (portForward) => { nodePreparation++; set({ portForward }); },
}));

export function clusterName(ctx: string): string {
  return clusterLabel(useApp.getState().clusterAliases, ctx);
}

export function targetLabel(ref: Pick<ObjRef, "ctx" | "name" | "ns">): string {
  return `"${ref.ns ? `${ref.ns}/` : ""}${ref.name}" в кластере ${clusterName(ref.ctx)}`;
}

export function closeCard(id: string) {
  const app = useApp.getState();
  const ref = app.objs.find((o) => o.id === id)?.ref;
  if (!ref || !useDrafts.getState().drafts[draftKey(ref)]) {
    app.closeObject(id);
    return;
  }
  useDialogs.getState().setConfirm({
    title: "Закрыть карточку с несохранённой правкой?",
    message: `В ${targetLabel(ref)} есть несохранённые изменения YAML. Если закрыть карточку, они будут потеряны. Кластер не изменён.`,
    confirmLabel: "Отменить изменения и закрыть",
    cancelLabel: "Оставить изменения",
    danger: true,
    run: async () => {
      useDrafts.getState().set(draftKey(ref), null);
      useApp.getState().closeObject(id);
    },
  });
}

export function confirmRestart(ref: ObjRef, kind: string) {
  useDialogs.getState().setConfirm({
    title: `Restart ${ref.name}`,
    confirmLabel: "Restart",
    message: `Выполнить rollout restart для ${kind.toLowerCase()} ${targetLabel(ref)}? Все его Pod будут пересозданы.`,
    run: async () => {
      await api.restart(ref.ctx, ref.gvp, ref.name, ref.ns!, ref.uid);
      toast("ok", `Rollout restart запущен: ${ref.name}`);
    },
  });
}

export function confirmCronJobTrigger(ref: ObjRef) {
  useDialogs.getState().setConfirm({
    title: `Trigger ${ref.name}`,
    confirmLabel: "Trigger",
    message: `Создать Job из cronjob ${targetLabel(ref)} сейчас, вне расписания?`,
    run: async () => {
      const suffix = `manual-${Math.random().toString(36).slice(2, 7)}`;
      const r = await api.cronjob(ref.ctx, "trigger", { name: ref.name, ns: ref.ns!, suffix, uid: ref.uid });
      toast("ok", `Trigger выполнен: ${r.job}`);
    },
  });
}

export async function confirmJobRerun(ref: ObjRef) {
  try {
    if (!ref.uid) ref = { ...ref, uid: (await api.get(ref.ctx, ref.gvp, ref.name, ref.ns)).metadata.uid };
    if (!ref.uid) throw new Error("У Job нет UID. Обновите ресурс и повторите.");
  } catch (error) { toast("err", "Не удалось подготовить повторный запуск", String(error)); return; }
  useDialogs.getState().setConfirm({
    title: `Запустить ${ref.name} заново`,
    confirmLabel: "Запустить",
    message: `Создать новый Job с тем же spec, что у job ${targetLabel(ref)}? Исходный Job и его Pod не изменятся.`,
    run: async () => {
      const suffix = `rerun-${Math.random().toString(36).slice(2, 7)}`;
      const r = await api.job(ref.ctx, "rerun", { name: ref.name, ns: ref.ns!, uid: ref.uid!, suffix });
      toast("ok", `Job запущен: ${r.job}`);
    },
  });
}

export function confirmCronJobSuspend(ref: ObjRef, suspend: boolean) {
  useDialogs.getState().setConfirm({
    title: `${suspend ? "Suspend" : "Resume"} ${ref.name}`,
    confirmLabel: suspend ? "Suspend" : "Resume",
    message: suspend
      ? `Выполнить suspend для cronjob ${targetLabel(ref)}? Новые Job не будут создаваться до resume; запущенные Job продолжат работу.`
      : `Выполнить resume для cronjob ${targetLabel(ref)}? Он снова начнёт создавать Job по расписанию.`,
    run: async () => {
      await api.cronjob(ref.ctx, "suspend", { name: ref.name, ns: ref.ns!, uid: ref.uid, suspend });
      toast("ok", `${suspend ? "Suspend" : "Resume"} выполнен: ${ref.name}`);
    },
  });
}

export async function confirmResourceDelete(ref: ObjRef, kind: string) {
  let storageItems: string[] | undefined;
  try {
    if (!ref.uid) ref = { ...ref, uid: (await api.get(ref.ctx, ref.gvp, ref.name, ref.ns)).metadata.uid };
    if (!ref.uid) throw new Error("У ресурса нет UID. Обновите ресурс перед delete.");
    if (kind === "PersistentVolumeClaim" || kind === "PersistentVolume") storageItems = await storageDeleteSummary(ref);
  } catch (error) { toast("err", "Не удалось подготовить delete", String(error)); return; }
  useDialogs.getState().setConfirm({
    title: `Delete ${kind}`,
    confirmLabel: "Delete",
    message: `Выполнить delete для ${kind.toLowerCase()} "${ref.ns ? `${ref.ns}/` : ""}${ref.name}" в кластере ${ref.ctx}?${
      kind === "Pod"
        ? " Pod удаляется напрямую, PodDisruptionBudget не учитывается. Controller может создать замену."
        : " Действие необратимо."
    }`,
    danger: true,
    items: storageItems,
    impact: supportsDeleteImpact(ref) ? (signal) => scanDeleteImpact([ref], signal) : undefined,
    run: async () => {
      await api.delete(ref.ctx, ref.gvp, ref.name, ref.ns, ref.uid!);
      toast("ok", `Delete выполнен: ${ref.name}`);
    },
  });
}

export async function confirmPodEviction(ref: ObjRef) {
  try {
    if (!ref.uid) ref = { ...ref, uid: (await api.get(ref.ctx, ref.gvp, ref.name, ref.ns)).metadata.uid };
    if (!ref.uid) throw new Error("У Pod нет UID. Обновите ресурс перед evict.");
  } catch (error) { toast("err", "Не удалось подготовить evict", String(error)); return; }
  if (!ref.ns) {
    toast("err", "Evict не выполнен", "У Pod не указан namespace.");
    return;
  }
  useDialogs.getState().setConfirm({
    title: "Evict Pod",
    confirmLabel: "Evict",
    message: `Выполнить evict для pod "${ref.ns}/${ref.name}" в кластере ${ref.ctx}? Kubernetes учтёт его PodDisruptionBudget и период graceful termination. Controller может создать замену.`,
    danger: true,
    run: async () => {
      await api.evictPod(ref.ctx, ref.name, ref.ns!, ref.uid!);
      toast("ok", `Evict выполнен: ${ref.name}`);
    },
  });
}

async function currentNode(ref: ObjRef, expectedCordoned?: boolean): Promise<K8sObject> {
  const node = await api.get(ref.ctx, ref.gvp, ref.name, ref.ns);
  if (!node.metadata.uid) throw new Error("У Node нет UID. Обновите ресурс и повторите.");
  if (ref.uid && node.metadata.uid !== ref.uid) throw new Error("Нода была пересоздана. Откройте актуальный ресурс заново и повторите.");
  if (node.metadata.deletionTimestamp) throw new Error("Нода удаляется, изменить её здесь уже нельзя.");
  if (expectedCordoned !== undefined && !!node.spec?.unschedulable !== expectedCordoned) {
    throw new Error("Состояние планирования ноды изменилось. Обновите ресурс и повторите.");
  }
  return node;
}

export async function confirmNodeScheduling(ref: ObjRef, cordoned: boolean) {
  const request = ++nodePreparation;
  let uid: string;
  try {
    uid = (await currentNode(ref, cordoned)).metadata.uid!;
  } catch (error: any) {
    if (request === nodePreparation) toast("err", `Не удалось подготовить ${cordoned ? "uncordon" : "cordon"}`, error?.message ?? String(error));
    return;
  }
  if (request !== nodePreparation) return;
  const action = cordoned ? "uncordon" : "cordon";
  const label = cordoned ? "Uncordon" : "Cordon";
  useDialogs.getState().setConfirm({
    title: `${label} ${ref.name}`,
    confirmLabel: label,
    message: cordoned
      ? `Выполнить uncordon для node "${ref.name}" в кластере ${ref.ctx}? На неё снова можно будет планировать новые Pod.`
      : `Выполнить cordon для node "${ref.name}" в кластере ${ref.ctx}? Новые Pod не будут на неё планироваться, запущенные Pod продолжат работу.`,
    run: async () => {
      await currentNode({ ...ref, uid }, cordoned);
      await api.nodeAction(ref.ctx, action, ref.name, uid);
      toast("ok", `${label} выполнен: ${ref.name}`);
    },
  });
}

export async function openNodeDrain(ref: ObjRef) {
  const request = ++nodePreparation;
  try {
    const node = await currentNode(ref);
    if (request !== nodePreparation) return;
    useDialogs.getState().setDrain({ ctx: ref.ctx, node: ref.name, uid: node.metadata.uid });
  } catch (error: any) {
    if (request === nodePreparation) toast("err", "Не удалось подготовить drain", error?.message ?? String(error));
  }
}

export async function setNodesScheduling(targets: readonly { ref: ObjRef; cordoned: boolean }[]) {
  return settleLimited(targets, async ({ ref, cordoned }) => {
    const uid = (await currentNode(ref, cordoned)).metadata.uid!;
    await api.nodeAction(ref.ctx, cordoned ? "uncordon" : "cordon", ref.name, uid);
  });
}

export function openNodeDrainBatch(targets: DrainTarget[]) {
  const batch = useDrainBatch.getState();
  if (batch.running && !batch.same(targets)) {
    toast("err", "Другая очередь Drain ещё выполняется", "Дождитесь её окончания или остановите её, затем запустите новую.");
    useDialogs.getState().setDrainBatch(useDrainBatch.getState().rows.map((row) => row.target));
    return;
  }
  batch.prepare(targets);
  batch.seeResults();
  useDialogs.getState().setDrainBatch(targets);
}

function refOf(o: K8sObject, res: ResDef): ObjRef {
  return refOfBase(o, res, useApp.getState().active[0]);
}

async function fullResource(ref: ObjRef): Promise<K8sObject> {
  const document = await api.get(ref.ctx, ref.gvp, ref.name, ref.ns);
  return completeResourceDocument(document, ref.gvp);
}

const SCALABLE = new Set(["Deployment", "StatefulSet", "ReplicaSet"]);
const RESTARTABLE = new Set(["Deployment", "StatefulSet", "DaemonSet"]);

export function RowActions({
  obj,
  res,
  hidePodHeaderActions = false,
  limited = false,
}: {
  obj: K8sObject;
  res: ResDef;
  hidePodHeaderActions?: boolean;
  limited?: boolean;
}) {
  const ref = refOf(obj, res);
  const kind = res.gvp.kind;
  const d = useDialogs.getState();

  const openTab = (tab: string) => useApp.getState().openObject(ref, tab);

  if (limited) {
    return (
      <>
        <MenuItem icon={<Eye size={13} />} onClick={() => useApp.getState().openObject(ref)}>
          Подробнее
        </MenuItem>
        <MenuItem
          icon={<Copy size={13} />}
          onClick={async () => {
            try {
              await writeClipboardText(ref.name);
              toast("ok", "Имя скопировано", ref.name);
            } catch (error: any) {
              toast("err", "Не удалось скопировать имя", error?.message ?? String(error));
            }
          }}
        >
          Копировать имя
        </MenuItem>
      </>
    );
  }

  return (
    <>
      <MenuItem
        icon={<Eye size={13} />}
        onClick={() => {
          useApp.getState().closeObject(objSessionId(ref));
          navigate({ type: "detail", ref });
        }}
      >
        Подробнее
      </MenuItem>
      {kind === "CronJob" && (
        <>
          <MenuItem icon={<Zap size={13} />} onClick={() => confirmCronJobTrigger(ref)}>
            Trigger сейчас
          </MenuItem>
          <MenuItem
            icon={obj.spec?.suspend ? <Play size={13} /> : <Pause size={13} />}
            onClick={() => confirmCronJobSuspend(ref, !obj.spec?.suspend)}
          >
            {obj.spec?.suspend ? "Resume" : "Suspend"}
          </MenuItem>
          <MenuSep />
        </>
      )}
      {kind === "Job" && (
        <>
          <MenuItem icon={<RotateCw size={13} />} onClick={() => void confirmJobRerun(ref)}>
            Запустить заново
          </MenuItem>
          <MenuSep />
        </>
      )}
      <MenuItem icon={<Waypoints size={13} />} onClick={() => useApp.getState().openGraph(ref)}>
        Граф
      </MenuItem>
      <MenuItem
        icon={<Link2 size={13} />}
        onClick={async () => {
          try {
            const context = useApp.getState().contexts.find((candidate) => candidate.name === ref.ctx);
            if (!context) throw new Error("Context больше не доступен в Kaptan.");
            const link = await buildResourceDeepLink(ref, context);
            await writeClipboardText(link);
            toast("ok", "Ссылка на ресурс скопирована", `${kind} ${ref.ns ? `${ref.ns}/` : ""}${ref.name}`);
          } catch (error: any) {
            toast("err", "Не удалось скопировать ссылку", error?.message ?? String(error));
          }
        }}
      >
        Копировать ссылку на ресурс
      </MenuItem>
      <MenuItem
        icon={<Copy size={13} />}
        onClick={async () => {
          try {
            await writeClipboardText(ref.name);
            toast("ok", "Имя скопировано", ref.name);
          } catch (error: any) {
            toast("err", "Не удалось скопировать имя", error?.message ?? String(error));
          }
        }}
      >
        Копировать имя
      </MenuItem>
      <MenuItem icon={<FileCode2 size={13} />} onClick={() => openTab("yaml")}>
        Edit YAML
      </MenuItem>
      {(kind === "Pod" || RESTARTABLE.has(kind) || kind === "Job" || kind === "CronJob") && (
        <>
          {!(kind === "Pod" && hidePodHeaderActions) && (
            <MenuItem icon={<ScrollText size={13} />} onClick={() => openTab("logs")}>
              Logs
            </MenuItem>
          )}
          <MenuItem icon={<Columns2 size={13} />} onClick={() => useApp.getState().openLogsInDock(ref)}>
            Logs в нижней панели
          </MenuItem>
        </>
      )}
      {kind === "Pod" && (
        <MenuItem icon={<SquareTerminal size={13} />} onClick={() => useApp.getState().openShellInDock(ref, obj.spec?.containers?.[0]?.name)}>
          Shell
        </MenuItem>
      )}
      <MenuSep />
      {SCALABLE.has(kind) && (
        <MenuItem
          icon={<Scale3d size={13} />}
          onClick={() => d.setScale({ ref, current: obj.spec?.replicas ?? 0 })}
        >
          Scale…
        </MenuItem>
      )}
      {RESTARTABLE.has(kind) && (
        <MenuItem icon={<RefreshCw size={13} />} onClick={() => confirmRestart(ref, kind)}>
          Rollout restart
        </MenuItem>
      )}
      {kind === "Node" && <NodeActions obj={obj} objRef={ref} />}
      {(kind === "Pod" || kind === "Service") && (
        <MenuItem
          icon={<Cable size={13} />}
          disabled={kind === "Service" && !!serviceForwardUnavailable(obj)}
          onClick={() => {
            const ports = tcpForwardPorts(obj, kind);
            d.setPortForward({ ref, ports, kind: kind === "Pod" ? "pod" : "service" });
          }}
        >
          {kind === "Service" && serviceForwardUnavailable(obj) ? serviceForwardUnavailable(obj) : "Port forward…"}
        </MenuItem>
      )}
      <MenuSep />
      <MenuItem
        icon={<ClipboardCopy size={13} />}
        onClick={async () => {
          let complete = true;
          try {
            let document: K8sObject;
            try {
              document = await fullResource(ref);
            } catch {
              document = completeResourceDocument(obj, ref.gvp);
              complete = false;
            }
            await writeClipboardText(stringifyResource(document));
            toast(
              complete ? "ok" : "info",
              "YAML скопирован",
              complete
                ? `${kind} ${ref.ns ? `${ref.ns}/` : ""}${ref.name}`
                : "Не удалось получить актуальный объект — скопированы данные из списка.",
            );
          } catch (error: any) {
            toast("err", "Не удалось скопировать YAML", error?.message ?? String(error));
          }
        }}
      >
        Копировать YAML
      </MenuItem>
      <MenuItem
        icon={<CopyPlus size={13} />}
        onClick={async () => {
          try {
            const document = resourceCopyName(await fullResource(ref));
            useApp.getState().openCreateResource({
              ctx: ref.ctx,
              text: stringifyResource(document),
              source: `${kind} ${ref.ns ? `${ref.ns}/` : ""}${ref.name}`,
            });
          } catch (error: any) {
            toast("err", "Не удалось скопировать ресурс", error?.message ?? String(error));
          }
        }}
      >
        Копировать ресурс…
      </MenuItem>
      {!(kind === "Pod" && hidePodHeaderActions) && (
        <>
          <MenuSep />
          <MenuItem danger icon={<Trash2 size={13} />} onClick={() => confirmResourceDelete(ref, kind)}>
            Delete…
          </MenuItem>
        </>
      )}
    </>
  );
}

function NodeActions({ obj, objRef }: { obj: K8sObject; objRef: ObjRef }) {
  const cordoned = !!obj.spec?.unschedulable;
  const ref: ObjRef = { ...objRef, uid: obj.metadata.uid };
  return (
    <>
      <MenuItem
        icon={cordoned ? <Play size={13} /> : <Pause size={13} />}
        onClick={() => void confirmNodeScheduling(ref, cordoned)}
      >
        {cordoned ? "Uncordon" : "Cordon"}
      </MenuItem>
      <MenuItem icon={<Zap size={13} />} onClick={() => void openNodeDrain(ref)}>
        Drain…
      </MenuItem>
    </>
  );
}
