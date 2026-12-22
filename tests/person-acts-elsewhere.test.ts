import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';
import { projectScope } from '../src/platform/authorization.js';
import { policyVersions } from '../src/launch/legal.js';
import { AppGrants, type AppGrantCeiling } from '../src/auth/app-grants.js';
import { RENEW_LOGIN_TEMPLATE_ID } from '../src/domain/task-store.js';
import { REFUSAL_JARGON } from '../src/platform/authz/refusal-words.js';

/**
 * A person's browser session (and an app grant's token) is minted for the
 * project its address names. An action that reaches another project of the
 * same organization is judged by the person's own grants there, never refused
 * because of where the token was minted (task #1701: "token is scoped to
 * project proj_…" when installing "Sign back in to Claude before it expires",
 * which always goes to the organization's CEO project). Agents and other
 * bearers stay inside their tokens; no session leaves its organization; an app
 * grant stays as limited as it was made. Every refusal a person reads is in
 * plain words: no ids, capabilities or token jargon.
 */
describe('a person acting in another project of their organization', () => {
  let g: HostedGateway;
  const PASSWORD = 'correct horse battery staple 97';
  const cookies: Record<string, string> = {};
  let org: string, ceo: string, site: string, other: string, owner: string, developer: string, viewer: string, outsiderOrg: string;
  const grants = () => new AppGrants(g.store);
  type Who = string | { bearer: string };
  const call = async (who: Who, method: string, route: string, body?: unknown) => {
    const headers: Record<string, string> = typeof who === 'string' ? { cookie: cookies[who]!, origin: g.url } : { authorization: `Bearer ${who.bearer}` };
    const response = await fetch(`${g.url}${route}`, { method, headers: { ...headers, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const signIn = async (who: string, email: string) => {
    const response = await fetch(`${g.url}/api/auth/sign-in/email`, { method: 'POST',
      headers: { origin: g.url, 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${Object.keys(cookies).length + 60}` },
      body: JSON.stringify({ email, password: PASSWORD }) });
    expect(response.status).toBe(200);
    cookies[who] = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
  };
  const token = async (userId: string, ceiling?: AppGrantCeiling, name = 'nightly script') => ({ bearer: await grants().personalToken(await grants().create({
    userId, kind: 'token', clientId: 'personal', name, expiresAt: Date.now() + 3_600_000, ...(ceiling ? { ceiling } : {}) })) });
  const person = async (name: string, email: string) => {
    const user = await g.identity.createUser({ name, email, password: PASSWORD });
    await g.store.recordPolicyAcceptance({ userId: user.id, context: 'signup', versions: policyVersions('signup') });
    await g.store.setOrganizationMembership(org, user.id, 'member');
    return user.id;
  };
  const plain = (text: unknown) => {
    expect(typeof text).toBe('string');
    expect(text as string, `jargon in "${text}"`).not.toMatch(REFUSAL_JARGON);
  };

  beforeAll(async () => {
    g = await hostedGateway();
    const made = await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Home' });
    owner = made.user.id; org = made.organization.id;
    await g.store.setOrganizationPlan(org, 'team');
    ceo = (await g.store.ensureOrganizationCoordinatorProject(org)).project.id;
    site = (await g.store.createProject('tavya', {}, org)).id;
    other = (await g.store.createProject('pramana', {}, org)).id;
    developer = await person('Dana', 'dana@example.test');
    await g.authorization.grant('system:test', { principalId: `user:${developer}`, scopeKey: projectScope(site), profileId: 'developer' });
    await g.authorization.grant('system:test', { principalId: `user:${developer}`, scopeKey: projectScope(other), profileId: 'developer' });
    viewer = await person('Vic', 'vic@example.test');
    await g.authorization.grant('system:test', { principalId: `user:${viewer}`, scopeKey: projectScope(site), profileId: 'viewer' });
    // Another organization the owner also runs: a session of Home never acts there.
    outsiderOrg = (await g.store.createOrganization({ name: 'Elsewhere', ownerUserId: owner })).id;
    await g.authorization.bootstrapOrganizationOwner('system:test', owner, outsiderOrg);
    await signIn('owner', 'abhi@example.test');
    await signIn('developer', 'dana@example.test');
    await signIn('viewer', 'vic@example.test');
  }, 60_000);
  afterAll(async () => { await g?.close(); });

  it('installs "Sign back in to Claude before it expires" from a project that is not the CEO\'s: the series lands in the CEO project', async () => {
    const installed = await call('owner', 'POST', `/api/projects/${site}/task-store/${RENEW_LOGIN_TEMPLATE_ID}`, {});
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    const series = installed.body.task ?? installed.body;
    expect(series).toMatchObject({ projectId: ceo, params: expect.objectContaining({ repeatable: true, template: RENEW_LOGIN_TEMPLATE_ID }) });
    // Its agent holds what the store task grants, approved by the person who installed it.
    const granted = await g.store.kvGet(`permission:grant:${series.id}`);
    expect(granted ?? '').toContain('model-login:renew');
    // Installed once per organization: listed from any project, and a second install opens it.
    const listed = (await call('owner', 'GET', `/api/projects/${other}/task-store`)).body.tasks.find((item: any) => item.id === RENEW_LOGIN_TEMPLATE_ID);
    expect(listed).toMatchObject({ organizationWide: true, installed: [series.id] });
    const again = await call('owner', 'POST', `/api/projects/${other}/task-store/${RENEW_LOGIN_TEMPLATE_ID}`, {});
    expect((again.body.task ?? again.body).id).toBe(series.id);
  });

  it('installs it through a personal token that reaches the CEO project too', async () => {
    const unlimited = await token(owner);
    const installed = await call(unlimited, 'POST', `/api/projects/${other}/task-store/${RENEW_LOGIN_TEMPLATE_ID}`, {});
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    expect((installed.body.task ?? installed.body).projectId).toBe(ceo);
  });

  it('refuses someone who holds nothing in the CEO project, in plain words that name no project they can\'t see', async () => {
    const refused = await call('developer', 'POST', `/api/projects/${site}/task-store/${RENEW_LOGIN_TEMPLATE_ID}`, {});
    expect(refused.status).toBe(403);
    plain(refused.body.error);
    expect(refused.body.error).toBe('You can’t start tasks in a project you can’t see. Ask an administrator of this organization for access.');
    expect(refused.body.error).not.toMatch(/CEO/);
  });

  it('keeps a token limited to some projects limited, and says it is the token', async () => {
    const limited = await token(owner, { projectIds: [site, other] }, 'site script');
    const refused = await call(limited, 'POST', `/api/projects/${site}/task-store/${RENEW_LOGIN_TEMPLATE_ID}`, {});
    expect(refused.status).toBe(403);
    plain(refused.body.error);
    // The limit is the token's, not the owner's: it says so, and where to make one that may.
    expect(refused.body.error).toMatch(/^This token \(site script\) can’t start tasks in project CEO: .*Apps and tokens\.$/);
  });

  it('never carries a session into another organization', async () => {
    const elsewhere = (await g.store.createProject('theirs', {}, outsiderOrg)).id;
    const task = await g.store.createTask({ projectId: elsewhere, title: 'Theirs', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, createdBy: { kind: 'user', userId: owner } });
    // From Home's project, a dependency on another organization's task is refused, as before.
    const refused = await call('owner', 'POST', `/api/projects/${site}/tasks`, { title: 'After theirs', draft: true,
      params: { prompt: 'x', triggers: [{ kind: 'dependency', tasks: [task.id] }] } });
    expect([403, 404]).toContain(refused.status);
    plain(refused.body.error);
  });

  it('opens a Review file for someone who may read the task but not run its actions', async () => {
    const task = await g.store.createTask({ projectId: site, title: 'Report', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, createdBy: { kind: 'user', userId: owner } });
    await g.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'just-do', stage: 'review', status: 'active', messages: [], actions: [], state: {},
      reviewInfo: { actions: [{ kind: 'open', label: 'Report', target: 'https://example.test/report.html' }, { kind: 'run', label: 'Serve', command: 'true' }] } } as any);
    // Before: "missing capability task:review:execute" for a Developer opening another person's report (24 refusals in production).
    const opened = await call('viewer', 'POST', `/api/tasks/${task.id}/review-action`, { index: 0 });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    // Running a command in the task's computer still needs the right to run Review actions, said plainly.
    const ran = await call('viewer', 'POST', `/api/tasks/${task.id}/review-action`, { index: 1 });
    expect(ran.status).toBe(403);
    plain(ran.body.error);
    expect(ran.body.error).toMatch(/^You can’t run Review actions in project tavya: you’re a Viewer there, and it takes Project maintainer or above\. .* can give you access\.$/);
  });

  it('words the route gate\'s refusals for people, and keeps the precise reason in the audit log', async () => {
    const refused = await call('viewer', 'POST', `/api/projects/${site}/tasks`, { title: 'Mine', draft: true, params: { prompt: 'x' } });
    expect(refused.status).toBe(403);
    plain(refused.body.error);
    expect(refused.body.error).toMatch(/^You can’t start tasks in project tavya: you’re a Viewer there, and it takes Developer or above\. Abhi can give you access\.$/);
    const audited = await g.store.db.prepare(`SELECT detail FROM audit_log WHERE action = 'http.denied.task:create' ORDER BY seq DESC LIMIT 1`).get() as { detail: string };
    expect(JSON.parse(audited.detail).reason).toMatch(/missing capability task:create/);
  });

  it('audits a refusal raised inside a handler, as the gate\'s are', async () => {
    await call('developer', 'POST', `/api/projects/${site}/task-store/${RENEW_LOGIN_TEMPLATE_ID}`, {});
    const audited = await g.store.db.prepare(`SELECT "principalId" AS principal, detail FROM audit_log WHERE action = 'http.denied.handler' ORDER BY seq DESC LIMIT 1`)
      .get() as { principal: string; detail: string };
    expect(audited.principal).toBe(`user:${developer}`);
    expect(JSON.parse(audited.detail)).toMatchObject({ method: 'POST', reason: expect.stringMatching(/missing capability task:create/), missing: 'task:create' });
  });

  it('answers an address with an empty part as missing, not as a refusal across the installation', async () => {
    const lost = await call('owner', 'POST', '/api/tasks//messages', { text: 'hi' });
    expect(lost.status).toBe(404);
  });

  it('tells someone who only the installation\'s operator could let in so, without jargon', async () => {
    const refused = await call('viewer', 'GET', '/api/users');
    expect(refused.status).toBe(403);
    plain(refused.body.error);
    expect(refused.body.error).toBe('Only this installation’s operator can see everyone’s accounts across the whole installation.');
  });
});
