import type { SqlDatabase } from './sql.js';

// What managed compute cost each organization per UTC day, kept as usage is
// written, so the compute credit reads a few rows a day instead of every
// usage row of the month (#1678: `managedComputeCosts` scanned all of
// `usage_events` ~250 times a minute on tavya.io).
//
// One row per (organization, day, provider, kind) of the rows
// `managedComputeCosts` counts (fundingSource 'managed', kind world.active,
// world.disk or agent.cost). A usage row is spread over the UTC days it spans
// as `managedComputeCosts` prorates it: its cost × the share of its span in
// that day (an instant row, endedAt ≤ startedAt, wholly to its start's day).
// It holds the provider's cost only: what tavya charges for it depends on the
// organization's prices, applied when it is read (a day a price change falls
// inside is read from its usage rows instead).
//
//   costMicros      Σ costMicros × share                 (what the provider charged)
//   chargeMicros    Σ max(costMicros, 0) × share         (what prices multiply)
//   seconds         Σ quantity × share                   (machine time, of world.active)
//   firstStartedAt  the earliest start of any usage row counted in the day:
//                   every usage row overlapping the day started at or after
//                   it, so a part of a day is read from `usage_events` through
//                   idx_usage_org_time with both ends bounded.
//
// Database triggers keep it, in the transaction that writes the usage row:
// whoever writes it, the release before this one draining beside it
// (wiki planned/deploy-drain) or one rolled back to, and every path that
// updates or deletes usage rows (a cost estimate replaced, a row rebooked as
// the organization's own, moved to another organization, deleted with it).
// Kept by application code, any of those would leave it wrong for good; it is
// a billing figure. Derived, so never imported or exported.

export const DAY_MS = 86_400_000;

/** The usage `managedComputeCosts` counts: managed, and charged to the compute credit. */
export const MANAGED_USAGE_KINDS = ['world.active', 'world.disk', 'agent.cost'] as const;
const KINDS = MANAGED_USAGE_KINDS.map((kind) => `'${kind}'`).join(',');

export const MANAGED_USAGE_DAYS_TABLE = 'managed_usage_days';
export const MANAGED_USAGE_DAY_TABLE_NAMES = [MANAGED_USAGE_DAYS_TABLE] as const;

export const MANAGED_USAGE_DAY_TABLES = `
  CREATE TABLE IF NOT EXISTS managed_usage_days (
    organizationId TEXT NOT NULL, day INTEGER NOT NULL, provider TEXT NOT NULL, kind TEXT NOT NULL,
    costMicros DOUBLE PRECISION NOT NULL, chargeMicros DOUBLE PRECISION NOT NULL, seconds DOUBLE PRECISION NOT NULL,
    firstStartedAt INTEGER NOT NULL,
    PRIMARY KEY (organizationId, day, provider, kind)
  );
  CREATE INDEX IF NOT EXISTS idx_managed_usage_days_day ON managed_usage_days(day);
`;

/** Marker: the table was filled from `usage_events` in the transaction that created its triggers. */
export const MANAGED_USAGE_DAYS_MARKER = 'migration:managed-usage-days';

type Dialect = 'sqlite' | 'postgres';

/** An identifier as a statement the translator never sees (a PostgreSQL function's body) must spell it. */
const ident = (dialect: Dialect) => (name: string) => dialect === 'postgres' && /[A-Z]/.test(name) ? `"${name}"` : name;

const least = (a: string, b: string) => `(CASE WHEN ${a} < ${b} THEN ${a} ELSE ${b} END)`;
const greatest = (a: string, b: string) => `(CASE WHEN ${a} > ${b} THEN ${a} ELSE ${b} END)`;

/** The share of a usage row [s, e) in the day starting at `d`, as managedComputeCosts prorates it. */
const share = (s: string, e: string, d: string) =>
  `(CASE WHEN ${e} > ${s} THEN CAST(${least(e, `${d} + ${DAY_MS}`)} - ${greatest(s, d)} AS DOUBLE PRECISION) / (${e} - ${s}) ELSE 1 END)`;

/** The UTC day `at` falls in. SQLite divides a REAL (a fractional time
 * written by anyone) without truncating; PostgreSQL's are BIGINT, and a
 * function's body is never translated, so it must not say INTEGER (int4). */
const dayOf = (dialect: Dialect, at: string) => dialect === 'sqlite' ? `CAST(${at} / ${DAY_MS} AS INTEGER) * ${DAY_MS}` : `(${at} / ${DAY_MS}) * ${DAY_MS}`;

/** The days a usage row of `row` (NEW or OLD) spans, with its parts, as a subquery. */
function spread(dialect: Dialect, row: string, where: string): string {
  const q = ident(dialect);
  const c = (name: string) => `${row}.${q(name)}`;
  return `(WITH RECURSIVE spread(day) AS (
      SELECT ${dayOf(dialect, c('startedAt'))} WHERE ${where}
      UNION ALL SELECT day + ${DAY_MS} FROM spread WHERE day + ${DAY_MS} < ${c('endedAt')})
    SELECT ${c('organizationId')} AS o, day AS d, ${c('provider')} AS p, ${c('kind')} AS k,
      ${share(c('startedAt'), c('endedAt'), 'day')} AS part, ${c('costMicros')} AS cost, ${c('quantity')} AS quantity,
      ${c('startedAt')} AS started FROM spread)`;
}

const COLUMNS = (q: (name: string) => string) =>
  ['organizationId', 'day', 'provider', 'kind', 'costMicros', 'chargeMicros', 'seconds', 'firstStartedAt'].map(q).join(', ');

/** Add `sign` × a usage row's parts to its days. Adding is the same in any order. */
function addRow(dialect: Dialect, row: 'NEW' | 'OLD', sign: 1 | -1): string {
  const q = ident(dialect);
  const qualifies = `${row}.${q('fundingSource')} = 'managed' AND ${row}.${q('kind')} IN (${KINDS})`;
  const t = MANAGED_USAGE_DAYS_TABLE;
  const sum = (column: string) => `${q(column)} = ${t}.${q(column)} + excluded.${q(column)}`;
  return `INSERT INTO ${t} (${COLUMNS(q)})
    SELECT o, d, p, k, ${sign} * part * cost, ${sign} * part * (CASE WHEN cost > 0 THEN cost ELSE 0 END), ${sign} * part * quantity, started
    FROM ${spread(dialect, row, qualifies)} AS parts WHERE 1 = 1
    ON CONFLICT (${['organizationId', 'day', 'provider', 'kind'].map(q).join(', ')}) DO UPDATE SET
      ${sum('costMicros')}, ${sum('chargeMicros')}, ${sum('seconds')},
      ${q('firstStartedAt')} = ${least(`excluded.${q('firstStartedAt')}`, `${t}.${q('firstStartedAt')}`)}`;
}

const WATCHED = ['organizationId', 'provider', 'kind', 'quantity', 'costMicros', 'startedAt', 'endedAt', 'fundingSource'];

/** SQLite's triggers, each one statement (they hold semicolons: prepared, never split as a batch). */
export function sqliteManagedUsageTriggers(): Record<string, string> {
  const managed = (row: string) => `${row}.fundingSource = 'managed' AND ${row}.kind IN (${KINDS})`;
  return {
    managed_usage_days_inserted: `CREATE TRIGGER IF NOT EXISTS managed_usage_days_inserted AFTER INSERT ON usage_events
      WHEN ${managed('NEW')} BEGIN ${addRow('sqlite', 'NEW', 1)}; END`,
    managed_usage_days_deleted: `CREATE TRIGGER IF NOT EXISTS managed_usage_days_deleted AFTER DELETE ON usage_events
      WHEN ${managed('OLD')} BEGIN ${addRow('sqlite', 'OLD', -1)}; END`,
    managed_usage_days_updated: `CREATE TRIGGER IF NOT EXISTS managed_usage_days_updated AFTER UPDATE OF ${WATCHED.join(', ')} ON usage_events
      WHEN (${managed('OLD')}) OR (${managed('NEW')}) BEGIN ${addRow('sqlite', 'OLD', -1)}; ${addRow('sqlite', 'NEW', 1)}; END`,
  };
}

/** PostgreSQL's function (replaced in place on every boot) and its trigger by
 * name (created when missing: creating one waits for the table's writers).
 * Unlike a step summary, a failure here fails the usage write: a billing
 * total must never silently disagree with its rows. */
export function postgresManagedUsageTriggers(): { functions: string[]; triggers: Record<string, string> } {
  const body = `BEGIN
      IF TG_OP <> 'INSERT' THEN ${addRow('postgres', 'OLD', -1)}; END IF;
      IF TG_OP <> 'DELETE' THEN ${addRow('postgres', 'NEW', 1)}; END IF;
      RETURN NULL;
    END`;
  return {
    functions: [`CREATE OR REPLACE FUNCTION karmax_managed_usage_days() RETURNS trigger LANGUAGE plpgsql AS '${body.replace(/'/g, "''")}'`],
    triggers: {
      managed_usage_days_written: `CREATE TRIGGER managed_usage_days_written
        AFTER INSERT OR DELETE OR UPDATE OF ${WATCHED.join(', ')} ON usage_events
        FOR EACH ROW EXECUTE FUNCTION karmax_managed_usage_days()`,
    },
  };
}

/** Every managed usage row's parts, summed per day: the table's whole content
 * (SQLite's spelling: PostgreSQL's translator turns INTEGER into BIGINT). */
export function backfillManagedUsageDays(): string {
  const q = (name: string) => name;
  return `INSERT INTO ${MANAGED_USAGE_DAYS_TABLE} (${COLUMNS(q)})
    SELECT o, d, p, k, SUM(part * cost), SUM(part * (CASE WHEN cost > 0 THEN cost ELSE 0 END)), SUM(part * quantity), MIN(started)
    FROM (WITH RECURSIVE spread(o, p, k, s, e, cost, quantity, day) AS (
        SELECT organizationId, provider, kind, startedAt, endedAt, costMicros, quantity, ${dayOf('sqlite', 'startedAt')}
          FROM usage_events WHERE fundingSource = 'managed' AND kind IN (${KINDS})
        UNION ALL SELECT o, p, k, s, e, cost, quantity, day + ${DAY_MS} FROM spread WHERE day + ${DAY_MS} < e)
      SELECT o, day AS d, p, k, ${share('s', 'e', 'day')} AS part, cost, quantity, s AS started FROM spread) AS parts
    GROUP BY o, d, p, k`;
}

/** Create the table and its triggers, and fill it from `usage_events` in the
 * same transaction: the triggers hold the table's writers from their creation
 * to the commit, so no usage row is counted twice or missed. Once; later
 * boots only replace the PostgreSQL function. Returns how long writers were
 * held (ms) when it filled the table. */
export async function migrateManagedUsageDays(db: SqlDatabase, kv: { get(key: string): Promise<string | undefined>; set(key: string, value: string): Promise<void> }):
  Promise<number | undefined> {
  return db.transaction(async () => {
    await db.lock('managed-usage-days');
    await db.exec(MANAGED_USAGE_DAY_TABLES);
    let missing: string[];
    if (db.dialect === 'postgres') {
      const { functions, triggers } = postgresManagedUsageTriggers();
      for (const sql of functions) await db.exec(sql);
      missing = [];
      for (const [name, sql] of Object.entries(triggers))
        if (!(await db.prepare("SELECT 1 FROM pg_trigger WHERE tgrelid = 'usage_events'::regclass AND tgname = ?").get(name))) missing.push(sql);
    } else {
      const triggers = sqliteManagedUsageTriggers();
      missing = [];
      for (const [name, sql] of Object.entries(triggers))
        if (!(await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name))) missing.push(sql);
    }
    const filled = await kv.get(MANAGED_USAGE_DAYS_MARKER);
    if (filled && !missing.length) return undefined;
    const started = Date.now();
    // Writers wait from here to the commit (PostgreSQL: SHARE ROW EXCLUSIVE; SQLite: the write transaction).
    if (db.dialect === 'postgres') await db.exec('LOCK TABLE usage_events IN SHARE ROW EXCLUSIVE MODE');
    for (const sql of missing) await db.prepare(sql).run();
    await db.prepare(`DELETE FROM ${MANAGED_USAGE_DAYS_TABLE} WHERE 1 = 1`).run();
    await db.prepare(backfillManagedUsageDays()).run();
    await kv.set(MANAGED_USAGE_DAYS_MARKER, String(Date.now()));
    return Date.now() - started;
  });
}

/** [from, to) cut into whole UTC days, read from the summary, and the parts
 * of days at its ends, read from usage rows. */
export function splitWindow(from: number, to: number): { days?: { from: number; to: number }; parts: Array<{ from: number; to: number }> } {
  if (!(to > from)) return { parts: [] };
  const first = Math.ceil(from / DAY_MS) * DAY_MS, last = Math.floor(to / DAY_MS) * DAY_MS;
  if (first >= last) {
    // No whole day: one part, or two when it crosses midnight.
    return { parts: first < to ? [{ from, to: first }, { from: first, to }].filter((part) => part.to > part.from) : [{ from, to }] };
  }
  return { days: { from: first, to: last }, parts: [...(from < first ? [{ from, to: first }] : []), ...(last < to ? [{ from: last, to }] : [])] };
}

/** Whether a price takes effect strictly inside the day starting at `day`:
 * then one price does not hold for all of it, and it is read from usage rows. */
export function priceChangesWithin(boundaries: readonly number[], day: number): boolean {
  return boundaries.some((at) => at > day && at < day + DAY_MS);
}
