// Payment failed (DB-5, wiki reviews/2026-12-05-dharmaartha-billing): when a
// subscription goes past due its owners get an inbox item and an e-mail with a
// Pay now link and the date what it pays for stops — once per episode — and the
// item goes once it is paid. The grace and Pay now show beside a gift too (DB-6).
import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { PaddleSubscriptionProvider, type PaddleRuntimeConfig } from '../src/billing/paddle.js';
import { PAST_DUE_GRACE_MS, SubscriptionBillingService } from '../src/billing/subscriptions.js';
import { notifyPastDue, pastDueStops } from '../src/billing/past-due.js';
import { storeBackends } from './helpers/store-backends.js';

const config: PaddleRuntimeConfig = { environment: 'sandbox', apiKey: 'pdl_sdbx_apikey_test', webhookSecret: 'pdl_ntfset_test',
  clientToken: 'test_token', individualPriceId: 'pri_individual', teamBasePriceId: 'pri_team', teamSeatPriceId: 'pri_seat',
  storagePackPriceId: 'pri_storage', computePackPriceId: 'pri_compute', computePackProductId: 'pro_compute' };
const products: Record<string, string> = { pri_seat: 'pro_team', pri_storage: 'pro_storage', pri_compute: 'pro_compute', pri_team: 'pro_team' };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe.each(storeBackends)('payment-failed notices ($name)', ({ open }) => {
  async function fixture() {
    const store = await open({ hosted: true });
    cleanups.push(() => store.close());
    const organization = await store.createOrganization({ name: 'DharmaArtha Maxxer', ownerUserId: 'owner' });
    await store.createUser?.({ id: 'owner', email: 'owner@example.test', name: 'Owner' } as any).catch(() => undefined);
    const items = [['pri_seat', 1], ['pri_storage', 2], ['pri_compute', 22]].map(([price, quantity]) => ({ price: { id: price, product_id: products[price as string] }, quantity }));
    const requests: string[] = [];
    const fetcher = vi.fn(async (url: any, init: any) => {
      const parsed = new URL(String(url));
      requests.push(`${init.method} ${parsed.pathname}${parsed.search}`);
      if (parsed.pathname === '/transactions' && init.method === 'POST') return Response.json({ data: { id: 'txn_checkout' } });
      if (parsed.pathname === '/transactions' && parsed.searchParams.get('status') === 'past_due')
        return Response.json({ data: [{ id: 'txn_01m8y1va0jgg4gtrczjgam1khy', created_at: '2026-12-03T13:35:00Z' }] });
      return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    });
    const billing = new SubscriptionBillingService(store, new PaddleSubscriptionProvider(() => config, fetcher as any), true);
    await billing.gift(organization.id, 'team', 'user:operator', 'gift-team-key', 2);
    await billing.checkoutPacks(organization.id, { seats: 1 }, { success: 'https://tavya.test/s', cancel: 'https://tavya.test/c' }, 'packs-checkout');
    let sequence = 0;
    const deliver = async (status: string, at: number) => {
      const raw = Buffer.from(JSON.stringify({ event_id: `evt_${++sequence}`, event_type: sequence === 1 ? 'subscription.created' : 'subscription.updated',
        occurred_at: new Date(at).toISOString(), data: { id: 'sub_1', customer_id: 'ctm_1', transaction_id: 'txn_checkout', status, items,
          scheduled_change: null, current_billing_period: { starts_at: '2026-12-03T13:34:00Z', ends_at: '2027-01-03T13:34:00Z' } } }));
      const timestamp = Math.floor(Date.now() / 1000);
      await billing.handleWebhook(raw, `ts=${timestamp};h1=${crypto.createHmac('sha256', config.webhookSecret!).update(`${timestamp}:`).update(raw).digest('hex')}`);
    };
    await deliver('active', Date.now() - 60_000);
    const sent: Array<{ to: string; subject: string; text: string }> = [];
    const notify = (now = Date.now()) => notifyPastDue({ store, billing, siteName: async () => 'tavya',
      email: { configured: async () => true, send: async (message) => { sent.push(message); } },
      userEmail: async (userId) => userId === 'owner' ? 'owner@example.test' : undefined,
      planUrl: async () => 'https://tavya.test/dharmaartha/settings#settings-plan' }, now);
    const inbox = async () => ((await store.db.prepare(`SELECT userId, subject FROM inbox WHERE organizationId=? AND taskId=?`)
      .all(organization.id, `billing:${organization.id}`)) as Array<{ userId: string; subject: string }>).map((row) => ({ ...row, subject: JSON.parse(row.subject) }));
    return { store, organization, billing, deliver, notify, sent, inbox, requests };
  }

  it('tells the owners once, with Pay now and the date the seats and packs stop, and withdraws it once paid', async () => {
    const f = await fixture();
    expect(await f.notify()).toBe(0);
    expect(f.sent).toHaveLength(0);
    await f.deliver('past_due', Date.now());
    const state = await f.billing.current(f.organization.id) as any;
    // DB-6: a gift makes access "active", but the grace still shows.
    expect(state).toMatchObject({ access: 'active', status: 'past_due', gift: { plan: 'team' } });
    expect(state.graceEndsAt).toBeGreaterThan(Date.now() + PAST_DUE_GRACE_MS - 60_000);

    expect(await f.notify()).toBe(1);
    expect(await f.inbox()).toEqual([{ userId: 'owner', subject: { kind: 'billing', stage: 'past_due', pastDueAt: expect.any(Number),
      graceEndsAt: state.graceEndsAt, stops: '1 seat, 2 storage packs and 22 monthly $10 packs' } }]);
    expect(f.sent).toEqual([{ to: 'owner@example.test', subject: 'Payment failed for DharmaArtha Maxxer\'s tavya subscription',
      text: expect.stringContaining('Pay now: https://tavya.test/billing/checkout?success=') }]);
    const text = f.sent[0]!.text;
    expect(text).toContain('_ptxn=txn_01m8y1va0jgg4gtrczjgam1khy');
    expect(text).toContain(`Unless it is paid by ${new Date(state.graceEndsAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}, 1 seat, 2 storage packs and 22 monthly $10 packs stop.`);
    expect(text).toContain('credit packs you bought stay yours');
    expect(text).toContain('Payments are handled by Paddle; your bank may show "Paddle".');
    // Reading what is owed is a read: nothing about the transaction changes.
    expect(f.requests.filter((request) => !request.startsWith('GET ') && request !== 'POST /transactions')).toEqual([]);

    // The next sweeps tell nobody again.
    expect(await f.notify()).toBe(0);
    expect(f.sent).toHaveLength(1);
    // Paid: the item goes.
    await f.deliver('active', Date.now() + 1_000);
    await f.notify();
    expect(await f.inbox()).toEqual([]);
    // A later failure is a new episode, told again.
    await f.deliver('past_due', Date.now() + 2_000);
    expect(await f.notify(Date.now() + 3_000)).toBe(1);
  });

  it('says what stops in words', () => {
    expect(pastDueStops({ billedPlan: 'team', teamSeats: { paid: 2 } })).toBe('the Team plan and its 2 extra seats');
    expect(pastDueStops({ billedPlan: 'individual', storagePacks: 1 })).toBe('the Individual plan and 1 storage pack');
    expect(pastDueStops({ billedPlan: 'free' })).toBe('what the subscription pays for');
  });
});
