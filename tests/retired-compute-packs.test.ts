// Retiring the monthly compute pack (owner decision 2026-12-05; wiki
// features/managed-compute § Retired monthly packs): a subscription that still
// carries "$10 pack" lines keeps their credit until its next bill; the owners
// are e-mailed a few days before; the lines are removed a day before the
// renewal, billing nothing, so the renewal does not charge for them. Nothing
// is bought for anyone, and no transaction — a past-due one included — is touched.
import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { PaddleSubscriptionProvider, type PaddleRuntimeConfig } from '../src/billing/paddle.js';
import { SubscriptionBillingService } from '../src/billing/subscriptions.js';
import { RETIRED_PACKS, retireMonthlyComputePacks } from '../src/billing/retired-packs.js';
import { storeBackends } from './helpers/store-backends.js';

const config: PaddleRuntimeConfig = { environment: 'sandbox', apiKey: 'pdl_sdbx_apikey_test', webhookSecret: 'pdl_ntfset_test',
  clientToken: 'test_token', individualPriceId: 'pri_individual', teamBasePriceId: 'pri_team', teamSeatPriceId: 'pri_seat',
  storagePackPriceId: 'pri_storage', computePackPriceId: 'pri_compute', computePackProductId: 'pro_compute' };
const products: Record<string, string> = { pri_individual: 'pro_individual', pri_team: 'pro_team', pri_seat: 'pro_team', pri_storage: 'pro_storage', pri_compute: 'pro_compute' };
const renewal = Date.parse('2027-01-03T13:34:00Z');
const HOUR = 60 * 60_000;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A Paddle subscription that remembers its items and records every request. */
function paddle(initial: Array<[string, number]>, status: 'active' | 'past_due' = 'active') {
  const state = { items: initial.map(([price, quantity]) => ({ price: { id: price, product_id: products[price] }, quantity })),
    status, scheduled_change: null as null | { action: string } };
  const requests: Array<{ method: string; path: string; body?: any }> = [];
  const fetcher = vi.fn(async (url: any, init: any) => {
    const parsed = new URL(String(url));
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method: init.method, path: parsed.pathname, body });
    if (parsed.pathname === '/transactions' && init.method === 'POST') return Response.json({ data: { id: 'txn_checkout' } });
    if (parsed.pathname === '/subscriptions/sub_1' && init.method === 'GET') return Response.json({ data: { id: 'sub_1', ...state } });
    if (parsed.pathname === '/subscriptions/sub_1' && init.method === 'PATCH') {
      state.items = body.items.map((i: any) => ({ price: { id: i.price_id, product_id: products[i.price_id] }, quantity: i.quantity }));
      return Response.json({ data: { id: 'sub_1', ...state } });
    }
    if (parsed.pathname === '/subscriptions/sub_1/cancel') { state.scheduled_change = { action: 'cancel' }; return Response.json({ data: { id: 'sub_1', ...state } }); }
    return Response.json({ error: { code: 'not_found' } }, { status: 404 });
  });
  let sequence = 0;
  const event = (at: number, type = 'subscription.updated') => {
    const raw = Buffer.from(JSON.stringify({ event_id: `evt_${++sequence}`, event_type: type, occurred_at: new Date(at).toISOString(),
      data: { id: 'sub_1', customer_id: 'ctm_1', transaction_id: 'txn_checkout', status: state.status, items: state.items,
        scheduled_change: state.scheduled_change, current_billing_period: { starts_at: '2026-12-03T13:34:00Z', ends_at: new Date(renewal).toISOString() } } }));
    const timestamp = Math.floor(Date.now() / 1000);
    return { raw, signature: `ts=${timestamp};h1=${crypto.createHmac('sha256', config.webhookSecret!).update(`${timestamp}:`).update(raw).digest('hex')}` };
  };
  return { state, requests, event, provider: new PaddleSubscriptionProvider(() => config, fetcher as any) };
}

describe.each(storeBackends)('retired monthly compute packs ($name)', ({ open }) => {
  /** DharmaArtha's shape: a gifted Team, and beside it a subscription of 22 monthly packs and a seat. */
  async function fixture(items: Array<[string, number]> = [['pri_seat', 1], ['pri_compute', 22]], status: 'active' | 'past_due' = 'active') {
    const store = await open({ hosted: true });
    cleanups.push(() => store.close());
    const organization = await store.createOrganization({ name: 'DharmaArtha Maxxer', ownerUserId: 'owner' });
    const api = paddle(items, status);
    const billing = new SubscriptionBillingService(store, api.provider, true);
    await billing.gift(organization.id, 'team', 'user:operator', 'gift-team-key', 2);
    await billing.checkoutPacks(organization.id, { seats: 1 }, { success: 'https://tavya.test/s', cancel: 'https://tavya.test/c' }, 'packs-checkout');
    let delivery = api.event(Date.parse('2026-11-03T13:34:00Z'), 'subscription.created');
    await billing.handleWebhook(delivery.raw, delivery.signature);
    const told: Array<{ organizationId: string; subject: string; text: string }> = [];
    const alerts: string[] = [];
    const run = (now: number) => retireMonthlyComputePacks({ store, billing, siteName: async () => 'tavya',
      tell: async (organizationId, message) => { told.push({ organizationId, ...message }); },
      buyUrl: async () => 'https://tavya.test/dharmaartha/settings?buy=credit#settings-plan', alert: (message) => alerts.push(message) }, now);
    const deliver = async (at: number) => { delivery = api.event(at); await billing.handleWebhook(delivery.raw, delivery.signature); };
    return { store, organization, api, billing, told, alerts, run, deliver };
  }

  it('keeps the packs\' credit until the renewal, tells the owners three days before, and removes them a day before, billing nothing', async () => {
    const f = await fixture();
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ computePacks: 22, computeCreditMicros: 10_000_000 + 220_000_000 });
    // Weeks before: nothing.
    expect(await f.run(renewal - 10 * 24 * HOUR)).toEqual({ noticed: [], removed: [] });
    // Three days before: the e-mail, and no write.
    expect(await f.run(renewal - RETIRED_PACKS.noticeBeforeMs + HOUR)).toEqual({ noticed: [f.organization.id], removed: [] });
    expect(f.told).toEqual([{ organizationId: f.organization.id, subject: 'DharmaArtha Maxxer: $10 packs become one-time credit on 3 January 2027',
      text: expect.stringContaining('Your 22 monthly $10 packs ($220.00 of credits a month) stay until your next bill on 3 January 2027.') }]);
    const text = f.told[0]!.text;
    expect(text).toContain('That bill will not include them: $220.00 a month (plus tax) less than before.');
    expect(text).toContain('We will never buy credit for you.');
    expect(text).toContain('Buy a pack: https://tavya.test/dharmaartha/settings?buy=credit#settings-plan');
    expect(text).toContain('turn on auto top-up');
    expect(text).toContain('Payments are handled by Paddle; your bank may show "Paddle".');
    expect(f.api.requests.filter((r) => r.method !== 'GET')).toEqual([expect.objectContaining({ method: 'POST', path: '/transactions' })]);
    // A day before: the line goes, with do_not_bill; the seat stays.
    const removedAt = renewal - RETIRED_PACKS.removeBeforeMs + HOUR;
    expect(await f.run(removedAt)).toEqual({ noticed: [], removed: [f.organization.id] });
    expect(f.api.requests.filter((r) => r.method === 'PATCH')).toEqual([{ method: 'PATCH', path: '/subscriptions/sub_1',
      body: { items: [{ price_id: 'pri_seat', quantity: 1 }], proration_billing_mode: 'do_not_bill' } }]);
    // Paddle's notice of it arrives: the credit stays until the renewal …
    await f.deliver(removedAt + 60_000);
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ computePacks: 22 });
    expect(await f.billing.current(f.organization.id)).toMatchObject({ computePacks: 0, monthlyComputePacks: 22, monthlyComputePacksUntil: renewal,
      billedMonthlyPriceCents: 500 });
    // … and ends with it.
    await f.billing.reconcileEntitlements(renewal + 1);
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ computePacks: 0, computeCreditMicros: 10_000_000 });
    // Running again changes nothing and tells nobody twice.
    expect(await f.run(renewal - HOUR)).toEqual({ noticed: [], removed: [] });
    expect(f.told).toHaveLength(1);
    expect(f.api.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
  });

  it('never touches a past-due subscription\'s transactions: only its item list', async () => {
    const f = await fixture([['pri_seat', 1], ['pri_compute', 22]], 'past_due');
    await f.run(renewal - RETIRED_PACKS.removeBeforeMs + HOUR);
    expect(f.told).toHaveLength(1);
    const writes = f.api.requests.filter((r) => r.method !== 'GET');
    expect(writes.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /transactions', 'PATCH /subscriptions/sub_1']);
    expect(f.api.requests.some((r) => r.path.startsWith('/transactions/'))).toBe(false);
  });

  it('ends a subscription that carried nothing else at its renewal, and says so', async () => {
    const f = await fixture([['pri_compute', 3]]);
    await f.run(renewal - RETIRED_PACKS.removeBeforeMs + HOUR);
    expect(f.told[0]!.text).toContain('and as nothing else is on that subscription, it ends then');
    expect(f.told[0]!.text).not.toContain('turn on auto top-up');
    expect(f.api.requests.at(-1)).toMatchObject({ method: 'POST', path: '/subscriptions/sub_1/cancel', body: { effective_from: 'next_billing_period' } });
  });

  it('removes them at once, after telling the owners, when the deploy comes less than a day before the renewal; alerts when a removal keeps failing', async () => {
    const f = await fixture();
    await f.run(renewal - 3 * HOUR);
    expect(f.told).toHaveLength(1);
    expect(f.api.state.items.map((item) => item.price.id)).toEqual(['pri_seat']);

    const failing = await fixture();
    failing.api.provider.removeMonthlyComputePacks = async () => { throw new Error('Paddle request failed (500, internal_error); reconcile before retrying'); };
    await failing.run(renewal - 23 * HOUR);
    expect(failing.alerts).toEqual([]);
    await failing.run(renewal - HOUR);
    expect(failing.alerts).toEqual([expect.stringContaining('compute pack line is still on sub_1')]);
  });
});
