/**
 * The Autonomy migration's counts (wiki features/autonomy § Migration), read-only:
 * per organization and per preset, how many people get which preset, how many
 * had their browser cards answered by an Authorizer (now Ask me), and how many
 * exceptions their per-site rules become.
 *
 *   npx tsx src/scripts/autonomy-migration-report.ts            (what the next boot would do: a dry run)
 *   npx tsx src/scripts/autonomy-migration-report.ts --done     (what it did: the marker's report)
 *
 * KARMAX_DATABASE_URL, else $KARMAX_HOME's SQLite (opened read-only). Writes nothing.
 * Prints organization ids, never names or people.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, loadSecretFiles } from '../config/deployment.js';
import { openSqlDatabase } from '../store/sql.js';
import { AUTONOMY_MIGRATION_KEY, migrateAutonomyPhase1 } from '../platform/autonomy/migration.js';

const { values: args } = parseArgs({ options: { done: { type: 'boolean', default: false } } });
hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
try { await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']); } catch { /* SQLite */ }
/** PostgreSQL: a read-only session (every transaction refuses writes), so the report cannot change production even by mistake. */
function readOnlyUrl(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('options', `${parsed.searchParams.get('options') ?? ''} -c default_transaction_read_only=on`.trim());
  return parsed.href;
}
const db = openSqlDatabase(process.env.KARMAX_DATABASE_URL ? readOnlyUrl(process.env.KARMAX_DATABASE_URL) : path.join(paths().state, 'karmax.db'), { readOnly: !process.env.KARMAX_DATABASE_URL });

const kvGet = async (k: string) => ((await db.prepare('SELECT v FROM kv WHERE k = ?').get(k)) as { v?: string } | undefined)?.v;
if (args.done) {
  const marker = await kvGet(AUTONOMY_MIGRATION_KEY);
  console.log(marker ? JSON.stringify(JSON.parse(marker), null, 2) : 'Not migrated yet: run without --done for what it would do.');
} else {
  const store = {
    kvGet,
    kvSet: async () => { throw new Error('read-only'); },
    // Prefixes here hold no LIKE wildcards ('_' or '%'); the JS filter keeps it exact either way.
    kvEntries: async (prefix: string) => ((await db.prepare('SELECT k, v FROM kv WHERE k LIKE ?').all(`${prefix}%`)) as Array<{ k: string; v: string }>)
      .filter((row) => String(row.k).startsWith(prefix)).map((row) => ({ key: String(row.k), value: String(row.v) })),
    listOrganizations: async (userId?: string) => (await db.prepare(`SELECT o.id AS id FROM organizations o JOIN organization_memberships m
        ON m.organizationId = o.id WHERE m.userId = ?`).all(userId ?? '')) as never,
  };
  const already = await kvGet(AUTONOMY_MIGRATION_KEY);
  if (already) console.log('Already migrated (its report: --done). What a fresh run would do now:');
  const report = await migrateAutonomyPhase1(store, undefined, { dryRun: true });
  console.log(JSON.stringify(report, null, 2));
}
await db.close?.();
