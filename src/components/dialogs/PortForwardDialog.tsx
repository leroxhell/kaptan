import { BookmarkPlus, CheckCircle2, Copy, ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { writeClipboardText } from "../../lib/clipboard";
import { api, type PortForward } from "../../lib/api";
import {
  openPortForward,
  portForwardUrl,
  rememberPortForwardScheme,
  suggestedPortForwardScheme,
  type PortForwardScheme,
} from "../../lib/portForward";
import { toast, useApp } from "../../store/app";
import { Btn, Field, inputCls, Modal } from "../../ui/prims";
import { useDialogs } from "../actions";

export function PortForwardDialog() {
  const pf = useDialogs((s) => s.portForward);
  const setPf = useDialogs((s) => s.setPortForward);
  const [remote, setRemote] = useState<number>(80);
  const [local, setLocal] = useState<string>("");
  const [scheme, setScheme] = useState<PortForwardScheme>("http");
  const [started, setStarted] = useState<PortForward | null>(null);
  const [busy, setBusy] = useState(false);
  const [remember, setRemember] = useState(false);

  useEffect(() => {
    if (pf) {
      const firstPort = pf.ports[0] ?? 80;
      setRemote(firstPort);
      setLocal("");
      setScheme(suggestedPortForwardScheme(firstPort));
      setStarted(null);
      setBusy(false);
      setRemember(false);
    }
  }, [pf]);

  if (!pf) return null;

  const localPort = local.trim() ? Number(local) : undefined;
  const portsValid =
    Number.isInteger(remote) &&
    remote >= 1 &&
    remote <= 65535 &&
    (localPort === undefined || (Number.isInteger(localPort) && localPort >= 1 && localPort <= 65535));

  const chooseRemote = (port: number) => {
    setRemote(port);
    setScheme(suggestedPortForwardScheme(port));
  };

  const startForward = async (openAfterStart: boolean) => {
    if (!portsValid) return;
    setBusy(true);
    try {
      const result = await api.pfStart(pf.ref.ctx, {
        kind: pf.kind,
        name: pf.ref.name,
        ns: pf.ref.ns!,
        remote_port: remote,
        local_port: localPort,
      });
      rememberPortForwardScheme(result.id, scheme);
      const current = useApp.getState().portForwards;
      useApp.getState().setPortForwards([...current.filter((item) => item.id !== result.id), result]);
      setStarted(result);
      if (remember) {
        useApp.getState().savePortForwardProfile({
          name: `${pf.kind === "service" ? "Service" : "Pod"} ${pf.ref.ns}/${pf.ref.name} :${remote}`,
          ctx: pf.ref.ctx,
          ns: pf.ref.ns!,
          kind: pf.kind,
          resource: pf.ref.name,
          remotePort: remote,
          localPort,
          scheme,
        });
      }
      toast("ok", `Port forward запущен: ${pf.ref.name}`, portForwardUrl(result, scheme));
      if (openAfterStart) {
        try {
          await openPortForward(result, scheme);
        } catch (error: any) {
          toast("err", "Не удалось открыть браузер", error?.message);
        }
      }
      void api.pfList().then((list) => useApp.getState().setPortForwards(list.portforwards)).catch(() => undefined);
    } catch (error: any) {
      toast("err", "Port forward не выполнен", error?.message);
    } finally {
      setBusy(false);
    }
  };

  const copyStartedUrl = async () => {
    if (!started) return;
    const url = portForwardUrl(started, scheme);
    try {
      await writeClipboardText(url);
      toast("ok", "URL скопирован", url);
    } catch (error: any) {
      toast("err", "Не удалось скопировать URL", error?.message);
    }
  };

  return (
    <Modal
      open
      onClose={() => setPf(undefined)}
      title={`Port forward ${pf.ref.name}`}
      width={440}
      footer={
        started ? (
          <>
            <Btn onClick={copyStartedUrl}>
              <Copy size={13} /> Копировать URL
            </Btn>
            <Btn onClick={() => setPf(undefined)}>Готово</Btn>
            <Btn
              variant="primary"
              onClick={() => void openPortForward(started, scheme).catch((error: any) => toast("err", "Не удалось открыть браузер", error?.message))}
            >
              <ExternalLink size={13} /> Открыть в браузере
            </Btn>
          </>
        ) : (
          <>
            <Btn onClick={() => setPf(undefined)}>Отмена</Btn>
            <Btn disabled={busy || !portsValid} onClick={() => void startForward(false)}>
              Запустить
            </Btn>
            <Btn variant="primary" disabled={busy || !portsValid} onClick={() => void startForward(true)}>
              <ExternalLink size={13} /> Запустить и открыть
            </Btn>
          </>
        )
      }
    >
      {started ? (
        <div className="py-1">
          <div className="flex items-start gap-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--green-soft)] text-[var(--green)]">
              <CheckCircle2 size={18} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold">Port forward активен</div>
              <div className="mt-0.5 text-[12px] text-[var(--text-3)]">
                {pf.ref.ns}/{pf.ref.name}:{started.remote_port}
              </div>
            </div>
          </div>

          <button
            className="mt-4 flex w-full items-center gap-2 rounded-lg bg-[var(--accent-soft)] px-3 py-2.5 text-left text-[var(--accent)] hairline hover:brightness-110"
            onClick={() => void openPortForward(started, scheme).catch((error: any) => toast("err", "Не удалось открыть браузер", error?.message))}
            title="Открыть в браузере"
          >
            <span className="mono flex-1 truncate text-[12.5px] font-medium">{portForwardUrl(started, scheme)}</span>
            <ExternalLink size={14} className="shrink-0" />
          </button>
          <p className="mt-2 text-[11.5px] leading-relaxed text-[var(--text-3)]">
            Port forward работает, пока запущен Kaptan. Приложения без веб-интерфейса подключайте к <span className="mono">127.0.0.1:{started.local_port}</span>.
          </p>
        </div>
      ) : (
        <>
          <Field label="Порт в кластере">
            {pf.ports.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 mb-1">
                {pf.ports.map((p) => (
                  <button
                    key={p}
                    onClick={() => chooseRemote(p)}
                    className={`rounded-md px-2 text-[12px] font-medium hairline ${remote === p ? "bg-[var(--accent)] text-white" : "bg-[var(--bg-raised)] hover:bg-[var(--bg-hover)]"}`}
                    style={{ height: 26 }}
                  >
                    {p}
                  </button>
                ))}
              </div>
            ) : null}
            <input
              type="number"
              min={1}
              max={65535}
              className={inputCls}
              value={remote}
              onChange={(e) => chooseRemote(Number(e.target.value))}
            />
          </Field>
          <Field label="Локальный порт (пусто — назначается автоматически)" htmlFor="pf-local-port">
            <input
              id="pf-local-port"
              type="number"
              min={1}
              max={65535}
              className={inputCls}
              placeholder="авто"
              value={local}
              onChange={(e) => setLocal(e.target.value)}
            />
          </Field>
          <Field label="Протокол в браузере">
            <div className="flex gap-1 rounded-[10px] bg-[var(--panel-bg)] p-1 hairline">
              {(["http", "https"] as PortForwardScheme[]).map((value) => (
                <button
                  key={value}
                  onClick={() => setScheme(value)}
                  className={`h-7 flex-1 rounded-md text-[12px] font-medium uppercase transition-colors ${scheme === value ? "bg-[var(--bg-content)] text-[var(--accent)] shadow-sm" : "text-[var(--text-3)] hover:text-[var(--text-2)]"}`}
                >
                  {value}
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-[11px] text-[var(--text-3)]">Влияет только на ссылку, которая открывается в браузере; сам port forward в Kubernetes не меняется.</p>
          </Field>
          <label className="flex cursor-pointer items-start gap-2 rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] px-3 py-2.5">
            <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} className="mt-0.5 accent-[var(--accent)]" />
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-[12px] font-medium"><BookmarkPlus size={13} />Сохранить как профиль</span>
              <span className="mt-0.5 block text-[10.8px] leading-relaxed text-[var(--text-3)]">Позволит восстановить этот port forward одним нажатием после перезапуска приложения. Самостоятельно при запуске он не подключается.</span>
            </span>
          </label>
        </>
      )}
    </Modal>
  );
}
