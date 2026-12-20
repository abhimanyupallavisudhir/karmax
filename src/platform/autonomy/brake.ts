/**
 * The burst brake (decide()'s step 5; wiki features/autonomy § Burst brake): a
 * task that suddenly does many outward things as its person without asking —
 * more than `BURST.actions` in `BURST.windowMs`, or writes to more than
 * `BURST.recipients` people new to the person's agents — is paused, and its
 * person gets one card. Until they answer, that task's outward actions wait on
 * that card (reads go on); "Let it go on" ends the spike (counting starts
 * again), "Keep it paused" refuses its outward actions until they let it go on
 * from Profile → Autonomy.
 *
 * Counted per task tree, not per person: at its root, the topmost task acting
 * for the person (decide()'s task chain), so its sub-tasks and forks count with
 * it — a task cannot escape the count by spawning more (each would start at
 * nought) — and the whole tree waits on one card naming the root. A person's
 * several separate tasks are separate trees: their honest work together never
 * trips one count and pauses whichever happened to be last.
 *
 * Counting is in memory, per tree, loaded once per process from the log
 * (`agent_actions`, the (root_id, at) index) — so it is right across restarts
 * — and the pause is kv `autonomy:brake:<person>:<root>` (compare-and-set: one
 * card even when two processes trip it at once), read again at most every
 * BRAKE_REREAD_MS so a trip, Keep paused or release in another process reaches
 * this one. Counts are per process: while two run (a deploy drain) each counts
 * its own share. Checks of one tree are serialized in this process.
 */
import type { Store } from '../../store/db.js';
import type { Actor } from './decide.js';
import { normalizeRecipients, type AgentActions } from './actions.js';
import { CACHE_MS } from './tables.js';

/** The thresholds: more than this many outward actions, or new recipients, in the window. */
export const BURST = Object.freeze({ actions: 20, recipients: 10, windowMs: 10 * 60_000 });
export const brakeKey = (owner: string, root: string) => `autonomy:brake:${owner}:${root}`;
const brakePrefix = (owner: string) => `autonomy:brake:${owner}:`;

/**
 * A task tree's brake (counted at its root: the topmost task acting for the person; its sub-tasks and forks count
 * with it): tripped (`paused`, waiting on its card; no card: one is made at its next outward action), kept paused by
 * the person (`held`), or let go on at `since`. `cardTask`: the task its card is on (the one whose action tripped it).
 */
export interface BrakeRecord {
  owner: string; taskId: string; state: 'paused' | 'held' | 'clear'; at: number; since?: number;
  card?: { id: string; text: string }; cardTask?: string; actions?: number; recipients?: number; by?: string; summary?: string;
  /** Paused, and a process is making its card since then: another process's trip waits on that card (one per spike). */
  making?: number;
}
/** Makes the brake's one card for a spike (the gateway: an approval card on the task); its id, and what the agent is told. */
export type BrakeCard = (input: { actor: Actor; owner: string; root: string; text: string; record: BrakeRecord }) => Promise<{ id: string; text: string }>;
/** The person let a paused tree go on (its card, Profile, or the brake switched off): its open card is answered, its task told. */
export type BrakeReleased = (record: BrakeRecord) => Promise<void>;
/** Whether a paused tree's card is still open: one that expired (its task ended, 7 days), was answered or is unknown is no answer. */
export type BrakeCardOpen = (record: BrakeRecord) => Promise<boolean>;
/** How long a trip waits on the card another process is making (then it makes none: the action asks on its own). */
export const MAKING_MS = 30_000;
const MAKING_POLL_MS = 50;
const MAKING_WAIT_MS = 3_000;

/**
 * How long a process trusts what it read of a brake record before reading it again (another process may trip or
 * release it): as long as it trusts the person's table, so both expire together and are read again in one round trip.
 */
export const BRAKE_REREAD_MS = CACHE_MS;

interface TaskCount { owner: string; taskId: string; times: number[]; fresh: Array<{ at: number; n: number }>; since: number; brake?: BrakeRecord; used: number; read: number;
  /** Its re-read in flight (prime's, beside the person's table; the check joins it). */
  reading?: Promise<void> }

export type BrakeCheck =
  | { pause: { card?: { id: string; text: string }; held?: true; summary: string } }
  | { fresh: number; at: number };

export class BurstBrake {
  private tasks = new Map<string, TaskCount>();
  private loading = new Map<string, Promise<TaskCount>>();
  private locks = new Map<string, Promise<unknown>>();
  private swept = 0;

  constructor(private store: Pick<Store, 'kvGet' | 'kvSet' | 'kvCompareAndSet' | 'kvEntries' | 'kvDelete'>, private actions: AgentActions,
    private options: { now?: () => number; card?: BrakeCard; released?: BrakeReleased; cardOpen?: BrakeCardOpen } = {}) {}

  private now() { return this.options.now?.() ?? Date.now(); }

  /** Set (or replace) who makes the card (the gateway, once its cards exist). */
  setCard(card: BrakeCard | undefined) { this.options.card = card; }
  /** Set who answers a released tree's card and tells its task (the gateway). */
  setReleased(released: BrakeReleased | undefined) { this.options.released = released; }

  private async read(owner: string, root: string): Promise<{ raw?: string; record?: BrakeRecord }> {
    const raw = await this.store.kvGet(brakeKey(owner, root));
    if (!raw) return {};
    try { return { raw, record: JSON.parse(raw) as BrakeRecord }; } catch { return { raw }; }
  }

  private async load(owner: string, root: string): Promise<TaskCount> {
    const key = `${owner}:${root}`;
    const cached = this.tasks.get(key);
    if (cached) { cached.used = this.now(); return cached; }
    let loading = this.loading.get(key);
    if (!loading) {
      loading = (async () => {
        // Both at once (one round trip's wait): the pause, and the window, cut at the pause's last release.
        const [{ raw, record }, all] = await Promise.all([this.read(owner, root), this.actions.window(owner, root, this.now() - BURST.windowMs)]);
        const since = Math.max(this.now() - BURST.windowMs, record?.since ?? 0);
        const rows = all.filter((row) => row.at >= since);
        const count: TaskCount = { owner, taskId: root, since, times: rows.map((r) => r.at), fresh: rows.filter((r) => r.fresh).map((r) => ({ at: r.at, n: r.fresh })),
          used: this.now(), read: this.now() };
        if (record && record.state !== 'clear') count.brake = await this.live(count, raw!, record);
        this.tasks.set(key, count);
        return count;
      })().finally(() => this.loading.delete(key));
      this.loading.set(key, loading);
    }
    return loading;
  }

  /** What another process did to this tree's brake (tripped, kept paused, released), at most BRAKE_REREAD_MS late. */
  private fresh(count: TaskCount): Promise<void> {
    if (count.reading) return count.reading;
    if (this.now() - count.read < BRAKE_REREAD_MS) return Promise.resolve();
    count.reading = this.reread(count).finally(() => { count.reading = undefined; });
    return count.reading;
  }

  private async reread(count: TaskCount): Promise<void> {
    const { raw, record } = await this.read(count.owner, count.taskId);
    count.read = this.now();
    if (record && record.state !== 'clear') { count.brake = await this.live(count, raw!, record); return; }
    count.brake = undefined;
    // Released elsewhere: its window starts again there, so here too.
    if (record?.since && record.since > count.since) {
      count.since = record.since;
      count.times = count.times.filter((at) => at >= record.since!);
      count.fresh = count.fresh.filter((f) => f.at >= record.since!);
    }
  }

  /**
   * A paused tree's card that is no longer open (expired with its task, or after 7 days; answered or gone without
   * the brake hearing) is dropped like a Cancel: the next outward action makes a fresh one. Checked as often as the
   * record is re-read, never more than once a second.
   */
  private async live(count: TaskCount, raw: string, record: BrakeRecord): Promise<BrakeRecord> {
    if (record.state !== 'paused' || !record.card || !this.options.cardOpen) return record;
    const open = await this.options.cardOpen(record).catch(() => true);
    if (open) return record;
    const { card: _card, making: _making, ...rest } = record;
    await this.store.kvCompareAndSet(brakeKey(count.owner, count.taskId), raw, JSON.stringify(rest));
    return rest;
  }

  /**
   * Load a tree's count, or read its record again once BRAKE_REREAD_MS old, ahead of its check: decide() calls it
   * beside the person's table, cached as long (tables.ts CACHE_MS), so the re-read shares that read's round trip.
   * Failures wait for the check.
   */
  prime(owner: string, root: string): Promise<void> {
    return this.load(owner, root).then((count) => this.fresh(count)).then(() => undefined, () => undefined);
  }

  /** One check at a time per tree (in this process). */
  private serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const before = this.locks.get(key) ?? Promise.resolve();
    const next = before.then(run, run);
    const settled = next.catch(() => undefined);
    this.locks.set(key, settled);
    void settled.then(() => { if (this.locks.get(key) === settled) this.locks.delete(key); });
    return next;
  }

  /**
   * An outward action decide() would allow, of a task whose tree's root is `root`: paused (its card, or kept paused),
   * or counted (with how many of its recipients are new, and when: `uncount` takes it back if it does not happen).
   * `on`: the person's switch; off, it is counted but never pauses. `happened`: a surface reports it after the fact —
   * counted whatever the brake says, never paused (the next one is).
   */
  check(owner: string, actor: Actor, recipients: readonly unknown[] | undefined, on: boolean, { root = actor.taskId, happened = false }: { root?: string; happened?: boolean } = {}): Promise<BrakeCheck> {
    // Many trees counted: forget idle ones, at most once a minute (a sweep walks them all).
    if (this.tasks.size > 512 && this.now() - this.swept > 60_000) { this.swept = this.now(); this.sweep(); }
    return this.serial(`${owner}:${root}`, async () => {
      const count = await this.load(owner, root);
      await this.fresh(count);
      if (!happened && on) {
        if (count.brake?.state === 'held') return { pause: { held: true, summary: count.brake.summary ?? '' } };
        if (count.brake?.state === 'paused') {
          // Its card stands; none (cancelled, or it could not be made): this action makes one.
          if (count.brake.card) return { pause: { card: count.brake.card, summary: count.brake.summary ?? '' } };
          return { pause: await this.trip(count, actor, { actions: count.brake.actions ?? 0, recipients: count.brake.recipients ?? 0, summary: count.brake.summary ?? '' }) };
        }
      }
      const now = this.now();
      const from = Math.max(now - BURST.windowMs, count.since);
      count.times = count.times.filter((at) => at >= from);
      count.fresh = count.fresh.filter((f) => f.at >= from);
      const named = normalizeRecipients(recipients);
      const known = named.length ? await this.actions.known(owner, named) : new Set<string>();
      const fresh = named.filter((r) => !known.has(r)).length;
      const actions = count.times.length + 1;
      const people = count.fresh.reduce((sum, f) => sum + f.n, 0) + fresh;
      if (!happened && on && !count.brake && (actions > BURST.actions || people > BURST.recipients)) {
        const summary = people > BURST.recipients ? `wrote to ${people} new people in 10 minutes` : `did ${actions} things as you in 10 minutes`;
        return { pause: await this.trip(count, actor, { actions, recipients: people, summary }) };
      }
      count.times.push(now);
      if (fresh) count.fresh.push({ at: now, n: fresh });
      return { fresh, at: now };
    });
  }

  /** Take back a count `check` made for an action that then did not happen (Money's Do refused for the budget). */
  uncount(owner: string, root: string, at: number, fresh: number): Promise<void> {
    return this.serial(`${owner}:${root}`, async () => {
      const count = this.tasks.get(`${owner}:${root}`);
      if (!count) return;
      const i = count.times.lastIndexOf(at);
      if (i >= 0) count.times.splice(i, 1);
      if (fresh) { const j = count.fresh.findIndex((f) => f.at === at && f.n === fresh); if (j >= 0) count.fresh.splice(j, 1); }
    });
  }

  /**
   * Pause the tree and make its one card (compare-and-set: another process's trip wins, and its card stands; a
   * release landing while the card is made is never overwritten).
   */
  private async trip(count: TaskCount, actor: Actor, what: { actions: number; recipients: number; summary: string }) {
    const key = brakeKey(count.owner, count.taskId);
    for (let attempt = 0; attempt < 4; attempt++) {
      const { raw, record: current } = await this.read(count.owner, count.taskId);
      // Paused already with its card, or kept paused: that stands. Paused without one (cancelled): this makes it.
      if (current && (current.state === 'held' || (current.state === 'paused' && current.card))) {
        count.brake = current; count.read = this.now();
        return { ...(current.card ? { card: current.card } : {}), ...(current.state === 'held' ? { held: true as const } : {}), summary: current.summary ?? '' };
      }
      // Another process is making this spike's card: wait on it (one card per spike), a few seconds at most.
      if (current?.state === 'paused' && current.making && this.now() - current.making < MAKING_MS) {
        const waited = await this.cardMade(count, current.making);
        if (waited) return waited;
        count.brake = current; count.read = this.now();
        return { summary: current.summary ?? what.summary };
      }
      const record: BrakeRecord = { owner: count.owner, taskId: count.taskId, state: 'paused', at: this.now(), making: this.now(), cardTask: actor.taskId, ...what };
      const json = JSON.stringify(record);
      if (!(await this.store.kvCompareAndSet(key, raw, json))) continue;
      count.brake = record; count.read = this.now();
      const card = await this.options.card?.({ actor, owner: count.owner, root: count.taskId, text: what.summary, record }).catch((error) => {
        console.warn('[autonomy] the burst brake could not make its card:', error instanceof Error ? error.message : String(error));
        return undefined;
      });
      // Only over what it wrote: released (or answered) meanwhile, that stands. No card: the next action tries again.
      const { making: _making, ...made } = record;
      const carded: BrakeRecord = card ? { ...made, card } : made;
      if (await this.store.kvCompareAndSet(key, json, JSON.stringify(carded))) count.brake = carded;
      else { count.read = 0; await this.fresh(count); }
      return { ...(card ? { card } : {}), summary: what.summary };
    }
    return { summary: what.summary };
  }

  /** The card another process started making at `making`: what it says once made (or the tree's pause otherwise). */
  private async cardMade(count: TaskCount, making: number) {
    for (let waited = 0; waited < MAKING_WAIT_MS; waited += MAKING_POLL_MS) {
      await new Promise((resolve) => setTimeout(resolve, MAKING_POLL_MS));
      const { record } = await this.read(count.owner, count.taskId);
      if (record?.state === 'paused' && record.making === making) continue;
      if (!record || record.state === 'clear' || (record.state === 'paused' && !record.card)) return undefined;
      count.brake = record; count.read = this.now();
      return { ...(record.card ? { card: record.card } : {}), ...(record.state === 'held' ? { held: true as const } : {}), summary: record.summary ?? '' };
    }
    return undefined;
  }

  /**
   * The person answered the brake's card: accept lets the tree go on (the spike is over; counting starts again),
   * decline keeps it paused, cancel is no answer (its next outward action asks again, with a new card). Only the
   * person's own answer counts, and only to the card that stands (`cardId`).
   */
  async answered(owner: string, root: string, action: 'accept' | 'decline' | 'cancel', by: string, cardId?: string): Promise<void> {
    if (by !== `user:${owner}`) return;
    if (action === 'accept') return this.release(owner, root, by);
    await this.serial(`${owner}:${root}`, async () => {
      const { raw, record } = await this.read(owner, root);
      if (!record || record.state !== 'paused' || (cardId && record.card && record.card.id !== cardId)) return;
      const next: BrakeRecord = action === 'decline' ? { ...record, state: 'held', by, at: this.now() } : (({ card: _card, making: _making, ...rest }) => rest)(record);
      if (!(await this.store.kvCompareAndSet(brakeKey(owner, root), raw, JSON.stringify(next)))) return;
      const count = this.tasks.get(`${owner}:${root}`);
      if (count) { count.brake = next; count.read = this.now(); }
    });
  }

  /** Let a paused tree go on (the person: its card, Profile → Autonomy, or switching the brake off). */
  async release(owner: string, root: string, by: string): Promise<void> {
    if (by !== `user:${owner}`) return;
    const released = await this.serial(`${owner}:${root}`, async () => {
      const now = this.now();
      const { record } = await this.read(owner, root);
      if (!record || record.state === 'clear') return undefined;
      await this.store.kvSet(brakeKey(owner, root), JSON.stringify({ owner, taskId: root, state: 'clear', at: now, since: now, by } satisfies BrakeRecord));
      this.tasks.set(`${owner}:${root}`, { owner, taskId: root, times: [], fresh: [], since: now, used: now, read: now });
      return record;
    });
    if (released) await this.options.released?.(released).catch((error) =>
      console.warn('[autonomy] a released brake could not answer its card:', error instanceof Error ? error.message : String(error)));
  }

  /** Every paused tree of the person goes on (they switched the brake off). */
  async releaseAll(owner: string, by: string): Promise<void> {
    for (const record of await this.pausedFor(owner)) await this.release(owner, record.taskId, by);
  }

  /** The person's paused trees (Profile → Autonomy), newest first. */
  async pausedFor(owner: string): Promise<BrakeRecord[]> {
    const rows = await this.store.kvEntries(brakePrefix(owner));
    return rows.map((row) => { try { return JSON.parse(row.value) as BrakeRecord; } catch { return undefined; } })
      .filter((r): r is BrakeRecord => !!r && r.state !== 'clear').sort((a, b) => b.at - a.at);
  }

  /** A released record is needed only while its window lasts (it cuts the count at `since`): older ones go. How many. */
  async prune(): Promise<number> {
    let gone = 0;
    const before = this.now() - BURST.windowMs;
    for (const row of await this.store.kvEntries('autonomy:brake:')) {
      let record: BrakeRecord | undefined;
      try { record = JSON.parse(row.value) as BrakeRecord; } catch { continue; }
      if (record.state === 'clear' && (record.since ?? record.at) < before && await this.store.kvCompareAndSet(row.key, row.value, undefined)) gone++;
    }
    return gone;
  }

  /** Forget every count (as after a restart: each is loaded from the log again). */
  forget(): void { this.tasks.clear(); }

  /** Forget counts of trees idle longer than the window (their window is empty; a pause is re-read from kv). */
  sweep(): void {
    const idle = this.now() - BURST.windowMs;
    for (const [key, count] of this.tasks) if (count.used < idle && !this.locks.has(key)) this.tasks.delete(key);
  }
}
