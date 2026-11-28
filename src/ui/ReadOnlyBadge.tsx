import { ShieldCheck } from "lucide-react";

export function ReadOnlyBadge() {
  return (
    <span className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--green-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--green)]">
      <ShieldCheck size={11} />
      Только чтение
    </span>
  );
}
