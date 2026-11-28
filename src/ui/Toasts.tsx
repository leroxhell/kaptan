import { CheckCircle2, Info, X, XCircle } from "lucide-react";
import { useApp } from "../store/app";

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  if (!toasts.length) return null;
  return (
    <div className="fixed bottom-10 right-4 z-[80] flex flex-col gap-2 w-[340px]">
      {toasts.map((t) => (
        <div
          key={t.id}
          className="fade-in flex items-start gap-2.5 rounded-lg bg-[var(--bg-raised)] hairline shadow-[var(--shadow)] px-3 py-2.5"
        >
          <span className="mt-[1px] shrink-0">
            {t.kind === "ok" && <CheckCircle2 size={15} className="text-[var(--green)]" />}
            {t.kind === "err" && <XCircle size={15} className="text-[var(--red)]" />}
            {t.kind === "info" && <Info size={15} className="text-[var(--blue)]" />}
          </span>
          <div className="flex-1 min-w-0">
            <div className="text-[12.5px] font-medium">{t.title}</div>
            {t.detail && <div className="text-[12px] text-[var(--text-2)] mt-0.5 break-words selectable">{t.detail}</div>}
          </div>
          <button className="text-[var(--text-3)] hover:text-[var(--text)] shrink-0" title="Закрыть" aria-label="Закрыть" onClick={() => dismiss(t.id)}>
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
