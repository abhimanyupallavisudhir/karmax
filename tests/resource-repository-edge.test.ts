import { afterEach, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store/db.js';
import { DeferredDeleteObjectStore } from '../src/store/deferred-delete.js';
import { StorageLocationService } from '../src/store/storage-locations.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { REPOSITORY_ROUTE, repositoryObjectKey } from '../src/world/resource-repository.js';
import { ObjectReconciler } from '../src/store/object-reconciliation.js';
import { checksumHeader } from '../src/store/objects.js';
import { SYSTEM_JOB_ROOT } from '../src/world/jobs.js';
import { DIRECT_SAVES_METER, EDGE_HOLD_KEY, nextUtcMidnight } from '../src/world/resource-edge.js';
import type { EdgeEnv } from '../src/edge/resource-repository-worker.js';
import { bundleRepositoryEdge } from '../src/ops/repository-edge-deploy.js';
import { serveWorkerd } from './helpers/workerd.js';
import { fakeS3 } from './helpers/fake-s3.js';
import { ensureIdentity, gitOrThrow } from '../src/world/git.js';

const sha256 = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');
/** The rest.connections of every save the world ran as a platform job. */
function savesConnections(root: string): string[] {
  const jobs = path.join(root, SYSTEM_JOB_ROOT);
  return [...new Set(fs.readdirSync(jobs).map((id) => fs.readFileSync(path.join(jobs, id, 'command'), 'utf8'))
    .filter((command) => /\bbackup\b/.test(command)).map((command) => /rest\.connections=(\d+)/.exec(command)?.[1] ?? ''))];
}
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function fixture(options: { verifiesChecksums?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-repository-edge-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
  await gitOrThrow(repo, ['init', '-q', '-b', 'main']); await ensureIdentity(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'data/\n');
  await gitOrThrow(repo, ['add', '-A']); await gitOrThrow(repo, ['commit', '-qm', 'base']);
  const store = await Store.create(':memory:');
  cleanups.push(() => store.close());
  const project = await store.createProject('Edge', { repos: [repo] });
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  // The managed store: an S3 bucket that verifies checksums, as R2 does, unless told not to.
  const s3 = await fakeS3(options);
  cleanups.push(() => s3.close());
  // Wrapped as in production: writes are recorded as pending, deletes go through it (immediately here).
  const objects = new DeferredDeleteObjectStore(s3.client, store, { delayMs: 0 });
  const locations = new StorageLocationService(store, objects, broker);
  const managed = await locations.ensureManaged(project.organizationId!);
  const worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
  let edgeUrl = '';
  let originUrl = '';
  const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(objects, broker, locations), broker,
    undefined, locations, { objects, edge: () => edgeUrl, world: () => originUrl });
  // tavya's public route, counting the bytes uploaded to it (locks are a few hundred).
  // `beforeRead`: awaited before each read is answered.
  const origin = { uploadBytes: 0, beforeRead: undefined as undefined | ((pathname: string) => Promise<void>) };
  originUrl = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (!url.pathname.startsWith(REPOSITORY_ROUTE)) { res.writeHead(404).end(); return; }
    if (req.method === 'POST' && !req.headers['x-tavya-edge']) origin.uploadBytes += Number(req.headers['content-length'] ?? 0);
    void (async () => {
      if (req.method === 'GET') await origin.beforeRead?.(url.pathname);
      await resources.repositoryServer.handle(req, res, url.pathname.slice(REPOSITORY_ROUTE.length) + url.search);
    })();
  });
  // The Worker, knowing only tavya's URL, bundled as deployed and served by
  // workerd, Cloudflare's own runtime: what it does to a request's body and
  // headers (a length, a stream, a redirect) is workerd's, not Node's.
  const env: EdgeEnv = { ORIGIN: originUrl };
  const worker = await serveWorkerd({ modules: [{ name: 'worker.js', esModule: await bundleRepositoryEdge() }], bindings: { ORIGIN: originUrl } });
  cleanups.push(() => worker.close());
  // What reaches the edge: every request Cloudflare would count against the account's daily allowance.
  // `refuseFromUpload`: from that upload on, every request is answered as
  // Cloudflare answers a Workers Free account over its daily limit (error 1027).
  const edge = { requests: [] as Array<{ method: string; path: string }>, uploads: 0, refuseFromUpload: Infinity,
    refusal: { status: 429, body: 'error code: 1027' } };
  edgeUrl = await listen((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    edge.requests.push({ method: req.method ?? 'GET', path: pathname });
    if (req.method === 'POST' && /\/(data|index|snapshots)\/[0-9a-f]{64}$/.test(pathname)) edge.uploads++;
    if (edge.uploads >= edge.refuseFromUpload) {
      req.resume();
      res.writeHead(edge.refusal.status, { 'content-type': 'text/plain; charset=UTF-8' }).end(edge.refusal.body);
      return;
    }
    const forward = http.request(new URL(req.url ?? '/', worker.url), { method: req.method, headers: { ...req.headers, host: new URL(worker.url).host } },
      (answer) => { res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res); });
    forward.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(forward);
  });
  const attachment = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
    name: 'Data', driver: 'volume@1', target: { kind: 'path', path: 'data' }, access: 'write', isolation: 'fork', source: {},
    credentialHandles: [], storageLocationId: managed.id, publish: 'review' });
  /** A world that says it is a remote sandbox, running here: restic runs in it as a job and talks to the edge. */
  const sandbox = async () => {
    const task = await store.createTask({ projectId: project.id, title: 'Edge', workflow: 'software-dev', workflowVersion: '1.26.0',
      params: { prompt: 'edge' } });
    const world = await worlds.create('worktree', { taskId: task.id, repo, base: 'main' });
    cleanups.push(() => world.destroy());
    world.handle = { ...world.handle, kind: 'e2b' };
    vi.spyOn(worlds, 'open').mockResolvedValue(world);
    return { task, world };
  };
  return { dir, store, project, managed, objects, s3, resources, attachment, sandbox, origin, edge, edgeUrl, originUrl, env };
}

it('saves from a world straight into the store through the edge, its bytes never passing through tavya, and restores', async () => {
  const f = await fixture();
  const corpus = [{ path: 'big.bin', data: crypto.randomBytes(6 * 1024 * 1024) },
    ...Array.from({ length: 30 }, (_, i) => ({ path: `pages/${i}.txt`, data: crypto.randomBytes(2000) }))];
  const first = await f.resources.importFiles(f.attachment.id, corpus);
  const { task, world } = await f.sandbox();
  world.handle = await f.resources.materialize(f.project.id, task.id, world, 1);
  world.handle = (await f.store.registerWorld(world.handle, f.project.id)) as typeof world.handle;
  expect(sha256(fs.readFileSync(path.join(world.handle.root, 'data/big.bin')))).toBe(sha256(corpus[0]!.data));

  const changed = crypto.randomBytes(3 * 1024 * 1024);
  fs.writeFileSync(path.join(world.handle.root, 'data/big.bin'), changed);
  const before = { origin: f.origin.uploadBytes, direct: f.s3.counters.presignedBytes };
  const promoted = await f.resources.promote(task.id, f.attachment.id);
  expect(promoted.revision).toMatchObject({ engine: 'restic@1', parentRevisionId: first.id });
  // The new data went from the edge into the store, through URLs bound to its content; tavya received none of it.
  expect(f.s3.counters.presignedBytes - before.direct).toBeGreaterThan(changed.length);
  expect(f.origin.uploadBytes - before.origin).toBeLessThan(4096); // its locks
  // With more connections than the relay allows: each upload waits on tavya twice.
  expect(savesConnections(world.handle.root)).toEqual(['32']);
  // Recorded by tavya (listing, quota) and readable through the edge (redirects to the store).
  const verified = await f.resources.verifyRevision(f.project.id, f.attachment.id, promoted.revision.id, 0, 1000);
  expect(verified.status).toBe('complete');
  expect(verified.files.find((file) => file.path === 'big.bin')?.sha256).toBe(sha256(changed));
});

it('restores and reads without the edge: only saves, which upload, go through it', async () => {
  // Workers Free allows 100,000 requests a day; one restore of pramana's raw_data (8,909 packs) made ~8.8k (2026-12-14).
  const f = await fixture();
  const corpus = Array.from({ length: 40 }, (_, i) => ({ path: `pages/${i}.bin`, data: crypto.randomBytes(200 * 1024) }));
  await f.resources.importFiles(f.attachment.id, corpus);
  const { task, world } = await f.sandbox();
  world.handle = await f.resources.materialize(f.project.id, task.id, world, 1);
  world.handle = (await f.store.registerWorld(world.handle, f.project.id)) as typeof world.handle;
  expect(sha256(fs.readFileSync(path.join(world.handle.root, 'data/pages/7.bin')))).toBe(sha256(corpus[7]!.data));
  // World setup's restore (and the restic binary it fetched) never touched the edge.
  expect(f.edge.requests).toEqual([]);
  // An agent's own reads (tavya-data) are given tavya's URL too.
  const repository = await f.resources.restic.current(f.attachment);
  const reader = await f.resources.restic.worldReader(world, repository);
  expect(reader.env.RESTIC_REPOSITORY).toBe(`rest:${f.originUrl}${REPOSITORY_ROUTE}${repository.name}/`);
  // A laptop's read grant names tavya; its append grant the edge.
  const read = await f.resources.workspaceGrant(f.attachment.id, { access: 'read', publicUrl: f.originUrl });
  expect(read.env.RESTIC_REPOSITORY?.startsWith(`rest:${f.originUrl}/`)).toBe(true);
  const append = await f.resources.workspaceGrant(f.attachment.id, { access: 'append', publicUrl: f.originUrl });
  expect(append.env.RESTIC_REPOSITORY?.startsWith(`rest:${f.edgeUrl}/`)).toBe(true);

  // A save goes through the edge: its uploads, plus the few reads restic makes to open the repository.
  fs.writeFileSync(path.join(world.handle.root, 'data/pages/7.bin'), crypto.randomBytes(200 * 1024));
  await f.resources.promote(task.id, f.attachment.id);
  const uploads = f.edge.requests.filter((request) => request.method === 'POST' && /\/(data|index|snapshots)\//.test(request.path));
  expect(uploads.length).toBeGreaterThan(0);
  // Proportional to what changed (one file of 40), not to the repository: a handful of requests per restic run.
  expect(f.edge.requests.length).toBeLessThan(80);
});

it('lets the edge store only what tavya allows, and only what matches its name', async () => {
  const f = await fixture();
  await f.resources.importFiles(f.attachment.id, [{ path: 'a.txt', data: Buffer.from('a') }]);
  const repository = await f.resources.restic.current(f.attachment);
  const tokens = (f.resources.restic as any).deps.tokens;
  const grant = async (access: string, repo = repository.name) => `Basic ${Buffer.from(`tavya:${await tokens.mint({ repository: repo,
    access, quota: false, expiresAt: Date.now() + 60_000 })}`).toString('base64')}`;
  const body = crypto.randomBytes(1000);
  const name = sha256(body);
  const post = async (file: string, authorization: string, data: Buffer) => fetch(`${f.edgeUrl}${REPOSITORY_ROUTE}${repository.name}/${file}`,
    { method: 'POST', headers: { authorization, 'content-length': String(data.length) }, body: new Uint8Array(data) });
  expect((await post(`data/${name}`, await grant('append', 'resource_other@storage-managed-x'), body)).status).toBe(401);
  expect((await post(`data/${name}`, await grant('read'), body)).status).toBe(403);
  // Content that does not hash to its name is refused by the store and never recorded.
  expect((await post(`data/${'0'.repeat(64)}`, await grant('append'), body)).status).toBe(400);
  expect(await f.store.repositoryFile(repository.name, 'data', '0'.repeat(64))).toBeUndefined();
  expect((await post(`data/${name}`, await grant('append'), body)).status).toBe(200);
  expect(await f.store.repositoryFile(repository.name, 'data', name)).toEqual({ bytes: 1000 });
  expect((await post(`data/${name}`, await grant('append'), body)).status).toBe(200); // a retried upload
  // Deleting is tavya's to refuse: the edge passes it on.
  const remove = await fetch(`${f.edgeUrl}${REPOSITORY_ROUTE}${repository.name}/data/${name}`,
    { method: 'DELETE', headers: { authorization: await grant('append') } });
  expect(remove.status).toBe(403);
  // tavya records a file only once the store holds exactly what was announced.
  const fake = await fetch(`${f.originUrl}${REPOSITORY_ROUTE}${repository.name}/data/${'1'.repeat(64)}`, { method: 'POST',
    headers: { authorization: await grant('append'), 'x-tavya-edge': 'stored', 'x-tavya-length': '10' } });
  expect(fake.status).toBe(409);
  expect(await f.store.repositoryFile(repository.name, 'data', '1'.repeat(64))).toBeUndefined();
});

it('refuses an upload over the storage quota before any byte is stored', async () => {
  const f = await fixture();
  await f.resources.importFiles(f.attachment.id, [{ path: 'a.txt', data: Buffer.from('a') }]);
  await f.store.saveStorageLocation({ ...f.managed, quotaBytes: 1 });
  const repository = await f.resources.restic.current(f.attachment);
  const token = await (f.resources.restic as any).deps.tokens.mint({ repository: repository.name, access: 'append', quota: true,
    expiresAt: Date.now() + 60_000 });
  const body = crypto.randomBytes(1000);
  const before = f.s3.counters.presignedBytes;
  const response = await fetch(`${f.edgeUrl}${REPOSITORY_ROUTE}${repository.name}/data/${sha256(body)}`,
    { method: 'POST', headers: { authorization: `Basic ${Buffer.from(`tavya:${token}`).toString('base64')}`, 'content-length': '1000' },
      body: new Uint8Array(body) });
  expect(response.status).toBe(507);
  expect(f.s3.counters.presignedBytes).toBe(before);
});

it('keeps a file written again through the edge while its earlier delete was pending', async () => {
  const f = await fixture();
  await f.resources.importFiles(f.attachment.id, [{ path: 'a.txt', data: Buffer.from('a') }]);
  const repository = await f.resources.restic.current(f.attachment);
  const token = await (f.resources.restic as any).deps.tokens.mint({ repository: repository.name, access: 'append', quota: false,
    expiresAt: Date.now() + 60_000 });
  const body = crypto.randomBytes(1000);
  const key = `resource-repositories/${repository.name.replace('@', '/')}/data/${sha256(body)}`;
  // Pruned earlier and due for purging, then saved again by a world.
  await f.store.recordObjectTombstone(key, Date.now() - 2, Date.now() - 1);
  const response = await fetch(`${f.edgeUrl}${REPOSITORY_ROUTE}${repository.name}/data/${sha256(body)}`, { method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`tavya:${token}`).toString('base64')}`, 'content-length': '1000' },
    body: new Uint8Array(body) });
  expect(response.status).toBe(200);
  expect(await new DeferredDeleteObjectStore(f.objects, f.store, { delayMs: 1 }).purgeDue()).toEqual({ purged: 0, failed: 0 });
  expect(await f.objects.head!(key)).toMatchObject({ bytes: 1000 });
});

it('sends uploads through tavya for a store that does not verify checksums', async () => {
  // Some S3-compatible stores ignore the checksum header: a URL could then store anything under a name.
  const f = await fixture({ verifiesChecksums: false });
  await f.resources.importFiles(f.attachment.id, [{ path: 'seed.txt', data: Buffer.from('seed') }]);
  const { world } = await f.sandbox();
  fs.mkdirSync(path.join(world.handle.root, 'data'), { recursive: true });
  const data = crypto.randomBytes(2 * 1024 * 1024);
  fs.writeFileSync(path.join(world.handle.root, 'data/big.bin'), data);
  const repository = await f.resources.restic.current(f.attachment);
  const saved = await f.resources.restic.backup({ world, path: path.join(world.handle.root, 'data') }, repository, { key: 'relay', quota: false });
  expect(saved.files).toBe(1);
  expect(f.s3.counters.presignedBytes).toBe(0);
  expect(f.origin.uploadBytes).toBeGreaterThan(data.length);
  expect(savesConnections(world.handle.root)).toEqual(['8']);
  // The edge is not trusted with such a store even when asked directly.
  const token = await (f.resources.restic as any).deps.tokens.mint({ repository: repository.name, access: 'append', quota: false,
    expiresAt: Date.now() + 60_000 });
  const intent = await fetch(`${f.originUrl}${REPOSITORY_ROUTE}${repository.name}/data/${sha256(data)}`, { method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`tavya:${token}`).toString('base64')}`, 'x-tavya-edge': 'intent', 'x-tavya-length': '1' } });
  expect(intent.status).toBe(409);
  expect(intent.headers.get('x-tavya-upload-url')).toBeNull();
});

it('records an edge upload as pending until it is stored, and deletes one never stored after its grace period', async () => {
  const f = await fixture();
  await f.resources.importFiles(f.attachment.id, [{ path: 'a.txt', data: Buffer.from('a') }]);
  // Every file of that save was recorded, and its pending write settled with it.
  expect((await f.store.pendingObjectWrites(Number.MAX_SAFE_INTEGER, 100)).filter((write) => write.key.startsWith('resource-repositories/')))
    .toEqual([]);
  const repository = await f.resources.restic.current(f.attachment);
  const token = await (f.resources.restic as any).deps.tokens.mint({ repository: repository.name, access: 'append', quota: false,
    expiresAt: Date.now() + 60_000 });
  const authorization = `Basic ${Buffer.from(`tavya:${token}`).toString('base64')}`;
  // The Worker asks, gets a URL and stores the pack, then its `stored` call is lost (the sandbox died).
  const lost = crypto.randomBytes(1000);
  const intent = await fetch(`${f.originUrl}${REPOSITORY_ROUTE}${repository.name}/data/${sha256(lost)}`, { method: 'POST',
    headers: { authorization, 'x-tavya-edge': 'intent', 'x-tavya-length': '1000' } });
  expect(intent.status).toBe(202);
  const key = repositoryObjectKey(repository.name, 'data', sha256(lost));
  expect(await f.store.pendingObjectWrite(key)).toBeDefined();
  const put = await fetch(intent.headers.get('x-tavya-upload-url')!, { method: 'PUT', headers: checksumHeader(sha256(lost)),
    body: new Uint8Array(lost) });
  expect(put.status).toBe(200);
  expect(await f.objects.head!(key)).toMatchObject({ bytes: 1000 });
  // A complete upload through the edge leaves nothing pending.
  const kept = crypto.randomBytes(1000);
  const stored = await fetch(`${f.edgeUrl}${REPOSITORY_ROUTE}${repository.name}/data/${sha256(kept)}`,
    { method: 'POST', headers: { authorization, 'content-length': '1000' }, body: new Uint8Array(kept) });
  expect(stored.status).toBe(200);
  const keptKey = repositoryObjectKey(repository.name, 'data', sha256(kept));
  expect(await f.store.pendingObjectWrite(keptKey)).toBeUndefined();

  const reconciler = new ObjectReconciler({ store: f.store, objects: f.objects, now: () => Date.now() + 24 * 3_600_000 + 1 });
  // Pending: the lost pack, and the probe that checked the store verifies checksums (its wrong body was refused).
  expect((await f.store.pendingObjectWrites(Number.MAX_SAFE_INTEGER, 100)).map((write) => write.key.replace(/^(\.karmax-connection-test\/).*/, '$1…')).sort())
    .toEqual(['.karmax-connection-test/…', key]);
  expect(await reconciler.resolvePendingWrites()).toMatchObject({ abandoned: 2 });
  expect(await f.objects.head!(key)).toBeUndefined();
  expect(await f.objects.head!(keptKey)).toMatchObject({ bytes: 1000 });
  expect(await f.store.repositoryFile(repository.name, 'data', sha256(kept))).toEqual({ bytes: 1000 });
});


it('gives a read grant nothing more over tavya’s own URL than over the edge, and laptops and tavya-data still read with it', async () => {
  const f = await fixture();
  const corpus = [{ path: 'a.txt', data: crypto.randomBytes(5000) }, { path: 'b/c.txt', data: crypto.randomBytes(300) }];
  await f.resources.importFiles(f.attachment.id, corpus);
  const repository = await f.resources.restic.current(f.attachment);
  const read = await f.resources.workspaceGrant(f.attachment.id, { access: 'read', publicUrl: f.originUrl });
  const authorization = `Basic ${Buffer.from(`tavya:${read.env.RESTIC_REST_PASSWORD}`).toString('base64')}`;
  const body = crypto.randomBytes(100);
  const at = (file: string) => `${f.originUrl}${REPOSITORY_ROUTE}${repository.name}/${file}`;
  const files = await f.store.listRepositoryFiles(repository.name, 'data');
  // No upload of any kind, edge steps included, and no delete.
  for (const file of [`data/${sha256(body)}`, `index/${sha256(body)}`, `snapshots/${sha256(body)}`, `locks/${sha256(body)}`, 'config', `keys/${sha256(body)}`])
    expect((await fetch(at(file), { method: 'POST', headers: { authorization, 'content-length': '100' }, body: new Uint8Array(body) })).status).toBe(403);
  for (const step of ['intent', 'stored'])
    expect((await fetch(at(`data/${sha256(body)}`), { method: 'POST', headers: { authorization, 'x-tavya-edge': step, 'x-tavya-length': '100' } })).status).toBe(403);
  expect((await fetch(at(`data/${files[0]!.name}`), { method: 'DELETE', headers: { authorization } })).status).toBe(403);
  expect((await fetch(at(`snapshots/${read.snapshot}`), { method: 'DELETE', headers: { authorization } })).status).toBe(403);
  expect(await f.store.listRepositoryFiles(repository.name, 'data')).toEqual(files);
  // A laptop (`tavya` CLI) restores with its read grant from tavya's public URL, as before.
  const { runHostRestic } = await import('../src/world/restic.js');
  const target = path.join(f.dir, 'laptop');
  const pulled = await runHostRestic(['--no-cache', 'restore', read.snapshot!, '--target', target, '--no-lock'], read.env);
  expect(pulled.code).toBe(0);
  for (const file of corpus) expect(sha256(fs.readFileSync(path.join(target, file.path)))).toBe(sha256(file.data));
  // tavya-data's grant in a world names tavya's URL and lists the version with it.
  const { world } = await f.sandbox();
  const reader = await f.resources.restic.worldReader(world, repository);
  expect(reader.env.RESTIC_REPOSITORY).toBe(`rest:${f.originUrl}${REPOSITORY_ROUTE}${repository.name}/`);
  const listed = await runHostRestic(['--no-cache', 'ls', '--json', '--no-lock', read.snapshot!], reader.env);
  expect(listed.code).toBe(0);
  expect(listed.stdout).toContain('"path":"/b/c.txt"');
  expect(f.edge.requests).toEqual([]);
});

it('finishes a save straight through tavya when the edge reaches its daily limit mid-save, and holds saves there until midnight UTC', async () => {
  const f = await fixture();
  await f.resources.importFiles(f.attachment.id, [{ path: 'seed.txt', data: Buffer.from('seed') }]);
  const { world } = await f.sandbox();
  const data = path.join(world.handle.root, 'data');
  fs.mkdirSync(data, { recursive: true });
  const files = Array.from({ length: 5 }, (_, i) => ({ name: `${i}.bin`, data: crypto.randomBytes(12 * 1024 * 1024) }));
  for (const file of files) fs.writeFileSync(path.join(data, file.name), file.data);
  const repository = await f.resources.restic.current(f.attachment);
  const logged: string[] = [];
  vi.spyOn(console, 'warn').mockImplementation((line: unknown) => { logged.push(String(line)); });
  // Cloudflare starts refusing every request with its second upload: the account crossed 100,000 today.
  f.edge.refuseFromUpload = f.edge.uploads + 2;
  const before = f.origin.uploadBytes;
  const began = Date.now();
  const saved = await f.resources.restic.backup({ world, path: data }, repository, { key: 'limit', quota: false });
  const seconds = (Date.now() - began) / 1000;
  fs.writeFileSync(path.join(os.tmpdir(), 'edge-limit-stall.json'), JSON.stringify({ seconds }));
  expect(saved.files).toBe(5);
  // Stopped at restic's first retry, not after restic gave up (it retries for many minutes).
  expect(seconds).toBeLessThan(120);
  // The rest went through tavya's relay, with the relay's connections.
  expect(f.origin.uploadBytes - before).toBeGreaterThan(12 * 1024 * 1024);
  expect(savesConnections(world.handle.root)).toEqual(expect.arrayContaining(['32', '8']));
  // Held until 00:00 UTC, logged with its reason and end, and counted for Service limits.
  const hold = JSON.parse((await f.store.kvGet(EDGE_HOLD_KEY))!);
  expect(hold).toMatchObject({ dailyLimit: true, until: nextUtcMidnight(Date.now()) });
  expect(hold.reason).toContain('1027');
  expect(logged.some((line) => line.includes('saves go straight to tavya until') && line.includes(new Date(hold.until).toISOString())
    && line.includes('daily request limit'))).toBe(true);
  expect(await f.store.serviceUsageSince(DIRECT_SAVES_METER, new Date().toISOString().slice(0, 10))).toBe(1);
  // Every file is in the version, byte for byte.
  const target = path.join(f.dir, 'check');
  await f.resources.restic.restoreOnHost(repository, saved.snapshot, target);
  for (const file of files) expect(sha256(fs.readFileSync(path.join(target, file.name)))).toBe(sha256(file.data));
  // The next save skips the edge altogether while the hold stands.
  const asked = f.edge.requests.length;
  fs.writeFileSync(path.join(data, 'more.bin'), crypto.randomBytes(1024 * 1024));
  await f.resources.restic.backup({ world, path: data }, repository, { key: 'after', quota: false, parent: saved.snapshot });
  expect(f.edge.requests.length).toBe(asked);
  expect(await f.store.serviceUsageSince(DIRECT_SAVES_METER, new Date().toISOString().slice(0, 10))).toBe(2);
  // So does a laptop's append grant.
  const grant = await f.resources.workspaceGrant(f.attachment.id, { access: 'append', publicUrl: f.originUrl });
  expect(grant.env.RESTIC_REPOSITORY?.startsWith(`rest:${f.originUrl}/`)).toBe(true);
}, 300_000);

it('holds saves to tavya for 5 minutes only when the edge fails for another reason', async () => {
  const f = await fixture();
  await f.resources.importFiles(f.attachment.id, [{ path: 'seed.txt', data: Buffer.from('seed') }]);
  const { world } = await f.sandbox();
  const data = path.join(world.handle.root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'a.bin'), crypto.randomBytes(2 * 1024 * 1024));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  f.edge.refusal = { status: 502, body: 'bad gateway' };
  f.edge.refuseFromUpload = f.edge.uploads;
  const began = Date.now();
  const saved = await f.resources.restic.backup({ world, path: data }, (await f.resources.restic.current(f.attachment)), { key: 'down', quota: false });
  expect(saved.files).toBe(1);
  const hold = JSON.parse((await f.store.kvGet(EDGE_HOLD_KEY))!);
  expect(hold.dailyLimit).toBe(false);
  expect(hold.until - began).toBeGreaterThanOrEqual(5 * 60_000);
  expect(hold.until - Date.now()).toBeLessThanOrEqual(5 * 60_000);
  // Once it has passed, saves go through the edge again.
  await f.store.kvSet(EDGE_HOLD_KEY, JSON.stringify({ ...hold, until: Date.now() - 1 }));
  f.edge.refuseFromUpload = Infinity;
  expect(await f.resources.edgeRoute!.forSaves()).toBe(f.edgeUrl);
}, 300_000);

it('resumes a restore that stopped partway in place, ending byte-identical to a clean one, a half-written file included', async () => {
  const f = await fixture();
  const corpus = [{ path: 'big.bin', data: crypto.randomBytes(64 * 1024 * 1024) },
    ...Array.from({ length: 12 }, (_, i) => ({ path: `pages/${i}.txt`, data: crypto.randomBytes(3000) }))];
  await f.resources.importFiles(f.attachment.id, corpus);
  // restic reads the tree pack first, then the content packs. It is let read one of big.bin's (the only
  // packs over 4 MiB); the others are held until part of big.bin is on disk, and then restic is killed
  // mid-write, as the OOM killer or a crash would (restic itself never leaves a file it failed to read half-written).
  const repository = await f.resources.restic.current(f.attachment);
  const sizes = new Map((await f.store.listRepositoryFiles(repository.name, 'data')).map((file) => [file.name, file.bytes]));
  const seen = new Set<string>();
  let first = true;
  let bigLet = false;
  let killed: Promise<string> | undefined;
  let root = '';
  const big = () => path.join(root, 'data/big.bin');
  const { execFileSync } = await import('node:child_process');
  f.origin.beforeRead = async (pathname) => {
    const name = /\/data\/([0-9a-f]{64})$/.exec(pathname)?.[1];
    if (!name || seen.has(name)) return;
    seen.add(name);
    if (first) { first = false; return; }
    if (!bigLet && (sizes.get(name) ?? 0) > 4 * 1024 * 1024) { bigLet = true; return; }
    await (killed ??= (async () => {
      for (let i = 0; i < 400 && !(fs.existsSync(big()) && fs.statSync(big()).size > 0); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      const half = fs.existsSync(big()) ? sha256(fs.readFileSync(big())) : 'missing';
      const target = `--target ${path.join(root, 'data')}`;
      for (const line of execFileSync('ps', ['-eo', 'pid=,args=']).toString().split('\n'))
        if (/restic.* restore /.test(line) && line.includes(target)) process.kill(Number(line.trim().split(/\s+/)[0]), 'SIGKILL');
      return half;
    })());
  };
  const resumed = await f.sandbox();
  root = resumed.world.handle.root;
  resumed.world.handle = await f.resources.materialize(f.project.id, resumed.task.id, resumed.world, 1);
  const half = await killed;
  expect(half).toBeDefined();
  expect(half).not.toBe('missing');
  expect(half).not.toBe(sha256(corpus[0]!.data));
  // The cause is kept on the task, though the resume succeeded.
  const warnings = await f.store.eventsOfType(resumed.task.id, 'world.warning');
  expect(warnings.map((event) => String((event.payload as { warning: string }).warning)))
    .toEqual([expect.stringMatching(/^Restoring Data stopped partway; it was resumed in place\. restoring the resource failed \(restic exit 137\): .*Killed/)]);
  // A clean restore of the same version, for comparison.
  f.origin.beforeRead = undefined;
  const clean = await f.sandbox();
  clean.world.handle = await f.resources.materialize(f.project.id, clean.task.id, clean.world, 1);
  const tree = (dir: string) => {
    const out: Record<string, string> = {};
    const walk = (at: string) => { for (const entry of fs.readdirSync(path.join(dir, at), { withFileTypes: true })) {
      const rel = path.join(at, entry.name);
      if (entry.isDirectory()) walk(rel); else out[rel] = `${(fs.statSync(path.join(dir, rel)).mode & 0o777).toString(8)} ${sha256(fs.readFileSync(path.join(dir, rel)))}`;
    } };
    walk('');
    return out;
  };
  const resumedTree = tree(path.join(resumed.world.handle.root, 'data'));
  expect(resumedTree).toEqual(tree(path.join(clean.world.handle.root, 'data')));
  expect(resumedTree['big.bin']).toContain(sha256(corpus[0]!.data));
  expect(Object.keys(resumedTree)).toHaveLength(13);
}, 300_000);
