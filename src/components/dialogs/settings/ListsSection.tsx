import { ChevronDown, ChevronUp, RotateCcw, Search, Star, X } from "lucide-react";
import { NAV, DEFAULT_FAVORITES } from "../../../data/nav";
import { RES } from "../../../data/registry";
import { useApp } from "../../../store/app";
import { kbd } from "../../../lib/platform";
import { Btn, IconBtn, inputCls } from "../../../ui/prims";
import { PanelTitle } from "../../../ui/panel";
import { Segmented } from "../../../ui/Segmented";

const CARD = "rounded-[10px] border border-[var(--panel-border)] bg-[var(--panel-bg)]";
const HEADER = "border-b border-[var(--border-subtle)] px-3 py-2.5";

const titleOf = (key: string) => RES[key]?.title ?? NAV.flatMap((group) => group.items).find((item) => item.key === key)?.title ?? key;

export function ListsSection() {
  return (
    <div className="space-y-4">
      <Favourites />
      <FilterMemory />
    </div>
  );
}

function Favourites() {
  const favorites = useApp((s) => s.favorites);
  const addFavorite = useApp((s) => s.addFavorite);
  const removeFavorite = useApp((s) => s.removeFavorite);
  const moveFavorite = useApp((s) => s.moveFavorite);
  const resetFavorites = useApp((s) => s.resetFavorites);
  const isFavourite = (key: string) => favorites.includes(key);
  const toAdd = NAV.map((group) => ({ title: group.title, items: group.items.filter((item) => !isFavourite(item.key)) })).filter((group) => group.items.length > 0);
  const groupOf = (key: string) => NAV.find((group) => group.items.some((item) => item.key === key))?.title;

  return (
    <section className={CARD}>
      <div className={HEADER}>
        <PanelTitle icon={Star}>Избранное</PanelTitle>
        <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-2)]">
          Разделы, которые всегда под рукой в сайдбаре. Первые девять открываются сочетанием {kbd("1")}–{kbd("9")}.
        </p>
      </div>
      <div className="p-3">
        {favorites.length === 0 ? (
          <p className="rounded-md border border-dashed border-[var(--border)] px-3 py-4 text-center text-[12px] text-[var(--text-2)]">
            В избранном ничего нет. Добавьте раздел ниже — он появится в сайдбаре.
          </p>
        ) : (
          <ol aria-label="Разделы в избранном" className="space-y-0.5">
            {favorites.map((key, index) => (
              <li key={key} className="flex h-8 items-center gap-1 rounded-md border-b border-[var(--border-subtle)] px-2 last:border-b-0 hover:bg-[var(--bg-hover)]">
                <span className="mono w-8 shrink-0 text-[10.5px] text-[var(--text-3)]">{index < 9 ? kbd(`${index + 1}`) : ""}</span>
                <span className="min-w-0 flex-1 truncate text-[12.5px]">{titleOf(key)}</span>
                <span className="hidden shrink-0 truncate text-[10.8px] text-[var(--text-3)] @sm:inline">{groupOf(key)}</span>
                <IconBtn className="h-7 w-7" title="Выше" disabled={index === 0} onClick={() => moveFavorite(key, -1)}>
                  <ChevronUp size={13} />
                </IconBtn>
                <IconBtn className="h-7 w-7" title="Ниже" disabled={index === favorites.length - 1} onClick={() => moveFavorite(key, 1)}>
                  <ChevronDown size={13} />
                </IconBtn>
                <IconBtn className="h-7 w-7" title="Убрать из избранного" onClick={() => removeFavorite(key)}>
                  <X size={13} />
                </IconBtn>
              </li>
            ))}
          </ol>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <div className="w-[230px] max-w-full shrink-0">
            <select
              aria-label="Добавить в избранное"
              className={inputCls}
              value=""
              disabled={toAdd.length === 0}
              onChange={(event) => { if (event.target.value) addFavorite(event.target.value); }}
            >
              <option value="" disabled>{toAdd.length ? "Добавить раздел…" : "Все разделы уже в избранном"}</option>
              {toAdd.map((group) => (
                <optgroup key={group.title} label={group.title}>
                  {group.items.map((item) => (
                    <option key={item.key} value={item.key}>{titleOf(item.key)}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
          <Btn
            disabled={favorites.join("\n") === DEFAULT_FAVORITES.join("\n")}
            title="Pods, Deployments и Services"
            onClick={resetFavorites}
          >
            <RotateCcw size={12} />
            Вернуть стандартный набор
          </Btn>
        </div>
      </div>
    </section>
  );
}

const FILTER_MEMORY_HELP = {
  tab: "Закреплённая вкладка помнит свой поиск и выбор namespace. У списка без закрепления они сбрасываются при переходе к другому.",
  shared: "Один поиск и один выбор namespace для всех списков: они остаются, когда вы переключаетесь, а вкладки их не запоминают.",
} as const;

function FilterMemory() {
  const filterMemory = useApp((s) => s.filterMemory);
  const setFilterMemory = useApp((s) => s.setFilterMemory);

  return (
    <section className={CARD}>
      <div className={HEADER}>
        <PanelTitle icon={Search}>Поиск и namespace</PanelTitle>
        <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-2)]">
          Что происходит с текстом поиска, его режимами и выбором namespace, когда вы переходите от одного списка к другому.
        </p>
      </div>
      <div className="space-y-2 p-3">
        <Segmented
          value={filterMemory}
          onChange={setFilterMemory}
          options={[
            { value: "tab", label: "По вкладкам" },
            { value: "shared", label: "Общие для всех" },
          ]}
        />
        <p className="text-[11.5px] leading-relaxed text-[var(--text-2)]">{FILTER_MEMORY_HELP[filterMemory]}</p>
      </div>
    </section>
  );
}
