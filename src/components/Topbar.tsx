import { Check, ChevronDown, Command, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useWatch } from "../data/watch";
import { RES } from "../data/registry";
import { useApp } from "../store/app";
import { Btn, Dropdown, noAutoText } from "../ui/prims";
import { clsx } from "clsx";
import { kbd, SHIFT } from "../lib/platform";
import { parseQuery } from "../lib/query";
import { RegexToggle } from "../ui/RegexToggle";
import { SearchScopeToggle } from "../ui/SearchScopeToggle";
import { routeFind } from "../lib/findScope";

export function Topbar() {
  const setCreateOpen = useApp((s) => s.setCreateOpen);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);

  return (
    <div data-tauri-drag-region className="flex h-[46px] shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-content)] px-3">
      <NamespacePicker />
      <SearchBox />
      <div className="flex-1" data-tauri-drag-region />
      <Btn variant="ghost" onClick={() => setPaletteOpen(true)} title="Палитра команд">
        <Command size={13} />
        <span className="text-[11.5px] text-[var(--text-3)]">K</span>
      </Btn>
      <Btn onClick={() => setCreateOpen(true)} title={`Создать ресурс (${kbd("N")})`}>
        <Plus size={14} />
        Создать
      </Btn>
    </div>
  );
}

function NamespacePicker() {
  const active = useApp((s) => s.active);
  const namespaces = useApp((s) => s.namespaces);
  const setNamespaces = useApp((s) => s.setNamespaces);
  const filterScope = useApp((s) => (s.view.type === "list" ? `list:${s.view.res}` : s.view.type));
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const ref = useRef<HTMLButtonElement>(null);

  const { items, errors } = useWatch(active, RES.namespaces.gvp);
  const all = useMemo(
    () => [...new Set([...items.map((o) => o.metadata.name), ...namespaces])].sort(),
    [items, namespaces],
  );
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? all.filter((n) => n.toLowerCase().includes(q)) : all;
  }, [all, filter]);

  useEffect(() => {
    setOpen(false);
    setFilter("");
  }, [filterScope]);

  const label =
    namespaces.length === 0
      ? "Все namespace"
      : namespaces.length === 1
        ? namespaces[0]
        : `Namespace: ${namespaces.length}`;

  return (
    <>
      <button
        ref={ref}
        onClick={() => setOpen((o) => !o)}
        className={clsx(
          "flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[12.5px] font-medium transition-colors",
          namespaces.length ? "bg-[var(--accent-soft)] text-[var(--accent)]" : "bg-[var(--bg-raised)] hairline text-[var(--text-2)] hover:text-[var(--text)]",
        )}
      >
        {label}
        {namespaces.length > 0 ? (
          <X
            size={12}
            className="hover:opacity-70"
            onClick={(e) => {
              e.stopPropagation();
              setNamespaces([]);
              setOpen(false);
            }}
          />
        ) : (
          <ChevronDown size={12} className="text-[var(--text-3)]" />
        )}
      </button>
      <Dropdown
        open={open}
        onClose={() => setOpen(false)}
        anchor={ref}
        width={230}
        header={
          <div className="px-2 pb-1 pt-2">
            <input
              {...noAutoText}
              autoFocus
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(filter.trim()) && filter.trim().length <= 63) { e.preventDefault(); setNamespaces([...new Set([...namespaces, filter.trim()])]); setFilter(""); setOpen(false); } }}
              placeholder="Фильтр или имя namespace…"
              className="w-full h-7 rounded-md bg-[var(--bg-content)] hairline px-2 text-[12px] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]"
            />
          </div>
        }
      >
        <button
          className="flex w-full items-center gap-2 px-3 h-7 text-[12.5px] hover:bg-[var(--bg-hover)]"
          onClick={() => {
            setNamespaces([]);
            setOpen(false);
          }}
        >
          <span className={clsx("flex h-3.5 w-3.5 items-center justify-center rounded-sm border", namespaces.length === 0 ? "bg-[var(--accent)] border-[var(--accent)] text-white" : "border-[var(--border)]")}>
            {namespaces.length === 0 && <Check size={10} strokeWidth={3} />}
          </span>
          Все namespace
        </button>
        <div className="my-1 h-px bg-[var(--border-subtle)]" />
        {shown.map((n) => {
          const on = namespaces.includes(n);
          return (
            <button
              key={n}
              className="flex w-full items-center gap-2 px-3 h-7 text-[12.5px] hover:bg-[var(--bg-hover)]"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setNamespaces(on ? namespaces.filter((x) => x !== n) : [...namespaces, n])}
            >
              <span className={clsx("flex h-3.5 w-3.5 items-center justify-center rounded-sm border shrink-0", on ? "bg-[var(--accent)] border-[var(--accent)] text-white" : "border-[var(--border)]")}>
                {on && <Check size={10} strokeWidth={3} />}
              </span>
              <span className="truncate">{n}</span>
            </button>
          );
        })}
        {errors.length > 0 && <div className="px-3 py-2 text-[11px] text-[var(--yellow)]">Список namespace недоступен. Введите точное имя namespace и нажмите Enter.</div>}
        {shown.length === 0 && <div className="px-3 py-2 text-[12px] text-[var(--text-3)]">Нет namespace</div>}
      </Dropdown>
    </>
  );
}

function SearchBox() {
  const search = useApp((s) => s.search);
  const searchAllFields = useApp((s) => s.searchAllFields);
  const setSearchAllFields = useApp((s) => s.setSearchAllFields);
  const searchRegex = useApp((s) => s.searchRegex);
  const setSearchRegex = useApp((s) => s.setSearchRegex);
  const resourceKey = useApp((s) => s.view.type === "list" ? s.view.res : "");
  const regexError = useMemo(() => resourceKey ? parseQuery(search, searchRegex).pattern?.error : null, [resourceKey, search, searchRegex]);
  const setSearch = useApp((s) => s.setSearch);
  const focusNonce = useApp((s) => s.searchFocusNonce);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key === "f") {
        if (routeFind(e)) return;
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  useEffect(() => {
    if (!focusNonce) return;
    ref.current?.focus();
    ref.current?.setSelectionRange(search.length, search.length);
  }, [focusNonce]);

  return (
    <div className="flex min-w-0 shrink items-center gap-1">
    <div className="relative w-[270px] min-w-0 shrink">
      <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
      <input
        {...noAutoText}
        ref={ref}
        value={search}
        aria-label="Поиск по списку ресурсов"
        aria-invalid={!!regexError}
        aria-describedby={regexError ? `list-regexp-error-${resourceKey}` : undefined}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={`${searchAllFields && resourceKey ? "Поиск по всем индексированным полям" : resourceKey === "pvcs" ? "Поиск по имени или связанному PV" : resourceKey === "pvs" ? "Поиск по имени или Claim" : resourceKey === "events" ? "Поиск по имени или сообщению" : resourceKey ? "Поиск по имени" : "Поиск"}…  ${kbd("F")}`}
        title={
          (regexError ? regexError + "\n\n" : "") +
          (searchAllFields && resourceKey ? "Поиск по всем индексированным полям строки. Метки совпадений показывают, почему строка попала в список. Regexp проверяет каждое поле отдельно.\n\n" : searchRegex && resourceKey ? "Regexp проверяет имя, связанный PV у PVC, колонку Claim у PV (namespace/PVC) или сообщение Event. Остальные токены фильтра работают как обычно.\n\n" : "Слова ищутся как части имени. PVC также находятся по связанному PV, PV — по колонке Claim (namespace/PVC), Events — по сообщению.\n\n") +
          "Другие поля: ns:prod, label:app=web, image:nginx, port:8080, ip:10.0.0.1.\n" +
          "name:=web — точное имя, text:nginx — поиск по всем индексированным полям.\n\n" +
          "Для status, namespace, node и остального используйте кнопку «Фильтр»\n" +
          `над списком ресурсов (${kbd(SHIFT + "F")}) — она сама составит токены.`
        }
        className={clsx("h-7 w-full rounded-md bg-[var(--bg-raised)] hairline pl-7.5 text-[12.5px] placeholder:text-[var(--text-3)] focus:outline-none focus:ring-1", resourceKey ? "pr-14" : "pr-6", regexError ? "ring-1 ring-[var(--red)]" : "focus:ring-[var(--accent)]")}
        style={{ paddingLeft: 30 }}
      />
      <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
      {search && (
        <button aria-label="Очистить поиск" className="p-1 text-[var(--text-3)] hover:text-[var(--text)]" onClick={() => setSearch("")}>
          <X size={12} />
        </button>
      )}
      {resourceKey && <RegexToggle enabled={searchRegex} onChange={setSearchRegex} help={searchAllFields ? "Применяется к каждому индексированному полю строки отдельно. Явные токены фильтра сохраняют свои правила." : "Применяется к свободному тексту: имени, связанному PV, Claim (namespace/PVC), сообщению Event. Токены вроде ns:prod и pv:crocs работают по обычным правилам фильтра."} />}
      </div>
    </div>
    {resourceKey && <SearchScopeToggle label="Поля поиска списка" allFields={searchAllFields} onChange={(all) => { setSearchAllFields(all); ref.current?.focus(); }}
      nameLabel={["pvcs", "pvs"].includes(resourceKey) ? "Имя и связи" : resourceKey === "events" ? "Имя и текст" : "Имя"}
      nameHint={resourceKey === "pvcs" ? "Имя PVC и имя связанного PV." : resourceKey === "pvs" ? "Имя PV и Claim (namespace/PVC)." : resourceKey === "events" ? "Имя и сообщение Event." : undefined} />}
    </div>
  );
}
