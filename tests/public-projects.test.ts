// Public view-only organizations and projects (wiki features/public-projects):
// the two opt-ins and their API, what anyone may read through /api/public, and
// a matrix of everything they may not — for a signed-out reader and for a
// signed-in person who is no member — with no trace of people, secrets,
// private projects or tasks in any answer.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MARK, publicProjectsFixture } from './helpers/public-projects-fixture.js';
import { PUBLIC_PRINCIPAL, PUBLIC_READ } from '../src/platform/authz/index.js';
import { PublicReadLimits } from '../src/gateway/public-read.js';
import { publicDiff, publicName, publicQuery } from '../src/platform/public-view.js';
import { parseQuery } from '../src/domain/query-language.js';

const cleanups: Array<() => Promise<void> | void> = [];
let f: Awaited<ReturnType<typeof publicProjectsFixture>>;
let adaCookie = '', bobCookie = '';

async function signIn(email: string): Promise<string> {
  const response = await fetch(`${f.url}/api/auth/sign-in/email`, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: f.url }, body: JSON.stringify({ email, password: MARK.password }) });
  expect(response.status).toBe(200);
  return response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
}
type Reply = { status: number; text: string; json: any; headers: Headers };
async function call(method: string, path: string, cookie = '', body?: unknown): Promise<Reply> {
  const response = await fetch(`${f.url}${path}`, { method, headers: { origin: f.url, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, text, json, headers: response.headers };
}
const get = (path: string, cookie = '') => call('GET', path, cookie);

/** Nothing of a person, a secret, a private project or task, or an internal id may appear in a public answer. */
function leaks(text: string): string[] {
  const forbidden = [MARK.adaEmail, MARK.bobEmail, MARK.privateTitle, MARK.draftTitle, MARK.envSecret, MARK.keyFile, MARK.notes,
    MARK.runCommand, MARK.needsYou, 'Vault Room', f.ada.user.id, f.bob.user.id, f.vaultRoom.id, f.secret.id, f.draft.id, 'recoveryWorld', '"world"', 'img-private'];
  return forbidden.filter((needle) => text.includes(needle));
}

beforeAll(async () => {
  f = await publicProjectsFixture(cleanups);
  adaCookie = await signIn(MARK.adaEmail);
  bobCookie = await signIn(MARK.bobEmail);
}, 60_000);
afterAll(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });

describe('the permission engine', () => {
  it('answers the public principal public-read only, never a capability, never another rule', async () => {
    const engine = f.api.engine;
    for (const capability of ['task:read', 'project:read', 'organization:read', 'credential:read', 'payment:read', 'task:conversation:message'] as const) {
      const decision = await engine.authorize(PUBLIC_PRINCIPAL, capability, { projectId: f.website.id });
      expect(decision.allow, capability).toBe(false);
      expect(decision.reasons[0]).toMatchObject({ rule: 'principal', ok: false });
    }
    expect((await engine.authorize(PUBLIC_PRINCIPAL, { kind: 'decide-request', type: 'credential' } as any, {})).allow).toBe(false);
    expect((await engine.authorize(PUBLIC_PRINCIPAL, { kind: 'task-can' } as any, {})).allow).toBe(false);
  });

  it('allows public-read only with both opt-ins, for started tasks, and refuses in words that name nothing', async () => {
    const engine = f.api.engine;
    const can = async (scope: object, what?: string) => (await engine.authorize(PUBLIC_PRINCIPAL, { kind: PUBLIC_READ, ...(what ? { what } : {}) } as any, scope)).allow;
    expect(await can({ projectId: f.website.id })).toBe(false);
    await f.store.setProjectPublicReadOnly(f.website.id, true);
    expect(await can({ projectId: f.website.id })).toBe(false); // the organization has not allowed it
    await f.store.setOrganizationPublicAccess(f.acme.id, { publicProjects: true });
    try {
      expect(await can({ projectId: f.website.id })).toBe(true);
      expect(await can({ taskId: f.task.id })).toBe(true);
      expect(await can({ taskId: f.draft.id })).toBe(false);
      expect(await can({ projectId: f.vaultRoom.id })).toBe(false);
      expect(await can({ taskId: f.secret.id })).toBe(false);
      expect(await can({ projectId: f.vaultRoom.id, taskId: f.task.id })).toBe(false); // a task of another project
      expect(await can({ organizationId: f.acme.id })).toBe(true);
      expect(await can({ organizationId: f.acme.id }, 'organization-wiki')).toBe(false);
      expect(await can({ organizationId: f.bob.organization.id })).toBe(false);
      const refused = await engine.authorize(PUBLIC_PRINCIPAL, { kind: PUBLIC_READ } as any, { taskId: f.secret.id });
      expect(refused.reasons.map((reason) => reason.text).join(' ')).toBe('This is not public.');
      // The co-ordinator project never is.
      const ceo = await f.store.ensureOrganizationCoordinatorProject(f.acme.id).catch(() => undefined);
      if (ceo) await expect(f.store.setProjectPublicReadOnly(ceo.project.id, true)).rejects.toThrow(/cannot be made public/);
    } finally {
      await f.store.setOrganizationPublicAccess(f.acme.id, { publicProjects: false });
      await f.store.setProjectPublicReadOnly(f.website.id, false);
    }
  });
});

describe('the settings (People & authorization, Project settings) and their API', () => {
  it('is off by default, and only who may edit the organization or the project turns it on', async () => {
    expect((await get(`/api/public/organizations/${f.acme.slug}`)).status).toBe(404);
    expect((await get(`/api/organizations/${f.acme.id}/public-access`, adaCookie)).json).toMatchObject({ publicProjects: false, publicWiki: false, canManage: true,
      projects: [{ id: f.website.id, publicReadOnly: false, effective: false }, { id: f.vaultRoom.id, publicReadOnly: false, effective: false }] });
    // Anyone else: refused, whoever they are.
    expect((await call('PUT', `/api/organizations/${f.acme.id}/public-access`, '', { publicProjects: true })).status).toBe(401);
    // Someone who cannot see the organization is not told it exists.
    expect((await call('PUT', `/api/organizations/${f.acme.id}/public-access`, bobCookie, { publicProjects: true })).status).toBe(404);
    expect((await call('PUT', `/api/projects/${f.website.id}/public-access`, bobCookie, { publicReadOnly: true })).status).toBe(404);
    expect((await call('PUT', `/api/projects/${f.website.id}/public-access`, adaCookie, { publicReadOnly: 'yes' })).status).toBe(400);

    // The project's own opt-in does nothing until the organization allows public projects.
    expect((await call('PUT', `/api/projects/${f.website.id}/public-access`, adaCookie, { publicReadOnly: true })).json)
      .toEqual({ projectId: f.website.id, publicReadOnly: true, organizationAllows: false, effective: false, canManage: true });
    expect((await get(`/api/public/projects/${f.website.id}`)).status).toBe(404);
    expect((await call('PUT', `/api/organizations/${f.acme.id}/public-access`, adaCookie, { publicProjects: true })).json)
      .toMatchObject({ publicProjects: true, publicWiki: false, projects: [{ id: f.website.id, effective: true }, { id: f.vaultRoom.id, effective: false }] });
    expect((await get(`/api/projects/${f.website.id}/public-access`, adaCookie)).json).toMatchObject({ effective: true });
    // Members see it on the project too.
    expect((await get(`/api/projects/${f.website.id}`, adaCookie)).json).toMatchObject({ publicReadOnly: true });
  });
});

describe('what anyone may read', () => {
  const readers = () => [['signed out', ''], ['signed in, no member', bobCookie]] as const;

  it('reads the organization page: its name and public projects only', async () => {
    for (const [who, cookie] of readers()) {
      const reply = await get(`/api/public/organizations/${f.acme.slug}`, cookie);
      expect(reply.status, who).toBe(200);
      expect(reply.json).toEqual({ id: f.acme.id, slug: 'acme', name: 'Acme', wiki: false,
        projects: [{ id: f.website.id, slug: 'website', name: 'Website', organizationId: f.acme.id }] });
      expect(reply.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(reply.headers.get('cache-control')).toBe('no-store');
      expect(leaks(reply.text)).toEqual([]);
    }
    // The same by id.
    expect((await get(`/api/public/organizations/${f.acme.id}`)).json.slug).toBe('acme');
  });

  it('reads the project: its name, never its settings', async () => {
    const reply = await get(`/api/public/projects/${f.website.id}`);
    expect(reply.json).toEqual({ id: f.website.id, slug: 'website', name: 'Website', organizationId: f.acme.id });
  });

  it('lists and searches started tasks, over public fields only', async () => {
    for (const [who, cookie] of readers()) {
      const list = await get(`/api/public/projects/${f.website.id}/tasks?limit=200&offset=0`, cookie);
      expect(list.status, who).toBe(200);
      expect(list.json.total).toBe(1);
      expect(list.json.tasks[0]).toMatchObject({ id: f.task.id, num: f.task.num, title: 'Speed up the landing page', params: {},
        lastView: { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' }, messages: [] } });
      expect(Object.keys(list.json.tasks[0])).not.toContain('createdBy');
      expect(leaks(list.text)).toEqual([]);
      expect(list.text).not.toContain(MARK.prompt);
    }
    const search = async (q: string) => (await get(`/api/public/projects/${f.website.id}/search?q=${encodeURIComponent(q)}&limit=50`)).json;
    expect((await search('speed')).tasks.map((t: any) => t.id)).toEqual([f.task.id]);
    expect((await search('for:me -is:archived')).tasks.map((t: any) => t.id)).toEqual([f.task.id]);
    // Notes, prompts and people are not searchable: no oracle over what is not shown.
    expect((await search(MARK.notes)).tasks).toEqual([]);
    expect((await search(`creator:${MARK.adaEmail}`)).tasks.map((t: any) => t.id)).toEqual([f.task.id]);
    expect((await search('is:draft')).tasks.map((t: any) => t.id)).toEqual([f.task.id]);
    expect((await search(MARK.draftTitle)).tasks).toEqual([]);
    // The conversation is: it is shown.
    const said = await get(`/api/public/projects/${f.website.id}/search?q=${encodeURIComponent('conversation:"lazy now"')}`);
    expect(said.json.tasks.map((t: any) => t.id)).toEqual([f.task.id]);
    expect(said.json.tasks[0].lastView.messages).toEqual([]);
    expect((await get(`/api/public/projects/${f.website.id}/tasks/by-num/${f.task.num}`)).json).toEqual({ id: f.task.id, num: f.task.num, projectId: f.website.id });
    expect((await get(`/api/public/search/fields`)).json.map((field: any) => field.key)).not.toContain('creator');
  });

  it('reads a task: its conversation by display names, its Status card, its Review without commands or secret files', async () => {
    for (const [who, cookie] of readers()) {
      const reply = await get(`/api/public/tasks/${f.task.id}`, cookie);
      expect(reply.status, who).toBe(200);
      const view = reply.json;
      expect(leaks(reply.text), who).toEqual([]);
      expect(view).toMatchObject({ taskId: f.task.id, num: f.task.num, title: 'Speed up the landing page', stage: 'review', status: 'waiting',
        actions: [], state: {}, public: true, waitingFor: { kind: 'human' } });
      expect(view.messages).toEqual([
        { id: 'm0', role: 'user', text: MARK.prompt, ts: 1, author: 'person', authorLabel: 'Ada Lovelace' },
        { id: 'a1', role: 'agent', text: 'Done: the hero image is lazy now.', ts: 2 },
        { id: 'u2', role: 'user', text: 'Looks great, thanks!', ts: 3, author: 'person', authorLabel: 'Ada Lovelace' },
        { id: 'a3', role: 'agent', text: 'Glad it helps.', ts: 4 },
      ]);
      expect(view.todos.items.map((item: any) => [item.id, item.section])).toEqual([['speed', 'answers'], ['lazy', 'work']]);
      expect(view.todos.items[0].attachments).toEqual([expect.objectContaining({ kind: 'open', label: 'Chart', artifact: expect.stringMatching(/^review-/) })]);
      expect(view.reviewInfo.actions).toEqual([{ kind: 'open', label: 'Speed report', target: 'out/report.md', artifact: expect.stringMatching(/^review-/) }]);
      expect(view.reviewInfo.changedFiles).toEqual(['src/app.ts']);
      expect(view.reviewInfo.diff).toContain('+export const answer = 42;');
      expect(view.reviewInfo.diff).not.toContain('.env');
      for (const key of ['creator', 'params', 'notes', 'agents', 'world', 'worldPath', 'branch', 'pendingMessages', 'mayEdit', 'mayBookmark', 'stageTransitions'])
        expect(view, key).not.toHaveProperty(key);
    }
    const windowed = await get(`/api/public/tasks/${f.task.id}?messages=2`);
    expect(windowed.json.messages.map((m: any) => m.id)).toEqual(['u2', 'a3']);
    expect(windowed.json.conversationWindow.roles.do).toEqual({ from: 2, total: 4 });
    const earlier = await get(`/api/public/tasks/${f.task.id}/transcript?role=do&before=2&limit=2`);
    expect(earlier.json.messages.map((m: any) => m.id)).toEqual(['m0', 'a1']);
  });

  it('opens the saved copies of the Review\'s and Status card\'s open attachments, and nothing else', async () => {
    const view = (await get(`/api/public/tasks/${f.task.id}`)).json;
    const report = await get(`/api/public/tasks/${f.task.id}/artifacts/${view.reviewInfo.actions[0].artifact}`);
    expect(report.status).toBe(200);
    expect(report.text).toContain('LCP went from 3.1 s to 1.2 s.');
    expect((await get(`/api/public/tasks/${f.task.id}/artifacts/${view.todos.items[0].attachments[0].artifact}`)).status).toBe(200);
    // Another task's id with this artifact, or an artifact the task does not show: not found.
    expect((await get(`/api/public/tasks/${f.secret.id}/artifacts/${view.reviewInfo.actions[0].artifact}`)).status).toBe(404);
    expect((await get(`/api/public/tasks/${f.task.id}/artifacts/review-${'0'.repeat(64)}`)).status).toBe(404);
  });

  it('browses Files on the default branch without the files read_task_file hides', async () => {
    const root = await get(`/api/public/projects/${f.website.id}/files?path=`);
    expect(root.status, root.text).toBe(200);
    const names = (node: any) => (node.entries ?? []).map((entry: any) => entry.name);
    const site = names(root.json).includes('site') ? (await get(`/api/public/projects/${f.website.id}/files?path=site`)).json : root.json;
    const base = names(root.json).includes('site') ? 'site/' : '';
    expect(names(site)).toEqual(expect.arrayContaining(['README.md', 'src']));
    expect(names(site)).not.toContain('.env');
    const deploy = await get(`/api/public/projects/${f.website.id}/files?path=${base}deploy`);
    expect(deploy.status === 404 || !names(deploy.json).includes('id_rsa')).toBe(true);
    const readme = await get(`/api/public/projects/${f.website.id}/files/raw?path=${base}README.md`);
    expect(readme.status).toBe(200);
    expect(readme.text).toContain('The public site.');
    for (const file of ['.env', 'deploy/id_rsa', 'config/credentials.json', '.karmax-injection/x', '.git/config']) {
      const reply = await get(`/api/public/projects/${f.website.id}/files/raw?path=${encodeURIComponent(base + file)}`);
      expect(reply.status, file).toBe(404);
      expect(leaks(reply.text)).toEqual([]);
    }
    // Only the default branches: never a task's world, a branch, or offline copies.
    for (const query of [`task=${f.task.num}`, 'branch=main', `taskId=${f.task.id}`])
      expect((await get(`/api/public/projects/${f.website.id}/files?path=&${query}`)).status, query).toBe(404);
  });

  it('reads the project wiki, and the organization wiki only once it is public too', async () => {
    const toc = await get(`/api/public/projects/${f.website.id}/wiki`);
    expect(toc.status).toBe(200);
    expect(toc.text).toContain('guides/deploying');
    const page = await get(`/api/public/projects/${f.website.id}/wiki/page?path=guides/deploying`);
    expect(page.json.content ?? page.json.body).toContain('Push to main');
    expect((await get(`/api/public/projects/${f.website.id}/wiki?task=${f.task.num}`)).status).toBe(404);
    expect((await get(`/api/public/organizations/${f.acme.id}/wiki`)).status).toBe(404);
    // Memory's routes answer exactly as the wiki's (features/memory).
    expect(await get(`/api/public/projects/${f.website.id}/memory`)).toEqual(toc);
    expect(await get(`/api/public/projects/${f.website.id}/memory/page?path=guides/deploying`)).toEqual(page);
    expect((await get(`/api/public/projects/${f.website.id}/memory?task=${f.task.num}`)).status).toBe(404);
    expect((await get(`/api/public/organizations/${f.acme.id}/memory`)).status).toBe(404);
    await call('PUT', `/api/organizations/${f.acme.id}/public-access`, adaCookie, { publicWiki: true });
    try {
      expect((await get(`/api/public/organizations/${f.acme.slug}`)).json.wiki).toBe(true);
      const organizationWiki = await get(`/api/public/organizations/${f.acme.id}/wiki/page?path=handbook`);
      expect(organizationWiki.status).toBe(200);
      expect(JSON.stringify(organizationWiki.json)).toContain('Be kind.');
    } finally { await call('PUT', `/api/organizations/${f.acme.id}/public-access`, adaCookie, { publicWiki: false }); }
  });
});

describe('what nobody without access may read or do (the leak matrix)', () => {
  const memberReads = () => [
    `/api/projects/${f.website.id}`, `/api/projects/${f.website.id}/tasks`, `/api/projects/${f.website.id}/search?q=`,
    `/api/tasks/${f.task.id}`, `/api/tasks/${f.task.id}/params`, `/api/tasks/${f.task.id}/events`, `/api/tasks/${f.task.id}/sessions`,
    `/api/tasks/${f.task.id}/status`, `/api/tasks/${f.task.id}/notes`,
    `/api/projects/${f.website.id}/settings`, `/api/projects/${f.website.id}/secrets`, `/api/projects/${f.website.id}/environment`,
    `/api/projects/${f.website.id}/webhooks`, `/api/projects/${f.website.id}/members`, `/api/projects/${f.website.id}/resources`,
    `/api/projects/${f.website.id}/files?path=`, `/api/projects/${f.website.id}/wiki`, `/api/projects/${f.website.id}/public-access`,
    `/api/projects/${f.website.id}/execution-policy`, `/api/projects/${f.website.id}/services`,
    `/api/organizations/${f.acme.id}`, `/api/organizations/${f.acme.id}/members`, `/api/organizations/${f.acme.id}/teams`,
    `/api/organizations/${f.acme.id}/public-access`, `/api/organizations/${f.acme.id}/credentials`, `/api/organizations/${f.acme.id}/git-connections`,
    `/api/organizations/${f.acme.id}/world-providers`, `/api/organizations/${f.acme.id}/usage`, `/api/organizations/${f.acme.id}/metrics`,
    `/api/organizations/${f.acme.id}/attention`, `/api/organizations/${f.acme.id}/insights`, `/api/organizations/${f.acme.id}/subscription/status`,
    `/api/organizations/${f.acme.id}/search?q=`, `/api/organizations/${f.acme.id}/storage`, `/api/organizations/${f.acme.id}/wiki`,
    `/api/vault/items?organizationId=${f.acme.id}`, `/api/vault/requests?organizationId=${f.acme.id}`, `/api/cards?organizationId=${f.acme.id}`,
    `/api/connections?organizationId=${f.acme.id}`, `/api/mcp?organizationId=${f.acme.id}`, `/api/settings/oauth-apps?organizationId=${f.acme.id}`,
    `/api/permission-requests?organizationId=${f.acme.id}`, `/api/authorization-requests?organizationId=${f.acme.id}`,
    `/api/organizations/${f.acme.id}/payments/requests`, `/api/organizations/${f.acme.id}/audit`,
    `/api/projects/${f.vaultRoom.id}`, `/api/tasks/${f.secret.id}`,
  ];
  const writes = () => [
    ['POST', `/api/projects/${f.website.id}/tasks`, { title: 'x', workflow: 'software-dev', params: { prompt: 'x' } }],
    ['POST', `/api/tasks/${f.task.id}/messages`, { text: 'hi' }],
    ['POST', `/api/tasks/${f.task.id}/signal`, { name: 'confirm' }],
    ['POST', `/api/tasks/${f.task.id}/review-action`, { index: 1 }],
    ['POST', `/api/tasks/${f.task.id}/fork-agent`, {}],
    ['POST', `/api/tasks/${f.task.id}/bookmarks`, { messageId: 'a1' }],
    ['PATCH', `/api/tasks/${f.task.id}/title`, { title: 'x' }],
    ['POST', `/api/tasks/${f.task.id}/status`, { section: 'info', title: 'x' }],
    ['DELETE', `/api/tasks/${f.task.id}`, undefined],
    ['PUT', `/api/projects/${f.website.id}/public-access`, { publicReadOnly: false }],
    ['PUT', `/api/organizations/${f.acme.id}/public-access`, { publicProjects: false }],
    ['PUT', `/api/projects/${f.website.id}/wiki/page`, { path: 'x', content: 'x' }],
    ['POST', `/api/projects/${f.website.id}/files/changes`, { changes: [] }],
  ] as const;

  it('refuses every member read and every write to the signed-out reader with 401, leaking nothing', async () => {
    for (const path of memberReads()) {
      const reply = await get(path);
      expect(reply.status, path).toBe(401);
      expect(leaks(reply.text), path).toEqual([]);
    }
    for (const [method, path, body] of writes()) {
      const reply = await call(method, path, '', body);
      expect([401, 403], `${method} ${path}`).toContain(reply.status);
      expect(leaks(reply.text), path).toEqual([]);
    }
  });

  it('refuses them to a signed-in person who is no member with 403 or 404, leaking nothing', async () => {
    for (const path of memberReads()) {
      const reply = await get(path, bobCookie);
      expect([403, 404], path).toContain(reply.status);
      expect(leaks(reply.text), `${path}: ${reply.text}`).toEqual([]);
    }
    for (const [method, path, body] of writes()) {
      const reply = await call(method, path, bobCookie, body);
      expect([403, 404], `${method} ${path}`).toContain(reply.status);
      expect(leaks(reply.text), `${method} ${path}`).toEqual([]);
    }
    // The project and task stay as they were.
    expect((await get(`/api/public/tasks/${f.task.id}`)).json.title).toBe('Speed up the landing page');
  });

  it('answers the public routes only to GET and HEAD', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) for (const path of [`/api/public/tasks/${f.task.id}`, `/api/public/projects/${f.website.id}/tasks`,
      `/api/public/organizations/${f.acme.id}`, `/api/public/tasks/${f.task.id}/status`])
      expect((await call(method, path, bobCookie, {})).status, `${method} ${path}`).toBe(404);
    expect((await call('HEAD', `/api/public/tasks/${f.task.id}`)).status).toBe(200);
  });

  it('cannot tell a private or unstarted thing from one that does not exist', async () => {
    const missing = await get('/api/public/projects/proj_doesnotexist');
    expect(missing).toMatchObject({ status: 404 });
    for (const path of [`/api/public/projects/${f.vaultRoom.id}`, `/api/public/projects/${f.vaultRoom.id}/tasks`, `/api/public/projects/${f.vaultRoom.id}/files?path=`,
      `/api/public/projects/${f.vaultRoom.id}/wiki`, `/api/public/projects/${f.vaultRoom.id}/search?q=`, `/api/public/tasks/${f.secret.id}`,
      `/api/public/tasks/${f.draft.id}`, `/api/public/tasks/task_doesnotexist`, `/api/public/organizations/${f.bob.organization.slug}`,
      `/api/public/organizations/nobody-here`, `/api/public/projects/${f.vaultRoom.id}/tasks/by-num/1`, `/api/public/organizations/${f.acme.id}/wiki`,
      `/api/public/tasks/${f.task.id}/nothing`, '/api/public/vault/items', '/api/public/cards']) {
      const reply = await get(path, bobCookie);
      expect(reply.status, path).toBe(404);
      expect(reply.text, path).toBe(missing.text);
    }
  });

  it('cannot tell a private task, project or organization from a missing one on member routes either', async () => {
    const pairs: Array<[string, string]> = [[`/api/tasks/${f.secret.id}`, '/api/tasks/task_doesnotexist'], [`/api/tasks/${f.secret.id}/params`, '/api/tasks/task_doesnotexist/params'],
      [`/api/tasks/${f.task.id}/address`, '/api/tasks/task_doesnotexist/address'], [`/api/projects/${f.vaultRoom.id}`, '/api/projects/proj_doesnotexist'],
      [`/api/projects/${f.website.id}/settings`, '/api/projects/proj_doesnotexist/settings'], [`/api/organizations/${f.acme.id}/members`, '/api/organizations/org_doesnotexist/members']];
    for (const [hidden, missing] of pairs) {
      const [a, b] = [await get(hidden, bobCookie), await get(missing, bobCookie)];
      expect([a.status, a.text], hidden).toEqual([b.status, b.text]);
      expect(a.status).toBe(404);
    }
  });

  it('turned off, everything is gone at once', async () => {
    await call('PUT', `/api/projects/${f.website.id}/public-access`, adaCookie, { publicReadOnly: false });
    for (const path of [`/api/public/projects/${f.website.id}`, `/api/public/tasks/${f.task.id}`, `/api/public/organizations/${f.acme.slug}`,
      `/api/public/projects/${f.website.id}/files/raw?path=README.md`])
      expect((await get(path)).status, path).toBe(404);
    await call('PUT', `/api/projects/${f.website.id}/public-access`, adaCookie, { publicReadOnly: true });
    expect((await get(`/api/public/tasks/${f.task.id}`)).status).toBe(200);
    await call('PUT', `/api/organizations/${f.acme.id}/public-access`, adaCookie, { publicProjects: false });
    expect((await get(`/api/public/tasks/${f.task.id}`)).status).toBe(404);
    expect((await get(`/api/public/organizations/${f.acme.slug}`)).status).toBe(404);
  });
});

describe('pieces', () => {
  it('limits each client address', () => {
    const limits = new PublicReadLimits(3);
    expect([1, 2, 3].map(() => limits.exceeded('192.0.2.1', 0))).toEqual([undefined, undefined, undefined]);
    expect(limits.exceeded('192.0.2.1', 1_000)).toBe(59);
    expect(limits.exceeded('192.0.2.2', 1_000)).toBeUndefined();
    expect(limits.exceeded('192.0.2.1', 60_000)).toBeUndefined();
  });

  it('names people without their addresses, and drops hidden files from diffs', () => {
    expect(publicName('Ada Lovelace')).toBe('Ada Lovelace');
    expect(publicName('ada@example.com')).toBe('Person');
    expect(publicName('  ')).toBe('Person');
    const diff = 'diff --git a/a.ts b/a.ts\n+1\ndiff --git a/.env b/.env\n+SECRET\ndiff --git a/b.ts b/b.ts\n+2\n';
    expect(publicDiff(diff, (rel) => rel === '.env')).toBe('diff --git a/a.ts b/a.ts\n+1\ndiff --git a/b.ts b/b.ts\n+2\n');
  });

  it('keeps only public fields of a query', () => {
    expect(publicQuery(parseQuery('for:me creator:ada notes:x prompt:y -is:archived is:mine speed sort:creator group:assignee'))).toEqual({
      text: 'speed', filters: [{ field: 'is', op: 'is', values: ['archived'], negate: true }] });
  });
});
