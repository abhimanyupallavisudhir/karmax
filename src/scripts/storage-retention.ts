import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, loadSecretFiles } from '../config/deployment.js';
import { openReferenceDatabase } from '../ops/object-store-migrate.js';
import { holdKey, previewDataRetention } from '../store/data-retention.js';
import { approvalList, retentionListMarkdown } from '../store/data-retention-report.js';
import { resourceRevisionRow } from '../store/db.js';
import { EARLIER_HOLDS_KEY, STORAGE_POLICY } from '../world/managed-storage.js';

// npm run storage-retention [-- --json] [--keep <version id>,…]
// deploy/karmax storage-retention runs it in a one-off app container. Lists,
// item by item, what releasing finished tasks' earlier data holds would let
// the retention delete (store/data-retention.ts): the list the owner approves
// before the approved run (POST /api/settings/storage-retention/earlier-holds).
// It opens the database read-only, needs no object-store or vault key, and has
// no way to delete anything. `--json` prints what that run takes; `--keep`
// names versions to keep (production test fixtures): the holds keeping them stay. Wiki:
// features/managed-storage.
const option = (name: string) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']);
const db = openReferenceDatabase(process.env.KARMAX_DATABASE_URL?.trim() || path.join(paths().state, 'karmax.db'));
try {
  const now = Date.now();
  // The holds the retention recorded as earlier ones; before it first ran, every finished hold is.
  const recorded = (await db.query(`SELECT v FROM kv WHERE k='${EARLIER_HOLDS_KEY}'`))[0]?.v;
  const earlier = recorded === undefined ? undefined : new Set<string>(JSON.parse(String(recorded)).holds ?? []);
  const report = await previewDataRetention(db.query, resourceRevisionRow, { now, endedBefore: now - STORAGE_POLICY.finishedTaskHoldMs,
    replacedBefore: now - STORAGE_POLICY.olderVersionMs, capturesBefore: now - STORAGE_POLICY.unreferencedCheckpointRevisionMs },
  { release: (hold) => !earlier || earlier.has(holdKey(hold)), keep: option('--keep')?.split(',').filter(Boolean) ?? [] });
  console.log(process.argv.includes('--json') ? JSON.stringify(approvalList(report), null, 1) : retentionListMarkdown(report));
} finally { await db.close(); }

