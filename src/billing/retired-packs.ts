import type { Store } from '../store/db.js';
import { MONTHLY_COMPUTE_PACK } from '../domain/entitlements.js';
import { retiredComputePacks, type SubscriptionBillingService } from './subscriptions.js';
import { PAYMENT_PROCESSOR_NOTE } from './compute-topups.js';

/** Retiring the monthly compute pack (wiki features/managed-compute § Retired
 * monthly packs; owner decision 2026-12-05). Subscriptions bought before
 * credit packs became one-time still carry a monthly "$10 pack" line. Their
 * holders keep its credit until their next bill; before that renewal the
 * line is removed, billing nothing (so the renewal does not charge for it),
 * and the owners are e-mailed a few days ahead saying what changes and how
 * to buy one-time packs. Nothing is ever bought for them, and no transaction
 * (a past-due one included) is touched: only the subscription's item list.
 *
 * Re-runnable: every step re-reads its state (kv compute-packs-retired:<org>
 * and the provider's subscription), so a second run changes nothing. */
export const RETIRED_PACKS = {
  /** The owners are told this long before the renewal… */
  noticeBeforeMs: 3 * 24 * 60 * 60_000,
  /** …and the line is removed this long before it, so a slow or failed
   * write still has hours of retries. */
  removeBeforeMs: 24 * 60 * 60_000,
  /** Still there this close to the renewal: an operator must look. */
  alertBeforeMs: 2 * 60 * 60_000,
};

const day = (at: number) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** One month on (UTC), for a period end the account last saw in the past. */
function monthAfter(at: number): number {
  const date = new Date(at);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds());
}

export function retiredPacksEmail(input: { organization: string; site: string; packs: number; until: number; ending: boolean;
  buyUrl?: string }): { subject: string; text: string } {
  const monthly = money(input.packs * MONTHLY_COMPUTE_PACK.monthlyPriceCents);
  const credit = money(input.packs * MONTHLY_COMPUTE_PACK.creditMicros / 10_000);
  const packs = `${input.packs} monthly $10 pack${input.packs === 1 ? '' : 's'}`;
  return {
    subject: `${input.organization}: $10 packs become one-time credit on ${day(input.until)}`,
    text: [
      `${input.site}'s $10 compute packs are now bought once instead of every month.`,
      `What changes for ${input.organization}:`,
      `- Your ${packs} (${credit} of credits a month) stay until your next bill on ${day(input.until)}.`,
      `- That bill will not include them: ${monthly} a month (plus tax) less than before. Nothing is charged for them again`
        + `${input.ending ? ', and as nothing else is on that subscription, it ends then' : ''}.`,
      '- We will never buy credit for you.',
      'From now on a $10 pack is $10 of credits (plus tax, shown before you pay), charged once. Its credit lasts until used, or 12 months. '
        + 'Your plan\'s monthly credits are used first, then packs, oldest first.',
      input.ending ? 'To keep credits coming, buy packs when you need them.'
        : 'To never run out, turn on auto top-up: it buys a $10 pack when credits run low, up to a monthly limit you set.',
      input.buyUrl ? `Buy a pack: ${input.buyUrl}` : 'Buy packs in Plan & billing.',
      PAYMENT_PROCESSOR_NOTE,
    ].join('\n\n'),
  };
}

/** Every half hour (src/main.ts), hosted only. Returns what it did. */
export async function retireMonthlyComputePacks(deps: {
  store: Store;
  billing: SubscriptionBillingService;
  tell?: (organizationId: string, message: { subject: string; text: string }) => Promise<void>;
  /** Plan & billing with the buy dialog open, for the e-mail's link. */
  buyUrl?: (organizationId: string) => Promise<string | undefined>;
  siteName: () => Promise<string>;
  alert?: (message: string) => void;
}, now = Date.now()): Promise<{ noticed: string[]; removed: string[] }> {
  const { store, billing } = deps;
  const done = { noticed: [] as string[], removed: [] as string[] };
  if (!store.hosted) return done;
  for (const account of await billing.monthlyComputePackAccounts()) {
    try {
      if (!account.currentPeriodEnd) {
        deps.alert?.(`retired compute packs: ${account.organizationId}'s subscription has no period end; remove its compute pack line by hand`);
        continue;
      }
      let renewal = account.currentPeriodEnd;
      while (renewal <= now) renewal = monthAfter(renewal);
      const key = `compute-packs-retired:${account.organizationId}`;
      const before = await retiredComputePacks(store, account.organizationId);
      const state = { ...(before?.subscriptionId === account.subscriptionId ? before : {}), subscriptionId: account.subscriptionId,
        packs: Math.max(account.computePacks, before?.subscriptionId === account.subscriptionId ? before.packs : 0), until: renewal };
      if (now < renewal - RETIRED_PACKS.noticeBeforeMs) continue;
      const provider = await billing.providerOf(account.provider);
      if (!state.noticeAt) {
        const organization = await store.getOrganization(account.organizationId);
        // Nothing else on the subscription: it ends at the renewal instead.
        const current = await billing.current(account.organizationId) as { billedPlan?: string; storagePacks?: number; teamSeats?: { paid?: number } | null };
        const ending = current.billedPlan === 'free' && !current.storagePacks && !current.teamSeats?.paid;
        const message = retiredPacksEmail({ organization: organization?.name ?? account.organizationId, site: await deps.siteName(),
          packs: state.packs, until: renewal, ending, buyUrl: await deps.buyUrl?.(account.organizationId) });
        await deps.tell?.(account.organizationId, message);
        (state as { noticeAt?: number }).noticeAt = now;
        (await store.kvSet(key, JSON.stringify(state)));
        done.noticed.push(account.organizationId);
      }
      if (now < renewal - RETIRED_PACKS.removeBeforeMs) continue;
      if (!provider.removeMonthlyComputePacks) {
        deps.alert?.(`retired compute packs: ${provider.name} cannot remove ${account.organizationId}'s compute pack line`);
        continue;
      }
      // Record the window first: the credit stays until the renewal whatever
      // the webhook that follows the removal says.
      (await store.kvSet(key, JSON.stringify(state)));
      try {
        await provider.removeMonthlyComputePacks({ subscriptionId: account.subscriptionId });
      } catch (error) {
        if (now >= renewal - RETIRED_PACKS.alertBeforeMs)
          deps.alert?.(`retired compute packs: ${account.organizationId}'s compute pack line is still on ${account.subscriptionId}, `
            + `renewing ${new Date(renewal).toISOString()}: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      }
      (await store.kvSet(key, JSON.stringify({ ...state, removedAt: now })));
      await billing.reapply(account.organizationId, now);
      done.removed.push(account.organizationId);
    } catch (error) {
      console.warn(`retired compute packs for ${account.organizationId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return done;
}
