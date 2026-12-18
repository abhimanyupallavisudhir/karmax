/**
 * Deadlines for waits that are charged only for time this thread's event loop
 * was running (tavya-error 67fdc0137fcaceba, 2026-12-18).
 *
 * A wait bounded by a plain `setTimeout` counts a frozen process (a long
 * synchronous step, a major GC) as waiting: its timer fires the moment the
 * loop runs again, in the timers phase, before the poll phase reads what the
 * database answered meanwhile. So when the gateway's loop stood still for
 * 11 s after a boot, every statement queued for a connection was refused as
 * "database request expired before execution" though the database had been
 * idle all along, and the lifecycle sweep and startup maintenance failed with
 * it. Here one ticker per set of waits charges each tick at most
 * `2 × tick` (a tick is ≤ budget / 10): a stall costs a wait a fifth of its
 * budget at most, while a database that keeps every connection busy still
 * runs it out on time.
 */
export class LiveWaits<T> {
  private readonly waits = new Map<T, { since: number; charged: number }>();
  private timer: NodeJS.Timeout | undefined;
  private lastTick = 0;
  private readonly tickMs: number;

  /** `budgetMs`: how much running time a wait may use before `expire` is told of it (and it is forgotten). */
  constructor(private readonly budgetMs: number, private readonly expire: (item: T, waitedMs: number) => void, options: { tickMs?: number } = {}) {
    if (!(budgetMs > 0)) throw new Error('a wait budget must be positive');
    // A tick is at most a tenth of the budget, so a stall (charged two ticks) costs at most a fifth of it.
    this.tickMs = Math.max(1, Math.min(options.tickMs ?? 100, budgetMs / 10));
  }

  get size(): number { return this.waits.size; }

  add(item: T): void {
    const now = performance.now();
    if (!this.timer) {
      this.lastTick = now;
      this.timer = setInterval(() => this.tick(), this.tickMs);
      this.timer.unref?.();
    }
    this.waits.set(item, { since: now, charged: 0 });
  }

  /** The wait ended (admitted, or given up by its caller): no deadline for it any more. */
  delete(item: T): void {
    this.waits.delete(item);
    if (!this.waits.size) this.stop();
  }

  /** Running time charged to a wait so far (for a message saying how long it waited). */
  charged(item: T): number | undefined { return this.waits.get(item)?.charged; }

  private tick(): void {
    const now = performance.now();
    const cap = 2 * this.tickMs;
    const from = this.lastTick;
    this.lastTick = now;
    const expired: Array<[T, number]> = [];
    for (const [item, wait] of this.waits) {
      wait.charged += Math.min(now - Math.max(from, wait.since), cap);
      if (wait.charged >= this.budgetMs) expired.push([item, wait.charged]);
    }
    for (const [item, charged] of expired) {
      this.delete(item);
      this.expire(item, charged);
    }
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
