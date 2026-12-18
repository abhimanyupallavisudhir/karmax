import { AsyncResource } from 'node:async_hooks';
import { DATABASE_ADMISSION_WAIT_MS, DATABASE_MAX_PENDING, DatabaseCapacityError, DatabaseQueueTimeoutError } from './async-sql.js';
import { LiveWaits } from '../util/live-waits.js';

export { DatabaseQueueTimeoutError };

interface Entry {
  start: () => void;
  expire: (waitedMs: number) => void;
}

/** Admits mutation boundaries `concurrency` at a time (one: serialized)
 * without retaining expired requests behind a slow operation. Only waiting
 * work expires: an active write must return its actual commit/rollback result,
 * never an ambiguous admission timeout. A wait is charged only for time the
 * event loop ran (`LiveWaits`): a process that stood still has not been
 * kept waiting by the work ahead of it. */
export class DatabaseQueue {
  private entries: Entry[] = [];
  private active = 0;
  private closing = false;
  private idle: Array<() => void> = [];
  private readonly maxPending: number;
  private readonly waitTimeoutMs: number;
  private readonly concurrency: number;
  /** When each running operation started, for an expiry to say what it waited behind. */
  private readonly running = new Set<{ at: number }>();
  private readonly deadlines: LiveWaits<Entry>;

  constructor(options: { maxPending?: number; waitTimeoutMs?: number; concurrency?: number } = {}) {
    this.maxPending = options.maxPending ?? DATABASE_MAX_PENDING;
    this.waitTimeoutMs = options.waitTimeoutMs ?? DATABASE_ADMISSION_WAIT_MS;
    this.concurrency = options.concurrency ?? 1;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1) throw new Error('database queue concurrency must be a positive integer');
    if (!Number.isSafeInteger(this.maxPending) || this.maxPending < 1
      || !Number.isSafeInteger(this.waitTimeoutMs) || this.waitTimeoutMs < 1 || this.waitTimeoutMs > 2_147_483_647)
      throw new Error('database queue limits must be positive integers within timer bounds');
    this.deadlines = new LiveWaits<Entry>(this.waitTimeoutMs, (entry, waitedMs) => {
      const index = this.entries.indexOf(entry);
      if (index < 0) return;
      this.entries.splice(index, 1);
      entry.expire(waitedMs);
    });
  }

  get waiting(): number { return this.entries.length; }
  get pending(): number { return this.entries.length + this.active; }

  enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('database is closing'));
    if (this.pending >= this.maxPending) return Promise.reject(new DatabaseCapacityError(`${this.entries.length} waiting and ${this.active} running`));
    // A queued operation belongs to its caller, not the request that happens
    // to finish before it and pump the queue (auth, timing and transaction ALS).
    const bound = AsyncResource.bind(operation);
    return new Promise<T>((resolve, reject) => {
      const started = { at: 0 };
      const finish = () => { this.active--; this.running.delete(started); this.pump(); };
      const entry: Entry = {
        expire: (waitedMs) => reject(new DatabaseQueueTimeoutError(this.behind(waitedMs))),
        start: () => {
          started.at = performance.now();
          this.running.add(started);
          void Promise.resolve().then(bound).then(
            value => { finish(); resolve(value); },
            error => { finish(); reject(error); },
          );
        },
      };
      this.entries.push(entry);
      if (this.active >= this.concurrency) this.deadlines.add(entry);
      this.pump();
    });
  }

  private pump(): void {
    while (this.active < this.concurrency) {
      const entry = this.entries.shift();
      if (!entry) {
        if (!this.active) for (const resolve of this.idle.splice(0)) resolve();
        return;
      }
      this.deadlines.delete(entry);
      this.active++;
      entry.start();
    }
  }

  /** "waited 5.0 s behind 7 running (longest 6.2 s), 3 more waiting". */
  private behind(waitedMs: number): string {
    const now = performance.now();
    const longest = Math.max(0, ...[...this.running].map(({ at }) => now - at));
    return `waited ${seconds(waitedMs)} behind ${this.active} running (longest ${seconds(longest)})`
      + (this.entries.length ? `, ${this.entries.length} more waiting` : '');
  }

  /** Stop admission and drain work already accepted, including its deadlines. */
  async close(): Promise<void> {
    this.closing = true;
    if (this.pending) await new Promise<void>(resolve => this.idle.push(resolve));
  }
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
