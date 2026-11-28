import { Cable, ExternalLink, Settings2, Square } from "lucide-react";
import { useState } from "react";
import { api } from "../../lib/api";
import { forgetPortForwardScheme, openPortForward, portForwardUrl, rememberPortForwardScheme, suggestedPortForwardScheme } from "../../lib/portForward";
import { toast, useApp, type ObjRef } from "../../store/app";
import { Spinner } from "../../ui/prims";
import { useDialogs } from "../actions";

export function PortForwardButton({ objRef, port, ports, kind = "pod" }: { objRef: ObjRef; port: number; ports: number[]; kind?: "pod" | "service" }) {
  const forward = useApp((s) =>
    s.portForwards.find(
      (f) => f.ctx === objRef.ctx && f.ns === objRef.ns && f.kind === kind && f.name === objRef.name && f.remote_port === port,
    ),
  );
  const [busy, setBusy] = useState(false);

  const start = async () => {
    if (!objRef.ns) return;
    setBusy(true);
    try {
      const result = await api.pfStart(objRef.ctx, { kind, name: objRef.name, ns: objRef.ns, remote_port: port });
      rememberPortForwardScheme(result.id, suggestedPortForwardScheme(port));
      const current = useApp.getState().portForwards;
      useApp.getState().setPortForwards([...current.filter((item) => item.id !== result.id), result]);
      toast("ok", `Port forward запущен: ${objRef.name}:${port}`, portForwardUrl(result));
    } catch (error: any) {
      toast("err", "Port forward не выполнен", error?.message ?? String(error));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    if (!forward) return;
    setBusy(true);
    try {
      await api.pfStop(forward.id);
      forgetPortForwardScheme(forward.id);
      const r = await api.pfList();
      useApp.getState().setPortForwards(r.portforwards);
    } catch (error: any) {
      toast("err", "Не удалось остановить port forward", error?.message ?? String(error));
    } finally {
      setBusy(false);
    }
  };

  const btn =
    "inline-flex h-[22px] shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] transition-colors disabled:opacity-50";

  if (forward) {
    const url = portForwardUrl(forward);
    return (
      <span className="inline-flex items-center gap-0.5">
        <button
          type="button"
          title={forward.last_error ? `Ошибка: ${forward.last_error}` : `Открыть ${url}`}
          onClick={() => void openPortForward(forward).catch((error) => toast("err", "Не удалось открыть адрес", String(error?.message ?? error)))}
          className={`${btn} mono ${forward.last_error ? "text-[var(--yellow)]" : "text-[var(--accent)]"} hover:bg-[var(--accent-soft)]`}
        >
          127.0.0.1:{forward.local_port}
          <ExternalLink size={11} />
        </button>
        <button
          type="button"
          title="Остановить port forward"
          aria-label={`Остановить port forward ${port}`}
          disabled={busy}
          onClick={() => void stop()}
          className={`${btn} text-[var(--text-3)] hover:bg-[var(--red-soft)] hover:text-[var(--red)]`}
        >
          {busy ? <Spinner size={10} /> : <Square size={10} />}
        </button>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-0.5">
      <button
        type="button"
        title={`Port forward ${port} на свободный локальный порт`}
        disabled={busy || !objRef.ns}
        onClick={() => void start()}
        className={`${btn} border border-[var(--border)] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]`}
      >
        {busy ? <Spinner size={10} /> : <Cable size={11} />}
        Forward
      </button>
      <button
        type="button"
        title="Port forward с выбором локального порта…"
        aria-label={`Настроить port forward ${port}`}
        onClick={() => useDialogs.getState().setPortForward({ ref: objRef, ports: [port, ...ports.filter((p) => p !== port)], kind })}
        className={`${btn} text-[var(--text-3)] hover:text-[var(--text)]`}
      >
        <Settings2 size={11} />
      </button>
    </span>
  );
}
