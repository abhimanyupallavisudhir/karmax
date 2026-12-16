// At-cost pricing (owner's decision 2026-12-15, task #1484): tavya's computers
// (machine time, disk) stay at COMPUTE_PRICE_MULTIPLIER × list, or the
// organization's own markup; everything else the credit pays for — models on
// OpenRouter, operator gateways, generation, dictation, paid app tools — is
// charged at what the provider charged × (1 + its purchase fee) / (1 − Paddle's
// share), never above what the organization's own multiplier would charge.
// It applies from the release's first boot (the cut-over): use before it keeps
// the price it was charged at.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { Store } from '../src/store/db.js';
import { COMPUTE_PRICE_MULTIPLIER, PAYMENT_FEE_SHARE, PROVIDER_PURCHASE_FEE, creditMultiplierAt, passThroughMultiplier,
  passThroughPrices, usageChargeMicros } from '../src/domain/entitlements.js';
import { computeCredit, holdGeneration } from '../src/world/managed-compute.js';
import { limitFor, openRouterMultiplier } from '../src/agent/included-model.js';
import { gatewayUsageProvider } from '../src/agent/model-gateways.js';
import { computeInsights } from '../src/platform/insights-usage.js';
import { publicLaunchInfo } from '../src/launch/legal.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// Production runs PostgreSQL: the store's part runs there too when
// KARMAX_TEST_POSTGRES_URL points at a disposable database.
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
const BACKENDS = ['sqlite', ...(postgresUrl ? ['postgres'] : [])];
let backend = 'sqlite';
afterAll(async () => { await admin?.end(); });

const HOUR = 3_600_000;
const CUT = Date.UTC(2026, 11, 16, 12);
const OPENROUTER = 1.055 / 0.9;
const OTHER = 1 / 0.9;

describe('the pass-through factor', () => {
  it('is cost × (1 + the provider\'s purchase fee) / (1 − Paddle\'s share), apart from the compute multiplier', () => {
    expect(PAYMENT_FEE_SHARE).toBe(0.1);
    expect(PROVIDER_PURCHASE_FEE).toEqual({ openrouter: 0.055 });
    expect(passThroughMultiplier('openrouter')).toBeCloseTo(1.17222, 5);
    for (const provider of ['fal', 'unifically', 'composio', gatewayUsageProvider('bedrock')])
      expect(passThroughMultiplier(provider)).toBeCloseTo(1.11111, 5);
    expect(COMPUTE_PRICE_MULTIPLIER).toBe(2);
  });

  it('prices each kind of row: computers at the organization\'s multiplier, the rest at cost from the cut-over, never above it', () => {
    const at = (changes: Array<{ from: number; markupPercent: number | null }>) => ({ changes, passThroughSince: CUT });
    const after = CUT + HOUR;
    // Default prices.
    expect(creditMultiplierAt(at([]), { kind: 'world.active', provider: 'aws' }, after)).toBe(2);
    expect(creditMultiplierAt(at([]), { kind: 'world.disk', provider: 'hetzner' }, after)).toBe(2);
    expect(creditMultiplierAt(at([]), { kind: 'agent.cost', provider: 'openrouter' }, after)).toBeCloseTo(OPENROUTER, 10);
    expect(creditMultiplierAt(at([]), { kind: 'agent.cost', provider: 'fal' }, after)).toBeCloseTo(OTHER, 10);
    expect(creditMultiplierAt(at([]), { kind: 'agent.cost', provider: gatewayUsageProvider('g') }, after)).toBeCloseTo(OTHER, 10);
    // Before the cut-over (or with none recorded) everything is at the organization's multiplier, as it was charged.
    expect(creditMultiplierAt(at([]), { kind: 'agent.cost', provider: 'openrouter' }, CUT - 1)).toBe(2);
    expect(creditMultiplierAt({ changes: [], passThroughSince: null }, { kind: 'agent.cost', provider: 'openrouter' }, after)).toBe(2);
    // An organization's own markup: computers at it; pass-through at the lower of it and at cost.
    const zero = at([{ from: 0, markupPercent: 0 }]);
    expect(creditMultiplierAt(zero, { kind: 'world.active', provider: 'aws' }, after)).toBe(1);
    expect(creditMultiplierAt(zero, { kind: 'agent.cost', provider: 'openrouter' }, after)).toBe(1);
    const fifty = at([{ from: 0, markupPercent: 50 }]);
    expect(creditMultiplierAt(fifty, { kind: 'world.active', provider: 'aws' }, after)).toBe(1.5);
    expect(creditMultiplierAt(fifty, { kind: 'agent.cost', provider: 'openrouter' }, after)).toBeCloseTo(OPENROUTER, 10);
    const ten = at([{ from: 0, markupPercent: 10 }]);
    expect(creditMultiplierAt(ten, { kind: 'agent.cost', provider: 'openrouter' }, after)).toBeCloseTo(1.1, 10);
    expect(creditMultiplierAt(ten, { kind: 'agent.cost', provider: 'fal' }, after)).toBeCloseTo(1.1, 10);
    expect(passThroughPrices(at([]), after)).toEqual({ openrouter: passThroughMultiplier('openrouter'), other: passThroughMultiplier('fal') });
    expect(passThroughPrices(zero, after)).toEqual({ openrouter: 1, other: 1 });
  });

  it('splits a row across the cut-over: the part before keeps the old price', () => {
    const pricing = { changes: [], passThroughSince: CUT };
    // A generation that ran from an hour before the cut-over to an hour after: half at 2×, half at cost.
    const generation = { costMicros: 1_000_000, startedAt: CUT - HOUR, endedAt: CUT + HOUR, kind: 'agent.cost', provider: 'fal' };
    expect(usageChargeMicros(pricing, generation)).toBeCloseTo(1_000_000 + 500_000 * OTHER, 3);
    // A machine across it stays at 2× throughout.
    expect(usageChargeMicros(pricing, { ...generation, kind: 'world.active', provider: 'aws' })).toBe(2_000_000);
    // An instant just before and at the cut-over.
    const spend = { costMicros: 1_000_000, kind: 'agent.cost', provider: 'openrouter' };
    expect(usageChargeMicros(pricing, { ...spend, startedAt: CUT - 1, endedAt: CUT - 1 })).toBe(2_000_000);
    expect(usageChargeMicros(pricing, { ...spend, startedAt: CUT, endedAt: CUT })).toBeCloseTo(1_000_000 * OPENROUTER, 3);
  });

  it('sets an OpenRouter key\'s limit to the credit left at OpenRouter\'s pass-through price', () => {
    // $11.72 of credit left buys $10 of OpenRouter spend on top of the $3 already spent.
    expect(limitFor(3, 11_722_223, OPENROUTER)).toBe(13);
    expect(limitFor(3, -5, OPENROUTER)).toBe(3);
  });

  it('states both prices on /api/launch', () => {
    expect(publicLaunchInfo({}).packs).toMatchObject({ computePriceMultiplier: 2,
      passThroughMultipliers: { openrouter: passThroughMultiplier('openrouter'), other: passThroughMultiplier('') } });
  });
});

async function fixture() {
  if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const store = await Store.create(backend === 'postgres' ? postgresUrl! : ':memory:', { hosted: true });
  cleanups.push(() => store.close());
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  await store.setOrganizationPlan(organization.id, 'team');
  const project = await store.createProject('Cloud', { worldProvider: 'aws' }, organization.id);
  let n = 0;
  const book = (kind: 'world.active' | 'world.disk' | 'agent.cost', provider: string, costMicros: number, startedAt: number, endedAt = startedAt) =>
    store.recordUsage({ id: `usage:${++n}`, organizationId: organization.id, projectId: project.id, provider, kind,
      quantity: kind === 'agent.cost' ? 0 : (endedAt - startedAt) / 1000, unit: kind === 'agent.cost' ? 'request' : 'second',
      costMicros, startedAt, endedAt, fundingSource: 'managed', costClassification: 'incurred', metadata: { cpu: 2, memoryMb: 4096 } });
  const charged = async (now: number) => Object.fromEntries((await store.managedComputeCosts(CUT - 24 * HOUR, now, organization.id))
    .map((row) => [row.provider, row.chargedMicros]));
  return { store, organization, project, book, charged };
}

describe.each(BACKENDS)('at-cost pricing in the store (%s)', (name) => {
  beforeEach(() => { backend = name; });

  it('records the cut-over once, at the first boot, with an audit row', async () => {
    const f = await fixture();
    expect(await f.store.passThroughSince()).toBeNull();
    expect(await f.store.startPassThroughPricing(CUT, { openrouter: OPENROUTER })).toEqual({ since: CUT, recorded: true });
    // A later boot keeps the first.
    expect(await f.store.startPassThroughPricing(CUT + HOUR)).toEqual({ since: CUT, recorded: false });
    expect(await f.store.passThroughSince()).toBe(CUT);
    const audits = (await f.store.auditRecent(20)).filter((row: any) => row.action === 'pricing.pass-through');
    expect(audits).toHaveLength(1);
    expect(Number(audits[0].ts)).toBe(CUT);
  });

  it('charges each kind of usage at its price, and use before the cut-over at the old one', async () => {
    const f = await fixture();
    await f.store.startPassThroughPricing(CUT);
    // Before: the included model at 2×, as it was charged.
    await f.book('agent.cost', 'openrouter', 1_000_000, CUT - HOUR);
    // After: computers at 2×, OpenRouter at 1.1722×, other providers and gateways at 1.1111×.
    await f.book('world.active', 'aws', 1_000_000, CUT, CUT + HOUR);
    await f.book('world.disk', 'hetzner', 500_000, CUT, CUT + HOUR);
    await f.book('agent.cost', 'openrouter', 1_000_000, CUT + HOUR);
    await f.book('agent.cost', 'fal', 900_000, CUT + HOUR);
    await f.book('agent.cost', 'composio', 90_000, CUT + HOUR);
    await f.book('agent.cost', gatewayUsageProvider('bedrock'), 1_800_000, CUT + HOUR);
    expect(await f.charged(CUT + 2 * HOUR)).toEqual({ aws: 2_000_000, hetzner: 1_000_000, openrouter: 2_000_000 + 1_172_222,
      fal: 1_000_000, composio: 100_000, 'gateway:bedrock': 2_000_000 });
    const credit = await computeCredit(f.store, f.organization.id, CUT + 2 * HOUR);
    expect(credit.usedMicros).toBe(2_000_000 + 1_000_000 + 3_172_222 + 1_000_000 + 100_000 + 2_000_000);
  });

  it('applies an organization\'s own markup to its computers, and to the rest only where it is lower', async () => {
    const f = await fixture();
    await f.store.startPassThroughPricing(CUT);
    await f.store.setComputeMarkup(f.organization.id, 0, 'user:operator', CUT - 24 * HOUR);
    await f.book('world.active', 'aws', 1_000_000, CUT, CUT + HOUR);
    await f.book('agent.cost', 'openrouter', 1_000_000, CUT + HOUR);
    // At cost (0%): the negotiated price stays, never raised to 1.1722×.
    expect(await f.charged(CUT + 2 * HOUR)).toEqual({ aws: 1_000_000, openrouter: 1_000_000 });
    expect(await openRouterMultiplier(f.store, f.organization.id, CUT + 2 * HOUR)).toBe(1);
    // 50%: computers at 1.5×, the included model at cost.
    await f.store.setComputeMarkup(f.organization.id, 50, 'user:operator', CUT + 2 * HOUR);
    await f.book('world.active', 'aws', 1_000_000, CUT + 2 * HOUR, CUT + 3 * HOUR);
    await f.book('agent.cost', 'openrouter', 1_000_000, CUT + 3 * HOUR);
    expect(await f.charged(CUT + 4 * HOUR)).toEqual({ aws: 2_500_000, openrouter: 2_172_222 });
    expect(await openRouterMultiplier(f.store, f.organization.id, CUT + 4 * HOUR)).toBeCloseTo(OPENROUTER, 10);
  });

  it('holds a computer at the compute price and a lump sum at its provider\'s pass-through price', async () => {
    const f = await fixture();
    await f.store.startPassThroughPricing(CUT);
    const now = CUT + HOUR;
    const credit = 10_000_000;
    // A machine at $1 an hour held for an hour: $2 of credit.
    expect(await f.store.holdCompute({ id: 'machine', organizationId: f.organization.id, taskId: 't1', provider: 'aws', purpose: 'turn',
      activeMicrosPerHour: 1_000_000, diskMicrosPerHour: 0, until: now + HOUR, minUntil: now + HOUR / 12 }, credit, now)).toBeDefined();
    expect(await f.store.computeHeldChargeMicros(f.organization.id, now)).toBe(2_000_000);
    // A $1 generation on OpenRouter: $1.17; one on fal: $1.11.
    expect(await f.store.holdSpend({ id: 'gen', organizationId: f.organization.id, provider: 'openrouter', amountMicros: 1_000_000,
      until: now + HOUR }, credit, now)).toBe(true);
    expect(await f.store.holdSpend({ id: 'fal', organizationId: f.organization.id, provider: 'fal', amountMicros: 1_000_000,
      until: now + HOUR }, credit, now)).toBe(true);
    expect(await f.store.computeHeldChargeMicros(f.organization.id, now)).toBe(2_000_000 + 1_172_222 + 1_111_111);
    expect(await f.store.computeHeldCostMicros(f.organization.id, now)).toBe(3_000_000);
    expect((await computeCredit(f.store, f.organization.id, now)).heldMicros).toBe(4_283_333);
    // $5.72 left: a $4.87 OpenRouter quote is $5.71 at cost and fits (at 2×, $9.74, it would not); then a cent of fal does not.
    expect(await f.store.holdSpend({ id: 'big', organizationId: f.organization.id, provider: 'openrouter', amountMicros: 4_870_000,
      until: now + HOUR }, credit, now)).toBe(true);
    expect(await f.store.holdSpend({ id: 'more', organizationId: f.organization.id, provider: 'fal', amountMicros: 10_000,
      until: now + HOUR }, credit, now)).toBe(false);
  });

  it('refuses a generation the credit cannot cover, naming its pass-through price', async () => {
    const f = await fixture();
    await f.store.startPassThroughPricing(CUT);
    await expect(holdGeneration(f.store, { id: 'g', organizationId: f.organization.id, costMicros: 9_000_000, until: CUT + 2 * HOUR,
      what: 'this video', provider: 'fal' }, CUT + HOUR)).resolves.toBe(true);
    await expect(holdGeneration(f.store, { id: 'h', organizationId: f.organization.id, costMicros: 900_000, until: CUT + 2 * HOUR,
      what: 'this image', provider: 'fal' }, CUT + HOUR)).rejects.toThrow(/this image would cost up to \$1(\.00)? of tavya credits; \$0(\.00)? is left/);
  });

  it('shows both prices and every charge in Insights', async () => {
    const f = await fixture();
    await f.store.startPassThroughPricing(CUT);
    const now = CUT + 2 * HOUR;
    await f.book('world.active', 'aws', 1_000_000, CUT, CUT + HOUR);
    await f.book('agent.cost', 'openrouter', 1_000_000, CUT + HOUR);
    const firstDay = Math.floor(now / (24 * HOUR)) - 6;
    const window = { days: 7, from: firstDay * 24 * HOUR, previousFrom: (firstDay - 7) * 24 * HOUR, now, offset: 0, firstDay };
    const insights = await computeInsights(f.store, f.organization.id, window, { projectName: new Map(), task: () => undefined, credit: true });
    expect(insights.multiplier).toBe(2);
    expect(insights.passThroughMultipliers.openrouter).toBeCloseTo(OPENROUTER, 10);
    expect(insights.passThroughMultipliers.other).toBeCloseTo(OTHER, 10);
    // The credit curve counts the model's charge too, so it ends at what the credit says was used.
    expect(insights.credit!.cumulative.at(-1)).toBe(insights.credit!.usedMicros);
    expect(insights.credit!.usedMicros).toBe(2_000_000 + 1_172_222);
  });
});
