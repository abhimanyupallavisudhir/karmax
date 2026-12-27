import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appGrantFixture } from './helpers/app-grants.js';
import { siteOkKey } from '../src/platform/person-browser.js';

/**
 * A browser card answered from For you (task #1567; wiki features/browser-extension
 * § Cards, features/task-status § Answers on the item). The row draws the
 * `actions` of the task's Status asks and calls exactly their route: the card's
 * own answer route, with every rule the task page's Allow keeps — only the
 * browser's person answers (not the organization's admin, not the task's agent),
 * a sensitive site is allowed for that very site alone, and a card answered
 * anywhere is answered everywhere.
 */
describe('a browser card’s one-click answers, as For you calls them', () => {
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

      // Ada's task asks, in her browser, for a sign-in site (sensitive: asked per site, as PersonBrowser.site asks it).
      const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Shop', workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'user', userId: ada }, params: { prompt: 'shop' } });
      const now = Date.now();
      const card = (id: string, kind: 'site' | 'action', site: string, message: string, at: number) => f.g.store.kvSet(`mcp-elicitation:${task.id}:${id}`, JSON.stringify({
        id, organizationId: org, projectId: f.site.id, taskId: task.id, role: 'do',
        source: { kind: 'browser', connectionId: `browser-${kind}:${ada}`, label: 'Ada’s browser', server: site, accountId: `browser:${ada}:${site}` },
        deciders: { userId: ada }, tool: 'person_browser', args: { kind, site }, policy: 'ask', fingerprint: `fp-${id}`, status: 'open', createdAt: at,
        request: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } } }));
      await card('el_site', 'site', 'accounts.google.com',
        'Let agents use **accounts.google.com** in your browser? It is a sign-in site: agents could act as you there.', now);
      await card('el_send', 'action', 'mail.example', 'Click **“Send”** on **mail.example** in your browser? It sends a message.', now + 1);
      const asks = async (auth?: { cookie: string }) => ((await f.call('GET', `/api/tasks/${task.id}/status`, auth)).body.items as any[])
        .filter((item) => item.kind === 'elicitation');

      // Ada sees each with the task page's answers (newest first, wiki features/task-status § Order); what follows the question (the warning) is its body.
      const mine = await asks();
      expect(mine.map((item) => [item.id, item.title, item.body, item.mayDecide, item.actions?.map((a: any) => a.label)])).toEqual([
        ['elicitation:el_send', 'Click “Send” on mail.example in your browser?', 'It sends a message.', true, ['Allow once', 'Deny']],
        ['elicitation:el_site', 'Let agents use accounts.google.com in your browser?', 'It is a sign-in site: agents could act as you there.', true, ['Allow once', 'Deny']],
      ]);
      const allowSite = mine.find((item) => item.id === 'elicitation:el_site').actions[0];
      expect(allowSite).toEqual(expect.objectContaining({ primary: true,
        route: { method: 'POST', path: `/api/tasks/${task.id}/elicitations/el_site`, body: { action: 'accept' } } }));

      // The organization's admin and the project's maintainer is not the browser's person: no answers for her, and the route refuses her.
      expect((await asks(asBea)).map((item) => [item.mayDecide, item.actions])).toEqual([[false, undefined], [false, undefined]]);
      expect((await f.call('POST', allowSite.route.path, asBea, allowSite.route.body)).status).toBe(403);
      // Nor does the task's own agent answer it (an agent never answers a person's card).
      await f.g.store.putHumanDelegation('dlg_ada', { id: 'dlg_ada', taskId: task.id, humanUserId: ada, projectIds: [f.site.id],
        organizationId: org, issuedAt: now, expiresAt: now + 600_000 }, now + 600_000);
      const agent = (await f.g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${ada}`, projectIds: [f.site.id],
        organizationId: org, ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId: 'dlg_ada' })).token;
      expect((await f.call('POST', allowSite.route.path, { bearer: agent }, allowSite.route.body)).status).toBe(403);
      expect((await f.call('GET', `/api/tasks/${task.id}/elicitations`)).body.map((c: any) => c.status)).toEqual(['open', 'open']);

      // Ada's click: the card is answered, and that very site is allowed to this task until it ends — not google.com, not her other tasks.
      const answered = await f.call('POST', allowSite.route.path, undefined, allowSite.route.body);
      expect(answered.status).toBe(200);
      const cards = (await f.call('GET', `/api/tasks/${task.id}/elicitations`)).body;
      expect(cards.find((c: any) => c.id === 'el_site')).toMatchObject({ status: 'accepted', decidedBy: `user:${ada}` });
      expect(await f.g.store.kvGet(siteOkKey(ada, task.id, 'accounts.google.com'))).toBeTruthy();
      expect(await f.g.store.kvGet(siteOkKey(ada, task.id, 'google.com'))).toBeUndefined();
      expect((await f.call('GET', '/api/user/browser')).body.sites['accounts.google.com']).toBeUndefined();
      // Answered once, it is answered everywhere: its item is done and offers nothing, and a second click changes nothing.
      expect((await asks()).map((item) => [item.id, item.done, item.actions?.length ?? 0]).sort()).toEqual([['elicitation:el_send', false, 2], ['elicitation:el_site', true, 0]]);
      const send = mine.find((item) => item.id === 'elicitation:el_send');
      const again = await f.call('POST', send.actions[1].route.path, undefined, send.actions[1].route.body);
      expect(again.status).toBe(200);
      expect((await f.call('POST', send.actions[0].route.path, undefined, send.actions[0].route.body)).status).not.toBe(200);
      expect((await f.call('GET', `/api/tasks/${task.id}/elicitations`)).body.find((c: any) => c.id === 'el_send')).toMatchObject({ status: 'declined' });
    } finally { await f.g.close(); }
  }, 60_000);
});
