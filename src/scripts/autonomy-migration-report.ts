/**
 * The Autonomy migration's counts (wiki features/autonomy § Migration), read-only:
 * per organization and per preset, how many people get which preset, how many
 * had their browser cards answered by an Authorizer (now Ask me), and how many
 * exceptions their per-site rules become.
 *
 *   npx tsx src/scripts/autonomy-migration-report.ts                (what the next boot would do: a dry run)
 *   npx tsx src/scripts/autonomy-migration-report.ts --done         (what it did: the marker's report)
 *   npx tsx src/scripts/autonomy-migration-report.ts --phase 2 [--done]
 *     phase 2 (Sharing's ownTasks / decides, vault reveal and app answer policies, "Approve all I hold"): per
 *     organization and per preset, how many people change, how many exceptions each old setting becomes, and how
 *     many get Lending Do (or keep it asking).
 *   npx tsx src/scripts/autonomy-migration-report.ts --phase 4 [--done]
 *     phase 4 (organizations' and projects' tables): per organization its preset (Full or Custom), whether its old
 *     switch was off (Lending Ask) and it has a live judge (those get stricter), and its autonomous projects (Full).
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
import { AUTONOMY_PHASE2_KEY, migrateAutonomyPhase2 } from '../platform/autonomy/migration-phase2.js';
import { AUTONOMY_PHASE4_KEY, migrateAutonomyPhase4 } from '../platform/autonomy/migration-phase4.js';
import { JUDGE_KEY } from '../domain/judge.js';

const { values: args } = parseArgs({ options: { done: { type: 'boolean', default: false }, phase: { type: 'string', default: '1' } } });
const phase2 = args.phase === '2';
const phase4 = args.phase === '4';
const marker = phase4 ? AUTONOMY_PHASE4_KEY : phase2 ? AUTONOMY_PHASE2_KEY : AUTONOMY_MIGRATION_KEY;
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
  const done = await kvGet(marker);
  console.log(done ? JSON.stringify(JSON.parse(done), null, 2) : 'Not migrated yet: run without --done for what it would do.');
} else {
  const store = {
    kvGet,
    kvSet: async () => { throw new Error('read-only'); },
    // Prefixes here hold no LIKE wildcards ('_' or '%'); the JS filter keeps it exact either way.
    kvEntries: async (prefix: string) => ((await db.prepare('SELECT k, v FROM kv WHERE k LIKE ?').all(`${prefix}%`)) as Array<{ k: string; v: string }>)
      .filter((row) => String(row.k).startsWith(prefix)).map((row) => ({ key: String(row.k), value: String(row.v) })),
    listOrganizations: async (userId?: string) => (await db.prepare(`SELECT o.id AS id FROM organizations o JOIN organization_memberships m
        ON m.organizationId = o.id WHERE m.userId = ?`).all(userId ?? '')) as never,
    listUserCards: async (userId: string) => ((await db.prepare(`SELECT id, label, sharing, status FROM cards WHERE scope='user' AND scopeId = ?`).all(userId)) as Array<Record<string, unknown>>)
      .map((row) => ({ ...row, sharing: typeof row.sharing === 'string' ? JSON.parse(row.sharing) : row.sharing })) as never,
    listCardOwners: async () => ((await db.prepare(`SELECT DISTINCT scopeId FROM cards WHERE scope='user'`).all()) as Array<{ scopeId: string }>).map((row) => String(row.scopeId)),
  };
  const already = await kvGet(marker);
  if (already) console.log('Already migrated (its report: --done). What a fresh run would do now:');
  const report = phase4 ? await migrateAutonomyPhase4(phase4Store(), undefined, { dryRun: true, judge: liveJudge })
    : phase2 ? await migrateAutonomyPhase2(store, undefined, { dryRun: true }) : await migrateAutonomyPhase1(store, undefined, { dryRun: true });
  console.log(JSON.stringify(report, null, 2));
}
await db.close?.();

/** Phase 4 reads organizations, their projects and the tables already stored (a dry run's tables: none passed, so it reads the kv). */
function phase4Store() {
  return {
    kvGet,
    listOrganizations: async () => (await db.prepare('SELECT id FROM organizations').all()) as Array<{ id: string }>,
    listOrganizationProjects: async (organizationId: string) => (await db.prepare('SELECT id FROM projects WHERE organizationId = ?').all(organizationId)) as Array<{ id: string }>,
  };
}

/**
 * Whether an organization has a live judge: a project's judge record, active and approving, naming a task that is
 * neither cancelled nor gone (as approvingJudges reads it; an autonomous project's Authorizer from before the store
 * is recorded the same way since its migration).
 */
async function liveJudge(organizationId: string): Promise<boolean> {
  for (const { id } of await phase4Store().listOrganizationProjects(organizationId)) {
    const raw = await kvGet(JUDGE_KEY(id));
    let record: { taskId?: string; active?: boolean } | undefined;
    try { record = raw ? JSON.parse(raw) : undefined; } catch { record = undefined; }
    if (!record?.taskId || !record.active) continue;
    const task = (await db.prepare('SELECT params, lastView FROM tasks WHERE id = ?').get(record.taskId)) as { params?: string; lastView?: string } | undefined;
    if (!task) continue;
    const params = typeof task.params === 'string' ? JSON.parse(task.params) : task.params ?? {};
    const view = typeof task.lastView === 'string' ? JSON.parse(task.lastView) : task.lastView;
    if (view?.status !== 'cancelled' && params?.judge?.approves !== false) return true;
  }
  return false;
}
