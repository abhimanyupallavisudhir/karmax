import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { backfillFromPathHash, insertFileActivity, migrateFileActivity, revertFromPathHash, FROM_PATH_HASH_DONE } from '../src/store/file-activity.js';
import { createFileLink, convertLinkToLatest, fileLinkById, migrateFileShares } from '../src/store/file-shares.js';
import { recordGitLandings } from '../src/world/git-file-activity.js';
import { projectRepositoryCredential, type ProjectFiles } from '../src/world/project-files.js';
import { FOLLOW_ROUNDS } from '../src/platform/file-link-follow.js';

/**
 * A Latest link follows its file, not its path (review of #1368, item 4b; wiki
 * features/project-files § Sharing): through what a task's landing (a commit's
 * own diff) and a data publication changed, from the file activity log — an
 * edit, a rename, a folder's move are followed; a delete, a delete and a new
 * file at the path, something arriving at it answer as an unknown link and end
 * it; a folded version (past 20,000 rows) is looked at. The cursor moves by
 * compare-and-set, a replay too long for one serve shows nothing, a link made
 * Latest at cut-over starts at its conversion, and the backfill of old moves
 * is batched, resumable and undone. Real "GitHub" remotes, real restic data, a
 * real gateway; SQLite, or PostgreSQL 16 with KARMAX_TEST_POSTGRES_URL.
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

describe.each(backends)('Latest links follow their file ($name)', ({ postgres }) => {
  async function fixture() {
    const f = await projectFilesFixture(cleanups, postgres ? { store: await postgresStore() } : {});
    await f.store.kvSet(`conversation-sharing:organization:${f.project.organizationId}`, 'enabled');
    const maintainer = await f.tokenFor(['project:files:read', 'project:files:write', 'repository:read', 'project:settings:read', 'project:settings:write',
      'merge-into:main', 'project:files:share']);
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`${f.server.url}${route}`, { method, headers: { authorization: `Bearer ${maintainer}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await response.text();
      let json: any; try { json = JSON.parse(text); } catch { json = text; }
      return { status: response.status, body: json, text };
    };
    const files = (f.gateway as unknown as { projectFiles(): ProjectFiles }).projectFiles();
    /** A Latest link made through the API: its id. */
    const latest = async (filesPath: string) => {
      const made = await call('POST', `/api/projects/${f.project.id}/file-shares?path=${encodeURIComponent(filesPath)}`, { kind: 'latest' });
      expect(made.status).toBe(200);
      return String(made.body.links.find((link: any) => link.kind === 'latest').url).split('/').pop()!;
    };
    const serve = (id: string, query = '/raw') => call('GET', `/api/shared-files/${id}${query}`);
    const unknown = async () => (await serve('x'.repeat(43), '')).body;
    // A task's landing: a commit pushed to the repository, logged from its own diff as the merge activity logs it.
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-follow-'));
    cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
    sh(work, 'clone', '-q', f.site.bare, 'site');
    const clone = path.join(work, 'site');
    const task = await f.store.createTask({ projectId: f.project.id, title: 'Land', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } as any });
    const land = async (message: string, change: (dir: string) => void, options: { log?: boolean } = {}) => {
      // Landings a millisecond apart at least: the log orders versions by time.
      await new Promise((resolve) => setTimeout(resolve, 3));
      change(clone);
      sh(clone, 'add', '-A'); sh(clone, 'commit', '-qm', message);
      const commit = sh(clone, 'rev-parse', 'HEAD').trim();
      sh(clone, 'push', '-q', 'origin', 'main');
      await recordGitLandings({ store: f.store, gitCredential: projectRepositoryCredential(f.store, {}) },
        { projectId: f.project.id, actor: `task:${task.id}`, via: 'task', landings: [{ repository: 'site', branch: 'main', commit }] });
      // A commit the log never saw (its rows lost): the repository has it, the log does not.
      if (options.log === false) await f.store.db.prepare('DELETE FROM file_activity WHERE version = ?').run(commit);
      return commit;
    };
    const write = (file: string, text: string) => (dir: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
    const remove = (file: string) => (dir: string) => fs.rmSync(path.join(dir, file), { recursive: true });
    const rename = (from: string, to: string) => (dir: string) => { fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true }); fs.renameSync(path.join(dir, from), path.join(dir, to)); };
    const link = (id: string) => fileLinkById(f.store.db, id);
    const ended = async (id: string) => f.store.db.prepare('SELECT endedAt, endedWhy FROM file_links WHERE id = ?').get(id) as Promise<{ endedAt: number | null; endedWhy: string | null }>;
    return { ...f, maintainer, call, files, latest, serve, unknown, land, write, remove, rename, link, ended, clone };
  }

  it('follows an edit, a rename and a folder\'s move made by landings; the share dialog shows the link where its file is', async () => {
    const f = await fixture();
    const guide = await f.latest('site/docs/guide.md');
    const docs = await f.latest('site/docs');
    await f.land('edit', f.write('docs/guide.md', '## Guide, edited\n'));
    expect((await f.serve(guide)).text).toBe('## Guide, edited\n');
    await f.land('rename', f.rename('docs/guide.md', 'docs/handbook.md'));
    expect((await f.serve(guide)).text).toBe('## Guide, edited\n');
    expect(await f.link(guide)).toEqual(expect.objectContaining({ path: 'site/docs/handbook.md', followPath: 'site/docs/handbook.md' }));
    // Something new where it was is not it.
    await f.land('a new guide', f.write('docs/guide.md', 'another file\n'));
    expect((await f.serve(guide)).text).toBe('## Guide, edited\n');
    // The folder moves (one row for the folder): the file link and the folder link both follow.
    await f.land('move the folder', f.rename('docs', 'manual/docs'));
    expect((await f.serve(guide)).text).toBe('## Guide, edited\n');
    expect((await f.serve(docs, '')).body.entries.map((entry: any) => entry.name).sort()).toEqual(['guide.md', 'handbook.md']);
    expect(await f.link(guide)).toEqual(expect.objectContaining({ path: 'site/manual/docs/handbook.md' }));
    const dialog = await f.call('GET', `/api/projects/${f.project.id}/file-shares?path=${encodeURIComponent('site/manual/docs/handbook.md')}`);
    expect(dialog.body.links.map((entry: any) => entry.kind)).toEqual(['latest']);
  }, 180_000);

  it('answers a deleted file, a delete and a new file at its path, and something arriving where it was as an unknown link, and ends it', async () => {
    const f = await fixture();
    const unknown = await f.unknown();
    const readme = await f.latest('site/README.md');
    const app = await f.latest('site/src/app.ts');
    const weird = await f.latest('site/src/weird name #1.txt');
    // Deleted.
    await f.land('delete the readme', f.remove('README.md'));
    expect(await f.serve(readme)).toEqual(expect.objectContaining({ status: 404, body: unknown }));
    expect(await f.ended(readme)).toEqual(expect.objectContaining({ endedWhy: 'left' }));
    // Deleted, then a new file at its path: never the new one.
    await f.land('delete app', f.remove('src/app.ts'));
    await f.land('a new app', f.write('src/app.ts', 'export const answer = 43;\n'));
    expect(await f.serve(app)).toEqual(expect.objectContaining({ status: 404, body: unknown }));
    // A path shared anew: a new link opens the new file.
    const again = await f.latest('site/src/app.ts');
    expect((await f.serve(again)).text).toBe('export const answer = 43;\n');
    // Something moved (or added) onto its path while the log says it was still there (the log missed its leaving).
    const placeRows = { projectId: f.project.id, place: 'site', actor: `user:alice`, via: 'files' as const };
    await insertFileActivity(f.store.db, { ...placeRows, version: 'c'.repeat(40), at: Date.now(),
      changes: [{ path: 'src/weird name #1.txt', op: 'move', fromPath: 'src/other.txt', kind: 'file' }] });
    expect(await f.serve(weird)).toEqual(expect.objectContaining({ status: 404, body: unknown }));
    const docs = await f.latest('site/docs/guide.md');
    await insertFileActivity(f.store.db, { ...placeRows, version: 'd'.repeat(40), at: Date.now() + 1, changes: [{ path: 'docs/guide.md', op: 'add', kind: 'file' }] });
    expect(await f.serve(docs)).toEqual(expect.objectContaining({ status: 404, body: unknown }));
    // A folder moved onto a folder above it.
    const guide = await f.latest('site/docs/guide.md');
    expect((await f.serve(guide)).status).toBe(200);
    await insertFileActivity(f.store.db, { ...placeRows, version: 'a'.repeat(40), at: Date.now() + 2, changes: [{ path: 'docs', op: 'move', fromPath: 'elsewhere', kind: 'folder' }] });
    expect(await f.serve(guide)).toEqual(expect.objectContaining({ status: 404, body: unknown }));
  }, 180_000);

  it('looks at a folded version: served where the file is still in it, an unknown link where it is gone', async () => {
    const f = await fixture();
    const unknown = await f.unknown();
    const a = await f.latest('site/data/raw/pages/a.txt');
    const b = await f.latest('site/data/raw/pages/b.csv');
    /** A publication of the data (outside Files), its rows then folded as a version past 20,000 changes is: one row for `pages`. */
    const publish = async (corpus: Record<string, string>) => {
      await new Promise((resolve) => setTimeout(resolve, 3));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-publish-'));
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      for (const [file, text] of Object.entries(corpus)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); }
      const revision = await f.resources.importDirectory(f.data.id, dir, { actor: 'task:t1', via: 'task' });
      const at = Number((await f.store.db.prepare('SELECT MAX(at) AS at FROM file_activity WHERE version = ?').get(revision.id) as { at: number }).at);
      await f.store.db.prepare('DELETE FROM file_activity WHERE version = ?').run(revision.id);
      await insertFileActivity(f.store.db, { projectId: f.project.id, place: f.data.id, version: revision.id, at, actor: 'task:t1', via: 'task', folded: true,
        changes: [{ path: 'pages', op: 'change', kind: 'folder' }] });
      return revision;
    };
    // b.csv changed, a.txt as it was: both still there.
    await publish({ 'pages/a.txt': 'alpha\n', 'pages/b.csv': 'x,y\n3,4\n', 'big.bin': 'small now' });
    expect((await f.serve(a)).text).toBe('alpha\n');
    expect((await f.serve(b)).text).toBe('x,y\n3,4\n');
    // a.txt gone in one folded version, a new a.txt in the next: never the new one.
    await publish({ 'pages/b.csv': 'x,y\n3,4\n' });
    await publish({ 'pages/a.txt': 'a new alpha\n', 'pages/b.csv': 'x,y\n3,4\n' });
    expect(await f.serve(a)).toEqual(expect.objectContaining({ status: 404, body: unknown }));
    expect((await f.serve(b)).text).toBe('x,y\n3,4\n');
  }, 180_000);

  it('replays a long history in bounded rounds: never another file, caught up over serves; concurrent serves advance its cursor once', async () => {
    const f = await fixture();
    const unknown = await f.unknown();
    const guide = await f.latest('site/docs/guide.md');
    // The file is renamed through more hops than one serve replays, each a version of its own; meanwhile its old path holds another file.
    const hops = FOLLOW_ROUNDS + 6;
    await f.land('renamed many times, and a new guide', (dir) => { f.rename('docs/guide.md', `docs/g${hops}.md`)(dir); f.write('docs/guide.md', 'not the shared one\n')(dir); }, { log: false });
    const start = Date.now();
    for (let hop = 1; hop <= hops; hop++)
      await insertFileActivity(f.store.db, { projectId: f.project.id, place: 'site', version: `${hop}`.padStart(40, 'e'), at: start + hop, actor: 'task:t1', via: 'task',
        changes: [{ path: `docs/g${hop}.md`, op: 'move', fromPath: hop === 1 ? 'docs/guide.md' : `docs/g${hop - 1}.md`, kind: 'file' },
          ...(hop === 1 ? [{ path: 'docs/guide.md', op: 'add' as const, kind: 'file' as const }] : [])] });
    // The first serve cannot catch up: it shows nothing (never what is at the path it has reached, nor the new guide) and keeps its progress.
    expect(await f.serve(guide)).toEqual(expect.objectContaining({ status: 404, body: unknown }));
    const halfway = await f.link(guide);
    expect(halfway?.followAt).toBe(start + FOLLOW_ROUNDS);
    expect(halfway?.followPath).toBe(`site/docs/g${FOLLOW_ROUNDS}.md`);
    // The next finishes it.
    expect((await f.serve(guide)).text).toBe('## Guide\n');
    expect(await f.link(guide)).toEqual(expect.objectContaining({ path: `site/docs/g${hops}.md`, followAt: start + hops }));
    // Two serves at once after another rename: both serve it, and the cursor moves forward once, to where both found it.
    await f.land('renamed once more', f.rename(`docs/g${hops}.md`, 'docs/final.md'));
    const [one, two] = await Promise.all([f.serve(guide), f.serve(guide)]);
    expect([one.text, two.text]).toEqual(['## Guide\n', '## Guide\n']);
    const after = await f.link(guide);
    expect(after).toEqual(expect.objectContaining({ path: 'site/docs/final.md', followPath: 'site/docs/final.md' }));
    expect(after!.followAt).toBeGreaterThan(start + hops);
    // A serve holding the old cursor cannot move it back.
    const stale = await f.store.db.prepare('UPDATE file_links SET followPath = ?, followAt = ? WHERE id = ? AND followAt = ?').run('site/docs/guide.md', start, guide, start + hops);
    expect(Number(stale.changes)).toBe(0);
  }, 180_000);

  it('starts a link made Latest at cut-over at its conversion, and a link Files moves at that move', async () => {
    const f = await fixture();
    // A snapshot link of guide.md; then, before the conversion, the file is deleted and made anew (as tavya.io's links lived before the log).
    const pins = (await f.files.snapshot(f.project.id, 'site/docs/guide.md', { data: true })).pins;
    const snapshot = (await createFileLink(f.store.db, { projectId: f.project.id, path: 'site/docs/guide.md', kind: 'snapshot', nodeKind: 'file', pins, data: true,
      createdAt: Date.now() - 60_000, createdBy: 'user:alice' })).link;
    await f.land('delete the guide', f.remove('docs/guide.md'));
    await f.land('a guide again', f.write('docs/guide.md', '## Guide, again\n'));
    await new Promise((resolve) => setTimeout(resolve, 3));
    expect(await convertLinkToLatest(f.store.db, f.store, snapshot.id)).toBe('converted');
    expect((await f.serve(snapshot.id)).text).toBe('## Guide, again\n');
    // Files moves it: the link follows (releaseFileShares), and the log's row of that move does not end it.
    expect((await f.call('POST', `/api/projects/${f.project.id}/files/changes`, { changes: [{ op: 'move', from: 'site/docs/guide.md', to: 'site/docs/moved.md' }] })).status).toBe(200);
    expect((await f.serve(snapshot.id)).text).toBe('## Guide, again\n');
    expect(await f.link(snapshot.id)).toEqual(expect.objectContaining({ path: 'site/docs/moved.md', followPath: 'site/docs/moved.md' }));
  }, 180_000);

  it('backfills old moves\' hashes in batches, resumably, serving nothing until done; undone and done again', async () => {
    const f = await fixture();
    // As a release before the column: no fromPathHash, no index, no marker, and a log with rows.
    await insertFileActivity(f.store.db, { projectId: f.project.id, place: 'site', version: 'b'.repeat(40), at: 1, actor: 'task:t1', via: 'task', changes: [{ path: 'old.txt', op: 'add', kind: 'file' }] });
    await revertFromPathHash(f.store.db, f.store);
    await migrateFileShares(f.store.db, f.store);
    await migrateFileActivity(f.store.db, f.store);
    expect(await f.store.kvGet(FROM_PATH_HASH_DONE)).toBeUndefined();
    const guide = await f.latest('site/docs/guide.md');
    const unknown = await f.unknown();
    await f.land('rename', f.rename('docs/guide.md', 'docs/handbook.md'));
    // Its move logged before the column existed: no hash yet.
    await f.store.db.prepare('UPDATE file_activity SET fromPathHash = NULL').run();
    // Until the backfill is done, nothing is served (a move without its hash could not be found), and nothing ends.
    expect(await f.serve(guide)).toEqual(expect.objectContaining({ status: 404, body: unknown }));
    expect((await f.link(guide))?.endedAt).toBeUndefined();
    // Batched and resumable: a run that stops after its first batch goes on from its cursor.
    for (let i = 0; i < 250; i++) await insertFileActivity(f.store.db, { projectId: f.project.id, place: 'site', version: `${i}`.padStart(40, 'f'), at: 1_000 + i,
      actor: 'task:t1', via: 'task', changes: [{ path: `old/n${i}.txt`, op: 'add', kind: 'file' }] });
    let sets = 0;
    const stopping = { kvGet: (key: string) => f.store.kvGet(key), kvDelete: (key: string) => f.store.kvDelete(key),
      kvSet: async (key: string, value: string) => { await f.store.kvSet(key, value); if (++sets === 1) throw new Error('stopped'); } };
    await expect(backfillFromPathHash(f.store.db, stopping, { batch: 100 })).rejects.toThrow('stopped');
    const stoppedAt = await f.store.kvGet('migration:file-activity-from-hash:cursor');
    expect(stoppedAt).toBeTruthy();
    expect(await f.serve(guide)).toEqual(expect.objectContaining({ status: 404, body: unknown }));
    const done = await backfillFromPathHash(f.store.db, f.store, { batch: 100 });
    const total = Number((await f.store.db.prepare('SELECT COUNT(*) AS n FROM file_activity').get() as { n: number }).n);
    // Went on from its cursor: the first batch is not read again.
    expect(done!.rows).toBe(total - 100);
    expect(Number((await f.store.db.prepare('SELECT COUNT(*) AS n FROM file_activity WHERE fromPath IS NOT NULL AND fromPathHash IS NULL').get() as { n: number }).n)).toBe(0);
    expect(await backfillFromPathHash(f.store.db, f.store)).toBeUndefined();
    expect((await f.serve(guide)).text).toBe('## Guide\n');
    // Down: the index and the columns go (the log's and the links' cursors); up again: the same, each link starting from where it is, as of the way up.
    await revertFromPathHash(f.store.db, f.store);
    const columns = async (table: string) => (await f.store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name.toLowerCase());
    expect(await columns('file_activity')).not.toContain('frompathhash');
    expect(await columns('file_links')).not.toContain('followat');
    await migrateFileShares(f.store.db, f.store);
    await migrateFileActivity(f.store.db, f.store);
    expect(await backfillFromPathHash(f.store.db, f.store)).toEqual(expect.objectContaining({ moves: 1 }));
    expect((await f.serve(guide)).text).toBe('## Guide\n');
  }, 180_000);
});
