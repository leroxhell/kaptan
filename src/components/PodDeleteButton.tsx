import { useRef, useState } from "react";
import { ChevronDown, LogOut, Trash2 } from "lucide-react";
import { Dropdown, MenuItem } from "../ui/prims";
import { confirmPodEviction, confirmResourceDelete } from "./actions";
import type { ObjRef } from "../store/app";

export function PodDeleteButton({ objRef, disabled }: { objRef: ObjRef; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      <div className="inline-flex h-7 shrink-0 overflow-hidden rounded-md border border-[var(--red-soft)]">
        <button
          type="button"
          disabled={disabled}
          aria-label="Delete Pod"
          title="Delete Pod"
          onClick={() => confirmResourceDelete(objRef, "Pod")}
          className="inline-flex h-7 w-7 items-center justify-center text-[var(--red)] transition-colors hover:bg-[var(--red-soft)] disabled:pointer-events-none disabled:opacity-40"
        >
          <Trash2 size={14} />
        </button>
        <button
          ref={anchorRef}
          type="button"
          disabled={disabled}
          aria-label="Delete или Evict для Pod"
          aria-haspopup="menu"
          aria-expanded={open}
          title="Delete или Evict для Pod"
          onClick={() => setOpen((value) => !value)}
          className="inline-flex h-7 w-5 items-center justify-center border-l border-[var(--red-soft)] text-[var(--red)] transition-colors hover:bg-[var(--red-soft)] disabled:pointer-events-none disabled:opacity-40"
        >
          <ChevronDown size={11} />
        </button>
      </div>
      <Dropdown open={open} onClose={() => setOpen(false)} anchor={anchorRef} align="right" width={238}>
        <div
          onClick={() => {
            setOpen(false);
          }}
        >
          <MenuItem danger icon={<Trash2 size={13} />} onClick={() => confirmResourceDelete(objRef, "Pod")}>
            Delete Pod…
          </MenuItem>
          <MenuItem danger icon={<LogOut size={13} />} onClick={() => confirmPodEviction(objRef)}>
            Evict Pod (с учётом PDB)…
          </MenuItem>
        </div>
      </Dropdown>
    </>
  );
}

