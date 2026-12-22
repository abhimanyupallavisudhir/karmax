import { describe, expect, it } from 'vitest';
import { BudgetService, MockPaymentProvider, PaymentRegistry } from '../src/autonomy/payments.js';
import { autonomyFor, budgetLeft, createAutonomy, useAutonomy } from '../src/platform/autonomy/index.js';
import { keptCard, requestCard } from '../src/platform/autonomy/cards.js';
import { ORG_PRESETS, PRESETS_ORDER, type Preset } from '../src/domain/autonomy.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Organization and project cards on decide() (wiki features/autonomy § Organizations and projects; Decision 1):
 * Money of the organization's table (and the project's, never looser) — Full pays within the budget as before phase 4,
 * any other preset asks the people who approve payments; a person's Money never applies; the task's field does.
 * SQLite and PostgreSQL.
 */
describe.each(storeBackends)('organization and project cards on decide() ($name)', ({ open }) => {
  async function fixture() {
    const store = await open();
    const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
    await store.setOrganizationMembership(org, 'abhi', 'member');
    const project = await store.createProject('Shop', {}, org);
    const registry = new PaymentRegistry(store);
    const provider = new MockPaymentProvider(store);
    registry.register(provider);
    const budget = new BudgetService(store, registry);
    useAutonomy(store, createAutonomy(store, { judgeOf: async () => undefined, budget: (taskId, participant) => budgetLeft(budget, project.id, taskId, participant) }));
    const tables = autonomyFor(store).deps.tables;
    const orgCard = await provider.provisionCard({ scope: 'organization', scopeId: org, label: 'Firm card', cap: 100_000 });
    const projectCard = await provider.provisionCard({ scope: 'project', scopeId: project.id, label: 'Shop card', cap: 100_000 });
    for (const card of [orgCard, projectCard]) await provider.fund(card.id, 100_000);
    const task = (cardId: string, params: Record<string, unknown> = {}) => store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '', paymentPolicy: { cardIds: [cardId], budget: 1_000, currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] }, ...params },
      createdBy: { kind: 'user' as const, userId: 'abhi' } });
    const ctx = (taskId: string) => ({ projectId: project.id, taskId, organizationId: org, capabilities: ['use-card:*'] });
    const set = (kind: 'organization' | 'project' | 'user', id: string, preset: Preset) =>
      tables.change({ kind, id }, (s) => ({ ...s, preset, cells: {} }), { by: 'user:owner', via: 'profile', mayLoosen: true });
    return { store, org, project, budget, tables, orgCard, projectCard, task, ctx, set };
  }

  for (const preset of PRESETS_ORDER) {
    it(`organization ${preset}: an in-budget payment ${ORG_PRESETS[preset].money === 'do' ? 'goes, as before phase 4' : 'asks the people who approve payments'}`, async () => {
      const f = await fixture();
      await f.set('organization', f.org, preset);
      for (const card of [f.orgCard, f.projectCard]) {
        const t = await f.task(card.id);
        const paid = await f.budget.request(f.ctx(t.id), { amount: 600, why: 'hosting', merchant: 'host.example' });
        if (ORG_PRESETS[preset].money === 'do') { expect(paid).toMatchObject({ status: 'granted', cardId: card.id }); continue; }
        expect(paid).toMatchObject({ status: 'needs_approval', cardId: card.id });
        expect(paid.ownerUserId).toBeUndefined();
        expect(await keptCard(f.store, 'spend', paid.requestId!)).toMatchObject({ row: 'money', decider: 'organization', owner: f.org, scope: { kind: 'organization', id: f.org } });
        // Its card is open while it waits (Always ▾ is offered on it).
        expect(await requestCard(f.store, { kind: 'spend', request: await f.store.getPaymentSpendRequest(paid.requestId!) })).toMatchObject({ open: true, decider: 'organization' });
        // The budget's release loop never lets it go: people decide it.
        expect(await f.budget.reconcileTask(f.ctx(t.id))).toEqual([]);
        // One card per intent: the same payment is the same request.
        expect((await f.budget.request(f.ctx(t.id), { amount: 600, why: 'hosting', merchant: 'host.example' })).requestId).toBe(paid.requestId);
        // Someone who approves payments approves it: it goes.
        expect(await f.budget.approve(paid.requestId!, 'user:owner')).toMatchObject({ status: 'granted' });
      }
    });
  }

  it('a project’s table caps its project’s payments, never looser than its organization’s', async () => {
    const f = await fixture();
    await f.set('project', f.project.id, 'careful');
    const t = await f.task(f.orgCard.id);
    expect(await f.budget.request(f.ctx(t.id), { amount: 600, why: 'x', merchant: 'host.example' })).toMatchObject({ status: 'needs_approval' });
    const card = await keptCard(f.store, 'spend', (await f.store.listPaymentSpendRequests({ taskId: t.id }))[0]!.id);
    expect(card?.scope).toEqual({ kind: 'project', id: f.project.id });
    // A project Full under a Balanced organization still asks.
    await f.set('project', f.project.id, 'full');
    await f.set('organization', f.org, 'balanced');
    const u = await f.task(f.orgCard.id);
    expect(await f.budget.request(f.ctx(u.id), { amount: 600, why: 'y', merchant: 'host.example' })).toMatchObject({ status: 'needs_approval' });
  });

  it('a person’s Money never applies to an organization’s card (Decision 1); the task’s field does', async () => {
    const f = await fixture();
    for (const preset of PRESETS_ORDER) {
      await f.set('user', 'abhi', preset);
      const t = await f.task(f.orgCard.id);
      expect([preset, (await f.budget.request(f.ctx(t.id), { amount: 600, why: preset, merchant: 'host.example' })).status]).toEqual([preset, 'granted']);
    }
    const careful = await f.task(f.orgCard.id, { autonomy: 'careful' });
    expect(await f.budget.request(f.ctx(careful.id), { amount: 600, why: 'z', merchant: 'host.example' })).toMatchObject({ status: 'needs_approval' });
  });

  it('beyond the budget is the budget’s ask, as ever; an organization’s payment is in its person’s log', async () => {
    const f = await fixture();
    const t = await f.task(f.orgCard.id);
    expect(await f.budget.request(f.ctx(t.id), { amount: 600, why: 'a', merchant: 'host.example' })).toMatchObject({ status: 'granted' });
    expect(await f.budget.request(f.ctx(t.id), { amount: 600, why: 'b', merchant: 'host.example' })).toMatchObject({ status: 'needs_approval' });
    const actions = autonomyFor(f.store).deps.actions!;
    await actions.flush();
    expect((await actions.list('abhi', {})).actions.map((a) => [a.surface, a.row, a.what])).toEqual([['spend', 'money', 'Pay host.example with “Firm card”']]);
  });
});
