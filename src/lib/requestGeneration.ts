export interface RequestLease {
  signal: AbortSignal;
  isLatest: () => boolean;
  isCurrent: () => boolean;
  finish: () => void;
}

export class RequestGeneration {
  private generation = 0;
  private active?: { generation: number; controller: AbortController; timer?: ReturnType<typeof setTimeout> };

  begin(timeoutMs = 30_000): RequestLease {
    this.invalidate();
    const generation = this.generation;
    const controller = new AbortController();
    const timer = timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error("Запрос не дождался ответа")), timeoutMs)
      : undefined;
    const active = { generation, controller, timer };
    this.active = active;

    return {
      signal: controller.signal,
      isLatest: () => this.active === active && this.generation === generation,
      isCurrent: () => this.active === active && this.generation === generation && !controller.signal.aborted,
      finish: () => {
        if (timer) clearTimeout(timer);
        if (this.active === active) this.active = undefined;
      },
    };
  }

  invalidate() {
    this.generation += 1;
    if (this.active?.timer) clearTimeout(this.active.timer);
    this.active?.controller.abort();
    this.active = undefined;
  }
}
