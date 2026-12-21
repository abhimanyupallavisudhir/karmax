/** PostgreSQL: what `managedComputeCosts` costs before and after its daily
 * totals (#1678, src/store/managed-usage-days.ts), on usage shaped like
 * tavya.io's on 2026-12-21: 152,580 usage rows, 61,924 of them managed compute
 * (world.disk 32k, mostly hour-long and at most a day; world.active 28k, median
 * 5 minutes, p90 an hour, a few up to two days; agent.cost 1.9k instants)
 * across 19 organizations, two of which hold 31k and 27k (20k and 9k of them
 * this month), from 2026-08-09 to 2026-12-21.
 *
 * Reports, each the median of 30 calls after a warm-up, in ms:
 *   before   the old query and its proration (every managed row of the window)
 *   after    managedComputeCosts as it is now
 * for one organization's month (what computeCredit reads), every
 * organization's month (the operator's views), and a window with ragged ends
 * (a free trial's); EXPLAIN (ANALYZE, BUFFERS) of each query, under the
 * generic plan the app's prepared statements get; how long creating the
 * triggers and filling the totals held usage writers; and what the trigger
 * adds to a usage write.
 * Usage: tsx benchmarks/managed-usage-days.ts <postgres url>
 * Works in a schema of its own, dropped at the end. */
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { usageChargeMicros } from '../src/domain/entitlements.js';
import { MANAGED_USAGE_DAYS_MARKER, migrateManagedUsageDays } from '../src/store/managed-usage-days.js';

const base = process.argv[2] ?? process.env.KARMAX_TEST_POSTGRES_URL;
if (!base) throw new Error('usage: tsx benchmarks/managed-usage-days.ts <postgres url>');
const schema = `karmax_bench_${crypto.randomBytes(4).toString('hex')}`;
const admin = new pg.Client({ connectionString: base });
await admin.connect();
await admin.query(`CREATE SCHEMA ${schema}`);
const url = new URL(base);
url.searchParams.set('options', `-c search_path=${schema}`);
const direct = new pg.Client({ connectionString: url.toString() });
await direct.connect();

let seed = 42;
const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
const pick = <T>(weighted: Array<[T, number]>): T => {
  let at = random() * weighted.reduce((total, [, weight]) => total + weight, 0);
  for (const [value, weight] of weighted) if ((at -= weight) < 0) return value;
  return weighted[weighted.length - 1]![0];
};

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const START = Date.UTC(2026, 7, 9), NOW = Date.UTC(2026, 11, 21, 7), DEC = Date.UTC(2026, 11, 1), JAN = Date.UTC(2027, 0, 1);
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
async function time(run: () => Promise<unknown>, n = 30): Promise<number> {
  await run();
  const took: number[] = [];
  for (let i = 0; i < n; i++) { const t = performance.now(); await run(); took.push(performance.now() - t); }
  return median(took);
}

const store = await Store.create(url.toString(), { hosted: true });
try {
  const orgs: string[] = [];
  for (let i = 0; i < 19; i++) orgs.push((await store.createOrganization({ name: `Org ${i}`, ownerUserId: `owner-${i}` })).id);
  const [big, second] = orgs as [string, string];
  // As before this release: no totals, no triggers, while the rows are written.
  await store.db.exec('DROP TRIGGER managed_usage_days_written ON usage_events');
  await store.db.exec('DROP TABLE managed_usage_days');
  await store.kvDelete(MANAGED_USAGE_DAYS_MARKER);

  const rows: unknown[][] = [];
  const managed = (org: string, thisMonth: boolean) => {
    const kind = pick<[string, string]>([[['aws', 'world.active'], 14688], [['hetzner', 'world.disk'], 9421], [['fly', 'world.disk'], 9175],
      [['gcp', 'world.active'], 8698], [['aws', 'world.disk'], 6012], [['gcp', 'world.disk'], 5983], [['hetzner', 'world.active'], 2165],
      [['openrouter', 'agent.cost'], 1905], [['agent37', 'world.disk'], 1462], [['fly', 'world.active'], 1062], [['agent37', 'world.active'], 792],
      [['e2b', 'world.active'], 576]]);
    const [provider, k] = kind;
    const startedAt = thisMonth ? DEC + Math.floor(random() * (NOW - DEC)) : START + Math.floor(random() * (DEC - START));
    const span = k === 'agent.cost' ? 0 : k === 'world.disk' ? (random() < 0.97 ? HOUR : Math.floor(random() * DAY))
      : pick([[5 * MIN * random() * 2, 50], [HOUR * random(), 40], [HOUR * (1 + random() * 23), 9], [HOUR * (24 + random() * 23), 1]]);
    rows.push([crypto.randomUUID(), org, provider, k, span / 1000, 'second', Math.floor(random() * 200_000), startedAt, startedAt + Math.floor(span), 'managed']);
  };
  for (let i = 0; i < 30_927; i++) managed(big, i < 20_063);
  for (let i = 0; i < 27_145; i++) managed(second, i < 9_082);
  for (let i = 0; i < 61_924 - 30_927 - 27_145; i++) managed(orgs[2 + Math.floor(random() * 17)]!, random() < 0.3);
  // The rest of the table: the organizations' own (byok, customer) usage and managed storage, which the credit never reads here.
  for (let i = 0; i < 152_580 - 61_924; i++) {
    const [funding, kind] = pick<[string, string]>([[['byok', 'agent.request'], 19250], [['byok', 'agent.tokens'], 17442], [['byok', 'world.active'], 16905],
      [['managed', 'checkpoint.storage'], 14960], [['managed', 'resource.storage'], 7957], [['customer', 'agent.request'], 5303],
      [['customer', 'agent.tokens'], 4466], [['byok', 'world.disk'], 1954], [['customer', 'world.active'], 981], [['managed', 'agent.request'], 907]]);
    const startedAt = START + Math.floor(random() * (NOW - START));
    rows.push([crypto.randomUUID(), pick([[big, 40], [second, 30], [orgs[2 + Math.floor(random() * 17)]!, 30]]), 'other', kind, 1, 'request',
      Math.floor(random() * 50_000), startedAt, startedAt, funding]);
  }
  for (let i = 0; i < rows.length; i += 2000) {
    const batch = rows.slice(i, i + 2000);
    await direct.query(`INSERT INTO usage_events (id, "organizationId", provider, kind, quantity, unit, "costMicros", "startedAt", "endedAt", "fundingSource")
      VALUES ${batch.map((_, j) => `(${Array.from({ length: 10 }, (__, c) => `$${j * 10 + c + 1}`).join(', ')})`).join(', ')}`, batch.flat());
  }
  await direct.query('VACUUM ANALYZE usage_events');

  // Before: the query and proration managedComputeCosts ran until #1678.
  const OLD = `SELECT "organizationId", provider, kind, quantity, "costMicros", "startedAt", "endedAt" FROM usage_events
    WHERE "fundingSource"='managed' AND kind IN ('world.active','world.disk','agent.cost') ORG
      AND "startedAt"<$1 AND (("endedAt">"startedAt" AND "endedAt">$2) OR ("endedAt"<="startedAt" AND "startedAt">=$3))`;
  const old = async (from: number, to: number, organizationId?: string) => {
    const sql = organizationId ? OLD.replace('ORG', 'AND "organizationId"=$4') : OLD.replace('ORG', '');
    const result = await direct.query({ name: organizationId ? 'old-org' : 'old-all', text: sql, values: [to, from, from, ...(organizationId ? [organizationId] : [])] });
    const { pricing } = await store.creditPricingByOrganization(organizationId);
    const totals = new Map<string, number>();
    for (const row of result.rows) {
      const startedAt = Number(row.startedAt), endedAt = Number(row.endedAt);
      const key = `${row.organizationId}/${row.provider}`;
      totals.set(key, (totals.get(key) ?? 0) + usageChargeMicros(pricing(row.organizationId),
        { costMicros: Number(row.costMicros), startedAt, endedAt, kind: row.kind, provider: row.provider }, from, to));
    }
    return totals;
  };
  const explain = async (sql: string, values: unknown[]) => {
    await direct.query('SET plan_cache_mode = force_generic_plan');
    await direct.query(`PREPARE q AS ${sql}`);
    const plan = (await direct.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) EXECUTE q(${values.map((value) => typeof value === 'string' ? `'${value}'` : value).join(', ')})`))
      .rows.map((row) => row['QUERY PLAN']).join('\n');
    await direct.query('DEALLOCATE q');
    await direct.query('RESET plan_cache_mode');
    return plan;
  };
  const trialFrom = DEC - 5 * DAY + 13 * HOUR + 1234, trialTo = DEC + 9 * DAY + 13 * HOUR + 1234;
  const before = {
    orgMonth: await time(() => old(DEC, JAN, big)),
    allMonth: await time(() => old(DEC, JAN)),
    trial: await time(() => old(trialFrom, trialTo, big)),
    planOrg: await explain(OLD.replace('ORG', 'AND "organizationId"=$4'), [JAN, DEC, DEC, big]),
    planAll: await explain(OLD.replace('ORG', ''), [JAN, DEC, DEC]),
  };

  // The release's boot: triggers, and the totals filled while usage writers wait.
  const kv = { get: (key: string) => store.kvGet(key), set: (key: string, value: string) => store.kvSet(key, value) };
  const held = await migrateManagedUsageDays(store.db, kv);
  await direct.query('ANALYZE managed_usage_days');
  const summaryRows = Number((await direct.query('SELECT COUNT(*) AS n FROM managed_usage_days')).rows[0].n);

  const after = {
    orgMonth: await time(() => store.managedComputeCosts(DEC, JAN, big)),
    allMonth: await time(() => store.managedComputeCosts(DEC, JAN)),
    trial: await time(() => store.managedComputeCosts(trialFrom, trialTo, big)),
    planDays: await explain(`SELECT "organizationId", day, provider, kind, "costMicros", "chargeMicros", seconds FROM managed_usage_days
      WHERE "organizationId"=$1 AND day>=$2 AND day<$3`, [big, DEC, JAN]),
    planEdge: await explain(`SELECT "organizationId", provider, kind, quantity, "costMicros", "startedAt", "endedAt" FROM usage_events
      WHERE "organizationId"=$1 AND "startedAt">=$2 AND "startedAt"<$3 AND "fundingSource"='managed' AND kind IN ('world.active','world.disk','agent.cost')
        AND (("endedAt">"startedAt" AND "endedAt">$4) OR ("endedAt"<="startedAt" AND "startedAt">=$5))`,
    [big, Number((await direct.query('SELECT MIN("firstStartedAt") AS f FROM managed_usage_days WHERE "organizationId"=$1 AND day=$2', [big, DEC + 9 * DAY])).rows[0].f),
      trialTo, DEC + 9 * DAY, DEC + 9 * DAY]),
  };
  // Same answer.
  const was = await old(DEC, JAN, big), now = await store.managedComputeCosts(DEC, JAN, big);
  const worst = Math.max(...now.map((row) => Math.abs(row.chargedMicros - Math.round(was.get(`${row.organizationId}/${row.provider}`) ?? 0))));

  // What the trigger adds to a usage write (each its own transaction, as providers book them).
  let n = 0;
  const write = () => store.recordUsage({ id: `w${n++}`, organizationId: big, provider: 'aws', kind: 'world.active', quantity: 3600, unit: 'second',
    costMicros: 10_000, startedAt: NOW - 30 * HOUR + n * MIN, endedAt: NOW - 5 * HOUR + n * MIN, fundingSource: 'managed' });
  const withTrigger = await time(write, 200);
  await direct.query('ALTER TABLE usage_events DISABLE TRIGGER managed_usage_days_written');
  const withoutTrigger = await time(write, 200);
  await direct.query('ALTER TABLE usage_events ENABLE TRIGGER managed_usage_days_written');

  const ms = (value: number) => value.toFixed(2);
  console.log(`usage_events: ${rows.length} rows; managed_usage_days: ${summaryRows} rows (filled in ${held} ms, usage writers held as long)`);
  console.log('\n| per call (median of 30) | before | after |\n| --- | ---: | ---: |');
  console.log(`| one organization's month (computeCredit) | ${ms(before.orgMonth)} ms | ${ms(after.orgMonth)} ms |`);
  console.log(`| every organization's month (operator views) | ${ms(before.allMonth)} ms | ${ms(after.allMonth)} ms |`);
  console.log(`| ragged 14-day window (a trial's) | ${ms(before.trial)} ms | ${ms(after.trial)} ms |`);
  console.log(`\nlargest difference in chargedMicros, old vs new: ${worst}`);
  console.log(`usage write: ${ms(withoutTrigger)} ms without the trigger, ${ms(withTrigger)} ms with it (a row spanning two days)`);
  console.log(`\nBEFORE, one organization's month:\n${before.planOrg}\n\nBEFORE, every organization's month:\n${before.planAll}`);
  console.log(`\nAFTER, one organization's month (daily totals):\n${after.planDays}\n\nAFTER, a part of a day at a window's end:\n${after.planEdge}`);
} finally {
  await store.close();
  await direct.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
}
