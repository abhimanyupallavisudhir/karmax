// Managed compute per day (#1678): `managedComputeCosts` reads whole UTC days
// from `managed_usage_days`, which database triggers keep as usage rows are
// written, updated and deleted, and only the parts of days at a window's ends
// (or a day a price change falls inside) from usage rows. It must give exactly
// what reading every usage row gave, whoever wrote them.
import { describe, expect, it, vi } from 'vitest';
import { usageChargeMicros } from '../src/domain/entitlements.js';
import type { Store } from '../src/store/db.js';
import { DAY_MS, MANAGED_USAGE_DAYS_MARKER, migrateManagedUsageDays, splitWindow } from '../src/store/managed-usage-days.js';
import { computeCredit } from '../src/world/managed-compute.js';
import { storeBackends } from './helpers/store-backends.js';

const HOUR = 3_600_000;
const DEC = Date.UTC(2026, 11, 1);
const JAN = Date.UTC(2027, 0, 1);

/** What `managedComputeCosts` answered before #1678: every managed usage row overlapping the window, prorated. */
async function scanned(store: Store, from: number, to: number, organizationId?: string) {
  const rows = (await store.db.prepare(`SELECT organizationId, provider, kind, quantity, costMicros, startedAt, endedAt FROM usage_events
    WHERE fundingSource='managed' AND kind IN ('world.active','world.disk','agent.cost')${organizationId ? ' AND organizationId=?' : ''}
      AND startedAt<? AND ((endedAt>startedAt AND endedAt>?) OR (endedAt<=startedAt AND startedAt>=?))`)
    .all(...(organizationId ? [organizationId] : []), to, from, from)) as Array<Record<string, unknown>>;
  const { pricing } = await store.creditPricingByOrganization(organizationId);
  const totals = new Map<string, { organizationId: string; provider: string; costMicros: number; chargedMicros: number; seconds: number }>();
  for (const row of rows) {
    const startedAt = Number(row.startedAt), endedAt = Number(row.endedAt), duration = endedAt - startedAt;
    const share = duration > 0 ? Math.max(0, Math.min(endedAt, to) - Math.max(startedAt, from)) / duration : 1;
    const key = `${row.organizationId}/${row.provider}`;
    const entry = totals.get(key) ?? { organizationId: String(row.organizationId), provider: String(row.provider), costMicros: 0, chargedMicros: 0, seconds: 0 };
    entry.costMicros += Number(row.costMicros) * share;
    entry.chargedMicros += usageChargeMicros(pricing(String(row.organizationId)),
      { costMicros: Number(row.costMicros), startedAt, endedAt, kind: String(row.kind), provider: String(row.provider) }, from, to);
    if (row.kind === 'world.active') entry.seconds += Number(row.quantity) * share;
    totals.set(key, entry);
  }
  return [...totals.values()].map((entry) => ({ ...entry, costMicros: Math.round(entry.costMicros),
    chargedMicros: Math.round(entry.chargedMicros), seconds: Math.round(entry.seconds) }));
}

type Row = { organizationId: string; provider: string; costMicros: number; chargedMicros: number; seconds: number };
const sorted = (rows: Row[]) => [...rows].sort((a, b) => `${a.organizationId}/${a.provider}`.localeCompare(`${b.organizationId}/${b.provider}`));

/** Equal but for the order floating-point sums are added in (a micro at most). */
function expectSame(actual: Row[], expected: Row[], what: string) {
  const a = sorted(actual), e = sorted(expected.filter((row) => row.costMicros || row.chargedMicros || row.seconds));
  expect(a.filter((row) => row.costMicros || row.chargedMicros || row.seconds).map((row) => `${row.organizationId}/${row.provider}`), what)
    .toEqual(e.map((row) => `${row.organizationId}/${row.provider}`));
  for (const row of e) {
    const got = a.find((value) => value.organizationId === row.organizationId && value.provider === row.provider)!;
    for (const field of ['costMicros', 'chargedMicros', 'seconds'] as const)
      expect(Math.abs(got[field] - row[field]), `${what}: ${row.organizationId}/${row.provider} ${field} ${got[field]} vs ${row[field]}`).toBeLessThanOrEqual(1);
  }
}

/** A deterministic random: the same rows every run. */
function random(seed: number) {
  let state = seed;
  return () => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state / 2_147_483_648; };
}

async function organizations(store: Store, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await store.createOrganization({ name: `Org ${i}`, ownerUserId: `owner-${i}` })).id);
  return ids;
}

/** Usage as providers book it: machine time and disk in stretches of up to two days, model spend as instants,
 * some of it the organization's own (byok) or of a kind the credit never pays for. */
async function book(store: Store, orgs: string[], count: number, seed = 7): Promise<void> {
  const next = random(seed);
  const providers = ['e2b', 'hetzner', 'aws', 'openrouter', 'fal'];
  for (let i = 0; i < count; i++) {
    const kind = (['world.active', 'world.disk', 'agent.cost', 'agent.tokens'] as const)[Math.floor(next() * 4)]!;
    const startedAt = DEC - 3 * DAY_MS + Math.floor(next() * 40 * DAY_MS);
    const span = kind === 'agent.cost' || kind === 'agent.tokens' ? (next() < 0.2 ? Math.floor(next() * HOUR) : 0)
      : next() < 0.1 ? Math.floor(next() * 50 * HOUR) : Math.floor(next() * 2 * HOUR);
    await store.recordUsage({ id: `u${seed}-${i}`, organizationId: orgs[Math.floor(next() * orgs.length)]!, provider: providers[Math.floor(next() * providers.length)]!,
      kind, quantity: span / 1000, unit: 'second', costMicros: Math.floor(next() * 5_000_000) - (next() < 0.03 ? 6_000_000 : 0),
      startedAt, endedAt: startedAt + span, fundingSource: next() < 0.85 ? 'managed' : 'byok' });
  }
}

describe('splitting a window into whole days and parts', () => {
  it('reads whole days from the totals and only the ends from usage rows', () => {
    expect(splitWindow(DEC, JAN)).toEqual({ days: { from: DEC, to: JAN }, parts: [] });
    expect(splitWindow(DEC + HOUR, DEC + 3 * DAY_MS + 2 * HOUR)).toEqual({ days: { from: DEC + DAY_MS, to: DEC + 3 * DAY_MS },
      parts: [{ from: DEC + HOUR, to: DEC + DAY_MS }, { from: DEC + 3 * DAY_MS, to: DEC + 3 * DAY_MS + 2 * HOUR }] });
    expect(splitWindow(DEC + HOUR, DEC + 2 * HOUR)).toEqual({ parts: [{ from: DEC + HOUR, to: DEC + 2 * HOUR }] });
    expect(splitWindow(DEC + 20 * HOUR, DEC + 26 * HOUR)).toEqual({ parts: [{ from: DEC + 20 * HOUR, to: DEC + DAY_MS }, { from: DEC + DAY_MS, to: DEC + 26 * HOUR }] });
    expect(splitWindow(DEC, DEC + 5 * HOUR)).toEqual({ parts: [{ from: DEC, to: DEC + 5 * HOUR }] });
    expect(splitWindow(DEC, DEC)).toEqual({ parts: [] });
  });
});

describe.each(storeBackends)('managed compute per day ($name)', ({ open }) => {
  it('answers as reading every usage row did, for months, days and any window, one organization or all, across price changes', async () => {
    const store = await open({ hosted: true });
    const orgs = await organizations(store, 3);
    await store.startPassThroughPricing(DEC + 9 * DAY_MS + 7 * HOUR);
    // Prices that change inside a day, and one on a day's first millisecond.
    await store.setComputeMarkup(orgs[0]!, 50, 'operator', DEC + 4 * DAY_MS + 13 * HOUR);
    await store.setComputeMarkup(orgs[1]!, 0, 'operator', DEC + 6 * DAY_MS);
    await book(store, orgs, 600);
    const windows: Array<[number, number]> = [[DEC, JAN], [DEC - DAY_MS, DEC + 7 * DAY_MS], [DEC + 4 * DAY_MS, DEC + 5 * DAY_MS],
      [DEC + 3 * HOUR, DEC + 2 * DAY_MS + 5 * HOUR], [DEC + 4 * DAY_MS + 12 * HOUR, DEC + 4 * DAY_MS + 14 * HOUR],
      [DEC + 30 * HOUR, DEC + 41 * HOUR], [DEC - 10 * DAY_MS, JAN + 10 * DAY_MS], [DEC + 1234, DEC + 20 * DAY_MS + 98_765]];
    const next = random(3);
    for (let i = 0; i < 12; i++) {
      const from = DEC - 3 * DAY_MS + Math.floor(next() * 40 * DAY_MS);
      windows.push([from, from + Math.floor(next() * 12 * DAY_MS)]);
    }
    for (const [from, to] of windows) {
      expectSame(await store.managedComputeCosts(from, to), await scanned(store, from, to), `all, ${from}..${to}`);
      for (const org of orgs) expectSame(await store.managedComputeCosts(from, to, org), await scanned(store, from, to, org), `${org}, ${from}..${to}`);
    }
  });

  it('stays right through every way a usage row changes, whoever writes it', async () => {
    const store = await open({ hosted: true });
    const orgs = await organizations(store, 3);
    await book(store, orgs, 200, 11);
    const check = async (what: string) => {
      for (const org of [undefined, ...orgs]) expectSame(await store.managedComputeCosts(DEC, JAN, org), await scanned(store, DEC, JAN, org), what);
    };
    await check('booked');
    // A row booked twice (the same id) counts once.
    await store.recordUsage({ id: 'u11-0', organizationId: orgs[0]!, provider: 'e2b', kind: 'world.active', quantity: 1, unit: 'second',
      costMicros: 999_999_999, startedAt: DEC + HOUR, endedAt: DEC + 2 * HOUR, fundingSource: 'managed' });
    await check('booked again');
    // A turn's estimate replaced by what it cost.
    const estimate = { id: 'usage:cost:turn-1', organizationId: orgs[0]!, provider: 'openrouter', kind: 'agent.cost' as const, quantity: 0, unit: 'request' as const,
      costMicros: 1_000_000, startedAt: DEC + 2 * DAY_MS, endedAt: DEC + 2 * DAY_MS, fundingSource: 'managed' as const, costClassification: 'estimated' as const };
    await store.finishUsageAdmission('turn-1', undefined, DEC + 2 * DAY_MS, [estimate]);
    await check('estimated');
    await store.finishUsageAdmission('turn-1', true, DEC + 2 * DAY_MS, [{ ...estimate, costMicros: 4_321_000, costClassification: 'incurred' }]);
    await check('cost replaced');
    // A row rebooked as the organization's own, moved to another organization, changed or deleted by any writer
    // (a release that knows nothing of the totals, as during a deploy's drain).
    const someRow = async (where: string) => String(((await store.db.prepare(`SELECT id FROM usage_events WHERE fundingSource='managed' AND kind IN ('world.active','world.disk') ${where} ORDER BY id LIMIT 1`).get()) as { id: string }).id);
    await store.rebookUsageAsOwn(await someRow(''));
    await check('rebooked as own');
    const unclaimed = await someRow('AND taskId IS NULL');
    await store.reattributeUsageEvent(unclaimed, { organizationId: orgs[2]! });
    await check('moved');
    await store.db.prepare('UPDATE usage_events SET startedAt=startedAt-?, endedAt=endedAt+?, costMicros=costMicros*2 WHERE id=?').run(30 * HOUR, 7 * HOUR, await someRow(''));
    await check('stretched');
    await store.db.prepare("UPDATE usage_events SET fundingSource='managed' WHERE fundingSource='byok' AND kind='world.disk'").run();
    await check('made managed');
    await store.db.prepare('DELETE FROM usage_events WHERE id=?').run(await someRow(''));
    await store.db.prepare(`INSERT INTO usage_events (id, organizationId, provider, kind, quantity, unit, costMicros, startedAt, endedAt, fundingSource)
      VALUES ('raw', ?, 'aws', 'world.active', 7200, 'second', 3000000, ?, ?, 'managed')`).run(orgs[1], DEC + 10 * DAY_MS - HOUR, DEC + 10 * DAY_MS + HOUR);
    await check('written and deleted by hand');
    // An organization deleted leaves no totals behind.
    await store.deleteOrganization(orgs[1]!);
    expect(await store.db.prepare('SELECT COUNT(*) AS n FROM managed_usage_days WHERE organizationId=?').get(orgs[1])).toMatchObject({ n: 0 });
    await check('organization deleted');
  });

  it('fills the totals once from the usage rows already there, and later boots change nothing', async () => {
    const store = await open({ hosted: true });
    const orgs = await organizations(store, 2);
    await book(store, orgs, 150, 5);
    const expected = await scanned(store, DEC, JAN);
    // As before this release: no totals, no triggers.
    const triggers = store.db.dialect === 'postgres' ? ['DROP TRIGGER managed_usage_days_written ON usage_events']
      : ['inserted', 'deleted', 'updated'].map((op) => `DROP TRIGGER managed_usage_days_${op}`);
    for (const sql of [...triggers, 'DROP TABLE managed_usage_days']) await store.db.exec(sql);
    await store.kvDelete(MANAGED_USAGE_DAYS_MARKER);
    await book(store, orgs, 50, 6);
    const kv = { get: (key: string) => store.kvGet(key), set: (key: string, value: string) => store.kvSet(key, value) };
    expect(await migrateManagedUsageDays(store.db, kv)).toEqual(expect.any(Number));
    expectSame(await store.managedComputeCosts(DEC, JAN), await scanned(store, DEC, JAN), 'filled');
    expect((await scanned(store, DEC, JAN)).length).toBeGreaterThanOrEqual(expected.length);
    expect(await migrateManagedUsageDays(store.db, kv)).toBeUndefined();
    await book(store, orgs, 30, 8);
    expectSame(await store.managedComputeCosts(DEC, JAN), await scanned(store, DEC, JAN), 'after the fill');
  });

  it('reads no usage row for a month\'s credit, however many there are', async () => {
    const store = await open({ hosted: true });
    const [org] = await organizations(store, 1);
    await store.setOrganizationPlan(org!, 'team');
    await book(store, [org!], 300, 9);
    const statements: string[] = [];
    const prepare = store.db.prepare.bind(store.db);
    const spy = vi.spyOn(store.db, 'prepare').mockImplementation((sql: string) => { statements.push(sql); return prepare(sql); });
    try {
      await store.managedComputeCosts(DEC, JAN, org);
      await store.managedComputeCosts(DEC, JAN);
      await computeCredit(store, org!, DEC + 20 * DAY_MS + 5 * HOUR);
    } finally { spy.mockRestore(); }
    expect(statements.filter((sql) => /FROM usage_events/.test(sql))).toEqual([]);
  });
});
