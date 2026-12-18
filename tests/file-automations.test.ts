import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { FileEvents } from '../src/platform/file-events.js';
import { FILE_ADDED, FILE_EVENT_SOURCE, fileAutomationTrigger } from '../src/domain/file-events.js';
import { FILE_SHARE_REACH } from '../src/platform/authz/rules/file-shares.js';
import { pendingFileEventBatches } from '../src/store/file-events.js';
import type { ProjectEvent } from '../src/domain/project-events.js';
import type { EventTrigger } from '../src/domain/triggers.js';
import type { TriggerContext } from '../src/domain/project-events.js';
import type { KarmaxApi } from '../src/platform/api.js';
import { TriggerScheduler } from '../src/platform/trigger-scheduler.js';
import { KarmaxBus } from '../src/contrib/bus.js';

/**
 * `file.added` from every way a file lands in Files (wiki planned/files-drive
 * Phase 3 "Automations"; features/project-files § Automations), through the
 * real gateway, a real restic data repository and a real Git remote: per-file
 * writes, one-request uploads, tus uploads, upload-only link drops, Git
 * commits, restores from Trash and moves in; never deletes; each once. Then
 * who may see and make automations. SQLite, and PostgreSQL when
 * KARMAX_TEST_POSTGRES_URL is set.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const backends = [{ name: 'SQLite', postgres: false }, ...(postgresUrl ? [{ name: 'PostgreSQL', postgres: true }] : [])];

async function postgresStore(): Promise<string> {
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
  const url = new URL(postgresUrl!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
}

const metadata = (fields: Record<string, string>) => Object.entries(fields).map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`).join(',');

async function fixture(postgres: boolean) {
  const f = await projectFilesFixture(cleanups, postgres ? { store: await postgresStore() } : {});
  const organizationId = f.project.organizationId!;
  f.store.connectUserNames(() => [{ id: 'alice', name: 'Alice', email: 'alice@example.com', emailVerified: true },
    { id: 'bob', name: 'Bob', email: 'bob@example.com', emailVerified: true }]);
  await f.store.setOrganizationMembership(organizationId, 'alice', 'owner');
  await f.store.setOrganizationMembership(organizationId, 'bob', 'member');
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const admin = (await f.tokens.mintPrincipal('user:alice', capsOf('administrator') as string[], undefined, undefined, organizationId)).token;
  // Bob holds no grant in the project: only what is shared with him (as a browser session of his would).
  const bob = (await f.tokens.mintPrincipal('user:bob', [], f.project.id, undefined, organizationId, undefined, { shares: FILE_SHARE_REACH })).token;
  const call = async (method: string, route: string, token: string | undefined, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${f.server.url}${route}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {}) });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json, text, headers: response.headers };
  };
  const route = (rest: string) => `/api/projects/${f.project.id}${rest}`;
  const change = async (changes: unknown[], token = maintainer) => {
    const answer = await call('POST', route('/files/changes'), token, { changes });
    expect(answer.status, answer.text).toBe(200);
    return answer.body;
  };
  // Every file.added, as an armed trigger with no filter would hear them.
  const heard: ProjectEvent[] = [];
  const triggers: EventTrigger[] = [{ kind: 'event', type: FILE_ADDED, source: FILE_EVENT_SOURCE }];
  const events = new FileEvents({ store: f.store, places: (f.gateway as any).filesActivity(), pollMs: 0,
    watchers: { fileTriggers: () => triggers, projectEventRecorded: (event) => { heard.push(event); } } });
  /** What landed since the last look: Files path → event. */
  const landed = async () => {
    const before = heard.length;
    await events.drainOnce();
    return heard.slice(before);
  };
  // The dispatcher, as main.ts wires it: armed tasks, whose owners must read what they hear.
  const api = (f.gateway as any).deps.api as KarmaxApi;
  const fired: Array<{ taskId: string; trigger?: TriggerContext }> = [];
  const scheduler = new TriggerScheduler({ store: f.store, bus: new KarmaxBus(), reconcileMs: 0, inboxSweepMs: 0,
    fire: async (taskId, _mode, trigger) => { fired.push({ taskId, ...(trigger ? { trigger } : {}) }); return { startedTaskId: `run_${fired.length}` }; },
    mayReadFile: (task, event) => api.fileEventReadable(task, event) });
  api.setTriggerArmer(scheduler);
  await scheduler.start();
  cleanups.push(() => scheduler.stop());
  return { ...f, organizationId, maintainer, admin, bob, call, route, change, heard, events, landed, triggers, api, scheduler, fired };
}

describe.each(backends)('file.added from every way a file lands ($name)', ({ postgres }) => {
  it('tells writes, uploads, tus uploads, link drops, Git commits, restores and moves in — once each — and never a delete', async () => {
    const f = await fixture(postgres);
    const by = (events: ProjectEvent[]) => events.map((event) => [event.payload.path, event.payload.who, event.payload.via, event.payload.kind]);

    // A per-file write into data, and one into Git: one event each, with where, what and who.
    const written = await f.change([{ op: 'write', path: 'site/data/raw/inbox/a.txt', text: 'alpha\n' }]);
    let got = await f.landed();
    expect(by(got)).toEqual([['site/data/raw/inbox/a.txt', 'user:alice', 'files', 'file']]);
    const dataVersion = (await f.store.getResourceAttachment(f.data.id))!.currentRevisionId!;
    expect(got[0]).toMatchObject({ type: FILE_ADDED, source: FILE_EVENT_SOURCE, subject: 'files:site/data/raw/inbox', key: `${f.data.id}@${dataVersion}:inbox/a.txt` });
    expect(got[0]!.payload).toMatchObject({ projectId: f.project.id, place: f.data.id, placePath: 'inbox/a.txt', name: 'a.txt', folder: 'site/data/raw/inbox',
      version: dataVersion, size: 6, file: { projectId: f.project.id, path: 'site/data/raw/inbox/a.txt', place: f.data.id, version: dataVersion, kind: 'file' } });
    expect(written).toBeTruthy();
    await f.change([{ op: 'write', path: 'site/docs/new.md', text: '# New\n' }]);
    got = await f.landed();
    expect(by(got)).toEqual([['site/docs/new.md', 'user:alice', 'files', 'file']]);
    expect(got[0]!.payload).toMatchObject({ place: 'site', placePath: 'docs/new.md', version: expect.stringMatching(/^[0-9a-f]{40}$/) });

    // Changing a file that exists adds nothing.
    await f.change([{ op: 'write', path: 'site/data/raw/inbox/a.txt', text: 'alpha two\n' }]);
    expect(await f.landed()).toEqual([]);

    // An upload in one request, then written.
    const staged = await f.call('POST', f.route('/files/uploads'), f.maintainer, Buffer.from('bytes'), { 'content-type': 'application/octet-stream' });
    expect(staged.status, staged.text).toBeLessThan(300);
    await f.change([{ op: 'write', path: 'site/data/raw/inbox/b.bin', upload: staged.body.upload }]);
    expect(by(await f.landed())).toEqual([['site/data/raw/inbox/b.bin', 'user:alice', 'files', 'file']]);

    // A tus upload, completed.
    const tus = { 'tus-resumable': '1.0.0' };
    const body = crypto.randomBytes(70_000);
    const created = await f.call('POST', f.route('/files/uploads'), f.maintainer, undefined,
      { ...tus, 'upload-length': String(body.length), 'upload-metadata': metadata({ path: 'site/data/raw/inbox/c.bin', filename: 'c.bin' }) });
    expect(created.status, created.text).toBe(201);
    const location = created.headers.get('location')!;
    expect((await f.call('PATCH', location, f.maintainer, body, { ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': '0' })).status).toBe(204);
    await f.change([{ op: 'write', path: 'site/data/raw/inbox/c.bin', upload: decodeURIComponent(location.split('/').pop()!) }]);
    got = await f.landed();
    expect(by(got)).toEqual([['site/data/raw/inbox/c.bin', 'user:alice', 'files', 'file']]);
    expect(got[0]!.payload.size).toBe(70_000);

    // Dropped through an upload-only link: by the link, never a person.
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    const made = await f.call('POST', f.route(`/file-shares?path=${encodeURIComponent('site/data/raw/pages')}`), f.maintainer, { kind: 'upload' });
    expect(made.status, made.text).toBe(200);
    const link = made.body.links.find((entry: any) => entry.kind === 'upload').url.split('/').pop();
    const dropped = await f.call('POST', `/api/shared-files/${link}/uploads?name=scan.pdf`, undefined, 'pdf bytes', { 'content-type': 'application/octet-stream' });
    expect(dropped.status, dropped.text).toBeLessThan(300);
    got = await f.landed();
    expect(got.map((event) => [event.payload.path, String(event.payload.who).split(':')[0]])).toEqual([['site/data/raw/pages/scan.pdf', 'link']]);

    // A delete tells nothing.
    await f.change([{ op: 'delete', path: 'site/data/raw/inbox/a.txt' }]);
    expect(await f.landed()).toEqual([]);
    expect(await pendingFileEventBatches(f.store.db, 10)).toEqual([]);

    // Restored from Trash: it lands again, in a new version.
    const trash = await f.call('GET', f.route('/files/trash'), f.maintainer);
    const item = trash.body.items.find((entry: any) => entry.path === 'site/data/raw/inbox/a.txt');
    expect(item, JSON.stringify(trash.body)).toBeTruthy();
    const restored = await f.call('POST', f.route('/files/trash/restore'), f.maintainer, { ids: [item.id] });
    expect(restored.status, restored.text).toBe(200);
    got = await f.landed();
    expect(by(got)).toEqual([['site/data/raw/inbox/a.txt', 'user:alice', 'files', 'file']]);
    expect(got[0]!.payload.version).not.toBe(dataVersion);

    // Moved in from another folder: it lands where it went, saying where it was; a rename in place lands nowhere new.
    await f.change([{ op: 'move', from: 'site/data/raw/pages/b.csv', to: 'site/data/raw/inbox/b.csv' }]);
    got = await f.landed();
    expect(got.map((event) => [event.payload.path, event.payload.fromPath])).toEqual([['site/data/raw/inbox/b.csv', 'site/data/raw/pages/b.csv']]);
    await f.change([{ op: 'move', from: 'site/data/raw/inbox/b.csv', to: 'site/data/raw/inbox/renamed.csv' }]);
    expect(await f.landed()).toEqual([]);

    // A Git commit of several files: one event per file.
    await f.change([{ op: 'write', path: 'site/reports/q1.md', text: 'q1' }, { op: 'write', path: 'site/reports/q2.md', text: 'q2' }]);
    expect((await f.landed()).map((event) => event.payload.path).sort()).toEqual(['site/reports/q1.md', 'site/reports/q2.md']);

    // Told again (a retried save records its version again): nothing new, nothing twice.
    const all = await f.store.listProjectEvents(f.project.id, { type: FILE_ADDED, limit: 100 });
    expect(all).toHaveLength(9);
    const again = all.find((event) => event.payload.path === 'site/data/raw/inbox/c.bin')!;
    await f.store.db.prepare(`INSERT INTO file_event_outbox (projectId, place, version, at, folded, createdAt) VALUES (?, ?, ?, ?, 0, ?)`)
      .run(f.project.id, f.data.id, again.payload.version, again.occurredAt, Date.now());
    expect(await f.events.drainOnce()).toEqual({ batches: 1, events: 0 });
    expect(await f.store.listProjectEvents(f.project.id, { type: FILE_ADDED, limit: 100 })).toHaveLength(9);
    expect((await f.store.projectEventByKey(f.project.id, FILE_EVENT_SOURCE, again.key))!.count).toBe(1);
  }, 120_000);

  it('a share-only person makes no automation and sees none; a reader without data sees no event about data; the watched folders are listed', async () => {
    const f = await fixture(postgres);
    // Bob may view one folder, shared with him by name.
    await f.change([{ op: 'write', path: 'site/data/raw/inbox/first.pdf', text: 'first' }]);
    await f.landed();
    const shared = await f.call('POST', f.route('/file-shares/people'), f.maintainer, { path: 'site/data/raw/inbox', people: ['user:bob'], access: 'read' });
    expect(shared.status, shared.text).toBe(200);
    const automate = (token: string, folder: string, pattern?: string) => f.call('POST', f.route('/tasks'), token, { workflow: 'software-dev',
      title: `File what lands in ${folder}`, params: { prompt: 'File it.', repeatable: true, triggers: [fileAutomationTrigger(folder, pattern)] } });
    // Bob reads the shared folder (and nothing else)…
    expect((await f.call('GET', f.route(`/files?path=${encodeURIComponent('site/data/raw/inbox')}`), f.bob)).status).toBe(200);
    expect((await f.call('GET', f.route(`/files?path=${encodeURIComponent('site/data/raw/pages')}`), f.bob)).status).toBe(404);
    // …but may not make tasks in its project: no automation, no word about others'.
    const refused = await automate(f.bob, 'site/data/raw/inbox');
    expect(refused.status, refused.text).toBe(403);
    // The maintainer's is made; listing the watched folders needs the project's tasks (Bob: refused, saying nothing).
    const made = await automate(f.maintainer, 'site/data/raw/inbox', '*.pdf');
    expect(made.status, made.text).toBe(200);
    expect((await f.call('GET', f.route('/files/automations'), f.bob)).status).toBe(403);
    const listed = await f.call('GET', f.route('/files/automations'), f.maintainer);
    expect(listed.status, listed.text).toBe(200);
    expect(listed.body.mayAutomate).toBe(true);
    expect(listed.body.automations).toEqual([{ taskId: made.body.id, ...(made.body.num != null ? { num: made.body.num } : {}),
      title: 'File what lands in site/data/raw/inbox', folder: 'site/data/raw/inbox', pattern: '*.pdf' }]);
    // Its run starts from a file landing there, with the file; a file elsewhere or of another kind starts nothing.
    const drained = new FileEvents({ store: f.store, places: (f.gateway as any).filesActivity(), watchers: f.scheduler, pollMs: 0 });
    await f.change([{ op: 'write', path: 'site/data/raw/inbox/invoice-7.pdf', text: 'pdf' }, { op: 'write', path: 'site/data/raw/inbox/note.txt', text: 'n' },
      { op: 'write', path: 'site/data/raw/pages/elsewhere.pdf', text: 'e' }]);
    await drained.drainOnce();
    await f.scheduler.drain();
    expect(f.fired.map((fire) => [fire.taskId, fire.trigger?.payload.path])).toEqual([[made.body.id, 'site/data/raw/inbox/invoice-7.pdf']]);
    // Events of the project are not Bob's to read either.
    expect((await f.call('GET', f.route('/events'), f.bob)).status).toBe(403);

    // A reader of the project's tasks and events who may not read its data: events about data files are not theirs.
    const gitOnly = (await f.tokens.mintPrincipal('user:alice', ['project:read', 'task:read', 'task:event:read', 'repository:read'], f.project.id)).token;
    // Nor is an automation watching a data folder: the listing leaves it out.
    expect((await f.call('GET', f.route('/files/automations'), gitOnly)).body).toEqual({ automations: [], mayAutomate: false });
    await f.change([{ op: 'write', path: 'site/data/raw/inbox/secret-plan.pdf', text: 'x' }, ]);
    await f.change([{ op: 'write', path: 'site/docs/open.md', text: 'y' }]);
    await f.landed();
    const all = await f.call('GET', f.route(`/events?type=${FILE_ADDED}`), f.maintainer);
    expect(all.body.map((event: any) => event.payload.path).sort()).toEqual(['site/data/raw/inbox/first.pdf',
      // Only what a trigger watched was recorded while the dispatcher drained (the .txt and the file elsewhere were not).
      'site/data/raw/inbox/invoice-7.pdf', 'site/data/raw/inbox/secret-plan.pdf', 'site/docs/open.md']);
    const seen = await f.call('GET', f.route(`/events?type=${FILE_ADDED}`), gitOnly);
    expect(seen.status, seen.text).toBe(200);
    expect(seen.body.map((event: any) => event.payload.path)).toEqual(['site/docs/open.md']);
    expect(seen.text).not.toContain('secret-plan');
    const hidden = all.body.find((event: any) => event.payload.path.includes('secret-plan'));
    expect((await f.call('GET', `/api/project-events/${hidden.id}`, gitOnly)).status).toBe(404);
  }, 120_000);
});
