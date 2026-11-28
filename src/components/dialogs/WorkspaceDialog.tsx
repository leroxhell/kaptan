import { PanelsTopLeft, Save, Trash2 } from "lucide-react";
import { useState } from "react";
import { useApp } from "../../store/app";
import { Btn, inputCls, Modal } from "../../ui/prims";

export function WorkspaceDialog() {
  const open = useApp((s) => s.workspacesOpen);
  const setOpen = useApp((s) => s.setWorkspacesOpen);
  const workspaces = useApp((s) => s.savedWorkspaces);
  const saveWorkspace = useApp((s) => s.saveWorkspace);
  const applyWorkspace = useApp((s) => s.applyWorkspace);
  const deleteWorkspace = useApp((s) => s.deleteWorkspace);
  const activeCount = useApp((s) => s.active.length);
  const tabCount = useApp((s) => s.resourceTabs.length);
  const objectCount = useApp((s) => s.objs.length);
  const [name, setName] = useState("");

  if (!open) return null;
  return (
    <Modal
      open
      onClose={() => setOpen(false)}
      title={<span className="flex items-center gap-2"><PanelsTopLeft size={15} className="text-[var(--accent)]" />Сохранённые рабочие пространства</span>}
      width={620}
      tall
    >
      <p className="mb-3 text-[12px] leading-relaxed text-[var(--text-2)]">
        Сохраните набор кластеров, вкладок, фильтров, открытых карточек и размеров колонок. Терминалы и Logs намеренно не сохраняются: новая сессия не будет запускать команды или потоки без вашего действия.
      </p>
      <div className="mb-4 rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-3">
        <div className="mb-2 flex items-center justify-between gap-3">
          <div>
            <div className="text-[12.5px] font-semibold">Сохранить текущее рабочее пространство</div>
            <div className="mt-0.5 text-[10.8px] text-[var(--text-3)]">кластеров: {activeCount} · вкладок ресурсов: {tabCount} · карточек объектов: {objectCount}</div>
          </div>
          <Save size={15} className="text-[var(--accent)]" />
        </div>
        <div className="flex gap-2">
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && name.trim()) {
                saveWorkspace(name);
                setName("");
              }
            }}
            placeholder="Например: Production incident"
            className={inputCls}
          />
          <Btn variant="primary" disabled={!name.trim()} onClick={() => { saveWorkspace(name); setName(""); }}>Сохранить</Btn>
        </div>
      </div>
      <div className="mb-1.5 text-[11.5px] font-semibold text-[var(--text-2)]">Сохранённые</div>
      <div className="overflow-hidden rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)]">
        {workspaces.map((workspace) => (
          <div key={workspace.id} className="flex items-center gap-3 border-b border-[var(--border-subtle)] px-3 py-2.5 last:border-0">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]"><PanelsTopLeft size={15} /></span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] font-semibold">{workspace.name}</div>
              <div className="mt-0.5 truncate text-[10.8px] text-[var(--text-3)]">кластеров: {workspace.active.length} · вкладок: {workspace.resourceTabs?.length ?? 0} · карточек: {workspace.objects?.length ?? 0} · {new Date(workspace.savedAt).toLocaleString()}</div>
            </div>
            <Btn onClick={() => applyWorkspace(workspace.id)}>Открыть</Btn>
            <button title="Удалить рабочее пространство" aria-label="Удалить рабочее пространство" onClick={() => deleteWorkspace(workspace.id)} className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--red-soft)] hover:text-[var(--red)]"><Trash2 size={13} /></button>
          </div>
        ))}
        {workspaces.length === 0 && <div className="px-4 py-8 text-center text-[12px] text-[var(--text-3)]">Сохранённых рабочих пространств пока нет.</div>}
      </div>
    </Modal>
  );
}
