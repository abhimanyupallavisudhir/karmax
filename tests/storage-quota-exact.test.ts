import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Store } from '../src/store/db.js';
import { RECOUNT_SERVES_MS } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { StorageLocationService } from '../src/store/storage-locations.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { REPOSITORY_ROUTE, RepositoryTokens, ResourceRepositoryServer, repositoryName, repositoryPassword } from '../src/world/resource-repository.js';
import { runHostRestic } from '../src/world/restic.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { WorldRegistry } from '../src/world/registry.js';
import { ManagedStorageService, type StorageNotice } from '../src/world/managed-storage.js';
import { StorageUsageNotFound, storageUsageView } from '../src/platform/storage-usage.js';

// A stale storage total never refuses a write (wiki features/managed-storage §
// Usage totals; CEO 2026-12-12). The running totals of resource_repository_files
// can drift until the daily repair (a rollback to a release that did not keep
// them, then a re-upgrade); when they say a write would go over, the quota
// recounts that organization's totals from the file rows once, corrects them
// on the spot, and refuses only if the exact total is over too.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const QUOTA = 10 * 1024 * 1024;
/** Far over any quota here: what a stale total may say. */
const INFLATION = 1024 ** 4;

async function setup(store: Store, quotaBytes = QUOTA) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-quota-exact-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const objects = new LocalObjectStore(path.join(dir, 'objects'));
  const locations = new StorageLocationService(store, objects, broker, quotaBytes);
  const organizationId = (await store.createOrganization({ name: `Acme ${crypto.randomUUID().slice(0, 8)}`, ownerUserId: 'owner' })).id;
  const project = await store.createProject('Data', {}, organizationId);
  const managed = await locations.ensureManaged(organizationId);
  const attachment = await store.createResourceAttachment({ organizationId, projectId: project.id, name: 'raw', driver: 'volume@1',
    target: { kind: 'path', path: 'raw' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [],
    storageLocationId: managed.id, publish: 'review' });
  const repository = repositoryName(attachment.id, managed.id);
  /** A repository file as the server records it. */
  const file = (name: string, bytes: number) => store.recordRepositoryFile({ repository, attachmentId: attachment.id, organizationId,
    storageLocationId: managed.id, kind: 'data', name, bytes });
  return { dir, broker, objects, locations, project, organizationId, managed, attachment, repository, file };
}

/** What a rolled-back release leaves behind: totals far above the rows they sum. */
async function inflate(store: Store, organizationId: string, by = INFLATION) {
  await store.db.prepare('UPDATE resource_repository_usage SET bytes = bytes + ? WHERE organizationId = ?').run(by, organizationId);
}
async function totals(store: Store, organizationId: string) {
  return Number(((await store.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_usage WHERE organizationId=?')
    .get(organizationId)) as { bytes: number }).bytes);
}
async function scanned(store: Store, organizationId: string) {
  return Number(((await store.db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_files
    WHERE organizationId=? AND kind<>'locks'`).get(organizationId)) as { bytes: number }).bytes);
}

/** Counts the recounts (the per-organization scan of file rows) the store runs. */
function countRecounts(store: Store) {
  const prepare = store.db.prepare.bind(store.db);
  const counter = { n: 0 };
  store.db.prepare = (sql: string) => {
    if (/FROM resource_repository_files WHERE kind <> 'locks' AND organizationId=\?/.test(sql)) counter.n++;
    return prepare(sql);
  };
  cleanups.push(() => { store.db.prepare = prepare; });
  return counter;
}

async function waitOutRecount() { await new Promise((resolve) => setTimeout(resolve, RECOUNT_SERVES_MS + 50)); }

describe.each(storeBackends)('the storage quota refuses only on exact totals ($name)', ({ open }) => {
  it('accepts a reservation and chunks that fit, though the totals say far over, and corrects the totals', async () => {
    const store = await open();
    const f = await setup(store);
    await f.file('a', 3_000_000);
    await inflate(store, f.organizationId);
    expect((await store.storageLocationUsage(f.managed.id)).retainedBytes).toBeGreaterThan(QUOTA);

    await store.reserveStorageUpload('upload-1', f.organizationId, f.managed.id, 2_000_000, Date.now() + 60_000);
    expect(await totals(store, f.organizationId)).toBe(3_000_000);
    expect(await totals(store, f.organizationId)).toBe(await scanned(store, f.organizationId));
    expect((await store.storageLocationUsage(f.managed.id)).retainedBytes).toBe(3_000_000);
    await store.releaseStorageUpload('upload-1');

    await waitOutRecount();
    await inflate(store, f.organizationId);
    await store.retainResourceChunks(f.organizationId, [{ id: 'chunk-1', bytes: 1_000_000 }], f.managed.id);
    expect(await totals(store, f.organizationId)).toBe(3_000_000);
    expect((await store.storageLocationUsage(f.managed.id)).retainedBytes).toBe(4_000_000);
  });

  it('hosted: the organization\'s plan quota (entitlements) is decided on the exact totals too', async () => {
    const store = await open({ hosted: true });
    const f = await setup(store);
    const quota = (await store.organizationEntitlements(f.organizationId)).storageQuotaBytes!;
    expect((await store.storageLocationUsage(f.managed.id)).quotaBytes).toBe(quota);
    await f.file('a', 3_000_000);
    await inflate(store, f.organizationId, quota);
    await store.reserveStorageUpload('upload-h', f.organizationId, f.managed.id, 2_000_000, Date.now() + 60_000);
    expect(await totals(store, f.organizationId)).toBe(3_000_000);
    await expect(store.reserveStorageUpload('upload-h2', f.organizationId, f.managed.id, quota, Date.now() + 60_000))
      .rejects.toThrow(`managed upload quota exceeded (${3_000_000 + 2_000_000 + quota} retained or pending bytes, ${quota} byte limit)`);
  });

  it('still refuses what is over on the exact totals, in the same words', async () => {
    const store = await open();
    const f = await setup(store);
    await f.file('a', 9_000_000);
    await inflate(store, f.organizationId);
    await expect(store.reserveStorageUpload('upload-2', f.organizationId, f.managed.id, 2_000_000, Date.now() + 60_000))
      .rejects.toThrow(`managed upload quota exceeded (11000000 retained or pending bytes, ${QUOTA} byte limit)`);
    // The refusal's recount stands: the totals are exact again.
    expect(await totals(store, f.organizationId)).toBe(9_000_000);
    await expect(store.retainResourceChunks(f.organizationId, [{ id: 'chunk-2', bytes: 2_000_000 }], f.managed.id))
      .rejects.toThrow(`managed storage quota exceeded (11000000 bytes requested, ${QUOTA} byte limit)`);
    // Nothing was reserved or retained.
    expect((await store.storageLocationUsage(f.managed.id)).retainedBytes).toBe(9_000_000);
    expect(await store.db.prepare('SELECT 1 FROM storage_upload_reservations WHERE uploadId=?').get('upload-2')).toBeUndefined();
    // Work in progress is counted, never refused, as before.
    await store.reserveStorageUpload('wip', f.organizationId, f.managed.id, 2_000_000, Date.now() + 60_000, { enforceQuota: false });
  });

  it('lets a push to a repository tavya hosts in when it fits the exact total', async () => {
    const store = await open();
    const f = await setup(store);
    await f.file('a', 9_000_000);
    await inflate(store, f.organizationId);
    expect(await store.managedStorageFits(f.organizationId, 1_000_000)).toBe(true);
    expect(await totals(store, f.organizationId)).toBe(9_000_000);
    expect(await store.managedStorageFits(f.organizationId, 2_000_000)).toBe(false);
    expect(await store.managedStorageFits('org_without_storage', 10 ** 15)).toBe(true);
  });

  it('recounts only when the totals say over, and one recount serves a burst of refusals', async () => {
    const store = await open();
    const f = await setup(store);
    await f.file('a', 9_000_000);
    const recounts = countRecounts(store);
    // The fast path: the totals say it fits, nothing is scanned.
    await store.reserveStorageUpload('fits', f.organizationId, f.managed.id, 1_000, Date.now() + 60_000);
    await store.storageLocationUsageForQuota(f.managed.id, (usage) => usage.retainedBytes > QUOTA);
    expect(recounts.n).toBe(0);
    // Truly over, five at once and five more just after: one scan.
    const over = (usage: { retainedBytes: number; quotaBytes?: number }) => usage.retainedBytes + 2_000_000 > usage.quotaBytes!;
    await Promise.all(Array.from({ length: 5 }, () => store.storageLocationUsageForQuota(f.managed.id, over)));
    for (let i = 0; i < 5; i++)
      await expect(store.reserveStorageUpload(`burst-${i}`, f.organizationId, f.managed.id, 2_000_000, Date.now() + 60_000)).rejects.toThrow(/quota exceeded/);
    expect(recounts.n).toBe(1);
    // Later refusals recount again.
    await waitOutRecount();
    await store.storageLocationUsageForQuota(f.managed.id, over);
    expect(recounts.n).toBe(2);
  });

  it('recounts only the organization being refused', async () => {
    const store = await open();
    const f = await setup(store);
    const other = await setup(store);
    await f.file('a', 1_000);
    await other.file('b', 2_000);
    await inflate(store, f.organizationId);
    await inflate(store, other.organizationId, 5);
    await store.storageLocationUsageForQuota(f.managed.id, (usage) => usage.retainedBytes > QUOTA);
    expect(await totals(store, f.organizationId)).toBe(1_000);
    expect(await totals(store, other.organizationId)).toBe(2_005); // the daily repair's, not this refusal's
  });

  it('answers an unknown location or another organization\'s as before, without recounting anyone', async () => {
    const store = await open();
    const f = await setup(store);
    const other = await setup(store);
    await other.file('b', 2_000);
    await inflate(store, other.organizationId);
    const recounts = countRecounts(store);
    await expect(store.storageLocationUsageForQuota('loc_missing', () => true)).rejects.toThrow('storage location not found');
    await expect(store.reserveStorageUpload('x', f.organizationId, other.managed.id, 1, Date.now() + 60_000))
      .rejects.toThrow('storage location does not belong to organization');
    await expect(store.retainResourceChunks(f.organizationId, [{ id: 'c', bytes: 1 }], other.managed.id))
      .rejects.toThrow('storage location does not belong to organization');
    expect(recounts.n).toBe(0);
    expect(await totals(store, other.organizationId)).toBe(2_000 + INFLATION);
    // The meter shows the (stale) totals and refuses outsiders as it did: an unknown organization and an unreadable one alike.
    const outsider = { seeTotal: false, readable: async () => false };
    const unknown = await storageUsageView(store, 'org_missing', outsider).catch((error) => error);
    const unreadable = await storageUsageView(store, other.organizationId, outsider).catch((error) => error);
    for (const error of [unknown, unreadable]) {
      expect(error).toBeInstanceOf(StorageUsageNotFound);
      expect(error.message).toBe('organization not found');
    }
    expect(recounts.n).toBe(0);
  });

  it('does not start the over-quota clock or notify on stale totals', async () => {
    const store = await open();
    const f = await setup(store);
    await f.file('a', 1_000);
    await inflate(store, f.organizationId);
    const notices: StorageNotice[] = [];
    const resources = new ProjectResourceService(store, new WorldRegistry(), new ObjectSnapshotEngine(f.objects, f.broker, f.locations),
      f.broker, undefined, f.locations);
    const service = new ManagedStorageService({ store, resources, objects: f.objects, notify: async (notice) => { notices.push(notice); } });
    expect(await service.enforceQuota(f.organizationId)).toBe(0);
    expect(notices).toEqual([]);
    expect(await store.storageOverQuota(f.organizationId)).toBeUndefined();
    expect(await totals(store, f.organizationId)).toBe(1_000);
    // Truly over: the clock starts, as before.
    await f.file('b', QUOTA);
    expect(await service.enforceQuota(f.organizationId)).toBe(1);
    expect(notices.map((notice) => notice.stage)).toEqual(['over']);
  });
});

/** The resource repository server restic uploads through, on `store`. */
async function repositoryServer(store: Store, f: Awaited<ReturnType<typeof setup>>) {
  const tokens = new RepositoryTokens(f.broker);
  const repositories = new ResourceRepositoryServer({ store, tokens, objects: async () => f.objects });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    if (!url.pathname.startsWith(REPOSITORY_ROUTE)) { res.writeHead(404).end(); return; }
    void repositories.handle(req, res, url.pathname.slice(REPOSITORY_ROUTE.length) + url.search);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${REPOSITORY_ROUTE}`;
  const grant = (access: 'read' | 'append' | 'admin', quota: boolean, repository = f.repository) =>
    tokens.mint({ repository, access, quota, expiresAt: Date.now() + 60_000 });
  const password = await repositoryPassword(f.broker, f.attachment, true);
  const restic = async (access: 'append' | 'admin', quota: boolean, args: string[], cwd?: string) =>
    runHostRestic(['--json', '--no-cache', ...args], { RESTIC_REPOSITORY: `rest:${base}${f.repository}/`, RESTIC_REST_USERNAME: 'tavya',
      RESTIC_REST_PASSWORD: await grant(access, quota), RESTIC_PASSWORD: password }, { cwd });
  /** One data file uploaded as restic does, with a grant that enforces the quota. */
  const put = async (body: Buffer, token?: string, repository = f.repository) => {
    const name = crypto.createHash('sha256').update(body).digest('hex');
    const response = await fetch(`${base}${repository}/data/${name}`, { method: 'POST', body: new Uint8Array(body),
      headers: token === '' ? {} : { authorization: `Basic ${Buffer.from(`tavya:${token ?? await grant('append', true, repository)}`).toString('base64')}` } });
    return { status: response.status, text: await response.text() };
  };
  return { base, grant, restic, put };
}

describe.each(storeBackends)('uploads through the resource repository server ($name)', ({ open }) => {
  it('a restic backup that fits the exact total is accepted though the totals say far over, and they are corrected', async () => {
    const store = await open();
    const f = await setup(store);
    const server = await repositoryServer(store, f);
    expect((await server.restic('admin', false, ['init'])).code).toBe(0);
    const source = path.join(f.dir, 'source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'photo.bin'), crypto.randomBytes(3 * 1024 * 1024));
    await inflate(store, f.organizationId);
    const backup = await server.restic('append', true, ['backup', '--host', 'tavya', '.'], source);
    expect(backup.code, backup.stderr).toBe(0);
    expect(await totals(store, f.organizationId)).toBe(await scanned(store, f.organizationId));
    expect(await totals(store, f.organizationId)).toBeGreaterThan(3 * 1024 * 1024);
    expect(await totals(store, f.organizationId)).toBeLessThan(QUOTA);
  });

  it('refuses an upload over the exact total with 507 and the same message, naming the exact usage', async () => {
    const store = await open();
    const f = await setup(store);
    const server = await repositoryServer(store, f);
    await f.file('a'.repeat(64), QUOTA - 1_000);
    await inflate(store, f.organizationId);
    const refused = await server.put(crypto.randomBytes(2_000));
    expect(refused).toEqual({ status: 507, text: `storage quota exceeded (${QUOTA - 1_000} of ${QUOTA} bytes used)` });
    expect(await totals(store, f.organizationId)).toBe(QUOTA - 1_000);
    // What fits still goes in.
    expect((await server.put(crypto.randomBytes(500))).status).toBe(200);
    // And restic sees the refusal as before (resticFailure names the quota from its 507).
    const source = path.join(f.dir, 'big');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'video.bin'), crypto.randomBytes(2 * 1024 * 1024));
    await server.restic('admin', false, ['init']).catch(() => undefined);
    const over = await server.restic('append', true, ['backup', '--host', 'tavya', '.'], source);
    expect(over.code).not.toBe(0);
    expect(over.stdout + over.stderr).toMatch(/507/);
  });

  it('answers a caller without a grant, or for a repository that does not exist, as before and recounts nothing', async () => {
    const store = await open();
    const f = await setup(store);
    const server = await repositoryServer(store, f);
    await f.file('a'.repeat(64), 1_000);
    await inflate(store, f.organizationId);
    const recounts = countRecounts(store);
    expect(await server.put(crypto.randomBytes(100), '')).toEqual({ status: 401, text: 'unauthorized' });
    expect(await server.put(crypto.randomBytes(100), await server.grant('append', true, 'res-other'))).toEqual({ status: 401, text: 'unauthorized' });
    const missing = repositoryName('att_missing', f.managed.id);
    expect(await server.put(crypto.randomBytes(100), await server.grant('append', true, missing), missing))
      .toEqual({ status: 404, text: 'no such repository' });
    expect(await server.put(crypto.randomBytes(100), await server.grant('read', true))).toEqual({ status: 403, text: 'not allowed' });
    expect(recounts.n).toBe(0);
    expect(await totals(store, f.organizationId)).toBe(1_000 + INFLATION);
  });
});
