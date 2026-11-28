import { clsx } from "clsx";
import { useQueries } from "@tanstack/react-query";
import { AlertTriangle, Boxes, Layers, Link2, LoaderCircle, Moon, Package, Plus, RefreshCw, Search, Server, SquareTerminal } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { NAV, RES } from "../data/registry";
import { prewarmContext } from "../data/queries";
import { frontOrNewTerminal, navigate, useApp } from "../store/app";
import { clusterLabel } from "../lib/format";
import { go } from "./Sidebar";
import { noAutoText } from "../ui/prims";
import { kbd } from "../lib/platform";
import { api, type SearchResource } from "../lib/api";
import { KubernetesIcon } from "../ui/KubernetesIcon";
import { inspectResourceLinkInput, requestResourceLinkOpen } from "../lib/deepLinks";
import { resourceSearch, type SearchField, type SearchMode } from "../lib/resourceSearch";
import { SearchHighlight } from "../ui/SearchHighlight";
import { RegexToggle } from "../ui/RegexToggle";
import { SearchScopeToggle } from "../ui/SearchScopeToggle";
import { rankCommands } from "../lib/commandSearch";
import { isBuiltinApiGroup } from "../lib/apiGroups";

interface Cmd {
  id: string;
  label: string;
  hint?: string;
  keywords?: string;
  hintFields?: string[];
  matches?: SearchField[];
  icon?: ReactNode;
  run: () => void;
}

export function CommandPalette() {
  const open = useApp((s) => s.paletteOpen);
  const setOpen = useApp((s) => s.setPaletteOpen);
  const contexts = useApp((s) => s.contexts);
  const setActive = useApp((s) => s.setActive);
  const active = useApp((s) => s.active);
  const theme = useApp((s) => s.theme);
  const setTheme = useApp((s) => s.setTheme);
  const discovery = useApp((s) => s.discovery);
  const aliases = useApp((s) => s.clusterAliases);
  const namespaces = useApp((s) => s.namespaces);
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [mode, setMode] = useState<SearchMode>("name");
  const [visibleCount, setVisibleCount] = useState(24);
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const normalizedQuery = query.trim();
  const search = useMemo(() => resourceSearch(normalizedQuery, regex, mode), [normalizedQuery, regex, mode]);
  const linkInput = useMemo(() => inspectResourceLinkInput(normalizedQuery), [normalizedQuery]);
  const minimumLength = regex ? 1 : 2;
  const objectSearchEnabled = open && !linkInput && !search.error && normalizedQuery.length >= minimumLength;
  const searchQueries = useQueries({
    queries: active.map((ctx) => ({
      queryKey: ["resource-search-index", ctx, namespaces],
      queryFn: () => api.searchIndex(ctx, namespaces),
      enabled: objectSearchEnabled,
      staleTime: 60_000,
      gcTime: 5 * 60_000,
      retry: false,
    })),
  });

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector("[data-modal-open]")) return;
      if (/^[1-9]$/.test(e.key) && e.target instanceof Element && e.target.closest("[data-dock], input, textarea, [contenteditable=true]")) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(!useApp.getState().paletteOpen);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        useApp.getState().setCreateOpen(true);
      } else if ((e.metaKey || e.ctrlKey) && /^[1-9]$/.test(e.key)) {
        const favs = useApp.getState().favorites;
        const k = favs[parseInt(e.key, 10) - 1];
        if (k) {
          e.preventDefault();
          go(k);
        }
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [setOpen]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setRegex(false);
      setIdx(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const cmds = useMemo<Cmd[]>(() => {
    const list: Cmd[] = [];
    list.push({ id: "overview", label: "Overview", hint: "Сводка по кластеру", icon: <Server size={14} />, run: () => navigate({ type: "overview" }) });
    list.push({ id: "problems", label: "Problems", hint: "Warning и проблемные ресурсы", icon: <AlertTriangle size={14} />, run: () => navigate({ type: "problems" }) });
    list.push({ id: "rollouts", label: "Rollouts", hint: "Deployment, StatefulSet и DaemonSet", icon: <RefreshCw size={14} />, run: () => navigate({ type: "rollouts" }) });
    list.push({ id: "helm", label: "Helm Releases", icon: <Package size={14} />, run: () => navigate({ type: "helm" }) });
    for (const group of NAV) {
      for (const item of group.items) {
        if (["overview", "problems", "rollouts", "helm"].includes(item.key)) continue;
        list.push({
          id: item.key,
          label: RES[item.key]?.title ?? item.title,
          hint: group.title,
          icon: <Boxes size={14} />,
          run: () => go(item.key),
        });
      }
    }
    const seen = new Set<string>();
    for (const ctx of active) {
      for (const r of discovery[ctx] ?? []) {
        const key = `crd:${r.group}/${r.version}/${r.plural}/${r.kind}/${r.namespaced}`;
        if (seen.has(key)) continue;
        if (isBuiltinApiGroup(r.group) || !r.verbs.includes("list")) continue;
        seen.add(key);
        list.push({
          id: key,
          label: r.kind,
          hint: r.group,
          icon: <Layers size={14} />,
          run: () => navigate({ type: "list", res: key }),
        });
      }
    }
    for (const c of contexts) {
      list.push({
        id: `ctx-${c.name}`,
        label: `Переключиться на ${clusterLabel(aliases, c.name)}`,
        keywords: `switch context cluster ${c.name}`,
        hint: "Кластер",
        icon: <Server size={14} />,
        run: () => setActive([c.name]),
      });
    }
    list.push({ id: "new", label: "Создать ресурс…", keywords: "create new apply resource yaml", hint: kbd("N"), icon: <Plus size={14} />, run: () => useApp.getState().setCreateOpen(true) });
    list.push({ id: "terminal", label: "Открыть терминал кластера", keywords: "terminal shell kubectl console", hint: "Ctrl+`", icon: <SquareTerminal size={14} />, run: () => frontOrNewTerminal() });
    list.push({ id: "theme", label: theme === "dark" ? "Включить светлую тему" : "Включить тёмную тему", keywords: "theme dark light тема", icon: <Moon size={14} />, run: () => setTheme(theme === "dark" ? "light" : "dark") });
    return list;
  }, [contexts, active, discovery, theme, setActive, setTheme, aliases]);

  const resourceMatches = useMemo(() => {
    if (!objectSearchEnabled) return [] as { c: Cmd; score: number }[];
    const selectedNamespaces = new Set(namespaces);
    const found: { c: Cmd; score: number }[] = [];
    active.forEach((ctx, index) => {
      const items = searchQueries[index]?.data?.items ?? [];
      for (const item of items) {
        if (selectedNamespaces.size && item.namespaced && !selectedNamespaces.has(item.namespace ?? "")) continue;
        const displayCluster = clusterLabel(aliases, ctx);
        const score = search.score(item, displayCluster);
        if (score === null) continue;
        found.push({
          score,
          c: { ...resourceCommand(ctx, item, displayCluster), matches: search.matches(item, displayCluster) },
        });
      }
    });
    return found.sort((a, b) => b.score - a.score || a.c.label.localeCompare(b.c.label) || a.c.id.localeCompare(b.c.id));
  }, [active, aliases, namespaces, objectSearchEnabled, searchQueries, search]);

  const filtered = useMemo<Cmd[]>(() => {
    if (linkInput) {
      if (!linkInput.link) return [];
      const { ref, tab } = linkInput.link;
      return [{
        id: "open-resource-link",
        label: `Открыть ${ref.gvp.kind} ${ref.name}`,
        hint: [ref.ns, tab].filter(Boolean).join(" · "),
        icon: <Link2 size={14} />,
        run: () => requestResourceLinkOpen(normalizedQuery),
      }];
    }
    if (!normalizedQuery) return cmds.slice(0, 14);
    const commands = regex ? [] : rankCommands(cmds, normalizedQuery);
    return [...commands, ...resourceMatches.slice(0, visibleCount).map((match) => match.c)];
  }, [cmds, normalizedQuery, resourceMatches, linkInput, visibleCount, regex]);
  const commandCount = linkInput || !normalizedQuery ? 0 : filtered.length - Math.min(resourceMatches.length, visibleCount);

  const objectSearchLoading = objectSearchEnabled && searchQueries.some((result) => result.isFetching);
  const failedSearches = searchQueries.filter((result) => result.isError);
  const completedSearches = searchQueries.filter((result) => !result.isFetching && (result.isSuccess || result.isError)).length;
  const unavailableKinds = searchQueries.reduce((count, result) => count + (result.data?.unavailable ?? 0), 0);
  const searchTruncated = searchQueries.some((result) => result.data?.truncated);

  useEffect(() => { setIdx(0); setVisibleCount(24); }, [query, regex, mode, open, active, namespaces]);
  useEffect(() => setIdx((i) => Math.min(i, Math.max(0, filtered.length - 1))), [filtered.length]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-result-index="${idx}"]`)?.scrollIntoView({ block: "nearest" });
  }, [idx]);

  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[75] flex items-start justify-center bg-black/45 pt-[14vh]" onMouseDown={() => setOpen(false)}>
      <div
        className="modal-in w-[600px] max-w-[calc(100vw-32px)] rounded-xl bg-[var(--bg-content)] hairline shadow-[var(--shadow)] overflow-hidden"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-3.5 h-11 border-b border-[var(--border-subtle)]">
          {objectSearchLoading ? <LoaderCircle size={14} className="animate-spin text-[var(--accent)]" /> : <Search size={14} className="text-[var(--text-3)]" />}
          <input
            {...noAutoText}
            ref={inputRef}
            value={query}
            aria-label="Поиск ресурсов"
            aria-invalid={!linkInput && !!search.error}
            aria-describedby={!linkInput && search.error ? "palette-regexp-error" : undefined}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setIdx((i) => Math.max(0, Math.min(filtered.length - 1, i + 1)));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setIdx((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter" && filtered[idx]) {
                filtered[idx].run();
                setOpen(false);
              } else if (e.key === "Escape") {
                setOpen(false);
              }
            }}
            placeholder="Поиск ресурсов или ссылка kaptan://…"
            className="min-w-0 flex-1 bg-transparent text-[13.5px] focus:outline-none placeholder:text-[var(--text-3)]"
          />
          <RegexToggle enabled={regex} onChange={setRegex} disabled={!!linkInput} help={mode === "name" ? "Regexp проверяет только имя ресурса." : "Regexp проверяет каждое поле отдельно: имя, тип, namespace, кластер, PV и Claim."} />
          <kbd className="text-[10px] text-[var(--text-3)] bg-[var(--bg-raised)] rounded px-1.5 py-0.5">esc</kbd>
        </div>
        {!linkInput && <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--border-subtle)] px-3.5 py-2 text-[11px]">
          <SearchScopeToggle label="Поля поиска Cmd+K" allFields={mode === "all"} onChange={(all) => { setMode(all ? "all" : "name"); inputRef.current?.focus(); }} />
          <span className="min-w-0 flex-1 text-[var(--text-3)]" title={active.map((ctx) => clusterLabel(aliases, ctx)).join(", ")}>{active.length === 1 ? clusterLabel(aliases, active[0]) : `${active.length} кластеров`} · {namespaces.length ? namespaces.join(", ") : "Все namespace"} · включая кластерные ресурсы</span>
        </div>}
        {search.error && !linkInput && <div id="palette-regexp-error" role="alert" className="border-b border-[var(--border-subtle)] px-3.5 py-2.5 text-[12px] text-[var(--red)]">{search.error}</div>}
        {normalizedQuery && !linkInput && !search.error && (
          <div role="status" aria-live="polite" className="flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-raised)] px-3.5 py-2.5 text-[11.5px] text-[var(--text-2)]">
            {objectSearchLoading && <LoaderCircle size={14} className="shrink-0 animate-spin text-[var(--accent)]" />}
            <div><span>{normalizedQuery.length < minimumLength
              ? "Введите ещё один символ для поиска ресурсов"
              : active.length === 0
                ? "Выберите кластер для поиска ресурсов"
                : objectSearchLoading
                  ? `Ищем ресурсы… Проверено кластеров: ${completedSearches} из ${active.length}`
                  : `Поиск завершён · Показано ресурсов: ${filtered.length - commandCount} из ${resourceMatches.length}`}</span>
              <div className="mt-0.5 text-[10.5px] text-[var(--text-3)]">{mode === "name" ? "Только имя ресурса" : "Имя, тип, namespace, кластер, PV и Claim"} · {regex ? "Regexp · без учёта регистра" : "буквальное совпадение слов"}</div>
            </div>
          </div>
        )}
        <div ref={listRef} aria-busy={objectSearchLoading} className="max-h-[380px] overflow-y-auto py-1.5">
          {filtered.map((c, i) => (
            <button
              key={c.id}
              data-result-index={i}
              title={[c.label, c.hint].filter(Boolean).join(" · ")}
              onMouseEnter={() => {
                setIdx(i);
                if (c.id.startsWith("ctx-")) prewarmContext(c.id.slice(4));
              }}
              onClick={() => {
                c.run();
                setOpen(false);
              }}
              className={clsx(
                "flex w-full items-center gap-2.5 px-3.5 py-2 min-h-[34px] text-left",
                i === idx ? "bg-[var(--accent-soft)]" : "",
              )}
            >
              <span className={clsx("shrink-0", i === idx ? "text-[var(--accent)]" : "text-[var(--text-3)]")}>{c.icon}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]"><SearchHighlight text={c.label} ranges={linkInput ? [] : search.ranges(c.label)} /></span>
                {c.hint && <span className="block truncate text-[11px] text-[var(--text-3)]">{c.hintFields
                  ? c.hintFields.map((field, index) => <span key={index}>{index > 0 && " · "}<SearchHighlight text={field} ranges={search.ranges(field)} /></span>)
                  : <SearchHighlight text={c.hint} ranges={linkInput ? [] : search.ranges(c.hint)} />}</span>}
                {!!c.matches?.length && <span className="mt-0.5 block text-[10px] text-[var(--accent)]">Совпадение: {c.matches.map((field) => field.label).join(", ")}</span>}
              </span>
            </button>
          ))}
          {!linkInput && resourceMatches.length > visibleCount && <button type="button" className="block w-full border-t border-[var(--border-subtle)] px-4 py-3 text-[12px] text-[var(--accent)] hover:bg-[var(--bg-hover)]" onClick={() => setVisibleCount((n) => n + 24)}>Показать ещё · осталось {resourceMatches.length - visibleCount}</button>}
          {filtered.length === commandCount && objectSearchLoading && (
            <div className="space-y-3 px-4 py-5 motion-safe:animate-pulse" aria-hidden="true">
              {["w-3/4", "w-1/2", "w-2/3"].map((width) => <div key={width} className={`h-3 rounded bg-[var(--border-subtle)] ${width}`} />)}
            </div>
          )}
          {linkInput?.error && <div role="alert" className="px-4 py-6 text-center text-[12.5px] text-[var(--text-3)]">{linkInput.error}</div>}
          {!linkInput && objectSearchEnabled && active.length > 0 && filtered.length === commandCount && !objectSearchLoading && (
            <div className="px-4 py-6 text-center text-[12.5px] text-[var(--text-3)]">
              {failedSearches.length === active.length ? "Не удалось загрузить ресурсы." : "Ресурсы не найдены. Попробуйте другое имя или проверьте выбранные кластеры и namespace."}
              {mode === "name" && failedSearches.length < active.length && <button type="button" className="mx-auto mt-2 block text-[var(--accent)] underline" onClick={() => setMode("all")}>Искать во всех полях</button>}
            </div>
          )}
          {objectSearchEnabled && failedSearches.length > 0 && !objectSearchLoading && (
            <div role="alert" className="flex items-center gap-2 border-t border-[var(--border-subtle)] px-4 py-2 text-[11px] text-[var(--text-3)]">
              <AlertTriangle size={14} className="shrink-0" />
              <span className="flex-1">Недоступно кластеров: {failedSearches.length}. Результаты могут быть неполными.</span>
              <button className="text-[var(--accent)] hover:underline" onClick={() => { failedSearches.forEach((result) => { void result.refetch(); }); }}>Повторить</button>
            </div>
          )}
          {!objectSearchLoading && objectSearchEnabled && (unavailableKinds > 0 || searchTruncated) && (
            <div className="border-t border-[var(--border-subtle)] px-4 py-2 text-center text-[10.5px] text-[var(--text-3)]">
              {searchTruncated ? "Индекс слишком большой и был ограничен; для полной фильтрации откройте список ресурсов. " : ""}
              {unavailableKinds > 0 ? `Скрыто RBAC или недоступно типов ресурсов: ${unavailableKinds}.` : ""}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function resourceCommand(ctx: string, item: SearchResource, displayCluster: string): Cmd {
  const namespace = item.namespace ? ` · ${item.namespace}` : "";
  return {
    id: `object:${ctx}:${item.group}:${item.version}:${item.plural}:${item.namespace ?? ""}:${item.name}`,
    label: item.name,
    hint: `${item.kind} · ${displayCluster}${namespace}`,
    hintFields: [item.kind, displayCluster, ...(item.namespace ? [item.namespace] : []), ...(item.pv ? [`PV: ${item.pv}`] : []), ...(item.claim ? [`Claim: ${item.claim}`] : [])],
    icon: <KubernetesIcon size={14} />,
    run: () =>
      useApp.getState().openObject({
        ctx,
        name: item.name,
        ns: item.namespace,
        gvp: {
          group: item.group,
          version: item.version,
          plural: item.plural,
          kind: item.kind,
          namespaced: item.namespaced,
        },
      }),
  };
}
