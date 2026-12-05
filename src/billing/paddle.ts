import crypto from 'node:crypto';
import { HOSTED_PLANS } from '../domain/entitlements.js';
import type { BillingEvent, BillingRequestIntent, SubscriptionCatalogConfig, SubscriptionProvider } from './subscriptions.js';

export const PADDLE_WEBHOOK_EVENTS = ['subscription.created', 'subscription.updated', 'subscription.activated',
  'subscription.trialing', 'subscription.past_due', 'subscription.paused', 'subscription.resumed', 'subscription.canceled'] as const;

export interface PaddleRuntimeConfig extends Partial<SubscriptionCatalogConfig> {
  environment?: 'sandbox' | 'live';
  apiKey?: string;
  webhookSecret?: string;
  clientToken?: string;
}

/** A definite provider rejection is safe to retry after correcting the request.
 * Network errors and 5xx responses are deliberately NOT classified this way. */
export class BillingRequestRejected extends Error {}

/** Paddle Billing, not Paddle Classic. Checkout collects the payer's real email.
 * Tenant association comes exclusively from our stored transaction ID. */
export class PaddleSubscriptionProvider implements SubscriptionProvider {
  readonly name = 'paddle-billing';
  readonly customerMode = 'checkout' as const;
  readonly supportsIdempotency = false;
  constructor(private source: () => PaddleRuntimeConfig | Promise<PaddleRuntimeConfig>,
    private fetcher: typeof fetch = fetch) {}

  async configured() {
    const c = await this.source();
    return Boolean(c.apiKey && c.webhookSecret && c.clientToken && await this.catalog());
  }
  async catalog(): Promise<SubscriptionCatalogConfig | undefined> {
    const c = await this.source();
    if (!c.individualPriceId || !c.teamBasePriceId || !c.teamSeatPriceId) return undefined;
    return { individualPriceId: c.individualPriceId, teamBasePriceId: c.teamBasePriceId,
      teamSeatPriceId: c.teamSeatPriceId, individualProductId: c.individualProductId, teamProductId: c.teamProductId,
      storagePackPriceId: c.storagePackPriceId || undefined, storagePackProductId: c.storagePackProductId || undefined,
      computePackPriceId: c.computePackPriceId || undefined, computePackProductId: c.computePackProductId || undefined };
  }
  async createCustomer(): Promise<{ id: string }> {
    throw new Error('Paddle collects customer details during checkout');
  }
  async createCheckout(input: Parameters<SubscriptionProvider['createCheckout']>[0]) {
    const items = await this.checkoutItems(input);
    const checkout = checkoutUrl(input.successUrl);
    const transaction = await this.request('/transactions', 'POST', { items, collection_mode: 'automatic',
      custom_data: { karmax_request: input.idempotencyKey },
      checkout: { url: checkout.toString() } });
    if (!transaction?.id || !/^txn_[a-zA-Z0-9]+$/.test(transaction.id))
      throw new Error('Paddle returned an invalid transaction; reconcile before retrying');
    checkout.searchParams.set('_ptxn', transaction.id);
    return { id: transaction.id, url: checkout.toString() };
  }
  async resumeCheckout(input: Parameters<NonNullable<SubscriptionProvider['resumeCheckout']>>[0]) {
    const path = `/transactions/${encodeURIComponent(input.checkoutId)}`;
    const transaction = await this.request(path, 'GET');
    if (transaction.status === 'canceled') return null;
    if (!['draft', 'ready'].includes(transaction.status))
      throw new BillingRequestRejected('Paddle is processing the existing checkout; wait for payment confirmation');
    const items = await this.checkoutItems(input);
    // Do not change a previously accepted checkout's commercial terms in place.
    // Invalidate its old link before creating a replacement at the new price.
    if (!sameItems(transaction.items, items)) {
      await this.cancelCheckout(input.checkoutId);
      return null;
    }
    const url = checkoutUrl(input.successUrl);
    url.searchParams.set('_ptxn', input.checkoutId);
    return { id: input.checkoutId, url: url.toString() };
  }
  async cancelCheckout(checkoutId: string) {
    const path = `/transactions/${encodeURIComponent(checkoutId)}`;
    const transaction = await this.request(path, 'GET');
    if (transaction.status === 'canceled') return { id: checkoutId };
    if (!['draft', 'ready'].includes(transaction.status))
      throw new BillingRequestRejected('payment is already processing; wait for subscription confirmation before canceling');
    const result = await this.request(path, 'PATCH', { status: 'canceled' });
    if (result.status !== 'canceled') throw new Error('Paddle checkout cancellation needs reconciliation');
    return { id: checkoutId };
  }
  async createPortal(input: Parameters<SubscriptionProvider['createPortal']>[0]) {
    if (!input.subscriptionId) throw new BillingRequestRejected('no Paddle subscription exists');
    const subscription = await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, 'GET');
    // These links require Paddle's email authentication. Do not mint a customer-
    // wide session: a single payer can fund several independently owned tenants.
    const url = subscription.management_urls?.update_payment_method;
    if (typeof url !== 'string' || !/^https:\/\/(?:sandbox-)?customer-portal\.paddle\.com\//.test(url))
      throw new BillingRequestRejected('Paddle has not provided a billing portal link');
    return { url };
  }
  // Paddle's PATCH replaces the whole item list: every write below sends every
  // item it keeps, including storage and compute packs it is not changing.
  async changePlan(input: Parameters<SubscriptionProvider['changePlan']>[0] & { preview?: boolean }): Promise<any> {
    const plan = await this.items(input.plan, input.seats);
    const current = await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, 'GET');
    const catalog = await this.catalog();
    const items = [...plan, ...packItems(catalog, current.items)];
    if (sameItems(current.items, items)) return input.preview ? NOTHING_CHANGES : { id: input.subscriptionId };
    // A plan added to packs that were ending keeps the subscription.
    if (packsEnding(catalog, current) && !input.preview) await this.keep(input.subscriptionId);
    if (input.preview) return this.preview(input.subscriptionId, items);
    return this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, 'PATCH', { items, ...CHARGE_NOW });
  }
  async cancelAtPeriodEnd(input: Parameters<SubscriptionProvider['cancelAtPeriodEnd']>[0]) {
    const current = await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, 'GET');
    if (current.scheduled_change?.action === 'cancel' || current.status === 'canceled') return { id: input.subscriptionId };
    return this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}/cancel`, 'POST', { effective_from: 'next_billing_period' });
  }
  async updateSeats(input: Parameters<SubscriptionProvider['updateSeats']>[0] & { preview?: boolean }): Promise<any> {
    const subscription = await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, 'GET');
    const catalog = await this.catalog();
    if (!catalog || !subscription.items?.some((item: any) => item.price?.id === catalog.teamBasePriceId))
      throw new BillingRequestRejected('cannot update seats on a non-Team Paddle subscription');
    if (subscription.items.some((item: any) => ![catalog.teamBasePriceId, catalog.teamSeatPriceId, ...packPrices(catalog)]
      .includes(item.price?.id)))
      throw new BillingRequestRejected('Paddle subscription has unexpected items; reconcile before changing seats');
    const items = [...await this.items('team', input.seats), ...packItems(catalog, subscription.items)];
    if (sameItems(subscription.items, items)) return input.preview ? NOTHING_CHANGES : { id: input.subscriptionId };
    if (input.preview) return this.preview(input.subscriptionId, items);
    return this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, 'PATCH', { items, ...CHARGE_NOW });
  }
  /** Withdraws a scheduled cancellation, alone in its PATCH as Paddle requires. */
  async resumeSubscription(input: { subscriptionId: string; idempotencyKey: string }) {
    const current = await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, 'GET');
    if (current.status === 'canceled') throw new BillingRequestRejected('the subscription has already ended; subscribe again');
    if (current.scheduled_change?.action !== 'cancel') return { id: input.subscriptionId };
    await this.keep(input.subscriptionId);
    return { id: input.subscriptionId };
  }
  /** Team seats beside a gifted Team: the seat line of a subscription with no
   * plan of its own, kept with its packs. A plan's seats go with the plan
   * (updateSeats). */
  async updateAddOnSeats(input: { subscriptionId: string; extraSeats: number; idempotencyKey: string; preview?: boolean }) {
    return this.updatePacks('seats', input.subscriptionId, input.extraSeats, input.preview);
  }
  async updateStoragePacks(input: Parameters<SubscriptionProvider['updateStoragePacks']>[0] & { preview?: boolean }) {
    return this.updatePacks('storage', input.subscriptionId, input.storagePacks, input.preview);
  }
  async updateComputePacks(input: Parameters<SubscriptionProvider['updateComputePacks']>[0]) {
    return this.updatePacks('compute', input.subscriptionId, input.computePacks);
  }
  /** The items of a one-time purchase of credit packs: a non-catalog price of
   * the compute pack product carrying the purchase's id, so its transaction
   * can be found again (findComputeTopUp). Tax-exclusive like every catalog
   * price: a $10 pack is $10 of credit, and tax is added on top. */
  private async creditPackItems(input: { topUpId: string; packs: number; unitCents: number }) {
    const catalog = await this.catalog();
    if (!catalog?.computePackProductId) throw new BillingRequestRejected('the Paddle compute pack product is not configured');
    if (!Number.isSafeInteger(input.unitCents) || input.unitCents < 100) throw new BillingRequestRejected('invalid pack price');
    if (!Number.isSafeInteger(input.packs) || input.packs < 1 || input.packs > 1000) throw new BillingRequestRejected('invalid pack count');
    return [{ quantity: input.packs, price: { product_id: catalog.computePackProductId, name: `$${input.unitCents / 100} credit pack`,
      description: `Credit pack ${input.topUpId}`, tax_mode: 'external',
      unit_price: { amount: String(input.unitCents), currency_code: 'USD' }, custom_data: { karmax_topup: input.topUpId } } }];
  }
  /** A one-time charge on the subscription, billed now to its saved payment
   * method. A declined payment changes nothing (`prevent_change`). */
  async chargeComputeTopUp(input: { subscriptionId: string; topUpId: string; amountCents: number; packs?: number }) {
    const packs = input.packs ?? 1;
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 100 || input.amountCents % packs) throw new BillingRequestRejected('invalid top-up amount');
    return this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}/charge`, 'POST', {
      effective_from: 'immediately', on_payment_failure: 'prevent_change',
      items: await this.creditPackItems({ topUpId: input.topUpId, packs, unitCents: input.amountCents / packs }),
    });
  }
  /** What such a charge would come to now, tax included (nothing is charged). */
  async previewComputeTopUp(input: { subscriptionId: string; packs: number; unitCents: number }): Promise<BillingPreview> {
    const result = await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}/charge/preview`, 'POST', {
      effective_from: 'immediately', on_payment_failure: 'prevent_change',
      items: await this.creditPackItems({ topUpId: 'preview', packs: input.packs, unitCents: input.unitCents }),
    });
    return previewOf(result);
  }
  /** A checkout of its own for credit packs, for an organization with no
   * subscription to charge (a gifted plan alone), or whose bank wants the
   * payer present: Paddle shows the tax before payment. */
  async createCreditCheckout(input: { topUpId: string; packs: number; unitCents: number; successUrl: string; customerId?: string }) {
    const checkout = checkoutUrl(input.successUrl);
    const transaction = await this.request('/transactions', 'POST', { items: await this.creditPackItems(input), collection_mode: 'automatic',
      ...(input.customerId ? { customer_id: input.customerId } : {}),
      custom_data: { karmax_topup: input.topUpId }, checkout: { url: checkout.toString() } });
    if (!transaction?.id || !/^txn_[a-zA-Z0-9]+$/.test(transaction.id))
      throw new Error('Paddle returned an invalid transaction; reconcile before retrying');
    checkout.searchParams.set('_ptxn', transaction.id);
    return { id: String(transaction.id), url: checkout.toString() };
  }
  /** Where a purchase's checkout stands. */
  async findCreditCheckout(input: { transactionId: string; topUpId: string }): Promise<CreditPayment | { absent: true } | null> {
    const transaction = await this.request(`/transactions/${encodeURIComponent(input.transactionId)}`, 'GET');
    if (transaction?.custom_data?.karmax_topup !== input.topUpId) return null;
    return paymentOf(transaction);
  }
  /** The subscription's one-time charge carrying `topUpId`, read from its
   * transactions since the top-up was asked for. */
  async findComputeTopUp(input: { subscriptionId: string; topUpId: string; since: number }): Promise<CreditPayment | { absent: true } | null> {
    const config = await this.source();
    const base = config.environment === 'sandbox' ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com';
    let next: string | null = `/transactions?subscription_id=${encodeURIComponent(input.subscriptionId)}&origin=subscription_charge`
      + `&per_page=50&created_at[GTE]=${encodeURIComponent(new Date(input.since - 60_000).toISOString())}`;
    const matches: any[] = [];
    for (let page = 0; next && page < 10; page++) {
      const result = await this.request(next, 'GET', undefined, true);
      if (!Array.isArray(result.data)) throw new Error('Paddle returned invalid transactions');
      matches.push(...result.data.filter((transaction: any) => (transaction.items ?? []).some((item: any) =>
        item.price?.custom_data?.karmax_topup === input.topUpId || item.price?.description === `Compute top-up ${input.topUpId}`
        || item.price?.description === `Credit pack ${input.topUpId}`)));
      next = result.meta?.pagination?.has_more ? result.meta.pagination.next : null;
      if (next) {
        const url = new URL(next, base);
        if (url.origin !== base) throw new Error('invalid Paddle pagination URL');
        next = url.pathname + url.search;
      }
    }
    if (next || matches.length > 1) return null;
    if (!matches.length) return { absent: true } as const;
    return paymentOf(matches[0]);
  }
  /** What the subscription's next bill will be: its date, lines and tax. */
  async nextBill(input: { subscriptionId: string }): Promise<NextBill | null> {
    const subscription = await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}?include=next_transaction`, 'GET');
    const next = subscription.next_transaction;
    if (!subscription.next_billed_at || !next?.details?.totals || subscription.status === 'canceled') return null;
    return { at: Date.parse(subscription.next_billed_at), currency: String(next.details.totals.currency_code ?? 'USD'),
      ...totalsOf(next.details.totals),
      lines: (next.details.line_items ?? []).map((line: any) => ({ name: String(line.product?.name ?? line.price?.name ?? line.price?.description ?? 'Item'),
        quantity: Number(line.quantity) || 1, ...totalsOf(line.totals ?? {}),
        ...(line.proration ? { prorated: true } : {}) })) };
  }
  /** The transaction a past-due subscription owes, to pay at checkout. */
  async pastDueTransaction(input: { subscriptionId: string }): Promise<string | null> {
    const owed = await this.request(`/transactions?subscription_id=${encodeURIComponent(input.subscriptionId)}&status=past_due&per_page=10`,
      'GET', undefined, true);
    const latest = (Array.isArray(owed.data) ? owed.data : []).filter((transaction: any) => /^txn_[a-zA-Z0-9]+$/.test(String(transaction.id)))
      .sort((a: any, b: any) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    if (latest) return String(latest.id);
    const update = await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}/update-payment-method-transaction`, 'GET');
    return update?.id && /^txn_[a-zA-Z0-9]+$/.test(String(update.id)) ? String(update.id) : null;
  }
  /** A checkout link for one transaction of this account (`_ptxn`). */
  checkoutLink(transactionId: string, successUrl: string): string {
    const url = checkoutUrl(successUrl);
    url.searchParams.set('_ptxn', transactionId);
    return url.toString();
  }
  /** Removes the monthly compute pack line (sold before packs became one-time
   * credit) without a charge or a credit (`do_not_bill`): the period it was
   * paid for keeps its credit (wiki features/managed-compute § Retired monthly
   * packs). A subscription left with nothing ends when its period does.
   * Re-reads first, so a second call after an uncertain one changes nothing. */
  async removeMonthlyComputePacks(input: { subscriptionId: string }): Promise<{ removed: number; ending: boolean }> {
    const catalog = await this.catalog();
    if (!catalog?.computePackPriceId) return { removed: 0, ending: false };
    const subscription = await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, 'GET');
    if (!Array.isArray(subscription.items)) throw new BillingRequestRejected('Paddle returned no subscription items');
    const packs = packCount(catalog.computePackPriceId, subscription.items);
    if (!packs || subscription.status === 'canceled' || subscription.scheduled_change?.action === 'cancel')
      return { removed: 0, ending: subscription.scheduled_change?.action === 'cancel' || subscription.status === 'canceled' };
    const items = subscription.items.filter((item: any) => item.price?.id !== catalog.computePackPriceId)
      .map((item: any) => ({ price_id: String(item.price.id), quantity: Number(item.quantity) }));
    if (!items.length) {
      await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}/cancel`, 'POST', { effective_from: 'next_billing_period' });
      return { removed: packs, ending: true };
    }
    await this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, 'PATCH', { items, proration_billing_mode: 'do_not_bill' });
    return { removed: packs, ending: false };
  }
  /** What an item change would cost now and on the next bill (nothing changes). */
  private async preview(subscriptionId: string, items: Array<{ price_id: string; quantity: number }>): Promise<BillingPreview> {
    return previewOf(await this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}/preview`, 'PATCH', { items, ...CHARGE_NOW }));
  }
  /** Sets one kind of pack's quantity (or the seats beside a gifted Team),
   * keeping every other item as it is. */
  private async updatePacks(kind: 'storage' | 'compute' | 'seats', subscriptionId: string, packs: number, preview = false): Promise<any> {
    const catalog = await this.catalog();
    if (!catalog) throw new BillingRequestRejected('Paddle prices are not configured');
    const pack = kind === 'storage' ? catalog.storagePackPriceId : kind === 'compute' ? catalog.computePackPriceId : catalog.teamSeatPriceId;
    const what = kind === 'seats' ? 'seats' : `${kind} packs`;
    if (!pack) throw new BillingRequestRejected(`${what} are not configured`);
    if (!Number.isSafeInteger(packs) || packs < 0) throw new BillingRequestRejected(kind === 'seats' ? 'invalid seat count' : `invalid ${kind} pack count`);
    const subscription = await this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}`, 'GET');
    const plans = planPrices(catalog);
    // A plan's subscription, or one of packs and seats alone beside a gifted plan.
    if (!Array.isArray(subscription.items) || !subscription.items.some((item: any) => [...plans, ...addOnPrices(catalog)].includes(item.price?.id)))
      throw new BillingRequestRejected(`cannot add ${what} to a Paddle subscription without a plan`);
    if (subscription.items.some((item: any) => ![...plans, ...addOnPrices(catalog)].includes(item.price?.id)))
      throw new BillingRequestRejected(`Paddle subscription has unexpected items; reconcile before changing ${what}`);
    if (kind === 'seats' && subscription.items.some((item: any) => plans.includes(item.price?.id)))
      throw new BillingRequestRejected('seats on a plan subscription change with the plan');
    const items = [...subscription.items.filter((item: any) => item.price.id !== pack)
      .map((item: any) => ({ price_id: item.price.id as string, quantity: Number(item.quantity) })),
    ...(packs ? [{ price_id: pack, quantity: packs }] : [])];
    const ending = packsEnding(catalog, subscription);
    // Packs alone end with the last one, when the period paid for ends (as
    // Cancel does: Paddle has no empty subscription); adding one back keeps it.
    if (!items.length) return preview ? NOTHING_CHANGES : ending ? { id: subscriptionId }
      : this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, 'POST', { effective_from: 'next_billing_period' });
    if (ending && !preview) await this.keep(subscriptionId);
    if (sameItems(subscription.items, items)) return preview ? NOTHING_CHANGES : { id: subscriptionId };
    if (preview) return this.preview(subscriptionId, items);
    return this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}`, 'PATCH', { items, ...CHARGE_NOW });
  }
  /** Removes the end that removing the last pack scheduled. Paddle takes that
   * change only on its own ("cannot combine updating scheduled_change with
   * other fields"), so items follow in a second write. */
  private async keep(subscriptionId: string) {
    await this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}`, 'PATCH', { scheduled_change: null });
  }
  async verifyWebhook(raw: Buffer, signature?: string): Promise<BillingEvent> {
    const c = await this.source();
    const parts = signature?.split(';').map((part) => part.trim()) ?? [];
    const timestamps = parts.filter((part) => part.startsWith('ts=')).map((part) => part.slice(3));
    const timestamp = timestamps[0];
    if (!c.webhookSecret || timestamps.length !== 1 || !timestamp || !/^\d+$/.test(timestamp)
      || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300)
      throw new Error('invalid or expired Paddle webhook signature');
    const expected = crypto.createHmac('sha256', c.webhookSecret).update(`${timestamp}:`).update(raw).digest();
    if (!parts.filter((part) => part.startsWith('h1=')).some((part) => {
      const hash = part.slice(3);
      return /^[a-f0-9]{64}$/i.test(hash) && crypto.timingSafeEqual(Buffer.from(hash, 'hex'), expected);
    })) throw new Error('invalid Paddle webhook signature');
    const event = JSON.parse(raw.toString('utf8'));
    const created = Date.parse(event.occurred_at) / 1000;
    if (typeof event.event_id !== 'string' || !event.event_id || !Number.isFinite(created)
      || typeof event.event_type !== 'string' || !event.data || typeof event.data !== 'object')
      throw new Error('invalid Paddle webhook event');
    if (!(PADDLE_WEBHOOK_EVENTS as readonly string[]).includes(event.event_type))
      return { id: event.event_id, type: 'ignored', created, data: { object: {} } };
    const s = event.data;
    if (typeof s.id !== 'string' || !s.id.startsWith('sub_') || typeof s.customer_id !== 'string'
      || !['active', 'trialing', 'past_due', 'paused', 'canceled'].includes(s.status) || !Array.isArray(s.items))
      throw new Error('invalid Paddle subscription snapshot');
    const end = s.current_billing_period?.ends_at ? Date.parse(s.current_billing_period.ends_at) / 1000 : undefined;
    // BillingEvent is the existing internal reconciliation format, not a raw
    // Stripe event. Retain it so both providers share the tested state machine.
    return { id: event.event_id, created,
      type: s.status === 'canceled' ? 'customer.subscription.deleted' : 'customer.subscription.updated',
      checkoutId: event.event_type === 'subscription.created' ? s.transaction_id : undefined,
      data: { object: { id: s.id, customer: s.customer_id, status: s.status,
        cancel_at_period_end: s.scheduled_change?.action === 'cancel', current_period_end: end,
        items: { data: s.items.map((item: any) => ({ id: item.price?.id,
          price: { id: item.price?.id, product: item.price?.product_id }, quantity: item.quantity })) } } } };
  }
  /** Absence is claimed only from a successful, complete read showing that the
   * write had no effect; anything ambiguous stays null for an operator. */
  async reconcileRequest(intent: BillingRequestIntent, reference: string, createdAt: number) {
    const absent = { absent: true } as const;
    if (intent.kind === 'abandon') {
      if (!intent.checkoutId) return null;
      const transaction = await this.request(`/transactions/${encodeURIComponent(intent.checkoutId)}`, 'GET');
      return transaction.status === 'canceled' ? { id: intent.checkoutId } : absent;
    }
    if (intent.kind !== 'checkout') {
      if (!intent.subscriptionId) return null;
      const catalog = await this.catalog();
      if (intent.kind === 'resume') {
        const subscription = await this.request(`/subscriptions/${encodeURIComponent(intent.subscriptionId)}`, 'GET');
        return subscription.status !== 'canceled' && subscription.scheduled_change?.action !== 'cancel' ? { id: intent.subscriptionId } : absent;
      }
      if (intent.kind === 'storage' && (intent.storagePacks === undefined || !catalog?.storagePackPriceId)) return null;
      if (intent.kind === 'compute' && (intent.computePacks === undefined || !catalog?.computePackPriceId)) return null;
      const subscription = await this.request(`/subscriptions/${encodeURIComponent(intent.subscriptionId)}`, 'GET');
      if (intent.kind === 'cancel') return subscription.status === 'canceled' || subscription.scheduled_change?.action === 'cancel'
        ? { id: intent.subscriptionId } : absent;
      if (!Array.isArray(subscription.items)) return null;
      // Each write is settled by the part of the item list it changed. Packs
      // alone that are ending hold none from then on.
      const packs = (price: string) => packsEnding(catalog, subscription) ? 0 : packCount(price, subscription.items);
      if (intent.kind === 'storage') return packs(catalog!.storagePackPriceId!) === intent.storagePacks
        ? { id: intent.subscriptionId } : absent;
      if (intent.kind === 'compute') return packs(catalog!.computePackPriceId!) === intent.computePacks
        ? { id: intent.subscriptionId } : absent;
      // Seats beside a gifted Team, settled by the seat line alone.
      if (intent.kind === 'seats' && !intent.plan) return intent.seats === undefined || !catalog ? null
        : packs(catalog.teamSeatPriceId) === intent.seats ? { id: intent.subscriptionId } : absent;
      if (!intent.plan || !intent.seats) return null;
      const planItems = subscription.items.filter((item: any) => !packPrices(catalog).includes(item.price?.id));
      return sameItems(planItems, await this.items(intent.plan, intent.seats)) ? { id: intent.subscriptionId } : absent;
    }
    if (!(intent.plan ? intent.seats : intent.storagePacks || intent.computePacks || intent.seats) || !intent.successUrl) return null;
    let found: any;
    if (intent.checkoutId) {
      found = await this.request(`/transactions/${encodeURIComponent(intent.checkoutId)}`, 'GET');
      if (found.status === 'canceled') found = undefined;
    }
    if (!found) {
      // The random server-generated reference is persisted BEFORE sending the
      // create call. Require API origin as well; never trust browser custom_data
      // or caller-chosen idempotency keys as a tenant association.
      let next: string | null = `/transactions?per_page=200&origin=api&created_at[GTE]=${encodeURIComponent(new Date(createdAt - 60_000).toISOString())}`;
      const matches: any[] = [];
      let foreign = false;
      for (let page = 0; next && page < 20; page++) {
        const result = await this.request(next, 'GET', undefined, true);
        if (!Array.isArray(result.data)) throw new Error('Paddle transaction reconciliation returned invalid data');
        const carrying = result.data.filter((t: any) => t.custom_data?.karmax_request === `${reference}:checkout`);
        matches.push(...carrying.filter((t: any) => t.origin === 'api'));
        foreign ||= carrying.some((t: any) => t.origin !== 'api');
        next = result.meta?.pagination?.has_more ? result.meta.pagination.next : null;
        if (next) {
          const config = await this.source();
          const base = config.environment === 'sandbox' ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com';
          const url = new URL(next, base);
          if (url.origin !== base) throw new Error('invalid Paddle reconciliation pagination URL');
          next = url.pathname + url.search;
        }
      }
      if (next || matches.length > 1) return null;
      // A non-API transaction carrying the server reference is an anomaly for
      // an operator, never evidence either way.
      if (!matches.length) return foreign ? null : absent;
      found = matches[0];
    }
    if (found.collection_mode !== 'automatic' || !/^txn_[a-z0-9]+$/.test(found.id)
      || found.status === 'canceled' || !sameItems(found.items, await this.checkoutItems({ seats: 0, ...intent }))) return null;
    const url = checkoutUrl(intent.successUrl);
    url.searchParams.set('_ptxn', found.id);
    return { id: found.id, url: url.toString() };
  }
  /** A checkout's items: a plan and its seats (or, beside a gifted Team,
   * seats alone), then any packs. */
  private async checkoutItems(order: { plan?: 'individual' | 'team'; seats: number; storagePacks?: number; computePacks?: number }) {
    const catalog = await this.catalog();
    if (!catalog) throw new BillingRequestRejected('Paddle prices are not configured');
    const items = order.plan ? await this.items(order.plan, order.seats) : [];
    if (!order.plan && order.seats) {
      if (!Number.isSafeInteger(order.seats) || order.seats < 0) throw new BillingRequestRejected('invalid seat count');
      items.push({ price_id: catalog.teamSeatPriceId, quantity: order.seats });
    }
    for (const [kind, packs, price] of [['storage', order.storagePacks, catalog.storagePackPriceId],
      ['compute', order.computePacks, catalog.computePackPriceId]] as const) {
      if (!packs) continue;
      if (!price) throw new BillingRequestRejected(`${kind} packs are not configured`);
      if (!Number.isSafeInteger(packs) || packs < 0) throw new BillingRequestRejected(`invalid ${kind} pack count`);
      items.push({ price_id: price, quantity: packs });
    }
    if (!items.length) throw new BillingRequestRejected('a checkout needs a plan or a pack');
    return items;
  }
  private async items(plan: 'individual' | 'team', seats: number) {
    const catalog = await this.catalog();
    if (!catalog) throw new BillingRequestRejected('Paddle prices are not configured');
    if (!Number.isSafeInteger(seats) || seats < 1) throw new BillingRequestRejected('invalid seat count');
    const items = [{ price_id: plan === 'individual' ? catalog.individualPriceId : catalog.teamBasePriceId, quantity: 1 }];
    const extra = seats - HOSTED_PLANS.team.includedActiveUsers;
    if (plan === 'team' && extra > 0) items.push({ price_id: catalog.teamSeatPriceId, quantity: extra });
    return items;
  }
  private async request(path: string, method: string, body?: unknown, envelope = false): Promise<any> {
    const c = await this.source();
    if (!c.apiKey) throw new BillingRequestRejected('Paddle API key is not configured');
    const base = c.environment === 'sandbox' ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com';
    try {
    const response = await this.fetcher(`${base}${path}`, { method,
      headers: { Authorization: `Bearer ${c.apiKey}`, 'Content-Type': 'application/json', 'Paddle-Version': '1' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000) });
    const result = await response.json().catch(() => ({})) as any;
    if (!response.ok) {
      const message = `Paddle request failed (${response.status}, ${result.error?.code ?? 'unknown_error'})`;
      if (response.status >= 400 && response.status < 500) throw new BillingRequestRejected(message);
      throw new Error(`${message}; reconcile before retrying`);
    }
    if (!result.data) throw new Error('Paddle returned no data; reconcile before retrying');
    return envelope ? result : result.data;
    } catch (error) {
      // A failed preflight read cannot have performed a financial write.
      if (method === 'GET') throw new BillingRequestRejected(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
}

/** Every change to what a subscription bills is charged (or credited) at
 * once, prorated, and a declined payment leaves the subscription as it was:
 * nothing waits for the next bill (wiki reviews/2026-12-05-dharmaartha-billing
 * DB-1). */
const CHARGE_NOW = { proration_billing_mode: 'prorated_immediately', on_payment_failure: 'prevent_change' } as const;

/** Money as Paddle states it: cents, tax apart. */
export interface BillingTotals { subtotalCents: number; taxCents: number; totalCents: number }

/** What a change would cost (DB-3): now, credited, and on the next bill. */
export interface BillingPreview {
  /** Charged at once; null when nothing is. */
  now: BillingTotals | null;
  /** Credited for time already paid (a removal). */
  creditCents: number;
  next: (BillingTotals & { at: number }) | null;
  currency: string;
}

const NOTHING_CHANGES: BillingPreview = { now: null, creditCents: 0, next: null, currency: 'USD' };

export interface NextBill extends BillingTotals {
  at: number;
  currency: string;
  lines: Array<BillingTotals & { name: string; quantity: number; prorated?: boolean }>;
}

/** A purchase's payment as Paddle's transaction shows it. */
export interface CreditPayment {
  state: 'paid' | 'pending' | 'declined' | 'failed' | 'open';
  transactionId: string;
  taxCents?: number;
  totalCents?: number;
}

function cents(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function totalsOf(totals: any): BillingTotals {
  return { subtotalCents: cents(totals?.subtotal), taxCents: cents(totals?.tax), totalCents: cents(totals?.total ?? totals?.grand_total) };
}

function previewOf(result: any): BillingPreview {
  const now = result?.immediate_transaction?.details?.totals;
  const next = result?.next_transaction?.details?.totals;
  const summary = result?.update_summary;
  return { now: now && cents(now.total) ? totalsOf(now) : null,
    creditCents: summary?.result?.action === 'credit' ? cents(summary.result.amount) : 0,
    next: next && result?.next_billed_at ? { ...totalsOf(next), at: Date.parse(result.next_billed_at) } : null,
    currency: String(now?.currency_code ?? next?.currency_code ?? 'USD') };
}

/** A past-due charge is declined for now, but Paddle may still collect it:
 * it stays open, so its credit is given should it be paid after all. A
 * checkout not yet paid (draft, ready) is `open`. */
function paymentOf(transaction: any): CreditPayment {
  const status = String(transaction.status);
  const state = ['completed', 'paid'].includes(status) ? 'paid' as const
    : status === 'canceled' ? 'failed' as const : status === 'past_due' ? 'declined' as const
      : ['draft', 'ready'].includes(status) ? 'open' as const : 'pending' as const;
  const totals = transaction.details?.totals;
  return { state, transactionId: String(transaction.id),
    ...(state === 'paid' && totals ? { taxCents: cents(totals.tax), totalCents: cents(totals.grand_total ?? totals.total) } : {}) };
}

function packCount(pack: string, items: any[]): number {
  return items.filter((item) => item.price?.id === pack).reduce((sum, item) => sum + Number(item.quantity), 0);
}

function planPrices(catalog: SubscriptionCatalogConfig | undefined): string[] {
  return [catalog?.individualPriceId, catalog?.teamBasePriceId].filter((id): id is string => Boolean(id));
}

/** A subscription of packs alone (no plan) that its last pack's removal set to end. */
function packsEnding(catalog: SubscriptionCatalogConfig | undefined, subscription: any): boolean {
  return subscription?.scheduled_change?.action === 'cancel' && Array.isArray(subscription.items)
    && !subscription.items.some((item: any) => planPrices(catalog).includes(item.price?.id));
}

/** The prices of every kind of pack the catalog offers. */
function packPrices(catalog: SubscriptionCatalogConfig | undefined): string[] {
  return [catalog?.storagePackPriceId, catalog?.computePackPriceId].filter((id): id is string => Boolean(id));
}

/** What may ride beside a gifted plan with no plan of its own: packs and Team seats. */
function addOnPrices(catalog: SubscriptionCatalogConfig | undefined): string[] {
  return [...packPrices(catalog), ...(catalog?.teamSeatPriceId ? [catalog.teamSeatPriceId] : [])];
}

/** The pack lines a rewrite keeps unchanged (Paddle has no zero quantity). */
function packItems(catalog: SubscriptionCatalogConfig | undefined, current: any): Array<{ price_id: string; quantity: number }> {
  if (!Array.isArray(current)) return [];
  return packPrices(catalog).map((pack) => ({ price_id: pack, quantity: packCount(pack, current) }))
    .filter((item) => item.quantity > 0);
}

function sameItems(actual: any, expected: Array<{ price_id: string; quantity: number }>): boolean {
  return Array.isArray(actual) && actual.length === expected.length && expected.every((item) =>
    actual.filter((candidate) => candidate.price?.id === item.price_id && candidate.quantity === item.quantity).length === 1);
}

function checkoutUrl(successUrl: string): URL {
  const url = new URL('/billing/checkout', successUrl);
  url.searchParams.set('success', successUrl);
  return url;
}
