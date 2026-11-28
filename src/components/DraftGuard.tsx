import { useEffect, useState } from "react";
import { isTauri } from "../lib/api";
import { hasDrafts, useDrafts } from "../store/drafts";
import { hasActivity, useActivity } from "../store/activity";
import { useApp, toast } from "../store/app";
import { Btn, Modal } from "../ui/prims";

export function DraftGuard() {
  const listOpen = useDrafts((s) => s.listOpen);
  const hide = () => { setClosing(false); useDrafts.getState().showList(false); };
  const drafts = useDrafts((s) => s.drafts);
  const pending = useActivity((s) => s.pending);
  const working = Object.keys(pending).length > 0;
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (hasDrafts() || hasActivity()) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", beforeUnload);
    let disposed = false, unlisten: (() => void) | undefined;
    if (isTauri()) void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const stop = await getCurrentWindow().onCloseRequested((event) => {
        if (hasDrafts() || hasActivity()) { event.preventDefault(); setClosing(true); }
      });
      if (disposed) stop(); else unlisten = stop;
    }).catch((error) => toast("err", "Не удалось включить защиту от закрытия окна", String(error)));
    return () => { disposed = true; unlisten?.(); window.removeEventListener("beforeunload", beforeUnload); };
  }, []);
  return <Modal open={closing || listOpen} onClose={hide} title={working && closing ? "Операции ещё выполняются" : "Несохранённые черновики YAML"} width={560} footer={<>
    <Btn onClick={hide}>Продолжить работу</Btn>
    {closing && <Btn variant="danger" onClick={() => {
      void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().destroy())
        .catch((error) => toast("err", "Не удалось закрыть окно", String(error)));
    }}>{working ? "Всё равно выйти" : "Удалить черновики и выйти"}</Btn>}
  </>}>
    {working && closing && <div className="mb-3 text-[12px] text-[var(--yellow)]">
      <p>Закрытие прервёт локальные операции. Запросы, уже принятые Kubernetes, могут завершиться. Нода, на которой шёл drain, останется в состоянии cordon — проверьте её перед повтором.</p>
      {[...new Set(Object.values(pending))].map((label) => <p key={label} className="mt-2">{label}</p>)}
    </div>}
    {!!Object.keys(drafts).length && <p className="mb-3 text-[12px]">Черновики хранятся в памяти, пока вы их не сохраните или не удалите. При выходе они будут потеряны.</p>}
    {Object.entries(drafts).map(([key, draft]) => <button key={key} className="block w-full truncate py-2 text-left text-[12px] hover:text-[var(--accent)]" onClick={() => {
      hide(); useApp.getState().openObject(draft.ref, "yaml");
    }}>{draft.ref.ctx} · {draft.ref.gvp.kind} · {draft.ref.ns ? `${draft.ref.ns}/` : ""}{draft.ref.name}</button>)}
  </Modal>;
}
