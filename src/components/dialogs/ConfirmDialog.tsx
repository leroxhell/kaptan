import { useEffect, useState } from "react";
import { toast } from "../../store/app";
import { Btn, Modal, Spinner } from "../../ui/prims";
import { useDialogs } from "../actions";
import type { DeleteImpact, ImpactTone } from "../../lib/deleteImpact";

type ImpactState = { status: "loading" } | { status: "done"; impact: DeleteImpact } | { status: "error"; message: string };

const TONE: Record<ImpactTone, string> = { danger: "var(--red)", warn: "var(--yellow)", info: "var(--text-3)" };

export function ConfirmDialog() {
  const confirm = useDialogs((s) => s.confirm);
  const setConfirm = useDialogs((s) => s.setConfirm);
  const [busy, setBusy] = useState(false);
  const [impact, setImpact] = useState<ImpactState | null>(null);

  useEffect(() => {
    if (!confirm?.impact) { setImpact(null); return; }
    const controller = new AbortController();
    setImpact({ status: "loading" });
    confirm.impact(controller.signal).then(
      (result) => { if (!controller.signal.aborted) setImpact({ status: "done", impact: result }); },
      (error) => { if (!controller.signal.aborted) setImpact({ status: "error", message: error instanceof Error ? error.message : String(error) }); },
    );
    return () => controller.abort();
  }, [confirm]);

  if (!confirm) return null;
  const checking = impact?.status === "loading";
  const close = () => setConfirm(undefined);
  return (
    <Modal
      open
      onClose={close}
      title={confirm.title}
      footer={
        <>
          {busy ? (
            <Btn onClick={close} title="Скрыть окно: действие продолжится, результат придёт уведомлением">Свернуть</Btn>
          ) : (
            <Btn disabled={busy} onClick={close}>{confirm.cancelLabel ?? "Отмена"}</Btn>
          )}
          <Btn
            variant={confirm.danger ? "danger" : "primary"}
            disabled={busy || checking}
            onClick={async () => {
              setBusy(true);
              try {
                await confirm.run();
                setConfirm(undefined);
              } catch (e: any) {
                toast("err", "Действие не выполнено", e.message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? <Spinner size={11} /> : null}
            {confirm.confirmLabel ?? "Подтвердить"}
          </Btn>
        </>
      }
    >
      <p className="text-[12.5px] text-[var(--text-2)] leading-relaxed">{confirm.message}</p>
      {confirm.items && confirm.items.length > 0 && (
        <div className="mt-3 max-h-52 overflow-y-auto rounded-md border border-[var(--panel-border)] bg-[var(--panel-bg)] divide-y divide-[var(--border-subtle)]">
          {confirm.items.map((name, i) => (
            <div key={i} className="px-2.5 py-1 text-[12px] text-[var(--text-2)] mono whitespace-pre-wrap break-words" title={name}>
              {name}
            </div>
          ))}
        </div>
      )}
      {impact && <ImpactSection state={impact} />}
    </Modal>
  );
}

function ImpactSection({ state }: { state: ImpactState }) {
  return (
    <section aria-label="Что затронет удаление" className="mt-3">
      <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-3)]">Что затронет удаление</div>
      {state.status === "loading" && (
        <div className="flex items-center gap-2 text-[12px] text-[var(--text-2)]"><Spinner size={12} />Проверяю зависимости…</div>
      )}
      {state.status === "error" && (
        <p role="alert" className="text-[12px] text-[var(--yellow)]">Не удалось проверить зависимости: {state.message}. Удаление по-прежнему возможно.</p>
      )}
      {state.status === "done" && (
        <>
          {state.impact.lines.length > 0 ? (
            <ul className="max-h-60 overflow-y-auto rounded-md border border-[var(--panel-border)] bg-[var(--panel-bg)] divide-y divide-[var(--border-subtle)]">
              {state.impact.lines.map((line, i) => (
                <li key={i} className="flex gap-2 px-2.5 py-1.5 text-[12px] text-[var(--text-2)] break-words">
                  <span aria-hidden className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: TONE[line.tone] }} />
                  <span>{line.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12px] text-[var(--text-3)]">Зависимостей среди проверенных ресурсов не найдено. Это не гарантия: CRD и обращения из кода приложения не проверяются.</p>
          )}
          {state.impact.unchecked.length > 0 && (
            <div role="alert" className="mt-2 rounded-md bg-[var(--yellow-soft)] p-2 text-[12px] text-[var(--yellow)]">
              <b>Проверка неполная.</b> Не удалось прочитать:
              {state.impact.unchecked.map((u) => <div key={u} className="mt-0.5 break-words">{u}</div>)}
            </div>
          )}
        </>
      )}
    </section>
  );
}
