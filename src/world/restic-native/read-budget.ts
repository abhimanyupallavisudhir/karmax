/**
 * Bytes of file reads in flight in this process (fetched pack bytes, then
 * their plaintext until the stream has passed it on), held under a cap
 * (`KARMAX_RESTIC_NATIVE_READ_MB`, default 256) shared by every stream.
 *
 * A stream holds one lease per group of blobs it reads. The group it needs
 * next waits for room, in turn; reads ahead are taken only when the cap has
 * room now, and only up to half of it. A lease is *lent* back while nothing
 * depends on it right now: a read ahead, at any time; the group being sent,
 * while the stream waits for its consumer (a paused video, a slow client).
 * A read that waits takes lent leases back (the holder drops those bytes and
 * fetches them again when it needs them), reads ahead first, then the
 * longest-idle; a group being sent is taken back only once its consumer has
 * not pulled for PARKED_MS, so streams that are being read do not thrash.
 * So a paused stream never makes another read wait more than PARKED_MS plus
 * the store reads in flight. What is bounded: the leases held never exceed
 * the cap, and a lease taken back leaves its bytes unreachable (the reader
 * keeps them only where `revoke` clears them). Outside the budget, each
 * consumer that stopped pulling keeps its stream's buffer (one highWaterMark)
 * and the one piece its reader last yielded (≤ 1 MiB): so memory is at most
 * the cap plus that per paused consumer (wiki features/resource-storage §
 * Native reader). A weight larger than the cap takes the whole cap.
 */

/** How long a group being sent must have waited for its consumer before a
 * waiting read may take it back. */
export const PARKED_MS = 250;

export class ReadLease {
  /** Set while lent: makes the bytes unreachable and calls `release` (now,
   * or once a store read it aborts has stopped). */
  revoke?: () => void;
  /** When it was lent. */
  since = 0;
  private released = false;
  constructor(private readonly budget: ReadBudget, public weight: number, public ahead: boolean) {}

  /** Hold less (part of what was counted is gone, e.g. pack bytes once decrypted). */
  shrink(weight: number): void {
    if (this.released || weight >= this.weight) return;
    this.budget.give(this.weight - weight);
    this.weight = weight;
  }

  /** A read ahead becomes the group needed next: no longer counted as ahead. */
  promote(): void {
    if (!this.ahead) return;
    this.budget.aheadHeld -= this.released ? 0 : this.weight;
    this.ahead = false;
  }

  /** Until `keep`, a waiting read may take this lease back through `revoke`. */
  lend(revoke: () => void): void {
    if (this.released) return;
    this.revoke = revoke;
    this.since = Date.now();
    this.budget.lent.add(this);
    this.budget.drain();
  }

  /** No longer lent. */
  keep(): void {
    this.revoke = undefined;
    this.budget.lent.delete(this);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.keep();
    this.budget.freeing.delete(this);
    if (this.ahead) this.budget.aheadHeld -= this.weight;
    this.budget.give(this.weight);
  }
}

export class ReadBudget {
  private used = 0;
  /** @internal Leases taken back whose bytes are not released yet. */
  readonly freeing = new Set<ReadLease>();
  private waiting: Array<{ weight: number; grant: (lease: ReadLease) => void }> = [];
  private timer?: NodeJS.Timeout;
  /** @internal Leases a waiting read may take back. */
  readonly lent = new Set<ReadLease>();
  /** @internal Weight held by reads ahead. */
  aheadHeld = 0;
  /** The most ever held at once (tests, benchmarks). */
  peak = 0;
  /** Leases taken back so far (tests, benchmarks). */
  revoked = 0;
  constructor(private readonly cap = () => Number(process.env.KARMAX_RESTIC_NATIVE_READ_MB || 256) * 1024 * 1024) {}

  get held(): number { return this.used; }

  /** A read ahead of `weight`, if it fits now (and within half the cap). */
  tryAhead(weight: number): ReadLease | undefined {
    const cap = this.cap(), taken = Math.min(weight, cap);
    if (this.waiting.length || this.used + taken > cap || this.aheadHeld + taken > cap / 2) return undefined;
    this.aheadHeld += taken;
    return this.take(taken, true);
  }

  /** The group needed next: `weight`, once there is room (in turn); rejects
   * when `signal` aborts first. */
  acquire(weight: number, signal?: AbortSignal): Promise<ReadLease> {
    const taken = Math.min(weight, this.cap());
    if (!this.waiting.length && this.used + taken <= this.cap()) return Promise.resolve(this.take(taken, false));
    return new Promise<ReadLease>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const waiter = { weight: taken, grant: (lease: ReadLease) => { signal?.removeEventListener('abort', abort); resolve(lease); } };
      const abort = () => {
        const at = this.waiting.indexOf(waiter);
        if (at >= 0) { this.waiting.splice(at, 1); reject(signal!.reason); this.drain(); }
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.waiting.push(waiter);
      this.drain();
    });
  }

  /** @internal */
  give(weight: number): void {
    this.used -= weight;
    this.drain();
  }

  private take(weight: number, ahead: boolean): ReadLease {
    this.used += weight;
    if (this.used > this.peak) this.peak = this.used;
    return new ReadLease(this, weight, ahead);
  }

  /** Grant waiting reads in turn, taking lent leases back for the first one. */
  drain(): void {
    while (this.waiting.length) {
      const next = this.waiting[0]!;
      if (this.used + next.weight > this.cap() && this.used > 0) { this.reclaim(next.weight); return; }
      this.waiting.shift();
      next.grant(this.take(next.weight, false));
    }
  }

  /** Take back lent leases until `weight` will fit once they are released. */
  private reclaim(weight: number): void {
    const now = Date.now();
    let coming = 0;
    for (const lease of this.freeing) coming += lease.weight;
    const candidates = [...this.lent].sort((a, b) => a.since - b.since);
    let wake = Infinity;
    for (const lease of candidates) {
      if (this.used - coming + weight <= this.cap()) break;
      if (!lease.ahead && now - lease.since < PARKED_MS) { wake = Math.min(wake, lease.since + PARKED_MS); continue; }
      const revoke = lease.revoke!;
      lease.keep();
      this.freeing.add(lease);
      coming += lease.weight;
      this.revoked++;
      revoke();
    }
    // A group being sent that becomes old enough to take back later.
    if (wake < Infinity && this.used - coming + weight > this.cap() && !this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.drain(); }, Math.max(1, wake - now));
      this.timer.unref();
    }
  }
}

/** The process's budget for native file reads. */
export const readBudget = new ReadBudget();
