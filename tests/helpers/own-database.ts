import crypto from 'node:crypto';
import pg from 'pg';

/** The databases an import suite runs on: SQLite always, PostgreSQL 16 when `KARMAX_TEST_POSTGRES_URL` names one. */
export const importBackends = [{ name: 'SQLite', url: ':memory:' },
  ...(process.env.KARMAX_TEST_POSTGRES_URL ? [{ name: 'PostgreSQL', url: process.env.KARMAX_TEST_POSTGRES_URL }] : [])];

/**
 * A database of the test's own: SQLite in memory as is; on PostgreSQL a fresh
 * schema (its URL's search_path), dropped after everything else the test
 * cleans up, so runs never see each other's rows.
 */
export async function ownDatabase(url: string, cleanups: Array<() => Promise<void> | void>): Promise<string> {
  if (url === ':memory:') return url;
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try { await client.query(sql); } finally { await client.end(); }
  };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.unshift(() => admin(`DROP SCHEMA ${schema} CASCADE`));
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return scoped.toString();
}
