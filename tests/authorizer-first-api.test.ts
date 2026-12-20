import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { JUDGE_TEMPLATE_ID } from '../src/domain/judge.js';
import { avatarCallKey } from '../src/domain/avatar-calls.js';
import { AUTHORIZER_HOLD_MS } from '../src/domain/authorizer-hold.js';
import { computeTaskNeeds } from '../src/platform/task-needs.js';

/**
 * Authorizer first (wiki features/authorizer-first), through
 * the API: a request its Authorizer is deciding says so on every card
 * (`avatarDecision.hold` until people are told) and in the task's needs; the
 * Authorizer may ask people to decide it instead (its defer, with one sentence
 * of reason), which tells them at once and is the card's "asked you"; nobody
 * else may defer for it.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture() {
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
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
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


const listed = async (f: Fixture, taskId: string, requestId: string) =>
  (await f.api.listPermissionRequests(f.owner, { organizationId: 'org_personal', taskId })).find((request) => request.id === requestId) as any;
const forkToken = async (f: Fixture, forkId: string) => (await f.tokens.mint({ taskId: forkId, profileId: 'do', role: 'do',
  principal: `avatar:${f.avatar.id}`, projectId: f.project.id, organizationId: 'org_personal',
  ceiling: await f.authorization.capabilities('user:owner', f.project.id, 'org_personal'),
  grantorCaps: await f.authorization.capabilities('user:owner', f.project.id, 'org_personal') })).token;

describe('Authorizer first through the API', () => {
  it('holds the card while the Authorizer decides, and says so in the task’s needs', async () => {
    const f = await fixture();
    const before = Date.now();
    const { task, requestId } = await askPermission(f);
    const card = await listed(f, task.id, requestId);
    expect(card.avatarDecision).toMatchObject({ state: 'deciding', avatarId: f.avatar.id });
    expect(card.avatarDecision.hold.until).toBeGreaterThanOrEqual(before + AUTHORIZER_HOLD_MS);
    expect(card.avatarDecision.hold.until).toBeLessThanOrEqual(Date.now() + AUTHORIZER_HOLD_MS);
    const { needs } = await computeTaskNeeds(f.store, task.id);
    expect(needs).toMatchObject({ open: 1, held: 1, heldUntil: card.avatarDecision.hold.until });
    // Its decide call says how to leave it to people.
    const [decider] = await deciders(f);
    expect(String(decider!.params.prompt)).toContain(`POST /api/tasks/${task.id}/requests/${requestId}/defer`);
  });

  it('the Authorizer defers: people are asked at once, and the card says it asked them, with its reason', async () => {
    const f = await fixture();
    const { task, requestId } = await askPermission(f);
    const [decider] = await deciders(f);
    // Nobody but that Authorizer, from its own task, may defer for it.
    await expect(f.api.deferAvatarDecision(await f.tokenFor('lead'), { taskId: task.id, requestId, reason: 'mine' })).rejects.toThrow(/Only the Authorizer/);
    const deferred = await f.api.deferAvatarDecision(await forkToken(f, decider!.id), { taskId: task.id, requestId,
      reason: ' Paying a vendor is the owner’s call.\n ' });
    expect(deferred).toEqual({ deferred: true, open: true });
    const card = await listed(f, task.id, requestId);
    expect(card.avatarDecision).toMatchObject({ state: 'escalated', reason: 'Paying a vendor is the owner’s call.' });
    expect(card.avatarDecision.hold).toBeUndefined();
    const missing = (await events(f, task.id, 'avatar.decision-missing')).at(-1)!;
    expect(missing.payload).toMatchObject({ deferred: true, ended: 'deferred', reason: 'Paying a vendor is the owner’s call.' });
    // The summon asked people, and their For me lists it now.
    const routed = await permission(f, requestId);
    expect(routed.recipients.length).toBeGreaterThan(0);
    for (const userId of routed.recipients)
      expect((await f.store.listInbox(userId, 'org_personal')).some((item) => item.taskId === task.id && item.kind === 'approval-requested'), userId).toBe(true);
    expect((await computeTaskNeeds(f.store, task.id)).needs?.held).toBeUndefined();
    // Followed up: its decide task ending later asks nobody again.
    expect(await f.store.kvGet(avatarCallKey(decider!.id))).toBeFalsy();
    await ended(f, decider!.id, 'done');
    expect(await f.api.settleAvatarCalls()).toBe(0);
    // Deferring twice is refused: it has decided (to ask people).
    await expect(f.api.deferAvatarDecision(await forkToken(f, decider!.id), { taskId: task.id, requestId })).rejects.toThrow(/decided already/);
  });

  it('a person who decides during the hold decides it; the card shows who', async () => {
    const f = await fixture();
    const { task, requestId } = await askPermission(f);
    await f.api.resolvePermissionRequest(f.owner, { organizationId: 'org_personal', requestId, action: 'approve' });
    const card = await listed(f, task.id, requestId);
    expect(card.status).toBe('granted');
    expect(card.avatarDecision).toBeUndefined();
    expect((await computeTaskNeeds(f.store, task.id)).needs).toBeUndefined();
  });
});
