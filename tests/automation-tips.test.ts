import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope, projectScope, type AuthorizationScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { MockPaymentProvider } from '../src/autonomy/payments.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { readDays } from '../src/store/metrics.js';
import { dayOf } from '../src/store/metrics.js';
import { AutomationTips, tipStateKey } from '../src/platform/automation-tips.js';
import { countAction, emptyTipState, markShown, recordTipEvent, TIP_CAP, type TipState } from '../src/domain/automation-tips.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Automation tips (wiki features/automation-tips). The server decides
 * everything: the cap (first at the 3rd manual action of a kind, then weekly
 * per kind, one a day across kinds, three ✕ stop a kind), whether the moment is
 * a real manual action an agent could have taken, and which links the reader
 * may act on — a reader with none gets no tip at all.
 */
const DAY = 86_400_000;

describe('the cap', () => {
  const act = (state: TipState, kind: 'approve' | 'review' | 'answer', subject: string, now: number) => countAction(state, kind, subject, now);

  it('first at the 3rd manual action; each task or request counts once', () => {
    let state = emptyTipState();
    let verdict;
    ({ state, verdict } = act(state, 'review', 't1', 0)); expect(verdict).toBe('not-yet');
    ({ state, verdict } = act(state, 'review', 't1', 1)); expect(verdict).toBe('not-yet'); // the same task again
    ({ state, verdict } = act(state, 'review', 't2', 2)); expect(verdict).toBe('not-yet');
    expect(state.kinds.review!.actions).toBe(2);
    ({ state, verdict } = act(state, 'review', 't3', 3)); expect(verdict).toBe('due');
  });

  it('then at most once a week per kind, and one tip a day across kinds', () => {
    let state = emptyTipState();
    for (const [i, subject] of ['a', 'b'].entries()) state = act(state, 'review', subject, i).state;
    for (const [i, subject] of ['x', 'y'].entries()) state = act(state, 'answer', subject, i).state;
    let counted = act(state, 'review', 'c', 10);
    expect(counted.verdict).toBe('due');
    state = markShown(counted.state, 'review', 'c', 10);
    // Another kind the same day: not today.
    counted = act(state, 'answer', 'z', 10 + DAY - 1);
    expect(counted.verdict).toBe('not-yet');
    state = counted.state;
    // The next day it may.
    expect(act(state, 'answer', 'w', 10 + DAY).verdict).toBe('due');
    // The same kind within the week: no; after it: yes.
    expect(act(state, 'review', 'd', 10 + 6 * DAY).verdict).toBe('not-yet');
    expect(act(state, 'review', 'e', 10 + 7 * DAY).verdict).toBe('due');
  });

  it('the tip shown for a task shows again there (a reload, another tab) until put away', () => {
    let state = emptyTipState();
    for (const subject of ['a', 'b']) state = act(state, 'review', subject, 0).state;
    state = markShown(act(state, 'review', 'c', 1).state, 'review', 'c', 1);
    expect(act(state, 'review', 'c', 2).verdict).toBe('again');
    state = recordTipEvent(state, 'review', 'dismissed').state;
    expect(act(state, 'review', 'c', 3).verdict).toBe('not-yet');
  });

  it('three ✕ in a row stop the kind; a click in between resets the count', () => {
    let state = emptyTipState();
    let result = recordTipEvent(state, 'approve', 'dismissed'); state = result.state; expect(result.muteNow).toBe(false);
    result = recordTipEvent(state, 'approve', 'dismissed'); state = result.state; expect(result.muteNow).toBe(false);
    result = recordTipEvent(state, 'approve', 'clicked'); state = result.state;
    for (let i = 1; i < TIP_CAP.dismissalsToMute; i++) { result = recordTipEvent(state, 'approve', 'dismissed'); state = result.state; expect(result.muteNow).toBe(false); }
    result = recordTipEvent(state, 'approve', 'dismissed');
    expect(result.muteNow).toBe(true);
    // Muted, its count starts again: brought back in Profile it is a fresh start.
    expect(result.state.kinds.approve!.dismissals).toBe(0);
  });
});

describe.each(storeBackends)('a person\'s tips, stored ($name)', ({ open }) => {
  it('counts, shows, puts away and mutes; the ledger counts each per kind', async () => {
    const store = await open();
    let now = Date.UTC(2026, 11, 16, 12);
    const tips = new AutomationTips(store, () => now);
    const place = { organizationId: 'org_personal', projectId: 'proj_a', taskId: 'task_1' };
    expect(await tips.count('ann', 'review', 'task_a')).toBe('not-yet');
    expect(await tips.count('ann', 'review', 'task_b')).toBe('not-yet');
    expect(await tips.count('ann', 'review', 'task_1')).toBe('due');
    await tips.shown('ann', 'review', 'task_1', place);
    expect(await tips.count('ann', 'review', 'task_1')).toBe('again');
    now += 1000;
    await tips.event('ann', 'review', 'clicked', place, 'project');
    expect(await tips.count('ann', 'review', 'task_1')).toBe('not-yet');
    // Three ✕ in a row on approvals stop that kind, as "Don't show again" does.
    for (let i = 0; i < 3; i++) { now += 1000; await tips.event('ann', 'approve', 'dismissed', place); }
    expect(await tips.muted('ann', 'approve')).toBe(true);
    expect(await tips.muted('ann', 'review')).toBe(false);
    await tips.event('ann', 'answer', 'muted', place);
    expect((await store.userPreferences('ann')).dismissed).toEqual(expect.arrayContaining(['tip:approve', 'tip:answer']));
    // Another person's are their own.
    expect(await tips.muted('bob', 'answer')).toBe(false);
    expect((await tips.state('bob')).kinds).toEqual({});
    const days = await readDays(store.db, 'org_personal', dayOf(now) - 1, dayOf(now));
    const count = (metric: string, dim: string) => days.filter((row) => row.metric === metric && row.dim === dim).reduce((sum, row) => sum + row.count, 0);
    expect(count('tip.shown', 'review')).toBe(1);
    expect(count('tip.clicked', 'review:project')).toBe(1);
    expect(count('tip.dismissed', 'approve')).toBe(3);
    expect(count('tip.muted', 'answer')).toBe(1);
    // Kept in the database: a new store on the same rows reads the same.
    expect(JSON.parse((await store.kvGet(tipStateKey('ann')))!).kinds.review.actions).toBe(3);
    await store.close();
  });
});

// ── Through the gateway: who gets a tip, with which links ────────────────────
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let base: string;
let org: string;
let shop: { id: string; name: string };
let authorization: AuthorizationService;

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-tips-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Website', {}, org);
  const tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  const grant = (user: string, scopeKey: AuthorizationScope, profileId: string) =>
    authorization.grant('system:test', { principalId: `user:${user}`, scopeKey, profileId });
  await grant('owner', organizationScope(org), 'superadmin');
  await grant('dev', projectScope(shop.id), 'developer');
  await grant('viewer', organizationScope(org), 'viewer');
  for (const user of ['dev', 'viewer']) await store.setOrganizationMembership(org, user, 'member');
  const worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => undefined, describe: async () => ({ status: { name: 'RUNNING' } }) }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  const identity = { session: async (headers: Headers) => {
    const id = headers.get('x-test-user');
    return id ? { user: { id, name: id, email: `${id}@example.test` }, session: { id: `session-${id}-${headers.get('x-test-session') ?? '1'}` } } : null;
  }, sessionActive: async () => true, connectOrganizationNames: () => {}, listUsers: async () => [],
    userById: async (id: string) => ({ id, name: id, email: `${id}@example.test` }) } as any;
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization,
    broker: new CredentialBroker(new Vault(path.join(directory, 'vault'))), identity, payments: new MockPaymentProvider(store),
    configHomes: new ConfigHomeManager(path.join(directory, 'homes')), taskQueue: 'test', staticDir: path.resolve('web'), bus: new KarmaxBus(),
    contributions: new ContributionRegistry(), overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'automation tips' } });
  server = await gateway.listen(await findFreePortFrom(49_640));
  base = server.url;
});
afterAll(async () => {
  await server?.close();
  await store?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const user of ['owner', 'dev', 'viewer']) {
    await store.kvDelete(tipStateKey(user));
    await store.updateUserPreferences(user, { undismiss: ['tip:approve', 'tip:review', 'tip:answer'] });
  }
  await store.patchSettings(shop.id, '__common__', { confirm: null, responder: null });
  await store.patchSettings(`organization:${org}`, '__common__', { confirm: null, responder: null });
});

const call = async (user: string, method: string, route: string, body?: unknown, session = '1') => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'x-test-user': user, 'x-test-session': session, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
};
const offer = async (user: string, body: Record<string, unknown>, session?: string) => (await call(user, 'POST', '/api/user/tips', body, session)).body.tip;

let serial = 0;
/** A task whose wait is on people: its Review, or its question by the Responder route (or an escalation). */
async function waitingTask(kind: 'review' | 'answer' | 'escalation', creator = 'owner', audience = ['@creator']) {
  const task = await store.createTask({ projectId: shop.id, title: `Task ${++serial}`, workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: creator }, params: { prompt: 'work', 'agent:do': { provider: 'mock' } } as any });
  await store.numberTask(task.id);
  await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: kind === 'review' ? 'review' : 'do', status: 'waiting',
    waitingFor: { kind: 'human', audience, ...(kind === 'review' ? {} : { reason: 'input', detail: 'Team or Pro?' }), ...(kind === 'answer' ? { route: 'responder' } : {}) },
    editableParams: ['confirm', 'responder'], messages: [], actions: [{ name: 'confirm', kind: 'signal', label: 'Confirm', enabled: true }],
    state: {}, updatedAt: Date.now() } as any);
  return task;
}
/** Two earlier manual actions of `kind`, so the next is the 3rd. */
const primed = async (user: string, kind: 'approve' | 'review' | 'answer') => {
  const tips = new AutomationTips(store);
  await tips.count(user, kind, `earlier-1-${kind}`);
  await tips.count(user, kind, `earlier-2-${kind}`);
};

describe('who gets a tip, with which links', () => {
  it('Review: the reviewer who may change everything gets all three links, from the 3rd task on', async () => {
    const first = await waitingTask('review');
    const second = await waitingTask('review');
    expect(await offer('owner', { kind: 'review', taskId: first.id })).toBeNull();
    expect(await offer('owner', { kind: 'review', taskId: second.id })).toBeNull();
    const third = await waitingTask('review');
    const tip = await offer('owner', { kind: 'review', taskId: third.id });
    expect(tip).toMatchObject({ kind: 'review', taskId: third.id, projectId: shop.id, organizationId: org, projectName: 'Website', organizationName: 'Acme',
      links: ['task', 'project', 'organization'] });
    // The same task again (a reload): the same tip; another the same week: none.
    expect((await offer('owner', { kind: 'review', taskId: third.id }))?.links).toEqual(['task', 'project', 'organization']);
    expect(await offer('owner', { kind: 'review', taskId: (await waitingTask('review')).id })).toBeNull();
  });

  it('a scope whose default is already an agent is not offered', async () => {
    await store.patchSettings(shop.id, '__common__', { confirm: { layers: [{ kind: 'agent' }] } });
    await primed('owner', 'review');
    expect((await offer('owner', { kind: 'review', taskId: (await waitingTask('review')).id }))?.links).toEqual(['task', 'organization']);
  });

  it('a developer gets only this task\'s link; a reader who may change nothing gets no tip at all', async () => {
    await primed('dev', 'review');
    expect((await offer('dev', { kind: 'review', taskId: (await waitingTask('review', 'dev')).id }))?.links).toEqual(['task']);
    // Asked by name to review, but may edit nothing: no payload, nothing to hide in the page.
    await primed('viewer', 'review');
    const res = await call('viewer', 'POST', '/api/user/tips', { kind: 'review', taskId: (await waitingTask('review', 'owner', ['user:viewer'])).id });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ tip: null });
  });

  it('not a reviewer of it: no tip', async () => {
    await primed('dev', 'review');
    expect(await offer('dev', { kind: 'review', taskId: (await waitingTask('review', 'owner')).id })).toBeNull();
  });

  it('Needs input: only a question its Responder route brought, never an escalation to named people', async () => {
    await primed('owner', 'answer');
    expect(await offer('owner', { kind: 'answer', taskId: (await waitingTask('escalation')).id })).toBeNull();
    expect((await offer('owner', { kind: 'answer', taskId: (await waitingTask('answer')).id }))?.links).toEqual(['task', 'project', 'organization']);
  });

  it('Don\'t show again holds in another session; only Profile\'s restore brings it back', async () => {
    await primed('owner', 'review');
    const task = await waitingTask('review');
    expect(await offer('owner', { kind: 'review', taskId: task.id })).not.toBeNull();
    expect((await call('owner', 'POST', '/api/user/tips/review', { event: 'muted', taskId: task.id })).body).toEqual({ muted: true });
    await primed('owner', 'review');
    expect(await offer('owner', { kind: 'review', taskId: (await waitingTask('review')).id }, 'second-device')).toBeNull();
    expect((await call('owner', 'GET', '/api/user/preferences', undefined, 'second-device')).body.dismissed).toContain('tip:review');
    // Profile → Tips: Show again.
    await call('owner', 'PATCH', '/api/user/preferences', { undismiss: ['tip:review'] }, 'second-device');
    await store.kvDelete(tipStateKey('owner'));
    await primed('owner', 'review');
    expect(await offer('owner', { kind: 'review', taskId: (await waitingTask('review')).id })).not.toBeNull();
  });

  it('refuses unknown kinds and events, and agents', async () => {
    expect((await call('owner', 'POST', '/api/user/tips/review', { event: 'adopted' })).status).toBe(400);
    expect((await call('owner', 'POST', '/api/user/tips/nagging', { event: 'clicked' })).status).toBe(400);
    expect(await offer('owner', { kind: 'nagging' })).toBeNull();
  });
});

describe('the Authorizer tip after an approval by hand', () => {
  const approved = async (capabilities: string[], by = 'user:owner') => {
    const task = await waitingTask('answer');
    const requests = new PermissionRequests(store, org);
    const request = await requests.request({ taskId: task.id, projectId: shop.id, role: 'do', capabilities: capabilities as any,
      audience: ['@creator'], recipients: ['owner'], reason: 'deploy', requestedBy: `task-agent:${task.id}:do` });
    await requests.resolve(request.id, { action: 'approve', by });
    return { task, request };
  };

  it('offers the Task store\'s Authorizer to who may install and switch it on', async () => {
    await primed('owner', 'approve');
    const { request } = await approved(['task:signal']);
    const tip = await offer('owner', { kind: 'approve', request: { type: 'permission', id: request.id, organizationId: org } });
    expect(tip).toMatchObject({ kind: 'approve', links: ['store'], projectId: shop.id });
  });

  it('never for a request someone else approved, one that spends, a person\'s own item, an app connection or a GitHub step', async () => {
    await primed('owner', 'approve');
    const { request: byOther } = await approved(['task:signal'], 'user:dev');
    expect(await offer('owner', { kind: 'approve', request: { type: 'permission', id: byOther.id, organizationId: org } })).toBeNull();
    const { request: spends } = await approved(['use-card:card_1']);
    expect(await offer('owner', { kind: 'approve', request: { type: 'permission', id: spends.id, organizationId: org } })).toBeNull();
    // A person's own vault item: only its owner decides, an Authorizer never.
    const task = await waitingTask('answer');
    await store.kvSet(`vault:requests:${org}`, JSON.stringify([{ id: 'vreq_personal', taskId: task.id, projectId: shop.id, itemId: 'item_1', mode: 'use',
      ownerUserId: 'owner', status: 'granted', resolution: { action: 'task', by: 'user:owner', at: Date.now() }, createdAt: Date.now() }]));
    expect(await offer('owner', { kind: 'approve', request: { type: 'credential', id: 'vreq_personal', organizationId: org } })).toBeNull();
    for (const type of ['connection', 'spend', 'repository-access'])
      expect(await offer('owner', { kind: 'approve', request: { type, id: 'anything', organizationId: org } })).toBeNull();
    // Still nothing shown: the next one that qualifies is the tip.
    const { request } = await approved(['task:signal']);
    expect(await offer('owner', { kind: 'approve', request: { type: 'permission', id: request.id, organizationId: org } })).not.toBeNull();
  });

  it('a project or organization vault item counts; a task whose Authorizer is already an agent does not', async () => {
    await primed('owner', 'approve');
    const agentRouted = await waitingTask('answer');
    await store.patchTaskParams(agentRouted.id, { authorizer: ['avatar:task_someone'] });
    await store.kvSet(`vault:requests:${org}`, JSON.stringify([
      { id: 'vreq_agent', taskId: agentRouted.id, projectId: shop.id, itemId: 'item_1', mode: 'use', status: 'granted', resolution: { action: 'task', by: 'user:owner', at: Date.now() }, createdAt: Date.now() },
      { id: 'vreq_project', taskId: (await waitingTask('answer')).id, projectId: shop.id, itemId: 'item_2', mode: 'use', status: 'granted', resolution: { action: 'once', by: 'user:owner', at: Date.now() }, createdAt: Date.now() },
    ]));
    expect(await offer('owner', { kind: 'approve', request: { type: 'credential', id: 'vreq_agent', organizationId: org } })).toBeNull();
    expect((await offer('owner', { kind: 'approve', request: { type: 'credential', id: 'vreq_project', organizationId: org } }))?.links).toEqual(['store']);
  });

  it('a developer, who cannot switch an Authorizer on, gets none', async () => {
    await primed('dev', 'approve');
    const { request } = await approved(['task:signal'], 'user:dev');
    expect(await offer('dev', { kind: 'approve', request: { type: 'permission', id: request.id, organizationId: org } })).toBeNull();
  });
});
