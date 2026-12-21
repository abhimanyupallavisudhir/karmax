import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appGrantFixture } from './helpers/app-grants.js';

/**
 * “Browser requests answered by” through the gateway (wiki
 * features/browser-extension § Who answers): each person sets their own, from
 * their own session; an organization's admin cannot set a member's (there is
 * no route that names another person); an agent acting for the person may only
 * take it back towards them; Profile → Browser lists what the Authorizer
 * decided. The routing itself: tests/person-browser.test.ts.
 */
describe('Browser requests answered by: the person’s own choice', () => {
  it('a member sets theirs; the organization’s admin sets only their own; an agent of the member’s task may only narrow it', async () => {
    const f = await appGrantFixture();
    try {
      const org = f.organization.id;
      // Bea, a member of Ada's organization, signed in.
      const password = 'another-long-fixture-password';
      const bea = await f.g.identity.createUser({ name: 'Bea', email: 'bea@example.test', password });
      await f.g.store.setOrganizationPlan(org, 'team');
      await f.g.store.setOrganizationMembership(org, bea.id, 'member');
      const signIn = await fetch(`${f.g.url}/api/auth/sign-in/email`, { method: 'POST',
        headers: { origin: f.g.url, 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${crypto.randomInt(2, 250)}` },
        body: JSON.stringify({ email: bea.email, password }) });
      const beaCookie = signIn.headers.get('set-cookie')?.match(/better-auth\.session_token=[^;]+/)?.[0] ?? '';
      expect(beaCookie).not.toBe('');
      const asBea = { cookie: beaCookie };

      // Default: You, for everyone who never chose.
      expect((await f.call('GET', '/api/user/browser', asBea)).body).toMatchObject({ answeredBy: 'me', authorizerDecisions: [], authorizerChosen: false });

      // Ada (the organization's owner and admin) tries to set Bea's: every route addresses the caller's own browser.
      expect((await f.call('PATCH', `/api/user/browser?userId=${bea.id}`, undefined, { answeredBy: 'authorizer', userId: bea.id })).body.answeredBy).toBe('authorizer');
      expect([403, 404]).toContain((await f.call('PATCH', `/api/users/${bea.id}/browser`, undefined, { answeredBy: 'authorizer' })).status);
      expect((await f.call('GET', '/api/user/browser', asBea)).body.answeredBy).toBe('me');
      expect((await f.call('GET', '/api/user/browser')).body.answeredBy).toBe('authorizer');

      // Bea's own task's agent, acting for her, cannot widen it …
      const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Shop', workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'user', userId: bea.id }, params: { prompt: 'shop' } });
      const now = Date.now();
      await f.g.store.putHumanDelegation('dlg_bea', { id: 'dlg_bea', taskId: task.id, humanUserId: bea.id, projectIds: [f.site.id],
        organizationId: org, issuedAt: now, expiresAt: now + 600_000 }, now + 600_000);
      const agent = (await f.g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${bea.id}`, projectIds: [f.site.id],
        organizationId: org, ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId: 'dlg_bea' })).token;
      const widened = await f.call('PATCH', '/api/user/browser', { bearer: agent }, { answeredBy: 'authorizer' });
      expect(widened.status).toBe(400);
      expect(widened.body.error).toMatch(/Only the person/);
      // … Bea can, from her session (it maps onto her table: Act asks, and her Authorizer decides it) …
      expect((await f.call('PATCH', '/api/user/browser', asBea, { ordinaryActions: 'ask' })).status).toBe(200);
      expect((await f.call('PATCH', '/api/user/browser', asBea, { answeredBy: 'authorizer-except-sensitive' })).body.answeredBy).toBe('authorizer-except-sensitive');
      // … and the agent may take it back to her.
      expect((await f.call('PATCH', '/api/user/browser', { bearer: agent }, { answeredBy: 'me' })).body.answeredBy).toBe('me');
      expect((await f.call('PATCH', '/api/user/browser', asBea, { answeredBy: 'nobody' })).status).toBe(400);

      // Each change is audited with who made it.
      const audits = await f.g.store.auditRecentByActionPrefix('person-browser.answered-by');
      expect(audits.map((row: any) => [row.principalId, row.detail.owner, row.detail.from, row.detail.value])).toEqual(expect.arrayContaining([
        [`user:${f.user.id}`, f.user.id, 'me', 'authorizer'],
        [`user:${bea.id}`, bea.id, 'me', 'authorizer-except-sensitive'],
        [expect.stringContaining(task.id), bea.id, 'authorizer-except-sensitive', 'me'],
      ]));
    } finally { await f.g.close(); }
  });

  it('Profile → Browser lists what the Authorizer decided for the person: who, when, what, in which task', async () => {
    const f = await appGrantFixture();
    try {
      const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Shop', workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'user', userId: f.user.id }, params: { prompt: 'shop' } });
      await f.g.store.numberTask(task.id);
      const numbered = (await f.g.store.getTask(task.id))!;
      // As PersonBrowser.decided records one (tests/person-browser.test.ts makes them for real).
      await f.g.store.kvSet(`person-browser:authorizer:${f.user.id}:000001765000000000-el_1`, JSON.stringify({ ts: 1765000000000, cardId: 'el_1',
        taskId: task.id, taskNum: numbered.num, projectId: f.site.id, organizationId: f.organization.id, kind: 'site', site: 'example.com',
        question: 'Let agents use example.com in your browser?', answer: 'allowed', avatarId: 'task_gone', reason: 'The task shops there.' }));
      const listed = (await f.call('GET', '/api/user/browser')).body.authorizerDecisions;
      expect(listed).toEqual([expect.objectContaining({ ts: 1765000000000, taskId: task.id, taskNum: numbered.num, site: 'example.com',
        question: 'Let agents use example.com in your browser?', answer: 'allowed', avatarName: 'Your Authorizer', reason: 'The task shops there.' })]);
    } finally { await f.g.close(); }
  });
});
