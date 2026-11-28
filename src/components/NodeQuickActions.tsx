import { Pause, Play, Zap } from "lucide-react";
import { useState } from "react";
import type { K8sObject } from "../lib/api";
import type { ObjRef } from "../store/app";
import { IconBtn, Spinner } from "../ui/prims";
import { confirmNodeScheduling, openNodeDrain } from "./actions";

export function NodeQuickActions({ objRef, node, disabled }: { objRef: ObjRef; node: K8sObject | null; disabled: boolean }) {
  const [pending, setPending] = useState<"scheduling" | "drain" | null>(null);
  const cordoned = !!node?.spec?.unschedulable;
  const ref = { ...objRef, uid: node?.metadata.uid };
  const schedulingLabel = cordoned ? "Uncordon ноды" : "Cordon ноды";
  const prepare = async (action: "scheduling" | "drain") => {
    if (pending) return;
    setPending(action);
    try {
      if (action === "scheduling") await confirmNodeScheduling(ref, cordoned);
      else await openNodeDrain(ref);
    } finally { setPending(null); }
  };

  return (
    <div className="flex shrink-0 items-center gap-1">
      <IconBtn
        disabled={disabled || !!pending}
        title={schedulingLabel}
        onClick={() => void prepare("scheduling")}
      >
        {pending === "scheduling" ? <Spinner size={14} /> : cordoned ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
        <span className="sr-only">{schedulingLabel}</span>
      </IconBtn>
      <IconBtn disabled={disabled || !!pending} title="Drain ноды" onClick={() => void prepare("drain")}>
        {pending === "drain" ? <Spinner size={14} /> : <Zap size={14} aria-hidden="true" />}
        <span className="sr-only">Drain ноды</span>
      </IconBtn>
    </div>
  );
}
