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
import { BudgetService, PaymentRegistry, VaultCardProvider, paymentPromptContext, type Card } from '../src/autonomy/payments.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * tavya-error 5e6eb678dc520584 (#1566, 2026-12-18). Two ways a task's payments
 * were silently wrong:
 *  1. A card chosen in a task's Authorization → cards could not pay because a
 *     task it spends under (#1427, whose agent created it) limited its cards;
 *     list_payments hid it, request_spend said only "not available", and the
 *     task form showed it as chosen. Every surface now names that task.
 *  2. A payment granted on the task's own card (an immediate rail) whose charge
 *     failed 3-D Secure stayed `settled`: spent for ever, on the task's budget
 *     and the card's limit, with no way to say it never happened.
 */
const TEST_CARD = { number: '4242424242424242', cvc: '123', expMonth: 12, expYear: 2035 };
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let registry: PaymentRegistry;
let rail: VaultCardProvider;
let org: string;
let shop: { id: string; name: string };
let port = 51_310;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-family-limits-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:jane', scopeKey: projectScope(shop.id), profileId: 'developer' });
  await store.setOrganizationMembership(org, 'jane', 'member');
  const broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  registry = new PaymentRegistry(store);
  rail = new VaultCardProvider(store, broker);
  registry.register(rail);
  const worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, taskQueue: 'test', paymentRegistry: registry,
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'payment family limits' } });
  server = await gateway.listen(await findFreePortFrom(port += 10));
});
afterEach(async () => {
  await server?.close();
  await store?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function person(userId: string) {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mintPrincipal(`user:${userId}`, caps, shop.id, undefined, org)).token;
}
async function agent(taskId: string, extra: string[] = []) {
  const caps = [...await authorization.capabilities('user:jane', shop.id, org), ...extra];
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:jane', projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const card = (label: string, cap = 50_000) => rail.provisionCard({ scope: 'organization', scopeId: org, label, cap, details: TEST_CARD }) as Promise<Card>;
const budget = () => new BudgetService(store, registry);

/** #1427 (cards: only "abhimanyu") and #1566, which its agent created, choosing both. */
async function family() {
  const first = await card('abhimanyu');
  const added = await card('abhimanyu-8390');
  const parent = await store.createTask({ projectId: shop.id, title: 'Company formation', workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '', paymentPolicy: { cardIds: [first.id], budget: null, currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] } },
    createdBy: { kind: 'user', userId: 'jane' } });
  const child = await store.createTask({ projectId: shop.id, title: 'Register the company', workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '', paymentPolicy: { cardIds: [first.id, added.id], budget: null, currency: 'usd' },
      _authorization: { capabilities: ['use-card:*', 'payment:read'] } },
    createdBy: { kind: 'task-agent', taskId: parent.id, role: 'do' } });
  return { first, added, parent, child, ctx: { projectId: shop.id, taskId: child.id, organizationId: org, capabilities: ['use-card:*'] } };
}

describe('a card a task chose that a task it spends under excludes', () => {
  it('is asked for by request_spend naming it (wiki features/payments § Asking for a card), saying which task excludes it, by name and by id', async () => {
    const { added, parent, ctx } = await family();
    expect((await budget().cards(ctx)).map((c) => c.label)).toEqual(['abhimanyu']);
    const ref = `#${parent.num ?? parent.id}`;
    for (const args of [{ cardName: 'abhimanyu-8390' }, { cardId: added.id }]) {
      const asked = await budget().request(ctx, { amount: 16_500, merchant: 'shop.example.com', why: 'filing fee', ...args });
      // Never another card in its place, never a silent refusal: whoever decides the card is asked.
      expect(asked).toMatchObject({ status: 'needs_approval', cardAsk: true, cardId: added.id });
      expect(asked.reason).toContain(`task ${ref} ("Company formation"), which this task spends under, allows only “abhimanyu”`);
    }
    // A name no card has still says so plainly.
    expect((await budget().request(ctx, { amount: 100, cardName: 'nope', why: 'x' })).reason).toMatch(/^No card named “nope” is one this task may use or ask for/);
    // Once the parent allows it too, it pays.
    await store.patchTaskParams(parent.id, { paymentPolicy: { cardIds: [added.id], budget: null, currency: 'usd' } });
    expect((await budget().request(ctx, { amount: 100, cardName: 'abhimanyu-8390', merchant: 'shop.example.com', why: 'x' })).status).toBe('granted');
  });

  it('is told to the agent: list_payments lists it last as usable: false with why, and so does its prompt', async () => {
    const { child, parent } = await family();
    const listed = (await call(await agent(child.id, ['payment:read']), 'GET', '/api/cards')).body;
    expect(listed.map((c: any) => [c.label, c.usable ?? true])).toEqual([['abhimanyu', true], ['abhimanyu-8390', false]]);
    expect(listed[1].why).toMatch(new RegExp(`task #${parent.num ?? parent.id} .*allows only “abhimanyu”`));
    const excluded = (await budget().excludedCards({ projectId: shop.id, taskId: child.id })).map(({ card, blocked }) => ({ label: card.label, why: blocked.reason }));
    expect(paymentPromptContext([{ label: 'abhimanyu', id: 'x' }], { cardIds: ['x'], budget: null, currency: 'usd' }, 0, 'Task budget', [], excluded))
      .toContain('Chosen for this task but not usable: “abhimanyu-8390” (task #');
    // How to release a payment never charged: in the payment context, not request_spend's description,
    // which would push tools past Antigravity's tool budget (tests/acp-agent.test.ts).
    expect(paymentPromptContext([{ label: 'abhimanyu', id: 'x' }], { cardIds: ['x'], budget: null, currency: 'usd' }, 0))
      .toContain('report_payment_failed(request_id, reason)');
  });

  it('is shown on the task’s payments (the task form) with the task that excludes it', async () => {
    const { child, parent, added, first } = await family();
    const read = (await call(await person('owner'), 'GET', `/api/tasks/${child.id}/payments`)).body;
    expect(read.excluded).toEqual([{ cardId: added.id, label: 'abhimanyu-8390', kind: 'ancestor-cards', reason: expect.stringContaining('add “abhimanyu-8390” to its cards too'),
      by: { id: parent.id, num: parent.num ?? undefined, title: 'Company formation', projectId: shop.id } }]);
    // Saving the task's cards answers what is still excluded, too.
    const saved = (await call(await person('owner'), 'PUT', `/api/tasks/${child.id}/payments`, { cardIds: [added.id], budget: null, currency: 'usd' })).body;
    expect(saved.excluded.map((e: any) => e.label)).toEqual(['abhimanyu-8390']);
    // Adding it to the parent too (what the form's button does) clears it.
    expect((await call(await person('owner'), 'PUT', `/api/tasks/${parent.id}/payments`, { cardIds: [first.id, added.id], budget: null, currency: 'usd' })).status).toBe(200);
    expect((await call(await person('owner'), 'GET', `/api/tasks/${child.id}/payments`)).body.excluded).toEqual([]);
  });

  it('a card the task simply did not choose is not "excluded"', async () => {
    const { first, child } = await family();
    await store.patchTaskParams(child.id, { paymentPolicy: { cardIds: [first.id], budget: null, currency: 'usd' } });
    expect(await budget().excludedCards({ projectId: shop.id, taskId: child.id })).toEqual([]);
  });
});

describe('a granted payment that was never charged', () => {
  async function granted(amount = 16_500) {
    const { first, child, ctx } = await family();
    const result = await budget().request(ctx, { amount, cardName: 'abhimanyu', merchant: 'rapidformations.co.uk', why: 'filing fee' });
    expect(result.status).toBe('granted');
    return { first, child, ctx, id: result.requestId! };
  }

  it('is released by its own agent while its card was never typed: no longer spent, the card’s limit back', async () => {
    const { first, child, ctx, id } = await granted();
    expect(await store.paymentSpent(child.id, false, 'usd')).toBe(16_500);
    expect(await store.cardPaymentSpent(first.id)).toBe(16_500);
    const released = await call(await agent(child.id), 'POST', `/api/payments/requests/${id}/release`, { reason: 'changed my mind' });
    expect(released).toMatchObject({ status: 200, body: { requestId: id, status: 'reversed', reason: 'Not charged: changed my mind' } });
    expect(await store.paymentSpent(child.id, false, 'usd')).toBe(0);
    expect(await store.cardPaymentSpent(first.id)).toBe(0);
    expect((await store.getCard(first.id))!.available).toBe(50_000);
    // Its fill is closed, and saying it again changes nothing.
    await expect(budget().claimFill(ctx, id)).rejects.toThrow(/not an active reservation/);
    expect((await call(await agent(child.id), 'POST', `/api/payments/requests/${id}/release`, { reason: 'again' })).body.status).toBe('reversed');
    expect((await store.eventsSince(child.id, 0)).filter((event: any) => event.type === 'spend.released')).toHaveLength(1);
  });

  it('once its card was typed (3-D Secure failed), only a person who manages payments releases it', async () => {
    const { first, child, ctx, id } = await granted();
    await budget().claimFill(ctx, id);
    // Payment activity offers "Not charged" to whoever may say so.
    const row = async (token: string) => (await call(token, 'GET', `/api/organizations/${org}/payments/transactions`)).body.find((t: any) => t.spendRequestId === id);
    expect(await row(await person('owner'))).toMatchObject({ status: 'settled', mayRelease: true });
    const refused = await call(await agent(child.id), 'POST', `/api/payments/requests/${id}/release`, { reason: '3-D Secure failed' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/only the bank knows.*report_payment_failed/);
    expect(await store.paymentSpent(child.id, false, 'usd')).toBe(16_500);
    // Another member without payment:write cannot either.
    expect((await call(await person('jane'), 'POST', `/api/payments/requests/${id}/release`, { reason: 'x' })).status).toBe(403);
    // A reason is required.
    expect((await call(await person('owner'), 'POST', `/api/payments/requests/${id}/release`, {})).status).toBe(400);
    const released = await call(await person('owner'), 'POST', `/api/payments/requests/${id}/release`, { reason: '3-D Secure failed' });
    expect(released.body).toMatchObject({ status: 'reversed' });
    expect(await store.paymentSpent(child.id, false, 'usd')).toBe(0);
    expect(await store.cardPaymentSpent(first.id)).toBe(0);
    const activity = (await call(await person('owner'), 'GET', `/api/organizations/${org}/payments/transactions`)).body.find((t: any) => t.spendRequestId === id);
    expect(activity).toMatchObject({ status: 'reversed' });
    expect(activity.mayRelease).toBeUndefined();
  });

  it('frees the budget for what waited on it', async () => {
    const { first, child, ctx, id } = await granted(16_500);
    await store.patchTaskParams(child.id, { paymentPolicy: { cardIds: [first.id], budget: 20_000, currency: 'usd' } });
    const waiting = await budget().request(ctx, { amount: 16_500, cardName: 'abhimanyu', merchant: 'rapidformations.co.uk', why: 'retry with another card' });
    expect(waiting.status).toBe('needs_approval');
    await call(await agent(child.id), 'POST', `/api/payments/requests/${id}/release`, { reason: 'abandoned' });
    expect((await store.getPaymentSpendRequest(waiting.requestId!)).status).toBe('settled');
  });

  it('only what was granted: a waiting request is withdrawn instead', async () => {
    const { first, child, ctx } = await family();
    await store.patchTaskParams(child.id, { paymentPolicy: { cardIds: [first.id], budget: 0, currency: 'usd' } });
    const waiting = await budget().request(ctx, { amount: 500, cardName: 'abhimanyu', merchant: 'shop.example.com', why: 'x' });
    const refused = await call(await agent(child.id), 'POST', `/api/payments/requests/${waiting.requestId}/release`, { reason: 'x' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/withdraw it instead/);
  });

  it('is another task’s agent’s to release only with payment:write', async () => {
    const { id } = await granted();
    const other = await store.createTask({ projectId: shop.id, title: 'Other', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
      createdBy: { kind: 'user', userId: 'jane' } });
    expect((await call(await agent(other.id), 'POST', `/api/payments/requests/${id}/release`, { reason: 'x' })).status).toBe(403);
  });
});
