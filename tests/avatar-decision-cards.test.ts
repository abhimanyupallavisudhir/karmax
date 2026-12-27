import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { setPersonalAvatar } from '../src/platform/personal-owner.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { askingTaskLine, avatarDecision, avatarTitle, oneLineReason, readAvatarCall, recordAvatarCall, recordAvatarDecision } from '../src/platform/avatar-decisions.js';
import { avatarDecisionWords } from '../src/domain/avatar-decision.js';
import { requestAsks } from '../src/domain/task-asks.js';
import { AUTONOMY_PHASE2_KEY, migrateAutonomyPhase2 } from '../src/platform/autonomy/migration-phase2.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';

/**
 * Task #1205: a request an Authorizer is called in to decide shows the Authorizer at
 * work — "Authorizer deciding…" linked to the task it decides in, then "Approved
 * by the Authorizer" (or denied) with how far and its one-sentence reason, or that
 * it didn't decide (the request is the people's, as always, link kept) — on
 * every route that serves the request, and the asking agent is told which
 * task decided and why. Recorded beside the request (src/platform/avatar-decisions.ts),
 * so it survives restarts.
 */
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let broker: CredentialBroker;
let api: KarmaxApi;
let org: string;
let shop: { id: string; name: string };
let told: Array<{ taskId: string; text: string }>;
let port = 50_420;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-decision-cards-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  for (const user of ['abhi', 'jane']) await authorization.grant('system:test', { principalId: `user:${user}`, scopeKey: projectScope(shop.id), profileId: 'developer' });
  for (const user of ['abhi', 'jane']) await store.setOrganizationMembership(org, user, 'member');
  store.connectUserNames(() => ([['abhi', 'Abhimanyu'], ['jane', 'Jane'], ['owner', 'Olga']] as const).map(([id, name]) => ({ id, name })));
  broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  const worlds = new WorldRegistry();
  const client = { workflow: { start: async () => ({}), getHandle: (id: string) => ({ terminate: async () => undefined, signal: async () => undefined,
    cancel: async () => undefined, executeUpdate: async () => ({}), result: async () => undefined,
    query: async () => (await store.getTask(id))?.lastView ?? [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  // What the asking agent is told of a decision.
  told = [];
  api.resumeAfterCredentialDecision = async (taskId: string, text: string) => { told.push({ taskId, text }); return { resumed: true, messageId: 'm' }; };
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, taskQueue: 'test',
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'avatar decision cards' } });
  server = await gateway.listen(await findFreePortFrom(port += 10));
});
afterEach(async () => {
  await server?.close();
  await store?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function person(userId: string, projectId?: string) {
  const caps = await authorization.capabilities(`user:${userId}`, projectId, org);
  return (await tokens.mintPrincipal(`user:${userId}`, caps, projectId, undefined, org)).token;
}
/** A task's agent; `principal` an Authorizer's (`avatar:<id>`) for its fork. */
async function agent(taskId: string, userId: string, principal = `user:${userId}`) {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal, projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
async function running(userId: string, title: string) {
  const task = await store.createTask({ projectId: shop.id, title, workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '' }, createdBy: { kind: 'user', userId } });
  await store.numberTask(task.id);
  await store.saveView(task.id, { taskId: task.id, title, workflow: 'just-do', stage: 'do', status: 'active', messages: [], actions: [], state: {} } as any);
  return (await store.getTask(task.id))!;
}
/** Abhi's own Authorizer, which decides his personal items (wiki features/personal-items). */
async function abhisAvatar() {
  const avatar = await store.createTask({ projectId: shop.id, title: 'Abhi’s Authorizer', workflow: 'just-do', workflowVersion: '1',
    params: { prompt: 'decide for me', avatar: { callableBy: [], roles: ['confirm'] } }, createdBy: { kind: 'user', userId: 'abhi' } });
  await setPersonalAvatar(store, 'abhi', org, avatar.id);
  return avatar;
}
const deciders = async () => (await store.listTasks(shop.id)).filter((task) => task.params?._avatarRole === 'decide');
const listed = async (taskId: string, id: string) =>
  ((await call(await person('abhi', shop.id), 'GET', `/api/vault/requests?taskId=${taskId}`)).body as any[]).find((request) => request.id === id);

describe('a request an Authorizer decides', () => {
  it('shows it deciding, linked to its task; then what it decided, how far and why — and tells the asking agent which task decided', async () => {
    const avatar = await abhisAvatar();
    const item = await VaultItems.personal(store, broker, 'abhi', directory).save({ type: 'login', label: 'general/apple_id', domains: ['apple.com'],
      sharing: { decides: 'avatar' }, secrets: { password: 'pw' } });
    const janes = await running('jane', 'Ship the iOS build');
    const asked = (await call(await agent(janes.id, 'jane'), 'POST', '/api/vault/requests', { itemId: item.id, mode: 'use', why: 'sign in to App Store Connect' })).body;
    expect(asked.status).toBe('needs_approval');

    // Its task is named for what it decides, and asks for one sentence of reason.
    const [decider] = await deciders();
    expect(decider).toBeDefined();
    await store.numberTask(decider!.id);
    expect(decider!.title).toBe(`Authorizer: Let Jane’s task #${janes.num} use Abhimanyu’s general/apple_id login?`);
    expect(String(decider!.params.prompt)).toMatch(/add "reason": one plain sentence/);

    // While it decides: deciding, linked to that task (and still the people's to answer).
    const deciding = await listed(janes.id, asked.requestId);
    expect(deciding).toMatchObject({ status: 'pending', avatarDecision: { state: 'deciding', avatarId: avatar.id, taskId: decider!.id, num: (await store.getTask(decider!.id))!.num } });
    // A person reading the task's to-do list sees the same.
    const todos = await api.listTodos(await person('abhi', shop.id), janes.id);
    expect(todos.items.find((todo) => todo.requestId === asked.requestId)?.avatarDecision).toMatchObject({ state: 'deciding', taskId: decider!.id });

    // Another fork of the same Authorizer, or a person, records no reason of the Authorizer's.
    expect(await recordAvatarDecision(store, { principal: `avatar:${avatar.id}`, taskId: 'task_other', kind: 'agent' },
      { taskId: janes.id, requestId: asked.requestId }, 'task', 'not its call')).toBe(false);
    expect(await recordAvatarDecision(store, { principal: 'user:abhi', taskId: '*', kind: 'human' },
      { taskId: janes.id, requestId: asked.requestId }, 'task', 'a person')).toBe(false);

    // It decides in its own task, with its reason.
    const fork = await agent(decider!.id, 'abhi', `avatar:${avatar.id}`);
    const decided = await call(fork, 'POST', `/api/vault/requests/${asked.requestId}/resolve`,
      { action: 'task', reason: '  Jane ships the iOS build Abhi asked for;\n it needs the Apple ID.  ' });
    expect(decided.status).toBe(200);
    const after = await listed(janes.id, asked.requestId);
    const reason = 'Jane ships the iOS build Abhi asked for; it needs the Apple ID.';
    expect(after).toMatchObject({ status: 'granted',
      avatarDecision: { state: 'approved', scope: 'for this task', reason, taskId: decider!.id },
      decidedBy: { by: `avatar:${avatar.id}`, label: 'Authorizer Abhi’s Authorizer', taskId: decider!.id, reason } });
    // The asking agent learns which task decided, and why.
    const note = told.find((entry) => entry.taskId === janes.id)!.text;
    expect(note).toContain(`was approved (task). Decided by Authorizer Abhi’s Authorizer in task #${(await store.getTask(decider!.id))!.num} (${JSON.stringify(reason)}).`);
    // Asked to decide it again, the answer names the task too.
    const again = await call(await person('abhi', shop.id), 'POST', `/api/vault/requests/${asked.requestId}/resolve`, { action: 'deny' });
    expect(again.status).toBe(409);
    expect(again.body.error).toContain(`by Authorizer Abhi’s Authorizer in task #`);
    // It survives a restart: it is the store's, read again from scratch.
    expect(await readAvatarCall(store, { taskId: janes.id, requestId: asked.requestId })).toMatchObject({ avatarId: avatar.id, taskId: decider!.id,
      decided: { action: 'task', reason } });
  });

  it('names the asking task by id and project: an Authorizer in another project, where its #number is another task, cannot mistake it', async () => {
    // Deploy run 47475053895: the canary's Authorizer, in the CEO project, read "task #4" (B, of a Shop project) as its own #4 and denied it.
    const ceo = await store.createProject('Home', {}, org);
    const avatar = await store.createTask({ projectId: ceo.id, title: 'Abhi’s Authorizer', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'decide for me', avatar: { callableBy: [], roles: ['confirm'] } }, createdBy: { kind: 'user', userId: 'abhi' } });
    await store.numberTask(avatar.id);
    await setPersonalAvatar(store, 'abhi', org, avatar.id);
    const item = await VaultItems.personal(store, broker, 'abhi', directory).save({ type: 'login', label: 'general/apple_id', domains: ['apple.com'],
      sharing: { decides: 'avatar' }, secrets: { password: 'pw' } });
    const janes = await running('jane', 'Ship the iOS build');
    expect(janes.num).toBe((await store.getTask(avatar.id))!.num);
    const asked = (await call(await agent(janes.id, 'jane'), 'POST', '/api/vault/requests', { itemId: item.id, mode: 'use', why: 'sign in to App Store Connect' })).body;
    expect(asked.status).toBe('needs_approval');
    const decider = (await store.listTasks(ceo.id)).find((task) => task.params?._avatarRole === 'decide');
    const prompt = String(decider!.params.prompt);
    expect(prompt).toContain(`The task this is about: ${janes.id}, #${janes.num} of project ${shop.id}, not #${janes.num} of your own project. `
      + 'Task numbers count per project, so read it by that id (get_task, get_conversation).');
    // The reason it is asked for still ends the prompt.
    expect(prompt.trimEnd().endsWith('never quote a secret.')).toBe(true);
  });

  it('says the asking task is of the Authorizer\'s own project when it is, and words a task without a number', () => {
    const task = { id: 'task_b', num: 4, projectId: 'proj_shop' };
    expect(askingTaskLine(task, 'proj_shop')).toBe('The task this is about: task_b, #4 of this project. '
      + 'Task numbers count per project, so read it by that id (get_task, get_conversation).');
    expect(askingTaskLine({ ...task, num: null }, 'proj_ceo')).toMatch(/^The task this is about: task_b, in project proj_shop\. /);
  });

  it('says so when the Authorizer denies, or its task ends without deciding — keeping the link, and leaving the people to decide', async () => {
    const avatar = await abhisAvatar();
    const item = await VaultItems.personal(store, broker, 'abhi', directory).save({ type: 'api-key', label: 'Stripe key',
      sharing: { decides: 'avatar' }, secrets: { secret: 's' } });
    const janes = await running('jane', 'Refund order 42');
    const janesAgent = await agent(janes.id, 'jane');
    const first = (await call(janesAgent, 'POST', '/api/vault/requests', { itemId: item.id, mode: 'reveal', why: 'read it' })).body.requestId;
    const [decider] = await deciders();
    expect(decider!.title).toMatch(/^Authorizer: Let Jane’s task #\d+ see Abhimanyu’s Stripe key\?$/);
    const denied = await call(await agent(decider!.id, 'abhi', `avatar:${avatar.id}`), 'POST', `/api/vault/requests/${first}/resolve`,
      { action: 'deny', reason: 'A refund needs no plaintext key.' });
    expect(denied.status).toBe(200);
    expect(await listed(janes.id, first)).toMatchObject({ status: 'denied',
      avatarDecision: { state: 'denied', reason: 'A refund needs no plaintext key.', taskId: decider!.id } });
    expect(told.at(-1)!.text).toMatch(/was denied\. Decided by Authorizer Abhi’s Authorizer in task #\d+ \("A refund needs no plaintext key\."\)\./);

    // A second request; its decision task finishes without deciding.
    const second = (await call(janesAgent, 'POST', '/api/vault/requests', { itemId: item.id, mode: 'use', why: 'charge' })).body.requestId;
    const next = (await deciders()).find((task) => task.id !== decider!.id)!;
    expect(await listed(janes.id, second)).toMatchObject({ avatarDecision: { state: 'deciding', taskId: next.id } });
    await store.saveView(next.id, { taskId: next.id, title: next.title, workflow: 'just-do', stage: 'done', status: 'done', messages: [], actions: [], state: {} } as any);
    const stopped = await listed(janes.id, second);
    expect(stopped).toMatchObject({ status: 'pending', mayApprove: true, avatarDecision: { state: 'stopped', stopped: 'undecided', taskId: next.id } });
    // The sweep leaves it to people once (#1208), telling the asking task's open pages; the card keeps the link.
    expect(await api.settleAvatarCalls()).toBe(1);
    expect(await api.settleAvatarCalls()).toBe(0);
    expect((await store.eventsOfType(janes.id, 'avatar.decision-missing')).map((event) => event.payload)).toMatchObject([{ subject: { kind: 'credential', id: second }, forkTaskId: next.id }]);
    expect(await readAvatarCall(store, { taskId: janes.id, requestId: second })).toMatchObject({ taskId: next.id, ended: expect.any(Number) });
    expect(await listed(janes.id, second)).toMatchObject({ avatarDecision: { state: 'stopped', stopped: 'undecided', taskId: next.id } });
    // Abhi still decides it himself, as he always could; the card then says he did, not the Authorizer.
    expect((await call(await person('abhi', shop.id), 'POST', `/api/vault/requests/${second}/resolve`, { action: 'once' })).status).toBe(200);
    const byAbhi = await listed(janes.id, second);
    expect(byAbhi.avatarDecision).toBeUndefined();
    expect(byAbhi.decidedBy).toMatchObject({ by: 'user:abhi', label: 'Abhimanyu' });
  });

  it('says it could not decide when it cannot be called in; the request waits for people as before', async () => {
    await abhisAvatar();
    const item = await VaultItems.personal(store, broker, 'abhi', directory).save({ type: 'api-key', label: 'Maps key',
      sharing: { decides: 'avatar' }, secrets: { secret: 'k' } });
    const janes = await running('jane', 'Draw the map');
    const original = api.createTask.bind(api);
    api.createTask = async () => { throw new Error('the project is out of compute'); };
    const asked = (await call(await agent(janes.id, 'jane'), 'POST', '/api/vault/requests', { itemId: item.id, mode: 'use' })).body;
    api.createTask = original;
    expect(await listed(janes.id, asked.requestId)).toMatchObject({ status: 'pending', mayApprove: true,
      avatarDecision: { state: 'stopped', stopped: 'failed', error: 'the project is out of compute' } });
    expect((await store.eventsOfType(janes.id, 'avatar.decision-called'))[0]?.payload).toMatchObject({ requestId: asked.requestId, error: 'the project is out of compute' });
  });
});

describe('an Authorizer whose decision task fails, and a browsing relay it decides (with #1208’s follow-up)', () => {
  it('a failed decision task is still deciding: called again, the card links the new task; failing twice, it is the people’s with the link kept', async () => {
    await abhisAvatar();
    const item = await VaultItems.personal(store, broker, 'abhi', directory).save({ type: 'api-key', label: 'Shipping key',
      sharing: { decides: 'avatar' }, secrets: { secret: 'k' } });
    const janes = await running('jane', 'Ship parcel 9');
    const asked = (await call(await agent(janes.id, 'jane'), 'POST', '/api/vault/requests', { itemId: item.id, mode: 'use' })).body;
    const [first] = await deciders();
    const fail = (id: string) => store.saveView(id, { taskId: id, title: 't', workflow: 'just-do', stage: 'failed', status: 'failed', messages: [], actions: [], state: {} } as any);
    await fail(first!.id);
    // A failure is called again, so the card does not say "didn't decide" in between.
    expect(await listed(janes.id, asked.requestId)).toMatchObject({ avatarDecision: { state: 'deciding', taskId: first!.id } });
    expect(await api.settleAvatarCalls()).toBe(1);
    const second = (await deciders()).find((task) => task.id !== first!.id)!;
    expect(second.title).toBe(first!.title);
    expect(await listed(janes.id, asked.requestId)).toMatchObject({ status: 'pending', avatarDecision: { state: 'deciding', taskId: second.id } });
    await fail(second.id);
    expect(await api.settleAvatarCalls()).toBe(1);
    expect(await listed(janes.id, asked.requestId)).toMatchObject({ status: 'pending', mayApprove: true,
      avatarDecision: { state: 'stopped', stopped: 'undecided', taskId: second.id } });
    expect((await store.eventsOfType(janes.id, 'avatar.decision-called')).map((event) => event.payload.decisionTaskId)).toEqual([first!.id, second.id]);
  });

  it('a browsing relay a person’s Authorizer decides: named for what it decides, deciding, then approved for this task with its reason', async () => {
    const avatar = await abhisAvatar();
    await store.kvSet('relay:settings:abhi', JSON.stringify({ sharing: { decides: 'avatar' } }));
    // (Stored as an old release did: the phase 2 migration puts it on Abhi's table, as a deploy would.)
    await store.kvDelete(AUTONOMY_PHASE2_KEY); await migrateAutonomyPhase2(store, autonomyFor(store).deps.tables);
    const janes = await running('jane', 'Price check');
    const asked = await api.requestRelay(janes.id, { owner: 'abhi', why: 'The shop blocks cloud servers.' });
    expect(asked.status).toBe('pending');
    const [decider] = await deciders();
    expect(decider!.title).toBe(`Authorizer: Let Jane’s task #${janes.num} use Abhimanyu’s computer to browse?`);
    const item = async () => (await api.listTodos(await person('abhi', shop.id), janes.id)).items.find((todo) => todo.requestId === asked.requestId);
    expect((await item())?.avatarDecision).toMatchObject({ state: 'deciding', taskId: decider!.id });
    const decided = await call(await agent(decider!.id, 'abhi', `avatar:${avatar.id}`), 'POST', `/api/relay/requests/${asked.requestId}/allow`,
      { reason: 'Jane’s price check needs a home connection.' });
    expect(decided.status).toBe(200);
    expect((await item())?.avatarDecision).toMatchObject({ state: 'approved', scope: 'for this task', reason: 'Jane’s price check needs a home connection.', taskId: decider!.id });
  });
});

describe('the project’s Approver deciding a permission or an app request', () => {
  it('a permission request: deciding, then approved for this task with its reason, which the asking agent is told', async () => {
    const autonomy = await api.makeAutonomous(await person('owner', shop.id), shop.id, 'project', { mayLoosen: true });
    const janes = await running('jane', 'Release 2.0');
    const asked = await api.requestPermission(await agent(janes.id, 'jane'), { capabilities: ['review:approve'], reason: 'Approve my own release review' });
    expect(asked).toMatchObject({ status: 'needs_approval', audience: [`avatar:${autonomy.avatarTaskId}`] });
    const [decider] = await deciders();
    expect(decider!.title).toMatch(/^Authorizer: Let #\d+'s agent approve .*\?$/);
    const route = `/api/permission-requests?organizationId=${org}&taskId=${janes.id}`;
    const read = async () => ((await call(await person('owner', shop.id), 'GET', route)).body as any[])[0];
    expect(await read()).toMatchObject({ status: 'pending', avatarDecision: { state: 'deciding', taskId: decider!.id } });
    const fork = await agent(decider!.id, 'owner', `avatar:${autonomy.avatarTaskId}`);
    const resolved = await call(fork, 'POST', `/api/permission-requests/${asked.requestId}/resolve?organizationId=${org}`,
      { action: 'approve', reason: 'The release is the task it was given.' });
    expect(resolved.status).toBe(200);
    expect(await read()).toMatchObject({ status: 'granted',
      avatarDecision: { state: 'approved', scope: 'for this task', reason: 'The release is the task it was given.', taskId: decider!.id } });
    expect(told.at(-1)!.text).toMatch(/Approved by the Approver in task #\d+ \("The release is the task it was given\."\): this task's do agent may now/);
  });

  it('an app connection request: deciding, then declined by the Authorizer on its card', async () => {
    const autonomy = await api.makeAutonomous(await person('owner', shop.id), shop.id, 'project', { mayLoosen: true });
    const janes = await running('jane', 'Answer the shop’s mail');
    const connection = { id: 'conn_gmail', organizationId: org, toolkit: 'gmail', label: 'Gmail', projectIds: [], taskId: janes.id,
      why: 'to answer customers', status: 'requested', createdAt: Date.now(), updatedAt: Date.now() };
    await store.kvSet(`service-connection:${connection.id}`, JSON.stringify(connection));
    await api.routeConnectionRequest(await agent(janes.id, 'jane'), connection as any);
    const [decider] = await deciders();
    expect(decider!.title).toMatch(/^Authorizer: #\d+ may connect Gmail\?$/);
    const read = async () => ((await call(await person('owner', shop.id), 'GET', `/api/connections?taskId=${janes.id}&projectId=${shop.id}`)).body as any[])
      .find((c) => c.id === connection.id);
    expect(await read()).toMatchObject({ status: 'requested', avatarDecision: { state: 'deciding', taskId: decider!.id } });
    const fork = await agent(decider!.id, 'owner', `avatar:${autonomy.avatarTaskId}`);
    const declined = await call(fork, 'POST', `/api/connections/${connection.id}/disconnect?projectId=${shop.id}`, { reason: 'Replying needs no mailbox of its own.' });
    expect(declined.status).toBe(200);
    expect(await read()).toMatchObject({ avatarDecision: { state: 'denied', reason: 'Replying needs no mailbox of its own.', taskId: decider!.id } });
  });
});

describe('the Authorizer call record', () => {
  const ref = { taskId: 'task_asking', requestId: 'preq_1' };
  const tasks = new Map<string, any>();
  const fakeStore = () => {
    const kv = new Map<string, string>();
    return { kvGet: async (k: string) => kv.get(k), kvSet: async (k: string, v: string) => { kv.set(k, v); },
      transaction: async <T>(run: () => Promise<T>) => run(), getTask: async (id: string) => tasks.get(id), kv } as any;
  };

  it('keeps a decision made before the call recorded its task, and reads every kind of action', async () => {
    const s = fakeStore();
    tasks.set('task_decider', { id: 'task_decider', num: 16, projectId: 'proj_ceo', lastView: { status: 'active' } });
    // The fork decided before callAvatar wrote its task id: its decision stands.
    await recordAvatarCall(s, { requestId: ref.requestId, avatarId: 'av', forTaskId: ref.taskId });
    expect(await recordAvatarDecision(s, { principal: 'avatar:av', taskId: 'task_decider', kind: 'agent' }, ref, 'approve', 'Fine.')).toBe(true);
    await recordAvatarCall(s, { requestId: ref.requestId, avatarId: 'av', taskId: 'task_decider', forTaskId: ref.taskId });
    expect(await avatarDecision(s, ref, { open: false, by: 'avatar:av' })).toEqual({ state: 'approved', avatarId: 'av', taskId: 'task_decider',
      num: 16, projectId: 'proj_ceo', scope: 'for this task', reason: 'Fine.' });
    // Once decided, it is not decided again.
    expect(await recordAvatarDecision(s, { principal: 'avatar:av', taskId: 'task_decider', kind: 'agent' }, ref, 'deny')).toBe(false);
  });

  it('reads a deferral as asking people (escalated), and a decline as a denial', async () => {
    for (const [action, state] of [['defer', 'escalated'], ['decline', 'denied'], ['disconnect', 'denied'], ['accept', 'approved'], ['always', 'approved']] as const) {
      const s = fakeStore();
      await recordAvatarCall(s, { requestId: ref.requestId, avatarId: 'av', taskId: 'task_decider', forTaskId: ref.taskId });
      await recordAvatarDecision(s, { principal: 'avatar:av', taskId: 'task_decider', kind: 'agent' }, ref, action);
      expect((await avatarDecision(s, ref, { open: action === 'defer' }))?.state).toBe(state);
    }
  });

  it('is nothing for a request no Authorizer was called in for, or one a person decided instead', async () => {
    const s = fakeStore();
    expect(await avatarDecision(s, ref, { open: true })).toBeUndefined();
    await recordAvatarCall(s, { requestId: ref.requestId, avatarId: 'av', taskId: 'task_decider', forTaskId: ref.taskId });
    expect(await avatarDecision(s, ref, { open: false, by: 'user:abhi' })).toBeUndefined();
  });

  it('words it in one line, for titles, reasons and agents', () => {
    expect(avatarTitle('#1190 may use general/apple_id?')).toBe('Authorizer: #1190 may use general/apple_id?');
    expect(avatarTitle('x'.repeat(300)).length).toBeLessThanOrEqual(150);
    expect(oneLineReason('  one\n  sentence  ')).toBe('one sentence');
    expect(oneLineReason('a'.repeat(400))!.length).toBe(280);
    expect(oneLineReason(42)).toBeUndefined();
    expect(avatarDecisionWords({ state: 'approved', avatarId: 'av', num: 16, scope: 'for this task', reason: 'It needs it.' }))
      .toBe('Approved by the Authorizer in task #16 (for this task): It needs it.');
    expect(avatarDecisionWords({ state: 'deciding', avatarId: 'av', num: 16 })).toBe('Authorizer deciding in task #16');
    expect(avatarDecisionWords({ state: 'stopped', stopped: 'undecided', avatarId: 'av', num: 16 })).toBe("The Authorizer didn't decide in task #16; people decide");
  });

  it('rides along a request\'s "You" item', () => {
    const decision = { state: 'deciding' as const, avatarId: 'av', taskId: 'task_decider', num: 16 };
    const [ask] = requestAsks([{ kind: 'permission', id: 'preq_1', title: 'Allow review:approve', state: 'open', createdAt: 1, avatarDecision: decision }]);
    expect(ask).toMatchObject({ requestId: 'preq_1', avatarDecision: decision });
  });
});
