/**
 * The previous release keeps running against the schema this release migrates
 * to: an app draining its agent turns beside its successor at a deploy (wiki
 * planned/deploy-drain), and the code-only rollback deploy/karmax does on a
 * failed release. Within one data epoch, a release may therefore only add what
 * the previous release's reads and writes still work on:
 *
 * - every table and column it reads stays, with its declared type;
 * - a column it may leave out or set to NULL stays able to take that: a new
 *   column of an existing table is nullable or has a default, a nullable column
 *   never becomes NOT NULL (an older release may write NULL explicitly, which a
 *   default does not catch), a NOT NULL column keeps its default;
 * - an existing table gains no UNIQUE index, CHECK constraint or trigger (an
 *   older release's writes may break them) and loses no UNIQUE index (its
 *   `ON CONFLICT (…)` names one).
 *
 * A change an older release cannot run on is a new data epoch
 * (`deploy/data-epoch`, `src/config/data-epoch.ts`), which also stops a drain
 * and a code-only rollback across it.
 *
 * `tests/fixtures/schema-columns.json` is the schema as of its epoch: the
 * Store's (src/store/db.ts) and the identity database's (Better Auth,
 * src/auth/identity.ts), built on SQLite; and, where CI has PostgreSQL
 * (`KARMAX_TEST_POSTGRES_URL`), both built there, which also covers what only
 * PostgreSQL migrates (its triggers, indexes and constraints). Record a
 * release's additions with `UPDATE_SCHEMA_SNAPSHOT=1 npx vitest run
 * tests/schema-compat.test.ts` (with `KARMAX_TEST_POSTGRES_URL` to record the
 * PostgreSQL part too); it refuses to record an incompatible change unless the
 * epoch moved. New SQLite tables and columns must be recorded; PostgreSQL's
 * are checked against what was recorded, so recording them needs PostgreSQL
 * only when PostgreSQL alone changes an existing table.
 */
import fs from 'node:fs';
import pg from 'pg';
import { expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { IdentityService } from '../src/auth/identity.js';
import { DATA_EPOCH } from '../src/config/data-epoch.js';

interface Column { notnull: boolean; default: boolean; type: string }
interface Table { columns: Record<string, Column>; unique: string[]; checks: string[]; triggers?: string[] }
type Tables = Record<string, Table>;
interface Snapshot { epoch: number; store: Tables; identity: Tables; postgres?: Tables }

const FILE = new URL('./fixtures/schema-columns.json', import.meta.url);
const PG_URL = process.env.KARMAX_TEST_POSTGRES_URL;
const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

interface Rows { prepare(sql: string): { all(...args: unknown[]): unknown } }

/** CHECK (…) clauses of a CREATE TABLE statement, each with its balanced parentheses. */
export function checkClauses(sql: string): string[] {
  const checks: string[] = [];
  for (const match of sql.matchAll(/\bCHECK\s*\(/gi)) {
    let depth = 0;
    for (let at = match.index! + match[0].length - 1; at < sql.length; at++) {
      if (sql[at] === '(') depth++;
      else if (sql[at] === ')' && --depth === 0) { checks.push(squash(sql.slice(match.index!, at + 1))); break; }
    }
  }
  return checks.sort();
}

async function sqliteTables(db: Rows): Promise<Tables> {
  const all = async <T>(sql: string) => (await db.prepare(sql).all()) as T[];
  const tables: Tables = {};
  for (const { name, sql } of await all<{ name: string; sql: string }>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) {
    const columns = await all<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>(`PRAGMA table_info(${JSON.stringify(name)})`);
    const unique: string[] = [];
    for (const index of await all<{ name: string; unique: number; partial: number }>(`PRAGMA index_list(${JSON.stringify(name)})`)) {
      if (!index.unique) continue;
      const created = (await all<{ sql: string | null }>(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = '${index.name.replace(/'/g, "''")}'`))[0]?.sql;
      // What it covers, not what it is called: `(a, b COLLATE NOCASE) WHERE …`, or a constraint's columns.
      if (created) unique.push(squash(created.replace(/^[\s\S]*?\bON\s+\S+\s*/i, '')));
      else unique.push(`(${(await all<{ name: string | null; coll: string; key: number }>(`PRAGMA index_xinfo(${JSON.stringify(index.name)})`))
        .filter((column) => column.key).map((column) => `${column.name}${column.coll && column.coll !== 'BINARY' ? ` COLLATE ${column.coll}` : ''}`).join(', ')})`);
    }
    tables[name] = {
      columns: Object.fromEntries(columns.map((column) => [column.name, {
        // A primary key is always given; SQLite reports INTEGER PRIMARY KEY as nullable.
        notnull: column.notnull === 1 || column.pk > 0, default: column.dflt_value !== null, type: column.type.toUpperCase() }])),
      unique: unique.sort(),
      checks: checkClauses(sql ?? ''),
    };
  }
  return tables;
}

async function postgresTables(client: pg.Client): Promise<Tables> {
  const rows = async <T>(sql: string) => (await client.query(sql)).rows as T[];
  const tables: Tables = {};
  const table = (name: string) => tables[name] ??= { columns: {}, unique: [], checks: [], triggers: [] };
  for (const column of await rows<{ t: string; c: string; nullable: string; dflt: string | null; type: string }>(`
      SELECT table_name t, column_name c, is_nullable nullable, column_default dflt, data_type type FROM information_schema.columns
      WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position`))
    table(column.t).columns[column.c] = { notnull: column.nullable === 'NO', default: column.dflt !== null, type: column.type.toUpperCase() };
  for (const index of await rows<{ t: string; def: string }>(`
      SELECT c.relname t, pg_get_indexdef(i.indexrelid) def FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      WHERE c.relnamespace = current_schema()::regnamespace AND i.indisunique`))
    table(index.t).unique.push(squash(index.def.replace(/^.*?\bUSING\s+\w+\s*/i, '')));
  for (const check of await rows<{ t: string; def: string }>(`
      SELECT conrelid::regclass::text t, pg_get_constraintdef(oid) def FROM pg_constraint
      WHERE contype = 'c' AND connamespace = current_schema()::regnamespace`))
    table(check.t.replace(/^"|"$/g, '')).checks.push(squash(check.def));
  for (const trigger of await rows<{ t: string; def: string }>(`
      SELECT c.relname t, pg_get_triggerdef(g.oid) def FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      WHERE NOT g.tgisinternal AND c.relnamespace = current_schema()::regnamespace`))
    table(trigger.t).triggers!.push(squash(trigger.def));
  for (const shape of Object.values(tables)) { shape.unique.sort(); shape.checks.sort(); shape.triggers!.sort(); }
  return tables;
}

async function storeSchema(): Promise<Tables> {
  const store = await Store.create(':memory:');
  try { return await sqliteTables(store.db); } finally { await store.close(); }
}

async function identitySchema(): Promise<Tables> {
  const identity = await IdentityService.open(':memory:', { baseURL: 'http://127.0.0.1:1' });
  try { return await sqliteTables((identity as unknown as { db: Rows }).db); } finally { await identity.close(); }
}

/** Both databases built on a fresh PostgreSQL schema. */
async function postgresSchema(): Promise<Tables> {
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  try {
    await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await (await Store.create(PG_URL!)).close();
    await (await IdentityService.open(':memory:', { databaseUrl: PG_URL, baseURL: 'http://127.0.0.1:1' })).close();
    return await postgresTables(admin);
  } finally { await admin.end(); }
}

const listed = (items: string[] | undefined) => new Set(items ?? []);

/** What an older release, on the schema `before`, could no longer do on `after`. */
export function incompatibilities(before: Tables, after: Tables, where = ''): string[] {
  const problems: string[] = [];
  const at = (table: string) => `${where}${table}`;
  for (const [table, was] of Object.entries(before)) {
    const now = after[table];
    if (!now) { problems.push(`table ${at(table)} was removed or renamed`); continue; }
    for (const [column, old] of Object.entries(was.columns)) {
      const cur = now.columns[column];
      if (!cur) { problems.push(`column ${at(table)}.${column} was removed or renamed`); continue; }
      if (old.type && cur.type && old.type !== cur.type) problems.push(`column ${at(table)}.${column} changed type from ${old.type} to ${cur.type}`);
      if (!old.notnull && cur.notnull) problems.push(`column ${at(table)}.${column} became NOT NULL: an older release may write NULL`);
      else if (cur.notnull && old.default && !cur.default) problems.push(`column ${at(table)}.${column} lost its default: an older release's inserts omit it`);
    }
    for (const [column, cur] of Object.entries(now.columns))
      if (!was.columns[column] && cur.notnull && !cur.default)
        problems.push(`new column ${at(table)}.${column} is NOT NULL without a default: an older release's inserts omit it`);
    const [uniqueBefore, uniqueNow] = [listed(was.unique), listed(now.unique)];
    for (const unique of uniqueNow) if (!uniqueBefore.has(unique)) problems.push(`table ${at(table)} gained UNIQUE ${unique}: an older release's writes may break it`);
    for (const unique of uniqueBefore) if (!uniqueNow.has(unique)) problems.push(`table ${at(table)} lost UNIQUE ${unique}: an older release's ON CONFLICT may name it`);
    const checksBefore = listed(was.checks);
    for (const check of now.checks ?? []) if (!checksBefore.has(check)) problems.push(`table ${at(table)} gained ${check}: an older release's writes may break it`);
    const triggersBefore = listed(was.triggers);
    for (const trigger of now.triggers ?? []) if (!triggersBefore.has(trigger) && !summarises(trigger))
      problems.push(`table ${at(table)} gained a trigger: ${trigger}`);
  }
  return problems;
}

/** Triggers that exist to count an older release's writes into a derived
 * table, AFTER the write, refusing none of them (every column they read is
 * NOT NULL): the reason they are triggers rather than application code.
 * Named one by one; each has a test that rows written by other code count
 * (tests/managed-usage-days.test.ts, "written and deleted by hand"). */
const SUMMARY_TRIGGERS = ['managed_usage_days_written'];
const summarises = (trigger: string) => SUMMARY_TRIGGERS.some((name) => new RegExp(`^CREATE TRIGGER ${name} AFTER `).test(trigger));

/** One line per column, so a release's diff shows exactly what it added. */
function render(snapshot: Snapshot): string {
  const tables = (all: Tables) => Object.entries(all).map(([table, shape]) => `  ${JSON.stringify(table)}: {\n   "columns": {\n${
    Object.entries(shape.columns).map(([column, c]) => `    ${JSON.stringify(column)}: ${JSON.stringify(c)}`).join(',\n')}\n   },\n${
    (['unique', 'checks', 'triggers'] as const).filter((key) => shape[key]).map((key) => `   ${JSON.stringify(key)}: ${JSON.stringify(shape[key])}`).join(',\n')}\n  }`).join(',\n');
  const parts = [`"epoch": ${snapshot.epoch}`, `"store": {\n${tables(snapshot.store)}\n }`, `"identity": {\n${tables(snapshot.identity)}\n }`,
    ...(snapshot.postgres ? [`"postgres": {\n${tables(snapshot.postgres)}\n }`] : [])];
  return `{\n ${parts.join(',\n ')}\n}\n`;
}

const added = (before: Tables, after: Tables) => Object.entries(after).flatMap(([table, shape]) => Object.keys(shape.columns)
  .filter((column) => !before[table]?.columns[column]).map((column) => `${table}.${column}`));

it('keeps every table and column an older release of this data epoch reads, and accepts its writes', async () => {
  const now: Snapshot = { epoch: DATA_EPOCH, store: await storeSchema(), identity: await identitySchema(),
    ...(PG_URL ? { postgres: await postgresSchema() } : {}) };
  const recorded = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) as Snapshot : undefined;
  const sameEpoch = recorded?.epoch === DATA_EPOCH;
  const problems = recorded && sameEpoch ? [
    ...incompatibilities(recorded.store, now.store),
    ...incompatibilities(recorded.identity ?? {}, now.identity, 'identity '),
    ...(recorded.postgres && now.postgres ? incompatibilities(recorded.postgres, now.postgres, 'PostgreSQL ') : []),
  ] : [];
  if (process.env.UPDATE_SCHEMA_SNAPSHOT === '1') {
    expect(problems, 'an incompatible change is recorded only with a new data epoch').toEqual([]);
    // Without PostgreSQL here, keep what was recorded there.
    fs.writeFileSync(FILE, render({ ...now, ...(!now.postgres && recorded?.postgres && sameEpoch ? { postgres: recorded.postgres } : {}) }));
    return;
  }
  expect(recorded, 'no schema snapshot: record it with UPDATE_SCHEMA_SNAPSHOT=1').toBeDefined();
  expect(recorded!.epoch, `the data epoch moved to ${DATA_EPOCH}: record its schema with UPDATE_SCHEMA_SNAPSHOT=1`).toBe(DATA_EPOCH);
  expect(problems, 'the previous release still runs against this schema during a deploy drain and a code-only rollback: '
    + 'keep what it reads and writes for one release, give a new column a default, or make it a new data epoch (deploy/data-epoch)').toEqual([]);
  expect([...added(recorded!.store, now.store), ...added(recorded!.identity ?? {}, now.identity).map((column) => `identity ${column}`)],
    'record the new tables and columns with UPDATE_SCHEMA_SNAPSHOT=1').toEqual([]);
  if (PG_URL) expect(recorded!.postgres, 'record the PostgreSQL schema: KARMAX_TEST_POSTGRES_URL=… UPDATE_SCHEMA_SNAPSHOT=1').toBeDefined();
}, 120_000);

it('names what an older release could not run on', () => {
  const column = (notnull: boolean, dflt = false, type = 'TEXT'): Column => ({ notnull, default: dflt, type });
  const tasks: Table = { columns: { id: column(true), title: column(false), ord: column(true, true, 'INTEGER') }, unique: ['(id)'], checks: [] };
  const before: Tables = { tasks };
  const with_ = (change: Partial<Table>): Tables => ({ tasks: { ...tasks, ...change, columns: { ...tasks.columns, ...change.columns } } });
  expect(incompatibilities(before, before)).toEqual([]);
  expect(incompatibilities(before, { tasks: { ...tasks, columns: { id: column(true), ord: column(true, true, 'INTEGER') } } }))
    .toEqual(['column tasks.title was removed or renamed']);
  expect(incompatibilities(before, {})).toEqual(['table tasks was removed or renamed']);
  // Even with a default: an older release may write NULL into it.
  expect(incompatibilities(before, with_({ columns: { title: column(true, true) } })))
    .toEqual(['column tasks.title became NOT NULL: an older release may write NULL']);
  expect(incompatibilities(before, with_({ columns: { ord: column(true, false, 'INTEGER') } })))
    .toEqual(['column tasks.ord lost its default: an older release\'s inserts omit it']);
  expect(incompatibilities(before, with_({ columns: { ord: column(true, true, 'TEXT') } })))
    .toEqual(['column tasks.ord changed type from INTEGER to TEXT']);
  expect(incompatibilities(before, with_({ columns: { state: column(true) } })))
    .toEqual(['new column tasks.state is NOT NULL without a default: an older release\'s inserts omit it']);
  expect(incompatibilities(before, with_({ unique: ['(id)', '(title)'] })))
    .toEqual(['table tasks gained UNIQUE (title): an older release\'s writes may break it']);
  expect(incompatibilities(before, with_({ unique: [] })))
    .toEqual(['table tasks lost UNIQUE (id): an older release\'s ON CONFLICT may name it']);
  expect(incompatibilities(before, with_({ checks: ['CHECK (ord > 0)'] })))
    .toEqual(['table tasks gained CHECK (ord > 0): an older release\'s writes may break it']);
  expect(incompatibilities(before, with_({ triggers: ['CREATE TRIGGER t BEFORE INSERT ON tasks …'] })))
    .toEqual(['table tasks gained a trigger: CREATE TRIGGER t BEFORE INSERT ON tasks …']);
  // A named summary trigger, AFTER the write, is no refusal; the same name BEFORE it would be.
  expect(incompatibilities(before, with_({ triggers: ['CREATE TRIGGER managed_usage_days_written AFTER INSERT ON tasks …'] }))).toEqual([]);
  expect(incompatibilities(before, with_({ triggers: ['CREATE TRIGGER managed_usage_days_written BEFORE INSERT ON tasks …'] })))
    .toEqual(['table tasks gained a trigger: CREATE TRIGGER managed_usage_days_written BEFORE INSERT ON tasks …']);
  // Allowed: a nullable or defaulted new column, a new table with anything on it, a dropped CHECK.
  expect(incompatibilities({ tasks: { ...tasks, checks: ['CHECK (ord > 0)'] } }, with_({
    columns: { state: column(true, true), note: column(false) } }))).toEqual([]);
  expect(incompatibilities(before, { ...before, more: { columns: { id: column(true) }, unique: ['(id)'], checks: ['CHECK (id <> \'\')'] } })).toEqual([]);
});

it('reads CHECK clauses with their nested parentheses', () => {
  expect(checkClauses(`CREATE TABLE t (a INTEGER CHECK (a IN (1, 2)), b TEXT,
    CONSTRAINT c CHECK ((length(b) > 0) AND (b <> 'x')))`))
    .toEqual(["CHECK ((length(b) > 0) AND (b <> 'x'))", 'CHECK (a IN (1, 2))']);
});
