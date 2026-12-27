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
import { BudgetService, MockPaymentProvider, PaymentRegistry, VaultCardProvider } from '../src/autonomy/payments.js';
import { raiseTip, shortfallAsk, shortfallForAgent } from '../src/domain/card-shortfall.js';
import { alertText } from '../src/domain/alert-text.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * A payment its card's limit is too low for (wiki features/payments § A card's limit too low): the
 * owner read "Fund the card for $6.85 at tello.com" with Retry on a payment already approved, while
 * what it needed was someone to raise the limit tavya keeps for a saved card. Every place it shows
 * says which card, by how much, and whether it is approved; whoever may raise the limit raises it
 * by exactly what is missing and pays in one click; anyone else, and the agents, read who may.
 */
describe('the words (src/domain/card-shortfall.ts)', () => {
  const saved = { label: 'abhimanyu-8390', last4: '8390', provider: 'vault-card', cap: 25_000, available: 494 };
  it('a saved card: raise its limit, by how much, to pay what where; approved or within budget; what is left', () => {
    expect(shortfallAsk({ card: saved, amount: 685, currency: 'usd', merchant: 'tello.com', shortfall: 191, approvedBy: 'the Authorizer' }))
      .toEqual({ title: 'Raise ••8390’s limit by $1.91 to pay $6.85 at tello.com', line: 'Approved by the Authorizer · $4.94 left of $250.00' });
    expect(shortfallAsk({ card: saved, amount: 685, currency: 'usd', shortfall: 191 }).line).toBe('Within budget · $4.94 left of $250.00');
    expect(raiseTip({ card: saved, currency: 'usd', shortfall: 191 })).toBe('tavya’s limit for ••8390: $250.00 → $251.91');
  });
  it('an issuing card says the money is added in Stripe; test funds say so; a card covered since just pays', () => {
    const stripe = { label: 'Ops', last4: '4444', provider: 'stripe', cap: 100_000, available: 300 };
    expect(shortfallAsk({ card: stripe, amount: 1_000, currency: 'usd', merchant: 'fal.ai', shortfall: 700 }))
      .toEqual({ title: 'Add $7.00 in Stripe to pay $10.00 at fal.ai with ••4444', line: 'Within budget · $3.00 in the Stripe balance' });
    expect(shortfallAsk({ card: { label: 'Test', provider: 'mock', cap: 1_000, available: 0 }, amount: 100, currency: 'usd', shortfall: 100 }).title)
      .toBe('Add $1.00 of test funds to “Test” to pay $1.00');
    expect(shortfallAsk({ card: saved, amount: 685, currency: 'usd', merchant: 'tello.com', shortfall: 0, approvedBy: 'Ada' }))
      .toEqual({ title: 'Pay $6.85 at tello.com', line: 'Approved by Ada · ••8390 covers it now' });
  });
  it('the agent reads which card, by how much, who may raise it and how, and not to ask again', () => {
    const words = shortfallForAgent({ card: saved, cardId: 'card_x', requestId: 'spend_1', amount: 685, currency: 'usd', shortfall: 191,
      approvedBy: 'the Authorizer', raisers: 'Olga and Ada' });
    expect(words).toContain('It is approved (by the Authorizer), but “abhimanyu-8390” (••8390) is $1.91 short');
    expect(words).toContain('$4.94 left of $250.00, and nothing failed');
    expect(words).toContain('Olga and Ada may raise the limit and pay in one step');
    expect(words).toContain('POST /api/payments/requests/spend_1/approve {"raiseLimit": true}');
    expect(words).toContain('don’t request it again');
  });
  it('a push asks for the limit, not an approval', () => {
    const push = (funding?: string) => alertText({ kind: 'approval-requested', task: { num: 12, title: 'Renew the plan' },
      event: { type: 'spend.approval-requested', payload: { requestId: 'spend_1', ...(funding ? { funding } : {}) } } as never }).title;
    expect(push('limit')).toBe('Raise a card’s limit for #12');
    expect(push('balance')).toBe('Add funds for a payment of #12');
    expect(push()).toBe('Approve a payment for #12');
  });
});

const TEST_CARD = { number: '4242424200018390', cvc: '123', expMonth: 12, expYear: 2035 };
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let registry: PaymentRegistry;
let org: string;
let shop: { id: string; name: string };
let port = 50_880;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'card-limit-ask-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:jane', scopeKey: projectScope(shop.id), profileId: 'developer' });
  await store.setOrganizationMembership(org, 'jane', 'member');
  store.connectUserNames(() => ([['jane', 'Jane'], ['owner', 'Olga']] as const).map(([id, name]) => ({ id, name })));
  const broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  registry = new PaymentRegistry(store);
  registry.register(new MockPaymentProvider(store));
  registry.register(new VaultCardProvider(store, broker));
  const worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, taskQueue: 'test', paymentRegistry: registry,
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'card limit asks' } });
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
  const caps = [...await authorization.capabilities(`user:${userId}`, shop.id, org), 'use-card:*'];
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
/** The organization's saved card, ••8390, with $4.94 left of the $250 limit tavya keeps for it. */
async function savedCard() {
  const card = await (registry.get('vault-card') as VaultCardProvider).provisionCard({ scope: 'organization', scopeId: org, label: 'abhimanyu-8390',
    cap: 25_000, details: TEST_CARD } as never);
  await store.updateCard(card.id, { available: 494 });
  return card;
}
const plainTask = (userId: string, cardIds: string[]) => store.createTask({ projectId: shop.id, title: 'Renew the plan', workflow: 'just-do',
  workflowVersion: '1', params: { prompt: '', paymentPolicy: { cardIds, budget: 100_000, currency: 'usd' },
    _authorization: { capabilities: ['use-card:*'] } }, createdBy: { kind: 'user', userId } });
const spend = (taskId: string) => new BudgetService(store, registry)
  .request({ projectId: shop.id, taskId, organizationId: org, capabilities: ['use-card:*'] }, { amount: 685, merchant: 'tello.com', why: 'phone plan' });
const item = async (token: string, taskId: string) => (await call(token, 'GET', `/api/tasks/${taskId}/todos`)).body.items.find((entry: any) => entry.kind === 'spend');

describe('a payment its card’s limit is too low for', () => {
  it('says which card and by how much; who may raise it does it and pays in one click, by exactly what is missing', async () => {
    const card = await savedCard();
    const janes = await plainTask('jane', [card.id]);
    const asked = await spend(janes.id);
    expect(asked.status).toBe('needs_funding');
    // Olga may approve and raise the limit: one button for both.
    const olgas = await item(await person('owner'), janes.id);
    expect(olgas).toMatchObject({ done: false, mayDecide: true, title: 'Raise ••8390’s limit by $1.91 to pay $6.85 at tello.com',
      line: 'Within budget · $4.94 left of $250.00' });
    expect(olgas.actions.map((action: any) => action.label)).toEqual(['Raise limit and pay', 'Deny']);
    expect(olgas.actions[0]).toMatchObject({ primary: true, tip: 'tavya’s limit for ••8390: $250.00 → $251.91',
      route: { method: 'POST', path: `/api/payments/requests/${asked.requestId}/approve`, body: { raiseLimit: true } } });
    expect(JSON.stringify(olgas)).not.toMatch(/Retry|Fund the card/);
    // Jane may not decide it: she sees who may raise it.
    expect(await item(await person('jane', shop.id), janes.id)).toMatchObject({ mayDecide: false, waitingOn: 'Olga' });
    // Settings → Vault & payments → Requests: the same words and the same one click.
    const listed = (await call(await person('owner'), 'GET', `/api/organizations/${org}/payments/requests`)).body.find((r: any) => r.id === asked.requestId);
    expect(listed).toMatchObject({ mayApprove: true, mayRaiseLimit: true, shortfall: 191, ask: { title: olgas.title, line: olgas.line } });

    // Neither the asking agent nor Jane raises it; nor does a raiseLimit that is not true or false.
    expect((await call(await agent(janes.id, 'jane'), 'POST', `/api/payments/requests/${asked.requestId}/approve`, { raiseLimit: true })).status).toBe(403);
    expect((await call(await person('jane', shop.id), 'POST', `/api/payments/requests/${asked.requestId}/approve`, { raiseLimit: true })).status).toBe(403);
    expect((await call(await person('owner'), 'POST', `/api/payments/requests/${asked.requestId}/approve`, { raiseLimit: 'yes' })).status).toBe(400);
    expect(await store.getCard(card.id)).toMatchObject({ cap: 25_000, available: 494 });

    const paid = await call(await person('owner'), 'POST', olgas.actions[0].route.path, olgas.actions[0].route.body);
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body).toMatchObject({ status: 'granted', raised: 191 });
    expect(await store.getCard(card.id)).toMatchObject({ cap: 25_191, available: 0 });
    expect((await store.getPaymentSpendRequest(asked.requestId!))!.status).toBe('settled');
    const audit = await store.auditRecentByActionPrefix('payment.card.limit-raised');
    expect(audit.map((row: any) => typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail))
      .toEqual([expect.objectContaining({ cardId: card.id, amount: 191, requestId: asked.requestId })]);
    // Clicked again: decided already, nothing raised twice.
    expect((await call(await person('owner'), 'POST', olgas.actions[0].route.path, olgas.actions[0].route.body)).body).toMatchObject({ status: 'granted', alreadyResolved: true });
    expect(await store.getCard(card.id)).toMatchObject({ cap: 25_191 });
  });

  it('an approval that leaves it short tells the decider and the asking agent which card, by how much and who may raise it, and asks them once', async () => {
    const card = await savedCard();
    // Over the task's budget, so someone approves it first; the card is short as well.
    const janes = await store.createTask({ projectId: shop.id, title: 'Renew the plan', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '', paymentPolicy: { cardIds: [card.id], budget: 100, currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] } },
      createdBy: { kind: 'user', userId: 'jane' } });
    const asked = await spend(janes.id);
    expect(asked.status).toBe('needs_approval');
    const approved = await call(await person('owner'), 'POST', `/api/payments/requests/${asked.requestId}/approve`, {});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe('needs_funding');
    expect(approved.body.reason).toContain('It is approved (by Olga), but “abhimanyu-8390” (••8390) is $1.91 short');
    expect(approved.body.reason).toContain('Olga may raise the limit and pay in one step');
    const asks = (await store.eventsSince(janes.id, 0)).filter((event) => event.type === 'spend.approval-requested' && event.payload.funding);
    expect(asks.map((event) => event.payload)).toEqual([expect.objectContaining({ requestId: asked.requestId, audience: ['user:owner'], funding: 'limit',
      ask: 'Raise ••8390’s limit by $1.91 to pay $6.85 at tello.com' })]);
    expect((await item(await person('owner'), janes.id)).line).toBe('Approved by Olga · $4.94 left of $250.00');
    // The asking task's own route says the same, and asks nobody twice.
    const routed = await call(await agent(janes.id, 'jane'), 'POST', `/api/payments/requests/${asked.requestId}/route`, {});
    expect(routed.body).toMatchObject({ routed: false, reason: expect.stringContaining('is $1.91 short') });
    expect((await store.eventsSince(janes.id, 0)).filter((event) => event.type === 'spend.approval-requested' && event.payload.funding)).toHaveLength(1);
  });

  it('once raised elsewhere it is just a payment; if paying fails after the raise, the raise is taken back', async () => {
    const card = await savedCard();
    const janes = await plainTask('jane', [card.id]);
    const asked = await spend(janes.id);
    // Raised in Settings meanwhile: the item asks only to pay.
    await call(await person('owner'), 'POST', `/api/cards/${card.id}/fund?organizationId=${org}`, { amount: 191 });
    const covered = await item(await person('owner'), janes.id);
    expect(covered).toMatchObject({ title: 'Pay $6.85 at tello.com', line: 'Within budget · ••8390 covers it now' });
    expect(covered.actions.map((action: any) => action.label)).toEqual(['Pay', 'Deny']);
    await store.updateCard(card.id, { cap: 25_000, available: 494 });

    // The task ended before the click: nothing is paid, and nothing stays raised.
    await store.saveView(janes.id, { taskId: janes.id, status: 'done', stage: 'done', messages: [], actions: [], state: {}, updatedAt: Date.now() } as never);
    const refused = await call(await person('owner'), 'POST', `/api/payments/requests/${asked.requestId}/approve`, { raiseLimit: true });
    expect(refused.body.status).toBe('denied');
    expect(await store.getCard(card.id)).toMatchObject({ cap: 25_000, available: 494 });
  });
});
