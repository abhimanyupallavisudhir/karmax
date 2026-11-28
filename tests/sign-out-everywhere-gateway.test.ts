import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';

/**
 * "Sign out everywhere" through the gateway, with real Better Auth sessions,
 * CLI device logins and personal tokens (wiki features/sign-out-everywhere).
 * What it does to tasks: tests/sign-out-everywhere.test.ts.
 */
let f: AppGrantFixture;
beforeAll(async () => { f = await appGrantFixture(); });
afterAll(async () => { await f.g.close(); });

async function signIn(email: string, password: string) {
  const response = await fetch(`${f.g.url}/api/auth/sign-in/email`, { method: 'POST',
    headers: { origin: f.g.url, 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${crypto.randomInt(2, 250)}` },
    body: JSON.stringify({ email, password }) });
  expect(response.status).toBe(200);
  return response.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
}
const me = (auth: { cookie?: string; bearer?: string }) => f.call('GET', '/api/user/me', auth);

/** A task acting for `userId`, with the permission tasks record when someone authorizes them. */
async function delegatedTask(userId: string, title: string, params: Record<string, unknown> = {}) {
  const task = await f.g.store.createTask({ projectId: f.site.id, title, workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId }, params: { prompt: title, ...params } });
  const person = (await f.g.tokens.mintPrincipal(`user:${userId}`, ['task:read'], f.site.id, 60_000, f.organization.id)).token;
  const delegation = (await f.g.tokens.delegateHuman(person, { taskId: task.id, projectId: f.site.id, organizationId: f.organization.id }))!;
  await f.g.store.updateTaskParams(task.id, { ...task.params, _authorization: { level: 'developer', principal: `user:${userId}`,
    capabilities: ['task:read'], delegationId: delegation.id } });
  return { task, delegationId: delegation.id };
}
const mint = (taskId: string, userId: string, delegationId: string) => f.g.tokens.mint({ taskId, profileId: 'do', role: 'do',
  principal: `user:${userId}`, projectId: f.site.id, organizationId: f.organization.id, ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId });

describe('signing out everywhere through the API', () => {
  it('ends every session and token of the person, after saying what stops; never as a task\'s agent', async () => {
    const phone = await signIn(f.user.email, f.password);
    const cli = await f.deviceLogin({}, 'laptop');
    const pat = (await f.call('POST', '/api/user/tokens', { cookie: f.cookie }, { name: 'CI', expiresInDays: 30 })).body.token as string;
    for (const auth of [{ cookie: f.cookie }, { cookie: phone }, { bearer: cli.access_token }, { bearer: pat }]) expect((await me(auth)).status).toBe(200);
    const series = await delegatedTask(f.user.id, 'Nightly', { repeatable: true, triggerState: 'armed', triggers: [{ kind: 'schedule', cron: '0 3 * * *' }] });

    // A task's agent, acting for her, may not do it.
    const agent = await mint(series.task.id, f.user.id, series.delegationId);
    expect((await f.call('POST', '/api/user/sign-out-everywhere', { bearer: agent.token }, {})).status).toBe(403);

    const preview = await f.call('GET', '/api/user/sign-out-everywhere', { cookie: f.cookie });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ sessions: 2, apps: 2, total: 1, stopping: [{ id: series.task.id, kind: 'series', title: 'Nightly' }] });

    // From the CLI, as `tavya logout --everywhere` does.
    const done = await f.call('POST', '/api/user/sign-out-everywhere', { bearer: cli.access_token }, {});
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ sessions: 2, apps: 2, stopped: [series.task.id], disarmed: [series.task.id] });
    for (const auth of [{ cookie: f.cookie }, { cookie: phone }, { bearer: cli.access_token }, { bearer: pat }])
      expect((await me(auth)).status, JSON.stringify(auth).slice(0, 20)).toBe(401);
    const refreshed = await f.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: cli.refresh_token, client_id: 'tavya-cli' });
    expect(refreshed.body.error).toBe('invalid_grant');
    await expect(mint(series.task.id, f.user.id, series.delegationId)).rejects.toThrow(/revoked by Ada \(signed out everywhere\)/);
    expect((await f.g.store.auditRecentByActionPrefix('user.signed-out-everywhere'))[0])
      .toMatchObject({ principalId: `user:${f.user.id}`, detail: { userId: f.user.id, sessions: 2, apps: 2 } });

    // She signs in again, and nothing of before is back.
    f.cookie = await signIn(f.user.email, f.password);
    expect((await me({ cookie: f.cookie })).status).toBe(200);
    expect((await f.call('GET', '/api/user/app-grants', { cookie: f.cookie })).body.grants).toEqual([]);
  });

  it('lets an administrator sign a member out, and only someone who may change them', async () => {
    await f.g.store.setOrganizationPlan(f.organization.id, 'team');
    const bob = await f.g.identity.createUser({ name: 'Bob', email: 'bob@example.test', password: 'long-bob-password' });
    await f.g.store.setOrganizationMembership(f.organization.id, bob.id, 'member');
    await f.g.authorization.grant('system:test', { principalId: `user:${bob.id}`, scopeKey: `organization:${f.organization.id}`, profileId: 'developer' });
    const bobCookie = await signIn(bob.email, 'long-bob-password');
    const bobs = await delegatedTask(bob.id, 'Bob\'s report');
    const adas = await delegatedTask(f.user.id, 'Ada\'s report');
    const path = (userId: string) => `/api/organizations/${f.organization.id}/members/${userId}/sign-out-everywhere`;

    // A member may neither look at nor sign out the owner.
    expect((await f.call('GET', path(f.user.id), { cookie: bobCookie })).status).toBe(403);
    expect((await f.call('POST', path(f.user.id), { cookie: bobCookie }, {})).status).toBe(403);

    const preview = await f.call('GET', path(bob.id), { cookie: f.cookie });
    expect(preview.body).toMatchObject({ sessions: 1, total: 1, stopping: [{ id: bobs.task.id }] });
    const done = await f.call('POST', path(bob.id), { cookie: f.cookie }, {});
    expect(done.status).toBe(200);
    expect((await me({ cookie: bobCookie })).status).toBe(401);
    expect((await me({ cookie: f.cookie })).status).toBe(200);
    await expect(mint(bobs.task.id, bob.id, bobs.delegationId)).rejects.toThrow(/revoked by Ada \(signed Bob out everywhere\)/);
    await expect(mint(adas.task.id, f.user.id, adas.delegationId)).resolves.toBeDefined();
    expect((await f.g.store.auditRecentByActionPrefix('user.signed-out-everywhere')).find((entry) => entry.detail.userId === bob.id))
      .toMatchObject({ principalId: `user:${f.user.id}`, scopeKey: `organization:${f.organization.id}`, detail: { userId: bob.id } });
    // Bob is told, by email.
    expect(f.g.mailer.sent.at(-1)).toMatchObject({ to: bob.email, subject: expect.stringMatching(/signed out .* everywhere/) });
  });
});
