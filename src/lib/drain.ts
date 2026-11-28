import type { DrainPreview } from "./api";

export function drainIncomplete(p: DrainPreview): boolean {
  const inspection = p.inspection;
  return !inspection || inspection.errors.length > 0 || inspection.pods.some((pod) => pod.unknown.length > 0);
}

export function drainRisky(p: DrainPreview): boolean {
  const inspection = p.inspection;
  return (p.unmanaged?.length ?? 0) > 0 || !!inspection?.pods.some((pod) => pod.warnings.length > 0 || pod.pdbs.some((pdb) => pdb.disruptionsAllowed === 0));
}

export function evictedUids(p: DrainPreview): string[] {
  return [...p.approvedUids].sort();
}

export function sameEvictions(reviewed: DrainPreview, fresh: DrainPreview): boolean {
  if (reviewed.nodeUid !== fresh.nodeUid) return false;
  const before = evictedUids(reviewed);
  const after = evictedUids(fresh);
  return before.length === after.length && before.every((uid, index) => uid === after[index]);
}

const PREVIEWS_AT_ONCE = 4;
let computing = 0;
const waiting: (() => void)[] = [];

export function limitedPreview<T>(task: () => Promise<T>): Promise<T> {
  const start = computing < PREVIEWS_AT_ONCE ? Promise.resolve() : new Promise<void>((resolve) => { waiting.push(resolve); });
  return start.then(async () => {
    computing++;
    try { return await task(); }
    finally { computing--; waiting.shift()?.(); }
  });
}

export const DRAIN_PREVIEW_NOTE =
  "Предпросмотр — снимок состояния. Лимит PDB общий для всех подходящих Pod и может измениться; это не гарантия evict. Размещение на других нодах, подключение CSI и доступность приложений не моделируются. Если появятся Pod с новыми UID, drain остановится для повторной проверки.";
