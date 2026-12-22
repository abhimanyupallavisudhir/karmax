import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { taskAuthorityNow } from '../src/platform/task-authority.js';
import { IRREVERSIBLE_CAPABILITIES, allows } from '../src/platform/capabilities.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { AuthorizationRequests } from '../src/platform/authorization-requests.js';
import { JUDGE_TEMPLATE_ID } from '../src/domain/judge.js';
import { AVATAR_CALL_PREFIX, afterAvatarCall, avatarCallKey, type AvatarCall } from '../src/domain/avatar-calls.js';

/**
 * An Authorizer's call that ends without a decision (#1208, staging's avatar-chain
 * canary): the organization's Authorizer's decide task failed in Setup — every
 * computer was full — and its authorization request stayed pending for good,
 * nobody told. Now a decide task runs without a computer (it only uses tavya's
 * platform tools), keeping the Authorizer's whole authority; a call whose task
 * fails is made once more, on a computer; and a request still undecided after
 * that — or after a task someone cancelled or that finished without deciding —
 * goes to the people who can decide it, as the console's summon sends it.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture(options: { hosted?: boolean } = {}) {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-avatar-calls-'));
  dirs.push(contentDir);
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  for (const userId of ['dev', 'lead']) await store.setOrganizationMembership('org_personal', userId, 'member');
  const project = await store.createProject('Shop');
  for (const userId of ['dev', 'lead']) await store.setProjectMembership(project.id, { kind: 'user', userId }, 'member');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  await authorization.grant('system:test', { principalId: 'user:lead', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (userId: string, projectId: string | null = project.id) => (await tokens.mintPrincipal(
    `user:${userId}`, await authorization.capabilities(`user:${userId}`, projectId ?? undefined, 'org_personal'),
    projectId ?? undefined, undefined, 'org_personal',
  )).token;
  const client = { workflow: {
    getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
      cancel: async () => undefined, describe: async () => ({ status: { name: 'TERMINATED' } }), result: async () => undefined,
      query: async () => (await store.getTask(id))?.lastView ?? [] }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry(),
    ...(options.hosted ? { hosted: true } : {}) });
  const owner = await tokenFor('owner', null);
  const avatar = await api.runStoreTask(owner, project.id, JUDGE_TEMPLATE_ID);
  return { store, project, authorization, tokens, tokenFor, api, owner, avatar };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function agentToken(f: Fixture, taskId: string, userId: string) {
  const caps = await f.authorization.capabilities(`user:${userId}`, f.project.id, 'org_personal');
  return (await f.tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: f.project.id,
    organizationId: 'org_personal', ceiling: caps, grantorCaps: caps })).token;
}

/** A developer's task asks for what it lacks: the Authorizer is called to decide. */
async function askPermission(f: Fixture) {
  const task = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'Merge the release', draft: true });
  await f.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
    messages: [], actions: [], state: {} } as any);
  const asked = await f.api.requestPermission(await agentToken(f, task.id, 'dev'), { capabilities: ['review:approve'], reason: 'Approve my release' });
  expect(asked.audience).toEqual([`avatar:${f.avatar.id}`]);
  return { task, requestId: asked.requestId! };
}

const deciders = async (f: Fixture, projectId = f.project.id) =>
  (await f.store.listTasks(projectId)).filter((task) => task.params._avatarRole === 'decide').sort((a, b) => a.createdAt - b.createdAt);
/** The decide task ended, as its workflow (or the reconcile sweep) records it. */
const ended = (f: Fixture, taskId: string, status: 'done' | 'cancelled' | 'failed', error?: string) =>
  f.store.saveView(taskId, { taskId, title: 'decide', workflow: 'just-do', stage: status, status, messages: [], actions: [], state: {},
    ...(error ? { error } : {}) } as any);
const events = async (f: Fixture, taskId: string, type: string) => (await f.store.eventsSince(taskId, 0)).filter((event) => event.type === type);
const permission = async (f: Fixture, requestId: string) =>
  (await new PermissionRequests(f.store, 'org_personal').requests()).find((request) => request.id === requestId)!;

describe('an Authorizer’s decide call that ends without a decision', () => {
  it('decides without a computer, holding the Authorizer’s whole authority: nothing irreversible is held back', async () => {
    const f = await fixture();
    await askPermission(f);
    const [decider] = await deciders(f);
    expect(decider!.params.computer).toMatchObject({ provider: 'none' });
    expect((decider!.params._authorization as { heldBack?: string[] }).heldBack).toBeUndefined();
    // Its authority is the Authorizer's (a Project maintainer's, with every vault
    // credential): an approver must hold what it grants, and the vault's
    // requests need its read authority over the item.
    const held = (await taskAuthorityNow(f.store, f.authorization, decider!)).capabilities;
    const avatarHolds = await f.authorization.taskGrant('user:owner', f.project.id, { level: 'maintainer', scope: 'projects', projectIds: [f.project.id] });
    for (const capability of IRREVERSIBLE_CAPABILITIES.filter((cap) => allows(avatarHolds.capabilities, cap)))
      expect(allows(held, capability), capability).toBe(true);
    expect(held).toContain('review:approve');
    expect(held).toContain('use-credential:*');
    // Recorded until its task ends.
    const call = JSON.parse((await f.store.kvGet(avatarCallKey(decider!.id)))!) as AvatarCall;
    expect(call).toMatchObject({ avatarId: f.avatar.id, subject: { kind: 'permission' }, attempt: 1, computerless: true });
  });

  it('calls the Authorizer once more, on a computer, when its task failed; then asks the people who can decide, notified', async () => {
    const f = await fixture();
    const { task, requestId } = await askPermission(f);
    const [first] = await deciders(f);
    // Still deciding: nothing happens.
    expect(await f.api.settleAvatarCalls()).toBe(0);
    expect(await deciders(f)).toHaveLength(1);

    await ended(f, first!.id, 'failed', 'workflow failed: Every computer this task can use is full (E2B: 1 waiting ahead).');
    expect(await f.api.settleAvatarCalls()).toBe(1);
    const [, second] = await deciders(f);
    expect(second).toBeDefined();
    expect(second!.params.computer).toBeUndefined(); // the project's computer this time
    expect(second!.params['agent:do']).toMatchObject({ resumeFrom: { taskId: f.avatar.id } });
    expect(String(second!.params.prompt)).toBe(String(first!.params.prompt));
    expect(await events(f, task.id, 'avatar.call-repeated')).toHaveLength(1);
    expect(await f.store.kvGet(avatarCallKey(first!.id))).toBeFalsy();
    expect(JSON.parse((await f.store.kvGet(avatarCallKey(second!.id)))!)).toMatchObject({ attempt: 2, computerless: false });
    expect((await permission(f, requestId)).recipients).toEqual([]);

    // The second fails too: people are asked, as the summon would ask them.
    await ended(f, second!.id, 'failed');
    expect(await f.api.settleAvatarCalls()).toBe(1);
    expect(await deciders(f)).toHaveLength(2);
    const routed = await permission(f, requestId);
    expect(routed.status).toBe('pending');
    expect(routed.recipients.length).toBeGreaterThan(0);
    expect(routed.recipients).not.toContain('dev');
    const asked = (await events(f, task.id, 'permission.approval-requested')).at(-1)!;
    expect(asked.payload.recipients).toEqual(routed.recipients);
    // …and it reaches their For me.
    for (const userId of routed.recipients)
      expect((await f.store.listInbox(userId, 'org_personal')).some((item: { taskId: string; kind: string }) => item.taskId === task.id && item.kind === 'approval-requested'), userId).toBe(true);
    const missing = await events(f, task.id, 'avatar.decision-missing');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.payload).toMatchObject({ subject: { kind: 'permission', id: requestId }, ended: 'failed', attempts: 2 });
    // Followed once: nothing is left to follow.
    expect((await f.store.kvEntries(AVATAR_CALL_PREFIX))).toEqual([]);
    expect(await f.api.settleAvatarCalls()).toBe(0);
  });

  it('asks people at once when someone cancelled its task, or it finished without deciding', async () => {
    for (const end of ['cancelled', 'done'] as const) {
      const f = await fixture();
      const { task, requestId } = await askPermission(f);
      const [decider] = await deciders(f);
      await ended(f, decider!.id, end);
      expect(await f.api.settleAvatarCalls()).toBe(1);
      expect(await deciders(f)).toHaveLength(1);
      expect((await permission(f, requestId)).recipients.length).toBeGreaterThan(0);
      expect((await events(f, task.id, 'avatar.decision-missing'))[0]!.payload).toMatchObject({ ended: end, attempts: 1 });
    }
  });

  it('forgets a call whose request was decided, and asks nobody', async () => {
    const f = await fixture();
    const { task, requestId } = await askPermission(f);
    const [decider] = await deciders(f);
    const authority = await taskAuthorityNow(f.store, f.authorization, decider!);
    const token = (await f.tokens.mint({ taskId: decider!.id, profileId: 'do', role: 'do', principal: `avatar:${f.avatar.id}`,
      projectId: f.project.id, organizationId: 'org_personal', ceiling: authority.capabilities, grantorCaps: authority.capabilities })).token;
    await f.api.resolvePermissionRequest(token, { organizationId: 'org_personal', requestId, action: 'approve' });
    await ended(f, decider!.id, 'done');
    expect(await f.api.settleAvatarCalls()).toBe(0);
    expect(await f.store.kvGet(avatarCallKey(decider!.id))).toBeFalsy();
    expect(await events(f, task.id, 'avatar.decision-missing')).toEqual([]);
    expect(await events(f, task.id, 'avatar.call-repeated')).toEqual([]);
  });

  it('routes an authorization request the Authorizer left to the summon, notified (the staging case)', async () => {
    const f = await fixture();
    // A developer's task made a draft with more than it could grant: it waits for approval.
    const draft = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'Tune the settings', draft: true });
    const request = await f.api.requestAuthorization(await f.tokenFor('dev'), { projectId: f.project.id,
      target: { kind: 'task', taskId: draft.id, queueAfterApproval: true },
      authorization: { level: 'maintainer', scope: 'projects', projectIds: [f.project.id] }, audience: [] });
    expect(request.audience).toEqual([`avatar:${f.avatar.id}`]);
    expect(request.recipients).toEqual([]);
    const [decider] = await deciders(f);
    expect(decider!.params.computer).toMatchObject({ provider: 'none' });
    await ended(f, decider!.id, 'failed');
    await f.api.settleAvatarCalls();
    const [, again] = await deciders(f);
    await ended(f, again!.id, 'failed');
    await f.api.settleAvatarCalls();
    const routed = (await new AuthorizationRequests(f.store, 'org_personal').requests()).find((candidate) => candidate.id === request.id)!;
    expect(routed.status).toBe('pending');
    expect(routed.audience).toEqual(expect.arrayContaining([`avatar:${f.avatar.id}`]));
    expect(routed.audience.length).toBe(2);
    expect(routed.recipients.length).toBeGreaterThan(0);
    expect(routed.recipients).not.toContain('dev');
    const asked = (await events(f, draft.id, 'authorization.approval-requested')).at(-1)!;
    expect(asked.payload.recipients).toEqual(routed.recipients);
    expect((await events(f, draft.id, 'avatar.decision-missing'))[0]!.payload).toMatchObject({
      subject: { kind: 'authorization', id: request.id }, audience: [routed.audience.find((selector) => !selector.startsWith('avatar:'))] });
  });

  /** The Authorizer's agent as the person chose it: Claude, whose rail the organization's keys decide. */
  async function onClaude(f: Fixture) {
    await f.store.patchTaskParams(f.avatar.id, { 'agent:do': { provider: 'claude', model: 'claude-sonnet-5-5' } });
    expect((await f.store.getAvatar(f.avatar.id))?.runtime).toMatchObject({ provider: 'claude' });
  }
  async function withAnthropicKey<T>(key: string | undefined, run: () => Promise<T>): Promise<T> {
    const saved = process.env.ANTHROPIC_API_KEY;
    if (key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = key;
    try { return await run(); } finally { if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved; }
  }

  // tavya-error e30f388ccb4bb74f (tavya-demo/showcase #14): an organization on
  // compute credit has no model key, so its Authorizer's Claude runs through a
  // model gateway, whose CLI needs a computer. The first, computerless call
  // always failed ("A Claude Code login or an API key is needed: there is
  // neither here") and left a Failed task behind; only the second decided.
  it('decides on a computer from the start when its agent has no rail that runs without one', async () => {
    await withAnthropicKey(undefined, async () => {
      const f = await fixture();
      await onClaude(f);
      await askPermission(f);
      const [decider] = await deciders(f);
      expect(decider!.params.computer).toBeUndefined();
      expect(JSON.parse((await f.store.kvGet(avatarCallKey(decider!.id)))!)).toMatchObject({ attempt: 1, computerless: false });
    });
  });

  it('decides without a computer when its agent has an API key, as the turn will spend it', async () => {
    await withAnthropicKey('sk-ant-operator', async () => {
      const f = await fixture();
      await onClaude(f);
      await askPermission(f);
      const [decider] = await deciders(f);
      expect(decider!.params.computer).toMatchObject({ provider: 'none' });
    });
  });

  it('on hosted, the worker\'s own key is no rail: the call gets a computer', async () => {
    await withAnthropicKey('sk-ant-operator', async () => {
      const f = await fixture({ hosted: true });
      await onClaude(f);
      await askPermission(f);
      const [decider] = await deciders(f);
      expect(decider!.params.computer).toBeUndefined();
    });
  });

  it('keeps a computer for an app connection request, whose sign-in it may complete in a browser', async () => {
    const f = await fixture();
    const task = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'Answer customers', draft: true });
    await f.api.routeConnectionRequest(f.owner, { id: 'conn_x', status: 'requested', taskId: task.id, label: 'Gmail', toolkit: 'gmail',
      organizationId: 'org_personal', createdAt: Date.now() } as any);
    const [decider] = await deciders(f);
    expect(decider).toBeDefined();
    expect(decider!.params.computer).toBeUndefined();
  });
});

describe('afterAvatarCall', () => {
  it('calls again only after a failure, once; anything else that leaves it open goes to people', () => {
    expect(afterAvatarCall({ attempt: 1 }, 'failed', false)).toBe('forget');
    expect(afterAvatarCall({ attempt: 1 }, 'failed', true)).toBe('call-again');
    expect(afterAvatarCall({ attempt: 2 }, 'failed', true)).toBe('people');
    expect(afterAvatarCall({ attempt: 1 }, 'cancelled', true)).toBe('people');
    expect(afterAvatarCall({ attempt: 1 }, 'done', true)).toBe('people');
    expect(afterAvatarCall({ attempt: 1 }, 'missing', true)).toBe('people');
  });
});
