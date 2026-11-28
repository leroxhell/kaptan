import { clsx } from "clsx";
import { REGEXP_HELP } from "../lib/searchPattern";

export function RegexToggle({ enabled, onChange, disabled = false, help = "" }: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
  disabled?: boolean;
  help?: string;
}) {
  return <button
    type="button"
    aria-label="Поиск по regexp"
    aria-pressed={enabled}
    disabled={disabled}
    title={disabled ? "Ссылки на ресурсы открываются напрямую; Regexp не применяется." : `${REGEXP_HELP}${help ? `\n${help}` : ""}`}
    onClick={() => onChange(!enabled)}
    className={clsx("h-6 w-7 shrink-0 rounded border font-mono text-[13px] font-semibold disabled:opacity-40", enabled
      ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
      : "border-transparent text-[var(--text-3)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]")}
  >.*</button>;
}
