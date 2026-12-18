import { factId, insertFacts } from '../store/metrics.js';
import type { Store } from '../store/db.js';
import type { MetricName } from '../domain/metrics.js';
import {
  countAction, markShown, readTipState, recordTipEvent, tipMutedKey,
  type TipEvent, type TipKind, type TipLink, type TipState, type TipVerdict,
} from '../domain/automation-tips.js';

/**
 * One person's automation tips (wiki features/automation-tips): their manual
 * actions counted per kind, when each tip was last shown and put away
 * (kv `automation-tips:<userId>`), and what came of the tips, counted in the
 * metrics ledger as `tip.shown|clicked|dismissed|muted` (dim: the kind, a
 * click also its link) — so an organization can tell whether tips help or
 * annoy. "Don't show again" is the person's dismissed preference `tip:<kind>`.
 */
export const tipStateKey = (userId: string) => `automation-tips:${userId}`;

/** Where a tip was shown: its task's organization and project. */
export interface TipPlace { organizationId: string; projectId: string; taskId?: string }

const EVENT_METRIC: Record<TipEvent | 'shown', MetricName> = {
  shown: 'tip.shown', clicked: 'tip.clicked', dismissed: 'tip.dismissed', muted: 'tip.muted',
};

export class AutomationTips {
  constructor(private readonly store: Store, private readonly now: () => number = Date.now) {}

  async state(userId: string): Promise<TipState> {
    return readTipState(await this.store.kvGet(tipStateKey(userId)));
  }

  /** "Don't show again" for this kind. */
  async muted(userId: string, kind: TipKind): Promise<boolean> {
    return (await this.store.userPreferences(userId)).dismissed.includes(tipMutedKey(kind));
  }

  /** Count a manual action (each subject once) and say whether its tip is due. */
  async count(userId: string, kind: TipKind, subject: string): Promise<TipVerdict> {
    return this.change(userId, (state) => {
      const counted = countAction(state, kind, subject, this.now());
      return { state: counted.state, result: counted.verdict };
    });
  }

  /** The tip was shown (it had a link the person can act on). */
  async shown(userId: string, kind: TipKind, subject: string, place: TipPlace): Promise<void> {
    const at = this.now();
    await this.change(userId, (state) => ({ state: markShown(state, kind, subject, at), result: undefined }));
    await this.fact('shown', kind, userId, place, at);
  }

  /** What the person did with it. A third ✕ in a row stops the kind, as "Don't show again" does. */
  async event(userId: string, kind: TipKind, event: TipEvent, place: TipPlace | undefined, link?: TipLink): Promise<{ muted: boolean }> {
    const at = this.now();
    const muteNow = await this.change(userId, (state) => {
      const next = recordTipEvent(state, kind, event);
      return { state: next.state, result: next.muteNow };
    });
    const muted = event === 'muted' || muteNow;
    if (muted) await this.store.updateUserPreferences(userId, { dismiss: [tipMutedKey(kind)] });
    if (place) await this.fact(event, kind, userId, place, at, link);
    return { muted };
  }

  private async change<T>(userId: string, apply: (state: TipState) => { state: TipState; result: T }): Promise<T> {
    return this.store.db.transaction(async () => {
      await this.store.db.lock(`automation-tips:${userId}`);
      const { state, result } = apply(readTipState(await this.store.kvGet(tipStateKey(userId))));
      await this.store.kvSet(tipStateKey(userId), JSON.stringify(state));
      return result;
    });
  }

  private async fact(event: TipEvent | 'shown', kind: TipKind, userId: string, place: TipPlace, at: number, link?: TipLink): Promise<void> {
    const dim = event === 'clicked' && link ? `${kind}:${link}` : kind;
    await this.store.db.transaction(() => insertFacts(this.store.db, [{
      id: factId('tip', event, kind, userId, at), organizationId: place.organizationId, projectId: place.projectId,
      ...(place.taskId ? { taskId: place.taskId } : {}), metric: EVENT_METRIC[event], dim, at,
    }]));
  }
}
