import crypto from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { projectFilesFixture } from './helpers/project-files-fixture.js';
import { createFileLink, fileLinkById, migrateFileShares, revertFileShares, type FileLinkPins } from '../src/store/file-shares.js';
import { convertOwnerLinksToLatest, filesPathCheck, LATEST_LINKS_OWNER, reportLinksToLatest, revertOwnerLinksToLatest } from '../src/platform/file-links-latest.js';
import { openSqlDatabase } from '../src/store/sql.js';
import type { ProjectFiles } from '../src/world/project-files.js';

/**
 * The owner's public links become Latest at cut-over (wiki features/project-files
 * § Sharing, "The owner's links"; planned/files-drive D11): the key/value
 * snapshot links tavya.io holds today are moved into `file_links` by
 * `migrateFileShares`, then `convertOwnerLinksToLatest` turns the owner's —
 * their own, and those of agents whose task acts for them (`@creator`'s walk) —
 * into Latest links in place, keeping each id (its URL), when the path is still
 * there as the same kind of thing. Everyone else's stay snapshots, and so does
 * an agent's whose task cannot be resolved, a link whose path is gone, and one
 * whose path has a Latest link already; no URL stops working. The undo restores
 * each with its pins, and composes with `revertFileShares`. Real "GitHub" remotes, real restic data, a real
 * gateway serving the links; SQLite, or PostgreSQL 16 with KARMAX_TEST_POSTGRES_URL.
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

const OTHER = 'user:bob';
const OWNER_ID = LATEST_LINKS_OWNER.slice('user:'.length);

describe.each(backends)('the owner\'s links become Latest ($name)', ({ postgres }) => {
  async function fixture() {
    const url = postgres ? await postgresStore() : undefined;
    const f = await projectFilesFixture(cleanups, { files: { 'notes/gone.md': 'soon gone\n' }, ...(url ? { store: url } : {}) });
    await f.store.kvSet(`conversation-sharing:organization:${f.project.organizationId}`, 'enabled');
    // As tavya.io is today: links never moved into file_links (the fixture's store made the tables, as a boot would).
    await f.store.kvDelete('migration:file-links');
    const files = (f.gateway as unknown as { projectFiles(): ProjectFiles }).projectFiles();
    const maintainer = await f.tokenFor(['project:files:read', 'project:files:write', 'repository:read', 'project:settings:read', 'project:settings:write',
      'merge-into:main', 'project:files:share']);
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`${f.server.url}${route}`, { method, headers: { authorization: `Bearer ${maintainer}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await response.text();
      let json: any; try { json = JSON.parse(text); } catch { json = text; }
      return { status: response.status, body: json, text };
    };
    const change = (changes: unknown[]) => call('POST', `/api/projects/${f.project.id}/files/changes`, { changes });
    const shared = (id: string, query = '') => call('GET', `/api/shared-files/${id}${query}`);
    /** A public link as tavya.io holds them today: a key/value snapshot record, pinned to what is there now. */
    const legacy = async (path: string, createdBy?: string) => {
      const { pins, node } = await files.snapshot(f.project.id, path, { data: true });
      const id = crypto.randomBytes(32).toString('base64url');
      await f.store.kvSet(`file-share:${id}`, JSON.stringify({ id, projectId: f.project.id, path, kind: node.kind, pins, createdAt: Date.now(), ...(createdBy ? { createdBy } : {}) }));
      await f.store.kvSet(`file-share-index:${f.project.id}:${path}`, id);
      return { id, pins: pins as FileLinkPins };
    };
    // Tasks: one the owner made; one their task's agent made (acting for them through it); their authorized agent (the CEO, a task they made) and a
    // task it made; one Bob made, in the same project (acting for Bob). An agent link of a task that is gone resolves to nobody.
    for (const [id, role] of [[OWNER_ID, 'owner'], ['bob', 'member']] as const) await f.store.setOrganizationMembership(f.project.organizationId!, id, role);
    const task = async (title: string, createdBy: any) => (await f.store.createTask({ projectId: f.project.id, title, workflow: 'just-do', workflowVersion: '1',
      params: { prompt: title }, createdBy })).id;
    const own = await task('own', { kind: 'user', userId: OWNER_ID });
    const sub = await task('sub-task of own', { kind: 'task-agent', taskId: own, role: 'do' });
    const ceo = await task('CEO', { kind: 'user', userId: OWNER_ID });
    const ceos = await task('made by the CEO', { kind: 'avatar', avatarId: ceo });
    const bobs = await task('bob\'s', { kind: 'user', userId: 'bob' });
    const agents = { sub: `task-agent:${sub}:do`, ceo: `task-agent:${ceo}:do`, ceos: `task-agent:${ceos}:do`, bob: `task-agent:${bobs}:do`, gone: 'task-agent:task_gone:do' };
    const logs: string[] = [];
    const convert = (check = filesPathCheck(f.store, files)) => convertOwnerLinksToLatest({ store: f.store, check, log: (line) => logs.push(line) });
    const audits = async () => (await f.store.db.prepare("SELECT principalId, scopeKey, detail FROM audit_log WHERE action = 'files.share.convert-latest' ORDER BY seq")
      .all() as Array<{ principalId: string; scopeKey: string; detail: string }>).map((row) => ({ ...row, detail: JSON.parse(row.detail) }));
    const rows = async () => f.store.db.prepare('SELECT id, kind, pins, path, endedAt, endedWhy FROM file_links ORDER BY id').all();
    return { ...f, url, files, call, change, shared, legacy, logs, convert, audits, rows, agents };
  }

  it('turns the owner\'s links — their own and their tasks\' agents\' — into Latest in place, so each URL serves what is there now; runs once', async () => {
    const f = await fixture();
    const guide = await f.legacy('site/docs/guide.md', LATEST_LINKS_OWNER);
    const docs = await f.legacy('site/docs', f.agents.sub);
    const pages = await f.legacy('site/data/raw/pages', f.agents.ceos);
    const app = await f.legacy('site/src/app.ts', f.agents.ceo);
    const bobs = await f.legacy('site/README.md', OTHER);
    const bobsAgent = await f.legacy('site/src', f.agents.bob);
    const goneTask = await f.legacy('site/logo.bin', f.agents.gone);
    const nobodys = await f.legacy('site/link-to-app');
    // Gone since it was shared: it stays a snapshot, so it keeps showing what it showed.
    const gone = await f.legacy('site/notes/gone.md', LATEST_LINKS_OWNER);
    expect((await f.change([{ op: 'delete', path: 'site/notes/gone.md' }])).status).toBe(200);
    // The dry run on the records as tavya.io holds them today: numbers and organization ids only, and nothing written
    // (on PostgreSQL through a read-only session, as src/scripts/file-links-latest-report.ts opens it).
    const org = f.project.organizationId!;
    const kvBefore = await f.store.kvEntries('');
    const readOnly = f.url ? (() => { const at = new URL(f.url); at.searchParams.set('options', `${at.searchParams.get('options')} -c default_transaction_read_only=on`); return openSqlDatabase(at.href, { readOnly: true }); })() : f.store.db;
    if (f.url) cleanups.push(() => readOnly.close());
    const dry = await reportLinksToLatest({ db: readOnly, kv: f.store, check: filesPathCheck(f.store, f.files) });
    expect(dry).toEqual({ read: { keyValue: 9, table: 0 },
      owner: { user: { wouldConvert: 1, missing: 1, latestThere: 0, unreadable: 0, unchecked: 0 }, viaAgents: { wouldConvert: 3, missing: 0, latestThere: 0, unreadable: 0, unchecked: 0 } },
      unresolvedAgentLinks: { total: 1, byOrganization: { [org]: 1 } },
      others: { total: 3, byKind: { user: 1, agent: 1, other: 1 }, byOrganization: { [org]: { user: 1, agent: 1, other: 1 } } } });
    expect(JSON.stringify(dry)).not.toMatch(/site\/|bob|[A-Za-z0-9_-]{43}/);
    expect(await reportLinksToLatest({ db: readOnly, kv: f.store })).toEqual(expect.objectContaining({ owner: {
      user: { wouldConvert: 0, missing: 0, latestThere: 0, unreadable: 0, unchecked: 2 }, viaAgents: { wouldConvert: 0, missing: 0, latestThere: 0, unreadable: 0, unchecked: 3 } } }));
    expect(await f.store.kvEntries('')).toEqual(kvBefore);
    expect(await f.rows()).toEqual([]);
    if (f.url) await expect(readOnly.prepare("INSERT INTO kv (k, v) VALUES ('x', 'y')").run()).rejects.toThrow(/read-only/);
    // Cut-over: the boot's migration, then the conversion, which does what the dry run said.
    await migrateFileShares(f.store.db, f.store);
    expect(await f.convert()).toEqual({ converted: 1, convertedViaAgents: 3, missing: 1, latestThere: 0, unresolved: 1, unreadable: 0, others: 3 });
    expect([...f.logs].sort()).toEqual([
      'file links: the link to ' + f.project.id + ':site/logo.bin stays a snapshot: its task (task_gone) acts for nobody that can be found',
      'file links: the owner\'s link to ' + f.project.id + ':site/notes/gone.md stays a snapshot: no file is there now',
      'file links: the owner\'s links to Latest — converted 1 of their own and 3 of their tasks\' agents; kept as snapshots: path gone 1, a Latest link there 0, task not found 1, unreadable 0; other people\'s, left as snapshots 3',
    ].sort());
    for (const link of [guide, docs, pages, app]) expect(await fileLinkById(f.store.db, link.id)).toEqual(expect.objectContaining({ kind: 'latest' }));
    expect((await fileLinkById(f.store.db, guide.id))!.pins).toBeUndefined();
    for (const link of [bobs, bobsAgent, goneTask, nobodys, gone]) expect(await fileLinkById(f.store.db, link.id)).toEqual(expect.objectContaining({ kind: 'snapshot', pins: link.pins }));
    // One audit row per converted link, naming its path and project, never its URL.
    const audits = await f.audits();
    expect(audits.map((row) => [row.principalId, row.scopeKey, row.detail.path]).sort()).toEqual(
      ['site/data/raw/pages', 'site/docs', 'site/docs/guide.md', 'site/src/app.ts'].map((path) => ['system:migration', `project:${f.project.id}`, path]));
    expect(JSON.stringify(audits)).not.toContain(guide.id);

    // Edits reach the converted links at the same URLs: a file's bytes, a folder's entries, data.
    expect((await f.change([{ op: 'write', path: 'site/docs/guide.md', text: '## Guide, edited\n' },
      { op: 'write', path: 'site/docs/later.md', text: 'later\n', expect: null },
      { op: 'write', path: 'site/data/raw/pages/c.txt', text: 'gamma\n', expect: null }])).status).toBe(200);
    expect((await f.shared(guide.id, '/raw')).text).toBe('## Guide, edited\n');
    expect((await f.shared(docs.id)).body.entries.map((entry: any) => entry.name)).toEqual(['guide.md', 'later.md']);
    expect((await f.shared(docs.id, '/raw?path=guide.md')).text).toBe('## Guide, edited\n');
    expect((await f.shared(pages.id)).body.entries.map((entry: any) => entry.name)).toEqual(['a.txt', 'b.csv', 'c.txt']);
    expect((await f.shared(pages.id, '/raw?path=c.txt')).text).toBe('gamma\n');
    // Everyone else's, and the gone one, still show what they pinned.
    expect((await f.shared(gone.id, '/raw')).text).toBe('soon gone\n');
    const before = (await f.shared(bobs.id, '/raw')).text;
    expect((await f.change([{ op: 'write', path: 'site/README.md', text: '# Changed\n' }])).status).toBe(200);
    expect((await f.shared(bobs.id, '/raw')).text).toBe(before);

    // Once: again changes nothing, and says nothing.
    const rows = await f.rows();
    const said = f.logs.length;
    expect(await f.convert()).toBeUndefined();
    expect(await f.rows()).toEqual(rows);
    expect(f.logs).toHaveLength(said);
    expect(await f.audits()).toHaveLength(4);
  }, 180_000);

  it('keeps an owner\'s snapshot where a Latest link already is, leaves for the next boot what it could not read, and goes back with its undo', async () => {
    const f = await fixture();
    const guide = await f.legacy('site/docs/guide.md', LATEST_LINKS_OWNER);
    const app = await f.legacy('site/src/app.ts', LATEST_LINKS_OWNER);
    const docs = await f.legacy('site/docs', LATEST_LINKS_OWNER);
    const bobs = await f.legacy('site/README.md', OTHER);
    await migrateFileShares(f.store.db, f.store);
    // Someone made a Latest link of app.ts since (the new default): both stay, and both URLs keep working.
    const latest = (await createFileLink(f.store.db, { projectId: f.project.id, path: 'site/src/app.ts', kind: 'latest', nodeKind: 'file', data: true, createdAt: Date.now(), createdBy: 'user:alice' })).link;
    // GitHub did not answer for docs this time: it is left as it is, and so is the marker.
    let failing = true;
    const real = filesPathCheck(f.store, f.files);
    const flaky = async (link: Parameters<typeof real>[0]) => link.path === 'site/docs' && failing ? 'unknown' as const : real(link);
    expect(await f.convert(flaky)).toEqual({ converted: 1, convertedViaAgents: 0, missing: 0, latestThere: 1, unresolved: 0, unreadable: 1, others: 1 });
    expect(await fileLinkById(f.store.db, app.id)).toEqual(expect.objectContaining({ kind: 'snapshot', pins: app.pins }));
    expect(await fileLinkById(f.store.db, latest.id)).toEqual(expect.objectContaining({ kind: 'latest' }));
    expect(await fileLinkById(f.store.db, docs.id)).toEqual(expect.objectContaining({ kind: 'snapshot' }));
    // The next boot finishes it, looking only at what it couldn't read.
    failing = false;
    expect(await f.convert(flaky)).toEqual({ converted: 1, convertedViaAgents: 0, missing: 0, latestThere: 0, unresolved: 0, unreadable: 0, others: 0 });
    expect(await f.convert(flaky)).toBeUndefined();
    expect(await f.audits()).toHaveLength(2);

    // Undo: each back as the snapshot it was, pins and all; the Latest link someone made stays.
    await revertOwnerLinksToLatest(f.store.db, f.store);
    for (const link of [guide, app, docs, bobs]) expect(await fileLinkById(f.store.db, link.id)).toEqual(expect.objectContaining({ kind: 'snapshot', pins: link.pins }));
    expect(await fileLinkById(f.store.db, latest.id)).toEqual(expect.objectContaining({ kind: 'latest' }));
    expect((await f.shared(guide.id, '/raw')).text).toBe('## Guide\n');
    // Undone, the conversion would run again (as on the way back up after a rollback).
    expect(await f.store.kvEntries('migration:file-links-owner-latest')).toEqual([]);

    // Composes with the release's own way down: converted links go back to the previous release as the snapshots they were.
    // (Up again, it decides again only the links its undo put back: app.ts and Bob's stay as they were decided.)
    expect(await f.convert()).toEqual({ converted: 2, convertedViaAgents: 0, missing: 0, latestThere: 0, unresolved: 0, unreadable: 0, others: 0 });
    await revertFileShares(f.store.db, f.store);
    for (const link of [guide, app, docs, bobs]) expect(JSON.parse((await f.store.kvGet(`file-share:${link.id}`))!)).toEqual(expect.objectContaining({ id: link.id, pins: link.pins }));
    // And up again: the same links, converted again.
    await migrateFileShares(f.store.db, f.store);
    expect(await f.convert()).toEqual({ converted: 2, convertedViaAgents: 0, missing: 0, latestThere: 0, unresolved: 0, unreadable: 0, others: 0 });
    expect(await fileLinkById(f.store.db, guide.id)).toEqual(expect.objectContaining({ kind: 'latest' }));
  }, 180_000);

  it('retries on later boots only the links it could not read: one whose file was missing stays a snapshot when something arrives at its path (CEO\'s re-review, item 5)', async () => {
    const f = await fixture();
    const docs = await f.legacy('site/docs', LATEST_LINKS_OWNER);
    const gone = await f.legacy('site/docs/guide.md', LATEST_LINKS_OWNER);
    await migrateFileShares(f.store.db, f.store);
    expect((await f.change([{ op: 'delete', path: 'site/docs/guide.md' }])).status).toBe(200);
    let failing = true;
    const real = filesPathCheck(f.store, f.files);
    const flaky = async (link: Parameters<typeof real>[0]) => link.path === 'site/docs' && failing ? 'unknown' as const : real(link);
    // First run: docs can't be read (the marker waits); guide.md isn't there: decided, it stays the snapshot it is.
    expect(await f.convert(flaky)).toEqual(expect.objectContaining({ converted: 0, unreadable: 1, missing: 1 }));
    // Then another file arrives at its path.
    expect((await f.change([{ op: 'write', path: 'site/docs/guide.md', text: 'someone else\'s\n', expect: null }])).status).toBe(200);
    failing = false;
    expect(await f.convert(flaky)).toEqual(expect.objectContaining({ converted: 1, unreadable: 0, missing: 0 }));
    expect(await fileLinkById(f.store.db, docs.id)).toEqual(expect.objectContaining({ kind: 'latest' }));
    expect(await fileLinkById(f.store.db, gone.id)).toEqual(expect.objectContaining({ kind: 'snapshot', pins: gone.pins }));
    expect(await f.convert(flaky)).toBeUndefined();
    // A rollback and up again: still only what its undo put back.
    await revertFileShares(f.store.db, f.store);
    await migrateFileShares(f.store.db, f.store);
    expect(await f.convert()).toEqual(expect.objectContaining({ converted: 1, missing: 0 }));
    expect(await fileLinkById(f.store.db, gone.id)).toEqual(expect.objectContaining({ kind: 'snapshot', pins: gone.pins }));
  }, 180_000);

  it('converts only the links there at its first run: a version the owner shares after it stays a snapshot, on every later boot and after a rollback', async () => {
    const f = await fixture();
    const docs = await f.legacy('site/docs', LATEST_LINKS_OWNER);
    await migrateFileShares(f.store.db, f.store);
    // GitHub does not answer for docs at the first run: the marker waits for the next boot.
    let failing = true;
    const real = filesPathCheck(f.store, f.files);
    const flaky = async (link: Parameters<typeof real>[0]) => link.path === 'site/docs' && failing ? 'unknown' as const : real(link);
    expect(await f.convert(flaky)).toEqual(expect.objectContaining({ converted: 0, unreadable: 1 }));
    // Then the owner deliberately shares this version of a file (Share this version).
    const pinned = (await f.files.snapshot(f.project.id, 'site/src/app.ts', { data: true })).pins;
    const version = (await createFileLink(f.store.db, { projectId: f.project.id, path: 'site/src/app.ts', kind: 'snapshot', nodeKind: 'file', pins: pinned,
      data: true, createdAt: Date.now() + 1, createdBy: LATEST_LINKS_OWNER })).link;
    // A later boot finishes what was left (docs), and leaves the new snapshot as it is.
    failing = false;
    expect(await f.convert(flaky)).toEqual(expect.objectContaining({ converted: 1, unreadable: 0 }));
    expect(await fileLinkById(f.store.db, docs.id)).toEqual(expect.objectContaining({ kind: 'latest' }));
    expect(await fileLinkById(f.store.db, version.id)).toEqual(expect.objectContaining({ kind: 'snapshot', pins: pinned }));
    // A rollback and the way up again: the links of the first run convert again, the later one never.
    await revertFileShares(f.store.db, f.store);
    await migrateFileShares(f.store.db, f.store);
    expect(await f.convert()).toEqual(expect.objectContaining({ converted: 1 }));
    expect(await fileLinkById(f.store.db, docs.id)).toEqual(expect.objectContaining({ kind: 'latest' }));
    expect(await fileLinkById(f.store.db, version.id)).toEqual(expect.objectContaining({ kind: 'snapshot', pins: pinned }));
  }, 180_000);
});
