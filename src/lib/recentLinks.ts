export class RecentLinks {
  private seen = new Map<string, number>();
  accept(url: string, now = Date.now()): boolean {
    for (const [key, time] of this.seen) if (now - time >= 2_000) this.seen.delete(key);
    if (this.seen.has(url)) return false;
    this.seen.set(url, now);
    if (this.seen.size > 100) this.seen.delete(this.seen.keys().next().value!);
    return true;
  }
}
