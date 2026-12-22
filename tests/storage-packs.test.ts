import { describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import crypto from 'node:crypto';
import { BillingRequestRejected, PaddleSubscriptionProvider, type PaddleRuntimeConfig } from '../src/billing/paddle.js';
import { FakeSubscriptionProvider, StripeSubscriptionProvider, SubscriptionBillingService,
  type SubscriptionProvider } from '../src/billing/subscriptions.js';
import { STORAGE_PACK } from '../src/domain/entitlements.js';
import { managedStorageLocationId } from '../src/store/storage-locations.js';
import { Store } from '../src/store/db.js';

const GIB = 1024 ** 3;
const urls = { success: 'https://tavya.test/success', cancel: 'https://tavya.test/cancel' };
const event = (id: string, type: string, object: any, created: number) =>
  Buffer.from(JSON.stringify({ id, type, created, data: { object } }));

/** An organization whose Team (or Individual) subscription was verified
 * through the stub provider, with `packs` storage packs on it. */
async function subscribed(plan: 'individual' | 'team' = 'team', packs = 0, location = ':memory:') {
  const store = await Store.create(location, { hosted: true });
  const organization = await store.createOrganization({ name: `Packs ${crypto.randomUUID().slice(0, 8)}`, ownerUserId: 'owner' });
  const provider = new FakeSubscriptionProvider();
  const billing = new SubscriptionBillingService(store, provider, true);
  await billing.checkout(organization.id, plan, urls, `checkout-${organization.id}`);
  let clock = 100;
  const snapshot = (status: string, count = packs) => ({
    id: 'sub_packs', customer: `cus_${organization.id}`, status, items: { data: [
      { id: 'si_base', price: { id: plan === 'team' ? 'price_team_base' : 'price_individual' }, quantity: 1 },
      ...(count ? [{ id: 'si_pack', price: { id: 'price_storage_pack' }, quantity: count }] : []),
    ] } });
  const deliver = (type: string, object: any) => billing.handleWebhook(event(`evt_${++clock}`, type, object, clock));
  const update = (status: string, count = packs) => deliver('customer.subscription.updated', snapshot(status, count));
  await update('active');
  const granted = async () => (await store.organizationEntitlements(organization.id)).storagePacks;
  return { store, organization, provider, billing, snapshot, deliver, update, granted };
}

async function storeBytes(store: Store, organizationId: string, bytes: number) {
  const id = managedStorageLocationId(organizationId);
  if (!await store.getStorageLocation(id)) await store.saveStorageLocation({ id, organizationId, name: 'Managed storage',
    kind: 'managed', config: {}, isDefault: true, status: 'ready', createdAt: Date.now(), updatedAt: Date.now() });
  await store.db.prepare(`INSERT INTO resource_snapshot_chunks (organizationId, chunkId, storageLocationId, refs, bytes)
    VALUES (?, ?, ?, 1, ?)`).run(organizationId, crypto.randomUUID(), id, bytes);
}

describe('storage packs from verified subscription state', () => {
  it('grants the verified pack quantity while access is active or in grace, and none once it lapses', async () => {
    const f = await subscribed('team', 2);
    expect(await f.billing.current(f.organization.id)).toMatchObject({ storagePacks: 2,
      storagePack: { bytes: STORAGE_PACK.bytes, monthlyPriceCents: 400, available: true } });
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ storagePacks: 2, storageQuotaBytes: 300 * GIB });

    await f.deliver('invoice.payment_failed', { id: 'in_1', customer: `cus_${f.organization.id}`, subscription: 'sub_packs' });
    const { graceEndsAt } = await f.billing.current(f.organization.id);
    expect(await f.granted()).toBe(2);
    await f.billing.reconcileEntitlements(graceEndsAt! + 1);
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ plan: 'free', storagePacks: 0, storageQuotaBytes: 5 * GIB });
    await f.deliver('invoice.paid', { id: 'in_1', customer: `cus_${f.organization.id}`, subscription: 'sub_packs' });
    expect(await f.granted()).toBe(2);

    for (const status of ['unpaid', 'paused', 'incomplete']) {
      await f.update(status);
      expect(await f.granted(), status).toBe(0);
      await f.update('active');
      expect(await f.granted()).toBe(2);
    }
    await f.update('active', 3);
    expect(await f.granted()).toBe(3);
    await f.deliver('customer.subscription.deleted', f.snapshot('canceled', 3));
    expect(await f.granted()).toBe(0);
    expect(await f.billing.current(f.organization.id)).toMatchObject({ status: 'canceled', storagePacks: 0 });
    await f.store.close();
  });

  it('never grants packs from a gift', async () => {
    const f = await subscribed('individual', 1);
    await f.billing.gift(f.organization.id, 'team', 'user:operator', 'gift-with-paid-packs');
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ plan: 'team', storagePacks: 1 });
    await f.deliver('customer.subscription.deleted', f.snapshot('canceled'));
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ plan: 'team', storagePacks: 0, storageQuotaBytes: 100 * GIB });
    await f.store.close();
  });

  it('refuses duplicate pack items rather than guessing a quantity', async () => {
    const f = await subscribed('team');
    const object = f.snapshot('active', 1);
    object.items.data.push({ id: 'si_pack_2', price: { id: 'price_storage_pack' }, quantity: 1 });
    await expect(f.deliver('customer.subscription.updated', object)).rejects.toThrow(/duplicate storage pack/);
    expect(await f.granted()).toBe(0);
    await f.store.close();
  });
});

const postgres = process.env.KARMAX_TEST_POSTGRES_URL;
(postgres ? describe : describe.skip)('storage packs on PostgreSQL', () => {
  it('persists verified packs and adds the column to an existing billing table', async () => {
    const admin = new Pool({ connectionString: postgres });
    try {
      await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
      let f = await subscribed('team', 2, postgres);
      expect(await f.billing.current(f.organization.id)).toMatchObject({ storagePacks: 2 });
      await f.store.close();
      await admin.query('ALTER TABLE subscription_billing_accounts DROP COLUMN "storagePacks"');
      const store = await Store.create(postgres!, { hosted: true });
      expect(await new SubscriptionBillingService(store, new FakeSubscriptionProvider(), true).current(f.organization.id))
        .toMatchObject({ plan: 'team', storagePacks: 0 });
      await store.close();
      await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
      f = await subscribed('individual', 1, postgres);
      expect(await f.granted()).toBe(1);
      await f.store.close();
    } finally {
      await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
      await admin.end();
    }
  });
});

describe('changing storage packs', () => {
  it('asks the provider for the new quantity and waits for verified state before granting it', async () => {
    const f = await subscribed('team', 1);
    expect(await f.billing.storagePacks(f.organization.id, 3, 'packs-to-three')).toEqual({ id: 'sub_packs' });
    expect(f.provider.calls.at(-1)).toMatchObject({ method: 'updateStoragePacks',
      input: { subscriptionId: 'sub_packs', storagePacks: 3 } });
    expect(await f.granted()).toBe(1);
    await f.billing.storagePacks(f.organization.id, 3, 'packs-to-three');
    expect(f.provider.calls.filter((call) => call.method === 'updateStoragePacks')).toHaveLength(1);
    await expect(f.billing.storagePacks(f.organization.id, 2, 'packs-to-three')).rejects.toThrow(/idempotency key/);
    await f.store.close();
  });

  it('accepts only a whole, non-negative pack count from an owner request with a key', async () => {
    const f = await subscribed('team');
    for (const packs of [-1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1])
      await expect(f.billing.storagePacks(f.organization.id, packs, `bad-packs-${String(packs)}`)).rejects.toThrow(/whole number/);
    await expect(f.billing.storagePacks(f.organization.id, 1, '')).rejects.toThrow(/Idempotency-Key/);
    expect(f.provider.calls.filter((call) => call.method === 'updateStoragePacks')).toHaveLength(0);
    await f.store.close();
  });

  it('needs a live paid subscription and a configured pack price', async () => {
    const store = await Store.create(':memory:', { hosted: true });
    const organization = await store.createOrganization({ name: 'Free', ownerUserId: 'owner' });
    const billing = new SubscriptionBillingService(store, new FakeSubscriptionProvider(), true);
    await expect(billing.storagePacks(organization.id, 1, 'free-packs')).rejects.toThrow(/^storage packs need a plan: choose Individual or Team first$/);
    await billing.gift(organization.id, 'team', 'user:operator', 'gift-no-packs');
    await expect(billing.storagePacks(organization.id, 1, 'gift-packs')).rejects.toThrow(/at checkout/);
    await store.close();

    const f = await subscribed('team');
    await f.update('canceled');
    await expect(f.billing.storagePacks(f.organization.id, 1, 'canceled-packs')).rejects.toThrow(/^storage packs need a plan: choose Individual or Team first$/);
    await f.store.close();

    const unpriced = await subscribed('team');
    vi.spyOn(unpriced.provider, 'catalog').mockReturnValue({ individualPriceId: 'price_individual',
      teamBasePriceId: 'price_team_base', teamSeatPriceId: 'price_team_seat' });
    await expect(unpriced.billing.storagePacks(unpriced.organization.id, 1, 'unpriced-packs')).rejects.toThrow(/not available/);
    expect((await unpriced.billing.current(unpriced.organization.id)).storagePack?.available).toBe(false);
    await unpriced.store.close();

    const local = await Store.create(':memory:');
    await expect(new SubscriptionBillingService(local, new FakeSubscriptionProvider(), false)
      .storagePacks('org_personal', 1, 'self-hosted-packs')).rejects.toThrow(/self-hosted/);
    await local.close();
  });

  it('adds no packs while a payment is failing, but still lets the owner remove them', async () => {
    const f = await subscribed('team', 2);
    await f.deliver('invoice.payment_failed', { id: 'in_1', customer: `cus_${f.organization.id}`, subscription: 'sub_packs' });
    await expect(f.billing.storagePacks(f.organization.id, 3, 'past-due-add')).rejects.toThrow(/payment method/);
    await f.billing.storagePacks(f.organization.id, 1, 'past-due-remove');
    expect(f.provider.calls.at(-1)).toMatchObject({ method: 'updateStoragePacks', input: { storagePacks: 1 } });
    await f.store.close();
  });

  it('refuses to remove packs the stored data still needs, and says how much to free', async () => {
    const f = await subscribed('team', 2);
    await storeBytes(f.store, f.organization.id, 250 * GIB);
    await expect(f.billing.storagePacks(f.organization.id, 1, 'remove-too-much'))
      .rejects.toThrow(/Free 50 GB of stored data first/);
    await expect(f.billing.storagePacks(f.organization.id, 0, 'remove-all')).rejects.toThrow(/Free 150 GB/);
    expect(f.provider.calls.filter((call) => call.method === 'updateStoragePacks')).toHaveLength(0);
    // Adding is never blocked by stored data.
    await f.billing.storagePacks(f.organization.id, 4, 'add-while-full');
    await f.store.close();

    const room = await subscribed('team', 2);
    await storeBytes(room.store, room.organization.id, 150 * GIB);
    await room.billing.storagePacks(room.organization.id, 1, 'remove-with-room');
    expect(room.provider.calls.at(-1)).toMatchObject({ method: 'updateStoragePacks', input: { storagePacks: 1 } });
    await room.store.close();
  });

  it('decides on the exact stored data, not on running totals a rollback left stale', async () => {
    const f = await subscribed('team', 2);
    const id = managedStorageLocationId(f.organization.id);
    await storeBytes(f.store, f.organization.id, 0);
    await f.store.recordRepositoryFile({ repository: 'res-a', attachmentId: 'att_a', organizationId: f.organization.id,
      storageLocationId: id, kind: 'data', name: 'p', bytes: 50 * GIB });
    // The totals say 250 GB (the 200 GB quota with one pack fewer would not hold it); the rows say 50 GB.
    await f.store.db.prepare('UPDATE resource_repository_usage SET bytes = bytes + ? WHERE organizationId = ?').run(200 * GIB, f.organization.id);
    await f.billing.storagePacks(f.organization.id, 1, 'remove-stale');
    expect(f.provider.calls.at(-1)).toMatchObject({ method: 'updateStoragePacks', input: { storagePacks: 1 } });
    expect((await f.store.storageLocationUsage(id)).retainedBytes).toBe(50 * GIB);
    // Truly too much stays refused, in the same words.
    await f.store.recordRepositoryFile({ repository: 'res-a', attachmentId: 'att_a', organizationId: f.organization.id,
      storageLocationId: id, kind: 'data', name: 'q', bytes: 100 * GIB });
    await expect(f.billing.storagePacks(f.organization.id, 0, 'remove-all-stale')).rejects.toThrow(/Free 50 GB of stored data first/);
    await f.store.close();
  });
});

describe('gifted storage packs', () => {
  async function freeOrganization() {
    const store = await Store.create(':memory:', { hosted: true });
    const organization = await store.createOrganization({ name: `Gift packs ${crypto.randomUUID().slice(0, 8)}`, ownerUserId: 'owner' });
    const provider = new FakeSubscriptionProvider();
    const billing = new SubscriptionBillingService(store, provider, true);
    return { store, organization, provider, billing };
  }

  it('adds gifted packs to any plan, including Free, without touching the billing provider', async () => {
    const f = await freeOrganization();
    const state = await f.billing.giftStoragePacks(f.organization.id, 2, 'user:operator', 'gift-packs-free');
    expect(state).toMatchObject({ giftedStoragePacks: 2, storagePackGift: { packs: 2, grantedBy: 'user:operator' } });
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ plan: 'free',
      includedStorageBytes: 5 * GIB, storagePacks: 0, giftedStoragePacks: 2, storageQuotaBytes: 205 * GIB });
    await storeBytes(f.store, f.organization.id, 1);
    expect((await f.store.storageLocationUsage(managedStorageLocationId(f.organization.id))).quotaBytes).toBe(205 * GIB);
    expect(f.provider.calls).toHaveLength(0);

    await f.billing.giftStoragePacks(f.organization.id, 0, 'user:operator', 'gift-packs-remove');
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ giftedStoragePacks: 0, storageQuotaBytes: 5 * GIB });
    expect((await f.billing.current(f.organization.id)).storagePackGift).toBeNull();
    await f.store.close();
  });

  it('stacks on paid packs and outlives the subscription that carried them', async () => {
    const f = await subscribed('team', 2);
    await f.billing.giftStoragePacks(f.organization.id, 1, 'user:operator', 'gift-on-paid');
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ plan: 'team',
      includedStorageBytes: 100 * GIB, storagePacks: 2, giftedStoragePacks: 1, storageQuotaBytes: 400 * GIB });
    await f.deliver('customer.subscription.deleted', f.snapshot('canceled'));
    expect(await f.store.organizationEntitlements(f.organization.id)).toMatchObject({ plan: 'free',
      storagePacks: 0, giftedStoragePacks: 1, storageQuotaBytes: 105 * GIB });
    await f.store.close();
  });

  it('counts gifted packs when an owner removes paid ones', async () => {
    const f = await subscribed('team', 2);
    await storeBytes(f.store, f.organization.id, 250 * GIB);
    await f.billing.giftStoragePacks(f.organization.id, 1, 'user:operator', 'gift-covers-removal');
    await f.billing.storagePacks(f.organization.id, 1, 'remove-covered-by-gift');
    expect(f.provider.calls.at(-1)).toMatchObject({ method: 'updateStoragePacks', input: { storagePacks: 1 } });
    await f.store.close();
  });

  it('accepts only a whole pack count up to 1000 with a key, on hosted installations', async () => {
    const f = await freeOrganization();
    for (const packs of [-1, 1.5, '2', 1001])
      await expect(f.billing.giftStoragePacks(f.organization.id, packs, 'user:operator', `invalid-gift-${String(packs)}`)).rejects.toThrow(/whole number/);
    await expect(f.billing.giftStoragePacks(f.organization.id, 1, 'user:operator', '')).rejects.toThrow(/Idempotency-Key/i);
    await expect(f.billing.giftStoragePacks('org_missing', 1, 'user:operator', 'gift-missing-org')).rejects.toThrow(/not found/);
    const local = await Store.create(':memory:');
    const organization = await local.createOrganization({ name: 'Private', ownerUserId: 'owner' });
    await expect(new SubscriptionBillingService(local, new FakeSubscriptionProvider(), false)
      .giftStoragePacks(organization.id, 1, 'user:operator', 'gift-private-1')).rejects.toThrow(/hosted/);
    await local.close();
    await f.store.close();
  });

  it('keeps gifted packs in the organization export and removes them with the organization', async () => {
    const f = await freeOrganization();
    await f.billing.giftStoragePacks(f.organization.id, 3, 'user:operator', 'gift-export');
    expect(JSON.stringify(await f.store.exportOrganization(f.organization.id))).toContain('"storage_pack_gifts"');
    await f.store.deleteOrganization(f.organization.id);
    expect(await f.store.db.prepare('SELECT COUNT(*) n FROM storage_pack_gifts').get()).toMatchObject({ n: 0 });
    await f.store.close();
  });
});

const config: PaddleRuntimeConfig = { environment: 'sandbox', apiKey: 'pdl_sdbx_apikey_test',
  webhookSecret: 'pdl_ntfset_test', clientToken: 'test_token', individualPriceId: 'pri_individual',
  teamBasePriceId: 'pri_team', teamSeatPriceId: 'pri_seat', storagePackPriceId: 'pri_pack', storagePackProductId: 'pro_pack' };
const item = (price: string, quantity: number, product = price === 'pri_pack' ? 'pro_pack' : 'pro_plan') =>
  ({ price: { id: price, product_id: product }, quantity });
const signed = (value: unknown) => {
  const raw = Buffer.from(JSON.stringify(value));
  const timestamp = Math.floor(Date.now() / 1000);
  return { raw, signature: `ts=${timestamp};h1=${crypto.createHmac('sha256', config.webhookSecret!).update(`${timestamp}:`).update(raw).digest('hex')}` };
};

/** A Paddle API holding one subscription; PATCH replaces its items, as Paddle does. */
function paddle(items: any[], overrides: Partial<PaddleRuntimeConfig> = {}) {
  const subscription: any = { id: 'sub_1', status: 'active', customer_id: 'ctm_1', items, scheduled_change: null };
  const writes: any[] = [];
  const transactions: any[] = [];
  let lose = false;
  const fetcher = vi.fn(async (url: any, init: any) => {
    const path = new URL(String(url)).pathname;
    if (init.method === 'POST' && path === '/transactions') {
      transactions.push(JSON.parse(init.body));
      return Response.json({ data: { id: 'txn_packs' } });
    }
    if (init.method === 'POST' && path === '/subscriptions/sub_1/cancel') {
      writes.push({ cancel: JSON.parse(init.body) });
      subscription.scheduled_change = { action: 'cancel', effective_at: '2026-11-01T00:00:00Z' };
      return Response.json({ data: subscription });
    }
    if (init.method === 'GET' && path === '/transactions/txn_packs' && transactions.length) return Response.json({ data: {
      id: 'txn_packs', status: 'ready', collection_mode: 'automatic',
      items: transactions.at(-1).items.map((i: any) => ({ price: { id: i.price_id }, quantity: i.quantity })) } });
    if (path !== '/subscriptions/sub_1') return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    if (init.method === 'PATCH') {
      const body = JSON.parse(init.body);
      // As Paddle: a scheduled change is removed only on its own.
      if ('scheduled_change' in body && Object.keys(body).length > 1)
        return Response.json({ error: { code: 'bad_request', detail: 'you cannot combine updating schedule_change with other fields' } }, { status: 400 });
      writes.push(body);
      if ('scheduled_change' in body) subscription.scheduled_change = body.scheduled_change;
      else subscription.items = body.items.map((i: any) => item(i.price_id, i.quantity));
      if (lose) throw new Error('connection reset');
    }
    return Response.json({ data: subscription });
  });
  const provider = new PaddleSubscriptionProvider(() => ({ ...config, ...overrides }), fetcher as any);
  return { provider, writes, transactions, subscription, fetcher, loseResponses: () => { lose = true; } };
}

describe('Paddle storage pack items', () => {
  it('sets the pack quantity and sends every item the subscription keeps', async () => {
    const api = paddle([item('pri_team', 1), item('pri_seat', 2)]);
    await api.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 3, idempotencyKey: 'k' });
    expect(api.writes.at(-1)).toEqual({ items: [{ price_id: 'pri_team', quantity: 1 }, { price_id: 'pri_seat', quantity: 2 },
      { price_id: 'pri_pack', quantity: 3 }], proration_billing_mode: 'prorated_immediately', on_payment_failure: 'prevent_change' });
    await api.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 1, idempotencyKey: 'k' });
    expect(api.writes.at(-1).items).toEqual([{ price_id: 'pri_team', quantity: 1 }, { price_id: 'pri_seat', quantity: 2 },
      { price_id: 'pri_pack', quantity: 1 }]);
    // Paddle has no zero quantity: the last pack removes the item.
    await api.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 0, idempotencyKey: 'k' });
    expect(api.writes.at(-1).items).toEqual([{ price_id: 'pri_team', quantity: 1 }, { price_id: 'pri_seat', quantity: 2 }]);
    await api.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 0, idempotencyKey: 'k' });
    expect(api.writes).toHaveLength(3);

    const individual = paddle([item('pri_individual', 1)]);
    await individual.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 2, idempotencyKey: 'k' });
    expect(individual.writes.at(-1).items).toEqual([{ price_id: 'pri_individual', quantity: 1 }, { price_id: 'pri_pack', quantity: 2 }]);
  });

  it('refuses subscriptions it cannot rewrite safely', async () => {
    const reject = (items: any[], overrides: Partial<PaddleRuntimeConfig> = {}) =>
      paddle(items, overrides).provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 1, idempotencyKey: 'k' });
    await expect(reject([item('pri_team', 1)], { storagePackPriceId: undefined }))
      .rejects.toThrow(new BillingRequestRejected('storage packs are not configured'));
    // Seats alone ride beside a gifted Team (tests/team-seats.test.ts); nothing at all is no subscription to add to.
    await expect(reject([])).rejects.toThrow(new BillingRequestRejected('cannot add storage packs to a Paddle subscription without a plan'));
    await expect(reject([item('pri_team', 1), item('pri_other', 1)]))
      .rejects.toThrow(new BillingRequestRejected('Paddle subscription has unexpected items; reconcile before changing storage packs'));
    const invalid = paddle([item('pri_team', 1)]);
    for (const storagePacks of [-1, 0.5]) await expect(invalid.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks, idempotencyKey: 'k' }))
      .rejects.toThrow(new BillingRequestRejected('invalid storage pack count'));
    expect(invalid.writes).toHaveLength(0);
  });

  it('keeps the pack item through plan changes and seat updates', async () => {
    const change = paddle([item('pri_team', 1), item('pri_seat', 2), item('pri_pack', 2)]);
    await change.provider.changePlan({ subscriptionId: 'sub_1', plan: 'individual', seats: 1, items: {}, idempotencyKey: 'k' });
    expect(change.writes.at(-1)).toEqual({ items: [{ price_id: 'pri_individual', quantity: 1 }, { price_id: 'pri_pack', quantity: 2 }],
      proration_billing_mode: 'prorated_immediately', on_payment_failure: 'prevent_change' });
    await change.provider.changePlan({ subscriptionId: 'sub_1', plan: 'individual', seats: 1, items: {}, idempotencyKey: 'k' });
    expect(change.writes).toHaveLength(1);

    const seats = paddle([item('pri_team', 1), item('pri_seat', 2), item('pri_pack', 1)]);
    await seats.provider.updateSeats({ subscriptionId: 'sub_1', seats: 5, idempotencyKey: 'k' });
    expect(seats.writes.at(-1)).toEqual({ items: [{ price_id: 'pri_team', quantity: 1 }, { price_id: 'pri_seat', quantity: 4 },
      { price_id: 'pri_pack', quantity: 1 }], proration_billing_mode: 'prorated_immediately', on_payment_failure: 'prevent_change' });
    await seats.provider.updateSeats({ subscriptionId: 'sub_1', seats: 1, idempotencyKey: 'k' });
    expect(seats.writes.at(-1).items).toEqual([{ price_id: 'pri_team', quantity: 1 }, { price_id: 'pri_pack', quantity: 1 }]);
  });

  it('reconciles a pack write by the pack quantity alone, and plan writes regardless of packs', async () => {
    const api = paddle([item('pri_team', 1), item('pri_seat', 2), item('pri_pack', 2)]);
    const reconcile = (intent: any) => api.provider.reconcileRequest(intent, 'ref', Date.now());
    expect(await reconcile({ kind: 'storage', subscriptionId: 'sub_1', storagePacks: 2 })).toEqual({ id: 'sub_1' });
    expect(await reconcile({ kind: 'storage', subscriptionId: 'sub_1', storagePacks: 3 })).toEqual({ absent: true });
    expect(await reconcile({ kind: 'storage', subscriptionId: 'sub_1' })).toBeNull();
    expect(await reconcile({ kind: 'seats', subscriptionId: 'sub_1', plan: 'team', seats: 3 })).toEqual({ id: 'sub_1' });
    expect(await reconcile({ kind: 'change', subscriptionId: 'sub_1', plan: 'individual', seats: 1 })).toEqual({ absent: true });
  });

  it('carries pack items from signed webhooks into the verified pack count', async () => {
    const store = await Store.create(':memory:', { hosted: true });
    const organization = await store.createOrganization({ name: 'Paddle packs', ownerUserId: 'owner' });
    const api = paddle([item('pri_team', 1)]);
    const billing = new SubscriptionBillingService(store, api.provider, true);
    await billing.checkout(organization.id, 'team', urls, 'paddle-pack-checkout');
    const snapshot = (id: string, at: string, items: any[], status = 'active') => signed({ event_id: id,
      event_type: id === 'evt_created' ? 'subscription.created' : 'subscription.updated', occurred_at: at,
      data: { id: 'sub_1', customer_id: 'ctm_1', transaction_id: 'txn_packs', status, items,
        current_billing_period: { ends_at: '2026-11-01T00:00:00Z' }, scheduled_change: null } });
    let delivery = snapshot('evt_created', '2026-10-01T00:00:00Z', [item('pri_team', 1), item('pri_pack', 2)]);
    await billing.handleWebhook(delivery.raw, delivery.signature);
    expect(await billing.current(organization.id)).toMatchObject({ plan: 'team', storagePacks: 2 });
    expect(await store.organizationEntitlements(organization.id)).toMatchObject({ storagePacks: 2, storageQuotaBytes: 300 * GIB });
    // A pack price on someone else's product is not ours to count.
    delivery = snapshot('evt_foreign', '2026-10-01T00:01:00Z', [item('pri_team', 1), item('pri_pack', 2, 'pro_other')]);
    await expect(billing.handleWebhook(delivery.raw, delivery.signature)).rejects.toThrow(/unexpected product/);
    delivery = snapshot('evt_lapsed', '2026-10-01T00:02:00Z', [item('pri_team', 1), item('pri_pack', 2)], 'paused');
    await billing.handleWebhook(delivery.raw, delivery.signature);
    expect(await store.organizationEntitlements(organization.id)).toMatchObject({ plan: 'free', storagePacks: 0 });
    await store.close();
  });

  it('reserves an uncertain pack write, never resends it, and settles it by reading Paddle', async () => {
    const store = await Store.create(':memory:', { hosted: true });
    const organization = await store.createOrganization({ name: 'Uncertain packs', ownerUserId: 'owner' });
    const api = paddle([item('pri_team', 1)]);
    const billing = new SubscriptionBillingService(store, api.provider, true);
    await billing.checkout(organization.id, 'team', urls, 'paddle-uncertain-checkout');
    const created = signed({ event_id: 'evt_created', event_type: 'subscription.created', occurred_at: new Date().toISOString(),
      data: { id: 'sub_1', customer_id: 'ctm_1', transaction_id: 'txn_packs', status: 'active', items: [item('pri_team', 1)] } });
    await billing.handleWebhook(created.raw, created.signature);

    api.loseResponses();
    await expect(billing.storagePacks(organization.id, 2, 'uncertain-packs-1')).rejects.toThrow('connection reset');
    await expect(billing.storagePacks(organization.id, 2, 'uncertain-packs-1')).rejects.toThrow(/reconciliation/);
    await expect(billing.storagePacks(organization.id, 2, 'uncertain-packs-2')).rejects.toThrow(/reconcil|progress/);
    expect(api.writes).toHaveLength(1);
    expect(await billing.current(organization.id)).toMatchObject({ pendingRequest: true, storagePacks: 0 });
    const lock = await store.db.prepare('SELECT intentJson FROM subscription_billing_locks WHERE organizationId=?').get(organization.id) as any;
    expect(JSON.parse(lock.intentJson)).toEqual({ kind: 'storage', subscriptionId: 'sub_1', storagePacks: 2 });

    await store.db.prepare('UPDATE subscription_billing_locks SET createdAt=? WHERE organizationId=?').run(Date.now() - 120_000, organization.id);
    expect(await billing.reconcilePending(organization.id)).toEqual({ reconciled: true, pending: false, applied: true });
    expect(await billing.storagePacks(organization.id, 2, 'uncertain-packs-1')).toEqual({ id: 'sub_1' });
    expect(api.writes).toHaveLength(1);
    // Reading Paddle settles the request; only the signed webhook grants the packs.
    expect(await store.organizationEntitlements(organization.id)).toMatchObject({ storagePacks: 0 });
    await store.close();
  });

  it('is refused by the legacy Stripe adapter', async () => {
    const stripe: SubscriptionProvider = new StripeSubscriptionProvider({}, vi.fn() as any);
    await expect(stripe.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 1, idempotencyKey: 'k' }))
      .rejects.toThrow(new BillingRequestRejected('storage packs are billed only through Paddle'));
  });
});

describe('Paddle compute pack items', () => {
  const compute = { computePackPriceId: 'pri_compute', computePackProductId: 'pro_compute' };
  const computeItem = (quantity: number) => item('pri_compute', quantity, 'pro_compute');

  it('sets compute packs beside storage packs, keeping each other\'s line through every rewrite', async () => {
    const api = paddle([item('pri_team', 1), item('pri_seat', 1), item('pri_pack', 2)], compute);
    await api.provider.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 3, idempotencyKey: 'k' });
    expect(api.writes.at(-1).items).toEqual([{ price_id: 'pri_team', quantity: 1 }, { price_id: 'pri_seat', quantity: 1 },
      { price_id: 'pri_pack', quantity: 2 }, { price_id: 'pri_compute', quantity: 3 }]);
    await api.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 0, idempotencyKey: 'k' });
    expect(api.writes.at(-1).items).toEqual([{ price_id: 'pri_team', quantity: 1 }, { price_id: 'pri_seat', quantity: 1 },
      { price_id: 'pri_compute', quantity: 3 }]);
    await api.provider.changePlan({ subscriptionId: 'sub_1', plan: 'individual', seats: 1, items: {}, idempotencyKey: 'k' });
    expect(api.writes.at(-1).items).toEqual([{ price_id: 'pri_individual', quantity: 1 }, { price_id: 'pri_compute', quantity: 3 }]);
    await expect(paddle([item('pri_team', 1)]).provider.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 1, idempotencyKey: 'k' }))
      .rejects.toThrow(new BillingRequestRejected('compute packs are not configured'));
    const reconcile = (intent: any) => api.provider.reconcileRequest(intent, 'ref', Date.now());
    expect(await reconcile({ kind: 'compute', subscriptionId: 'sub_1', computePacks: 3 })).toEqual({ id: 'sub_1' });
    expect(await reconcile({ kind: 'compute', subscriptionId: 'sub_1', computePacks: 1 })).toEqual({ absent: true });
    expect(await reconcile({ kind: 'change', subscriptionId: 'sub_1', plan: 'individual', seats: 1 })).toEqual({ id: 'sub_1' });
  });

  it('grants monthly compute packs a subscription still carries only from the signed subscription, and none on a lapsed one; sells no more', async () => {
    const store = await Store.create(':memory:', { hosted: true });
    const organization = await store.createOrganization({ name: 'Paddle compute', ownerUserId: 'owner' });
    const api = paddle([item('pri_individual', 1)], compute);
    const billing = new SubscriptionBillingService(store, api.provider, true);
    await billing.checkout(organization.id, 'individual', urls, 'paddle-compute-checkout');
    const snapshot = (id: string, at: string, items: any[], status = 'active') => signed({ event_id: id,
      event_type: id === 'evt_created' ? 'subscription.created' : 'subscription.updated', occurred_at: at,
      data: { id: 'sub_1', customer_id: 'ctm_1', transaction_id: 'txn_packs', status, items, scheduled_change: null } });
    let delivery = snapshot('evt_created', '2026-10-01T00:00:00Z', [item('pri_individual', 1)]);
    await billing.handleWebhook(delivery.raw, delivery.signature);
    // Monthly packs are no longer sold (credit packs are one-time).
    await expect(billing.computePacks(organization.id, 2, 'compute-packs-1')).rejects.toThrow(/no longer sold/);
    expect(api.writes).toHaveLength(0);
    // A subscription bought before still carries them, and they count.
    delivery = snapshot('evt_packs', '2026-10-01T00:01:00Z', [item('pri_individual', 1), computeItem(2)]);
    await billing.handleWebhook(delivery.raw, delivery.signature);
    expect(await billing.current(organization.id)).toMatchObject({ computePacks: 2, computePack: { available: true } });
    expect(await store.organizationEntitlements(organization.id)).toMatchObject({ computePacks: 2, computeCreditMicros: 25_000_000 });
    delivery = snapshot('evt_lapsed', '2026-10-01T00:02:00Z', [item('pri_individual', 1), computeItem(2)], 'paused');
    await billing.handleWebhook(delivery.raw, delivery.signature);
    expect(await store.organizationEntitlements(organization.id)).toMatchObject({ plan: 'free', computePacks: 0, computeCreditMicros: 0 });
    await expect(billing.computePacks(organization.id, 1, 'compute-packs-2')).rejects.toThrow(/need a paid plan/);
    await store.close();
  });

  it('is refused by the legacy Stripe adapter', async () => {
    const stripe: SubscriptionProvider = new StripeSubscriptionProvider({}, vi.fn() as any);
    await expect(stripe.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 1, idempotencyKey: 'k' }))
      .rejects.toThrow(new BillingRequestRejected('compute packs are billed only through Paddle'));
  });
});

describe('packs beside a gifted plan', () => {
  /** An organization on a gifted plan with no subscription, whose first packs
   * start a subscription of packs alone through the stub provider. */
  async function gifted(plan: 'individual' | 'team' = 'individual') {
    const store = await Store.create(':memory:', { hosted: true });
    const organization = await store.createOrganization({ name: `Gifted ${crypto.randomUUID().slice(0, 8)}`, ownerUserId: 'owner' });
    const provider = new FakeSubscriptionProvider();
    const billing = new SubscriptionBillingService(store, provider, true);
    await billing.gift(organization.id, plan, 'user:operator', `gift-${organization.id}`);
    let clock = 100;
    const snapshot = (status: string, storage: number, compute = 0, base?: 'individual' | 'team') => ({
      id: 'sub_alone', customer: `cus_${organization.id}`, status, items: { data: [
        ...(base ? [{ id: 'si_base', price: { id: base === 'team' ? 'price_team_base' : 'price_individual' }, quantity: 1 }] : []),
        ...(storage ? [{ id: 'si_storage', price: { id: 'price_storage_pack' }, quantity: storage }] : []),
        ...(compute ? [{ id: 'si_compute', price: { id: 'price_compute_pack' }, quantity: compute }] : []),
      ] } });
    const deliver = (type: string, object: any) => billing.handleWebhook(event(`evt_${++clock}`, type, object, clock));
    const entitlements = () => store.organizationEntitlements(organization.id);
    return { store, organization, provider, billing, snapshot, deliver, entitlements };
  }

  it('buys the first packs at checkout, as a subscription of packs alone', async () => {
    const f = await gifted('individual');
    const result = await f.billing.checkoutPacks(f.organization.id, { storagePacks: 1 }, urls, 'gift-first-pack');
    expect(result).toMatchObject({ plan: null, url: 'https://checkout.test/session', commercialTerms: {
      planId: null, storagePacks: 1, computePacks: 0, monthlyTotalPriceCents: STORAGE_PACK.monthlyPriceCents } });
    expect(f.provider.calls.find((call) => call.method === 'createCheckout')?.input)
      .toMatchObject({ seats: 0, storagePacks: 1, computePacks: 0 });
    expect(f.provider.calls.find((call) => call.method === 'createCheckout')?.input.plan).toBeUndefined();
    // Nothing is granted until the signed subscription arrives.
    expect(await f.entitlements()).toMatchObject({ plan: 'individual', storagePacks: 0, storageQuotaBytes: 50 * GIB });

    await f.deliver('customer.subscription.created', f.snapshot('active', 1, 2));
    expect(await f.entitlements()).toMatchObject({ plan: 'individual', storagePacks: 1, computePacks: 2,
      storageQuotaBytes: 150 * GIB, computeCreditMicros: 25_000_000 });
    expect(await f.billing.current(f.organization.id)).toMatchObject({ plan: 'individual', billedPlan: 'free', status: 'active',
      storagePacks: 1, computePacks: 2, billedMonthlyPriceCents: 400 + 2_000, gift: { plan: 'individual' } });

    // Later packs change that subscription, never a second checkout.
    await expect(f.billing.checkoutPacks(f.organization.id, { storagePacks: 1 }, urls, 'gift-second-checkout'))
      .rejects.toThrow(/existing subscription/);
    expect(await f.billing.storagePacks(f.organization.id, 3, 'gift-more-packs')).toEqual({ id: 'sub_alone' });
    expect(f.provider.calls.at(-1)).toMatchObject({ method: 'updateStoragePacks', input: { subscriptionId: 'sub_alone', storagePacks: 3 } });
    await f.billing.computePacks(f.organization.id, 0, 'gift-fewer-compute');
    expect(f.provider.calls.at(-1)).toMatchObject({ method: 'updateComputePacks', input: { subscriptionId: 'sub_alone', computePacks: 0 } });
    await f.store.close();
  });

  it('lets a gifted Individual take Team onto its packs, and keeps paid packs when the gift goes', async () => {
    const f = await gifted('individual');
    // Credit packs are one-time and bought apart (compute-topups.ts), never at a subscription checkout.
    await expect(f.billing.checkoutPacks(f.organization.id, { computePacks: 1 }, urls, 'gift-compute-pack')).rejects.toThrow(/one-time/);
    await f.billing.checkoutPacks(f.organization.id, { storagePacks: 1 }, urls, 'gift-storage-pack');
    await f.deliver('customer.subscription.created', f.snapshot('active', 1, 0));
    await f.billing.changePlan(f.organization.id, 'team', 'gift-to-team');
    expect(f.provider.calls.at(-1)).toMatchObject({ method: 'changePlan', input: { subscriptionId: 'sub_alone', plan: 'team', seats: 1 } });
    await f.deliver('customer.subscription.updated', f.snapshot('active', 1, 0, 'team'));
    expect(await f.billing.current(f.organization.id)).toMatchObject({ plan: 'team', billedPlan: 'team', storagePacks: 1,
      billedMonthlyPriceCents: 1_900 + 400 });

    const alone = await gifted('team');
    await alone.billing.checkoutPacks(alone.organization.id, { storagePacks: 2 }, urls, 'gift-team-packs');
    await alone.deliver('customer.subscription.created', alone.snapshot('active', 2));
    await alone.billing.gift(alone.organization.id, null, 'user:operator', 'gift-removed');
    // Still paid for, so still counted: removing a gift never leaves a customer paying for nothing.
    expect(await alone.entitlements()).toMatchObject({ plan: 'free', storagePacks: 2, storageQuotaBytes: 205 * GIB });
    await alone.billing.storagePacks(alone.organization.id, 1, 'free-with-packs-removes');
    expect(alone.provider.calls.at(-1)).toMatchObject({ method: 'updateStoragePacks', input: { storagePacks: 1 } });
    await alone.deliver('customer.subscription.deleted', alone.snapshot('canceled', 2));
    expect(await alone.entitlements()).toMatchObject({ plan: 'free', storagePacks: 0, storageQuotaBytes: 5 * GIB });
    await f.store.close(); await alone.store.close();
  });

  it('needs a gifted plan, a whole pack count and a configured price', async () => {
    const store = await Store.create(':memory:', { hosted: true });
    const organization = await store.createOrganization({ name: 'Free packs', ownerUserId: 'owner' });
    const provider = new FakeSubscriptionProvider();
    const billing = new SubscriptionBillingService(store, provider, true);
    await expect(billing.checkoutPacks(organization.id, { storagePacks: 1 }, urls, 'free-pack-checkout'))
      .rejects.toThrow(/^storage packs need a plan: choose Individual or Team first$/);
    // On Free, credit packs are pointed to their one-time route (they need no
    // plan), and seats alone to Team; neither borrows the other's message.
    await expect(billing.checkoutPacks(organization.id, { computePacks: 1 }, urls, 'free-credit-checkout'))
      .rejects.toThrow(/^credit packs are one-time now: buy them with POST …\/subscription\/credit$/);
    await expect(billing.checkoutPacks(organization.id, { storagePacks: 1, computePacks: 1 }, urls, 'free-both-checkout'))
      .rejects.toThrow(/^credit packs are one-time now/);
    await expect(billing.checkoutPacks(organization.id, { seats: 1 }, urls, 'free-seat-checkout'))
      .rejects.toThrow(/^seats are part of Team: choose Team first$/);
    expect(provider.calls.filter((call) => call.method === 'createCheckout')).toHaveLength(0);
    await store.close();

    const f = await gifted('team');
    for (const [index, storagePacks] of [-1, 1.5, '1', 1001].entries())
      await expect(f.billing.checkoutPacks(f.organization.id, { storagePacks }, urls, `bad-pack-count-${index}`))
        .rejects.toThrow(/whole number/);
    await expect(f.billing.checkoutPacks(f.organization.id, {}, urls, 'no-packs')).rejects.toThrow(/at least one pack/);
    await expect(f.billing.checkoutPacks(f.organization.id, { storagePacks: 1 }, urls, '')).rejects.toThrow(/Idempotency-Key/);
    vi.spyOn(f.provider, 'catalog').mockReturnValue({ individualPriceId: 'price_individual',
      teamBasePriceId: 'price_team_base', teamSeatPriceId: 'price_team_seat', storagePackPriceId: 'price_storage_pack' });
    await expect(f.billing.checkoutPacks(f.organization.id, { computePacks: 1 }, urls, 'unpriced-compute')).rejects.toThrow(/one-time/);
    expect(f.provider.calls.filter((call) => call.method === 'createCheckout')).toHaveLength(0);
    await f.store.close();
  });
});

describe('Paddle subscriptions of packs alone', () => {
  const compute = { computePackPriceId: 'pri_compute', computePackProductId: 'pro_compute' };

  it('checks out packs alone, and plans with their seats as before', async () => {
    const api = paddle([], compute);
    await api.provider.createCheckout({ organizationId: 'org', customerId: '', seats: 0, storagePacks: 2, computePacks: 1,
      successUrl: 'https://tavya.io/billing', cancelUrl: 'https://tavya.io/billing', idempotencyKey: 'k' });
    expect(api.transactions.at(-1).items).toEqual([{ price_id: 'pri_pack', quantity: 2 }, { price_id: 'pri_compute', quantity: 1 }]);
    await api.provider.createCheckout({ organizationId: 'org', customerId: '', plan: 'team', seats: 3,
      successUrl: 'https://tavya.io/billing', cancelUrl: 'https://tavya.io/billing', idempotencyKey: 'k' });
    expect(api.transactions.at(-1).items).toEqual([{ price_id: 'pri_team', quantity: 1 }, { price_id: 'pri_seat', quantity: 2 }]);
    await expect(api.provider.createCheckout({ organizationId: 'org', customerId: '', seats: 0,
      successUrl: 'https://tavya.io/billing', cancelUrl: 'https://tavya.io/billing', idempotencyKey: 'k' }))
      .rejects.toThrow(new BillingRequestRejected('a checkout needs a plan or a pack'));
    await expect(paddle([]).provider.createCheckout({ organizationId: 'org', customerId: '', seats: 0, computePacks: 1,
      successUrl: 'https://tavya.io/billing', cancelUrl: 'https://tavya.io/billing', idempotencyKey: 'k' }))
      .rejects.toThrow(new BillingRequestRejected('compute packs are not configured'));
  });

  it('changes packs alone, ends them with the last one at the period end, and keeps them when one is added back', async () => {
    const api = paddle([item('pri_pack', 1)], compute);
    await api.provider.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 2, idempotencyKey: 'k' });
    expect(api.writes.at(-1)).toEqual({ items: [{ price_id: 'pri_pack', quantity: 1 }, { price_id: 'pri_compute', quantity: 2 }],
      proration_billing_mode: 'prorated_immediately', on_payment_failure: 'prevent_change' });
    await api.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 0, idempotencyKey: 'k' });
    expect(api.writes.at(-1).items).toEqual([{ price_id: 'pri_compute', quantity: 2 }]);
    // Paddle has no empty subscription: the last pack cancels it when the period paid for ends.
    await api.provider.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 0, idempotencyKey: 'k' });
    expect(api.writes.at(-1)).toEqual({ cancel: { effective_from: 'next_billing_period' } });
    expect(api.subscription.items).toEqual([item('pri_compute', 2, 'pro_plan')]);
    const reconcile = (intent: any) => api.provider.reconcileRequest(intent, 'ref', Date.now());
    expect(await reconcile({ kind: 'compute', subscriptionId: 'sub_1', computePacks: 0 })).toEqual({ id: 'sub_1' });
    await api.provider.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 0, idempotencyKey: 'k' });
    expect(api.writes).toHaveLength(3);
    // Adding one back keeps the subscription, even at the quantity it already bills (no item write then).
    await api.provider.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 2, idempotencyKey: 'k' });
    expect(api.writes.slice(3)).toEqual([{ scheduled_change: null }]);
    expect(api.subscription.scheduled_change).toBeNull();
    await api.provider.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 0, idempotencyKey: 'k' });
    await api.provider.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 3, idempotencyKey: 'k' });
    expect(api.writes.slice(-2)).toEqual([{ scheduled_change: null },
      { items: [{ price_id: 'pri_compute', quantity: 3 }], proration_billing_mode: 'prorated_immediately', on_payment_failure: 'prevent_change' }]);
    await api.provider.updateComputePacks({ subscriptionId: 'sub_1', computePacks: 2, idempotencyKey: 'k' });
    expect(await reconcile({ kind: 'compute', subscriptionId: 'sub_1', computePacks: 2 })).toEqual({ id: 'sub_1' });
  });

  it('takes a plan onto ending packs and keeps the subscription; a plan\'s own cancellation stays', async () => {
    const api = paddle([item('pri_pack', 1)]);
    await api.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 0, idempotencyKey: 'k' });
    await api.provider.changePlan({ subscriptionId: 'sub_1', plan: 'team', seats: 1, items: {}, idempotencyKey: 'k' });
    expect(api.writes.slice(-2)).toEqual([{ scheduled_change: null },
      { items: [{ price_id: 'pri_team', quantity: 1 }, { price_id: 'pri_pack', quantity: 1 }], proration_billing_mode: 'prorated_immediately', on_payment_failure: 'prevent_change' }]);
    expect(api.subscription.scheduled_change).toBeNull();

    const planned = paddle([item('pri_individual', 1), item('pri_pack', 2)]);
    planned.subscription.scheduled_change = { action: 'cancel' };
    await planned.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 1, idempotencyKey: 'k' });
    expect(planned.writes.at(-1)).not.toHaveProperty('scheduled_change');
    await planned.provider.updateStoragePacks({ subscriptionId: 'sub_1', storagePacks: 0, idempotencyKey: 'k' });
    expect(planned.writes.at(-1).items).toEqual([{ price_id: 'pri_individual', quantity: 1 }]);
  });

  it('grants packs alone from signed webhooks beside the gift, and settles a lost pack checkout by reading Paddle', async () => {
    const store = await Store.create(':memory:', { hosted: true });
    const organization = await store.createOrganization({ name: 'Paddle gifted', ownerUserId: 'owner' });
    const api = paddle([]);
    const billing = new SubscriptionBillingService(store, api.provider, true);
    await billing.gift(organization.id, 'team', 'user:operator', 'paddle-gift');
    await billing.checkoutPacks(organization.id, { storagePacks: 1 }, urls, 'paddle-gift-packs');
    expect(api.transactions.at(-1).items).toEqual([{ price_id: 'pri_pack', quantity: 1 }]);
    const created = signed({ event_id: 'evt_created', event_type: 'subscription.created', occurred_at: new Date().toISOString(),
      data: { id: 'sub_1', customer_id: 'ctm_1', transaction_id: 'txn_packs', status: 'active', items: [item('pri_pack', 1)],
        current_billing_period: { ends_at: '2026-11-01T00:00:00Z' }, scheduled_change: null } });
    await billing.handleWebhook(created.raw, created.signature);
    expect(await store.organizationEntitlements(organization.id)).toMatchObject({ plan: 'team', storagePacks: 1, storageQuotaBytes: 200 * GIB });
    expect(await billing.current(organization.id)).toMatchObject({ billedPlan: 'free', billedMonthlyPriceCents: 400 });
    const ending = signed({ event_id: 'evt_ending', event_type: 'subscription.updated', occurred_at: new Date(Date.now() + 1000).toISOString(),
      data: { id: 'sub_1', customer_id: 'ctm_1', status: 'active', items: [item('pri_pack', 1)],
        current_billing_period: { ends_at: '2026-11-01T00:00:00Z' }, scheduled_change: { action: 'cancel' } } });
    await billing.handleWebhook(ending.raw, ending.signature);
    // Ending packs still count until the period paid for is over.
    expect(await billing.current(organization.id)).toMatchObject({ cancelAtPeriodEnd: true, storagePacks: 1 });
    expect(await store.organizationEntitlements(organization.id)).toMatchObject({ storagePacks: 1 });

    const reconcile = (intent: any) => api.provider.reconcileRequest(intent, 'paddle-gift-packs-ref', Date.now());
    // A lost answer is recovered from the transaction holding exactly the packs asked for.
    expect(await reconcile({ kind: 'checkout', seats: 0, storagePacks: 1, successUrl: 'https://tavya.io/b', checkoutId: 'txn_packs' }))
      .toMatchObject({ id: 'txn_packs', url: expect.stringContaining('_ptxn=txn_packs') });
    expect(await reconcile({ kind: 'checkout', seats: 0, storagePacks: 2, successUrl: 'https://tavya.io/b', checkoutId: 'txn_packs' })).toBeNull();
    expect(await reconcile({ kind: 'checkout', seats: 0, successUrl: 'https://tavya.io/b', checkoutId: 'txn_packs' })).toBeNull();
    await store.close();
  });
});
