import { clsx } from "clsx";

export function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex rounded-lg bg-[var(--bg-app)] p-0.5 hairline">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={clsx(
            "h-8 flex-1 rounded-md text-[12px] font-medium transition-colors",
            value === option.value ? "bg-[var(--bg-content)] text-[var(--accent)] shadow-sm" : "text-[var(--text-2)] hover:text-[var(--text)]",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
