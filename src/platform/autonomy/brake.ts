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
 * Counted per task, not per person: a spike is one task gone wrong (a prompt
 * injection, a loop), the task is what is paused, and its card can say which;
 * a person's several honest tasks together would trip a per-person count and
 * pause whichever happened to be last.
 *
 * Counting is in memory, per task, loaded once per process from the log
 * (`agent_actions`, the (person_id, at) index) — so it is right across restarts
 * — and the pause is kv `autonomy:brake:<person>:<task>` (compare-and-set: one
 * card even when two processes trip it at once). Checks of one task are
 * serialized in this process, so two actions at once count as two.
 */
import type { Store } from '../../store/db.js';
import type { Actor } from './decide.js';
import { normalizeRecipients, type AgentActions } from './actions.js';

/** The thresholds: more than this many outward actions, or new recipients, in the window. */
export const BURST = Object.freeze({ actions: 20, recipients: 10, windowMs: 10 * 60_000 });
export const brakeKey = (owner: string, taskId: string) => `autonomy:brake:${owner}:${taskId}`;
const brakePrefix = (owner: string) => `autonomy:brake:${owner}:`;

/** A task's brake: tripped (`paused`, waiting on its card), kept paused by the person (`held`), or let go on at `since`. */
export interface BrakeRecord {
  owner: string; taskId: string; state: 'paused' | 'held' | 'clear'; at: number; since?: number;
  card?: { id: string; text: string }; actions?: number; recipients?: number; by?: string; summary?: string;
}
/** Makes the brake's one card for a spike (the gateway: an approval card on the task); its id, and what the agent is told. */
export type BrakeCard = (input: { actor: Actor; owner: string; text: string; record: BrakeRecord }) => Promise<{ id: string; text: string }>;

interface TaskCount { owner: string; taskId: string; times: number[]; fresh: Array<{ at: number; n: number }>; since: number; brake?: BrakeRecord; used: number }

export type BrakeCheck =
  | { pause: { card?: { id: string; text: string }; held?: true; summary: string } }
  | { fresh: number };

export class BurstBrake {
  private tasks = new Map<string, TaskCount>();
  private loading = new Map<string, Promise<TaskCount>>();
  private locks = new Map<string, Promise<unknown>>();
  private swept = 0;

  constructor(private store: Pick<Store, 'kvGet' | 'kvSet' | 'kvCompareAndSet' | 'kvEntries' | 'kvDelete'>, private actions: AgentActions,
    private options: { now?: () => number; card?: BrakeCard } = {}) {}

  private now() { return this.options.now?.() ?? Date.now(); }

  /** Set (or replace) who makes the card (the gateway, once its cards exist). */
  setCard(card: BrakeCard | undefined) { this.options.card = card; }

  private async read(owner: string, taskId: string): Promise<{ raw?: string; record?: BrakeRecord }> {
    const raw = await this.store.kvGet(brakeKey(owner, taskId));
    if (!raw) return {};
    try { return { raw, record: JSON.parse(raw) as BrakeRecord }; } catch { return { raw }; }
  }

  private async load(owner: string, taskId: string): Promise<TaskCount> {
    const key = `${owner}:${taskId}`;
    const cached = this.tasks.get(key);
    if (cached) { cached.used = this.now(); return cached; }
    let loading = this.loading.get(key);
    if (!loading) {
      loading = (async () => {
        // Both at once (one round trip's wait): the pause, and the window, cut at the pause's last release.
        const [{ record }, all] = await Promise.all([this.read(owner, taskId), this.actions.window(owner, taskId, this.now() - BURST.windowMs)]);
        const since = Math.max(this.now() - BURST.windowMs, record?.since ?? 0);
        const rows = all.filter((row) => row.at >= since);
        const count: TaskCount = { owner, taskId, since, times: rows.map((r) => r.at), fresh: rows.filter((r) => r.fresh).map((r) => ({ at: r.at, n: r.fresh })),
          ...(record && record.state !== 'clear' ? { brake: record } : {}), used: this.now() };
        this.tasks.set(key, count);
        return count;
      })().finally(() => this.loading.delete(key));
      this.loading.set(key, loading);
    }
    return loading;
  }

  /** Load a task's count ahead of its check (decide() reads it beside the person's table); failures wait for the check. */
  prime(owner: string, taskId: string): Promise<void> { return this.load(owner, taskId).then(() => undefined, () => undefined); }

  /** One check at a time per task (in this process). */
  private serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const before = this.locks.get(key) ?? Promise.resolve();
    const next = before.then(run, run);
    const settled = next.catch(() => undefined);
    this.locks.set(key, settled);
    void settled.then(() => { if (this.locks.get(key) === settled) this.locks.delete(key); });
    return next;
  }

  /**
   * An outward action decide() would allow: paused (its card, or kept paused), or counted (with how many of its
   * recipients are new). `on`: the person's switch; off, it is counted but never pauses.
   */
  check(owner: string, actor: Actor, recipients: readonly unknown[] | undefined, on: boolean): Promise<BrakeCheck> {
    // Many tasks counted: forget idle ones, at most once a minute (a sweep walks them all).
    if (this.tasks.size > 512 && this.now() - this.swept > 60_000) { this.swept = this.now(); this.sweep(); }
    return this.serial(`${owner}:${actor.taskId}`, async () => {
      const count = await this.load(owner, actor.taskId);
      if (count.brake?.state === 'held') return { pause: { held: true, summary: count.brake.summary ?? '' } };
      if (count.brake?.state === 'paused') return { pause: { ...(count.brake.card ? { card: count.brake.card } : {}), summary: count.brake.summary ?? '' } };
      const now = this.now();
      const from = Math.max(now - BURST.windowMs, count.since);
      count.times = count.times.filter((at) => at >= from);
      count.fresh = count.fresh.filter((f) => f.at >= from);
      const named = normalizeRecipients(recipients);
      const known = named.length ? await this.actions.known(owner, named) : new Set<string>();
      const fresh = named.filter((r) => !known.has(r)).length;
      const actions = count.times.length + 1;
      const people = count.fresh.reduce((sum, f) => sum + f.n, 0) + fresh;
      if (on && (actions > BURST.actions || people > BURST.recipients)) {
        const summary = people > BURST.recipients ? `wrote to ${people} new people in 10 minutes` : `did ${actions} things as you in 10 minutes`;
        return { pause: await this.trip(count, actor, { actions, recipients: people, summary }) };
      }
      count.times.push(now);
      if (fresh) count.fresh.push({ at: now, n: fresh });
      return { fresh };
    });
  }

  /** Pause the task and make its one card (compare-and-set: another process's trip wins, and its card stands). */
  private async trip(count: TaskCount, actor: Actor, what: { actions: number; recipients: number; summary: string }) {
    const key = brakeKey(count.owner, count.taskId);
    for (let attempt = 0; attempt < 4; attempt++) {
      const { raw, record: current } = await this.read(count.owner, count.taskId);
      if (current && current.state !== 'clear') { count.brake = current; return { ...(current.card ? { card: current.card } : {}), ...(current.state === 'held' ? { held: true as const } : {}), summary: current.summary ?? '' }; }
      const record: BrakeRecord = { owner: count.owner, taskId: count.taskId, state: 'paused', at: this.now(), ...what };
      if (!(await this.store.kvCompareAndSet(key, raw, JSON.stringify(record)))) continue;
      count.brake = record;
      const card = await this.options.card?.({ actor, owner: count.owner, text: what.summary, record }).catch((error) => {
        console.warn('[autonomy] the burst brake could not make its card:', error instanceof Error ? error.message : String(error));
        return undefined;
      });
      if (card) {
        record.card = card;
        await this.store.kvSet(key, JSON.stringify(record));
      }
      return { ...(card ? { card } : {}), summary: what.summary };
    }
    return { summary: what.summary };
  }

  /**
   * The person answered the brake's card: accept lets the task go on (the spike is over; counting starts again),
   * decline keeps it paused. Only the person's own answer counts.
   */
  async answered(owner: string, taskId: string, action: 'accept' | 'decline' | 'cancel', by: string): Promise<void> {
    if (by !== `user:${owner}`) return;
    if (action === 'accept') return this.release(owner, taskId, by);
    if (action !== 'decline') return;
    await this.serial(`${owner}:${taskId}`, async () => {
      const { record } = await this.read(owner, taskId);
      if (!record || record.state === 'clear') return;
      const held: BrakeRecord = { ...record, state: 'held', by, at: this.now() };
      await this.store.kvSet(brakeKey(owner, taskId), JSON.stringify(held));
      const count = this.tasks.get(`${owner}:${taskId}`);
      if (count) count.brake = held;
    });
  }

  /** Let a paused task go on (the person: its card, or Profile → Autonomy). */
  async release(owner: string, taskId: string, by: string): Promise<void> {
    if (by !== `user:${owner}`) return;
    await this.serial(`${owner}:${taskId}`, async () => {
      const now = this.now();
      const { record } = await this.read(owner, taskId);
      if (!record || record.state === 'clear') return;
      await this.store.kvSet(brakeKey(owner, taskId), JSON.stringify({ owner, taskId, state: 'clear', at: now, since: now, by } satisfies BrakeRecord));
      this.tasks.set(`${owner}:${taskId}`, { owner, taskId, times: [], fresh: [], since: now, used: now });
    });
  }

  /** The person's paused tasks (Profile → Autonomy), newest first. */
  async pausedFor(owner: string): Promise<BrakeRecord[]> {
    const rows = await this.store.kvEntries(brakePrefix(owner));
    return rows.map((row) => { try { return JSON.parse(row.value) as BrakeRecord; } catch { return undefined; } })
      .filter((r): r is BrakeRecord => !!r && r.state !== 'clear').sort((a, b) => b.at - a.at);
  }

  /** Forget every count (as after a restart: each is loaded from the log again). */
  forget(): void { this.tasks.clear(); }

  /** Forget counts of tasks idle longer than the window (their window is empty; a pause is re-read from kv). */
  sweep(): void {
    const idle = this.now() - BURST.windowMs;
    for (const [key, count] of this.tasks) if (count.used < idle && !this.locks.has(key)) this.tasks.delete(key);
  }
}
