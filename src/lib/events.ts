export function eventLastSeen(event: any): string | undefined {
  return event?.series?.lastObservedTime ?? event?.lastTimestamp ?? event?.eventTime ?? event?.metadata?.creationTimestamp ?? undefined;
}

export function eventLastSeenMs(event: any): number {
  const time = Date.parse(eventLastSeen(event) ?? "");
  return Number.isNaN(time) ? 0 : time;
}

export function eventCount(event: any): number {
  const count = Number(event?.series?.count ?? event?.count ?? 1);
  return Number.isFinite(count) && count > 0 ? count : 1;
}
