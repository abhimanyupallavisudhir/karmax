import { randomUUID } from 'node:crypto';
import { AsyncInterval } from '../util/async-interval.js';
import type { ChangeNotice, ChangeNotices } from './change-notices.js';

/** What the relay needs of the Store. */
export interface NoticeStore {
  appendChangeNotice(origin: string, notice: string): Promise<void>;
  latestChangeNoticeSeq(): Promise<number>;
  changeNoticesAfter(seq: number, limit?: number): Promise<{ seq: number; origin: string; notice: string }[]>;
  pruneChangeNotices(before: number): Promise<number>;
}

/** How long a notice is kept for the other gateways: they are hints, read within a second. */
const RETAIN_MS = 3_600_000;
/** Rows numbered before the cursor but committed after it was read (a slow
 * transaction) are still seen: the relay re-reads this far back, once each. */
const LOOKBACK_SEQ = 20;

/**
 * Change notices between gateways (wiki features/live-updates, planned/deploy-drain).
 * A notice says "a page showing this scope should re-read it"; most writes say
 * nothing else, and they are made where the request is served. When two apps
 * serve one installation — the old one draining its agent turns beside the new
 * one at a deploy, whose browsers are all on the new one — a turn's Status card
 * update, made through the old gateway, must still reach those browsers. So
 * each gateway records what it publishes in `change_notices`, and publishes,
 * on its own sockets, what the others recorded: within `intervalMs`.
 *
 * Only while another app runs beside this one (`active`: a drain, either
 * side): one app alone has no one to tell, so it neither writes nor reads the
 * table, and its database sees no more than before the drain existed.
 */
export class ChangeNoticeRelay {
  readonly origin = randomUUID();
  private cursor = 0;
  private seen = new Set<number>();
  private poll?: AsyncInterval;
  private lastPrune = 0;
  /** Relaying now: another app runs beside this one. */
  private on = false;

  constructor(private store: NoticeStore, private changes: ChangeNotices,
    private options: { intervalMs?: number; now?: () => number; active?: () => boolean } = {}) {}

  /** Record a notice this gateway published, for the others. Best effort: a lost one is a page that re-reads later. */
  share(notice: ChangeNotice): void {
    if (!this.on) return;
    void this.store.appendChangeNotice(this.origin, JSON.stringify(notice)).catch(() => undefined);
  }

  async start(): Promise<void> {
    await this.follow();
    this.poll = new AsyncInterval(() => this.pass(), this.options.intervalMs ?? 500,
      (error) => console.warn('[change notices] relay failed (the next pass retries):', error instanceof Error ? error.message : String(error)));
    this.poll.unref();
    void this.poll.run();
  }

  /** Whether to relay now; on turning on, read from the newest notice on. */
  private async follow(): Promise<boolean> {
    if (!(this.options.active?.() ?? true)) { this.on = false; return false; }
    if (!this.on) {
      this.cursor = await this.store.latestChangeNoticeSeq();
      this.seen.clear();
      this.on = true;
    }
    return true;
  }

  /** One read of what the other gateways published since the last. */
  async pass(): Promise<void> {
    if (!(await this.follow())) return;
    const rows = await this.store.changeNoticesAfter(Math.max(0, this.cursor - LOOKBACK_SEQ), 1_000);
    for (const row of rows) {
      if (this.seen.has(row.seq)) continue;
      this.seen.add(row.seq);
      this.cursor = Math.max(this.cursor, row.seq);
      if (row.origin === this.origin) continue;
      try { this.changes.publish(JSON.parse(row.notice) as ChangeNotice); } catch { /* not a notice */ }
    }
    for (const seq of this.seen) if (seq <= this.cursor - LOOKBACK_SEQ) this.seen.delete(seq);
    const now = (this.options.now ?? Date.now)();
    if (now - this.lastPrune > 600_000) {
      this.lastPrune = now;
      await this.store.pruneChangeNotices(now - RETAIN_MS);
    }
  }

  async stop(): Promise<void> { await this.poll?.stop(); }
}
