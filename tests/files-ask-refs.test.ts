import crypto from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { PASSWORD, peopleFilesFixture } from './helpers/people-files-fixture.js';
import { fileShareRoots } from '../src/platform/authz/rules/file-shares.js';
import { projectScope } from '../src/platform/authorization.js';
import { resolvePrincipal } from '../src/platform/authz/principal.js';
import { putFileText } from '../src/store/file-search.js';
import { derivedSource } from '../src/domain/derivatives.js';
import { partsHolding } from '../src/world/resources.js';
import { FILES_READ_LIMITS, PROJECT_FILE_REFS_MAX, parseProjectFileRefs, projectFilesPrompt, ProjectFileRefsError, readProjectFilesRoute } from '../src/domain/project-file-ref.js';

/**
 * Files handed to agents (wiki features/project-files § Ask and tasks on
 * files): the one reference shape, the JSON read route agents use without a
 * computer (`GET …/files/read`, the read_project_files tool), references
 * checked for whoever creates the task, and a task's agent reaching its
 * person's shares in the projects its files are in — and nowhere else. Real
 * bare "GitHub" remotes, real restic data, a real gateway.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const backends = [{ name: 'SQLite', postgres: false }, ...(postgresUrl ? [{ name: 'PostgreSQL', postgres: true }] : [])];

/** A schema of its own on the test PostgreSQL server, dropped after the test. */
async function postgresStore(): Promise<string> {
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
  const url = new URL(postgresUrl!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
}

describe('the reference shape', () => {
  it('is checked and written one way: paths normalized, duplicates dropped, unknown fields left out, at most 50', () => {
    expect(parseProjectFileRefs(undefined)).toBeUndefined();
    expect(parseProjectFileRefs([])).toBeUndefined();
    expect(parseProjectFileRefs([{ projectId: 'p1', path: '/site//docs/', extra: 1 }, { projectId: 'p1', path: 'site/docs' }, { projectId: 'p1', path: '', kind: 'folder' }]))
      .toEqual([{ projectId: 'p1', path: 'site/docs' }, { projectId: 'p1', path: '', kind: 'folder' }]);
    for (const bad of ['x', [{ path: 'a' }], [{ projectId: 'p1', path: '../etc' }], [{ projectId: 'p 1', path: 'a' }], [{ projectId: 'p1', path: 'a', kind: 'disk' }]])
      expect(() => parseProjectFileRefs(bad), JSON.stringify(bad)).toThrow(ProjectFileRefsError);
    expect(() => parseProjectFileRefs(Array.from({ length: PROJECT_FILE_REFS_MAX + 1 }, (_, i) => ({ projectId: 'p1', path: `f${i}` })))).toThrow(/At most 50/);
  });

  it('tells the agent what was attached and how to read it, and builds the tool\'s route', () => {
    const refs = [{ projectId: 'p1', path: 'Reports', kind: 'folder' as const }];
    const prompt = projectFilesPrompt(refs, { computerless: true, projectNames: { p1: 'Drive' } });
    expect(prompt).toContain('Files attached');
    expect(prompt).toContain('folder `Reports` in project "Drive" (p1)');
    expect(prompt).toContain('read_project_files');
    expect(projectFilesPrompt(undefined, { computerless: true })).toBe('');
    expect(projectFilesPrompt(refs, { computerless: false, projectId: 'p1' })).toContain('also in your world');
    expect(readProjectFilesRoute({ project_id: 'p1', path: 'a b/c.txt', offset: 10, length: 5.7, recursive: true, extracted: false }))
      .toBe('/api/projects/p1/files/read?path=a+b%2Fc.txt&offset=10&length=5&recursive=1');
  });
});

describe('the parts of on-demand data a task with files fetches', () => {
  it('are the top-level folders holding them, `.` for files beside those, every part for the mount or above it', () => {
    const names = ['.', 'gretil', 'mt', 'ocr'];
    expect(partsHolding(['data/raw/ocr/page-1.txt', 'data/raw/ocr', 'data/raw/README.md'], 'data/raw', names)).toEqual(['.', 'ocr']);
    expect(partsHolding(['data/raw'], 'data/raw', names)).toEqual(names);
    expect(partsHolding(['data'], 'data/raw', names)).toEqual(names);
    expect(partsHolding([''], 'data/raw', names)).toEqual(names);
    expect(partsHolding(['src/app.ts', 'data/rawer/x', 'data/other'], 'data/raw', names)).toEqual([]);
    expect(partsHolding(['mt/x.txt'], '.', names)).toEqual(['mt']);
  });
});

describe.each(backends)('reading Files as JSON (GET …/files/read, $name)', ({ postgres }) => {
  it('lists folders a page at a time, walks them, reads text and byte ranges, and stays within its limits', { timeout: 60_000 }, async () => {
    const f = await projectFilesFixture(cleanups, { files: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`many/f${i}.txt`, `file ${i}\n`])),
      ...(postgres ? { store: await postgresStore() } : {}) });
    const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
    const read = async (query: string, token = maintainer) => {
      const response = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/read?${query}`, { headers: { authorization: `Bearer ${token}` } });
      return { status: response.status, body: await response.json() as any };
    };
    // A folder: its entries, a page at a time.
    const first = await read('path=site/many&length=2');
    expect(first).toEqual({ status: 200, body: { path: 'site/many', kind: 'folder', total: 5,
      entries: [{ name: 'f0.txt', kind: 'file', size: 7, modified: expect.any(Number) }, { name: 'f1.txt', kind: 'file', size: 7, modified: expect.any(Number) }], next: 2 } });
    const last = await read('path=site/many&offset=4');
    expect(last.body.entries.map((entry: any) => entry.name)).toEqual(['f4.txt']);
    expect(last.body.next).toBeUndefined();
    // Recursive: every file under it, data mounted inside included.
    const walked = await read('path=site&recursive=1&length=1000');
    expect(walked.body).toMatchObject({ path: 'site', kind: 'folder', recursive: true });
    expect(walked.body.files.map((file: any) => file.path)).toEqual(expect.arrayContaining(['README.md', 'many/f3.txt', 'data/raw/pages/a.txt', 'data/raw/big.bin']));
    // A text file in Git, whole; and from a byte on.
    expect((await read('path=site/README.md')).body).toEqual({ path: 'site/README.md', kind: 'file', size: 40, version: expect.any(String), place: 'site',
      offset: 0, length: 40, encoding: 'utf8', content: '# Site\n\nSee [the guide](docs/guide.md).\n' });
    const tail = await read('path=site/README.md&offset=8&length=3');
    expect(tail.body).toMatchObject({ offset: 8, length: 3, content: 'See', next: 11 });
    // Data, read natively: a range from the middle of a file, exactly those bytes.
    const csv = await read('path=site/data/raw/pages/b.csv&offset=4&length=3');
    expect(csv.body).toMatchObject({ place: f.data.id, offset: 4, length: 3, encoding: 'utf8', content: '1,2' });
    // Not text: said, never dumped; asked as base64, the bytes of the range.
    const big = f.corpus.find((file) => file.path === 'big.bin')!.data;
    expect((await read('path=site/data/raw/big.bin')).body).toMatchObject({ binary: true, encoding: 'binary', size: big.length });
    const ranged = await read('path=site/data/raw/big.bin&offset=250000&length=100&encoding=base64');
    expect(Buffer.from(ranged.body.content, 'base64')).toEqual(big.subarray(250_000, 250_100));
    // One read holds at most 256 KiB.
    const capped = await read('path=site/data/raw/big.bin&length=99999999&encoding=base64');
    expect(capped.body.length).toBe(FILES_READ_LIMITS.bytes);
    expect(capped.body.next).toBe(FILES_READ_LIMITS.bytes);
    expect((await read('path=site/README.md&offset=999')).status).toBe(400);
    expect((await read('path=site/README.md&offset=-1')).status).toBe(400);
    expect((await read('path=site/nope.md')).status).toBe(404);
    // What Search's extractors kept of a file: its text, a page at a time.
    const node = await (await f.get('site/README.md', maintainer)).json();
    await putFileText(f.store.db, { organizationId: f.project.organizationId!, source: derivedSource('git', node.version)!, extractor: 'pdf', text: 'Page one says hello.' });
    expect((await read('path=site/README.md&extracted=1&offset=9&length=4')).body).toMatchObject({ extracted: true, extractors: ['pdf'], chars: 20, offset: 9, text: 'says', next: 13 });
    expect((await read('path=site/README.md')).body.extracted).toBe(true);
    expect((await read('path=site/src/app.ts&extracted=1')).body).toMatchObject({ extracted: false });
    // Data needs project:settings:read, as for every Files route.
    const reader = await f.tokenFor(['repository:read']);
    expect((await read('path=site/data/raw/pages/a.txt', reader)).status).toBe((await f.get('site/data/raw/pages/a.txt', reader, true)).status);
    expect((await read('path=site/data/raw/pages/a.txt', reader)).status).toBe(403);
    expect((await read('path=site/README.md', reader)).status).toBe(200);
  });
});

describe('files handed to a task', () => {
  async function fixture() {
    const f = await peopleFilesFixture(cleanups);
    expect((await f.change('grace', f.shared.id, [{ op: 'mkdir', path: 'Reports' }, { op: 'mkdir', path: 'Secret' }])).status).toBe(200);
    expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'Reports/q3.md', text: 'Revenue grew 12% in Q3.\n', expect: null },
      { op: 'write', path: 'Secret/plan.md', text: 'Acquire the rival.\n', expect: null }])).status).toBe(200);
    /** Someone signed in, with a project of their own; Reports is shared with them to view. */
    const sharedWith = async (name: string, email: string, organization: { id: string } | undefined) => {
      const user = await f.identity.createUser({ name, email, password: PASSWORD });
      await (f.identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(user.id);
      let own;
      if (organization) {
        // A member of Acme who works only in a project of their own.
        await f.store.setOrganizationMembership(organization.id, user.id, 'member');
        own = await f.store.createProject(`${name}'s notes`, {}, organization.id, { creator: user.id });
        await f.authorization.grant('system:test', { principalId: `user:${user.id}`, scopeKey: projectScope(own.id), profileId: 'developer' });
      } else {
        // Someone of another organization, their own.
        const theirs = await f.store.createOrganization({ name: `${name} Co`, ownerUserId: user.id });
        await f.authorization.bootstrapOrganizationOwner('system:test', user.id, theirs.id);
        own = await f.store.createProject(`${name}'s notes`, {}, theirs.id, { creator: user.id });
      }
      expect((await f.call('grace', 'POST', `/api/projects/${f.shared.id}/file-shares/people`, { path: 'Reports', people: [email], access: 'read' })).status).toBe(200);
      const cookie = await f.signIn(email);
      const call = async (method: string, route: string, body?: unknown) => {
        const response = await fetch(`${f.server.url}${route}`, { method, headers: { cookie, origin: f.server.url,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
        const text = await response.text();
        let json: any; try { json = JSON.parse(text); } catch { json = text; }
        return { status: response.status, body: json };
      };
      const draft = (projectFiles: unknown) => call('POST', `/api/projects/${own.id}/tasks`, { draft: true, prompt: 'About these', projectFiles });
      return { user, own, call, draft };
    };
    const sam = await sharedWith('Sam', 'sam@example.test', f.organization);
    const priya = await sharedWith('Priya', 'priya@elsewhere.test', undefined);
    const grace = (projectFiles: unknown) => f.call('grace', 'POST', `/api/projects/${f.shared.id}/tasks`, { draft: true, prompt: 'About these', projectFiles });
    // A task's agent, as a turn's token names it: its own project and organization.
    const agentToken = async (task: { id: string; projectId: string }, caps: string[] = ['*']) => (await f.tokens.mint({ taskId: task.id, profileId: 'developer',
      principal: `task:${task.id}`, projectId: task.projectId, organizationId: (await f.store.getProject(task.projectId))!.organizationId!, ceiling: caps, grantorCaps: caps })).token;
    const read = async (token: string, at: string) => {
      const response = await fetch(`${f.server.url}/api/projects/${f.shared.id}/files/read?path=${encodeURIComponent(at)}`, { headers: { authorization: `Bearer ${token}` } });
      return { status: response.status, body: await response.json() as any };
    };
    const roots = async (token: string) => fileShareRoots((f.gateway as any).authz, await resolvePrincipal(f.store, (await f.tokens.verify(token))!), f.shared.id);
    return { ...f, sam, priya, grace, agentToken, read, roots };
  }

  it('keeps each one its creator can read, filled in; anything else is refused naming nothing more', { timeout: 120_000 }, async () => {
    const f = await fixture();
    const reports = (await f.list('grace', f.shared.id, 'Reports')).body;
    // A member: kind, place and version filled in.
    const made = await f.grace([{ projectId: f.shared.id, path: '/Reports/' }, { projectId: f.shared.id, path: 'Reports/q3.md' }]);
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body.params.projectFiles).toEqual([
      { projectId: f.shared.id, path: 'Reports', kind: 'folder', place: reports.source.id, version: reports.source.revisionId },
      { projectId: f.shared.id, path: 'Reports/q3.md', kind: 'file', place: reports.source.id, version: reports.source.revisionId }]);
    // Inside params too (the task form sends it there).
    const inParams = await f.call('grace', 'POST', `/api/projects/${f.shared.id}/tasks`, { draft: true, params: { prompt: 'x', projectFiles: [{ projectId: f.shared.id, path: 'Secret' }] } });
    expect(inParams.body.params.projectFiles).toEqual([expect.objectContaining({ path: 'Secret', kind: 'folder' })]);
    // Someone holding only a share, in a project of their own: what is inside it, without the data's id.
    const his = await f.sam.draft([{ projectId: f.shared.id, path: 'Reports/q3.md' }]);
    expect(his.status, JSON.stringify(his.body)).toBe(200);
    expect(his.body.params.projectFiles).toEqual([{ projectId: f.shared.id, path: 'Reports/q3.md', kind: 'file' }]);
    // Outside the share, or nothing there at all: the same answer.
    const outside = await f.sam.draft([{ projectId: f.shared.id, path: 'Secret/plan.md' }]);
    const nothing = await f.sam.draft([{ projectId: f.shared.id, path: 'Reports/nope.md' }]);
    expect([outside.status, nothing.status]).toEqual([404, 404]);
    expect(outside.body.error).toBe('Nothing you can read at “Secret/plan.md”');
    expect(JSON.stringify(outside.body)).not.toContain('Acquire');
    expect((await f.sam.draft([{ projectId: 'project_nope', path: 'x' }])).status).toBe(404);
    // Someone of another organization reads the share, but a task of theirs could not (its agent is bound to their organization): said.
    const elsewhere = await f.priya.draft([{ projectId: f.shared.id, path: 'Reports/q3.md' }]);
    expect([elsewhere.status, elsewhere.body.error]).toEqual([400, '“Reports/q3.md” is in another organization: an agent here can\'t read it. Ask or start the task there.']);
    expect((await f.priya.draft([{ projectId: f.shared.id, path: 'Secret/plan.md' }])).status).toBe(404);
    // Malformed, or too many.
    expect((await f.grace([{ projectId: f.shared.id, path: '../x' }])).status).toBe(400);
    expect((await f.grace(Array.from({ length: 51 }, (_, i) => ({ projectId: f.shared.id, path: `f${i}` })))).status).toBe(400);
    // An edit of a draft's params keeps the shape too.
    const patched = await f.sam.call('PATCH', `/api/tasks/${his.body.id}/params`, { params: { projectFiles: [{ path: 'x' }] } });
    expect([patched.status >= 400, patched.body.error]).toEqual([true, 'Each of projectFiles is {projectId, path, place?, version?, kind?: file | folder}']);
  });

  it('lets a task\'s agent reach its person\'s shares in a project its files are in, and nowhere else', { timeout: 120_000 }, async () => {
    const f = await fixture();
    const attached = await f.sam.draft([{ projectId: f.shared.id, path: 'Reports' }]);
    const plain = await f.sam.draft(undefined);
    expect([attached.status, plain.status]).toEqual([200, 200]);
    // Its token names its own project only: the attached files lift that fence, and only for its person's shares.
    expect((await f.roots(await f.agentToken(attached.body))).map((root) => root.segments)).toEqual([['Reports']]);
    expect(await f.roots(await f.agentToken(plain.body))).toEqual([]);
    // Only as far as its own capabilities: one that may not read Files reaches nothing.
    expect(await f.roots(await f.agentToken(attached.body, ['task:read']))).toEqual([]);
    // Through the routes: the shared folder, never anything else of the project.
    const agent = await f.agentToken(attached.body);
    const q3 = await f.read(agent, 'Reports/q3.md');
    expect(q3.body, JSON.stringify(q3)).toMatchObject({ content: 'Revenue grew 12% in Q3.\n' });
    expect((await f.read(agent, 'Reports')).body.entries.map((entry: any) => entry.name)).toEqual(['q3.md']);
    expect(q3.body).not.toHaveProperty('place');
    const missing = await f.read(agent, 'Nope/nowhere.md');
    expect(missing.status).toBe(404);
    for (const outside of ['Secret/plan.md', 'Secret', '']) expect([outside, await f.read(agent, outside)]).toEqual([outside, missing]);
    expect((await f.read(await f.agentToken(plain.body), 'Reports/q3.md')).status).toBe(403);
    // Its person's session reaches the share as before.
    expect((await f.sam.call('GET', `/api/projects/${f.shared.id}/files/read?path=Reports/q3.md`)).body.content).toBe('Revenue grew 12% in Q3.\n');
  });

  it('never lets attached files carry an agent bound to one organization into another\'s project', { timeout: 120_000 }, async () => {
    const f = await fixture();
    // A task of Priya's (another organization), its files attached as the store would keep them (the API refuses to attach them).
    const task = await f.store.createTask({ projectId: f.priya.own.id, title: 'About Q3', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'About Q3', projectFiles: [{ projectId: f.shared.id, path: 'Reports', kind: 'folder' }] },
      createdBy: { kind: 'user', userId: f.priya.user.id } });
    // Bound to her organization (as every turn's token of a task that is not global): nothing of Acme's project, share or not.
    const bound = await f.agentToken(task);
    expect(await f.roots(bound)).toEqual([]);
    expect((await f.read(bound, 'Reports/q3.md')).status).toBe(404); // Outside the organization: the answer a missing one gets (wiki features/public-projects § Zero leakage).
    // Not even through the organization-wide token an agent of hers can hold.
    const wide = (await f.tokens.mint({ taskId: task.id, profileId: 'administrator', principal: `task:${task.id}`, organizationId: f.priya.own.organizationId!,
      ceiling: ['*'], grantorCaps: ['*'] })).token;
    expect(await f.roots(wide)).toEqual([]);
    expect((await f.read(wide, 'Reports/q3.md')).status).toBe(404);
    // Her own session reads her share, as always.
    expect((await f.priya.call('GET', `/api/projects/${f.shared.id}/files/read?path=Reports/q3.md`)).body.content).toBe('Revenue grew 12% in Q3.\n');
  });
});
