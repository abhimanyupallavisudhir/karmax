import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { BudgetService, MockPaymentProvider, PaymentRegistry, VaultCardProvider } from '../src/autonomy/payments.js';
import { PersonalCards } from '../src/autonomy/personal-cards.js';
import { personalAvatarKey } from '../src/autonomy/personal-avatars.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { keptCard } from '../src/platform/autonomy/cards.js';
import { LooseningRefused } from '../src/platform/autonomy/tables.js';
import { PRESETS_ORDER, type Preset } from '../src/domain/autonomy.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Spending on decide() (wiki features/autonomy § Spending): a person's own card
 * follows their Money row at the card — Balanced asks for each payment, Full
 * pays within the budget and never past it; someone else's task is Lending
 * through its Sharing; their Authorizer never decides their money; budgets,
 * caps and merchant locks still hold; organization and project cards keep
 * today's rules (phase 4). SQLite and PostgreSQL.
 */
const TEST_CARD = { number: '4242424242424242', cvc: '123', expMonth: 12, expYear: 2035 };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe.each(storeBackends)('a person’s card on decide() ($name)', ({ open }) => {
  async function fixture() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-spend-'));
    dirs.push(home);
    const store = await open();
    const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
    for (const user of ['abhi', 'jane']) await store.setOrganizationMembership(org, user, 'member');
    store.connectUserNames(() => [{ id: 'abhi', name: 'Abhimanyu' }, { id: 'jane', name: 'Jane' }]);
    const project = await store.createProject('Shop', {}, org);
    const registry = new PaymentRegistry(store);
    registry.register(new MockPaymentProvider(store));
    registry.register(new VaultCardProvider(store, new CredentialBroker(new Vault(path.join(home, 'vault')))));
    const budget = new BudgetService(store, registry);
    const personal = new PersonalCards(store, registry);
    const task = (userId: string, amount: number | null = 1_000, params: Record<string, unknown> = {}) => store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '', paymentPolicy: { cardIds: [], budget: amount, currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] }, ...params },
      createdBy: { kind: 'user' as const, userId } });
    const ctx = (taskId: string) => ({ projectId: project.id, taskId, organizationId: org, capabilities: ['use-card:*'] });
    const tables = autonomyFor(store).deps.tables;
    const preset = (userId: string, value: Preset) => tables.change({ kind: 'user', id: userId }, (s) => ({ ...s, preset: value, cells: {} }), { by: `user:${userId}`, via: 'profile', mayLoosen: true });
    const card = await personal.register('abhi', { label: 'Visa', cap: 5_000, details: TEST_CARD });
    return { store, org, project, registry, budget, personal, task, ctx, tables, preset, card };
  }

  for (const preset of PRESETS_ORDER) {
    it(`${preset}: their own task’s payment ${preset === 'full' ? 'goes within the budget' : 'asks them, one card per payment'}`, async () => {
      const f = await fixture();
      await f.preset('abhi', preset);
      const mine = await f.task('abhi');
      const paid = await f.budget.request(f.ctx(mine.id), { amount: 600, why: 'hosting', merchant: 'host.example' });
      if (preset === 'full') {
        expect(paid).toMatchObject({ status: 'granted', cardId: f.card.id });
        return;
      }
      expect(paid).toMatchObject({ status: 'needs_approval', ownerUserId: 'abhi' });
      const card = await keptCard(f.store, 'spend', paid.requestId!);
      expect(card).toMatchObject({ row: 'money', kind: 'purchase', decider: 'person', owner: 'abhi', what: 'Pay host.example with “Visa ••4242”',
        amount: '6.00 USD', why: 'hosting', place: { kind: 'item', key: f.card.id.toLowerCase(), label: 'Visa ••4242' } });
      expect(card!.shortcuts[0]).toMatchObject({ kind: 'here', label: 'Always allow “Visa ••4242”' });
      // The same payment again is the same request (one card per intent).
      expect((await f.budget.request(f.ctx(mine.id), { amount: 600, why: 'hosting', merchant: 'host.example' })).requestId).toBe(paid.requestId);
      // Reconciling the budget never answers what the person was asked.
      expect(await f.budget.reconcileTask(f.ctx(mine.id))).toEqual([]);
    });
  }

  it('a payment released when the budget frees up is decided once: one row, one count (the release loop only looks)', async () => {
    const f = await fixture();
    // As the gateway wires it: Money's Do knows what is left of the task's budget.
    const { budgetLeft, createAutonomy, useAutonomy } = await import('../src/platform/autonomy/index.js');
    useAutonomy(f.store, createAutonomy(f.store, { budget: (taskId, participant) => budgetLeft(f.budget, f.project.id, taskId, participant) }));
    await f.preset('abhi', 'full');
    const mine = await f.task('abhi');
    expect(await f.budget.request(f.ctx(mine.id), { amount: 800, why: 'hosting', merchant: 'host.example' })).toMatchObject({ status: 'granted' });
    const waiting = await f.budget.request(f.ctx(mine.id), { amount: 600, why: 'domain', merchant: 'names.example' });
    expect(waiting.status).not.toBe('granted');
    // The Authorizer rule's check and the routing look at the card's terms (no effect): nothing logged, nothing counted.
    const { personalCardTerms } = await import('../src/autonomy/payments.js');
    for (let i = 0; i < 25; i++) await personalCardTerms(f.store, f.ctx(mine.id), f.card as never, { amount: 100 });
    await f.store.patchTaskParams(mine.id, { paymentPolicy: { cardIds: [], budget: 2_000, currency: 'usd' } });
    expect((await f.budget.reconcileTask(f.ctx(mine.id))).map((r) => r.status)).toEqual(['granted']);
    const actions = autonomyFor(f.store).deps.actions!;
    await actions.flush();
    expect((await actions.list('abhi')).actions.map((a) => a.what)).toEqual(['Pay names.example with “Visa ••4242”', 'Pay host.example with “Visa ••4242”']);
  });

  it('a card’s stored old fields say what its table does (never looser for a release that still reads them)', async () => {
    const f = await fixture();
    // Balanced: its own payments ask (Money) — stored asking.
    const card = await f.personal.register('abhi', { label: 'Amex', cap: 5_000, details: TEST_CARD });
    expect(((await f.store.getCard(card.id)) as { sharing: { ownTasks: string } }).sharing.ownTasks).toBe('ask');
    await f.preset('abhi', 'full');
    await f.personal.update('abhi', card.id, { sharing: { visibility: 'private' } });
    expect(((await f.store.getCard(card.id)) as { sharing: { ownTasks: string } }).sharing.ownTasks).toBe('allow');
  });

  it('Money’s “always” never goes past the budget; caps still hold', async () => {
    const f = await fixture();
    await f.preset('abhi', 'full');
    const mine = await f.task('abhi', 1_000);
    expect(await f.budget.request(f.ctx(mine.id), { amount: 700, why: 'a' })).toMatchObject({ status: 'granted' });
    expect(await f.budget.request(f.ctx(mine.id), { amount: 700, why: 'b' })).toMatchObject({ status: 'needs_approval', reason: expect.stringMatching(/budget/) });
    const rich = await f.task('abhi', 100_000);
    expect(await f.budget.request(f.ctx(rich.id), { amount: 6_000, why: 'c' })).toMatchObject({ status: 'denied', reason: expect.stringMatching(/limit/) });
  });

  it('“Always” on its card is their own exception at the card (within the budget), from them only', async () => {
    const f = await fixture();
    const mine = await f.task('abhi', 2_000);
    const asked = await f.budget.request(f.ctx(mine.id), { amount: 100, why: 'a' });
    expect(await f.budget.approve(asked.requestId!, 'user:abhi', false, { always: true })).toMatchObject({ status: 'granted' });
    const settings = await f.tables.get({ kind: 'user', id: 'abhi' });
    expect(settings.exceptions.at(-1)).toMatchObject({ rows: ['money'], place: { kind: 'item', key: f.card.id.toLowerCase() }, cell: 'do', via: 'card', label: 'Visa' });
    expect(await f.budget.request(f.ctx(mine.id), { amount: 200, why: 'b' })).toMatchObject({ status: 'granted' });
    expect((await f.personal.get('abhi', f.card.id))!.sharing).toMatchObject({ ownTasks: 'allow' });
    expect(await f.budget.request(f.ctx(mine.id), { amount: 1_800, why: 'past it' })).toMatchObject({ status: 'needs_approval' });
  });

  it('a task stricter than its person asks although the person would not', async () => {
    const f = await fixture();
    await f.preset('abhi', 'full');
    const careful = await f.task('abhi', 1_000, { autonomy: 'careful' });
    expect(await f.budget.request(f.ctx(careful.id), { amount: 100, why: 'a' })).toMatchObject({ status: 'needs_approval' });
  });

  it('their Authorizer never decides their own task’s Money; someone else’s task (Lending) as their table routes it', async () => {
    const f = await fixture();
    const avatar = await f.store.createTask({ projectId: f.project.id, title: 'Abhi’s Authorizer', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'decide', avatar: { callableBy: [], roles: ['confirm'] } }, createdBy: { kind: 'user', userId: 'abhi' } });
    await f.store.kvSet(personalAvatarKey('abhi', f.org), avatar.id);
    await f.preset('abhi', 'delegated');
    const own = await f.budget.request(f.ctx((await f.task('abhi')).id), { amount: 100, why: 'mine' });
    expect(await keptCard(f.store, 'spend', own.requestId!)).toMatchObject({ decider: 'person', row: 'money' });
    await expect(f.budget.approve(own.requestId!, `avatar:${avatar.id}`)).rejects.toThrow(/Only Abhimanyu/);
    const janes = await f.task('jane');
    const asked = await f.budget.request(f.ctx(janes.id), { amount: 100, why: 'a', cardName: 'Visa' });
    expect(await keptCard(f.store, 'spend', asked.requestId!)).toMatchObject({ decider: 'authorizer', row: 'lending', shortcuts: [] });
    expect(await f.budget.approve(asked.requestId!, `avatar:${avatar.id}`)).toMatchObject({ status: 'granted' });
  });

  it('someone else’s task asks the owner whatever their preset, unless “Always for this person”', async () => {
    const f = await fixture();
    await f.preset('abhi', 'full');
    const janes = await f.task('jane');
    const asked = await f.budget.request(f.ctx(janes.id), { amount: 100, why: 'a', cardName: 'Visa' });
    expect(asked.status).toBe('needs_approval');
    expect((await keptCard(f.store, 'spend', asked.requestId!))!.shortcuts).toEqual([]);
    await f.budget.approve(asked.requestId!, 'user:abhi', false, { always: true });
    expect(await f.budget.request(f.ctx((await f.task('jane')).id), { amount: 100, why: 'b', cardName: 'Visa' })).toMatchObject({ status: 'granted' });
  });

  it('an agent acting for them tightens a card’s old fields, never loosens them', async () => {
    const f = await fixture();
    await f.preset('abhi', 'full');
    const agent = { by: 'task:task_x', mayLoosen: false };
    expect((await f.personal.get('abhi', f.card.id))!.sharing).toMatchObject({ ownTasks: 'allow' });
    await f.personal.update('abhi', f.card.id, { sharing: { ownTasks: 'ask' } }, agent);
    expect((await f.tables.history({ kind: 'user', id: 'abhi' }, 1))[0]).toMatchObject({ by: 'task:task_x' });
    expect(await f.budget.request(f.ctx((await f.task('abhi')).id), { amount: 100, why: 'a' })).toMatchObject({ status: 'needs_approval' });
    await expect(f.personal.update('abhi', f.card.id, { sharing: { ownTasks: 'allow' } }, agent)).rejects.toBeInstanceOf(LooseningRefused);
  });

  it('an organization’s card keeps today’s rules: within the budget it pays, whatever the person’s table', async () => {
    const f = await fixture();
    await f.preset('abhi', 'careful');
    const mock = f.registry.get('mock') as MockPaymentProvider;
    const company = await mock.provisionCard({ scope: 'organization', scopeId: f.org, label: 'Company', cap: 100_000 });
    await mock.fund(company.id, 10_000);
    const mine = await f.task('abhi', 1_000, { paymentPolicy: { cardIds: [company.id], budget: 1_000, currency: 'usd' } });
    const paid = await f.budget.request(f.ctx(mine.id), { amount: 100, why: 'a', cardName: 'Company' });
    expect(paid, JSON.stringify(paid)).toMatchObject({ status: 'granted' });
  });
});
