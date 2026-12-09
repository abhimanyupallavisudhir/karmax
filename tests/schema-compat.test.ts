/**
 * The previous release keeps running against the schema this release migrates
 * to: an app draining its agent turns beside its successor at a deploy (wiki
 * planned/deploy-drain), and the code-only rollback deploy/karmax does on a
 * failed release. Within one data epoch, a release may therefore only add:
 * every table and column the previous release reads stays, and a column added
 * to an existing table must accept the rows that release inserts without it
 * (nullable, or with a default). A change an older release cannot run on is a
 * new data epoch (`deploy/data-epoch`, `src/config/data-epoch.ts`), which also
 * stops a drain and a code-only rollback across it.
 *
 * `tests/fixtures/schema-columns.json` is the schema as of its epoch. Record a
 * release's additions with `UPDATE_SCHEMA_SNAPSHOT=1 npx vitest run
 * tests/schema-compat.test.ts`; it refuses to record a removal unless the
 * epoch moved. Covers the Store's tables (src/store/db.ts migrate*), on SQLite;
 * the PostgreSQL schema is the same DDL translated (src/store/postgres-sql.mjs).
 */
import fs from 'node:fs';
import { expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { DATA_EPOCH } from '../src/config/data-epoch.js';

interface Column { notnull: boolean; default: boolean }
interface Snapshot { epoch: number; tables: Record<string, Record<string, Column>> }

const FILE = new URL('./fixtures/schema-columns.json', import.meta.url);

async function schemaNow(): Promise<Snapshot['tables']> {
  const store = await Store.create(':memory:');
  try {
    const tables = await store.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
    const schema: Snapshot['tables'] = {};
    for (const { name } of tables) {
      const columns = await store.db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all() as
        { name: string; notnull: number; dflt_value: unknown; pk: number }[];
      schema[name] = Object.fromEntries(columns.map((column) => [column.name,
        // A primary key is always given; SQLite reports INTEGER PRIMARY KEY as nullable.
        { notnull: column.notnull === 1 || column.pk > 0, default: column.dflt_value !== null }]));
    }
    return schema;
  } finally { await store.close(); }
}

/** What an older release, on the schema `before`, could no longer do on `after`. */
export function incompatibilities(before: Snapshot['tables'], after: Snapshot['tables']): string[] {
  const problems: string[] = [];
  for (const [table, columns] of Object.entries(before)) {
    if (!after[table]) { problems.push(`table ${table} was removed or renamed`); continue; }
    for (const [column, was] of Object.entries(columns)) {
      const now = after[table][column];
      if (!now) problems.push(`column ${table}.${column} was removed or renamed`);
      else if (now.notnull && !now.default && !was.notnull)
        problems.push(`column ${table}.${column} became NOT NULL without a default`);
    }
    for (const [column, now] of Object.entries(after[table]))
      if (!columns[column] && now.notnull && !now.default)
        problems.push(`new column ${table}.${column} is NOT NULL without a default: an older release's inserts omit it`);
  }
  return problems;
}

it('keeps every table and column an older release of this data epoch reads, and accepts its inserts', async () => {
  const now = await schemaNow();
  const recorded = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) as Snapshot : undefined;
  const problems = recorded && recorded.epoch === DATA_EPOCH ? incompatibilities(recorded.tables, now) : [];
  if (process.env.UPDATE_SCHEMA_SNAPSHOT === '1') {
    expect(problems, 'a removal is recorded only with a new data epoch').toEqual([]);
    // One line per column, so a release's diff shows exactly what it added.
    const tables = Object.entries(now).map(([table, columns]) => `  ${JSON.stringify(table)}: {\n${Object.entries(columns)
      .map(([column, shape]) => `   ${JSON.stringify(column)}: ${JSON.stringify(shape)}`).join(',\n')}\n  }`);
    fs.writeFileSync(FILE, `{\n "epoch": ${DATA_EPOCH},\n "tables": {\n${tables.join(',\n')}\n }\n}\n`);
    return;
  }
  expect(recorded, 'no schema snapshot: record it with UPDATE_SCHEMA_SNAPSHOT=1').toBeDefined();
  expect(recorded!.epoch, `the data epoch moved to ${DATA_EPOCH}: record its schema with UPDATE_SCHEMA_SNAPSHOT=1`).toBe(DATA_EPOCH);
  expect(problems, 'the previous release still runs against this schema during a deploy drain and a code-only rollback: '
    + 'keep what it reads for one release, give a new column a default, or make it a new data epoch (deploy/data-epoch)').toEqual([]);
  const added = Object.entries(now).flatMap(([table, columns]) => Object.keys(columns)
    .filter((column) => !recorded!.tables[table]?.[column]).map((column) => `${table}.${column}`));
  expect(added, 'record the new tables and columns with UPDATE_SCHEMA_SNAPSHOT=1').toEqual([]);
});

it('names what an older release could not run on', () => {
  const before = { tasks: { id: { notnull: true, default: false }, title: { notnull: false, default: false } } };
  expect(incompatibilities(before, before)).toEqual([]);
  expect(incompatibilities(before, { tasks: { id: before.tasks.id } })).toEqual(['column tasks.title was removed or renamed']);
  expect(incompatibilities(before, {})).toEqual(['table tasks was removed or renamed']);
  expect(incompatibilities(before, { tasks: { ...before.tasks, title: { notnull: true, default: false } } }))
    .toEqual(['column tasks.title became NOT NULL without a default']);
  expect(incompatibilities(before, { tasks: { ...before.tasks, state: { notnull: true, default: false } } }))
    .toEqual(['new column tasks.state is NOT NULL without a default: an older release\'s inserts omit it']);
  expect(incompatibilities(before, { tasks: { ...before.tasks, state: { notnull: true, default: true } }, more: {} })).toEqual([]);
});
