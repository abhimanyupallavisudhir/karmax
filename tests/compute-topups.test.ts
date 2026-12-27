// Prepaid credit (wiki features/managed-compute § Prepaid credit): credit
// packs are bought once and charged at once — by an owner, or by auto top-up
// when credit runs low (one kind of purchase, one price: $10 before tax for $10
// of credit). Credit lasts until used or a year after its payment; a month
// uses its own credit first, then packs, the soonest to expire first. Every
// suite runs on SQLite and, where KARMAX_TEST_POSTGRES_URL is set (CI: 16), on
// PostgreSQL, since the ledger's queries are on the hot path of every hold.
import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { PaddleSubscriptionProvider, type PaddleRuntimeConfig } from '../src/billing/paddle.js';
import { STORAGE_PACKS_NEED_A_PLAN, SubscriptionBillingService } from '../src/billing/subscriptions.js';
import { COMPUTE_TOP_UP, ComputeTopUps } from '../src/billing/compute-topups.js';
import { closeComputeMonths, computeCredit, prepaidCredit, prepaidExpiry } from '../src/world/managed-compute.js';
import { storeBackends } from './helpers/store-backends.js';
import { WorldProviderConnectionService } from '../src/world/connections.js';
import { FREE_COMPUTER } from '../src/domain/entitlements.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const config: PaddleRuntimeConfig = { environment: 'sandbox', apiKey: 'pdl_sdbx_apikey_test', webhookSecret: 'pdl_ntfset_test',
  clientToken: 'test_token', individualPriceId: 'pri_individual', teamBasePriceId: 'pri_team', teamSeatPriceId: 'pri_seat',
  computePackPriceId: 'pri_compute', computePackProductId: 'pro_compute', storagePackPriceId: 'pri_storage' };
const item = (price: string, quantity: number) => ({ price: { id: price, product_id: 'pro_plan' }, quantity });
const signed = (value: unknown) => {
  const raw = Buffer.from(JSON.stringify(value));
  const timestamp = Math.floor(Date.now() / 1000);
  return { raw, signature: `ts=${timestamp};h1=${crypto.createHmac('sha256', config.webhookSecret!).update(`${timestamp}:`).update(raw).digest('hex')}` };
};
const DAY = 24 * 60 * 60_000;

/** A Paddle API with one subscription, its one-time charges and credit-pack
 * checkouts. `next` is what the next charge does: get paid, be declined
 * outright (402), go past due, stay pending, or be made with its answer lost.
 * Tax is 18% on top (tax-exclusive prices), as for the buyer in India. */
function paddle() {
  const charges: any[] = [];
  const previews: any[] = [];
  const transactions: any[] = [];
  const checkouts: any[] = [];
  let next: 'completed' | 'declined' | 'past_due' | 'lost' | 'billed' = 'completed';
  const totals = (items: any[]) => {
    const subtotal = items.reduce((sum, i) => sum + Number(i.price.unit_price.amount) * i.quantity, 0);
    return { subtotal: String(subtotal), tax: String(Math.round(subtotal * 0.18)), total: String(subtotal + Math.round(subtotal * 0.18)),
      grand_total: String(subtotal + Math.round(subtotal * 0.18)), currency_code: 'USD' };
  };
  const fetcher = vi.fn(async (url: any, init: any) => {
    const parsed = new URL(String(url));
    if (init.method === 'POST' && parsed.pathname === '/transactions') {
      const body = JSON.parse(init.body);
      if (!body.custom_data?.karmax_topup) return Response.json({ data: { id: 'txn_checkout' } });
      const transaction = { id: `txn_credit${checkouts.length + 1}`, status: 'ready', origin: 'api', custom_data: body.custom_data, items: body.items,
        details: { totals: totals(body.items) }, body };
      checkouts.push(transaction);
      return Response.json({ data: transaction }, { status: 201 });
    }
    const checkout = checkouts.find((transaction) => parsed.pathname === `/transactions/${transaction.id}`);
    if (checkout && init.method === 'GET') return Response.json({ data: checkout });
    if (checkout && init.method === 'PATCH') { checkout.status = JSON.parse(init.body).status; return Response.json({ data: checkout }); }
    if (init.method === 'POST' && parsed.pathname === '/subscriptions/sub_1/charge/preview') {
      const body = JSON.parse(init.body);
      previews.push(body);
      return Response.json({ data: { id: 'sub_1', immediate_transaction: { details: { totals: totals(body.items) } }, next_transaction: null } });
    }
    if (init.method === 'POST' && parsed.pathname === '/subscriptions/sub_1/charge') {
      const body = JSON.parse(init.body);
      charges.push(body);
      if (next === 'declined') return Response.json({ error: { code: 'subscription_payment_declined' } }, { status: 402 });
      transactions.push({ id: `txn_${transactions.length + 1}`, origin: 'subscription_charge', subscription_id: 'sub_1',
        status: next === 'lost' ? 'completed' : next, created_at: new Date().toISOString(),
        details: { totals: totals(body.items) },
        items: body.items.map((i: any) => ({ price: { id: `pri_nc_${transactions.length}`, ...i.price }, quantity: i.quantity })) });
      if (next === 'lost') throw new Error('connection reset');
      return Response.json({ data: { id: 'sub_1', status: 'active' } }, { status: 201 });
    }
    if (init.method === 'GET' && parsed.pathname === '/transactions') {
      expect(parsed.searchParams.get('subscription_id')).toBe('sub_1');
      expect(parsed.searchParams.get('origin')).toBe('subscription_charge');
      return Response.json({ data: transactions, meta: { pagination: { has_more: false } } });
    }
    if (parsed.pathname === '/subscriptions/sub_1') return Response.json({ data: { id: 'sub_1', status: 'active', items: [item('pri_individual', 1)] } });
    return Response.json({ error: { code: 'not_found' } }, { status: 404 });
  });
  return { provider: new PaddleSubscriptionProvider(() => config, fetcher as any), charges, previews, transactions, checkouts, fetcher,
    chargeNext: (mode: typeof next) => { next = mode; } };
}

describe.each(storeBackends)('prepaid credit ($name)', ({ open }) => {
  async function fixture(options: { offered?: boolean; plan?: 'paid' | 'gifted' | 'none' } = {}) {
    const store = await open({ hosted: true });
    cleanups.push(() => store.close());
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const api = paddle();
    const billing = new SubscriptionBillingService(store, api.provider, true);
    if ((options.plan ?? 'paid') === 'paid') {
      await billing.checkout(organization.id, 'individual', { success: 'https://tavya.test/s', cancel: 'https://tavya.test/c' }, 'topup-checkout');
      const delivery = signed({ event_id: 'evt_created', event_type: 'subscription.created', occurred_at: new Date().toISOString(),
        data: { id: 'sub_1', customer_id: 'ctm_1', transaction_id: 'txn_checkout', status: 'active', items: [item('pri_individual', 1)], scheduled_change: null } });
      await billing.handleWebhook(delivery.raw, delivery.signature);
    } else if (options.plan === 'gifted') await billing.gift(organization.id, 'team', 'user:operator', 'gift-team-key', 2);
    const told: Array<{ organizationId: string; subject: string; text: string }> = [];
    let offered = options.offered ?? true;
    const topUps = new ComputeTopUps(store, billing, { offered: async () => offered,
      tell: async (organizationId, message) => { told.push({ organizationId, ...message }); } });
    /** Managed usage booked at `at`, at the provider's price (half of tavya's). */
    const use = (id: string, chargeMicros: number, at = Date.now() - 60_000) => store.recordUsage({ id: `usage:aws:${id}`,
      organizationId: organization.id, provider: 'aws', kind: 'world.active', quantity: 1, unit: 'second', costMicros: chargeMicros / 2,
      startedAt: at - 1_000, endedAt: at, fundingSource: 'managed' });
    /** A hold just refused for want of credit (holdManagedCompute). */
    const short = (neededMicros = 1_000_000) => store.kvSet(`compute-short:${organization.id}`, JSON.stringify({ at: Date.now(), neededMicros }));
    /** A paid purchase as the ledger keeps it (`expires`: false for one bought before credit expired). */
    const grant = async (id: string, settledAt: number, creditMicros = 10_000_000, expires = true) => {
      await store.createComputeTopUp({ id, organizationId: organization.id, creditMicros, amountCents: creditMicros / 10_000,
        subscriptionId: 'sub_1', requestedAt: settledAt, kind: 'manual' });
      await store.updateComputeTopUp(id, { state: 'paid', settledAt, ...(expires ? { expiresAt: prepaidExpiry(settledAt) } : {}) });
    };
    return { store, organization, api, billing, topUps, told, use, short, grant, offer: (value: boolean) => { offered = value; } };
  }

  describe('auto top-up', () => {
    it('buys a $10 pack (plus tax) when work runs short, credits it once Paddle has the payment, and stops at the monthly cap', async () => {
      const f = await fixture();
      expect(await f.topUps.status(f.organization.id)).toMatchObject({ enabled: false, offered: true, capCents: 5_000, amountCents: 1_000, spentCents: 0 });
      await f.topUps.configure(f.organization.id, { enabled: true, capCents: 2_000 }, 'owner');
      await f.use('most', 4_500_000);
      // $0.50 left, but nothing needs it: no charge.
      expect(await f.topUps.run()).toBe(0);
      expect(f.api.charges).toHaveLength(0);
      await f.short();
      const before = Date.now();
      expect(await f.topUps.run()).toBe(1);
      // The same item as a pack bought by hand: tax-exclusive, so $10 is $10 of credit.
      expect(f.api.charges).toEqual([{ effective_from: 'immediately', on_payment_failure: 'prevent_change', items: [{ quantity: 1,
        price: { product_id: 'pro_compute', name: '$10 credit pack', description: expect.stringMatching(/^Credit pack topup_/),
          tax_mode: 'external', unit_price: { amount: '1000', currency_code: 'USD' }, custom_data: { karmax_topup: expect.stringMatching(/^topup_/) } } }] }]);
      const [topUp] = await f.store.computeTopUps(f.organization.id);
      expect(topUp).toMatchObject({ state: 'paid', kind: 'auto', packs: 1, creditMicros: 10_000_000, amountCents: 1_000, transactionId: 'txn_1',
        taxCents: 180, totalCents: 1_180 });
      expect(topUp!.expiresAt! - prepaidExpiry(before)).toBeGreaterThanOrEqual(0);
      expect(topUp!.expiresAt! - prepaidExpiry(before)).toBeLessThan(60_000);
      expect(await computeCredit(f.store, f.organization.id)).toMatchObject({ creditMicros: 5_000_000, topUpMicros: 10_000_000,
        usedMicros: 4_500_000, availableMicros: 10_500_000 });
      expect(await f.store.kvGet(`compute-short:${f.organization.id}`)).toBeUndefined();

      // Short again: a second $10 fits the $20 cap, a third does not.
      await f.use('more', 9_000_000);
      await f.short();
      expect(await f.topUps.run()).toBe(1);
      await f.use('again', 10_000_000);
      await f.short();
      expect(await f.topUps.run()).toBe(0);
      expect(f.api.charges).toHaveLength(2);
      expect(await f.topUps.status(f.organization.id)).toMatchObject({ spentCents: 2_000 });
      // Packs bought by hand never count toward the auto top-up cap.
      await f.topUps.buy(f.organization.id, { packs: 2 }, 'owner', 'manual-beside-cap', 'https://tavya.test/s');
      expect(await f.topUps.status(f.organization.id)).toMatchObject({ spentCents: 2_000 });
      // Raising the cap lets the next one through.
      await f.topUps.configure(f.organization.id, { capCents: 3_000 }, 'owner');
      await f.use('yet more', 21_000_000);
      await f.short();
      expect(await f.topUps.run()).toBe(1);
    });

    it('never charges twice when Paddle\'s answer is lost: its records settle the charge', async () => {
      const f = await fixture();
      await f.topUps.configure(f.organization.id, { enabled: true }, 'owner');
      await f.use('most', 4_500_000);
      await f.short();
      f.api.chargeNext('lost');
      expect(await f.topUps.run()).toBe(1);
      expect((await f.store.computeTopUps(f.organization.id))[0]).toMatchObject({ state: 'uncertain' });
      // Nothing more is bought while it is uncertain; the next pass reads Paddle's records.
      expect(await f.topUps.maybeTopUp(f.organization.id)).toBe(false);
      await expect(f.topUps.buy(f.organization.id, { packs: 1 }, 'owner', 'while-uncertain', 'https://tavya.test/s'))
        .rejects.toThrow(/being confirmed/);
      await f.topUps.run();
      expect((await f.store.computeTopUps(f.organization.id))[0]).toMatchObject({ state: 'paid', transactionId: 'txn_1' });
      expect(f.api.charges).toHaveLength(1);
    });

    it('pauses for a day and tells the owners when the card is declined, and credits a past-due charge Paddle collects later', async () => {
      const f = await fixture();
      await f.topUps.configure(f.organization.id, { enabled: true }, 'owner');
      await f.use('most', 4_500_000);
      await f.short();
      f.api.chargeNext('declined');
      expect(await f.topUps.run()).toBe(0);
      expect((await f.store.computeTopUps(f.organization.id))[0]).toMatchObject({ state: 'failed' });
      expect(f.told).toEqual([expect.objectContaining({ subject: 'Compute top-up for Acme was declined',
        text: expect.stringContaining('Payments are handled by Paddle; your bank may show "Paddle".') })]);
      const paused = await f.topUps.status(f.organization.id);
      expect(paused.pausedUntil! - Date.now()).toBeGreaterThan(COMPUTE_TOP_UP.declinedPauseMs - 60_000);
      expect(await f.topUps.maybeTopUp(f.organization.id, Date.now() + 60 * 60_000)).toBe(false);
      // Turning it off and on again tries at once.
      await f.topUps.configure(f.organization.id, { enabled: false }, 'owner');
      await f.topUps.configure(f.organization.id, { enabled: true }, 'owner');
      f.api.chargeNext('past_due');
      expect(await f.topUps.run()).toBe(1);
      expect((await f.store.computeTopUps(f.organization.id))[0]).toMatchObject({ state: 'pending', error: 'declined' });
      expect(f.told).toHaveLength(2);
      expect((await computeCredit(f.store, f.organization.id)).topUpMicros).toBe(0);
      // Paddle's retry collects it: the credit arrives, nobody is told twice.
      f.api.transactions[0].status = 'completed';
      await f.topUps.run();
      expect((await f.store.computeTopUps(f.organization.id))[0]).toMatchObject({ state: 'paid' });
      expect((await computeCredit(f.store, f.organization.id)).topUpMicros).toBe(10_000_000);
      expect(f.told).toHaveLength(2);
    });

    it('is offered only once the billing terms describing it are approved, and only on an active paid subscription', async () => {
      const f = await fixture({ offered: false });
      await expect(f.topUps.configure(f.organization.id, { enabled: true }, 'owner')).rejects.toThrow('auto top-up is not offered yet');
      f.offer(true);
      await expect(f.topUps.configure(f.organization.id, { enabled: true, capCents: 500 }, 'owner')).rejects.toThrow(/monthly cap/);
      await f.topUps.configure(f.organization.id, { enabled: true }, 'owner');
      f.offer(false);
      await f.use('most', 4_500_000);
      await f.short();
      expect(await f.topUps.run()).toBe(0);
      const free = await fixture({ plan: 'none' });
      expect(await free.topUps.status(free.organization.id)).toMatchObject({ offered: false, reason: 'auto top-up needs an active paid subscription' });
    });
  });

  describe('credit packs bought by hand', () => {
    it('charges several packs once, at once, with the total and tax shown first, and replays an Idempotency-Key without a second charge', async () => {
      const f = await fixture();
      // The confirm's figures: Paddle's own preview, tax included.
      expect(await f.topUps.preview(f.organization.id, 3)).toMatchObject({ method: 'saved', packs: 3, creditMicros: 30_000_000, subtotalCents: 3_000,
        preview: { now: { subtotalCents: 3_000, taxCents: 540, totalCents: 3_540 } } });
      expect(f.api.previews).toHaveLength(1);
      expect(f.api.charges).toHaveLength(0);
      const purchase = await f.topUps.buy(f.organization.id, { packs: 3 }, 'owner', 'buy-three-packs', 'https://tavya.test/s');
      expect(purchase).toMatchObject({ state: 'paid', kind: 'manual', packs: 3, amountCents: 3_000, creditMicros: 30_000_000, method: 'saved',
        taxCents: 540, totalCents: 3_540 });
      expect(f.api.charges).toEqual([expect.objectContaining({ items: [expect.objectContaining({ quantity: 3,
        price: expect.objectContaining({ tax_mode: 'external', unit_price: { amount: '1000', currency_code: 'USD' } }) })] })]);
      // A retried request (a double click, a lost response) is the same purchase.
      expect(await f.topUps.buy(f.organization.id, { packs: 3 }, 'owner', 'buy-three-packs', 'https://tavya.test/s')).toMatchObject({ id: purchase.id, state: 'paid' });
      await expect(f.topUps.buy(f.organization.id, { packs: 4 }, 'owner', 'buy-three-packs', 'https://tavya.test/s')).rejects.toThrow(/another purchase/);
      expect(f.api.charges).toHaveLength(1);
      expect((await computeCredit(f.store, f.organization.id)).topUpMicros).toBe(30_000_000);
      await expect(f.topUps.buy(f.organization.id, { packs: 0 }, 'owner', 'buy-zero-packs', 'https://tavya.test/s')).rejects.toThrow(/whole number from 1/);
      await expect(f.topUps.buy(f.organization.id, { packs: 1 }, 'owner', 'bad', 'https://tavya.test/s')).rejects.toThrow(/Idempotency-Key/);
    });

    it('refuses a second purchase while one is being paid, and says a declined card failed without pausing auto top-up', async () => {
      const f = await fixture();
      f.api.chargeNext('billed');
      expect(await f.topUps.buy(f.organization.id, { packs: 1 }, 'owner', 'first-purchase', 'https://tavya.test/s')).toMatchObject({ state: 'pending' });
      await expect(f.topUps.buy(f.organization.id, { packs: 1 }, 'owner', 'second-purchase', 'https://tavya.test/s')).rejects.toThrow(/being confirmed/);
      f.api.transactions[0].status = 'completed';
      await f.topUps.run();
      f.api.chargeNext('declined');
      expect(await f.topUps.buy(f.organization.id, { packs: 1 }, 'owner', 'declined-purchase', 'https://tavya.test/s'))
        .toMatchObject({ state: 'failed', error: expect.stringMatching(/declined/) });
      expect((await f.topUps.settings(f.organization.id)).pausedUntil).toBeUndefined();
      expect(f.told).toHaveLength(0);
    });

    it('sells a gifted plan without a subscription packs at a checkout of their own, credited once paid, withdrawn when abandoned', async () => {
      const f = await fixture({ plan: 'gifted' });
      expect(await f.topUps.purchaseStatus(f.organization.id)).toMatchObject({ method: 'checkout' });
      expect(await f.topUps.preview(f.organization.id, 2)).toEqual({ method: 'checkout', packs: 2, creditMicros: 20_000_000, subtotalCents: 2_000 });
      const purchase = await f.topUps.buy(f.organization.id, { packs: 2 }, 'owner', 'gifted-checkout', 'https://tavya.test/settings?billing=credit');
      expect(purchase).toMatchObject({ state: 'pending', method: 'checkout', packs: 2,
        checkoutUrl: expect.stringMatching(/^https:\/\/tavya\.test\/billing\/checkout\?success=.*&_ptxn=txn_credit1$/) });
      expect(f.api.checkouts[0].body).toMatchObject({ collection_mode: 'automatic', custom_data: { karmax_topup: purchase.id },
        items: [{ quantity: 2, price: { product_id: 'pro_compute', tax_mode: 'external' } }] });
      // The same order asked again is the same checkout.
      expect(await f.topUps.buy(f.organization.id, { packs: 2 }, 'owner', 'gifted-checkout-again', 'https://tavya.test/s')).toMatchObject({ id: purchase.id });
      await f.topUps.run();
      expect((await computeCredit(f.store, f.organization.id)).topUpMicros).toBe(0);
      f.api.checkouts[0].status = 'completed';
      await f.topUps.run();
      expect((await f.store.computeTopUps(f.organization.id))[0]).toMatchObject({ state: 'paid', taxCents: 360, totalCents: 2_360 });
      expect((await computeCredit(f.store, f.organization.id)).topUpMicros).toBe(20_000_000);

      // A checkout nobody pays is withdrawn after a day.
      const open = await f.topUps.buy(f.organization.id, { packs: 1 }, 'owner', 'abandoned-checkout', 'https://tavya.test/s');
      await f.topUps.run(Date.now() + COMPUTE_TOP_UP.checkoutOpenMs + 1);
      expect(f.api.checkouts[1].status).toBe('canceled');
      expect((await f.store.computeTopUps(f.organization.id)).find((row) => row.id === open.id)).toMatchObject({ state: 'failed', error: 'the checkout was not paid' });
      // And one can be canceled by hand; a different order replaces an open one.
      const third = await f.topUps.buy(f.organization.id, { packs: 1 }, 'owner', 'third-checkout', 'https://tavya.test/s');
      const fourth = await f.topUps.buy(f.organization.id, { packs: 5 }, 'owner', 'fourth-checkout', 'https://tavya.test/s');
      expect(f.api.checkouts[2].status).toBe('canceled');
      expect(await f.topUps.cancelCheckout(f.organization.id, fourth.id)).toMatchObject({ state: 'failed' });
      expect(f.api.checkouts[3].status).toBe('canceled');
      expect(third.id).not.toBe(fourth.id);
    });

    // Owner's decision, 2026-12-21/22: a Free organization may buy credit
    // packs; storage packs stay with a plan (SPEC §16.2).
    it('sells a Free organization packs at a checkout of their own — no subscription, same price and expiry — credited once paid', async () => {
      const f = await fixture({ plan: 'none' });
      expect((await f.store.getOrganization(f.organization.id))?.plan).toBe('free');
      const connections = new WorldProviderConnectionService(f.store, undefined as any);
      expect(await connections.freeCap(f.organization.id)).toEqual(FREE_COMPUTER);
      expect(await f.topUps.purchaseStatus(f.organization.id)).toMatchObject({ method: 'checkout', pack: { priceCents: 1_000, creditMicros: 10_000_000 } });
      expect(await f.topUps.preview(f.organization.id, 3)).toEqual({ method: 'checkout', packs: 3, creditMicros: 30_000_000, subtotalCents: 3_000 });
      const purchase = await f.topUps.buy(f.organization.id, { packs: 3 }, 'owner', 'free-checkout', 'https://tavya.test/settings?billing=credit');
      expect(purchase).toMatchObject({ state: 'pending', method: 'checkout', packs: 3, amountCents: 3_000, creditMicros: 30_000_000,
        checkoutUrl: expect.stringMatching(/_ptxn=txn_credit1$/) });
      // A transaction of its own, for the pack product at the pack price; Paddle
      // finds or makes the customer at its checkout (none is known yet).
      expect(f.api.checkouts[0].body).toMatchObject({ collection_mode: 'automatic', custom_data: { karmax_topup: purchase.id },
        items: [{ quantity: 3, price: { product_id: 'pro_compute', tax_mode: 'external', unit_price: { amount: '1000', currency_code: 'USD' } } }] });
      expect(f.api.checkouts[0].body).not.toHaveProperty('customer_id');
      expect(f.api.charges).toHaveLength(0);
      // Paid at the checkout: the settle loop reads Paddle's transaction and credits it once.
      f.api.checkouts[0].status = 'completed';
      const paidAt = Date.now();
      await f.topUps.run(paidAt);
      await f.topUps.run(paidAt + 60_000);
      const [row] = await f.store.computeTopUps(f.organization.id);
      expect(row).toMatchObject({ state: 'paid', kind: 'manual', method: 'checkout', transactionId: 'txn_credit1', taxCents: 540, totalCents: 3_540,
        expiresAt: prepaidExpiry(row!.settledAt!) });
      expect(row!.subscriptionId).toBeUndefined();
      expect(await computeCredit(f.store, f.organization.id)).toMatchObject({ creditMicros: 0, topUpMicros: 30_000_000, availableMicros: 30_000_000 });
      expect((await prepaidCredit(f.store, f.organization.id, 0)).grants).toMatchObject([{ id: purchase.id, kind: 'manual', packs: 3,
        creditMicros: 30_000_000, leftMicros: 30_000_000, expiresAt: row!.expiresAt }]);
      // Still Free, with no subscription; paid credit lifts the small-computer cap.
      expect(await f.billing.current(f.organization.id)).toMatchObject({ plan: 'free', billedPlan: 'free', status: 'none' });
      expect(await f.store.db.prepare('SELECT organizationId FROM subscription_billing_accounts WHERE organizationId=?').get(f.organization.id)).toBeUndefined();
      expect((await f.store.getOrganization(f.organization.id))?.plan).toBe('free');
      expect(await connections.freeCap(f.organization.id)).toBeUndefined();
      // Auto top-up charges a saved card, which Free has none of.
      expect(await f.topUps.status(f.organization.id)).toMatchObject({ offered: false, reason: 'auto top-up needs an active paid subscription' });
      // A month's use draws on the packs.
      await f.use('free-use', 4_000_000);
      expect((await computeCredit(f.store, f.organization.id)).availableMicros).toBe(26_000_000);
      // Storage packs stay with a plan, credit bought or not.
      await expect(f.billing.storagePacks(f.organization.id, 1, 'free-storage')).rejects.toThrow(STORAGE_PACKS_NEED_A_PLAN);
      await expect(f.billing.checkoutPacks(f.organization.id, { storagePacks: 1 }, { success: 'https://tavya.test/s', cancel: 'https://tavya.test/c' },
        'free-storage-checkout')).rejects.toThrow(STORAGE_PACKS_NEED_A_PLAN);
    });

    it('sells a Free organization whose plan ended packs at a checkout too, never charging the ended subscription', async () => {
      const f = await fixture();
      const ended = signed({ event_id: 'evt_canceled', event_type: 'subscription.canceled', occurred_at: new Date(Date.now() + 1_000).toISOString(),
        data: { id: 'sub_1', customer_id: 'ctm_1', status: 'canceled', items: [item('pri_individual', 1)], scheduled_change: null } });
      await f.billing.handleWebhook(ended.raw, ended.signature);
      expect((await f.store.getOrganization(f.organization.id))?.plan).toBe('free');
      expect(await f.topUps.purchaseStatus(f.organization.id)).toMatchObject({ method: 'checkout' });
      const purchase = await f.topUps.buy(f.organization.id, { packs: 1 }, 'owner', 'free-again', 'https://tavya.test/s');
      // As at every Paddle checkout (plans too), Paddle's own checkout finds
      // the returning customer: tavya keeps no Paddle customer id.
      expect(f.api.checkouts[0].body).toMatchObject({ custom_data: { karmax_topup: purchase.id } });
      expect(f.api.charges).toHaveLength(0);
      f.api.checkouts[0].status = 'completed';
      await f.topUps.run();
      expect((await computeCredit(f.store, f.organization.id)).topUpMicros).toBe(10_000_000);
    });

    it('needs the terms that offer it', async () => {
      const unoffered = await fixture({ offered: false });
      await expect(unoffered.topUps.buy(unoffered.organization.id, { packs: 1 }, 'owner', 'unoffered-pack', 'https://tavya.test/s')).rejects.toThrow(/not offered/);
    });
  });

  describe('spend order and expiry', () => {
    it('uses the month\'s own credit first, then packs soonest to expire first, credit that never expires last', async () => {
      const f = await fixture();
      const march = Date.UTC(2026, 2, 1);
      await f.grant('topup_old_unexpiring', Date.UTC(2025, 11, 1), 10_000_000, false);
      await f.grant('topup_b_newer', Date.UTC(2026, 1, 20));
      await f.grant('topup_a_older', Date.UTC(2026, 1, 10));
      // March: $5 included, $17 used: $12 beyond, $10 from the oldest pack, $2 from the next.
      await f.use('march', 17_000_000, march + 5 * DAY);
      await closeComputeMonths(f.store, Date.UTC(2026, 3, 1, 7));
      expect(await f.store.computeCreditDraws(f.organization.id)).toEqual([
        { month: '2026-03', topUpId: 'topup_a_older', drawnMicros: 10_000_000 },
        { month: '2026-03', topUpId: 'topup_b_newer', drawnMicros: 2_000_000 }]);
      const april = await prepaidCredit(f.store, f.organization.id, 5_000_000, Date.UTC(2026, 3, 2));
      expect(april.grants.map((grant) => [grant.id, grant.leftMicros])).toEqual([
        ['topup_a_older', 0], ['topup_b_newer', 8_000_000], ['topup_old_unexpiring', 10_000_000]]);
      expect(april).toMatchObject({ balanceMicros: 18_000_000, monthMicros: 18_000_000,
        nextExpiry: { at: prepaidExpiry(Date.UTC(2026, 1, 20)), micros: 8_000_000 } });
    });

    it('expires a pack a year after its payment, covering only use made before then, and records what expired', async () => {
      const f = await fixture();
      const paidAt = Date.UTC(2026, 0, 15, 12);
      const expiresAt = prepaidExpiry(paidAt);
      expect(expiresAt).toBe(Date.UTC(2027, 0, 15, 12));
      await f.grant('topup_expiring', paidAt);
      await f.grant('topup_later', Date.UTC(2026, 5, 1));
      // January 2027 before the expiry: $9 used, $4 beyond the month's $5, from the expiring pack.
      await f.use('jan-before', 9_000_000, Date.UTC(2027, 0, 10));
      let credit = await computeCredit(f.store, f.organization.id, Date.UTC(2027, 0, 14));
      expect(credit).toMatchObject({ topUpMicros: 20_000_000, availableMicros: 16_000_000 });
      // After it: $5 more, all from the later pack. The expired one keeps covering the $4 used before.
      await f.use('jan-after', 5_000_000, Date.UTC(2027, 0, 20));
      credit = await computeCredit(f.store, f.organization.id, Date.UTC(2027, 0, 25));
      expect(credit).toMatchObject({ topUpMicros: 14_000_000, usedMicros: 14_000_000, availableMicros: 5_000_000 });
      const ledger = await prepaidCredit(f.store, f.organization.id, 5_000_000, Date.UTC(2027, 0, 25));
      expect(ledger.grants.find((grant) => grant.id === 'topup_expiring')).toMatchObject({ leftMicros: 0, expiredMicros: 6_000_000 });
      expect(ledger.grants.find((grant) => grant.id === 'topup_later')).toMatchObject({ leftMicros: 5_000_000 });
      expect(ledger.balanceMicros).toBe(5_000_000);
      // Once January closes, the breakage is written down for good.
      await closeComputeMonths(f.store, Date.UTC(2027, 1, 1, 7));
      expect((await f.store.computeTopUps(f.organization.id)).find((row) => row.id === 'topup_expiring')).toMatchObject({ expiredMicros: 6_000_000 });
      expect(await f.store.computeCreditDraws(f.organization.id)).toEqual(expect.arrayContaining([
        { month: '2027-01', topUpId: 'topup_expiring', drawnMicros: 4_000_000 }, { month: '2027-01', topUpId: 'topup_later', drawnMicros: 5_000_000 }]));
      // A month unused leaves the expired pack's credit gone: February has only the later pack's $5.
      expect(await computeCredit(f.store, f.organization.id, Date.UTC(2027, 1, 2))).toMatchObject({ topUpMicros: 5_000_000, availableMicros: 10_000_000 });
    });

    it('keeps credit from before expiry was introduced until used, and reads months closed before draws were kept per purchase', async () => {
      const f = await fixture();
      const october = Date.UTC(2026, 9, 20), november = Date.UTC(2026, 10, 2);
      await f.grant('topup_legacy', october, 10_000_000, false);
      // October: $5 included, $8 used, so $3 of the top-up — closed the old way, with only its total.
      await f.store.setComputeCreditMonth(f.organization.id, '2026-10', { allowanceMicros: 5_000_000, drawnMicros: 3_000_000 });
      expect(await computeCredit(f.store, f.organization.id, november)).toMatchObject({ creditMicros: 5_000_000, topUpMicros: 7_000_000,
        usedMicros: 0, availableMicros: 12_000_000 });
      expect((await prepaidCredit(f.store, f.organization.id, 5_000_000, Date.UTC(2030, 0, 5))).grants[0]).toMatchObject({ leftMicros: 7_000_000 });
      expect((await prepaidCredit(f.store, f.organization.id, 5_000_000, november)).nextExpiry).toBeUndefined();
    });

    it('closes a month once: a later close or late usage changes nothing', async () => {
      const f = await fixture();
      const october = Date.UTC(2026, 9, 20), november = Date.UTC(2026, 10, 2);
      await f.grant('topup_a', october);
      await f.use('october', 8_000_000, october + 60_000);
      expect(await computeCredit(f.store, f.organization.id, october + 120_000)).toMatchObject({ topUpMicros: 10_000_000, availableMicros: 7_000_000 });
      await closeComputeMonths(f.store, november);
      expect(await f.store.computeCreditMonths(f.organization.id)).toEqual(expect.arrayContaining([{ month: '2026-10', allowanceMicros: 5_000_000, drawnMicros: 3_000_000 }]));
      await f.use('late', 2_000_000, october + 180_000);
      await closeComputeMonths(f.store, november + DAY);
      expect((await computeCredit(f.store, f.organization.id, november)).topUpMicros).toBe(7_000_000);
      expect(await f.store.computeCreditDraws(f.organization.id)).toEqual([{ month: '2026-10', topUpId: 'topup_a', drawnMicros: 3_000_000 }]);
    });
  });
});
