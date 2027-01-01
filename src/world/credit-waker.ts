import { OUT_OF_CREDITS_WAITS } from '../domain/view-publication.js';
import type { TaskView } from '../domain/types.js';
import { NO_MACHINE_FOR_A_DAY } from '../domain/escalation.js';

/**
 * The credit waker: a task waiting out of credits tries again as soon as its
 * organization's credit grows (a pack, a plan, auto top-up, a new month), not
 * at its wait's next round, which backs off to half an hour so that a day of
 * waiting costs its history ~53 rounds (failures.ts CAPACITY_BACKOFF_MS).
 * A task that asked its people after a day of it ("No machine for a day: Out
 * of credits") carries on too. The compute queue's waker does the same for a
 * task waiting for room.
 *
 * The reconcile sweep shows it every running task once a minute. A wait it
 * sees for the first time is woken only if there is clearly credit now (the
 * task's refusal may predate a purchase); after that, whenever the credit is
 * more than it last saw. No task is asked more often than `RETRY_GAP_MS`.
 */
export const RETRY_GAP_MS = 5 * 60_000;
/** Enough credit that trying again is worth it, whatever the last refusal wanted. */
export const CLEARLY_ENOUGH_MICROS = 2_000_000;

export interface CreditWakerDeps {
  /** The organization's available credit in micro-dollars; null when it has no limit. */
  credit(organizationId: string): Promise<number | null>;
  /** Ask the task to try again now (its workflow's Retry); false when it no longer waits for credit. */
  retry(taskId: string): Promise<boolean>;
  now?: () => number;
}

/** Its day of waiting spent, the stage asked its people ("No machine for a day: Out of credits: …"). */
const GAVE_UP_ON_CREDIT = new RegExp(`^${NO_MACHINE_FOR_A_DAY}: Out of (?:credits|compute)\\b`);

/** A task waiting for credit: trying again every round, or asking its people after a day of it
 * (its Retry starts the stage again, as a person's would). */
export function waitsForCredit(view: Pick<TaskView, 'status' | 'waitingFor' | 'error'> | undefined): boolean {
  if (view?.status === 'waiting') return view.waitingFor?.kind === 'retry' && OUT_OF_CREDITS_WAITS.includes(view.waitingFor.summary ?? '');
  return view?.status === 'blocked' && view.waitingFor?.kind === 'human'
    && GAVE_UP_ON_CREDIT.test(view.waitingFor.detail ?? view.error ?? '');
}

export class CreditWaker {
  private readonly seen = new Map<string, { micros: number | null; told?: number }>();
  private readonly credits = new Map<string, { at: number; micros: Promise<number | null> }>();

  constructor(private readonly deps: CreditWakerDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** One organization's credit, read at most once per sweep (30 s). */
  private credit(organizationId: string): Promise<number | null> {
    const cached = this.credits.get(organizationId);
    if (cached && this.now() - cached.at < 30_000) return cached.micros;
    const micros = this.deps.credit(organizationId);
    this.credits.set(organizationId, { at: this.now(), micros });
    micros.catch(() => this.credits.delete(organizationId));
    return micros;
  }

  /** A running task as the sweep saw it. Returns whether it was asked to try again. */
  async observe(taskId: string, organizationId: string | undefined, view: TaskView): Promise<boolean> {
    if (!organizationId || !waitsForCredit(view)) { this.seen.delete(taskId); return false; }
    const micros = await this.credit(organizationId);
    const before = this.seen.get(taskId);
    const grew = micros === null || (before ? before.micros !== null && micros > before.micros : micros >= CLEARLY_ENOUGH_MICROS);
    const now = this.now();
    const due = grew && (before?.told === undefined || now - before.told >= RETRY_GAP_MS);
    // Growth not yet told stays growth: the credit it is measured from waits with it.
    const from = grew && !due && before ? before.micros : micros;
    this.seen.set(taskId, { micros: from, ...(due ? { told: now } : before?.told !== undefined ? { told: before.told } : {}) });
    if (!due) return false;
    return this.deps.retry(taskId).catch(() => false);
  }
}
