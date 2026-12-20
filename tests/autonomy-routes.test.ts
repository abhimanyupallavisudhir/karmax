import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { MockPaymentProvider, PaymentRegistry, VaultCardProvider } from '../src/autonomy/payments.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { keepCard } from '../src/platform/autonomy/cards.js';

/**
 * Autonomy through the gateway with real sessions (wiki features/autonomy § API;
 * planned/autonomy § Decisions 6): the person loosens and tightens their own
 * table from their session; an agent acting for them may tighten, never loosen,
 * on every write route (the table, exceptions, the burst brake, Undo, a task's
 * field, card shortcuts, sharing, a card's cap), and its change is logged with
 * its task. The card's "Always ▾" is the person's alone, answers the card, and
 * is undone by one call.
 */
const TEST_CARD = { number: '4242424242424242', cvc: '123', expMonth: 12, expYear: 2035 };
let f: AppGrantFixture;
beforeAll(async () => {
  f = await appGrantFixture(({ store, broker }) => {
    const registry = new PaymentRegistry(store);
    registry.register(new MockPaymentProvider(store));
    registry.register(new VaultCardProvider(store, broker));
    return { paymentRegistry: registry };
  });
});
afterAll(async () => { await f.g.close(); });

/** An agent of a task acting for `userId`, allowed to edit tasks. */
async function delegatedAgent(userId: string, params: { prompt: string } & Record<string, unknown> = { prompt: 'work' }, extra: string[] = [],
  principal = `user:${userId}`) {
  const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Work', workflow: 'just-do', workflowVersion: '1',
    createdBy: { kind: 'user', userId }, params });
  const caps = ['task:read', 'task:edit', ...extra] as never[];
  const person = (await f.g.tokens.mintPrincipal(`user:${userId}`, caps, f.site.id, 60_000, f.organization.id)).token;
  const delegation = (await f.g.tokens.delegateHuman(person, { taskId: task.id, projectId: f.site.id, organizationId: f.organization.id }))!;
  const bearer = (await f.g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal, projectId: f.site.id,
    organizationId: f.organization.id, ceiling: caps, grantorCaps: caps, delegationId: delegation.id })).token;
  return { bearer, task };
}

describe('the person’s table: they loosen; an agent acting for them only tightens', () => {
  it('preset, cells, exceptions, the burst brake and Undo, both directions, each logged with who', async () => {
    const me = { cookie: f.cookie };
    const start = (await f.call('GET', `/api/user/autonomy?organizationId=${f.organization.id}`)).body;
    expect(start).toMatchObject({ preset: 'balanced', table: { read: 'do', act: 'do', sensitive: 'ask', security: 'ask', money: 'ask', lending: 'ask' },
      customized: false, burstBrake: true, authorizer: null, next: { preset: 'delegated', needsAuthorizer: true } });
    const { bearer, task } = await delegatedAgent(f.user.id);
    const agent = { bearer };

    // The person loosens and tightens freely.
    expect((await f.call('PATCH', '/api/user/autonomy', me, { preset: 'full' })).body).toMatchObject({ preset: 'full', table: { money: 'do' } });
    expect((await f.call('PATCH', '/api/user/autonomy', me, { preset: 'balanced', cells: { act: 'ask' } })).body)
      .toMatchObject({ preset: 'balanced', customized: true, table: { act: 'ask' } });

    // An agent: every loosening is refused (403) and changes nothing …
    const loosenings: Array<Record<string, unknown>> = [
      { preset: 'full' }, { cells: { act: 'do' } }, { cells: {} }, { burstBrake: false },
      { addExceptions: [{ rows: ['money'], place: { kind: 'site', key: 'shop.example' }, cell: 'do' }] },
    ];
    for (const body of loosenings) {
      const refused = await f.call('PATCH', '/api/user/autonomy', agent, body);
      expect([JSON.stringify(body), refused.status]).toEqual([JSON.stringify(body), 403]);
      expect(refused.body.error).toMatch(/Only you can .*an agent acting for you may only tighten/);
    }
    expect((await f.call('GET', '/api/user/autonomy')).body).toMatchObject({ preset: 'balanced', table: { act: 'ask' }, exceptions: [] });
    // … every tightening is allowed.
    expect((await f.call('PATCH', '/api/user/autonomy', agent, { cells: { act: 'ask', read: 'ask' } })).body.table).toMatchObject({ read: 'ask', act: 'ask' });
    const blocked = (await f.call('PATCH', '/api/user/autonomy', agent, { addExceptions: [{ rows: '*', place: { kind: 'site', key: 'casino.example' }, cell: 'block' }] })).body;
    expect(blocked.exceptions).toEqual([expect.objectContaining({ place: { kind: 'site', key: 'casino.example' }, cell: 'block', via: 'api', by: `task-agent:${task.id}:do` })]);
    // A few at a time: each one is checked against all the others (a flood of them is refused before any work).
    const flood = Array.from({ length: 21 }, (_, i) => ({ rows: '*', place: { kind: 'site', key: `spam${i}.example` }, cell: 'block' }));
    const flooded = await f.call('PATCH', '/api/user/autonomy', agent, { addExceptions: flood });
    expect(flooded.status).toBe(400);
    expect(flooded.body.error).toMatch(/At most 20 exceptions changed at a time/);
    // No reserved or bare names: such a key would cover hosts nobody named.
    for (const key of ['unnamed.invalid', 'com']) {
      const odd = await f.call('PATCH', '/api/user/autonomy', agent, { addExceptions: [{ rows: '*', place: { kind: 'site', key }, cell: 'block' }] });
      expect(odd.status).toBe(400);
      expect(odd.body.error).toMatch(/not a site an exception can name/);
    }
    // Careful asks to act but reads freely: with Read customized to Ask me, it stays so (else the switch would loosen Read).
    expect((await f.call('PATCH', '/api/user/autonomy', agent, { preset: 'careful' })).status).toBe(403);
    expect((await f.call('PATCH', '/api/user/autonomy', agent, { preset: 'careful', cells: { read: 'ask' } })).body).toMatchObject({ preset: 'careful', table: { read: 'ask' } });
    // Removing a block loosens: refused to the agent, the person's to do.
    const blockId = blocked.exceptions[0].id;
    expect((await f.call('PATCH', '/api/user/autonomy', agent, { removeExceptions: [blockId] })).status).toBe(403);

    // The history says who did what, newest first; the agent's changes carry its task.
    const history = (await f.call('GET', '/api/user/autonomy/history')).body.changes;
    expect(history.slice(0, 3).map((c: any) => [c.by, c.via, c.what])).toEqual([
      [`task-agent:${task.id}:do`, 'api', 'Preset: Balanced → Careful'],
      [`task-agent:${task.id}:do`, 'api', 'Exception: casino.example · Everything · Blocked'],
      [`task-agent:${task.id}:do`, 'api', 'Read and browse: Ask me'],
    ]);
    // Undo: the agent cannot undo its own tightening (that loosens) …
    const latest = history[0].version;
    expect((await f.call('POST', '/api/user/autonomy/undo', agent, { version: latest })).status).toBe(403);
    // … the person can; and the agent may undo a loosening of the person's (that tightens).
    expect((await f.call('POST', '/api/user/autonomy/undo', me, { version: latest })).body).toMatchObject({ preset: 'balanced' });
    const loosened = (await f.call('PATCH', '/api/user/autonomy', me, { removeExceptions: [blockId] })).body;
    expect(loosened.exceptions).toEqual([]);
    expect((await f.call('POST', '/api/user/autonomy/undo', agent, { version: loosened.version })).body.exceptions)
      .toEqual([expect.objectContaining({ place: { kind: 'site', key: 'casino.example' }, cell: 'block' })]);
    // An Undo of a change that is no longer the latest says so.
    expect((await f.call('POST', '/api/user/autonomy/undo', me, { version: latest })).status).toBe(400);
    // Agents never choose the Authorizer (Profile → Autonomy's chooser is My Authorizer's route).
    expect((await f.call('PUT', '/api/user/personal-avatars', agent, { organizationId: f.organization.id, avatars: [] })).status).toBe(403);
  });

  it('sharing and a card’s cap: the same rule on their own routes', async () => {
    const me = { cookie: f.cookie };
    const { bearer } = await delegatedAgent(f.user.id);
    const agent = { bearer };
    // Sharing of the browser: an agent narrows, never widens.
    expect((await f.call('PATCH', '/api/user/browser', agent, { sharing: { visibility: 'private' } })).status).toBe(200);
    expect((await f.call('PATCH', '/api/user/browser', agent, { sharing: { visibility: 'organization' } })).status).toBe(403);
    expect((await f.call('PATCH', '/api/user/browser', me, { sharing: { visibility: 'organization' } })).status).toBe(200);
    // A card's cap: an agent lowers it, never raises it.
    const card = (await f.call('POST', '/api/user/cards', me, { label: 'Visa', cap: 5_000, details: TEST_CARD })).body;
    expect((await f.call('PATCH', `/api/user/cards/${card.id}`, agent, { cap: 4_000 })).body).toMatchObject({ cap: 4_000 });
    expect((await f.call('PATCH', `/api/user/cards/${card.id}`, agent, { cap: 9_000 })).status).toBe(403);
    expect((await f.call('PATCH', `/api/user/cards/${card.id}`, me, { cap: 9_000 })).body).toMatchObject({ cap: 9_000 });
    await f.call('DELETE', `/api/user/cards/${card.id}`);
  });
});

describe('a task’s Autonomy field', () => {
  it('is free before its first start; then only stricter, for a person and an agent alike; an agent never loosens it', async () => {
    const me = { cookie: f.cookie };
    const draft = await f.g.store.createTask({ projectId: f.site.id, title: 'Later', workflow: 'just-do', workflowVersion: '1.7.0',
      createdBy: { kind: 'user', userId: f.user.id }, params: { prompt: 'x', draft: true } });
    expect((await f.call('GET', `/api/tasks/${draft.id}/autonomy`)).body).toEqual({ autonomy: 'same' });
    expect((await f.call('PUT', `/api/tasks/${draft.id}/autonomy`, me, { autonomy: 'careful' })).body).toMatchObject({ autonomy: 'careful', before: 'same' });
    expect((await f.call('PUT', `/api/tasks/${draft.id}/autonomy`, me, { autonomy: 'full' })).body).toMatchObject({ autonomy: 'full' });
    expect((await f.call('PUT', `/api/tasks/${draft.id}/autonomy`, me, { autonomy: 'everything' })).status).toBe(400);

    // Started: fixed, only stricter.
    const { bearer, task } = await delegatedAgent(f.user.id, { prompt: 'x', autonomy: 'balanced' });
    expect((await f.call('GET', `/api/tasks/${task.id}/autonomy`)).body).toEqual({ autonomy: 'balanced' });
    expect((await f.call('PUT', `/api/tasks/${task.id}/autonomy`, me, { autonomy: 'full' })).status).toBe(400);
    expect((await f.call('PUT', `/api/tasks/${task.id}/autonomy`, me, { autonomy: 'same' })).status).toBe(400);
    // Its own agent tightens it; then may not loosen it back.
    expect((await f.call('PUT', `/api/tasks/${task.id}/autonomy`, { bearer }, { autonomy: 'careful' })).body).toMatchObject({ autonomy: 'careful', before: 'balanced' });
    const refused = await f.call('PUT', `/api/tasks/${task.id}/autonomy`, { bearer }, { autonomy: 'balanced' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/Only a person can loosen/);
    // An agent editing a draft's parameters may not loosen it either.
    const { bearer: other } = await delegatedAgent(f.user.id);
    const edited = await f.call('PATCH', `/api/tasks/${draft.id}/params`, { bearer: other }, { params: { autonomy: 'careful' } });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect((await f.call('PATCH', `/api/tasks/${draft.id}/params`, { bearer: other }, { params: { autonomy: 'full' } })).status).toBe(403);
    const audits = await f.g.store.auditRecentByActionPrefix('task.autonomy.set');
    expect(audits.map((row: any) => [row.detail.taskId, row.detail.before, row.detail.autonomy])).toEqual(expect.arrayContaining([
      [task.id, 'balanced', 'careful'], [draft.id, 'same', 'careful']]));
  });

  it('an agent editing a draft never loosens the value in force: not by null, by a full replace, nor past Task defaults', async () => {
    const { bearer } = await delegatedAgent(f.user.id, { prompt: 'work' }, ['task:create', 'task:conversation:read']);
    const patch = (taskId: string, body: Record<string, unknown>) => f.call('PATCH', `/api/tasks/${taskId}/params`, { bearer }, body);
    const draftWith = async (params: Record<string, unknown>) => (await f.g.store.createTask({ projectId: f.site.id, title: 'Later', workflow: 'just-do',
      workflowVersion: '1.7.0', createdBy: { kind: 'user', userId: f.user.id }, params: { prompt: 'x', draft: true, ...params } }));
    const autonomyOf = async (taskId: string) => (await f.call('GET', `/api/tasks/${taskId}/autonomy`)).body.autonomy;
    // Its own Careful: null would drop it (back to Same as mine), a full replace without it too.
    const careful = await draftWith({ autonomy: 'careful' });
    expect((await patch(careful.id, { params: { autonomy: null } })).status).toBe(403);
    expect(await autonomyOf(careful.id)).toBe('careful');
    const replaced = await patch(careful.id, { params: { prompt: 'y', draft: true }, replace: true });
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
    expect(await autonomyOf(careful.id)).toBe('careful');
    // Task defaults say Careful and the draft names none: Full would loosen what is in force; Careful and Same-as-defaults are fine.
    await f.g.store.setSettings(f.site.id, '__common__', { ...(await f.g.store.getSettings(f.site.id, '__common__')), autonomy: 'careful' });
    const inherits = await draftWith({});
    expect(await autonomyOf(inherits.id)).toBe('careful');
    expect((await patch(inherits.id, { params: { autonomy: 'full' } })).status).toBe(403);
    expect((await patch(inherits.id, { params: { autonomy: 'same' } })).status).toBe(403);
    expect((await patch(inherits.id, { params: { autonomy: 'careful' } })).status).toBe(200);
    expect(await autonomyOf(inherits.id)).toBe('careful');
    // Nor at creation: an agent's new task names Task defaults' or stricter.
    const create = (autonomy: string) => f.call('POST', `/api/projects/${f.site.id}/tasks`, { bearer },
      { title: 'Child', workflow: 'just-do', draft: true, params: { prompt: 'x', autonomy } });
    const looser = await create('full');
    expect(looser.status).toBe(403);
    expect(looser.body.error).toMatch(/looser than Task defaults/);
    const made = await create('careful');
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    // The person may.
    expect((await f.call('PATCH', `/api/tasks/${inherits.id}/params`, { cookie: f.cookie }, { params: { autonomy: 'full' } })).status).toBe(200);
    await f.g.store.setSettings(f.site.id, '__common__', { ...(await f.g.store.getSettings(f.site.id, '__common__')), autonomy: undefined });
  });
});

describe('a task a trigger started', () => {
  it('its agent is an agent: it only tightens Autonomy, its own and its new tasks’ (tavya-error 8575fa6d74aa8edf)', async () => {
    // `system:triggers` granted its authority (and passes it on to the tasks its agents create).
    const { bearer, task } = await delegatedAgent(f.user.id, { prompt: 'x', autonomy: 'balanced' }, ['task:create'], 'system:triggers');
    const loosen = await f.call('PUT', `/api/tasks/${task.id}/autonomy`, { bearer }, { autonomy: 'full' });
    expect(loosen.status).toBe(403);
    expect(loosen.body.error).toMatch(/Only a person can loosen/);
    await f.g.store.setSettings(f.site.id, '__common__', { ...(await f.g.store.getSettings(f.site.id, '__common__')), autonomy: 'careful' });
    try {
      const looser = await f.call('POST', `/api/projects/${f.site.id}/tasks`, { bearer },
        { title: 'Child', workflow: 'just-do', draft: true, params: { prompt: 'x', autonomy: 'full' } });
      expect(looser.status).toBe(403);
      expect(looser.body.error).toMatch(/looser than Task defaults/);
    } finally {
      await f.g.store.setSettings(f.site.id, '__common__', { ...(await f.g.store.getSettings(f.site.id, '__common__')), autonomy: undefined });
    }
  });
});

describe('a card’s “Always ▾”', () => {
  /** An open browser card of Ada's task, as PersonBrowser.ask records it. */
  async function card(taskId: string, id: string, autonomy: Record<string, unknown>, policy: 'ask' | 'avatar' = 'ask') {
    await f.g.store.kvSet(`mcp-elicitation:${taskId}:${id}`, JSON.stringify({
      id, organizationId: f.organization.id, projectId: f.site.id, taskId, role: 'do',
      source: { kind: 'browser', connectionId: `browser-action:${f.user.id}`, label: 'Ada’s browser', server: 'shop.example', accountId: `browser:${f.user.id}:shop.example` },
      deciders: { userId: f.user.id }, tool: 'person_browser', args: { kind: 'action' }, policy, fingerprint: `fp-${id}`, status: 'open', createdAt: Date.now(),
      request: { mode: 'form', message: 'Click **“Send”** on **shop.example** in your browser? It sends a message.', requestedSchema: { type: 'object', properties: {} } },
      autonomy }));
  }
  const shortcuts = [{ kind: 'here', label: 'Always allow this on shop.example' }, { kind: 'kind', label: 'Act: always allow' },
    { kind: 'preset', label: 'Switch to Full', preview: '…' }];

  it('a double click applies once: the card is claimed first, and the table changes from the version it was read at', async () => {
    const me = { cookie: f.cookie };
    const { task } = await delegatedAgent(f.user.id);
    const subject = { row: 'act', kind: 'send', place: { kind: 'site', key: 'shop.example' }, what: 'Send',
      shortcuts: [{ kind: 'preset', label: 'Switch to Balanced', preview: '…' }, { kind: 'kind', label: 'Act: one step looser' }] };
    for (const [id, kind, check] of [['el_race_1', 'preset', (v: any) => expect(v.preset).toBe('balanced')],
      ['el_race_2', 'kind', (v: any) => expect(v.table.act).toBe('do')]] as const) {
      await f.call('PATCH', '/api/user/autonomy', me, { preset: 'careful', cells: {}, exceptions: [] });
      await card(task.id, id, subject);
      const before = (await f.call('GET', '/api/user/autonomy')).body;
      const clicks = await Promise.all([1, 2, 3].map(() => f.call('POST', '/api/autonomy/shortcut', me, { card: id, task: task.id, kind })));
      expect(clicks.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      const after = (await f.call('GET', '/api/user/autonomy')).body;
      // One step, not three: one version.
      expect(after.version).toBe(before.version + 1);
      check(after);
    }
  });

  it('each changes the table, answers the card, and is undone by one call; the person’s alone, never on an Authorizer’s card', async () => {
    const me = { cookie: f.cookie };
    await f.call('PATCH', '/api/user/autonomy', me, { preset: 'balanced', cells: { act: 'ask' }, exceptions: [] });
    const { bearer, task } = await delegatedAgent(f.user.id);
    const subject = { row: 'act', kind: 'send', place: { kind: 'site', key: 'shop.example' }, what: 'Send', shortcuts };
    const cases: Array<[string, (view: any) => void]> = [
      ['here', (view) => expect(view.exceptions).toEqual([expect.objectContaining({ rows: ['act'], place: { kind: 'site', key: 'shop.example' }, cell: 'do', kinds: ['send'], via: 'card' })])],
      ['kind', (view) => expect(view.table.act).toBe('do')],
      ['preset', (view) => expect(view).toMatchObject({ preset: 'full', customized: false })],
    ];
    for (const [kind, check] of cases) {
      const id = `el_${kind}`;
      await card(task.id, id, subject);
      // Not the agent's, even acting for the person.
      expect((await f.call('POST', '/api/autonomy/shortcut', { bearer }, { card: id, task: task.id, kind })).status).toBe(403);
      if (kind === 'preset') {
        // Balanced's next is Delegated, never skipped: with no Authorizer it is refused, and the card stays open.
        const refused = await f.call('POST', '/api/autonomy/shortcut', me, { card: id, task: task.id, kind });
        expect([refused.status, refused.body.error]).toEqual([400, expect.stringMatching(/needs an Authorizer/)]);
        await f.call('PATCH', '/api/user/autonomy', me, { preset: 'delegated', cells: { act: 'ask' } });
      }
      const before = (await f.call('GET', '/api/user/autonomy')).body;
      const done = await f.call('POST', '/api/autonomy/shortcut', me, { card: id, task: task.id, kind });
      expect([kind, done.status]).toEqual([kind, 200]);
      expect(done.body).toMatchObject({ done: true, undo: before.version + 1, card: { status: 'accepted' } });
      check(done.body.autonomy);
      // Answered: a second shortcut on it is refused.
      expect((await f.call('POST', '/api/autonomy/shortcut', me, { card: id, task: task.id, kind })).status).toBe(409);
      // Undo: back to exactly what it was.
      const undone = (await f.call('POST', '/api/user/autonomy/undo', me, { version: done.body.undo })).body;
      expect([kind, undone.preset, undone.table, undone.exceptions]).toEqual([kind, before.preset, before.table, before.exceptions]);
    }
    // A card its Authorizer decides offers none, and the route refuses one.
    await card(task.id, 'el_routed', subject, 'avatar');
    expect((await f.call('POST', '/api/autonomy/shortcut', me, { card: 'el_routed', task: task.id, kind: 'here' })).status).toBe(403);
    // A shortcut the card did not offer is refused.
    await card(task.id, 'el_none', { ...subject, shortcuts: [] });
    expect((await f.call('POST', '/api/autonomy/shortcut', me, { card: 'el_none', task: task.id, kind: 'preset' })).status).toBe(400);
  });
});

describe('“Always ▾” on a request kept with its card (a permission, a vault use, a spend …)', () => {
  async function asking(decider: 'person' | 'authorizer' = 'person') {
    const { bearer, task } = await delegatedAgent(f.user.id);
    const request = await new PermissionRequests(f.g.store, f.organization.id).request({ taskId: task.id, projectId: f.site.id, role: 'do',
      capabilities: ['review:approve'] as never[], audience: [`user:${f.user.id}`], recipients: [f.user.id], reason: 'Approve the PR', requestedBy: `task-agent:${task.id}:do` });
    await keepCard(f.g.store, 'permission', request.id, { row: 'lending', kind: 'lend', what: `Give task #${task.num} review:approve`, why: 'Approve the PR',
      shortcuts: [{ kind: 'kind', label: 'Lending: one step looser' }], decider, owner: f.user.id } as never);
    const body = (kind: string) => ({ request: 'permission', id: request.id, task: task.id, organizationId: f.organization.id, kind });
    return { bearer, task, request, body };
  }

  it('changes the person’s table once, is undone by one call, and leaves Allow once to the card’s own route', async () => {
    const me = { cookie: f.cookie };
    await f.call('PATCH', '/api/user/autonomy', me, { preset: 'balanced', cells: {}, exceptions: [] });
    const { bearer, request, body } = await asking();
    // Not the agent's, even acting for the person.
    expect((await f.call('POST', '/api/autonomy/shortcut', { bearer }, body('kind'))).status).toBe(403);
    // A shortcut it does not offer.
    expect((await f.call('POST', '/api/autonomy/shortcut', me, body('preset'))).status).toBe(400);
    const before = (await f.call('GET', '/api/user/autonomy')).body;
    const clicks = await Promise.all([1, 2].map(() => f.call('POST', '/api/autonomy/shortcut', me, body('kind'))));
    expect(clicks.map((r) => r.status).sort()).toEqual([200, 409]);
    const done = clicks.find((r) => r.status === 200)!;
    expect(done.body).toMatchObject({ done: true, allowOnce: true, undo: before.version + 1 });
    expect(done.body.autonomy.table.lending).not.toBe(before.table.lending);
    // Still open: its Allow once answers it, through its own route.
    expect((await new PermissionRequests(f.g.store, f.organization.id).requests({ taskId: request.taskId }))[0]).toMatchObject({ status: 'pending' });
    const undone = (await f.call('POST', '/api/user/autonomy/undo', me, { version: done.body.undo })).body;
    expect([undone.preset, undone.table, undone.exceptions]).toEqual([before.preset, before.table, before.exceptions]);
  });

  it('never on a card its Authorizer decides, nor on someone else’s or an answered one', async () => {
    const me = { cookie: f.cookie };
    const routed = await asking('authorizer');
    expect((await f.call('POST', '/api/autonomy/shortcut', me, routed.body('kind'))).status).toBe(403);
    const answered = await asking();
    await new PermissionRequests(f.g.store, f.organization.id).resolve(answered.request.id, { action: 'deny', by: `user:${f.user.id}` });
    expect((await f.call('POST', '/api/autonomy/shortcut', me, answered.body('kind'))).status).toBe(404);
    expect((await f.call('POST', '/api/autonomy/shortcut', me, { ...answered.body('kind'), id: 'preq_nope' })).status).toBe(404);
  });
});

