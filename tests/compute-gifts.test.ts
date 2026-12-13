// Gifted $10 packs (owner, 2026-12-11; wiki features/managed-compute § Gifted
// packs): the operator gives packs once, as prepaid credit like bought packs
// (12-month expiry, the same place in the spend order), recorded as gifted,
// with no charge. Removing a gift takes back only what it has left. Monthly
// gifts from before convert once, at their next monthly reset. Every suite
// runs on SQLite and, where KARMAX_TEST_POSTGRES_URL is set, on PostgreSQL.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeSubscriptionProvider, SubscriptionBillingService } from '../src/billing/subscriptions.js';
import { closeComputeMonths, computeCredit, prepaidCredit, prepaidCreditReport, prepaidExpiry } from '../src/world/managed-compute.js';
import { MONTHLY_COMPUTE_GIFT_CONVERSIONS } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const DAY = 24 * 60 * 60_000;

describe.each(storeBackends)('gifted packs ($name)', ({ open }) => {
  async function fixture() {
    const store = await open({ hosted: true });
    cleanups.push(() => store.close());
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    // Individual: $5 of the month's own credit.
    await store.setOrganizationPlan(organization.id, 'individual');
    const provider = new FakeSubscriptionProvider();
    const billing = new SubscriptionBillingService(store, provider, true);
    /** Managed usage made at `at`, charged `chargeMicros` (twice the provider's price). */
    const use = (id: string, chargeMicros: number, at: number) => store.recordUsage({ id: `usage:aws:${id}`, organizationId: organization.id,
      provider: 'aws', kind: 'world.active', quantity: 1, unit: 'second', costMicros: chargeMicros / 2, startedAt: at - 1_000, endedAt: at,
      fundingSource: 'managed' });
    /** A bought pack as the ledger keeps it. */
    const bought = async (id: string, settledAt: number) => {
      await store.createComputeTopUp({ id, organizationId: organization.id, creditMicros: 10_000_000, amountCents: 1_000,
        subscriptionId: 'sub_1', requestedAt: settledAt, kind: 'manual' });
      await store.updateComputeTopUp(id, { state: 'paid', settledAt, expiresAt: prepaidExpiry(settledAt) });
    };
    const gift = async (packs: number, at: number) =>
      (await store.grantComputeGift({ organizationId: organization.id, packs, grantedBy: 'user:operator', at })).id;
    return { store, organization, provider, billing, use, bought, gift };
  }

  it('grants packs once as prepaid credit: $10 each, a 12-month expiry, recorded as gifted, no charge', async () => {
    const f = await fixture();
    const result = await f.billing.giftComputePacks(f.organization.id, 3, 'user:operator', 'gift-key-1', 'Welcome to tavya');
    const [row] = (await f.store.computeTopUps(f.organization.id));
    expect(row).toMatchObject({ id: result.granted.id, kind: 'gift', state: 'paid', packs: 3, creditMicros: 30_000_000, amountCents: 0,
      requestedBy: 'user:operator', note: 'Welcome to tavya' });
    expect(row!.settledAt).toBeGreaterThan(Date.now() - 60_000);
    expect(row!.expiresAt).toBe(prepaidExpiry(row!.settledAt!));
    expect(result.granted).toMatchObject({ packs: 3, creditMicros: 30_000_000, expiresAt: row!.expiresAt });
    // Nothing billed: the subscription provider was never asked.
    expect(f.provider.calls).toEqual([]);
    // The same Idempotency-Key returns the same gift; another key gives another.
    expect((await f.billing.giftComputePacks(f.organization.id, 3, 'user:operator', 'gift-key-1', 'Welcome to tavya')).granted.id).toBe(row!.id);
    expect(await f.store.computeTopUps(f.organization.id)).toHaveLength(1);
    // It adds prepaid credit; the month's own credit stays the plan's.
    expect(await computeCredit(f.store, f.organization.id)).toMatchObject({ creditMicros: 5_000_000, topUpMicros: 30_000_000,
      availableMicros: 35_000_000 });
    expect((await f.store.organizationEntitlements(f.organization.id)).giftedComputePacks).toBe(0);
    // It never renews: next month has the same $30, not $30 more.
    const nextMonth = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 3);
    expect(await computeCredit(f.store, f.organization.id, nextMonth)).toMatchObject({ creditMicros: 5_000_000, topUpMicros: 30_000_000 });
    // The organization's export carries it.
    expect(JSON.stringify(await f.store.exportOrganization(f.organization.id))).toMatch(/"compute_topups":\[\{[^\]]*Welcome to tavya/);
    // A gift is no liability: nothing was paid for it.
    const report = await prepaidCreditReport(f.store);
    expect(report.totals).toMatchObject({ liabilityMicros: 0, giftedMicros: 30_000_000, organizations: 0 });
    expect(report.organizations[0]).toMatchObject({ organizationId: f.organization.id, balanceMicros: 0, giftedMicros: 30_000_000 });
    // Zero is no longer "remove the monthly gift", and the bounds hold.
    await expect(f.billing.giftComputePacks(f.organization.id, 0, 'user:operator', 'gift-key-0')).rejects.toThrow(/one-time.*gift-compute-remove/);
    await expect(f.billing.giftComputePacks(f.organization.id, 1001, 'user:operator', 'gift-key-big')).rejects.toThrow(/from 1 to 1000/);
    await expect(f.billing.giftComputePacks(f.organization.id, 1, 'user:operator', '')).rejects.toThrow(/Idempotency-Key/i);
  });

  it('spends the trial first, then the month\'s credit, then gifted and bought packs alike, soonest to expire first', async () => {
    const f = await fixture();
    const march = Date.UTC(2026, 2, 1);
    await f.store.startComputeTrial({ userId: 'owner', organizationId: f.organization.id, creditMicros: 5_000_000,
      startsAt: march, endsAt: march + 14 * DAY });
    const early = await f.gift(1, Date.UTC(2026, 0, 5));   // expires 2027-01-05: first
    await f.bought('topup_bought', Date.UTC(2026, 1, 10)); // expires 2027-02-10: second
    const late = await f.gift(1, Date.UTC(2026, 1, 20));   // expires 2027-02-20: last
    // March: $32 used. Trial $5, plan $5, then $10, $10 and $2 of the packs in expiry order.
    await f.use('march', 32_000_000, march + 5 * DAY);
    expect(await computeCredit(f.store, f.organization.id, march + 6 * DAY)).toMatchObject({ creditMicros: 5_000_000,
      trial: { monthMicros: 5_000_000 }, topUpMicros: 30_000_000, usedMicros: 32_000_000, availableMicros: 8_000_000 });
    await closeComputeMonths(f.store, Date.UTC(2026, 3, 1, 7));
    expect(await f.store.computeCreditDraws(f.organization.id)).toEqual(expect.arrayContaining([
      { month: '2026-03', topUpId: early, drawnMicros: 10_000_000 },
      { month: '2026-03', topUpId: 'topup_bought', drawnMicros: 10_000_000 },
      { month: '2026-03', topUpId: late, drawnMicros: 2_000_000 }]));
    const april = await prepaidCredit(f.store, f.organization.id, 5_000_000, Date.UTC(2026, 3, 2));
    expect(april.grants.map((grant) => [grant.kind, grant.leftMicros])).toEqual([['gift', 0], ['manual', 0], ['gift', 8_000_000]]);
    expect(april.grants[2]).toMatchObject({ grantedBy: 'user:operator', expiresAt: prepaidExpiry(Date.UTC(2026, 1, 20)) });
    expect(april).toMatchObject({ balanceMicros: 8_000_000, nextExpiry: { at: prepaidExpiry(Date.UTC(2026, 1, 20)), micros: 8_000_000 } });
  });

  it('expires a gift 12 months after it was given, covering only use made before then', async () => {
    const f = await fixture();
    const givenAt = Date.UTC(2026, 0, 15, 12);
    const id = await f.gift(1, givenAt);
    // January 2027 before the expiry: $9 used, $4 beyond the month's $5, from the gift.
    await f.use('jan-before', 9_000_000, Date.UTC(2027, 0, 10));
    expect(await computeCredit(f.store, f.organization.id, Date.UTC(2027, 0, 14))).toMatchObject({ topUpMicros: 10_000_000, availableMicros: 6_000_000 });
    // After it, nothing more: what it still held is gone; the $4 it covered stays covered.
    await f.use('jan-after', 5_000_000, Date.UTC(2027, 0, 20));
    expect(await computeCredit(f.store, f.organization.id, Date.UTC(2027, 0, 25))).toMatchObject({ topUpMicros: 4_000_000, availableMicros: -5_000_000 });
    expect((await prepaidCredit(f.store, f.organization.id, 5_000_000, Date.UTC(2027, 0, 25))).grants[0])
      .toMatchObject({ id, leftMicros: 0, expiredMicros: 6_000_000, expiresAt: Date.UTC(2027, 0, 15, 12) });
    await closeComputeMonths(f.store, Date.UTC(2027, 1, 1, 7));
    expect((await f.store.computeTopUps(f.organization.id))[0]).toMatchObject({ expiredMicros: 6_000_000 });
    // Expired gifted credit is not breakage: nobody paid for it.
    expect((await prepaidCreditReport(f.store, Date.UTC(2027, 1, 2))).totals).toMatchObject({ expiredMicros: 0, giftedMicros: 0, liabilityMicros: 0 });
  });

  it('takes back only what a removed gift has left, keeping its place in the spend order', async () => {
    const f = await fixture();
    await f.bought('topup_bought', Date.UTC(2026, 2, 1)); // expires before the gift: drawn first
    const id = await f.gift(1, Date.UTC(2026, 2, 2));
    // April: $20 used. Plan $5, the bought pack $10, the gift $5.
    await f.use('april', 20_000_000, Date.UTC(2026, 3, 3));
    expect(await computeCredit(f.store, f.organization.id, Date.UTC(2026, 3, 9))).toMatchObject({ topUpMicros: 20_000_000, availableMicros: 5_000_000 });
    // Removed on the 10th: the $5 it had left goes, nothing more. Had it been
    // moved to the front of the spend order instead, it would have covered $10
    // and given the bought pack $5 back.
    const removedAt = Date.UTC(2026, 3, 10);
    await f.store.removeComputeGift(f.organization.id, id, 'user:operator', removedAt);
    expect(await computeCredit(f.store, f.organization.id, Date.UTC(2026, 3, 11))).toMatchObject({ usedMicros: 20_000_000,
      topUpMicros: 15_000_000, availableMicros: 0 });
    let ledger = await prepaidCredit(f.store, f.organization.id, 5_000_000, Date.UTC(2026, 3, 11));
    expect(ledger.grants.map((grant) => [grant.id, grant.leftMicros, grant.expiredMicros])).toEqual([
      ['topup_bought', 0, undefined], [id, 0, 5_000_000]]);
    expect(ledger.grants[1]).toMatchObject({ kind: 'gift', removedAt });
    // Use made before the removal but reported after it is still the gift's.
    await f.use('april-late-report', 2_000_000, Date.UTC(2026, 3, 8));
    ledger = await prepaidCredit(f.store, f.organization.id, 5_000_000, Date.UTC(2026, 3, 11));
    expect(ledger.grants[1]).toMatchObject({ leftMicros: 0, expiredMicros: 3_000_000 });
    expect((await computeCredit(f.store, f.organization.id, Date.UTC(2026, 3, 11))).availableMicros).toBe(0);
    // Use after it is not.
    await f.use('april-after', 1_000_000, Date.UTC(2026, 3, 12));
    expect((await computeCredit(f.store, f.organization.id, Date.UTC(2026, 3, 13))).availableMicros).toBe(-1_000_000);
    // Removing again changes nothing; only gifts can be removed.
    expect((await f.store.removeComputeGift(f.organization.id, id, 'user:other', Date.UTC(2026, 3, 20)))).toMatchObject({ revokedAt: removedAt, revokedBy: 'user:operator' });
    await expect(f.store.removeComputeGift(f.organization.id, 'topup_bought', 'user:operator')).rejects.toThrow(/gift not found/);
    // Closing April writes down what was taken back; May has nothing of it.
    await closeComputeMonths(f.store, Date.UTC(2026, 4, 1, 7));
    expect((await f.store.computeTopUps(f.organization.id)).find((row) => row.id === id)).toMatchObject({ expiredMicros: 3_000_000 });
    expect(await computeCredit(f.store, f.organization.id, Date.UTC(2026, 4, 2))).toMatchObject({ topUpMicros: 0, availableMicros: 5_000_000 });
  });

  it('removes a gift through billing with an Idempotency-Key and no charge; one removed before it begins never counts', async () => {
    const f = await fixture();
    const { granted } = await f.billing.giftComputePacks(f.organization.id, 2, 'user:operator', 'gift-key-2');
    await f.billing.removeComputeGift(f.organization.id, granted.id, 'user:operator', 'remove-key-2');
    expect((await f.store.computeTopUps(f.organization.id))[0]!.revokedAt).toBeGreaterThan(0);
    expect((await computeCredit(f.store, f.organization.id)).topUpMicros).toBe(0);
    await expect(f.billing.removeComputeGift(f.organization.id, undefined, 'user:operator', 'remove-key-x')).rejects.toThrow(/name the gift/);
    expect(f.provider.calls).toEqual([]);
    const later = Date.UTC(2099, 0, 1);
    const future = (await f.store.grantComputeGift({ organizationId: f.organization.id, packs: 5, grantedBy: 'user:operator', startsAt: later })).id;
    expect((await computeCredit(f.store, f.organization.id)).topUpMicros).toBe(0);
    await f.store.removeComputeGift(f.organization.id, future, 'user:operator');
    expect((await prepaidCredit(f.store, f.organization.id, 5_000_000, later + DAY)).grants.map((grant) => grant.id)).not.toContain(future);
  });

  it('converts production\'s two gifts as the owner decided: 30 packs once each', async () => {
    const f = await fixture();
    // Owner, 2026-12-13: nisada-personal's 1000 a month becomes 30 once; org_personal keeps its own 30, once.
    expect(MONTHLY_COMPUTE_GIFT_CONVERSIONS).toEqual({ org_mttzkp0z5c0d94e74f: 30 });
    expect(await f.store.getOrganization('org_personal')).toBeTruthy();
    await f.store.db.prepare('INSERT INTO compute_pack_gifts (organizationId, packs, grantedBy, grantedAt) VALUES (?, ?, ?, ?)')
      .run('org_personal', 30, 'user:operator', Date.UTC(2026, 11, 7));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await f.store.migrateMonthlyComputeGifts(Date.UTC(2026, 11, 13))).toEqual({ organizations: 1, packs: 30 });
    expect(await f.store.computeTopUps('org_personal')).toMatchObject([{ kind: 'gift', packs: 30, creditMicros: 300_000_000,
      settledAt: Date.UTC(2027, 0, 1), expiresAt: Date.UTC(2028, 0, 1) }]);
  });

  it('converts each monthly gift once, at its next reset: this month\'s credit kept, that amount granted once, the renewal stopped', async () => {
    const f = await fixture();
    const other = await f.store.createOrganization({ name: 'Nisada', ownerUserId: 'friend' });
    const none = await f.store.createOrganization({ name: 'Ended', ownerUserId: 'third' });
    const legacy = (organizationId: string, packs: number) => f.store.db.prepare(
      'INSERT INTO compute_pack_gifts (organizationId, packs, grantedBy, grantedAt) VALUES (?, ?, ?, ?)')
      .run(organizationId, packs, 'user:operator', Date.UTC(2026, 11, 7));
    await legacy(f.organization.id, 30);
    await legacy(other.id, 1000);
    await legacy(none.id, 4);
    const now = Date.UTC(2026, 11, 11, 10), reset = Date.UTC(2027, 0, 1);
    // Entitlements read the clock: move it as the months go by.
    vi.useFakeTimers({ toFake: ['Date'], now });
    cleanups.push(() => { vi.useRealTimers(); });
    // December: $5 plan + $300 gifted a month; $350 used, so $45 over with nothing to draw on.
    await f.use('december', 350_000_000, Date.UTC(2026, 11, 5));
    expect(await computeCredit(f.store, f.organization.id, now)).toMatchObject({ creditMicros: 305_000_000, topUpMicros: 0 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await f.store.migrateMonthlyComputeGifts(now, { [other.id]: 360, [none.id]: 0 })).toEqual({ organizations: 3, packs: 390 });
    expect(log).toHaveBeenCalledWith('[karmax] Gifted compute packs are one-time now: 3 monthly gifts end on 2027-01-01, replaced then by 390 one-time $10 packs (audit: subscription.gift-compute-converted).');
    // Nobody loses what they hold: December keeps its monthly gift, and its overspend does not touch January's grant.
    vi.setSystemTime(Date.UTC(2026, 11, 20));
    expect(await computeCredit(f.store, f.organization.id, Date.UTC(2026, 11, 20))).toMatchObject({ creditMicros: 305_000_000, topUpMicros: 0,
      availableMicros: -45_000_000 });
    expect((await f.store.organizationEntitlements(f.organization.id)).giftedComputePacks).toBe(30);
    // From the reset: the month's credit is the plan's, and the 30 packs are prepaid credit until 2028-01-01.
    const [grant] = await f.store.computeTopUps(f.organization.id);
    expect(grant).toMatchObject({ kind: 'gift', packs: 30, creditMicros: 300_000_000, amountCents: 0, settledAt: reset,
      expiresAt: Date.UTC(2028, 0, 1), requestedBy: 'user:operator', note: 'Your monthly gift of 30 $10 packs, once', requestedAt: now });
    vi.setSystemTime(Date.UTC(2027, 0, 2));
    expect(await computeCredit(f.store, f.organization.id, Date.UTC(2027, 0, 2))).toMatchObject({ creditMicros: 5_000_000,
      topUpMicros: 300_000_000, availableMicros: 305_000_000 });
    vi.setSystemTime(Date.UTC(2027, 1, 2));
    expect(await computeCredit(f.store, f.organization.id, Date.UTC(2027, 1, 2))).toMatchObject({ creditMicros: 5_000_000, topUpMicros: 300_000_000 });
    // Overridden amounts: 360 instead of 1000; none at all.
    expect((await f.store.computeTopUps(other.id))).toMatchObject([{ kind: 'gift', packs: 360, settledAt: reset }]);
    expect(await f.store.computeTopUps(none.id)).toEqual([]);
    expect(await f.store.computePackGift(none.id, Date.UTC(2026, 11, 31))).toMatchObject({ packs: 4, endsAt: reset });
    expect(await f.store.computePackGift(none.id, reset)).toBeNull();
    // One audit row per organization.
    const audits = (await f.store.db.prepare("SELECT scopeKey, principalId, detail FROM audit_log WHERE action='subscription.gift-compute-converted' ORDER BY scopeKey")
      .all()) as Array<{ scopeKey: string; principalId: string; detail: string }>;
    expect(audits.map((row) => row.scopeKey).sort()).toEqual([`organization:${f.organization.id}`, `organization:${other.id}`, `organization:${none.id}`].sort());
    expect(audits.every((row) => row.principalId === 'system:migration')).toBe(true);
    expect(JSON.parse(audits.find((row) => row.scopeKey === `organization:${other.id}`)!.detail)).toMatchObject({
      monthlyPacks: 1000, grantedPacks: 360, monthlyEndsAt: reset, startsAt: reset, expiresAt: Date.UTC(2028, 0, 1) });
    // A second boot finds nothing to convert, and says nothing.
    log.mockClear();
    expect(await f.store.migrateMonthlyComputeGifts(now + DAY)).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
    expect(await f.store.computeTopUps(f.organization.id)).toHaveLength(1);
    // The status shows January's gift to come beside December's monthly one.
    vi.setSystemTime(Date.UTC(2026, 11, 20));
    expect(await f.billing.current(f.organization.id)).toMatchObject({ giftedComputePacks: 30, monthlyComputeGift: { packs: 30, endsAt: reset } });
    vi.setSystemTime(Date.UTC(2027, 0, 2));
    expect(await f.billing.current(f.organization.id)).toMatchObject({ giftedComputePacks: 0, monthlyComputeGift: null });
  });
});
