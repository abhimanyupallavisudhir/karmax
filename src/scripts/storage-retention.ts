import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, hydrateSecretFiles } from '../config/deployment.js';
import { openReferenceDatabase } from '../ops/object-store-migrate.js';
import { previewDataRetention } from '../store/data-retention.js';
import { resourceRevisionRow } from '../store/db.js';
import { formatBytes } from '../store/object-reconciliation.js';
import { STORAGE_POLICY } from '../world/managed-storage.js';

// npm run storage-retention
// deploy/karmax storage-retention runs it in a one-off app container. Reports
// the data versions that long-finished tasks still hold, which the retention
// would delete if their holds were released (store/data-retention.ts). It
// opens the database read-only, needs no object-store key, and has no way to
// delete anything. Wiki: features/managed-storage.
hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
hydrateSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']);
const db = openReferenceDatabase(process.env.KARMAX_DATABASE_URL?.trim() || path.join(paths().state, 'karmax.db'));
try {
  const now = Date.now();
  const report = await previewDataRetention(db.query, resourceRevisionRow, { now, finishedBefore: now - STORAGE_POLICY.finishedTaskCheckpointMs,
    replacedBefore: now - STORAGE_POLICY.olderVersionMs, capturesBefore: now - STORAGE_POLICY.unreferencedCheckpointRevisionMs });
  const counts = ({ versions, captures }: { versions: number; captures: number }) => `${versions} older version(s), ${captures} task data copies`;
  console.log('Dry run: nothing is deleted.');
  console.log(`Retention as it runs would delete now: ${counts(report.today)}`);
  console.log(`Held by ${report.stale.tasks} long-finished task(s) with nothing left to restore: ${report.stale.leases} lease(s), `
    + `${report.stale.baselines} baseline(s), ${report.stale.deliveries} delivery record(s)`);
  console.log(`Releasing those holds would let it delete: ${counts(report.released)}`);
  const total = report.resources.reduce((sum, entry) => sum + entry.atMostBytes, 0);
  console.log(`Roughly at most ${formatBytes(total)} freed (versions share data, so less is usual; a prune rewrites packs, so dates are approximate)`);
  for (const entry of report.resources)
    console.log(`  ${entry.organizationId} ${entry.projectId} ${entry.attachmentId}: ${counts(entry)}, `
      + `at most ${formatBytes(entry.atMostBytes)} of ${formatBytes(entry.storedBytes)} stored`);
} finally { await db.close(); }
