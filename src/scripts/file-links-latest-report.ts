/**
 * Read-only: what the one-time conversion of the owner's public links to
 * Latest (src/platform/file-links-latest.ts; wiki features/project-files
 * § Sharing) would do on this installation now, by the same rule and the same
 * path check — in numbers and organization ids only: the owner's links that
 * would convert (his own, and his tasks' agents'), those kept as snapshots
 * because their file or folder is gone, agents' links whose task cannot be
 * resolved, and everyone else's by organization and creator kind.
 *
 * It reads the key/value link records of a release before `file_links` (as
 * tavya.io holds them until this release deploys) and that table's live
 * snapshot rows where it exists. Nothing is written: PostgreSQL is opened in a
 * read-only session (`default_transaction_read_only`), SQLite read-only, the
 * vault read-only, and the Store is opened without its boot migrations.
 * Reading paths goes through Files as a page view does (repositories through
 * the host's Git mirrors, data with restic).
 *
 *   npx tsx src/scripts/file-links-latest-report.ts              (KARMAX_DATABASE_URL, else $KARMAX_HOME's SQLite)
 *   npx tsx src/scripts/file-links-latest-report.ts --no-paths   counts by creator only (no path is read)
 *
 * On a host that runs a release without this script, bundle it here and run
 * the bundle beside the app's node_modules:
 *   npx esbuild src/scripts/file-links-latest-report.ts --bundle --platform=node --format=esm --packages=external --outfile=file-links-latest-report.mjs
 *   sudo -n docker cp file-links-latest-report.mjs karmax-app-1:/app/file-links-latest-report.mjs
 *   sudo -n docker exec -w /app karmax-app-1 node file-links-latest-report.mjs; sudo -n docker exec karmax-app-1 rm /app/file-links-latest-report.mjs
 *
 * Prints JSON (LinksToLatestReport).
 */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config/paths.js';
import { deploymentConfig, hydrateEnvFile, hydrateSecretFiles } from '../config/deployment.js';
import { isPostgresTarget, openSqlDatabase } from '../store/sql.js';
import { Store } from '../store/db.js';
import { RETIRED_VAULT, Vault } from '../autonomy/vault.js';
import { DatabaseVault } from '../autonomy/vault-database.js';
import { databaseKek, vaultMoved } from '../autonomy/vault-backend.js';
import { CredentialBroker } from '../autonomy/broker.js';
import { LocalObjectStore, S3ObjectStore, managedS3Options } from '../store/objects.js';
import { WorldRegistry } from '../world/registry.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../world/resources.js';
import { WorkspaceService } from '../world/workspace.js';
import { ProjectFiles, projectRepositoryCredential } from '../world/project-files.js';
import { GitHubAppService } from '../integrations/github-app.js';
import { filesPathCheck, reportLinksToLatest } from '../platform/file-links-latest.js';

hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
hydrateSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'),
  ['KARMAX_VAULT_KEY', 'KARMAX_S3_ACCESS_KEY_ID', 'KARMAX_S3_SECRET_ACCESS_KEY', 'KARMAX_S3_SESSION_TOKEN']);
try { hydrateSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']); } catch { /* SQLite */ }
const p = paths();
let target = process.env.KARMAX_DATABASE_URL ?? path.join(p.state, 'karmax.db');
if (isPostgresTarget(target)) {
  const url = new URL(target);
  const options = url.searchParams.get('options');
  url.searchParams.set('options', `${options ? `${options} ` : ''}-c default_transaction_read_only=on`);
  target = url.href;
}
const db = openSqlDatabase(target, { readOnly: true });
// The Store's reads over that database, without Store.create's migrations (they write).
const store = new Store(target);
store.db = db;
try {
  const files = process.argv.includes('--no-paths') ? undefined : await (async () => {
    // As the app opens it (openSecretVault): on PostgreSQL the vault is rows of the database once moved there (data epoch 5).
    if (db.dialect === 'postgres' && !(await vaultMoved(db))) throw new Error('the vault has not moved into the database yet: run this with the release that runs here');
    const vault = db.dialect === 'postgres'
      ? await DatabaseVault.open(db, { kek: databaseKek(p.vault, { readOnly: true }), readOnly: true, retired: path.join(p.vault, RETIRED_VAULT) })
      : new Vault(p.vault, { readOnly: true });
    const broker = new CredentialBroker(vault);
    const objects = process.env.KARMAX_OBJECT_STORE === 's3' ? new S3ObjectStore(managedS3Options()) : new LocalObjectStore(p.objects);
    const resources = new ProjectResourceService(store, new WorldRegistry(), new ObjectSnapshotEngine(objects, broker), broker);
    const githubApp = await GitHubAppService.create(store, broker, { appId: process.env.KARMAX_GITHUB_APP_ID, appSlug: process.env.KARMAX_GITHUB_APP_SLUG,
      clientId: process.env.KARMAX_GITHUB_CLIENT_ID });
    return new ProjectFiles({ store, workspaces: new WorkspaceService(store, resources), resources,
      gitCredential: projectRepositoryCredential(store, { hosted: deploymentConfig(process.env).hosted, githubApp }) });
  })();
  const report = await reportLinksToLatest({ db, kv: store, ...(files ? { check: filesPathCheck(store, files) } : {}) });
  console.log(JSON.stringify({ at: new Date().toISOString(), paths: files ? 'checked' : 'not checked', ...report }, null, 2));
} catch (error) {
  console.error(`file-links-latest-report: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
process.exit();
