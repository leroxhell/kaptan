import { clsx } from "clsx";
import {
  Activity,
  AlertTriangle,
  Ban,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  Container,
  Layers,
  ListFilter,
  Minus,
  Pencil,
  RotateCcw,
  Search,
  Server,
  Shapes,
  Tag,
  X,
  Network,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  buildFacets,
  facetToken,
  inapplicableKeys,
  labelValuesOf,
  stripEq,
  type Facet,
  type FacetId,
  type FacetOption,
} from "../data/facets";
import type { ResDef } from "../data/registry";
import type { K8sObject } from "../lib/api";
import {
  canonKey,
  describeTerm,
  hasTerm,
  parseQuery,
  serializeTerm,
  setTermValues,
  withFreeText,
  withoutKey,
  withoutTerm,
  withTerm,
  type RowFields,
  type Term,
} from "../lib/query";
import { useApp } from "../store/app";
import { noAutoText, Pill } from "../ui/prims";
import { kbd, SHIFT } from "../lib/platform";

const PANEL_W = 320;
const TOP = 6;

const FACET_ICON: Record<FacetId, typeof Activity> = {
  class: Layers, reclaim: Shapes, expansion: Activity,
  status: Activity,
  type: Shapes,
  ns: Layers,
  node: Server,
  owner: Network,
  ready: CircleCheck,
  restarts: RotateCcw,
  label: Tag,
  image: Container,
};

interface Chip {
  id: string;
  field: string;
  value: string;
  kind: "include" | "exclude" | "free" | "ns" | "bad";
  title: string;
  facet?: FacetId;
  remove: () => void;
}

export function FilterButton({
  res,
  items,
  rowFieldsOf,
  allNamespaces,
  visible,
}: {
  res: ResDef;
  items: K8sObject[];
  rowFieldsOf: (o: K8sObject) => RowFields;
  allNamespaces: string[];
  visible: boolean;
}) {
  const search = useApp((s) => s.search);
  const searchAllFields = useApp((s) => s.searchAllFields);
  const searchRegex = useApp((s) => s.searchRegex);
  const setSearch = useApp((s) => s.setSearch);
  const namespaces = useApp((s) => s.namespaces);
  const setNamespaces = useApp((s) => s.setNamespaces);
  const focusSearch = useApp((s) => s.focusSearch);

  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [expanded, setExpanded] = useState<Set<FacetId>>(() => new Set());
  const [drill, setDrill] = useState<string | null>(null);
  const [jumpTo, setJumpTo] = useState<FacetId | null>(null);

  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const sectionRefs = useRef<Partial<Record<FacetId, HTMLDivElement | null>>>({});

  const pq = useMemo(() => parseQuery(search, searchRegex, searchAllFields), [search, searchRegex, searchAllFields]);
  const dead = useMemo(() => inapplicableKeys(items, rowFieldsOf), [items, rowFieldsOf]);

  useEffect(() => {
    setExpanded(new Set());
    setDrill(null);
    setQ("");
  }, [res.key]);

  const { facets, presets, capped } = useMemo(
    () =>
      open
        ? buildFacets(items, res, pq, rowFieldsOf, { selectedNamespaces: namespaces, allNamespaces })
        : { facets: [], presets: [], capped: false },
    [open, items, res, pq, rowFieldsOf, namespaces, allNamespaces],
  );

  const termFor = (key: string, negate: boolean): Term | undefined =>
    pq.terms.find((t) => canonKey(t.key) === canonKey(key) && t.negate === negate);

  const identifies = (stored: string, opt: FacetOption, exact: boolean, facet: Facet): boolean => {
    const raw = opt.value ?? "";
    if (facet.id === "label") return stored === raw;
    if (exact) return stored.toLowerCase() === raw.toLowerCase();
    return raw.toLowerCase().includes(stored.toLowerCase());
  };

  const stateOf = (facet: Facet, opt: FacetOption): "in" | "out" | "off" => {
    if (facet.mode === "namespaces") return namespaces.includes(opt.id) ? "in" : "off";
    if (facet.mode === "terms") return opt.term && hasTerm(pq, opt.term) ? "in" : "off";
    for (const negate of [false, true]) {
      const t = termFor(facet.key, negate);
      if (!t) continue;
      const vals = t.value.split("|").filter(Boolean);
      if (vals.some((v) => identifies(v, opt, t.op === "=", facet))) return negate ? "out" : "in";
    }
    return "off";
  };

  const writeValues = (raw: string, facet: Facet, negate: boolean, values: string[]): string => {
    const all = facet.options.map((o) => o.value ?? "");
    const needsExact = values.some((v) => facetToken(v, all).token.startsWith("="));
    const hasSpace = values.some((v) => /\s/.test(v));
    const exact = needsExact && !hasSpace;
    const stored = values.map((v) => (exact ? v : stripEq(facetToken(v, all).token)));
    return setTermValues(raw, facet.key, negate, stored, exact ? "=" : "~");
  };

  const selectedValues = (facet: Facet, negate: boolean): string[] => {
    const t = termFor(facet.key, negate);
    if (!t) return [];
    const vals = t.value.split("|").filter(Boolean);
    const out: string[] = [];
    for (const opt of facet.options) {
      if (vals.some((v) => identifies(v, opt, t.op === "=", facet))) out.push(opt.value ?? "");
    }
    for (const v of vals) {
      if (!facet.options.some((o) => identifies(v, o, t.op === "=", facet))) out.push(stripEq(v));
    }
    return [...new Set(out)];
  };

  const toggle = (facet: Facet, opt: FacetOption, exclude: boolean) => {
    if (!opt.usable) return;

    if (facet.mode === "namespaces") {
      const on = namespaces.includes(opt.id);
      setNamespaces(on ? namespaces.filter((n) => n !== opt.id) : [...namespaces, opt.id]);
      return;
    }

    if (facet.mode === "terms") {
      const term = opt.term!;
      if (hasTerm(pq, term)) setSearch(withoutTerm(search, term));
      else setSearch(withTerm(withoutKey(search, term.key), term));
      return;
    }

    const raw = opt.value ?? "";
    const here = selectedValues(facet, exclude);
    const there = selectedValues(facet, !exclude);
    const on = here.includes(raw);

    let next = search;
    next = writeValues(next, facet, !exclude, there.filter((v) => v !== raw));
    next = writeValues(next, facet, exclude, on ? here.filter((v) => v !== raw) : [...here, raw]);
    setSearch(next);
  };

  const togglePreset = (p: { term: Term }) => {
    if (hasTerm(pq, p.term)) setSearch(withoutTerm(search, p.term));
    else setSearch(withTerm(withoutKey(search, p.term.key), p.term));
  };

  const chips = useMemo<Chip[]>(() => {
    const out: Chip[] = [];
    for (const n of namespaces) {
      out.push({
        id: `ns:${n}`,
        field: "Namespace",
        value: n,
        kind: "ns",
        title: `Только namespace "${n}" — нажмите, чтобы изменить; × — убрать`,
        facet: "ns",
        remove: () => setNamespaces(namespaces.filter((x) => x !== n)),
      });
    }
    for (const t of pq.terms) {
      const d = describeTerm(t);
      const k = canonKey(t.key);
      const bad = dead.has(k);
      const shown =
        d.rel === "is" || d.rel === "is any of"
          ? d.value
          : d.rel === "is not" || d.rel === "is none of"
            ? `не ${d.value}`
            : `${d.relLabel}${d.value}`;
      out.push({
        id: serializeTerm(t),
        field: d.field,
        value: shown,
        kind: bad ? "bad" : t.negate ? "exclude" : "include",
        title: bad
          ? `${k}: не применим к ${res.title} — фильтр скрывает все строки. Нажмите ×, чтобы убрать его.`
          : `${d.field} ${d.relLabel} ${d.value}`,
        facet: (["status", "type", "node", "owner", "ready", "restarts", "label", "image", "class", "reclaim", "expansion"] as FacetId[]).find(
          (f) => f === k || (k === "ns" && f === "ns"),
        ),
        remove: () => setSearch(withoutTerm(search, t)),
      });
    }
    for (const w of searchRegex ? (pq.freePattern ? [pq.freePattern] : []) : pq.freeRaw) {
      out.push({
        id: `free:${w}`,
        field: searchRegex ? "Regexp" : "",
        value: w,
        kind: pq.pattern?.error ? "bad" : "free",
        title: pq.pattern?.error ?? `${searchRegex ? "Regexp" : "Совпадение текста"} "${w}"`,
        remove: () => setSearch(withFreeText(search, searchRegex ? "" : pq.freeRaw.filter((x) => x !== w).join(" "))),
      });
    }
    return out;
  }, [pq, namespaces, dead, search, searchRegex, res.title, setSearch, setNamespaces]);

  const activeCount = chips.length;
  const anyBad = chips.some((c) => c.kind === "bad");

  const clearAll = useCallback(() => {
    setSearch("");
    setNamespaces([]);
  }, [setSearch, setNamespaces]);

  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const b = btnRef.current;
      if (!b) return;
      const r = b.getBoundingClientRect();
      const M = 8;
      const top = r.bottom + 6;
      setPos({
        top,
        left: Math.max(M, Math.min(r.left, window.innerWidth - PANEL_W - M)),
        maxHeight: Math.min(520, window.innerHeight - top - 12),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  const close = useCallback(() => {
    setOpen(false);
    setQ("");
    setDrill(null);
    btnRef.current?.focus();
  }, []);

  useEffect(() => {
    if (visible) return;
    setOpen(false);
    setQ("");
    setDrill(null);
  }, [visible]);

  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (drill) setDrill(null);
      else close();
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", close);
    };
  }, [open, drill, close]);

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => inputRef.current?.focus(), 10);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    if (!visible) return;
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [visible]);

  useEffect(() => {
    if (!open || !jumpTo) return;
    const el = sectionRefs.current[jumpTo];
    el?.scrollIntoView({ block: "nearest" });
    setJumpTo(null);
  }, [open, jumpTo, facets]);

  const openAt = (facet?: FacetId) => {
    setOpen(true);
    if (facet) setJumpTo(facet);
  };

  const needle = q.trim().toLowerCase();

  const visibleOptions = (f: Facet): { shown: FacetOption[]; more: number } => {
    let opts = f.options;
    if (needle) {
      opts = opts.filter((o) => o.label.toLowerCase().includes(needle) || (o.value ?? "").toLowerCase().includes(needle));
      return { shown: opts, more: 0 };
    }
    const sel = opts.filter((o) => stateOf(f, o) !== "off");
    const rest = opts.filter((o) => stateOf(f, o) === "off" && (o.count === undefined || o.count > 0));
    if (expanded.has(f.id) || f.mode === "terms") return { shown: [...sel, ...rest], more: 0 };
    const room = Math.max(0, TOP - sel.length);
    return { shown: [...sel, ...rest.slice(0, room)], more: Math.max(0, rest.length - room) };
  };

  const drilled = useMemo(
    () => (drill ? labelValuesOf(items, rowFieldsOf, drill) : null),
    [drill, items, rowFieldsOf],
  );

  const labelFacet = facets.find((f) => f.id === "label");

  return (
    <>
      <button
        ref={btnRef}
        onClick={() => (open ? close() : setOpen(true))}
        title={`Фильтр списка  (${kbd(SHIFT + "F")})`}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={clsx(
          "flex shrink-0 items-center gap-1.5 rounded-md border px-2 h-[24px] text-[11.5px] font-medium transition-colors",
          activeCount === 0
            ? "border-[var(--border)] text-[var(--text-2)] hover:bg-[var(--bg-raised)] hover:text-[var(--text)]"
            : anyBad
              ? "border-transparent bg-[var(--yellow-soft)] text-[var(--yellow)]"
              : "border-transparent bg-[var(--accent-soft)] text-[var(--accent)]",
        )}
      >
        <ListFilter size={12.5} />
        Фильтр
        {activeCount > 0 ? (
          <span
            className={clsx(
              "rounded-full px-1.5 text-[10px] font-semibold leading-[15px] text-white tabular-nums",
              anyBad ? "bg-[var(--yellow)]" : "bg-[var(--accent)]",
            )}
          >
            {activeCount}
          </span>
        ) : (
          <ChevronDown size={11} className="-mr-0.5 text-[var(--text-3)]" />
        )}
      </button>

      {chips.length > 0 && (
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {chips.slice(0, 3).map((c) => (
            <ChipView key={c.id} chip={c} onOpen={() => openAt(c.facet)} />
          ))}
          {chips.length > 3 && (
            <button
              onClick={() => openAt()}
              className="shrink-0 rounded-md px-1.5 h-[24px] text-[11.5px] text-[var(--text-3)] hover:bg-[var(--bg-raised)] hover:text-[var(--text)]"
            >
              +{chips.length - 3}
            </button>
          )}
          <button
            onClick={clearAll}
            title="Сбросить все фильтры"
            className="shrink-0 rounded-md px-1.5 h-[24px] text-[11.5px] text-[var(--text-3)] hover:bg-[var(--bg-raised)] hover:text-[var(--text)]"
          >
            Сбросить
          </button>
        </div>
      )}

      {open &&
        pos &&
        createPortal(
          <div
            className="fixed inset-0 z-[60]"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setOpen(false);
            }}
          >
          <div
            ref={panelRef}
            data-modal-open
            role="dialog"
            aria-label="Фильтр ресурсов"
            style={{ position: "absolute", top: pos.top, left: pos.left, width: PANEL_W, maxHeight: pos.maxHeight }}
            className="fade-in flex flex-col overflow-hidden rounded-[10px] bg-[var(--panel-bg)] hairline"
          >
            <div className="relative shrink-0 px-2 pt-1.5 pb-1.5">
              <Search size={12} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
              <input
                {...noAutoText}
                ref={inputRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={drill ? `Значения ${drill}…` : "Фильтр значений…"}
                style={{ paddingLeft: 26 }}
                className="h-7 w-full rounded-md bg-[var(--bg-content)] hairline px-2 text-[12px] placeholder:text-[var(--text-3)] focus:outline-none"
              />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto pb-1">
              {drill && drilled ? (
                <>
                  <button
                    onClick={() => setDrill(null)}
                    className="flex w-full items-center gap-1.5 px-3 h-7 text-[12px] text-[var(--text-2)] hover:bg-[var(--bg-hover)]"
                  >
                    <ChevronLeft size={12} />
                    <span className="mono truncate">{drill}</span>
                  </button>
                  <div className="my-1 h-px bg-[var(--border-subtle)]" />
                  {labelFacet &&
                    drilled
                      .filter((o) => !needle || o.label.toLowerCase().includes(needle))
                      .map((o) => (
                        <ValueRow
                          key={o.id}
                          facet={labelFacet}
                          opt={o}
                          state={stateOf(labelFacet, o)}
                          onInclude={() => toggle(labelFacet, o, false)}
                          onExclude={() => toggle(labelFacet, o, true)}
                        />
                      ))}
                  {drilled.length === 0 && (
                    <div className="px-3 py-2 text-[12px] text-[var(--text-3)]">Нет значений</div>
                  )}
                </>
              ) : (
                <>
                  {presets.length > 0 && !needle && (
                    <>
                      <div className="px-3 pb-1 pt-1.5 text-[11.5px] font-semibold text-[var(--text-2)]">
                        Быстрые фильтры
                      </div>
                      {presets.map((p) => {
                        const on = hasTerm(pq, p.term);
                        const empty = (p.count ?? 0) === 0 && !on;
                        return (
                          <button
                            key={p.id}
                            onClick={() => togglePreset(p)}
                            disabled={empty}
                            className={clsx(
                              "flex w-full items-center gap-2 px-3 h-[30px] text-left text-[12.5px]",
                              on
                                ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                                : "text-[var(--text)] hover:bg-[var(--bg-hover)]",
                              empty && "cursor-default opacity-40 hover:bg-transparent",
                            )}
                          >
                            <Box state={on ? "in" : "off"} />
                            <span className="truncate">{p.label}</span>
                            <span className="flex-1" />
                            <span className="mono max-w-[110px] shrink-0 truncate text-[10.5px] text-[var(--text-3)]">
                              {serializeTerm(p.term)}
                            </span>
                            <span className="w-8 shrink-0 text-right text-[10.5px] tabular-nums text-[var(--text-3)]">
                              {p.count}
                            </span>
                          </button>
                        );
                      })}
                      <div className="my-1 h-px bg-[var(--border-subtle)]" />
                    </>
                  )}

                  {facets.map((f) => {
                    const { shown, more } = visibleOptions(f);
                    if (needle && shown.length === 0) return null;
                    const Icon = FACET_ICON[f.id];
                    return (
                      <div key={f.id} ref={(el) => void (sectionRefs.current[f.id] = el)}>
                        <div className="flex items-center gap-1.5 px-3 pb-1 pt-1.5">
                          <Icon size={11} className="text-[var(--text-3)]" />
                          <span className="text-[11.5px] font-semibold text-[var(--text-2)]">
                            {f.title}
                          </span>
                          {f.id === "ns" && pq.terms.some((t) => canonKey(t.key) === "ns") && (
                            <AlertTriangle
                              size={11}
                              className="text-[var(--yellow)]"
                              aria-label="Также активен введённый фильтр ns:"
                            />
                          )}
                          <div className="flex-1" />
                          {more > 0 && (
                            <button
                              onClick={() => setExpanded((s) => new Set(s).add(f.id))}
                              className="text-[10.5px] text-[var(--text-3)] hover:text-[var(--accent)]"
                            >
                              +{more}
                            </button>
                          )}
                        </div>
                        {shown.map((o) => (
                          <ValueRow
                            key={o.id}
                            facet={f}
                            opt={o}
                            state={stateOf(f, o)}
                            onInclude={() => toggle(f, o, false)}
                            onExclude={() => toggle(f, o, true)}
                            onDrill={f.drill ? () => setDrill(o.id) : undefined}
                          />
                        ))}
                        <div className="my-1 h-px bg-[var(--border-subtle)]" />
                      </div>
                    );
                  })}

                  {facets.length === 0 && (
                    <div className="px-3 py-2 text-[12px] text-[var(--text-3)]">
                      Здесь пока не по чему фильтровать. Ищите по имени или используйте text: для поиска по всем индексированным полям.
                    </div>
                  )}
                  {needle && facets.every((f) => visibleOptions(f).shown.length === 0) && (
                    <div className="px-3 py-2 text-[12px] text-[var(--text-3)]">Нет подходящих значений</div>
                  )}
                  {capped && (
                    <div className="px-3 py-1.5 text-[11px] text-[var(--text-3)]">
                      Счётчики — нижняя граница: просмотрены только первые 20 000 строк.
                    </div>
                  )}
                </>
              )}
            </div>

            {activeCount > 0 && (
              <div className="flex h-8 shrink-0 items-center gap-2 border-t border-[var(--border-subtle)] px-3">
                <code className="mono selectable min-w-0 flex-1 truncate text-[10.5px] text-[var(--text-3)]" title={search}>
                  {search || "—"}
                </code>
                <button
                  onClick={() => {
                    close();
                    focusSearch();
                  }}
                  className="flex shrink-0 items-center gap-1 text-[11.5px] text-[var(--text-2)] hover:text-[var(--text)]"
                >
                  <Pencil size={10} /> Изменить
                </button>
                <button onClick={clearAll} className="shrink-0 text-[11.5px] text-[var(--text-2)] hover:text-[var(--text)]">
                  Сбросить всё
                </button>
              </div>
            )}
          </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function Box({ state }: { state: "in" | "out" | "off" }) {
  return (
    <span
      className={clsx(
        "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border",
        state === "in"
          ? "border-[var(--accent)] bg-[var(--accent)] text-white"
          : state === "out"
            ? "border-[var(--red)] bg-[var(--red)] text-white"
            : "border-[var(--border)] group-hover:border-[var(--text-3)]",
      )}
    >
      {state === "in" && <Check size={10} strokeWidth={3} />}
      {state === "out" && <Minus size={10} strokeWidth={3} />}
    </span>
  );
}

function ValueRow({
  facet,
  opt,
  state,
  onInclude,
  onExclude,
  onDrill,
}: {
  facet: Facet;
  opt: FacetOption;
  state: "in" | "out" | "off";
  onInclude: () => void;
  onExclude: () => void;
  onDrill?: () => void;
}) {
  const canExclude = facet.mode === "values";
  return (
    <div className="group flex h-7 cursor-default items-center gap-2 px-3 text-[12.5px] hover:bg-[var(--bg-hover)]">
      <button
        role="checkbox"
        aria-checked={state === "in"}
        disabled={!opt.usable}
        title={opt.title ?? opt.label}
        onClick={(e) => (canExclude && e.altKey ? onExclude() : onInclude())}
        className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:opacity-40"
      >
        <Box state={state} />
        {facet.id === "status" && opt.tone ? (
          <Pill tone={opt.tone}>{opt.label}</Pill>
        ) : (
          <span
            className={clsx(
              "truncate",
              (facet.id === "node" || facet.id === "label") && "mono",
              state === "out" && "text-[var(--text-3)] line-through",
            )}
          >
            {opt.label}
          </span>
        )}
      </button>

      {onDrill && (
        <button
          onClick={onDrill}
          aria-label={`Значения ${opt.label}`}
          title={`Выбрать значение "${opt.label}"`}
          className="shrink-0 text-[var(--text-3)] hover:text-[var(--text)]"
        >
          <ChevronRight size={12} />
        </button>
      )}

      {canExclude && (
        <button
          onClick={onExclude}
          disabled={!opt.usable}
          aria-label={`Исключить ${opt.label}`}
          title={state === "out" ? `Больше не исключать "${opt.label}"` : `Исключить "${opt.label}"`}
          className={clsx(
            "shrink-0 rounded transition-colors",
            state === "out"
              ? "text-[var(--red)]"
              : "text-[var(--text-3)] opacity-0 hover:text-[var(--red)] group-hover:opacity-100",
          )}
        >
          <Ban size={12} />
        </button>
      )}

      <span className="w-8 shrink-0 text-right text-[11px] tabular-nums text-[var(--text-3)]">
        {opt.count === undefined ? "" : opt.count}
      </span>
    </div>
  );
}

function ChipView({ chip, onOpen }: { chip: Chip; onOpen: () => void }) {
  return (
    <button
      onClick={onOpen}
      title={chip.title}
      className={clsx(
        "group flex h-[24px] max-w-[190px] shrink-0 items-center gap-1 rounded-md pl-2 pr-1 text-[11.5px] transition-colors hover:brightness-110",
        chip.kind === "exclude"
          ? "bg-[var(--red-soft)] text-[var(--red)]"
          : chip.kind === "bad"
            ? "bg-[var(--yellow-soft)] text-[var(--yellow)]"
            : chip.kind === "free"
              ? "bg-[var(--gray-soft)] text-[var(--text-2)]"
              : "bg-[var(--accent-soft)] text-[var(--accent)]",
      )}
    >
      {chip.kind === "bad" && <AlertTriangle size={10} className="shrink-0" />}
      {chip.kind === "free" ? (
        <Search size={10} className="shrink-0 opacity-60" />
      ) : (
        <span className="shrink-0 opacity-60">{chip.field}</span>
      )}
      <span className="truncate font-medium">{chip.value}</span>
      <span
        role="button"
        aria-label="Убрать фильтр"
        title="Убрать фильтр"
        onClick={(e) => {
          e.stopPropagation();
          chip.remove();
        }}
        className="shrink-0 opacity-50 hover:opacity-100"
      >
        <X size={11} />
      </span>
    </button>
  );
}
