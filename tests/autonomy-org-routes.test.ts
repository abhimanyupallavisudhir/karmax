import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { organizationScope } from '../src/platform/authorization.js';
import { autoApproveOrganizationKey } from '../src/domain/task-authorizer.js';
import { OWNER_DO_WARNING } from '../src/domain/autonomy.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { keepCard } from '../src/platform/autonomy/cards.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';

/**
 * The organization's and the project's tables over HTTP (phase 4, wiki features/autonomy § Organizations and projects):
 * on every write route a person loosens and tightens; an agent only tightens, its change logged with its task; a Do on
 * Security or Lending is an owner's alone, from their own session (Decision 2) — never an admin's, never an agent's;
 * Undo; the preset for new members; a project's “Same as organization” and its Full = an autonomous project.
 */
let f: AppGrantFixture;
let admin: { id: string; cookie: string };
const PASSWORD = 'long-fixture-password';
beforeAll(async () => {
  f = await appGrantFixture();
  await f.g.store.setOrganizationPlan(f.organization.id, 'team');
  const user = await f.g.identity.createUser({ name: 'Ben', email: 'ben@example.test', password: PASSWORD });
  await f.g.store.setOrganizationMembership(f.organization.id, user.id, 'admin');
  await f.g.authorization.grant('system:test', { principalId: `user:${user.id}`, scopeKey: organizationScope(f.organization.id), profileId: 'superadmin' });
  const signIn = await fetch(`${f.g.url}/api/auth/sign-in/email`, { method: 'POST',
    headers: { origin: f.g.url, 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${crypto.randomInt(2, 250)}` },
    body: JSON.stringify({ email: 'ben@example.test', password: PASSWORD }) });
  admin = { id: user.id, cookie: signIn.headers.get('set-cookie')?.match(/better-auth\.session_token=[^;]+/)?.[0] ?? '' };
});
afterAll(async () => { await f.g.close(); });

/** An agent of the owner's task holding `caps` (organization:edit / project:settings:write to write a table). */
async function agent(caps: string[]) {
  const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Work', workflow: 'just-do', workflowVersion: '1',
    createdBy: { kind: 'user', userId: f.user.id }, params: { prompt: 'work' } });
  const person = (await f.g.tokens.mintPrincipal(`user:${f.user.id}`, caps as never[], f.site.id, 60_000, f.organization.id)).token;
  const delegation = (await f.g.tokens.delegateHuman(person, { taskId: task.id, projectId: f.site.id, organizationId: f.organization.id }))!;
  const bearer = (await f.g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${f.user.id}`, projectId: f.site.id,
    organizationId: f.organization.id, ceiling: caps as never[], grantorCaps: caps as never[], delegationId: delegation.id })).token;
  return { bearer, task };
}
const forget = () => autonomyFor(f.g.store).deps.tables.forget();

describe('the organization’s table', () => {
  const route = () => `/api/organizations/${f.organization.id}/autonomy`;
  it('reads Full by default with Security and Lending the judge’s; Balanced for new members', async () => {
    const view = (await f.call('GET', route())).body;
    expect(view).toMatchObject({ preset: 'full', newMembers: 'balanced', canEdit: true, owner: true,
      table: { read: 'do', act: 'do', sensitive: 'do', security: 'authorizer', money: 'do', lending: 'authorizer' } });
    expect(view.warning).toBeUndefined();
  });

  it('a person tightens and loosens; an agent only tightens (each loosening refused), logged with its task; Undo', async () => {
    const { bearer, task } = await agent(['organization:read', 'organization:edit', 'task:read']);
    const me = { cookie: f.cookie }, it_ = { bearer };
    expect((await f.call('PATCH', route(), me, { preset: 'balanced' })).body).toMatchObject({ preset: 'balanced', table: { sensitive: 'ask' } });
    for (const body of [{ preset: 'full' }, { cells: { sensitive: 'do' } },
      { addExceptions: [{ rows: ['money'], place: { kind: 'merchant', key: 'shop.example' }, cell: 'do' }] }]) {
      const refused = await f.call('PATCH', route(), it_, body);
      expect([JSON.stringify(body), refused.status]).toEqual([JSON.stringify(body), 403]);
    }
    const tightened = await f.call('PATCH', route(), it_, { cells: { act: 'ask' }, newMembers: 'careful' });
    expect(tightened.body).toMatchObject({ table: { act: 'ask' }, newMembers: 'careful' });
    expect((await f.call('PATCH', route(), it_, { newMembers: 'balanced' })).status).toBe(403);
    const history = (await f.call('GET', `${route()}/history`)).body.changes;
    expect(history[0]).toMatchObject({ by: `task-agent:${task.id}:do`, what: expect.stringContaining('New members: Balanced → Careful') });
    // The agent cannot undo its own tightening (that loosens); the person can.
    expect((await f.call('POST', `${route()}/undo`, it_, { version: history[0].version })).status).toBe(403);
    expect((await f.call('POST', `${route()}/undo`, me, { version: history[0].version })).body).toMatchObject({ table: { act: 'do' }, newMembers: 'balanced' });
    // Someone who may not edit the organization may not write it at all.
    const reader = await agent(['organization:read', 'task:read']);
    expect((await f.call('PATCH', route(), { bearer: reader.bearer }, { cells: { act: 'ask' } })).status).toBe(403);
    await f.call('PATCH', route(), me, { preset: 'full', cells: {} });
  });

  it('a Do on Security or Lending: the owner, interactively, only; the warning shows; never an admin, never an agent', async () => {
    const { bearer } = await agent(['organization:read', 'organization:edit', 'task:read']);
    for (const body of [{ cells: { lending: 'do' } }, { cells: { security: 'do' } },
      { addExceptions: [{ rows: ['lending'], place: { kind: 'app', key: 'gmail' }, cell: 'do' }] }]) {
      expect((await f.call('PATCH', route(), { cookie: admin.cookie }, body)).status, `admin ${JSON.stringify(body)}`).toBe(403);
      expect((await f.call('PATCH', route(), { bearer }, body)).status, `agent ${JSON.stringify(body)}`).toBe(403);
    }
    const admins = (await f.call('PATCH', route(), { cookie: admin.cookie }, { cells: { lending: 'do' } })).body.error;
    expect(admins).toMatch(/Only an owner of the organization, from their own session/);
    // The admin may cap members' use of organization things.
    expect((await f.call('PATCH', route(), { cookie: admin.cookie }, { cells: { money: 'ask' } })).body).toMatchObject({ table: { money: 'ask' }, owner: false });
    const owned = (await f.call('PATCH', route(), { cookie: f.cookie }, { cells: { money: 'ask', lending: 'do' } })).body;
    expect(owned).toMatchObject({ table: { lending: 'do' }, ownerDo: ['lending'], warning: OWNER_DO_WARNING, backedBy: { lending: f.user.id } });
    expect((await f.call('GET', `${route()}/history`)).body.changes[0]).toMatchObject({ by: `user:${f.user.id}`, what: expect.stringMatching(/Lending/) });
    // Undoing an owner's Do back is a tightening; redoing it by Undo is the owner's again.
    const [last] = (await f.call('GET', `${route()}/history`)).body.changes;
    expect((await f.call('POST', `${route()}/undo`, { cookie: admin.cookie }, { version: last.version })).body.table).toMatchObject({ lending: 'authorizer' });
    await f.call('PATCH', route(), { cookie: f.cookie }, { preset: 'full', cells: {} });
  });

  it('the old switch route is the Lending row: an agent may turn it off, only a person on; its kv follows', async () => {
    const { bearer } = await agent(['organization:read', 'organization:edit', 'task:read']);
    const sw = `/api/organizations/${f.organization.id}/auto-approve`;
    expect((await f.call('PUT', sw, { bearer }, { allowed: false })).body).toMatchObject({ allowed: false });
    forget();
    expect((await f.call('GET', route())).body.table.lending).toBe('ask');
    expect(await f.g.store.kvGet(autoApproveOrganizationKey(f.organization.id))).toBe('disabled');
    expect((await f.call('PUT', sw, { bearer }, { allowed: true })).status).toBe(403);
    expect((await f.call('PUT', sw, { cookie: f.cookie }, { allowed: true })).body).toMatchObject({ allowed: true });
    forget();
    expect((await f.call('GET', route())).body.table.lending).toBe('authorizer');
    expect(await f.g.store.kvGet(autoApproveOrganizationKey(f.organization.id))).toBeUndefined();
  });

  it('an unknown preset is refused on every write route (never read as Full or Balanced) (review #1460)', async () => {
    const me = { cookie: f.cookie };
    const routes: Array<[string, string]> = [['PATCH', route()], ['PATCH', `/api/projects/${f.site.id}/autonomy`], ['POST', `/api/projects/${f.site.id}/autonomy`], ['PATCH', '/api/user/autonomy']];
    for (const [method, path] of routes) for (const preset of ['Careful', 'wild', ''])
      expect([method, path, preset, (await f.call(method, path, me, { preset })).status]).toEqual([method, path, preset, 400]);
    forget();
    expect((await f.call('GET', route())).body.preset).toBe('full');
  });

  it('the preset for new members is Careful or Balanced only: an organization never makes anyone looser (review #1460)', async () => {
    for (const newMembers of ['delegated', 'full', 'Careful'])
      expect([newMembers, (await f.call('PATCH', route(), { cookie: f.cookie }, { newMembers })).status]).toEqual([newMembers, 400]);
  });

  it('new members start on its preset for them; people who join before, or already have a table, keep theirs', async () => {
    const early = await f.g.identity.createUser({ name: 'Cy', email: 'cy@example.test', password: PASSWORD });
    await f.g.store.setOrganizationMembership(f.organization.id, early.id, 'member');
    await f.call('PATCH', route(), { cookie: f.cookie }, { newMembers: 'careful' });
    const late = await f.g.identity.createUser({ name: 'Di', email: 'di@example.test', password: PASSWORD });
    await f.g.store.setOrganizationMembership(f.organization.id, late.id, 'member');
    const tables = autonomyFor(f.g.store).deps.tables;
    await expect.poll(async () => { tables.forget(); return (await tables.get({ kind: 'user', id: late.id })).preset; }).toBe('careful');
    expect((await tables.get({ kind: 'user', id: early.id })).preset).toBe('balanced');
    expect(await tables.stored({ kind: 'user', id: early.id })).toBe(false);
    // Already their own (set elsewhere): kept.
    const own = await f.g.identity.createUser({ name: 'Ed', email: 'ed@example.test', password: PASSWORD });
    await tables.change({ kind: 'user', id: own.id }, (s) => ({ ...s, preset: 'full' }), { by: `user:${own.id}`, via: 'profile', mayLoosen: true });
    await f.g.store.setOrganizationMembership(f.organization.id, own.id, 'member');
    await new Promise((resolve) => setTimeout(resolve, 50));
    tables.forget();
    expect((await tables.get({ kind: 'user', id: own.id })).preset).toBe('full');
    // Its own history says who set it.
    expect((await tables.history({ kind: 'user', id: late.id }))[0]).toMatchObject({ by: `organization:${f.organization.id}`, via: 'new-member' });
    await f.call('PATCH', route(), { cookie: f.cookie }, { newMembers: 'balanced' });
  });
});

describe('a project’s table', () => {
  const route = () => `/api/projects/${f.site.id}/autonomy`;
  it('none by default (Same as organization); a preset; an agent tightens only; back to Same as organization is a person’s', async () => {
    const start = (await f.call('GET', route())).body;
    expect(start).toMatchObject({ autonomy: null, table: { inherit: true, organization: { preset: 'full' }, effective: { lending: 'authorizer' } } });
    const { bearer } = await agent(['project:read', 'project:settings:write', 'task:read']);
    // An agent may give it a stricter preset (from none it only adds limits)…
    const posted = await f.call('POST', route(), { bearer }, { preset: 'balanced' });
    expect(posted.body, JSON.stringify(posted.body)).toHaveProperty('table');
    expect(posted.body.table).toMatchObject({ inherit: false, preset: 'balanced', effective: { sensitive: 'ask' } });
    expect((await f.call('PATCH', route(), { bearer }, { cells: { act: 'ask' } })).body).toMatchObject({ table: { act: 'ask' } });
    // … never looser, nor back to the organization's alone.
    for (const body of [{ preset: 'full' }, { preset: 'inherit' }]) expect((await f.call('POST', route(), { bearer }, body)).status, JSON.stringify(body)).toBe(403);
    for (const body of [{ cells: { act: 'do' } }, { inherit: true }]) expect((await f.call('PATCH', route(), { bearer }, body)).status, JSON.stringify(body)).toBe(403);
    // Never looser than its organization: the organization's Careful binds whatever the project says.
    await f.call('PATCH', `/api/organizations/${f.organization.id}/autonomy`, { cookie: f.cookie }, { preset: 'careful' });
    expect((await f.call('GET', route())).body.table.effective).toMatchObject({ act: 'ask', sensitive: 'ask' });
    await f.call('PATCH', `/api/organizations/${f.organization.id}/autonomy`, { cookie: f.cookie }, { preset: 'full' });
    // The person: back to Same as organization; history and Undo.
    expect((await f.call('POST', route(), { cookie: f.cookie }, { preset: 'inherit' })).body.table).toMatchObject({ inherit: true });
    const history = (await f.call('GET', `${route()}/history`)).body.changes;
    expect(history[0]).toMatchObject({ by: `user:${f.user.id}`, what: 'Preset: Balanced → Same as organization' });
    expect((await f.call('POST', `${route()}/undo`, { cookie: f.cookie }, { version: history[0].version })).body).toMatchObject({ preset: 'balanced', inherit: false });
    expect((await f.call('POST', route(), { cookie: f.cookie }, { preset: 'inherit' })).status).toBe(200);
  });

  it('making a project run itself (Full) is a loosening from anything, Same as organization included: a person’s, never an agent’s (review #1460)', async () => {
    const { bearer } = await agent(['project:read', 'project:settings:write', 'task:read']);
    expect((await f.call('GET', route())).body.table).toMatchObject({ inherit: true });
    // A project whose table was never stored too: it follows its organization, and Full would make it run itself.
    const fresh = `/api/projects/${f.g.store ? (await f.g.store.createProject('Fresh', undefined, f.organization.id)).id : ''}/autonomy`;
    expect((await f.call('PATCH', fresh, { bearer }, { preset: 'full' })).status).toBe(403);
    expect((await f.call('POST', fresh, { bearer }, {})).status).toBe(403);
    expect((await f.call('PATCH', route(), { bearer }, { preset: 'full' })).status).toBe(403);
    expect((await f.call('POST', route(), { bearer }, { preset: 'full' })).status).toBe(403);
    expect((await f.call('POST', route(), { bearer }, {})).status).toBe(403);
    forget();
    expect((await f.call('GET', route())).body).toMatchObject({ autonomy: null, table: { inherit: true } });
    // A person may; an agent's Undo of the person's step back to Same as organization would make it run itself again: refused.
    await f.call('PATCH', route(), { cookie: f.cookie }, { preset: 'full' });
    await f.call('PATCH', route(), { cookie: f.cookie }, { inherit: true });
    const history = (await f.call('GET', `${route()}/history`)).body.changes;
    expect((await f.call('POST', `${route()}/undo`, { bearer }, { version: history[0].version })).status).toBe(403);
    expect((await f.call('POST', `${route()}/undo`, { cookie: f.cookie }, { version: history[0].version })).body).toMatchObject({ preset: 'full', inherit: false });
    await f.call('POST', route(), { cookie: f.cookie }, { preset: 'inherit' });
  });

  it('setting up a project that runs itself judges the loosening inside its write: a tightening landing meanwhile is kept (review #1460)', async () => {
    const me = { cookie: f.cookie };
    expect((await f.call('POST', route(), me, {})).status).toBe(200);
    const tables = autonomyFor(f.g.store).deps.tables;
    const full = await tables.get({ kind: 'project', id: f.site.id });
    // A person tightens it; the agent's check then reads the Full it saw before (the race), its write must not undo the tightening.
    await f.call('PATCH', route(), me, { cells: { act: 'ask' } });
    const get = tables.get.bind(tables);
    let stale = true;
    (tables as any).get = async (scope: { kind: string; id: string }) => scope.kind === 'project' && stale ? (stale = false, full) : get(scope as never);
    const { bearer } = await agent(['project:read', 'project:settings:write', 'task:read']);
    try { expect((await f.call('POST', route(), { bearer }, {})).status).toBe(403); } finally { (tables as any).get = get; }
    forget();
    expect((await f.call('GET', route())).body.table.table).toMatchObject({ act: 'ask' });
    await f.call('POST', route(), me, { preset: 'inherit' });
  });

  it('a project with no organization (older rows) is the personal organization’s, as the store lists it (rowToProject maps it; review #1460)', async () => {
    const old = await f.g.store.createProject('Old', {});
    await (f.g.store as any).db.prepare('UPDATE projects SET organizationId = NULL WHERE id = ?').run(old.id);
    const { AutonomyRoutes } = await import('../src/gateway/autonomy-routes.js');
    const routes = new AutonomyRoutes({ store: f.g.store, autonomy: autonomyFor(f.g.store) } as never);
    expect(await (routes as any).organizationOf({ kind: 'project', id: old.id })).toBe('org_personal');
    expect(await (routes as any).organizationOf({ kind: 'project', id: 'proj_gone' })).toBeUndefined();
  });

  it('a Do on Lending in a project: the organization’s owner only', async () => {
    expect((await f.call('PATCH', route(), { cookie: admin.cookie }, { cells: { lending: 'do' } })).status).toBe(403);
    expect((await f.call('PATCH', route(), { cookie: f.cookie }, { cells: { lending: 'do' } })).body).toMatchObject({ table: { lending: 'do' }, warning: OWNER_DO_WARNING });
    await f.call('POST', route(), { cookie: f.cookie }, { preset: 'inherit' });
  });
});

describe('“Always ▾” on an organization’s card', () => {
  async function asking(row: 'money' | 'lending', shortcuts: Array<{ kind: string; label: string }>) {
    const { bearer, task } = await agent(['task:read']);
    const request = await new PermissionRequests(f.g.store, f.organization.id).request({ taskId: task.id, projectId: f.site.id, role: 'do',
      capabilities: ['review:approve'] as never[], audience: [`user:${f.user.id}`], recipients: [f.user.id], reason: 'x', requestedBy: `task-agent:${task.id}:do` });
    await keepCard(f.g.store, 'permission', request.id, { row, kind: row === 'money' ? 'pay' : 'lend', what: 'Pay host.example', place: { kind: 'merchant', key: 'host.example' },
      shortcuts, decider: 'organization', owner: f.organization.id, scope: { kind: 'organization', id: f.organization.id } } as never);
    return { bearer, body: (kind: string) => ({ request: 'permission', id: request.id, task: task.id, organizationId: f.organization.id, kind }) };
  }
  const route = () => `/api/organizations/${f.organization.id}/autonomy`;
  // The route the card's button posts to (its session the organization's).
  const shortcut = () => `/api/autonomy/shortcut?organizationId=${f.organization.id}`;

  it('changes the organization’s table once for someone who may (an admin too), never an agent; one call undoes it', async () => {
    await f.call('PATCH', route(), { cookie: f.cookie }, { preset: 'full', cells: { money: 'ask' } });
    const { bearer, body } = await asking('money', [{ kind: 'kind', label: 'Money: always allow' }]);
    expect((await f.call('POST', shortcut(), { bearer }, body('kind'))).status).toBe(403);
    const notOffered = await f.call('POST', shortcut(), { cookie: admin.cookie }, body('preset'));
    expect(notOffered.status, JSON.stringify(notOffered.body)).toBe(400);
    const clicks = await Promise.all([1, 2].map(() => f.call('POST', shortcut(), { cookie: admin.cookie }, body('kind'))));
    expect(clicks.map((r) => r.status).sort()).toEqual([200, 409]);
    const done = clicks.find((r) => r.status === 200)!;
    expect(done.body).toMatchObject({ done: true, allowOnce: true, scope: { kind: 'organization', id: f.organization.id }, autonomy: { table: { money: 'do' } } });
    expect((await f.call('GET', `${route()}/history`)).body.changes[0]).toMatchObject({ by: `user:${admin.id}`, via: 'card' });
    expect((await f.call('POST', `${route()}/undo`, { cookie: admin.cookie }, { version: done.body.undo })).body.table.money).toBe('ask');
    await f.call('PATCH', route(), { cookie: f.cookie }, { preset: 'full', cells: {} });
  });

  it('never a Do on Security or Lending from a card, even an owner’s', async () => {
    const { body } = await asking('lending', [{ kind: 'here', label: 'Always allow host.example' }]);
    const refused = await f.call('POST', shortcut(), { cookie: f.cookie }, body('here'));
    expect(refused.status).toBe(403);
    expect((await f.call('GET', route())).body.table.lending).toBe('authorizer');
  });
});
