import { afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { importBackends, ownDatabase } from './helpers/own-database.js';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { fakeDropbox, fakeGoogleDrive, type FakeProvider } from './helpers/fake-drive-providers.js';
import { organizationScope } from '../src/autonomy/vault-keys.js';
import { ProviderAuthError, ProviderLimited, RateLimiter, sourceProvider } from '../src/integrations/file-import-providers.js';
import { candidateName, connectionProvider, exportedName, googleUnimportable, safeName } from '../src/domain/file-imports.js';
import { importFilesRequest } from '../src/platform/import-files-tool.js';
import {
  FILE_IMPORT_DOWN, FILE_IMPORT_TABLES, claimFileImport, deletePlaceImportRows, releaseFileImportClaim, insertFileImport, nextImportFolder, nextImportItems, planImportItems, recordImportPage, renewFileImportClaim,
  getFileImport, seenImport, setFileImportState, settleImportItems,
} from '../src/store/file-imports.js';
import { Store } from '../src/store/db.js';
import { ConnectionError, ServiceConnections, type ConnectionBackend } from '../src/integrations/service-connections.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Imports from Google Drive and Dropbox (wiki features/project-files §
// Imports): the accounts they read (a person's own app connection, its token
// from the vault, never another person's), the provider clients against fake
// servers, the names rules, the agent tool's requests, and the tables' SQL on
// SQLite and PostgreSQL 16.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const backends = importBackends;
const own = (url: string) => ownDatabase(url, cleanups);

async function until(check: () => Promise<boolean>, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('an import reads a person’s own connected account, through its OAuth token', () => {
  it.each(backends)('uses the Google Drive MCP account’s token from the vault for its owner, and nobody else’s ($name)', async ({ url: shared }) => {
    const url = await own(shared);
    const google = await fakeGoogleDrive((p) => {
      p.folder({ id: 'f-1', name: 'Shared stuff', parent: 'root' });
      p.add({ id: 'x', name: 'x.txt', parent: 'f-1', bytes: Buffer.from('from the vault token') });
      p.sharedDrives.push({ id: 'sd1', name: 'Team drive' });
    });
    cleanups.push(() => google.close());
    const f = await projectFilesFixture(cleanups, { ...(url !== ':memory:' ? { store: url } : {}),
      gateway: { fileImports: { endpoints: { google: google.url }, limits: { pollMs: 50 } } } });
    const org = f.project.organizationId!;
    await f.store.setOrganizationMembership(org, 'alice', 'member');
    await f.store.setOrganizationMembership(org, 'bob', 'member');
    // alice's own Google Drive account (Google's Drive MCP server), signed in: its tokens are in the vault.
    const now = Date.now();
    await f.store.kvSet('service-connection:conn_alice', JSON.stringify({ id: 'conn_alice', organizationId: org, ownerId: 'alice', toolkit: '',
      label: 'Google Drive', projectIds: [f.project.id], status: 'active', createdAt: now, updatedAt: now, revision: 'r1',
      mcp: { type: 'http', url: 'https://drivemcp.googleapis.com/mcp/v1', auth: 'oauth' } }));
    const broker = (f.gateway as any).deps.broker;
    await broker.registerHandle('service-connection-mcp:conn_alice', JSON.stringify({ tokens: { access_token: google.token, token_type: 'Bearer' },
      expiresAt: now + 3_600_000 }), organizationScope(org));
    const alice = (await f.tokens.mintPrincipal('user:alice', capsOf('maintainer') as string[], f.project.id)).token;
    const bob = (await f.tokens.mintPrincipal('user:bob', capsOf('maintainer') as string[], f.project.id)).token;
    const call = async (token: string, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/imports${path}`, { method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    expect((await call(alice, 'GET', '/accounts')).body.accounts).toEqual([{ connectionId: 'conn_alice', provider: 'google-drive', label: 'Google Drive', status: 'active' }]);
    // Shared with the project, it is still alice's: bob may not import from it, nor see it offered.
    expect((await call(bob, 'GET', '/accounts')).body.accounts).toEqual([]);
    expect((await call(bob, 'POST', '', { connection: 'conn_alice', to: 'site/data/raw' })).status).toBe(403);
    // The picker: shared drives first at the top.
    expect((await call(alice, 'GET', '/folders?connection=conn_alice')).body.folders).toEqual([{ id: 'drive:sd1', name: 'Team drive' }, { id: 'f-1', name: 'Shared stuff' }]);
    const started = await call(alice, 'POST', '', { connection: 'conn_alice', source: 'f-1', to: 'site/data/raw' });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await until(async () => (await call(alice, 'GET', `/${started.body.id}`)).body.import.state === 'done');
    expect(Buffer.from(await (await f.get('site/data/raw/Shared stuff/x.txt', alice, true)).arrayBuffer()).toString()).toBe('from the vault token');
    // Every request carried the vault's token; none was ever given to a caller.
    expect(google.log.every((entry) => entry.status !== 401)).toBe(true);
    expect(JSON.stringify((await call(alice, 'GET', '')).body)).not.toContain(google.token);
    // The project's own account: any member who may change the data uses it; one who left the organization no longer does.
    await f.store.kvSet('service-connection:conn_proj', JSON.stringify({ id: 'conn_proj', organizationId: org, ownerProjectId: f.project.id, toolkit: '',
      label: 'Team Drive', projectIds: [f.project.id], status: 'active', createdAt: now, updatedAt: now, revision: 'r1',
      mcp: { type: 'http', url: 'https://drivemcp.googleapis.com/mcp/v1', auth: 'oauth' } }));
    await broker.registerHandle('service-connection-mcp:conn_proj', JSON.stringify({ tokens: { access_token: google.token, token_type: 'Bearer' },
      expiresAt: now + 3_600_000 }), organizationScope(org));
    expect((await call(bob, 'GET', '/accounts')).body.accounts.map((one: any) => one.connectionId)).toEqual(['conn_proj']);
    await f.store.removeOrganizationMembership(org, 'bob');
    expect((await call(bob, 'GET', '/accounts')).body.accounts).toEqual([]);
    expect((await call(bob, 'POST', '', { connection: 'conn_proj', source: 'f-1', to: 'site/data/raw' })).status).toBe(403);
  }, 120_000);
});

describe('the connection service, as an import asks it for a token', () => {
  it('a Composio that never answers is given up after its own timeout (never holding an import’s run)', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'import-token-timeout-'));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    const project = (await store.createProject('Project', {}, org)).id;
    let asked = 0;
    const backend = { catalog: async () => [], authorize: async () => ({ id: 'ca_1', url: 'https://x' }), active: async () => true,
      session: async () => 's', tools: async () => [], execute: async () => ({}), disconnect: async () => {},
      accessToken: () => { asked++; return new Promise<string>(() => {}); } } as ConnectionBackend;
    const service = new ServiceConnections(store, new CredentialBroker(new Vault(path.join(home, 'vault'))), () => backend);
    await service.configure('project-key');
    const now = Date.now();
    await store.kvSet('service-connection:conn_c', JSON.stringify({ id: 'conn_c', organizationId: org, ownerId: 'alice', toolkit: 'googledrive', accountId: 'ca_1',
      label: 'Google Drive', projectIds: [project], status: 'active', createdAt: now, updatedAt: now, revision: 'r1' }));
    service.builtinTokenTimeoutMs = 200;
    const started = Date.now();
    const error = await service.builtinToken(org, 'conn_c', { userId: 'alice', projectId: project }).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(asked).toBe(1);
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({ status: 504, message: 'The connection service did not answer in 0.2 s' });
  }, 30_000);
});

describe('provider clients', () => {
  const client = (provider: FakeProvider, kind: 'google-drive' | 'dropbox', token = async () => provider.token, patienceMs?: number) =>
    sourceProvider({ provider: kind, key: `${kind}:${Math.random()}`, token, limiter: new RateLimiter(),
      endpoints: { google: provider.url, dropboxApi: provider.url, dropboxContent: provider.url }, ...(patienceMs ? { patienceMs } : {}) });

  it('pages through a big Drive folder and exports a large Google document through its export link', async () => {
    const google = await fakeGoogleDrive((p) => {
      for (let i = 0; i < 2_500; i++) p.add({ id: `n${i}`, name: `n-${i}.txt`, parent: 'root', bytes: Buffer.from(String(i)) });
      p.add({ id: 'doc', name: 'Huge report', parent: 'root', mime: 'application/vnd.google-apps.document' });
      p.bigExports.add('doc');
    });
    cleanups.push(() => google.close());
    const drive = client(google, 'google-drive');
    let page: string | undefined, count = 0, pages = 0;
    do { const listed = await drive.list('root', page); count += listed.entries.length; page = listed.next; pages++; } while (page);
    expect(count).toBe(2_501);
    expect(pages).toBe(3);
    const { body } = await drive.download({ id: 'doc', name: 'Huge report.docx', revision: 'v7',
      export: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extension: 'docx' } });
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('EXPORT doc docx');
  }, 60_000);

  it('asks for a fresh token once after a 401, then says to sign in again; waits out 429s, then says it is limited', async () => {
    const dropbox = await fakeDropbox((p) => { p.add({ id: 'id:a', name: 'a.txt', parent: '', bytes: Buffer.from('a') }); });
    cleanups.push(() => dropbox.close());
    const asked: boolean[] = [];
    let current = 'stale';
    const box = client(dropbox, 'dropbox', async (fresh?: boolean) => { asked.push(!!fresh); if (fresh) current = dropbox.token; return current; });
    expect((await box.list('')).entries.map((entry) => entry.name)).toEqual(['a.txt']);
    expect(asked).toEqual([false, true]);
    const refused = client(dropbox, 'dropbox', async () => 'never');
    await expect(refused.list('')).rejects.toBeInstanceOf(ProviderAuthError);
    dropbox.ratePerSecond = 1;
    const impatient = client(dropbox, 'dropbox', async () => dropbox.token, 1_500);
    const results = await Promise.allSettled([impatient.list(''), impatient.list(''), impatient.list(''), impatient.list('')]);
    expect(results.some((result) => result.status === 'rejected' && result.reason instanceof ProviderLimited)).toBe(true);
  }, 60_000);

  it('keeps each account under its rate', async () => {
    let now = 0;
    const limiter = new RateLimiter({ test: { perSecond: 5, burst: 2 } }, () => now);
    const started = Date.now();
    // Time is the limiter's own: two in the burst, then one per 200 ms (real waits, kept short).
    await limiter.take('k', 'test'); await limiter.take('k', 'test');
    const third = limiter.take('k', 'test');
    now += 200;
    await third;
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('names and accounts', () => {
  it('turns provider names into Files names and keeps two of one name apart', () => {
    expect(safeName('Q1/Q2 plans')).toBe('Q1_Q2 plans');
    expect(safeName('..')).toBe('__');
    expect(safeName('  ')).toBe('_');
    expect(safeName('bell\u0007.txt')).toBe('bell.txt');
    expect(Buffer.byteLength(safeName(`${'é'.repeat(300)}.pdf`))).toBeLessThanOrEqual(240);
    expect(safeName(`${'é'.repeat(300)}.pdf`).endsWith('.pdf')).toBe(true);
    expect(candidateName('report.pdf', 1)).toBe('report.pdf');
    expect(candidateName('report.pdf', 2)).toBe('report (2).pdf');
    expect(candidateName('v1.2 final', 3, true)).toBe('v1.2 final (3)');
    expect(exportedName('Plan', 'docx')).toBe('Plan.docx');
    expect(exportedName('Plan.DOCX', 'docx')).toBe('Plan.DOCX');
    expect(googleUnimportable('application/vnd.google-apps.form')).toBe('Google Forms can’t be exported as a file.');
    expect(googleUnimportable('application/vnd.google-apps.document')).toBeUndefined();
    expect(googleUnimportable('image/png')).toBeUndefined();
  });

  it('knows which app connections are Drive or Dropbox accounts', () => {
    expect(connectionProvider({ toolkit: 'googledrive' })).toBe('google-drive');
    expect(connectionProvider({ toolkit: 'dropbox' })).toBe('dropbox');
    expect(connectionProvider({ toolkit: '', mcp: { url: 'https://drivemcp.googleapis.com/mcp/v1' } })).toBe('google-drive');
    expect(connectionProvider({ toolkit: '', mcp: { url: 'https://mcp.dropbox.com/mcp' } })).toBe('dropbox');
    expect(connectionProvider({ toolkit: 'gmail' })).toBeUndefined();
    expect(connectionProvider({ toolkit: '', mcp: { url: 'https://gmailmcp.googleapis.com/mcp/v1' } })).toBeUndefined();
  });

  it('the import_files tool asks the same routes the console does', () => {
    expect(importFilesRequest({ action: 'accounts', projectId: 'p 1' })).toEqual(['GET', '/api/projects/p%201/files/imports/accounts']);
    expect(importFilesRequest({ action: 'folders', projectId: 'p', connection: 'c', folder: 'id:x' })).toEqual(['GET', '/api/projects/p/files/imports/folders?connection=c&folder=id%3Ax']);
    expect(importFilesRequest({ action: 'start', projectId: 'p', connection: 'c', folder: 'f', to: 'Docs' })).toEqual(['POST', '/api/projects/p/files/imports', { connection: 'c', source: 'f', to: 'Docs' }]);
    expect(importFilesRequest({ action: 'cancel', projectId: 'p', import: 'imp_1' })).toEqual(['POST', '/api/projects/p/files/imports/imp_1/cancel', {}]);
    expect(() => importFilesRequest({ action: 'status', projectId: 'p' })).toThrow('status needs import');
  });
});

describe.each(backends)('the imports’ tables ($name)', ({ url }) => {
  it('claims with a lease, records a page once, plans, settles, and remembers what it put where', async () => {
    const store = await Store.create(await own(url));
    cleanups.push(() => store.close());
    await store.db.exec(FILE_IMPORT_TABLES);
    const db = store.db;
    await db.prepare(`INSERT INTO resource_attachments (id, organizationId, projectId, name, driver, target, access, isolation, source, credentialHandles, publish, enabled, createdAt, updatedAt)
      VALUES ('att', 'o', 'p', 'Data', 'restic', '"data"', 'rw', 'shared', '{}', '[]', 'manual', 1, 1, 1)`).run();
    const row = await insertFileImport(db, { id: 'imp_1', organizationId: 'o', projectId: 'p', principal: 'user:alice', actor: 'user:alice', connectionId: 'c',
      provider: 'google-drive', account: 'Drive', sourceId: 'root', sourceName: 'My Drive', destination: 'My Drive', attachmentId: 'att', inside: 'My Drive' }, 1_000);
    expect(row).toMatchObject({ state: 'queued', walking: true, filesFound: 0 });
    const claimed = await claimFileImport(db, 2_000, 60_000);
    expect(claimed?.id).toBe('imp_1');
    // Held: nobody else claims it until the lease lapses.
    expect(await claimFileImport(db, 3_000, 60_000)).toBeUndefined();
    expect(await renewFileImportClaim(db, 'imp_1', claimed!.claimToken!, 90_000)).toBe(true);
    const folder = (await nextImportFolder(db, 'imp_1'))!;
    const page = { items: [{ folder: '', name: 'a.txt', kind: 'file' as const, sourceId: 'a', revision: 'r1', size: 10, mtime: 5 },
      { folder: '', name: 'Form', kind: 'file' as const, sourceId: 'f', revision: 'v1', state: 'failed' as const, error: 'no' }],
    folders: [{ sourceId: 'sub', path: 'Sub' }], next: 'page-2' };
    expect(await recordImportPage(db, 'imp_1', claimed!.claimToken!, folder, page, 4_000)).toBe(true);
    // The same page again (a lease lost and taken back) records nothing twice.
    expect(await recordImportPage(db, 'imp_1', claimed!.claimToken!, folder, page, 4_000)).toBe(true);
    expect(await recordImportPage(db, 'imp_1', 'not-mine', { ...folder, page: 'page-2' }, { items: [], folders: [] }, 4_000)).toBe(false);
    const items = await nextImportItems(db, 'imp_1', 10);
    expect(items.map((item) => item.name)).toEqual(['a.txt']);
    await planImportItems(db, 'imp_1', [{ seq: items[0]!.seq, target: 'My Drive/a.txt', prior: '' }]);
    const planned = (await nextImportItems(db, 'imp_1', 10))[0]!;
    expect(planned).toMatchObject({ state: 'planned', target: 'My Drive/a.txt', prior: '' });
    await settleImportItems(db, row, [{ item: planned, state: 'done', contentId: 'cid' }], 5_000);
    expect(await seenImport(db, 'att', 'My Drive/a.txt')).toEqual({ provider: 'google-drive', sourceId: 'a', revision: 'r1', contentId: 'cid' });
    const after = (await claimFileImport(db, 100_000, 60_000))!;
    expect(after).toMatchObject({ filesFound: 2, filesDone: 1, filesFailed: 1, bytesFound: 10, bytesDone: 10 });
    expect(await setFileImportState(db, 'imp_1', { state: 'done', finishedAt: 6_000 }, 6_000, after.claimToken)).toBe(true);
    // Ended: never claimed again, never changed again.
    expect(await claimFileImport(db, 200_000, 60_000)).toBeUndefined();
    expect(await setFileImportState(db, 'imp_1', { state: 'running' }, 7_000)).toBe(false);
    // A write still in flight when its data resource was deleted brings no rows back.
    await db.prepare(`UPDATE file_import_items SET state = 'planned' WHERE importId = 'imp_1' AND seq = ?`).run(planned.seq);
    await store.deleteResourceAttachment('att');
    expect(await seenImport(db, 'att', 'My Drive/a.txt')).toBeUndefined();
    await settleImportItems(db, row, [{ item: planned, state: 'done', contentId: 'cid2' }], 8_000);
    expect(await seenImport(db, 'att', 'My Drive/a.txt')).toBeUndefined();
  }, 60_000);

  it('takes turns between organizations: one running its most is passed over until one of its runs lets go', async () => {
    const store = await Store.create(await own(url));
    cleanups.push(() => store.close());
    await store.db.exec(FILE_IMPORT_TABLES);
    const db = store.db;
    const add = (id: string, organizationId: string, at: number) => insertFileImport(db, { id, organizationId, projectId: 'p', principal: 'user:alice', connectionId: 'c',
      provider: 'google-drive', account: 'Drive', sourceId: 'root', sourceName: 'My Drive', destination: 'My Drive', attachmentId: 'att', inside: 'My Drive' }, at);
    await add('a1', 'org-a', 1_000); await add('a2', 'org-a', 1_001); await add('b1', 'org-b', 1_002);
    const first = (await claimFileImport(db, 2_000, 60_000, [], 1))!;
    expect(first.id).toBe('a1');
    // org-a runs its one: b1 goes next, though a2 waited longer.
    expect((await claimFileImport(db, 2_000, 60_000, [], 1))!.id).toBe('b1');
    expect(await claimFileImport(db, 2_000, 60_000, [], 1)).toBeUndefined();
    // a1's run let go after its slice (due now, at the back): a2's turn.
    await setFileImportState(db, 'a1', { state: 'running', runAfter: 3_000 }, 3_000, first.claimToken);
    await releaseFileImportClaim(db, 'a1', first.claimToken!);
    expect((await claimFileImport(db, 3_000, 60_000, [], 1))!.id).toBe('a2');
  }, 60_000);

  it('picks organizations in turn, not the oldest import: A queues 3, B queues 1, B runs second', async () => {
    const store = await Store.create(await own(url));
    cleanups.push(() => store.close());
    const db = store.db;
    const add = (id: string, organizationId: string, at: number) => insertFileImport(db, { id, organizationId, projectId: 'p', principal: 'user:alice', connectionId: 'c',
      provider: 'google-drive', account: 'Drive', sourceId: 'root', sourceName: 'My Drive', destination: 'My Drive', attachmentId: 'att', inside: 'My Drive' }, at);
    await add('a1', 'org-a', 1_000); await add('a2', 'org-a', 1_001); await add('a3', 'org-a', 1_002); await add('b1', 'org-b', 1_003);
    const order: string[] = [];
    for (let i = 0; i < 4; i++) order.push((await claimFileImport(db, 2_000 + i, 60_000))!.id);
    expect(order).toEqual(['a1', 'b1', 'a2', 'a3']);
    // a1 lets go after its slice; org-b's last turn (2,001) is older than org-a's (2,003): b's next import goes before a1 again.
    const a1 = (await getFileImport(db, 'a1'))!;
    await add('b2', 'org-b', 1_500);
    await setFileImportState(db, 'a1', { state: 'running', runAfter: 3_000 }, 3_000, a1.claimToken);
    await releaseFileImportClaim(db, 'a1', a1.claimToken!);
    expect((await claimFileImport(db, 3_000, 60_000))!.id).toBe('b2');
    expect((await claimFileImport(db, 3_001, 60_000))!.id).toBe('a1');
    // An organization's finished imports count as its turns too: org-c, whose import just ended, waits behind org-d, whose turn was earlier.
    await add('d1', 'org-d', 900); await add('c1', 'org-c', 950);
    const d1 = (await claimFileImport(db, 3_500, 60_000, ['a1', 'a2', 'a3', 'b1', 'b2', 'c1']))!;
    expect(d1.id).toBe('d1');
    await setFileImportState(db, 'd1', { state: 'running', runAfter: 4_000 }, 4_000, d1.claimToken);
    await releaseFileImportClaim(db, 'd1', d1.claimToken!);
    const c1 = (await claimFileImport(db, 4_000, 60_000, ['a1', 'a2', 'a3', 'b1', 'b2', 'd1']))!;
    expect(c1.id).toBe('c1');
    await setFileImportState(db, 'c1', { state: 'done', finishedAt: 4_100 }, 4_100, c1.claimToken);
    await add('c2', 'org-c', 4_200);
    expect((await claimFileImport(db, 5_000, 60_000, ['a1', 'a2', 'a3', 'b1', 'b2']))!.id).toBe('d1');
  }, 60_000);

  it.skipIf(!url.startsWith('postgres'))('a data resource deleted while an import settles into it: neither order leaves what it put there remembered', async () => {
    const scoped = await own(url);
    const store = await Store.create(scoped);
    cleanups.push(() => store.close());
    const db = store.db;
    const attachment = (id: string) => db.prepare(`INSERT INTO resource_attachments (id, organizationId, projectId, name, driver, target, access, isolation, source, credentialHandles, publish, enabled, createdAt, updatedAt)
      VALUES (?, 'o', 'p', 'Data', 'restic', '"data"', 'rw', 'shared', '{}', '[]', 'manual', 1, 1, 1)`).run(id);
    const planned = async (id: string, attachmentId: string) => {
      const row = await insertFileImport(db, { id, organizationId: 'o', projectId: 'p', principal: 'user:alice', actor: 'user:alice', connectionId: 'c',
        provider: 'google-drive', account: 'Drive', sourceId: 'root', sourceName: 'My Drive', destination: 'My Drive', attachmentId, inside: 'My Drive' }, 1_000);
      const claimed = (await claimFileImport(db, 2_000, 60_000))!;
      await recordImportPage(db, id, claimed.claimToken!, (await nextImportFolder(db, id))!,
        { items: [{ folder: '', name: 'a.txt', kind: 'file', sourceId: 'a', revision: 'r1', size: 1 }], folders: [] }, 3_000);
      const item = (await nextImportItems(db, id, 1))[0]!;
      await planImportItems(db, id, [{ seq: item.seq, target: 'My Drive/a.txt', prior: '' }]);
      await releaseFileImportClaim(db, id, claimed.claimToken!);
      return { row, item: (await nextImportItems(db, id, 1))[0]! };
    };
    const other = new pg.Client({ connectionString: scoped });
    await other.connect();
    cleanups.push(() => other.end());
    const settledYet = (promise: Promise<unknown>) => Promise.race([promise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 400))]);

    // The deletion first: the settling waits for it (FOR KEY SHARE against its row lock), then finds the place gone and remembers nothing.
    await attachment('att-1');
    const one = await planned('imp_1', 'att-1');
    await other.query('BEGIN');
    await other.query(`SELECT 1 FROM resource_attachments WHERE id = 'att-1' FOR UPDATE`);
    await other.query(`DELETE FROM file_import_seen WHERE "attachmentId" = 'att-1'`);
    await other.query(`DELETE FROM resource_attachments WHERE id = 'att-1'`);
    const settling = settleImportItems(db, one.row, [{ item: one.item, state: 'done', contentId: 'cid' }], 4_000);
    expect(await settledYet(settling)).toBe(false);
    await other.query('COMMIT');
    await settling;
    expect(await seenImport(db, 'att-1', 'My Drive/a.txt')).toBeUndefined();
    expect((await getFileImport(db, 'imp_1'))).toMatchObject({ filesDone: 1 });

    // The settling first (held open as it would be): the deletion waits for it, then takes its rows too.
    await attachment('att-2');
    await other.query('BEGIN');
    await other.query(`SELECT 1 FROM resource_attachments WHERE id = 'att-2' FOR KEY SHARE`);
    await other.query(`INSERT INTO file_import_seen ("attachmentId", "pathHash", path, provider, "sourceId", revision, "contentId", at) VALUES ('att-2', 'h', 'My Drive/a.txt', 'google-drive', 'a', 'r1', 'cid', 1)`);
    const deleting = store.deleteResourceAttachment('att-2');
    expect(await settledYet(deleting)).toBe(false);
    await other.query('COMMIT');
    expect(await deleting).toMatchObject({ id: 'att-2' });
    expect(Number((await db.prepare(`SELECT COUNT(*) AS n FROM file_import_seen WHERE attachmentId = 'att-2'`).get() as any).n)).toBe(0);
  }, 60_000);

  it('goes back (FILE_IMPORT_DOWN), and forgets what it put in a data resource deleted', async () => {
    const store = await Store.create(await own(url));
    cleanups.push(() => store.close());
    const db = store.db;
    await db.prepare(`INSERT INTO file_import_seen (attachmentId, pathHash, path, provider, sourceId, revision, contentId, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('att-gone', 'h1', 'a.txt', 'google-drive', 'a', 'r1', 'cid', 1);
    const seen = async () => Number((await db.prepare('SELECT COUNT(*) AS n FROM file_import_seen WHERE attachmentId = ?').get('att-gone') as any).n);
    expect(await seen()).toBe(1);
    await deletePlaceImportRows(db, 'att-gone');
    expect(await seen()).toBe(0);
    await db.exec(FILE_IMPORT_DOWN);
    await expect(db.prepare('SELECT COUNT(*) AS n FROM file_imports').get()).rejects.toThrow();
    await db.exec(FILE_IMPORT_TABLES);
    expect(Number((await db.prepare('SELECT COUNT(*) AS n FROM file_imports').get() as any).n)).toBe(0);
  }, 60_000);
});
