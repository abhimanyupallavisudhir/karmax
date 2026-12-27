import crypto from 'node:crypto';
import type { ComputeTopUp, Store } from '../store/db.js';
import { ABSENT_WRITE_SETTLE_MS, type SubscriptionBillingService, type SubscriptionProvider } from './subscriptions.js';
import { BillingRequestRejected, type BillingPreview, type CreditPayment } from './paddle.js';
import { COMPUTE_PACK } from '../domain/entitlements.js';
import { CHECKOUT_DISCLOSURES } from '../launch/legal.js';
import { COMPUTE_LOW_MICROS, computeCredit, computeMonth, prepaidExpiry } from '../world/managed-compute.js';

/** Prepaid credit (wiki features/managed-compute § Prepaid credit): credit
 * packs are bought once and charged at once, by an owner (`buy`) or by auto
 * top-up when credit runs low (`maybeTopUp`) — one kind of purchase, one
 * price: COMPUTE_PACK.priceCents before tax for COMPUTE_PACK.creditMicros of
 * credit. Credit lasts until used or a year after it was paid for, and is
 * used after the month's own credit, the soonest to expire first
 * (src/world/managed-compute.ts prepaidCredit).
 *
 * A purchase is a row written before the provider is asked, so a lost answer
 * is settled from the provider's records and never charged twice; an
 * Idempotency-Key replays the purchase it made. With a subscription, it is a
 * one-time charge to the saved payment method; without one (Free, or a gifted
 * plan alone), or when the bank wants the payer there, a checkout of its own
 * that creates no subscription. */
export const COMPUTE_TOP_UP = {
  /** One auto top-up is one pack. */
  amountCents: COMPUTE_PACK.priceCents,
  creditMicros: COMPUTE_PACK.creditMicros,
  defaultCapCents: 5_000,
  /** A declined card stops top-ups this long, and the owners are told. */
  declinedPauseMs: 24 * 60 * 60_000,
  /** A short hold (compute-short) this recent counts as work needing more. */
  shortWithinMs: 15 * 60_000,
  /** The most packs one purchase may buy. */
  maxPacks: 100,
  /** An unpaid checkout is withdrawn after this long. */
  checkoutOpenMs: 24 * 60 * 60_000,
};

/** The sentence every confirm, checkout and e-mail about a payment carries (DB-7). */
export const PAYMENT_PROCESSOR_NOTE = CHECKOUT_DISCLOSURES.processorDisclosure;

export interface AutoTopUpSettings {
  enabled: boolean;
  /** Most a calendar month's auto top-ups may come to, in cents before tax. */
  capCents: number;
  /** No top-ups until then: the last one was declined. */
  pausedUntil?: number;
  lastError?: string;
  updatedBy?: string;
  updatedAt?: number;
}

export interface AutoTopUpStatus extends AutoTopUpSettings {
  /** Whether this installation offers auto top-up to this organization now. */
  offered: boolean;
  /** Why not, when it is not. */
  reason?: string;
  amountCents: number;
  /** This month's auto top-ups that count toward the cap (paid or under way). */
  spentCents: number;
}

/** How this organization buys credit packs now, or why it cannot. */
export type CreditPurchaseTarget =
  | { method: 'saved'; subscriptionId: string; provider: SubscriptionProvider }
  | { method: 'checkout'; provider: SubscriptionProvider; customerId?: string; savedReason?: string }
  | { reason: string };

/** A purchase as the API shows it. */
export interface CreditPurchase {
  id: string;
  state: ComputeTopUp['state'];
  kind: ComputeTopUp['kind'];
  packs: number;
  amountCents: number;
  creditMicros: number;
  method: ComputeTopUp['method'];
  requestedAt: number;
  settledAt?: number;
  expiresAt?: number;
  taxCents?: number;
  totalCents?: number;
  /** A checkout still to pay. */
  checkoutUrl?: string;
  error?: string;
}

const key = (organizationId: string) => `compute-auto-topup:${organizationId}`;
/** Under way: the provider not yet answered, or charged and not yet paid. */
const SETTLING: Array<ComputeTopUp['state']> = ['charging', 'uncertain', 'pending'];

export function creditPurchase(topUp: ComputeTopUp): CreditPurchase {
  return { id: topUp.id, state: topUp.state, kind: topUp.kind, packs: topUp.packs, amountCents: topUp.amountCents, creditMicros: topUp.creditMicros,
    method: topUp.method, requestedAt: topUp.requestedAt,
    ...(topUp.settledAt !== undefined ? { settledAt: topUp.settledAt } : {}), ...(topUp.expiresAt !== undefined ? { expiresAt: topUp.expiresAt } : {}),
    ...(topUp.taxCents !== undefined ? { taxCents: topUp.taxCents } : {}), ...(topUp.totalCents !== undefined ? { totalCents: topUp.totalCents } : {}),
    ...(topUp.checkoutUrl && topUp.state === 'pending' ? { checkoutUrl: topUp.checkoutUrl } : {}), ...(topUp.error ? { error: topUp.error } : {}) };
}

export class ComputeTopUps {
  constructor(private store: Store, private billing: SubscriptionBillingService, private options: {
    /** Whether the approved billing terms include buying credit and auto top-up. */
    offered: () => Promise<boolean>;
    /** Tell the organization's owners (an email) that a top-up was declined. */
    tell?: (organizationId: string, message: { subject: string; text: string }) => Promise<void>;
  }) {}

  /** E-mail an organization's owners (the installation's mailer). */
  readonly tellOwners = async (organizationId: string, message: { subject: string; text: string }): Promise<void> => {
    await this.options.tell?.(organizationId, message);
  };

  async settings(organizationId: string): Promise<AutoTopUpSettings> {
    try {
      const value = JSON.parse((await this.store.kvGet(key(organizationId))) ?? 'null');
      if (value) return { enabled: value.enabled === true, capCents: Number(value.capCents) || COMPUTE_TOP_UP.defaultCapCents,
        ...(value.pausedUntil ? { pausedUntil: Number(value.pausedUntil) } : {}), ...(value.lastError ? { lastError: String(value.lastError) } : {}),
        ...(value.updatedBy ? { updatedBy: String(value.updatedBy) } : {}), ...(value.updatedAt ? { updatedAt: Number(value.updatedAt) } : {}) };
    } catch { /* unreadable: off */ }
    return { enabled: false, capCents: COMPUTE_TOP_UP.defaultCapCents };
  }

  async status(organizationId: string, now = Date.now()): Promise<AutoTopUpStatus> {
    const settings = await this.settings(organizationId);
    const target = await this.billing.computeTopUpTarget(organizationId);
    const offered = await this.options.offered();
    const reason = !offered ? 'auto top-up is not offered yet' : 'reason' in target ? target.reason : undefined;
    return { ...settings, offered: !reason, ...(reason ? { reason } : {}), amountCents: COMPUTE_TOP_UP.amountCents,
      spentCents: await this.spentCents(organizationId, now) };
  }

  /** How an owner can buy packs now: the method, the pack, and the purchase
   * under way (a payment being confirmed, or a checkout still to pay). */
  async purchaseStatus(organizationId: string): Promise<{ method: 'saved' | 'checkout' | null; reason?: string;
    pack: typeof COMPUTE_PACK; maxPacks: number; underWay?: CreditPurchase; last?: CreditPurchase }> {
    const target = await this.target(organizationId);
    const recent = (await this.store.computeTopUps(organizationId, Date.now() - 7 * 24 * 60 * 60_000)).filter((topUp) => topUp.kind === 'manual');
    const underWay = recent.find((topUp) => SETTLING.includes(topUp.state));
    const last = recent[0];
    return { method: 'method' in target ? target.method : null, ...('reason' in target ? { reason: target.reason } : {}),
      pack: COMPUTE_PACK, maxPacks: COMPUTE_TOP_UP.maxPacks,
      ...(underWay ? { underWay: creditPurchase(underWay) } : {}), ...(last ? { last: creditPurchase(last) } : {}) };
  }

  /** How credit would be bought for this organization (`checkout` asks for
   * a checkout even where the saved payment method could be charged). */
  async target(organizationId: string, checkout = false): Promise<CreditPurchaseTarget> {
    if (!(await this.options.offered())) return { reason: 'credit packs are not offered yet' };
    return this.billing.creditPurchaseTarget(organizationId, checkout);
  }

  /** What `packs` would cost now, tax included where the provider can say
   * before payment (the saved payment method); at a checkout the provider
   * shows the tax before payment. */
  async preview(organizationId: string, packs: unknown, checkout = false): Promise<{ method: 'saved' | 'checkout'; packs: number;
    creditMicros: number; subtotalCents: number; preview?: BillingPreview }> {
    const count = this.count(packs);
    const target = await this.target(organizationId, checkout);
    if ('reason' in target) throw new Error(target.reason);
    const base = { method: target.method, packs: count, creditMicros: count * COMPUTE_PACK.creditMicros, subtotalCents: count * COMPUTE_PACK.priceCents };
    if (target.method === 'checkout' || !target.provider.previewComputeTopUp) return base;
    return { ...base, preview: await target.provider.previewComputeTopUp({ subscriptionId: target.subscriptionId, packs: count,
      unitCents: COMPUTE_PACK.priceCents }) };
  }

  /** An owner buys `packs` credit packs once (POST …/subscription/credit).
   * The same Idempotency-Key returns the same purchase, never a second
   * charge; one purchase is under way at a time. Charged to the saved
   * payment method, the credit arrives as soon as the provider has the
   * payment; at a checkout, once it is paid there. */
  async buy(organizationId: string, input: { packs: unknown; checkout?: unknown }, by: string, requestKey: string,
    successUrl: string, now = Date.now()): Promise<CreditPurchase> {
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(requestKey)) throw new Error('a valid Idempotency-Key header is required');
    const packs = this.count(input.packs);
    const replay = await this.store.computeTopUpByRequest(organizationId, requestKey);
    if (replay) {
      if (replay.packs !== packs) throw new Error('idempotency key was already used for another purchase');
      if (SETTLING.includes(replay.state)) await this.settle(replay, Date.now()).catch(() => undefined);
      return creditPurchase((await this.store.computeTopUpByRequest(organizationId, requestKey)) ?? replay);
    }
    const target = await this.target(organizationId, input.checkout === true);
    if ('reason' in target) throw new Error(target.reason);
    // An unpaid checkout for other packs gives way to this purchase; one for
    // the same packs is the purchase.
    for (const open of (await this.store.computeTopUps(organizationId, now - COMPUTE_TOP_UP.checkoutOpenMs))
      .filter((topUp) => topUp.kind === 'manual' && topUp.method === 'checkout' && topUp.state === 'pending' && topUp.transactionId)) {
      const payment = await this.findPayment(open);
      if (payment && 'state' in payment && payment.state === 'open' && target.method === 'checkout' && open.packs === packs && open.checkoutUrl)
        return creditPurchase(open);
      if (payment && 'state' in payment && payment.state === 'open') await this.withdraw(open, 'replaced by another purchase');
      else await this.settle(open, now);
    }
    const amountCents = packs * COMPUTE_PACK.priceCents;
    const row = await this.store.transaction(async () => {
      (await this.store.lock(`usage:${organizationId}`));
      const recent = await this.store.computeTopUps(organizationId, now - 31 * 24 * 60 * 60_000);
      if (recent.some((topUp) => SETTLING.includes(topUp.state)))
        throw new BillingRequestRejected('a purchase is being confirmed: wait for it to finish');
      const created = { id: `topup_${crypto.randomUUID()}`, organizationId, creditMicros: packs * COMPUTE_PACK.creditMicros, amountCents,
        ...(target.method === 'saved' ? { subscriptionId: target.subscriptionId } : {}), requestedAt: now, kind: 'manual' as const, packs,
        requestKey, requestedBy: by, method: target.method };
      (await this.store.createComputeTopUp(created));
      return created;
    });
    if (target.method === 'checkout') {
      try {
        const checkout = await target.provider.createCreditCheckout!({ topUpId: row.id, packs, unitCents: COMPUTE_PACK.priceCents, successUrl,
          ...(target.customerId ? { customerId: target.customerId } : {}) });
        (await this.store.updateComputeTopUp(row.id, { state: 'pending', transactionId: checkout.id, checkoutUrl: checkout.url }));
      } catch (error) {
        // No link reached anyone, so nothing can be paid: a lost answer settles as never made.
        (await this.store.updateComputeTopUp(row.id, { state: error instanceof BillingRequestRejected ? 'failed' : 'uncertain',
          error: error instanceof Error ? error.message : String(error), ...(error instanceof BillingRequestRejected ? { settledAt: Date.now() } : {}) }));
        if (error instanceof BillingRequestRejected) throw error;
      }
    } else await this.charge(row.id, target, packs, amountCents);
    return creditPurchase((await this.store.computeTopUpByRequest(organizationId, requestKey))!);
  }

  /** An owner withdraws an unpaid checkout. */
  async cancelCheckout(organizationId: string, id: string): Promise<CreditPurchase> {
    const topUp = (await this.store.computeTopUps(organizationId)).find((row) => row.id === id);
    if (!topUp) throw new Error('purchase not found');
    if (topUp.method !== 'checkout' || topUp.state !== 'pending') throw new Error('only an unpaid checkout can be canceled');
    await this.withdraw(topUp, 'canceled');
    return creditPurchase((await this.store.computeTopUps(organizationId)).find((row) => row.id === id)!);
  }

  /** An owner turns auto top-up on or off and sets its monthly cap. Turning it
   * on again lifts a pause after a declined card. */
  async configure(organizationId: string, input: { enabled?: unknown; capCents?: unknown }, by: string, now = Date.now()): Promise<AutoTopUpStatus> {
    const current = await this.settings(organizationId);
    const enabled = input.enabled === undefined ? current.enabled : input.enabled;
    if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false');
    const capCents = input.capCents === undefined ? current.capCents : input.capCents;
    if (typeof capCents !== 'number' || !Number.isSafeInteger(capCents) || capCents < COMPUTE_TOP_UP.amountCents || capCents > 1_000_000)
      throw new Error(`the monthly cap must be whole cents from ${COMPUTE_TOP_UP.amountCents} to 1000000`);
    if (enabled) {
      const status = await this.status(organizationId, now);
      if (!status.offered) throw new Error(status.reason ?? 'auto top-up is not available');
    }
    const keepPause = enabled && current.enabled;
    const next: AutoTopUpSettings = { enabled, capCents, updatedBy: by, updatedAt: now,
      ...(keepPause && current.pausedUntil ? { pausedUntil: current.pausedUntil } : {}),
      ...(keepPause && current.lastError ? { lastError: current.lastError } : {}) };
    (await this.store.kvSet(key(organizationId), JSON.stringify(next)));
    return this.status(organizationId, now);
  }

  /** Auto top-ups of this calendar month that count toward the cap. */
  private async spentCents(organizationId: string, now: number): Promise<number> {
    return (await this.store.computeTopUps(organizationId, computeMonth(now).from))
      .filter((topUp) => topUp.kind === 'auto' && topUp.state !== 'failed').reduce((total, topUp) => total + topUp.amountCents, 0);
  }

  /** Every minute (src/main.ts): settle purchases under way, then buy one
   * pack for each organization that opted in to auto top-up and runs low. */
  async run(now = Date.now()): Promise<number> {
    if (!this.store.hosted) return 0;
    for (const topUp of await this.store.computeTopUps()) await this.settle(topUp, now).catch((error) =>
      console.warn(`compute top-up ${topUp.id}: ${error instanceof Error ? error.message : String(error)}`));
    let bought = 0;
    for (const { key: entry } of await this.store.kvEntries('compute-auto-topup:')) {
      const organizationId = entry.slice('compute-auto-topup:'.length);
      if (await this.maybeTopUp(organizationId, now).catch((error) => {
        console.warn(`compute auto top-up for ${organizationId}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      })) bought++;
    }
    return bought;
  }

  /** Buy one pack if the organization opted in, may be charged, needs the
   * credit (work running or waiting for it, and less than COMPUTE_LOW_MICROS
   * or what that work needs left) and has room under its cap. */
  async maybeTopUp(organizationId: string, now = Date.now()): Promise<boolean> {
    const settings = await this.settings(organizationId);
    if (!settings.enabled || (settings.pausedUntil ?? 0) > now || !(await this.options.offered())) return false;
    const credit = await computeCredit(this.store, organizationId, now);
    if (credit.availableMicros == null) return false;
    let short: { at?: number; neededMicros?: number } | undefined;
    try { short = JSON.parse((await this.store.kvGet(`compute-short:${organizationId}`)) ?? 'null') ?? undefined; } catch { short = undefined; }
    const recentShort = short && now - Number(short.at) < COMPUTE_TOP_UP.shortWithinMs ? short : undefined;
    if (!recentShort && credit.heldMicros <= 0) return false;
    if (credit.availableMicros >= Math.max(COMPUTE_LOW_MICROS, Number(recentShort?.neededMicros) || 0)) return false;
    const target = await this.billing.computeTopUpTarget(organizationId);
    if ('reason' in target) return false;
    const topUp = await this.store.transaction(async () => {
      (await this.store.lock(`usage:${organizationId}`));
      const recent = await this.store.computeTopUps(organizationId, computeMonth(now).from - 31 * 24 * 60 * 60_000);
      // A checkout someone has yet to pay does not hold auto top-up back.
      if (recent.some((row) => SETTLING.includes(row.state) && row.method === 'saved')) return undefined;
      const spent = recent.filter((row) => row.kind === 'auto' && row.requestedAt >= computeMonth(now).from && row.state !== 'failed')
        .reduce((total, row) => total + row.amountCents, 0);
      if (spent + COMPUTE_TOP_UP.amountCents > settings.capCents) return undefined;
      const row = { id: `topup_${crypto.randomUUID()}`, organizationId, creditMicros: COMPUTE_TOP_UP.creditMicros,
        amountCents: COMPUTE_TOP_UP.amountCents, subscriptionId: target.subscriptionId, requestedAt: now, kind: 'auto' as const, packs: 1,
        method: 'saved' as const };
      (await this.store.createComputeTopUp(row));
      return row;
    });
    if (!topUp) return false;
    const outcome = await this.charge(topUp.id, target, 1, topUp.amountCents);
    if (outcome === 'declined') {
      await this.declined(organizationId, (await this.store.computeTopUps(organizationId)).find((row) => row.id === topUp.id)?.error
        ?? 'the payment was declined', now);
      return false;
    }
    return true;
  }

  /** Charges a written purchase to the saved payment method once. */
  private async charge(id: string, target: { subscriptionId: string; provider: SubscriptionProvider }, packs: number,
    amountCents: number): Promise<'charged' | 'declined' | 'uncertain'> {
    try {
      await target.provider.chargeComputeTopUp!({ subscriptionId: target.subscriptionId, topUpId: id, amountCents, packs });
      (await this.store.updateComputeTopUp(id, { state: 'pending' }));
    } catch (error) {
      if (error instanceof BillingRequestRejected) {
        (await this.store.updateComputeTopUp(id, { state: 'failed', error: error.message, settledAt: Date.now() }));
        return 'declined';
      }
      // The answer was lost: the provider's records settle it, never a second charge.
      (await this.store.updateComputeTopUp(id, { state: 'uncertain', error: error instanceof Error ? error.message : String(error) }));
      return 'uncertain';
    }
    const row = (await this.store.computeTopUps()).find((entry) => entry.id === id);
    if (row) await this.settle(row, Date.now()).catch(() => undefined);
    return 'charged';
  }

  private async findPayment(topUp: ComputeTopUp): Promise<CreditPayment | { absent: true } | null> {
    const provider = await this.billing.creditProvider(topUp.organizationId);
    if (!provider) return null;
    if (topUp.method === 'checkout')
      return topUp.transactionId && provider.findCreditCheckout ? provider.findCreditCheckout({ transactionId: topUp.transactionId, topUpId: topUp.id }) : null;
    if (!topUp.subscriptionId || !provider.findComputeTopUp) return null;
    return provider.findComputeTopUp({ subscriptionId: topUp.subscriptionId, topUpId: topUp.id, since: topUp.requestedAt });
  }

  /** Withdraws an unpaid checkout at the provider, then here. */
  private async withdraw(topUp: ComputeTopUp, why: string): Promise<void> {
    const provider = await this.billing.creditProvider(topUp.organizationId);
    if (topUp.transactionId && provider?.cancelCheckout) await provider.cancelCheckout(topUp.transactionId);
    (await this.store.updateComputeTopUp(topUp.id, { state: 'failed', error: why, settledAt: Date.now() }));
  }

  /** Read where a purchase stands from the provider; credit it once paid. */
  private async settle(topUp: ComputeTopUp, now: number): Promise<void> {
    if (!SETTLING.includes(topUp.state)) return;
    // A row left `charging` by a process that died mid-call is uncertain once
    // that call could no longer be running.
    if (topUp.state === 'charging' && now - topUp.requestedAt < 2 * 60_000) return;
    if (topUp.method === 'checkout' && !topUp.transactionId) {
      // Its checkout was never handed out: nobody can have paid it.
      if (now - topUp.requestedAt >= ABSENT_WRITE_SETTLE_MS)
        (await this.store.updateComputeTopUp(topUp.id, { state: 'failed', error: 'no checkout was opened', settledAt: now }));
      return;
    }
    const found = await this.findPayment(topUp);
    if (!found) return;
    if ('absent' in found) {
      // Only a charge that should long have shown up counts as never made.
      if (topUp.state !== 'pending' && now - topUp.requestedAt >= ABSENT_WRITE_SETTLE_MS)
        (await this.store.updateComputeTopUp(topUp.id, { state: 'failed', error: 'no charge was made', settledAt: now }));
      return;
    }
    if (found.state === 'paid') {
      (await this.store.updateComputeTopUp(topUp.id, { state: 'paid', transactionId: found.transactionId, settledAt: now,
        expiresAt: prepaidExpiry(now), ...(found.taxCents !== undefined ? { taxCents: found.taxCents } : {}),
        ...(found.totalCents !== undefined ? { totalCents: found.totalCents } : {}) }));
      (await this.store.kvDelete(`compute-short:${topUp.organizationId}`));
      return;
    }
    if (found.state === 'failed') {
      (await this.store.updateComputeTopUp(topUp.id, { state: 'failed', transactionId: found.transactionId, error: 'the charge was canceled', settledAt: now }));
      return;
    }
    if (found.state === 'open') {
      if (now - topUp.requestedAt >= COMPUTE_TOP_UP.checkoutOpenMs) await this.withdraw(topUp, 'the checkout was not paid');
      return;
    }
    if (found.state === 'declined' && topUp.error !== 'declined') {
      (await this.store.updateComputeTopUp(topUp.id, { state: 'pending', transactionId: found.transactionId, error: 'declined' }));
      if (topUp.kind === 'auto') await this.declined(topUp.organizationId, 'the payment was declined', now);
      return;
    }
    if (topUp.state !== 'pending' || found.transactionId !== topUp.transactionId)
      (await this.store.updateComputeTopUp(topUp.id, { state: 'pending', transactionId: found.transactionId, ...(topUp.error ? { error: topUp.error } : {}) }));
  }

  /** A declined auto top-up pauses auto top-up for a day and tells the owners. */
  private async declined(organizationId: string, reason: string, now: number): Promise<void> {
    const settings = await this.settings(organizationId);
    (await this.store.kvSet(key(organizationId), JSON.stringify({ ...settings, pausedUntil: now + COMPUTE_TOP_UP.declinedPauseMs, lastError: reason })));
    const organization = await this.store.getOrganization(organizationId);
    await this.options.tell?.(organizationId, {
      subject: `Compute top-up for ${organization?.name ?? organizationId} was declined`,
      text: `Auto top-up tried to buy a $${(COMPUTE_TOP_UP.amountCents / 100).toFixed(2)} credit pack (plus tax) and the payment did not go through (${reason}). `
        + 'It tries again in a day; update the payment method in Plan & billing → Billing, or buy a pack at checkout there. '
        + `Tasks on managed computers wait for credits meanwhile. ${PAYMENT_PROCESSOR_NOTE}`,
    }).catch(() => undefined);
  }

  private count(packs: unknown): number {
    if (typeof packs !== 'number' || !Number.isSafeInteger(packs) || packs < 1 || packs > COMPUTE_TOP_UP.maxPacks)
      throw new Error(`packs must be a whole number from 1 to ${COMPUTE_TOP_UP.maxPacks}`);
    return packs;
  }
}
