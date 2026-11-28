import { savePreference } from "../lib/preferences";
import { RecentLinks } from "../lib/recentLinks";
import { useEffect, useRef, useState } from "react";
import { ExternalLink, Link2, ShieldCheck } from "lucide-react";
import { isTauri } from "../lib/api";
import { clusterDeepLinkId, OPEN_RESOURCE_LINK_EVENT, parseResourceDeepLink, type ResourceDeepLink } from "../lib/deepLinks";
import { clusterLabel } from "../lib/format";
import { navigate, toast, useApp } from "../store/app";
import { Btn, Modal } from "../ui/prims";

const MAPPING_KEY = "kaptan.deepLinkClusterMappings";

function mappings(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(MAPPING_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function rememberMapping(clusterId: string, context: string) {
  const next = { ...mappings(), [clusterId]: context };
  savePreference(MAPPING_KEY, JSON.stringify(next));
}

export function DeepLinkHandler() {
  const contexts = useApp((state) => state.contexts);
  const aliases = useApp((state) => state.clusterAliases);
  const setActive = useApp((state) => state.setActive);
  const [pending, setPending] = useState<ResourceDeepLink | null>(null);
  const [resolving, setResolving] = useState(true);
  const queue = useRef<ResourceDeepLink[]>([]);
  const seenUrls = useRef(new RecentLinks());

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const accept = (urls: string[], deduplicate = true) => {
      if (disposed) return;
      for (const raw of urls) {
        if (deduplicate && !seenUrls.current.accept(raw)) continue;
        try {
          queue.current.push(parseResourceDeepLink(raw));
        } catch (error: any) {
          toast("err", "Не удалось открыть ссылку Kaptan", error?.message ?? String(error));
        }
      }
      setPending((current) => {
        if (current) return current;
        const next = queue.current.shift() ?? null;
        if (next) setResolving(true);
        return next;
      });
    };
    const acceptManual = (event: Event) => {
      const raw = (event as CustomEvent<unknown>).detail;
      if (typeof raw === "string") accept([raw], false);
    };
    window.addEventListener(OPEN_RESOURCE_LINK_EVENT, acceptManual);
    if (isTauri()) void import("@tauri-apps/plugin-deep-link").then(async ({ getCurrent, onOpenUrl }) => {
      const stop = await onOpenUrl(accept);
      if (disposed) stop();
      else unlisten = stop;
      const initial = await getCurrent();
      if (initial?.length) accept(initial);
    }).catch((error: any) => toast("err", "Deep links недоступны", error?.message));
    return () => {
      disposed = true;
      window.removeEventListener(OPEN_RESOURCE_LINK_EVENT, acceptManual);
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!pending || contexts.length === 0) return;
    let cancelled = false;
    void (async () => {
      const direct = await Promise.all(contexts.map(async (context) => ({ context, id: await clusterDeepLinkId(context) })));
      if (cancelled) return;
      const remembered = mappings()[pending.clusterId];
      const match = direct.find((candidate) => candidate.id === pending.clusterId)?.context
        ?? contexts.find((context) => context.name === remembered);
      if (!match) {
        setResolving(false);
        return;
      }
      open(pending, match.name);
    })();
    return () => { cancelled = true; };
  }, [pending, contexts]);

  const advance = () => {
    const next = queue.current.shift() ?? null;
    setResolving(!!next);
    setPending(next);
  };
  const open = (link: ResourceDeepLink, context: string) => {
    const active = useApp.getState().active;
    if (!active.includes(context)) setActive([...active, context]);
    navigate({ type: "detail", ref: { ...link.ref, ctx: context }, tab: link.tab });
    toast("ok", "Ресурс открыт из ссылки", `${link.ref.gvp.kind} ${link.ref.ns ? `${link.ref.ns}/` : ""}${link.ref.name}`);
    advance();
  };

  if (!pending || contexts.length === 0 || resolving) return null;
  return (
    <Modal open onClose={advance} title={<span className="flex items-center gap-2"><Link2 size={15} className="text-[var(--accent)]" />Выберите кластер для ссылки</span>} width={520}>
      <div className="mb-3 rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-3">
        <div className="flex items-start gap-2.5">
          <ExternalLink size={15} className="mt-0.5 shrink-0 text-[var(--accent)]" />
          <div className="min-w-0">
            <div className="text-[12.5px] font-semibold">{pending.ref.gvp.kind} · {pending.ref.ns ? `${pending.ref.ns}/` : ""}{pending.ref.name}</div>
            <div className="mt-1 text-[11px] text-[var(--text-3)]">Кластер из ссылки ещё не сопоставлен с локальным kubeconfig.</div>
          </div>
        </div>
      </div>
      <div className="mb-2 flex items-center gap-1.5 text-[11px] text-[var(--text-3)]"><ShieldCheck size={13} className="text-[var(--green)]" />Ссылка не содержит токен, Secret или YAML и не выполняет действий в кластере.</div>
      <div className="space-y-1.5">
        {contexts.map((context) => (
          <button
            key={context.name}
            onClick={() => {
              rememberMapping(pending.clusterId, context.name);
              open(pending, context.name);
            }}
            className="flex w-full items-center gap-3 rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] px-3 py-2.5 text-left hover:border-[var(--accent)] hover:bg-[var(--bg-hover)]"
          >
            <span className="flex h-7 w-7 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[12px] font-bold text-[var(--accent)]">{clusterLabel(aliases, context.name).slice(0, 1).toUpperCase()}</span>
            <span className="min-w-0 flex-1"><span className="block truncate text-[12.5px] font-medium">{clusterLabel(aliases, context.name)}</span><span className="block truncate text-[10.8px] text-[var(--text-3)]">{context.server}</span></span>
            <span className="text-[10.5px] text-[var(--text-3)]">Выбрать</span>
          </button>
        ))}
      </div>
      <div className="mt-3 flex justify-end"><Btn onClick={advance}>Отмена</Btn></div>
    </Modal>
  );
}
