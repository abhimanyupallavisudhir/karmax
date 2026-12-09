/**
 * Bytes of file reads in flight in this process (fetched pack bytes and their
 * plaintext, until the reader has passed them on), held under a cap
 * (`KARMAX_RESTIC_NATIVE_READ_MB`, default 256) shared by every stream. A
 * stream waits only for the part it needs next; reads ahead are taken only
 * when the cap has room, so streams that are slow to drain never stall the
 * others beyond it. A weight larger than the cap takes the whole cap.
 */
export class ReadBudget {
  private used = 0;
  private waiting: Array<{ weight: number; grant: () => void }> = [];
  /** The most ever held at once (tests, benchmarks). */
  peak = 0;
  constructor(private readonly cap = () => Number(process.env.KARMAX_RESTIC_NATIVE_READ_MB || 256) * 1024 * 1024) {}

  get held(): number { return this.used; }

  /** Take `weight` now if it fits; the weight actually taken (to release), or undefined. */
  tryAcquire(weight: number): number | undefined {
    const taken = Math.min(weight, this.cap());
    if (this.waiting.length || this.used + taken > this.cap()) return undefined;
    this.take(taken);
    return taken;
  }

  /** Take `weight`, waiting for room (in turn); rejects when `signal` aborts first. */
  acquire(weight: number, signal?: AbortSignal): Promise<number> {
    const now = this.tryAcquire(weight);
    if (now !== undefined) return Promise.resolve(now);
    const taken = Math.min(weight, this.cap());
    return new Promise<number>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const waiter = { weight: taken, grant: () => { signal?.removeEventListener('abort', abort); resolve(taken); } };
      const abort = () => {
        const at = this.waiting.indexOf(waiter);
        if (at >= 0) { this.waiting.splice(at, 1); reject(signal!.reason); this.drain(); }
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.waiting.push(waiter);
    });
  }

  release(taken: number): void {
    this.used -= taken;
    this.drain();
  }

  private take(weight: number): void {
    this.used += weight;
    if (this.used > this.peak) this.peak = this.used;
  }

  private drain(): void {
    while (this.waiting.length) {
      const next = this.waiting[0]!;
      if (this.used + next.weight > this.cap() && this.used > 0) return;
      this.waiting.shift();
      this.take(next.weight);
      next.grant();
    }
  }
}

/** The process's budget for native file reads. */
export const readBudget = new ReadBudget();
