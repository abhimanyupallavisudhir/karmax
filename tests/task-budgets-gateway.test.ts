import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { BudgetService, MockPaymentProvider } from '../src/autonomy/payments.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setPersonAutoApprove } from '../src/platform/task-authorizer.js';

/**
 * One budget per task through the gateway (wiki features/payments § Budgets,
 * #1796): a person with payment rights approves within the card's cap; an
 * agent approves from its own task's budget, and past it is refused with the
 * shortfall and the request passed on to everyone who may approve it; "Approve
 * all I hold" never approves a spend; people's approval budgets are gone.
 */
let directory: string;
let store: Store;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let provider: MockPaymentProvider;
let server: { url: string; close: () => Promise<void> };
let org: string;
let shop: { id: string };
let card: { id: string };
let port = 51_920;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'task-budgets-gateway-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  // An Administrator with payment authority, and a developer without.
  await store.setOrganizationMembership(org, 'admin', 'admin');
  await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(org), profileId: 'superadmin' });
  await store.setOrganizationMembership(org, 'dev', 'member');
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(shop.id), profileId: 'developer' });
  store.connectUserNames(() => [{ id: 'owner', name: 'Olga' }, { id: 'admin', name: 'Alan' }, { id: 'dev', name: 'Dana' }]);
  provider = new MockPaymentProvider(store);
  card = await provider.provisionCard({ scope: 'organization', scopeId: org, label: 'Company', cap: 100_000 });
  await provider.fund(card.id, 100_000);
  const worlds = new WorldRegistry();
  const client = { workflow: { start: async () => ({}), getHandle: (id: string) => ({ terminate: async () => undefined, signal: async () => undefined,
    cancel: async () => undefined, executeUpdate: async () => ({}), result: async () => undefined,
    query: async () => (await store.getTask(id))?.lastView ?? [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  api.resumeAfterCredentialDecision = async () => ({ resumed: true, messageId: 'm' });
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, taskQueue: 'test', payments: provider as any,
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'task budgets gateway' } });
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
async function agent(taskId: string, userId: string) {
  const held = await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: shop.id,
    organizationId: org, ceiling: held, grantorCaps: held })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
/** A started task of `userId`'s with no budget of its own: every payment asks. */
async function running(userId: string, authorizer = ['@creator']) {
  const task = await store.createTask({ projectId: shop.id, title: `${userId}'s task`, workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '', paymentPolicy: { budget: 0, cardIds: [card.id], currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] } },
    createdBy: { kind: 'user', userId } });
  await store.numberTask(task.id);
  await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'just-do', stage: 'do', status: 'active', messages: [], actions: [], state: {} } as any);
  await store.claimTaskStart(task.id, { authorizer }, 'start');
  return (await store.getTask(task.id))!;
}
async function spend(taskId: string, amount: number, why = 'Buy a domain') {
  return new BudgetService(store, provider).request({ projectId: shop.id, taskId, organizationId: org, capabilities: ['use-card:*'] },
    { amount, cardId: card.id, merchant: 'shop.example.com', why });
}
describe('task budgets through the gateway', () => {
  it('a person with payment rights approves any amount within the card’s cap; people have no approval budget any more', async () => {
    const admin = await person('admin');
    const task = await running('dev');
    const asked = await spend(task.id, 50_000);
    expect(asked.status).toBe('needs_approval');
    const approved = await call(admin, 'POST', `/api/payments/requests/${asked.requestId}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('granted');
    expect((await call(admin, 'GET', `/api/organizations/${org}/approval-budgets?principals=user:admin`)).status).toBe(404);
  });

  it('an agent past its own task’s budget: refused with the shortfall, still waiting, passed on to everyone who may approve', async () => {
    const ceo = await store.createTask({ projectId: shop.id, title: 'CEO', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '', paymentPolicy: { budget: 500, cardIds: [card.id], currency: 'usd' }, _authorization: { capabilities: ['payment:write', 'use-card:*'] } },
      createdBy: { kind: 'user', userId: 'admin' } });
    const task = await running('dev');
    const asked = await spend(task.id, 800);
    const refused = await call(await agent(ceo.id, 'admin'), 'POST', `/api/payments/requests/${asked.requestId}/approve`, {});
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toMatch(/\$5\.00 left of its budget.*\$3\.00 short/);
    expect((await store.getPaymentSpendRequest(asked.requestId!))?.status).toBe('pending_approval');
    const passed = (await store.eventsSince(task.id, 0)).filter((event) => event.type === 'spend.approval-requested');
    expect(passed.at(-1)?.payload.audience).toEqual(expect.arrayContaining(['user:owner', 'user:admin']));
    // Within it, the agent approves, and the draw counts as its own task's spend.
    const small = await spend(task.id, 300, 'A small one');
    expect((await call(await agent(ceo.id, 'admin'), 'POST', `/api/payments/requests/${small.requestId}/approve`, {})).body.status).toBe('granted');
    expect((await new BudgetService(store, provider).taskBudgetLeft(ceo.id)).left).toBe(200);
  });

  it('"Approve all I hold" never approves a spend', async () => {
    await setPersonAutoApprove(store, 'admin', org, true);
    const task = await running('admin');
    const asked = await spend(task.id, 300);
    const routed = await call(await agent(task.id, 'admin'), 'POST', `/api/payments/requests/${asked.requestId}/route`, {});
    expect(routed.body.approvedAutomatically).toBeUndefined();
    expect((await store.getPaymentSpendRequest(asked.requestId!))?.status).toBe('pending_approval');
  });

  it('a task’s agent Authorizer is asked for a spend only while its own task’s budget covers it', async () => {
    const avatar = await store.createTask({ projectId: shop.id, title: 'Treasurer', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'approve sensible purchases', avatar: { callableBy: ['user:dev'] }, paymentPolicy: { budget: 1000, cardIds: [card.id], currency: 'usd' },
        _authorization: { capabilities: ['payment:write', 'use-card:*', 'task:read'] } }, createdBy: { kind: 'user', userId: 'owner' } });
    await store.numberTask(avatar.id);
    const task = await running('dev', [`authorizer:${avatar.id}`]);
    const route = async (amount: number, why: string) => {
      const asked = await spend(task.id, amount, why);
      await call(await agent(task.id, 'dev'), 'POST', `/api/payments/requests/${asked.requestId}/route`, {});
      return JSON.parse((await store.kvGet(`spend-authorizer-route:${asked.requestId}`)) ?? 'null');
    };
    expect(await route(800, 'Within its $10')).toMatchObject({ asked: [`avatar:${avatar.id}`] });
    expect((await store.listTasks(shop.id)).filter((t) => t.params?._avatarRole === 'decide')).toHaveLength(1);
    // Beyond what it has left: not asked; the request falls back to everyone who can.
    expect(await route(1500, 'Past its $10')).toMatchObject({ asked: [], fallback: true });
  });

  // #1592: 10 of 11 over-budget spends in 30 days waited on an agent Authorizer
  // that could not approve them, and were told to nobody. The fallback asks
  // everyone who can; approving it on the organization's card clears every
  // row it made (#1566 kept "Needs you: approval" after the approval).
  it('a spend its Authorizer cannot approve asks everyone who can, and its approval clears their rows', async () => {
    const avatar = await store.createTask({ projectId: shop.id, title: 'Clerk', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'never pays', avatar: { callableBy: ['user:dev'] }, _authorization: { capabilities: ['task:read'] } }, createdBy: { kind: 'user', userId: 'owner' } });
    await store.numberTask(avatar.id);
    const task = await running('dev', [`authorizer:${avatar.id}`]);
    const asked = await spend(task.id, 1500, 'Past every budget');
    await call(await agent(task.id, 'dev'), 'POST', `/api/payments/requests/${asked.requestId}/route`, {});
    expect(JSON.parse((await store.kvGet(`spend-authorizer-route:${asked.requestId}`))!)).toMatchObject({ asked: [], fallback: true });
    const rows = async (userId: string) => (await store.listInbox(userId, org)).filter((item) => item.taskId === task.id && item.kind === 'approval-requested');
    expect(await rows('admin')).toHaveLength(1);
    expect(await rows('owner')).toHaveLength(1);
    expect(await rows('dev')).toEqual([]);
    expect((await call(await person('admin'), 'POST', `/api/payments/requests/${asked.requestId}/approve`, {})).status).toBe(200);
    expect(await rows('admin')).toEqual([]);
    expect(await rows('owner')).toEqual([]);
  });
});
