import { describe, expect, it } from 'vitest';
import { approvalPillTone, approvalPool } from '../src/autonomy/approval-budgets.js';
import { BudgetService, MockPaymentProvider } from '../src/autonomy/payments.js';
import { APPROVAL_BUDGET_MIGRATION_KEY, AUTHORIZER_START_BUDGET, migrateApprovalBudgets } from '../src/platform/approval-budget-migration.js';
import { ValidationError } from '../src/platform/errors.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Approval budgets (wiki features/approval-budgets): approving a spend beyond
 * its requester's budget draws the excess from the approver's pool. A person's
 * pool is a row (none: unlimited); an agent's is its task budget. Cancel,
 * expiry and a lower charge give it back; past what is left the approver is
 * refused and the request waits; the money's owner is exempt; delegation never
 * gives more than the giver holds.
 */
describe.each(storeBackends)('approval budgets ($name)', ({ open }) => {
  async function fixture(mode: 'immediate' | 'webhook' = 'immediate') {
    const store = await open();
    store.connectUserNames(() => [{ id: 'owner', name: 'Ada Owner' }, { id: 'admin', name: 'Alan Admin' }]);
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    await store.setOrganizationMembership(organization.id, 'admin', 'admin');
    const project = await store.createProject('Site', {}, organization.id);
    const provider = new MockPaymentProvider(store);
    if (mode === 'webhook') Object.defineProperty(provider, 'authorizationMode', { value: 'webhook' });
    const budget = new BudgetService(store, provider);
    const card = await provider.provisionCard({ scope: 'organization', scopeId: organization.id, label: 'Company', cap: 100_000 });
    await provider.fund(card.id, 100_000);
    const policy = (amount: number | null) => ({ budget: amount, cardIds: [card.id], currency: 'usd' });
    const task = async (title: string, amount: number | null, extra: Record<string, unknown> = {}) => store.createTask({ projectId: project.id,
      title, workflow: 'software-dev', workflowVersion: '1', params: { prompt: '', paymentPolicy: policy(amount),
        _authorization: { capabilities: ['use-card:*'] }, ...extra }, ...(extra.createdBy ? { createdBy: extra.createdBy as any } : {}),
      ...(extra.parentTaskId ? { parentTaskId: extra.parentTaskId as string } : {}) });
    let asks = 0;
    const ask = async (taskId: string, amount: number) => {
      const asked = await budget.request({ projectId: project.id, taskId, organizationId: organization.id, capabilities: ['use-card:*'] },
        { amount, merchant: 'shop.example.com', why: `ask ${++asks}` });
      return asked;
    };
    const org = organization.id;
    const left = async (principal: string) => (await budget.poolState(org, approvalPool(principal)!)).left;
    return { store, organization, org, project, provider, budget, card, task, ask, left };
  }

  it('maps deciders to pools', () => {
    expect(approvalPool('user:u1')).toBe('user:u1');
    expect(approvalPool('avatar:t1')).toBe('task:t1');
    expect(approvalPool('task-agent:t2:do')).toBe('task:t2');
    expect(approvalPool('task:t3')).toBe('task:t3');
    expect(approvalPool('system:task-budget')).toBeUndefined();
  });

  it('draws only the part beyond the requester’s budget, and refuses past what is left (the request still waits)', async () => {
    const f = await fixture();
    const requester = await f.task('needs $8', 500);
    // No budget: unlimited, as today.
    expect(await f.left('user:admin')).toBeNull();
    await f.budget.topUp(f.org, 'user:admin', 1000, 'user:owner');
    expect(await f.budget.poolState(f.org, 'user:admin')).toMatchObject({ left: 1000, original: 1000, toppedUpBy: 'user:owner', explicit: true });
    const first = await f.ask(requester.id, 800);
    expect(first.status).toBe('needs_approval');
    expect((await f.budget.approve(first.requestId!, 'user:admin')).status).toBe('granted');
    // $5 of it was the task's own budget: $3 drawn.
    expect(await f.left('user:admin')).toBe(700);
    // The task's budget is used up now: a $8 payment needs $8 from the pool, $1 more than is left.
    const second = await f.ask(requester.id, 800);
    const refused = await f.budget.approve(second.requestId!, 'user:admin');
    expect(refused).toMatchObject({ status: 'needs_approval', shortfall: 100,
      approvalShort: { approver: 'user:admin', pool: 'user:admin', left: 700, cost: 800, shortfall: 100, currency: 'usd' } });
    expect((await f.store.getPaymentSpendRequest(second.requestId!)).status).toBe('pending_approval');
    expect(await f.left('user:admin')).toBe(700);
  });

  it('gives a draw back when the reservation is cancelled, expires unspent, or is charged less', async () => {
    const f = await fixture('webhook');
    const requester = await f.task('webhook', 0);
    await f.budget.topUp(f.org, 'user:admin', 1000, 'user:owner');
    const approve = async (amount: number) => {
      const asked = await f.ask(requester.id, amount);
      expect((await f.budget.approve(asked.requestId!, 'user:admin')).status).toBe('granted');
      return asked.requestId!;
    };
    const a = await approve(400);
    expect(await f.left('user:admin')).toBe(600);
    await f.store.updatePaymentSpendRequest(a, { status: 'canceled', reason: 'Withdrawn: not needed' });
    expect(await f.left('user:admin')).toBe(1000);
    const b = await approve(300);
    expect(await f.left('user:admin')).toBe(700);
    await f.store.updatePaymentSpendRequest(b, { expiresAt: Date.now() - 1 });
    expect(await f.left('user:admin')).toBe(1000);
    const c = await approve(500);
    expect(await f.left('user:admin')).toBe(500);
    // The rail moved $2 of the $5 reserved: $3 goes back.
    expect(await f.store.consumePaymentAuthorization(c, 'auth_lower', 200)).toBeTruthy();
    expect(await f.left('user:admin')).toBe(800);
    // The trail: the top-up, each draw, and the refunds.
    const trail = await f.budget.poolTrail(f.org, 'user:admin');
    expect(trail.filter((entry) => entry.kind === 'refund').map((entry) => entry.amount).sort()).toEqual([300, 400]);
    expect(trail.filter((entry) => entry.kind === 'draw').map((entry) => entry.amount).sort()).toEqual([-200, -300, -400]);
    expect(trail.some((entry) => entry.kind === 'set' && entry.amount === 1000 && entry.by === 'user:owner')).toBe(true);
  });

  it('two approvals at once can’t overdraw the pool', async () => {
    const f = await fixture();
    await f.budget.topUp(f.org, 'user:admin', 1000, 'user:owner');
    const requests = [];
    for (let i = 0; i < 4; i++) {
      const requester = await f.task(`race ${i}`, 0);
      requests.push((await f.ask(requester.id, 600)).requestId!);
    }
    const results = await Promise.all(requests.map((id) => f.budget.approve(id, 'user:admin')));
    expect(results.filter((result) => result.status === 'granted')).toHaveLength(1);
    expect(results.filter((result) => result.approvalShort)).toHaveLength(3);
    expect(await f.left('user:admin')).toBe(400);
  });

  it('exempts the money’s owner: an Owner’s clicks, a person’s own card; an Owner’s budget limits only automatic approvals', async () => {
    const f = await fixture();
    const requester = await f.task('big', 0);
    expect(await f.budget.approvalExempt('user:owner', f.org)).toBe(true);
    expect(await f.budget.approvalExempt('user:admin', f.org)).toBe(false);
    expect(await f.budget.approvalExempt('user:admin', f.org, { scope: 'user', scopeId: 'admin' })).toBe(true);
    expect(await f.budget.approvalExempt('avatar:x', f.org, { scope: 'user', scopeId: 'admin' })).toBe(false);
    const asked = await f.ask(requester.id, 5000);
    // Unlimited and exempt: never automatic.
    expect((await f.budget.approve(asked.requestId!, 'user:owner', false, { automatic: true })).approvalShort?.why).toBe('no-budget');
    await f.budget.topUp(f.org, 'user:owner', 1000, 'user:owner');
    expect((await f.budget.approve(asked.requestId!, 'user:owner', false, { automatic: true })).approvalShort).toMatchObject({ left: 1000, cost: 5000 });
    // A click is the owner's own: granted, nothing drawn.
    expect((await f.budget.approve(asked.requestId!, 'user:owner')).status).toBe('granted');
    expect((await f.store.getPaymentSpendRequest(asked.requestId!)).approvalPool).toBeNull();
    expect(await f.left('user:owner')).toBe(1000);
    // Within it, automatic approval draws on it.
    const small = await f.ask(requester.id, 300);
    expect((await f.budget.approve(small.requestId!, 'user:owner', false, { automatic: true })).status).toBe('granted');
    expect(await f.left('user:owner')).toBe(700);
  });

  it('automatic approval needs a budget someone set, and stays within it', async () => {
    const f = await fixture();
    const requester = await f.task('auto', 0);
    const asked = await f.ask(requester.id, 300);
    expect((await f.budget.approve(asked.requestId!, 'user:admin', false, { automatic: true })).approvalShort?.why).toBe('no-budget');
    await f.budget.topUp(f.org, 'user:admin', 200, 'user:owner');
    expect((await f.budget.approve(asked.requestId!, 'user:admin', false, { automatic: true })).approvalShort).toMatchObject({ shortfall: 100 });
    await f.budget.topUp(f.org, 'user:admin', 100, 'user:owner');
    expect((await f.budget.approve(asked.requestId!, 'user:admin', false, { automatic: true })).status).toBe('granted');
    expect(await f.left('user:admin')).toBe(0);
  });

  it('an agent’s pool is its task budget: approving counts as its spend, its own family’s once, and never its own way past it', async () => {
    const f = await fixture();
    const authorizer = await f.task('Authorizer', 1000, { avatar: { callableBy: ['@project'] } });
    const outsider = await f.task('outsider', 500);
    const out = await f.ask(outsider.id, 800);
    expect((await f.budget.approve(out.requestId!, 'task-agent:fork:do', false, { approver: `avatar:${authorizer.id}` })).status).toBe('granted');
    expect(await f.left(`avatar:${authorizer.id}`)).toBe(700);
    // Its forks spend from what is left of the same pool.
    const fork = await f.task('fork', 1000, { createdBy: { kind: 'user', userId: 'owner' }, 'agent:do': { resumeFrom: { taskId: authorizer.id } },
      _authorization: { capabilities: ['use-card:*'], principal: `avatar:${authorizer.id}` } });
    expect((await f.ask(fork.id, 800)).status).toBe('needs_approval');
    expect((await f.ask(fork.id, 700)).status).toBe('granted');
    expect(await f.left(`avatar:${authorizer.id}`)).toBe(0);

    // A CEO approving its own sub-task's spend: counted once, as family spend.
    const ceo = await f.task('CEO', 5000);
    const sub = await f.task('sub', 500, { parentTaskId: ceo.id });
    const subAsk = await f.ask(sub.id, 800);
    expect(subAsk.status).toBe('needs_approval');
    expect((await f.budget.approve(subAsk.requestId!, `task-agent:${ceo.id}:do`)).status).toBe('granted');
    expect(await f.left(`task:${ceo.id}`)).toBe(4200);
    // …and never its own spend past its own budget.
    const own = await f.ask(ceo.id, 4500);
    expect((await f.budget.approve(own.requestId!, `task-agent:${ceo.id}:do`)).approvalShort).toMatchObject({ left: 4200, cost: 4500, shortfall: 300 });
  });

  it('delegation never gives more than the giver holds; an agent gives from its own budget', async () => {
    const f = await fixture();
    const authorizer = await f.task('Authorizer', 500, { avatar: { callableBy: ['@project'] } });
    const giver = `avatar:${authorizer.id}`;
    await expect(f.budget.topUp(f.org, 'user:admin', 600, giver)).rejects.toThrow(ValidationError);
    await expect(f.budget.topUp(f.org, 'user:admin', 600, giver)).rejects.toThrow(/\$?5\.00 USD left to give/);
    await f.budget.topUp(f.org, 'user:admin', 400, giver);
    expect(await f.left(giver)).toBe(100);
    expect(await f.left('user:admin')).toBe(400);
    // A limited person gives from theirs too; an Owner gives freely.
    const other = await f.task('Other Authorizer', 0, { avatar: { callableBy: ['@project'] } });
    await expect(f.budget.topUp(f.org, `avatar:${other.id}`, 500, 'user:admin')).rejects.toThrow(/left to give/);
    await f.budget.topUp(f.org, `avatar:${other.id}`, 300, 'user:admin');
    expect(await f.left('user:admin')).toBe(100);
    expect(await f.budget.poolState(f.org, `task:${other.id}`)).toMatchObject({ left: 300, original: 300, toppedUpBy: 'user:admin' });
    await f.budget.topUp(f.org, `avatar:${other.id}`, 5000, 'user:owner');
    expect(await f.left(`avatar:${other.id}`)).toBe(5300);
    await expect(f.budget.topUp(f.org, 'user:admin', 100, 'user:admin')).rejects.toThrow(/your own/);
    const giverTrail = await f.budget.poolTrail(f.org, `task:${authorizer.id}`);
    expect(giverTrail[0]).toMatchObject({ kind: 'give', amount: -400, counterpart: 'user:admin' });
  });

  it('raising another task’s budget is given from a limited editor’s pool', async () => {
    const f = await fixture();
    await f.budget.topUp(f.org, 'user:admin', 200, 'user:owner');
    const target = await f.task('target', 500);
    let applied = 0;
    const apply = async () => { applied++; };
    await expect(f.budget.budgetEdited(f.org, target, 500, 1000, 'usd', 'user:admin', apply)).rejects.toThrow(/left to give/);
    await expect(f.budget.budgetEdited(f.org, target, 500, null, 'usd', 'user:admin', apply)).rejects.toThrow(/unlimited/);
    expect(applied).toBe(0);
    await f.budget.budgetEdited(f.org, target, 500, 650, 'usd', 'user:admin', apply);
    expect(await f.left('user:admin')).toBe(50);
    await f.budget.budgetEdited(f.org, target, 500, 100_000, 'usd', 'user:owner', apply);
    expect(applied).toBe(2);
    expect((await f.budget.poolTrail(f.org, `task:${target.id}`)).filter((entry) => entry.kind === 'budget')).toHaveLength(2);
  });

  it('a person’s budget can be removed (unlimited again)', async () => {
    const f = await fixture();
    await f.budget.topUp(f.org, 'user:admin', 200, 'user:owner');
    expect((await f.budget.removeBudget(f.org, 'user:admin', 'user:owner')).left).toBeNull();
    await expect(f.budget.removeBudget(f.org, 'avatar:t', 'user:owner')).rejects.toThrow(/task budget/);
  });

  it('migrates once: Authorizers with no budget start at $10, others keep theirs, people stay unlimited', async () => {
    const f = await fixture();
    const empty = await f.task('Empty Authorizer', 0, { avatar: { callableBy: ['@project'] } });
    const funded = await f.task('Funded Authorizer', 2500, { avatar: { callableBy: ['@project'] } });
    const report = await migrateApprovalBudgets(f.store);
    expect(report?.raised.map((entry) => entry.taskId)).toEqual([empty.id]);
    expect(report?.kept.map((entry) => entry.taskId)).toEqual([funded.id]);
    expect(await f.budget.poolState(f.org, `task:${empty.id}`)).toMatchObject({ left: AUTHORIZER_START_BUDGET, original: AUTHORIZER_START_BUDGET, toppedUpBy: 'system:migration' });
    expect(await f.left(`avatar:${funded.id}`)).toBe(2500);
    expect(await f.left('user:admin')).toBeNull();
    expect(await migrateApprovalBudgets(f.store)).toBeUndefined();
    // Run again without its marker (a failed boot retried): nothing is given twice.
    await f.store.kvDelete(APPROVAL_BUDGET_MIGRATION_KEY);
    const again = await migrateApprovalBudgets(f.store);
    expect(again?.raised).toEqual([]);
    expect(await f.left(`avatar:${empty.id}`)).toBe(AUTHORIZER_START_BUDGET);
  });
});

describe('the pill’s colour', () => {
  it('is green from half left, amber from a fifth, red below; nothing left is always red', () => {
    expect(approvalPillTone(1000, 1000)).toBe('ok');
    expect(approvalPillTone(500, 1000)).toBe('ok');
    expect(approvalPillTone(499, 1000)).toBe('low');
    expect(approvalPillTone(200, 1000)).toBe('low');
    expect(approvalPillTone(199, 1000)).toBe('out');
    expect(approvalPillTone(1, 1000)).toBe('out');
    expect(approvalPillTone(0, 1000)).toBe('out');
    expect(approvalPillTone(0, 0)).toBe('out');
    expect(approvalPillTone(1500, 1000)).toBe('ok');
  });
});
