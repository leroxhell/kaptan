import { clsx } from "clsx";
import { useQueryClient } from "@tanstack/react-query";
import { isBuiltinApiGroup } from "../lib/apiGroups";
import {
  Boxes, Check, ChevronDown, ChevronLeft, ChevronRight, Database, FolderKey,
  FileUp, Globe, Layers, Moon, Pencil, Plus, Search, Settings, ShieldCheck, Ship,
  Sparkles, Star, Sun, RefreshCw, Trash2, Upload, X, PanelsTopLeft,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { api, type ResourceInfo } from "../lib/api";
import { CLUSTER_COLORS, clusterColor, clusterLabel, colorHash } from "../lib/format";
import { prewarmContext } from "../data/queries";
import { NAV, RES } from "../data/registry";
import { navigate, toast, useApp, type View } from "../store/app";
import { Btn, Dropdown, Field, IconBtn, inputCls, MenuItem, MenuSep, Modal, noAutoText } from "../ui/prims";
import { isTauri } from "../lib/api";
import { isMacOS, kbd } from "../lib/platform";
import { KubernetesIcon } from "../ui/KubernetesIcon";
import { useDialogs } from "./actions";
import { LATEST_RELEASE_NOTES } from "../lib/releaseNotes";

const GROUP_ICONS: Record<string, React.ReactNode> = {
  cluster: <Globe size={13} />,
  helm: <Ship size={13} />,
  workloads: <Boxes size={13} />,
  network: <Layers size={13} />,
  storage: <Database size={13} />,
  config: <FolderKey size={13} />,
  access: <FolderKey size={13} />,
};

function viewKey(v: View): string {
  if (v.type === "list") return v.res;
  if (v.type === "overview") return "overview";
  if (v.type === "problems") return "problems";
  if (v.type === "rollouts") return "rollouts";
  if (v.type === "helm" || v.type === "helm-detail") return "helm";
  return "";
}

export function Sidebar() {
  const view = useApp((s) => s.view);
  const favorites = useApp((s) => s.favorites);
  const discovery = useApp((s) => s.discovery);
  const activeCtxs = useApp((s) => s.active);
  const active = viewKey(view);
  const [q, setQ] = useState("");

  const results = useMemo(() => {
    const query = q.trim().toLowerCase();
    if (!query) return null;
    const out: { key: string; title: string; group: string; rank: number }[] = [];
    const seen = new Set<string>();
    const push = (key: string, title: string, group: string, extra = "") => {
      if (seen.has(key)) return;
      const name = title.toLowerCase();
      const rank = name.startsWith(query)
        ? 0
        : name.includes(query)
          ? 1
          : `${group} ${extra}`.toLowerCase().includes(query)
            ? 2
            : -1;
      if (rank < 0) return;
      seen.add(key);
      out.push({ key, title, group, rank });
    };
    for (const g of NAV) {
      for (const it of g.items) {
        const r = RES[it.key];
        push(it.key, it.title, g.title, r ? `${r.gvp.kind} ${r.gvp.plural} ${it.key}` : "");
      }
    }
    const builtin = new Set(Object.values(RES).map((r) => `${r.gvp.group}/${r.gvp.plural}`));
    for (const ctx of activeCtxs) {
      for (const r of discovery[ctx] ?? []) {
        if (builtin.has(`${r.group}/${r.plural}`) || !r.verbs.includes("list")) continue;
        push(
          `crd:${r.group}/${r.version}/${r.plural}/${r.kind}/${r.namespaced}`,
          r.kind,
          r.group || "core",
          r.plural,
        );
      }
    }
    return out.sort((a, b) => a.rank - b.rank || a.title.localeCompare(b.title)).slice(0, 50);
  }, [q, discovery, activeCtxs]);

  return (
    <aside className="flex h-full w-[var(--sidebar-width)] shrink-0 flex-col bg-[var(--bg-sidebar)] border-r border-[var(--border-subtle)]">
      <TitleRow />
      <ClusterSwitcher />
      <div className="px-2.5 pb-2 shrink-0">
        <div className="relative">
          <Search size={12.5} className="absolute left-2 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
          <input
            {...noAutoText}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setQ("")}
            placeholder="Найти тип ресурса…"
            className="h-7 w-full rounded-md bg-[var(--bg-raised)] hairline pl-7 pr-6 text-[12.5px] placeholder:text-[var(--text-3)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]"
          />
          {q && (
            <button
              aria-label="Очистить"
              onClick={() => setQ("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-3)] hover:text-[var(--text)]"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>
      <nav className="flex-1 overflow-y-auto px-2.5 pb-3">
        {results ? (
          <div className="flex flex-col gap-px pt-1">
            {results.map((r) => (
              <button
                key={r.key}
                title={`${r.title} · ${r.group}`}
                onClick={() => {
                  go(r.key);
                  setQ("");
                }}
                className={clsx(
                  "flex items-center gap-2 rounded-md px-2 h-[27px] text-[12.5px] transition-colors",
                  active === r.key
                    ? "bg-[var(--bg-active)] text-[var(--text)] font-medium"
                    : "text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
                )}
              >
                <span className="flex-1 truncate text-left">{r.title}</span>
                <span
                  title={r.group}
                  className="text-[10.5px] text-[var(--text-3)] truncate max-w-[90px]"
                >
                  {r.group}
                </span>
              </button>
            ))}
            {results.length === 0 && (
              <div className="px-2 py-6 text-center text-[12px] text-[var(--text-3)]">Ничего не найдено по запросу «{q}»</div>
            )}
          </div>
        ) : (
          <>
            {favorites.length > 0 && (
              <Group title="Избранное" icon={<Star size={13} />}>
                {favorites
                  .filter((k) => RES[k] || ["helm", "overview", "problems", "rollouts"].includes(k))
                  .map((k, i) => (
                    <Item
                      key={k}
                      active={active === k}
                      label={RES[k]?.title ?? (k === "helm" ? "Releases" : k === "problems" ? "Problems" : k === "rollouts" ? "Rollouts" : "Overview")}
                      shortcut={i < 9 ? kbd(`${i + 1}`) : undefined}
                      onClick={() => go(k)}
                      onDoubleClick={RES[k] ? () => pinResourceTab(k) : undefined}
                    />
                  ))}
              </Group>
            )}
            {NAV.map((g) => (
              <Group key={g.title} title={g.title} icon={GROUP_ICONS[g.icon]}>
                {g.items.map((it) => (
                  <Item
                    key={it.key}
                    active={active === it.key}
                    label={it.title}
                    onClick={() => go(it.key)}
                      onDoubleClick={!['overview', 'problems', 'rollouts', 'helm'].includes(it.key) ? () => pinResourceTab(it.key) : undefined}
                  />
                ))}
              </Group>
            ))}
            <CrdGroups activeKey={active} />
          </>
        )}
      </nav>
      <BottomBar />
    </aside>
  );
}

export function go(key: string) {
  if (key === "overview") navigate({ type: "overview" });
  else if (key === "problems") navigate({ type: "problems" });
  else if (key === "rollouts") navigate({ type: "rollouts" });
  else if (key === "helm") navigate({ type: "helm" });
  else navigate({ type: "list", res: key });
}

function pinResourceTab(key: string) {
  if (!["overview", "problems", "rollouts", "helm"].includes(key)) useApp.getState().pinResourceTab(key);
}

function TitleRow() {
  const back = useApp((s) => s.back);
  const forward = useApp((s) => s.forward);
  const historyIdx = useApp((s) => s.historyIdx);
  const historyLen = useApp((s) => s.history.length);
  return (
    <div
      data-tauri-drag-region
      className={clsx(
        "flex items-center justify-end gap-0.5 px-2 shrink-0",
        isTauri() && isMacOS ? "h-[44px] pt-1" : "h-[40px]",
      )}
    >
      <IconBtn title="Назад" onClick={back} disabled={historyIdx <= 0} className="h-6 w-6">
        <ChevronLeft size={15} />
      </IconBtn>
      <IconBtn title="Вперёд" onClick={forward} disabled={historyIdx >= historyLen - 1} className="h-6 w-6">
        <ChevronRight size={15} />
      </IconBtn>
    </div>
  );
}

function ClusterSwitcher() {
  const contexts = useApp((s) => s.contexts);
  const activeCtxs = useApp((s) => s.active);
  const setActive = useApp((s) => s.setActive);
  const clusterInfo = useApp((s) => s.clusterInfo);
  const aliases = useApp((s) => s.clusterAliases);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);

  const single = activeCtxs.length === 1 ? activeCtxs[0] : null;
  const label = single
    ? clusterLabel(aliases, single)
    : activeCtxs.length === 0
      ? "Нет кластера"
      : `Context: ${activeCtxs.length}`;
  const color = single ? clusterColor(aliases, single) : colorHash(activeCtxs.join(","));

  return (
    <div className="px-2.5 pb-2 shrink-0">
      <button
        ref={ref}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 rounded-lg px-2 h-9 hover:bg-[var(--bg-hover)] transition-colors"
      >
        <span
          className="flex shrink-0 items-center justify-center rounded-md text-[10px] font-bold text-white"
          style={{ background: color, width: 22, height: 22 }}
        >
          {label.slice(0, 1).toUpperCase()}
        </span>
        <span className="flex-1 truncate text-left font-semibold text-[13px]">{label}</span>
        <ChevronDown size={13} className="text-[var(--text-3)] shrink-0" />
      </button>

      <Dropdown open={open} onClose={() => setOpen(false)} anchor={ref} width={300}>
        <div className="px-3 pt-1.5 pb-1 text-[11.5px] font-semibold text-[var(--text-2)]">
          Contexts
        </div>
        {contexts.map((c) => {
          const on = activeCtxs.includes(c.name);
          const info = clusterInfo[c.name];
          const aliased = !!aliases[c.name]?.name;
          return (
            <div
              key={c.name}
              className="group flex w-full items-center gap-2 px-3 h-8 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              onMouseEnter={() => prewarmContext(c.name)}
              onClick={() => {
                setActive(on && activeCtxs.length > 1 ? activeCtxs.filter((a) => a !== c.name) : [c.name]);
                setOpen(false);
              }}
            >
              <span
                className="flex h-[18px] w-[18px] items-center justify-center rounded text-[9px] font-bold text-white shrink-0"
                style={{ background: clusterColor(aliases, c.name) }}
              >
                {clusterLabel(aliases, c.name).slice(0, 1).toUpperCase()}
              </span>
              <span className="flex-1 truncate text-[12.5px]" title={aliased ? c.name : undefined}>
                {clusterLabel(aliases, c.name)}
              </span>
              {c.source === "app" && (
                <span
                  className="rounded bg-[var(--accent-soft)] px-1 py-0.5 text-[9px] font-bold tracking-wide text-[var(--accent)]"
                  title="Хранится только в Kaptan"
                >
                  APP
                </span>
              )}
              {info?.ok === false && <span className="h-1.5 w-1.5 rounded-full bg-[var(--red)]" title={info.error} />}
              {info?.ok && <span className="h-1.5 w-1.5 rounded-full bg-[var(--green)]" />}
              <span
                role="button"
                title="Изменить имя и цвет"
                onClick={(e) => {
                  e.stopPropagation();
                  setEditing(c.name);
                }}
                className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-3)] opacity-0 group-hover:opacity-100 hover:bg-[var(--bg-active)] hover:text-[var(--text)] cursor-pointer"
              >
                <Pencil size={11} />
              </span>
              {c.removable && (
                <span
                  role="button"
                  title="Удалить из Kaptan"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen(false);
                    useDialogs.getState().setConfirm({
                      title: "Удалить context из Kaptan",
                      confirmLabel: "Удалить",
                      danger: true,
                      message: `Удалить context "${c.name}" из Kaptan? Исходный файл kubeconfig и ~/.kube не изменятся.`,
                      run: async () => {
                        await api.deleteAppContext(c.name);
                        const fresh = await api.contexts();
                        const app = useApp.getState();
                        app.setContexts(fresh.contexts);
                        app.forgetContext(c.name);
                        toast("ok", "Context удалён", c.name);
                      },
                    });
                  }}
                  className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-3)] opacity-0 group-hover:opacity-100 hover:bg-[var(--red-soft)] hover:text-[var(--red)] cursor-pointer"
                >
                  <Trash2 size={11} />
                </span>
              )}
              <span
                role="checkbox"
                aria-checked={on}
                title="Показывать в мультикластерном режиме"
                onClick={(e) => {
                  e.stopPropagation();
                  setActive(on ? activeCtxs.filter((a) => a !== c.name) : [...activeCtxs, c.name]);
                }}
                className={clsx(
                  "flex h-4 w-4 items-center justify-center rounded border cursor-pointer shrink-0",
                  on ? "bg-[var(--accent)] border-[var(--accent)] text-white" : "border-[var(--border)] hover:border-[var(--text-3)]",
                )}
              >
                {on && <Check size={11} strokeWidth={3} />}
              </span>
            </div>
          );
        })}
        {contexts.length === 0 && <div className="px-3 py-2 text-[12px] text-[var(--text-3)]">Context не настроены</div>}
        <MenuSep />
        <MenuItem
          icon={<FileUp size={13} />}
          onClick={() => {
            setOpen(false);
            setImporting(true);
          }}
        >
          Добавить kubeconfig в Kaptan…
        </MenuItem>
      </Dropdown>

      {editing && <CustomizeClusterDialog ctx={editing} onClose={() => setEditing(null)} />}
      {importing && <ImportKubeconfigDialog onClose={() => setImporting(false)} />}
    </div>
  );
}

const MAX_KUBECONFIG_BYTES = 8 * 1024 * 1024;

function ImportKubeconfigDialog({ onClose }: { onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);

  const readFile = async (file?: File) => {
    if (!file) return;
    if (file.size > MAX_KUBECONFIG_BYTES) {
      toast("err", "Kubeconfig слишком большой", "Максимальный размер для импорта — 8 МБ.");
      return;
    }
    try {
      setText(await file.text());
      setFileName(file.name);
    } catch (error: any) {
      toast("err", "Не удалось прочитать kubeconfig", error?.message);
    }
  };

  const submit = async () => {
    if (!text.trim()) return;
    setBusy(true);
    try {
      const result = await api.importKubeconfig(text);
      const fresh = await api.contexts();
      useApp.getState().setContexts(fresh.contexts);
      toast(
        "ok",
        result.contexts.length === 1 ? "Context добавлен в Kaptan" : `Добавлено context в Kaptan: ${result.contexts.length}`,
        result.contexts.join(", "),
      );
      onClose();
    } catch (error: any) {
      toast("err", "Не удалось импортировать kubeconfig", error?.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      title="Добавить kubeconfig в Kaptan"
      width={680}
      tall
      footer={
        <>
          <Btn onClick={onClose} disabled={busy}>Отмена</Btn>
          <Btn variant="primary" onClick={submit} disabled={busy || !text.trim()}>
            {busy ? "Добавление…" : "Добавить context"}
          </Btn>
        </>
      }
    >
      <div className="mb-3 flex gap-2.5 rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)] p-3">
        <ShieldCheck size={17} className="mt-0.5 shrink-0 text-[var(--green)]" />
        <div className="text-[12px] leading-relaxed text-[var(--text-2)]">
          Kaptan хранит собственную копию только для этого приложения. <span className="mono">~/.kube</span> и выбранный файл не изменяются. Поддерживаются встроенные учётные данные и <span className="mono">exec/kubelogin</span>.
        </div>
      </div>

      <input
        ref={input}
        type="file"
        className="hidden"
        accept=".yaml,.yml,.conf,.config,text/yaml,application/yaml"
        onChange={(event) => {
          void readFile(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      <button
        type="button"
        onClick={() => input.current?.click()}
        onDragEnter={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragOver={(event) => event.preventDefault()}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void readFile(event.dataTransfer.files?.[0]);
        }}
        className={clsx(
          "mb-3 flex h-20 w-full items-center justify-center gap-2 rounded-lg border border-dashed text-[12.5px] transition-colors",
          dragging
            ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
            : "border-[var(--border)] text-[var(--text-2)] hover:border-[var(--text-3)] hover:bg-[var(--bg-hover)]",
        )}
      >
        <Upload size={15} />
        {fileName ? `Загружен: ${fileName}` : "Выберите kubeconfig или перетащите его сюда"}
      </button>

      <div className="mb-1.5 flex items-center justify-between">
        <label htmlFor="app-kubeconfig-yaml" className="text-[12px] font-medium text-[var(--text-2)]">Kubeconfig YAML</label>
        <span className="text-[10.5px] text-[var(--text-3)]">Можно вставить и отредактировать перед импортом</span>
      </div>
      <textarea
        id="app-kubeconfig-yaml"
        {...noAutoText}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setFileName("");
        }}
        spellCheck={false}
        placeholder={"apiVersion: v1\nkind: Config\nclusters:\n  …"}
        className="mono h-[260px] w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--bg-raised)] p-3 text-[12px] leading-[1.55] text-[var(--text)] outline-none focus:border-[var(--accent)] focus:ring-1 focus:ring-[var(--accent)]"
      />
      <p className="mt-2 text-[10.8px] leading-relaxed text-[var(--text-3)]">
        Имена context должны быть уникальными. Файлы сертификатов и token по абсолютным путям встраиваются в собственную копию; файлы по относительным путям нужно встроить до импорта.
      </p>
    </Modal>
  );
}

function CustomizeClusterDialog({ ctx, onClose }: { ctx: string; onClose: () => void }) {
  const aliases = useApp((s) => s.clusterAliases);
  const setClusterAlias = useApp((s) => s.setClusterAlias);
  const clearClusterAlias = useApp((s) => s.clearClusterAlias);
  const current = aliases[ctx] ?? {};
  const [name, setName] = useState(current.name ?? "");
  const [color, setColor] = useState<string | undefined>(current.color);

  return (
    <Modal
      open
      onClose={onClose}
      title="Настройка кластера"
      width={380}
      footer={
        <>
          <Btn
            onClick={() => {
              clearClusterAlias(ctx);
              onClose();
            }}
          >
            Сбросить
          </Btn>
          <div className="flex-1" />
          <Btn onClick={onClose}>Отмена</Btn>
          <Btn
            variant="primary"
            onClick={() => {
              setClusterAlias(ctx, { name, color });
              onClose();
            }}
          >
            Сохранить
          </Btn>
        </>
      }
    >
      <div className="flex items-center gap-2.5 mb-3">
        <span
          className="flex items-center justify-center rounded-lg text-[13px] font-bold text-white shrink-0"
          style={{ background: color ?? clusterColor(aliases, ctx), width: 34, height: 34 }}
        >
          {(name.trim() || ctx).slice(0, 1).toUpperCase()}
        </span>
        <div className="min-w-0">
          <div className="text-[12.5px] font-medium truncate">{name.trim() || ctx}</div>
          <div className="text-[11.5px] text-[var(--text-3)] truncate">context: {ctx}</div>
        </div>
      </div>
      <Field label="Отображаемое имя" htmlFor="cluster-display-name">
        <input
          id="cluster-display-name"
          {...noAutoText}
          autoFocus
          className={inputCls}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={ctx}
        />
      </Field>
      <div className="mb-1 text-[12px] font-medium text-[var(--text-2)]">Цвет</div>
      <div className="flex flex-wrap gap-1.5">
        <button
          onClick={() => setColor(undefined)}
          title="Автоматически" aria-label="Автоматический цвет"
          className={clsx(
            "flex h-6 w-6 items-center justify-center rounded-full hairline text-[9px] text-[var(--text-3)]",
            !color && "ring-2 ring-[var(--accent)]",
          )}
        >
          A
        </button>
        {CLUSTER_COLORS.map((c) => (
          <button
            key={c}
            onClick={() => setColor(c)}
            className={clsx("h-6 w-6 rounded-full", color === c && "ring-2 ring-offset-2 ring-offset-[var(--bg-content)] ring-[var(--text)]")}
            style={{ background: c }}
          />
        ))}
      </div>
    </Modal>
  );
}

function Group({ title, icon, children }: { title: string; icon?: React.ReactNode; children: React.ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="mb-1.5">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-1.5 h-[30px] text-[13.5px] font-semibold text-[var(--text)] hover:text-[var(--text)]"
      >
        <span className="[&>svg]:block text-[var(--text-2)]">{icon}</span>
        <span className="flex-1 text-left">{title}</span>
        <ChevronDown size={13} className={clsx("text-[var(--text-3)] transition-transform", !open && "-rotate-90")} />
      </button>
      {open && <div className="flex flex-col gap-px">{children}</div>}
    </div>
  );
}

function Item({
  label,
  active,
  onClick,
  onDoubleClick,
  shortcut,
  count,
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  onDoubleClick?: () => void;
  shortcut?: string;
  count?: number;
}) {
  return (
    <button
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      title={onDoubleClick ? `${label} · Двойной щелчок закрепит вкладку ресурса` : label}
      className={clsx(
        "flex items-center rounded-md pl-3.5 pr-2 min-h-[25px] py-1 text-[12px] transition-colors gap-2",
        active
          ? "bg-[var(--bg-active)] text-[var(--text)] font-medium"
          : "text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
      )}
    >
      <span className="min-w-0 flex-1 text-left leading-4 break-words">{label}</span>
      {count !== undefined && <span className="text-[10.5px] text-[var(--text-3)] tabular-nums">{count}</span>}
      {shortcut && <span className="shrink-0 text-[10px] text-[var(--text-3)]">{shortcut}</span>}
    </button>
  );
}

function CrdGroups({ activeKey }: { activeKey: string }) {
  const discovery = useApp((s) => s.discovery);
  const activeCtxs = useApp((s) => s.active);

  const groups = useMemo(() => {
    const builtin = new Set(
      Object.values(RES).map((r) => `${r.gvp.group}/${r.gvp.plural}`),
    );
    const byGroup = new Map<string, ResourceInfo[]>();
    for (const ctx of activeCtxs) {
      for (const r of discovery[ctx] ?? []) {
        if (isBuiltinApiGroup(r.group)) continue;
        if (builtin.has(`${r.group}/${r.plural}`)) continue;
        if (!r.verbs.includes("list")) continue;
        const arr = byGroup.get(r.group) ?? [];
        if (!arr.some((x) => x.plural === r.plural)) arr.push(r);
        byGroup.set(r.group, arr);
      }
    }
    return [...byGroup.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [discovery, activeCtxs]);

  if (!groups.length) return null;
  return (
    <Group title="Custom Resources" icon={<Plus size={13} />}>
      {groups.map(([group, resources]) => (
        <CrdGroup key={group} group={group} resources={resources} activeKey={activeKey} />
      ))}
    </Group>
  );
}

function CrdGroup({ group, resources, activeKey }: { group: string; resources: ResourceInfo[]; activeKey: string }) {
  const [open, setOpen] = useState(false);
  const hasActive = resources.some(
    (r) => activeKey === `crd:${r.group}/${r.version}/${r.plural}/${r.kind}/${r.namespaced}`,
  );
  return (
    <div>
      <button
        onClick={() => setOpen((o) => !o)}
        className={clsx(
          "flex w-full items-center rounded-md px-2 h-[26px] text-[12px] gap-1",
          hasActive ? "text-[var(--text)]" : "text-[var(--text-2)] hover:bg-[var(--bg-hover)]",
        )}
      >
        <ChevronRight size={11} className={clsx("shrink-0 transition-transform", (open || hasActive) && "rotate-90")} />
        <span className="truncate flex-1 text-left">{group}</span>
        <span className="text-[10.5px] text-[var(--text-3)] tabular-nums">{resources.length}</span>
      </button>
      {(open || hasActive) &&
        resources
          .slice()
          .sort((a, b) => a.kind.localeCompare(b.kind))
          .map((r) => {
            const key = `crd:${r.group}/${r.version}/${r.plural}/${r.kind}/${r.namespaced}`;
            return (
              <button
                key={r.plural}
                onClick={() => navigate({ type: "list", res: key })}
                onDoubleClick={() => pinResourceTab(key)}
                title="Двойной щелчок закрепит вкладку ресурса"
                className={clsx(
                  "flex w-full items-center rounded-md pl-6 pr-2 h-[25px] text-[12px]",
                  activeKey === key
                    ? "bg-[var(--bg-active)] text-[var(--text)] font-medium"
                    : "text-[var(--text-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
                )}
              >
                <span className="truncate">{r.kind}</span>
              </button>
            );
          })}
    </div>
  );
}

function BottomBar() {
  const theme = useApp((s) => s.theme);
  const themeMode = useApp((s) => s.themeMode);
  const setTheme = useApp((s) => s.setTheme);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  const setWhatsNewOpen = useApp((s) => s.setWhatsNewOpen);
  const setWorkspacesOpen = useApp((s) => s.setWorkspacesOpen);
  const queryClient = useQueryClient();
  const themeName = theme === "dark" ? "тёмная" : "светлая";

  return (
    <div className="flex items-center justify-between px-3 h-10 border-t border-[var(--border-subtle)] shrink-0">
      <div className="flex items-center gap-1.5 text-[var(--text-3)]">
        <KaptanMark size={15} />
        <span className="text-[11.5px] font-semibold tracking-wide">Kaptan</span>
      </div>
      <div className="flex items-center gap-0.5">
        <IconBtn title="Сохранённые рабочие пространства" onClick={() => setWorkspacesOpen(true)} className="h-6 w-6">
          <PanelsTopLeft size={13} />
        </IconBtn>
        <IconBtn
          title={`Что нового в ${LATEST_RELEASE_NOTES.version}`}
          onClick={() => setWhatsNewOpen(true)}
          className="h-6 w-6"
        >
          <Sparkles size={13} />
        </IconBtn>
        <IconBtn
          title={`Сменить тему · сейчас ${themeMode === "system" ? `системная (${themeName}) · после переключения тема станет фиксированной` : themeName}`}
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          className="h-6 w-6"
        >
          {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
        </IconBtn>
        <IconBtn title="Настройки" onClick={() => setSettingsOpen(true)} className="h-6 w-6">
          <Settings size={13} />
        </IconBtn>
        <IconBtn
          title="Обновить context"
          className="h-6 w-6"
          onClick={async () => {
            try {
              await queryClient.refetchQueries({ queryKey: ["contexts"] }, { throwOnError: true });
            } catch (error: any) {
              toast("err", "Не удалось обновить context", error?.message ?? String(error));
            }
          }}
        >
          <RefreshCw size={12} />
        </IconBtn>
      </div>
    </div>
  );
}

export function KaptanMark({ size = 16 }: { size?: number }) {
  return <KubernetesIcon size={size} />;
}
