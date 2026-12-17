import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, loadSecretFiles } from '../config/deployment.js';
import { Vault, movedToDatabase } from '../autonomy/vault.js';
import { DatabaseVault } from '../autonomy/vault-database.js';
import { databaseKek } from '../autonomy/vault-backend.js';
import { CredentialBroker } from '../autonomy/broker.js';
import { LocalObjectStore, S3ObjectStore, managedS3Options } from '../store/objects.js';
import { openSqlDatabase } from '../store/sql.js';
import { repositoryPassword } from '../world/resource-repository.js';
import { StoreBackend, unlock } from '../world/restic-native/index.js';

// Which restic repository format (1 or 2) every resource repository of this
// installation has (wiki features/resource-storage § Native reader), read-only:
// each repository's config, decrypted with its own key, the way the native
// reader opens it. Writes nothing, prints counts only (no key, no content).
//
//   npm run --silent restic-versions            (in the app's environment)
//   node --import tsx src/scripts/restic-repository-versions.ts
hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'),
  ['KARMAX_VAULT_KEY', 'KARMAX_S3_ACCESS_KEY_ID', 'KARMAX_S3_SECRET_ACCESS_KEY', 'KARMAX_S3_SESSION_TOKEN']);
try { await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']); } catch { /* SQLite */ }
const p = paths();
const db = openSqlDatabase(process.env.KARMAX_DATABASE_URL ?? path.join(p.state, 'karmax.db'), { readOnly: !process.env.KARMAX_DATABASE_URL });
try {
  const vault = movedToDatabase(p.vault)
    ? await DatabaseVault.open(db, { kek: databaseKek(p.vault, { readOnly: true }), readOnly: true })
    : new Vault(p.vault, { readOnly: true });
  const broker = new CredentialBroker(vault);
  const objects = process.env.KARMAX_OBJECT_STORE === 's3' ? new S3ObjectStore(managedS3Options()) : new LocalObjectStore(p.objects);
  const repositories = (await db.prepare(`SELECT repository, attachmentId, organizationId, storageLocationId FROM resource_repository_files
    WHERE kind='config' ORDER BY repository`).all()) as Array<{ repository: string; attachmentId: string; organizationId: string; storageLocationId: string | null }>;
  const store = {
    listRepositoryFiles: async (repository: string, kind?: string) => ((await db.prepare(
      'SELECT kind, name, bytes FROM resource_repository_files WHERE repository=? AND kind=? ORDER BY name').all(repository, kind)) as Array<{ kind: string; name: string; bytes: number }>),
    repositoryFile: async (repository: string, kind: string, name: string) => {
      const row = (await db.prepare('SELECT bytes, content FROM resource_repository_files WHERE repository=? AND kind=? AND name=?')
        .get(repository, kind, name)) as { bytes: number; content: string | null } | undefined;
      return row ? { bytes: Number(row.bytes), ...(row.content != null ? { content: row.content } : {}) } : undefined;
    },
  };
  const counts = { repositories: repositories.length, version1: 0, version2: 0, inOtherStorageLocations: 0, unreadable: {} as Record<string, number> };
  const versions: Record<string, string[]> = { '1': [] };
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < repositories.length) {
      const row = repositories[next++]!;
      // Customer buckets need their location's credentials; the managed store holds the rest.
      if (row.storageLocationId && !(await db.prepare("SELECT 1 FROM storage_locations WHERE id=? AND kind='managed'").get(row.storageLocationId).catch(() => undefined))) {
        counts.inOtherStorageLocations++;
        continue;
      }
      try {
        const hint = ((await db.prepare('SELECT v FROM kv WHERE k = ?').get(`restic-fast-key:${row.repository}`)) as { v?: string } | undefined)?.v;
        const password = await repositoryPassword(broker, { id: row.attachmentId, organizationId: row.organizationId });
        const { config } = await unlock(new StoreBackend({ store: store as never, objects: async () => objects, repository: row.repository }), password,
          hint ? { keyHint: hint } : {});
        if (config.version === 1) { counts.version1++; versions['1']!.push(row.repository); } else counts.version2++;
      } catch (error) {
        const reason = error instanceof Error ? error.name === 'Error' ? error.message.slice(0, 60) : error.name : 'unknown';
        counts.unreadable[reason] = (counts.unreadable[reason] ?? 0) + 1;
      }
    }
  }));
  console.log(JSON.stringify({ at: new Date().toISOString(), ...counts, version1Repositories: versions['1'] }, null, 2));
} catch (error) {
  console.error(`restic-repository-versions: ${(error as Error).message}`);
  await db.close();
  process.exit(1);
}
await db.close();
