import { afterEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { hostResticBinary } from '../src/world/restic.js';
import { forgetReads, storedRef } from '../src/world/restic-engine.js';
import type { FileActivityInput, ResourceRevision } from '../src/domain/types.js';
import { checkRepositoryUsage } from '../src/store/repository-usage.js';
import { projectActivity } from '../src/store/file-activity.js';
import { writeBudget } from '../src/world/restic-native/index.js';
import { parseServerTiming } from '../src/util/phases.js';

// Files' data edits written natively (wiki planned/files-drive D1, B1): one
// new version per batch (or per burst of batches), made from the change
// alone (no restore, no restic process, no size limit), recorded with the
// file changes it made in the revision's own transaction; the same answers
// as the whole-restore path the escape hatch (KARMAX_RESTIC_NATIVE=0) keeps.
// Real gateway, real repository server, real restic-made versions.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(options: { store?: string } = {}) {
  const f = await projectFilesFixture(cleanups, options);
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const post = (route: string, body: string | Buffer, type = 'application/json') =>
    fetch(`${f.server.url}/api/projects/${f.project.id}/files/${route}`,
      { method: 'POST', headers: { authorization: `Bearer ${maintainer}`, 'content-type': type }, body: body as string });
  const change = async (changes: unknown[]) => {
    const response = await post('changes', JSON.stringify({ changes }));
    return { status: response.status, body: await response.json() as any };
  };
  const upload = async (bytes: Buffer | string) => (await (await post('uploads', bytes, 'application/octet-stream')).json() as any).upload as string;
  const read = async (file: string) => (await f.get(file, maintainer, true)).text();
  const list = async (folder: string) => ((await (await f.get(folder, maintainer)).json()).entries ?? []).map((entry: any) => entry.name);
  const current = async () => (await f.store.getResourceRevision((await f.store.getResourceAttachment(f.data.id))!.currentRevisionId!))!;
  /** The revisions' activity as the store's hook receives it (in the revision's transaction); it still writes B2's rows. */
  const activity: Array<{ revision: ResourceRevision; previous: string | undefined; activity: FileActivityInput }> = [];
  const record = (f.store as any).recordFileActivity.bind(f.store) as (...args: unknown[]) => Promise<void>;
  const hook = vi.spyOn(f.store as any, 'recordFileActivity').mockImplementation(async (...args: unknown[]) => {
    activity.push({ revision: args[0] as ResourceRevision, previous: args[1] as string | undefined, activity: args[2] as FileActivityInput });
    return record(...args);
  });
  cleanups.push(() => hook.mockRestore());
  /** The file activity log's rows for this data, oldest first. */
  const rows = async () => (await projectActivity(f.store.db, f.project.id, { place: f.data.id, limit: 500 })).rows.reverse();
  return { ...f, maintainer, change, upload, read, list, current, activity, rows };
}

/** restic processes this process starts from now on, by command. */
function countResticRuns(): () => string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restic-count-'));
  const log = path.join(dir, 'runs');
  const wrapper = path.join(dir, 'restic');
  fs.writeFileSync(wrapper, `#!/bin/sh\necho "$*" >> '${log}'\nexec '${hostResticBinary()}' "$@"\n`, { mode: 0o755 });
  const previous = process.env.KARMAX_RESTIC;
  process.env.KARMAX_RESTIC = wrapper;
  cleanups.push(() => { if (previous === undefined) delete process.env.KARMAX_RESTIC; else process.env.KARMAX_RESTIC = previous; fs.rmSync(dir, { recursive: true, force: true }); });
  const commands = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])
    .map((line) => line.split(' ').find((word) => !word.startsWith('-')) ?? '');
  const before = commands().length;
  return () => commands().slice(before);
}

/** Every insert into the file activity log fails from now until mockRestore. */
function failActivityInserts(db: { prepare(sql: string): unknown }) {
  const prepare = db.prepare.bind(db);
  return vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    if (/INSERT INTO file_activity/.test(sql)) throw new Error('file_activity is unwritable');
    return prepare(sql) as never;
  });
}

function escapeHatch(value: '0' | '1') {
  const previous = process.env.KARMAX_RESTIC_NATIVE;
  process.env.KARMAX_RESTIC_NATIVE = value;
  forgetReads();
  cleanups.push(() => { if (previous === undefined) delete process.env.KARMAX_RESTIC_NATIVE; else process.env.KARMAX_RESTIC_NATIVE = previous; forgetReads(); });
}

const BATCH = (upload: string) => [
  { op: 'write', path: 'site/data/raw/pages/a.txt', text: 'alpha, replaced\n' },
  { op: 'write', path: 'site/data/raw/photos/2026/new.jpg', upload },
  { op: 'mkdir', path: 'site/data/raw/empty' },
  { op: 'delete', path: 'site/data/raw/big.bin' },
  { op: 'move', from: 'site/data/raw/pages/b.csv', to: 'site/data/raw/tables/b.csv' },
  { op: 'copy', from: 'site/data/raw/tables', to: 'site/data/raw/tables copy' },
];

it.each(['1', '0'] as const)('changes data the same way with KARMAX_RESTIC_NATIVE=%s; natively without restic or a restore', async (setting) => {
  escapeHatch(setting);
  const f = await fixture();
  const photo = crypto.randomBytes(900_000);
  const uploaded = await f.upload(photo);
  const stored = async () => Number(((await f.store.db.prepare('SELECT SUM(bytes) AS bytes FROM resource_repository_usage WHERE attachmentId=?').get(f.data.id)) as any)?.bytes ?? 0);
  const before = await stored();
  const runs = countResticRuns();
  const result = await f.change(BATCH(uploaded));
  expect(result).toMatchObject({ status: 200, body: { commits: [], data: [{ name: 'raw_data' }] } });
  const commands = runs();
  // Natively: no restic at all (no restore, no backup). The escape hatch restores the version and saves it whole.
  if (setting === '1') expect(commands).toEqual([]);
  else expect(commands).toEqual(expect.arrayContaining(['restore', 'backup']));
  expect(await f.list('site/data/raw')).toEqual(['empty', 'pages', 'photos', 'tables', 'tables copy']);
  expect(await f.read('site/data/raw/pages/a.txt')).toBe('alpha, replaced\n');
  expect(await f.read('site/data/raw/tables copy/b.csv')).toBe('x,y\n1,2\n');
  const raw = await f.get('site/data/raw/photos/2026/new.jpg', f.maintainer, true);
  expect(crypto.createHash('sha256').update(Buffer.from(await raw.arrayBuffer())).digest('hex')).toBe(crypto.createHash('sha256').update(photo).digest('hex'));
  const revision = await f.current();
  expect(revision).toMatchObject({ files: 4, bytes: 'alpha, replaced\n'.length + 900_000 + 2 * 'x,y\n1,2\n'.length });
  // The new repository files count in the storage totals (C2) as they are recorded, in the same transaction.
  expect(await stored()).toBeGreaterThan(before + 800_000);
  expect(await checkRepositoryUsage(f.store.db)).toEqual([]);
  if (setting === '1') {
    // The revision row carries the file changes, written in its transaction, by whom and how.
    expect(f.activity).toHaveLength(1);
    expect(f.activity[0]!.revision.id).toBe(revision.id);
    expect(f.activity[0]!.previous).toBe(revision.parentRevisionId);
    expect(f.activity[0]!.activity).toMatchObject({ actor: 'user:alice', via: 'files' });
    expect(f.activity[0]!.activity.changes.map(({ path: where, op, fromPath, kind }) => ({ path: where, op, fromPath, kind }))).toEqual([
      { path: 'pages/a.txt', op: 'change', fromPath: undefined, kind: 'file' },
      { path: 'photos', op: 'add', fromPath: undefined, kind: 'folder' },
      { path: 'photos/2026', op: 'add', fromPath: undefined, kind: 'folder' },
      { path: 'photos/2026/new.jpg', op: 'add', fromPath: undefined, kind: 'file' },
      { path: 'empty', op: 'add', fromPath: undefined, kind: 'folder' },
      { path: 'big.bin', op: 'delete', fromPath: undefined, kind: 'file' },
      { path: 'tables', op: 'add', fromPath: undefined, kind: 'folder' },
      { path: 'tables/b.csv', op: 'move', fromPath: 'pages/b.csv', kind: 'file' },
      { path: 'tables copy', op: 'add', fromPath: undefined, kind: 'folder' },
      { path: 'tables copy/b.csv', op: 'add', fromPath: undefined, kind: 'file' },
    ]);
    // Its content id is the version Files gives the file.
    const listed = await (await f.get('site/data/raw/photos/2026/new.jpg', f.maintainer)).json();
    expect(f.activity[0]!.activity.changes[3]).toMatchObject({ contentId: listed.version, size: 900_000 });
    // B2's log holds exactly those rows, for this version, by whom and how.
    const rows = await f.rows();
    const shape = (list: Array<{ path: string; op: string; fromPath?: string; kind?: string }>) => list
      .map(({ path: where, op, fromPath, kind }) => ({ path: where, op, ...(fromPath ? { fromPath } : {}), kind })).sort((a, b) => a.path.localeCompare(b.path));
    expect(shape(rows)).toEqual(shape(f.activity[0]!.activity.changes));
    for (const row of rows) expect(row).toMatchObject({ version: revision.id, previousVersion: revision.parentRevisionId, actor: 'user:alice', via: 'files', at: revision.createdAt });
    expect(rows.find((row) => row.path === 'photos/2026/new.jpg')).toMatchObject({ contentId: listed.version, size: 900_000 });
  } else {
    // The escape hatch's version is logged too (told from its trees, B2).
    expect((await f.rows()).filter((row) => row.version === revision.id).map((row) => row.path)).toContain('photos/2026/new.jpg');
  }
}, 120_000);

// The latency budget of the common save (task #1579): a person edits one small
// file in the editor (with the version they opened). On tavya.io every
// object-store request is a round trip to R2 (a PUT ~750 ms, a GET ~190 ms), so a
// save may make none it can do without: it reads nothing back from storage
// (what this process wrote is kept), takes restic's lock without its 200 ms wait,
// and stores its pack(s), index and snapshot at once, recording them in restic's
// order (packs, index, snapshot) after all are stored: one round trip, not three
// in a row. With 150 ms added to every write and 60 ms to every read, the save
// must answer within one write plus 0.25 s (before task #1579: ~1.5 s).
it('keeps a small edit within its budget: nothing read back from storage, no lock wait, one storage round trip', async () => {
  const f = await fixture();
  const file = 'site/data/raw/pages/a.txt';
  const version = async () => (await (await f.get(file, f.maintainer)).json()).version as string;
  // A first edit warms the process (the repository's index, opened once per process).
  expect((await f.change([{ op: 'write', path: file, text: 'first\n', expect: await version() }])).status).toBe(200);
  const stores = Object.getPrototypeOf(f.objects) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const delayed: Array<{ mockRestore(): void }> = [];
  const counts = { writes: 0, reads: 0 };
  for (const [method, ms, kind] of [['put', 150, 'writes'], ['get', 60, 'reads'], ['getStream', 60, 'reads'], ['getRange', 60, 'reads']] as const) {
    if (typeof stores[method] !== 'function') continue;
    const original = stores[method]!;
    delayed.push(vi.spyOn(stores, method as never).mockImplementation((async function (this: unknown, ...args: unknown[]) {
      counts[kind]++;
      await new Promise((resolve) => setTimeout(resolve, ms));
      return original.apply(this, args);
    }) as never));
  }
  cleanups.push(() => { for (const spy of delayed) spy.mockRestore(); });
  const opened = await version();
  const before = { ...counts };
  const started = performance.now();
  const response = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
    headers: { authorization: `Bearer ${f.maintainer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ changes: [{ op: 'write', path: file, text: 'second\n', expect: opened }] }) });
  const elapsed = performance.now() - started;
  expect(response.status).toBe(200);
  const steps = parseServerTiming(response.headers.get('server-timing'));
  expect(Object.keys(steps).filter((name) => /^repo\.(get|range)\./.test(name))).toEqual([]);
  expect(counts.reads - before.reads).toBe(0);
  expect(steps['lock.settle']).toBeUndefined();
  expect(steps['repo.put.index']?.count).toBe(1);
  expect(steps['repo.put.snapshots']?.count).toBe(1);
  expect(steps['repo.put.data']?.count ?? 0).toBeLessThanOrEqual(2);
  expect(counts.writes - before.writes).toBeLessThanOrEqual(4);
  // One round trip: the index and snapshot were stored beside the packs, and recorded after them.
  expect(steps['repo.record.index']?.count).toBe(1);
  expect(steps['repo.record.snapshots']?.count).toBe(1);
  expect(elapsed).toBeLessThan(150 + 250);
  expect(await f.read(file)).toBe('second\n');
}, 120_000);

it('records the file activity in the revision’s transaction: when the log cannot be written, no version is either', async () => {
  const f = await fixture();
  const before = await f.current();
  const revisions = (await f.store.listResourceRevisions(f.data.id)).length;
  const rows = (await f.rows()).length;
  // The log's insert fails after the revision row was written and made current: both roll back together.
  const failing = failActivityInserts(f.store.db);
  const refused = await f.change([{ op: 'write', path: 'site/data/raw/pages/lost.txt', text: 'lost\n' }]);
  failing.mockRestore();
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect((await f.current()).id).toBe(before.id);
  expect((await f.store.listResourceRevisions(f.data.id)).length).toBe(revisions);
  expect((await f.rows()).length).toBe(rows);
  expect(await f.list('site/data/raw/pages')).not.toContain('lost.txt');
  // Written again, the version and its rows land together.
  expect(await f.change([{ op: 'write', path: 'site/data/raw/pages/lost.txt', text: 'lost\n' }])).toMatchObject({ status: 200 });
  const now = await f.current();
  expect((await f.rows()).filter((row) => row.version === now.id)).toEqual([expect.objectContaining({ path: 'pages/lost.txt', op: 'add', actor: 'user:alice' })]);
}, 120_000);

it('logs an agent’s native write as its task’s, and writes a principal the log cannot name without rows', async () => {
  const f = await fixture();
  const token = async (principal: string) => (await f.tokens.mintPrincipal(principal, capsOf('maintainer') as string[], f.project.id)).token;
  const as = async (principal: string, changes: unknown[]) => fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`,
    { method: 'POST', headers: { authorization: `Bearer ${await token(principal)}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
  expect((await as('task-agent:task_abc:do', [{ op: 'write', path: 'site/data/raw/pages/agent.txt', text: 'agent\n' }])).status).toBe(200);
  const agent = await f.current();
  expect((await f.rows()).filter((row) => row.version === agent.id)).toEqual([expect.objectContaining({ path: 'pages/agent.txt', actor: 'task:task_abc', via: 'files' })]);
  expect((await as('system:triggers', [{ op: 'write', path: 'site/data/raw/pages/system.txt', text: 'system\n' }])).status).toBe(200);
  const system = await f.current();
  expect(system.id).not.toBe(agent.id);
  expect(await f.read('site/data/raw/pages/system.txt')).toBe('system\n');
  expect((await f.rows()).filter((row) => row.version === system.id)).toEqual([]);
}, 120_000);

it('changes a resource past 2 GiB natively; the escape hatch still refuses it', async () => {
  const f = await fixture();
  // The version says it holds 3 GiB: restoring it to change a file is what the old path refuses.
  const current = await f.current();
  vi.spyOn(f.store, 'getResourceRevision').mockImplementation(async function (this: unknown, id: string) {
    const real = await (Object.getPrototypeOf(f.store).getResourceRevision as (id: string) => Promise<ResourceRevision | undefined>).call(f.store, id);
    return real && real.id === current.id ? { ...real, bytes: 3 * 1024 ** 3 } : real;
  });
  escapeHatch('0');
  expect(await f.change([{ op: 'write', path: 'site/data/raw/pages/x.txt', text: 'x\n' }])).toMatchObject({ status: 403, body: { error: expect.stringMatching(/too large to change here/) } });
  escapeHatch('1');
  expect(await f.change([{ op: 'write', path: 'site/data/raw/pages/x.txt', text: 'x\n' }])).toMatchObject({ status: 200 });
  expect(await f.read('site/data/raw/pages/x.txt')).toBe('x\n');
}, 120_000);

it('writes a burst of uploads as a handful of versions, each caller hearing of its own batch', async () => {
  const f = await fixture();
  const before = (await f.store.listResourceRevisions(f.data.id)).length;
  const uploads = await Promise.all(Array.from({ length: 40 }, (_, i) => f.upload(`photo ${i}\n`)));
  // 40 batches at once, one of them refused (it replaces a file that is not there any more).
  const results = await Promise.all(uploads.map((upload, i) => f.change(i === 17
    ? [{ op: 'write', path: 'site/data/raw/photos/17.jpg', upload }, { op: 'delete', path: 'site/data/raw/nothing-here' }]
    : [{ op: 'write', path: `site/data/raw/photos/${i}.jpg`, upload }])));
  expect(results.map((result) => result.status)).toEqual(results.map((_, i) => i === 17 ? 404 : 200));
  expect(results[17]!.body.error).toBe('raw_data: Nothing at nothing-here');
  const versions = (await f.store.listResourceRevisions(f.data.id)).length - before;
  expect(versions).toBeGreaterThanOrEqual(1);
  expect(versions).toBeLessThanOrEqual(5);
  const listed = await f.list('site/data/raw/photos');
  expect(listed).toHaveLength(39);
  expect(listed).not.toContain('17.jpg');
  expect(await f.read('site/data/raw/photos/39.jpg')).toBe('photo 39\n');
  // Every version's activity lists exactly what it added, once.
  const added = f.activity.flatMap((entry) => entry.activity.changes).filter((change) => change.kind === 'file').map((change) => change.path);
  expect(added.sort()).toEqual(listed.map((name: string) => `photos/${name}`).sort());
}, 120_000);

it('writes again on the new current version when it changed meanwhile', async () => {
  const f = await fixture();
  const restic = f.resources.restic;
  const write = restic.writeFiles.bind(restic);
  let raced = false;
  vi.spyOn(restic, 'writeFiles').mockImplementation(async (...args: Parameters<typeof write>) => {
    const written = await write(...args);
    if (!raced) {
      raced = true;
      // A task's publication lands between the write and its revision.
      await f.resources.importFiles(f.data.id, [{ path: 'published/by-task.txt', data: Buffer.from('from a task\n') }]);
    }
    return written;
  });
  expect(await f.change([{ op: 'write', path: 'site/data/raw/mine.txt', text: 'mine\n' }])).toMatchObject({ status: 200 });
  expect(restic.writeFiles).toHaveBeenCalledTimes(2);
  // Both: the publication's version is the parent of this one.
  expect(await f.read('site/data/raw/published/by-task.txt')).toBe('from a task\n');
  expect(await f.read('site/data/raw/mine.txt')).toBe('mine\n');
  const current = await f.current();
  expect((await f.store.getResourceRevision(current.parentRevisionId!))!.metadata).toMatchObject({ imported: true });
}, 120_000);

it('changes an on-demand resource part by part: other parts keep their snapshots', async () => {
  const f = await fixture();
  await f.store.updateResourceAttachment(f.data.id, { onDemand: true });
  // The first change splits a version kept whole into parts; the next touches only its own.
  expect(await f.change([{ op: 'write', path: 'site/data/raw/pages/c.txt', text: 'c\n' }])).toMatchObject({ status: 200 });
  const first = storedRef(await f.current()).parts!;
  expect(Object.keys(first).sort()).toEqual(['.', 'pages']);
  expect(await f.change([{ op: 'write', path: 'site/data/raw/photos/a.jpg', text: 'a\n' }])).toMatchObject({ status: 200 });
  const second = storedRef(await f.current()).parts!;
  expect(second['.']).toEqual(first['.']);
  expect(second.pages).toEqual(first.pages);
  expect(second.photos).toMatchObject({ files: 1, bytes: 2 });
  expect(await f.list('site/data/raw')).toEqual(['pages', 'photos', 'big.bin']);
  expect(await f.read('site/data/raw/photos/a.jpg')).toBe('a\n');
}, 120_000);

it('replaces a one-file resource’s file natively', async () => {
  const f = await fixture();
  const file = await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
    name: 'weights.bin', driver: 'volume@1', target: { kind: 'path', path: 'models/weights.bin' }, access: 'write', isolation: 'fork',
    source: { shape: 'file' }, credentialHandles: [], publish: 'review' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-file-resource-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'weights.bin'), Buffer.alloc(1000, 7));
  await f.resources.importDirectory(file.id, path.join(dir, 'weights.bin'));
  expect(await f.change([{ op: 'write', path: 'site/models/weights.bin', text: 'new weights' }])).toMatchObject({ status: 200 });
  expect(await f.read('site/models/weights.bin')).toBe('new weights');
  expect(f.activity.at(-1)!.activity.changes).toEqual([{ path: '', op: 'change', kind: 'file', contentId: expect.any(String), size: 11 }]);
}, 120_000);

it('refuses new data past the organization’s storage quota, saying so', async () => {
  const f = await fixture();
  // Decided on exact totals (C2b): the writer asks storageLocationUsageForQuota, as the repository server does.
  vi.spyOn(f.store, 'storageLocationUsageForQuota').mockResolvedValue({ locationId: 'loc', retainedBytes: 1000, quotaBytes: 1000, availableBytes: 0 });
  const located = await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
    name: 'located', driver: 'volume@1', target: { kind: 'path', path: 'located' }, access: 'write', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'review', storageLocationId: 'loc' });
  const big = await f.upload(crypto.randomBytes(200_000));
  expect(await f.change([{ op: 'write', path: 'site/located/big.bin', upload: big }]))
    .toMatchObject({ status: 507, body: { error: 'Not enough storage: the organization’s storage quota is used up.' } });
  expect((await f.store.getResourceAttachment(located.id))!.currentRevisionId ?? undefined).toBeUndefined();
}, 120_000);

// A native write that fails part way (wiki planned/files-drive § Native writer
// failures; the CEO's review of PR 1368, items 6 and 12): the packs it stored
// go at once (the usage totals with them) and the next upkeep prunes the rest;
// a storage that stops answering fails it after the stall time, releasing
// the write budget and the lock.
/** A PostgreSQL URL with a schema of its own. */
async function freshSchema(url: string): Promise<string> {
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => { const client = new Pool({ connectionString: url }); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA ${schema} CASCADE`));
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return scoped.toString();
}

describe.each([{ name: 'SQLite', url: undefined as string | undefined },
  ...(process.env.KARMAX_TEST_POSTGRES_URL ? [{ name: 'PostgreSQL', url: process.env.KARMAX_TEST_POSTGRES_URL }] : [])])('a native write that fails ($name)', ({ url }) => {
  const dataFiles = async (f: Awaited<ReturnType<typeof fixture>>) => (await f.store.listRepositoryFiles(`${f.data.id}@default`, 'data')).map((file) => file.name).sort();
  const usage = async (f: Awaited<ReturnType<typeof fixture>>) =>
    Number(((await f.store.db.prepare('SELECT SUM(bytes) AS bytes FROM resource_repository_usage WHERE attachmentId=?').get(f.data.id)) as any)?.bytes ?? 0);

  it('part way leaves nothing it stored counted, and schedules the prune', async () => {
    const f = await fixture(url ? { store: await freshSchema(url) } : {});
    const big = await f.upload(crypto.randomBytes(40 * 1024 * 1024));
    const [files, bytes] = [await dataFiles(f), await usage(f)];
    await f.store.kvDelete(`restic-prune:${f.data.id}@default`);
    // The storage fails the second pack (a full disk, an outage).
    const put = f.objects.put.bind(f.objects);
    let packs = 0;
    vi.spyOn(f.objects, 'put').mockImplementation(async (key, data, ...rest) => {
      if (key.includes('/data/') && ++packs === 2) throw new Error('the storage is unavailable');
      return put(key, data, ...rest);
    });
    const failed = await f.change([{ op: 'write', path: 'site/data/raw/big.bin', upload: big }]);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(packs).toBeGreaterThanOrEqual(2);
    expect(await dataFiles(f)).toEqual(files);
    expect(await usage(f)).toBe(bytes);
    expect(await checkRepositoryUsage(f.store.db)).toEqual([]);
    expect(await f.store.kvGet(`restic-prune:${f.data.id}@default`)).toBeTruthy();
    expect(await f.store.listRepositoryFiles(`${f.data.id}@default`, 'locks')).toEqual([]);
    expect(writeBudget.held).toBe(0);
    // The upkeep's prune runs, and the data is whole.
    expect(await f.resources.pruneRepositories()).toBe(1);
    expect(await f.store.kvGet(`restic-prune:${f.data.id}@default`)).toBeFalsy();
    expect(await f.read('site/data/raw/pages/a.txt')).toBe('alpha\n');
  }, 120_000);

  it('when the storage stops answering, fails after the stall time, releasing its share of the write budget and the lock', async () => {
    const f = await fixture(url ? { store: await freshSchema(url) } : {});
    const previous = process.env.KARMAX_RESTIC_NATIVE_STALL_MS;
    process.env.KARMAX_RESTIC_NATIVE_STALL_MS = '500';
    cleanups.push(() => { if (previous === undefined) delete process.env.KARMAX_RESTIC_NATIVE_STALL_MS; else process.env.KARMAX_RESTIC_NATIVE_STALL_MS = previous; });
    const big = await f.upload(crypto.randomBytes(20 * 1024 * 1024));
    await f.store.kvDelete(`restic-prune:${f.data.id}@default`);
    const put = f.objects.put.bind(f.objects);
    vi.spyOn(f.objects, 'put').mockImplementation(async (key, data, ...rest) => key.includes('/data/') ? new Promise(() => {}) : put(key, data, ...rest));
    const started = Date.now();
    const failed = await f.change([{ op: 'write', path: 'site/data/raw/big.bin', upload: big }]);
    expect(failed).toMatchObject({ status: 409, body: { error: 'raw_data: nothing was saved (its storage stopped answering): try again.' } });
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(writeBudget.held).toBe(0);
    expect(await f.store.listRepositoryFiles(`${f.data.id}@default`, 'locks')).toEqual([]);
    expect(await f.store.kvGet(`restic-prune:${f.data.id}@default`)).toBeTruthy();
  }, 120_000);
});

// The write path's SQL (the repository's files and locks, the quota, the
// pending writes, the revision's compare-and-swap, the save lease) on
// PostgreSQL 16, as on tavya.io.
const postgres = process.env.KARMAX_TEST_POSTGRES_URL;
(postgres ? describe : describe.skip)('on PostgreSQL', () => {
  it('writes bursts and races natively', async () => {
    const admin = new Pool({ connectionString: postgres });
    try { await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); } finally { await admin.end(); }
    const f = await fixture({ store: postgres! });
    const before = (await f.store.listResourceRevisions(f.data.id)).length;
    const uploads = await Promise.all(Array.from({ length: 20 }, (_, i) => f.upload(`photo ${i}\n`)));
    const results = await Promise.all(uploads.map((upload, i) => f.change([{ op: 'write', path: `site/data/raw/photos/${i}.jpg`, upload }])));
    expect(results.every((result) => result.status === 200)).toBe(true);
    expect((await f.store.listResourceRevisions(f.data.id)).length - before).toBeLessThanOrEqual(5);
    expect(await f.list('site/data/raw/photos')).toHaveLength(20);
    // Each photo logged once, with the version that added it.
    const versions = new Set((await f.store.listResourceRevisions(f.data.id)).map((revision) => revision.id));
    const photos = (await f.rows()).filter((row) => row.kind === 'file' && row.path.startsWith('photos/'));
    expect(photos.map((row) => row.path).sort()).toEqual(Array.from({ length: 20 }, (_, i) => `photos/${i}.jpg`).sort());
    for (const row of photos) expect(versions.has(row.version)).toBe(true);
    // The log and the version are one transaction here too.
    const current = (await f.current()).id;
    const failing = failActivityInserts(f.store.db);
    const refused = await f.change([{ op: 'write', path: 'site/data/raw/lost.txt', text: 'lost\n' }]);
    failing.mockRestore();
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((await f.current()).id).toBe(current);
    expect((await f.rows()).some((row) => row.path === 'lost.txt')).toBe(false);
    // A publication lands meanwhile: written again on it.
    const restic = f.resources.restic;
    const write = restic.writeFiles.bind(restic);
    let raced = false;
    vi.spyOn(restic, 'writeFiles').mockImplementation(async (...args: Parameters<typeof write>) => {
      const written = await write(...args);
      if (!raced) { raced = true; await f.resources.importFiles(f.data.id, [{ path: 'published.txt', data: Buffer.from('p\n') }]); }
      return written;
    });
    expect(await f.change([{ op: 'write', path: 'site/data/raw/mine.txt', text: 'mine\n' }])).toMatchObject({ status: 200 });
    expect(await f.read('site/data/raw/published.txt')).toBe('p\n');
    expect(await f.read('site/data/raw/mine.txt')).toBe('mine\n');
    // Nothing left locked or pending.
    expect(await f.store.listRepositoryFiles(`${f.data.id}@default`, 'locks')).toEqual([]);
  }, 180_000);
});
