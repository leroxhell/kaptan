import { clsx } from "clsx";

export function SearchScopeToggle({ allFields, onChange, label, nameLabel = "Имя", nameHint }: {
  allFields: boolean;
  onChange: (all: boolean) => void;
  label: string;
  nameLabel?: string;
  nameHint?: string;
}) {
  return <div role="group" aria-label={label} className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md border border-[var(--panel-border)] bg-[var(--panel-bg)] p-0.5 text-[11px] font-medium">
    {[false, true].map((all) => <button key={String(all)} type="button" aria-pressed={allFields === all}
      title={all ? "Искать во всех индексированных полях ресурса." : nameHint ?? "Искать по имени ресурса."}
      onClick={() => onChange(all)}
      className={clsx("h-full rounded px-2 outline-none transition-colors focus-visible:ring-1 focus-visible:ring-[var(--accent)] whitespace-nowrap", allFields === all
        ? "bg-[var(--bg-content)] text-[var(--text)] shadow-sm"
        : "text-[var(--text-3)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-2)]")}
    >{all ? "Все поля" : nameLabel}</button>)}
  </div>;
}
