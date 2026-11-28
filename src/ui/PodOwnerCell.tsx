import type { K8sObject } from "../lib/api";
import { ownerGvp, podOwner } from "../lib/podOwner";
import { useApp } from "../store/app";

export function PodOwnerCell({ pod }: { pod: K8sObject }) {
  const owner = podOwner(pod);
  if (!owner) return <span className="text-[var(--text-3)]">—</span>;
  const gvp = ownerGvp(owner.kind);
  const title = `${owner.kind} ${owner.name}${owner.via ? ` · через ${owner.via.kind} ${owner.via.name}` : ""}`;
  const label = (
    <>
      <span className="shrink-0 text-[10.5px] text-[var(--text-3)]">{owner.kind}</span>
      <span className="truncate">{owner.name}</span>
    </>
  );
  if (!gvp) return <span className="flex min-w-0 items-baseline gap-1.5 text-[var(--text-2)]" title={title}>{label}</span>;
  return (
    <button
      type="button"
      title={`Открыть ${title}`}
      className="flex min-w-0 max-w-full items-baseline gap-1.5 text-left text-[var(--text-2)] hover:text-[var(--accent)] hover:underline"
      onClick={(event) => {
        event.stopPropagation();
        const ctx = (pod as { __ctx?: string }).__ctx;
        if (!ctx) return;
        useApp.getState().openObject({ ctx, gvp, name: owner.name, ns: gvp.namespaced ? pod.metadata.namespace : undefined });
      }}
    >
      {label}
    </button>
  );
}
