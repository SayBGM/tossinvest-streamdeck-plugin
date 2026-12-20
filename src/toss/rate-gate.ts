export interface RateGateOptions {
  readonly now?: () => number;
  readonly delay?: (milliseconds: number) => Promise<void>;
}

export class RateGate {
  private readonly now: () => number;
  private readonly delay: (milliseconds: number) => Promise<void>;
  private tail = Promise.resolve();
  private nextAt = 0;
  private serverIntervalMs = 0;

  constructor(private readonly intervalMs: number, options: RateGateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.delay = options.delay ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  /** The server can temporarily lower a group's advertised quota. */
  observeLimit(header: string | null, requestStart: number): void {
    const tps = Number(header);
    if (Number.isSafeInteger(tps) && tps > 0) this.serverIntervalMs = Math.ceil(1_000 / tps);
    this.nextAt = requestStart + Math.max(this.intervalMs, this.serverIntervalMs);
  }

  defer(milliseconds: number): void {
    this.nextAt = Math.max(this.nextAt, this.now() + milliseconds);
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const queued = this.tail.then(async () => {
      const waitMs = Math.max(0, this.nextAt - this.now());
      if (waitMs > 0) await this.delay(waitMs);
      this.nextAt = this.now() + Math.max(this.intervalMs, this.serverIntervalMs);
      return operation();
    });
    this.tail = queued.then(() => undefined, () => undefined);
    return queued;
  }
}
