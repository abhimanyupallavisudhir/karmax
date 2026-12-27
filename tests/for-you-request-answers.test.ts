import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appGrantFixture } from './helpers/app-grants.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { lentSites } from '../src/platform/lent.js';

/**
 * A site request answered from For you (task #1567, #1796; wiki features/simple-permissions,
 * features/task-status § Answers on the item). The row draws the `actions` of the task's
 * Status asks and calls exactly their route: the vault request's own resolve route, with
 * every rule it keeps — only the browser's person (or their Authorizer) answers, not the
 * organization's admin, not the task's agent; a yes lends that site to all their tasks;
 * a request answered anywhere is answered everywhere.
 */
describe('a site request’s one-click answers, as For you calls them', () => {
  it('are offered to its person alone and go through the card’s own route, with its rules', async () => {
    const f = await appGrantFixture();
    try {
      const org = f.organization.id;
      const ada = f.user.id;
      // Bea administers Ada's organization and maintains the task's project.
      const password = 'another-long-fixture-password';
      const bea = await f.g.identity.createUser({ name: 'Bea', email: 'bea@example.test', password });
      await f.g.store.setOrganizationPlan(org, 'team');
      await f.g.store.setOrganizationMembership(org, bea.id, 'admin');
      await f.g.store.setProjectMembership(f.site.id, { kind: 'user', userId: bea.id }, 'maintainer');
      const signIn = await fetch(`${f.g.url}/api/auth/sign-in/email`, { method: 'POST',
        headers: { origin: f.g.url, 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${crypto.randomInt(2, 250)}` },
        body: JSON.stringify({ email: bea.email, password }) });
      const asBea = { cookie: signIn.headers.get('set-cookie')?.match(/better-auth\.session_token=[^;]+/)?.[0] ?? '' };
      expect(asBea.cookie).not.toBe('');

      // Ada's task asks to use github.com in her own Chrome (it holds her sign-in there), as PersonBrowser asks it.
      const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Shop', workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'user', userId: ada }, params: { prompt: 'shop' } });
      const now = Date.now();
      const vault = new VaultItems(f.g.store, undefined, undefined, org, undefined, f.site.id);
      const asked = await vault.requestSite({ taskId: task.id, projectId: f.site.id, owner: ada, site: { site: 'github.com', reason: 'signed-in' } });
      expect(asked.status).toBe('needs_approval');
      const asks = async (auth?: { cookie: string }) => ((await f.call('GET', `/api/tasks/${task.id}/status`, auth)).body.items as any[])
        .filter((item) => item.kind === 'credential');

      const mine = await asks();
      expect(mine.map((item) => [item.title, item.mayDecide, item.actions?.map((a: any) => a.label)])).toEqual([
        ['Let agents use github.com as you?', true, ['Allow', 'Deny']]]);
      const allow = mine[0].actions[0];
      expect(allow.route.body).toEqual({ action: 'always' });

      // The organization's admin and the project's maintainer is not the browser's person: no answers for her, and the route refuses her.
      expect((await asks(asBea)).map((item) => [item.mayDecide, item.actions])).toEqual([[false, undefined]]);
      expect((await f.call('POST', allow.route.path, asBea, allow.route.body)).status).toBe(403);
      // Nor does the task's own agent answer it (an agent acting for Ada is not her Authorizer).
      await f.g.store.putHumanDelegation('dlg_ada', { id: 'dlg_ada', taskId: task.id, humanUserId: ada, projectIds: [f.site.id],
        organizationId: org, issuedAt: now, expiresAt: now + 600_000 }, now + 600_000);
      const agent = (await f.g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${ada}`, projectIds: [f.site.id],
        organizationId: org, ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId: 'dlg_ada' })).token;
      expect((await f.call('POST', allow.route.path, { bearer: agent }, allow.route.body)).status).toBe(403);
      expect(await lentSites(f.g.store, ada)).toEqual([]);

      // Ada's click: github.com is lent to every task acting for her, until she revokes it.
      const answered = await f.call('POST', allow.route.path, undefined, allow.route.body);
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect((await lentSites(f.g.store, ada)).map((l) => l.site)).toEqual(['github.com']);
      expect((await f.call('GET', '/api/user/lent')).body.sites.map((l: any) => l.site)).toEqual(['github.com']);
      // Answered once, it is answered everywhere: its item is done and offers nothing, and a second click changes nothing.
      expect((await asks()).map((item) => [item.done, item.actions?.length ?? 0])).toEqual([[true, 0]]);
      expect((await f.call('POST', allow.route.path, undefined, allow.route.body)).status).not.toBe(200);
      // Revoked from Profile → Access: the next task asks again.
      expect((await f.call('DELETE', '/api/user/lent/sites/github.com')).status).toBe(200);
      expect(await lentSites(f.g.store, ada)).toEqual([]);
    } finally { await f.g.close(); }
  }, 60_000);
});
