import type { Store } from '../store/db.js';
import { HOSTED_PLANS, type HostedPlanId } from '../domain/entitlements.js';
import type { SubscriptionBillingService } from './subscriptions.js';
import { PAYMENT_PROCESSOR_NOTE } from './compute-topups.js';

/** Payment failed (DB-5, wiki reviews/2026-12-05-dharmaartha-billing): when a
 * subscription goes past due, its owners get an inbox item and an e-mail
 * with a Pay now link and the date what it pays for stops (the grace's end,
 * PAST_DUE_GRACE_MS). Once per episode (keyed by when the payment first
 * failed); the item is withdrawn once it is paid. Prepaid credit is not
 * affected: it was paid for. */

const day = (at: number) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What stops when a past-due subscription's grace ends, in words. */
export function pastDueStops(state: { billedPlan?: HostedPlanId; gift?: { plan: string } | null; storagePacks?: number; monthlyComputePacks?: number;
  teamSeats?: { paid?: number } | null }): string {
  const parts: string[] = [];
  if (state.billedPlan && state.billedPlan !== 'free') parts.push(`the ${HOSTED_PLANS[state.billedPlan].name} plan`);
  if (state.teamSeats?.paid && (state.billedPlan === 'free' || !state.billedPlan)) parts.push(plural(state.teamSeats.paid, 'seat'));
  else if (state.teamSeats?.paid) parts.push(`its ${plural(state.teamSeats.paid, 'extra seat')}`);
  if (state.storagePacks) parts.push(plural(state.storagePacks, 'storage pack'));
  if (state.monthlyComputePacks) parts.push(plural(state.monthlyComputePacks, 'monthly $10 pack'));
  if (!parts.length) return 'what the subscription pays for';
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

export function pastDueEmail(input: { organization: string; site: string; stops: string; graceEndsAt: number; payUrl?: string; planUrl?: string }) {
  return {
    subject: `Payment failed for ${input.organization}'s ${input.site} subscription`,
    text: [
      `The latest payment for ${input.organization}'s ${input.site} subscription did not go through.`,
      `Unless it is paid by ${day(input.graceEndsAt)}, ${input.stops} stop${/ and |s$/.test(input.stops) ? '' : 's'}. `
        + 'Everything else keeps working meanwhile, and credit packs you bought stay yours.',
      input.payUrl ? `Pay now: ${input.payUrl}` : input.planUrl ? `Pay in Plan & billing: ${input.planUrl}` : 'Pay in Plan & billing.',
      'Paying there also saves the card for later bills.',
      PAYMENT_PROCESSOR_NOTE,
    ].join('\n\n'),
  };
}

/** Every ten minutes (src/main.ts), hosted only. Returns the owners newly told. */
export async function notifyPastDue(deps: {
  store: Store;
  billing: SubscriptionBillingService;
  email?: { configured(): Promise<boolean>; send(message: { to: string; subject: string; text: string }): Promise<void> };
  userEmail: (userId: string) => Promise<string | undefined>;
  siteName: () => Promise<string>;
  /** The organization's Plan & billing, where Pay now is. */
  planUrl?: (organizationId: string) => Promise<string | undefined>;
}, now = Date.now()): Promise<number> {
  const { store, billing } = deps;
  if (!store.hosted) return 0;
  let told = 0;
  for (const state of await billing.billingStates(now)) {
    try {
      const owners = (await store.listOrganizationMemberships(state.organizationId))
        .filter((membership) => membership.role === 'owner').map((membership) => membership.userId);
      if (state.status !== 'past_due' || !state.pastDueAt || !state.graceEndsAt) {
        (await store.syncBillingInbox(state.organizationId, owners, undefined, now));
        continue;
      }
      const current = await billing.current(state.organizationId) as Parameters<typeof pastDueStops>[0];
      const stops = pastDueStops(current);
      const fresh = await store.syncBillingInbox(state.organizationId, owners, { stage: 'past_due', pastDueAt: state.pastDueAt,
        graceEndsAt: state.graceEndsAt, stops }, now);
      if (!fresh.length || !deps.email || !(await deps.email.configured())) continue;
      const planUrl = await deps.planUrl?.(state.organizationId);
      const pay = planUrl ? await billing.payUrl(state.organizationId, planUrl).catch(() => null) : null;
      const organization = await store.getOrganization(state.organizationId);
      const message = pastDueEmail({ organization: organization?.name ?? state.organizationId, site: await deps.siteName(), stops,
        graceEndsAt: state.graceEndsAt, ...(pay ? { payUrl: pay.url } : {}), ...(planUrl ? { planUrl } : {}) });
      for (const userId of fresh) {
        const to = await deps.userEmail(userId).catch(() => undefined);
        if (to) { await deps.email.send({ to, ...message }).catch((error) =>
          console.warn(`past-due notice to ${userId}: ${error instanceof Error ? error.message : String(error)}`)); told++; }
      }
    } catch (error) {
      console.warn(`past-due notice for ${state.organizationId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return told;
}
