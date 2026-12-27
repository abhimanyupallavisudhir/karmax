import { describe, expect, it } from 'vitest';
import { approvalPool } from '../src/autonomy/approval-budgets.js';
import { BudgetService, MockPaymentProvider } from '../src/autonomy/payments.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * One budget per task (wiki features/payments § Budgets, #1796): a task and
 * its sub-tasks share one budget; an agent that approves a spend beyond the
 * asker's budget (an Authorizer, a CEO) draws the excess from its own task's
 * budget; a person with payment rights is limited only by the card's cap.
 */
describe.each(storeBackends)('task budgets ($name)', ({ open }) => {
  async function fixture(mode: 'immediate' | 'webhook' = 'immediate') {
    const store = await open();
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
    const ask = (taskId: string, amount: number) => budget.request({ projectId: project.id, taskId, organizationId: organization.id, capabilities: ['use-card:*'] },
      { amount, merchant: 'shop.example.com', why: `ask ${++asks}` });
    const left = async (taskId: string) => (await budget.taskBudgetLeft(taskId)).left;
    return { store, org: organization.id, budget, card, task, ask, left };
  }

  it('maps deciders to pools', () => {
    expect(approvalPool('user:u1')).toBe('user:u1');
    expect(approvalPool('avatar:t1')).toBe('task:t1');
    expect(approvalPool('task-agent:t2:do')).toBe('task:t2');
    expect(approvalPool('task:t3')).toBe('task:t3');
    expect(approvalPool('system:task-budget')).toBeUndefined();
  });

  it('a person approves any amount within the card’s cap: nothing drawn', async () => {
    const f = await fixture();
    const requester = await f.task('big', 0);
    const asked = await f.ask(requester.id, 50_000);
    expect(asked.status).toBe('needs_approval');
    expect((await f.budget.approve(asked.requestId!, 'user:admin')).status).toBe('granted');
    expect((await f.store.getPaymentSpendRequest(asked.requestId!)).approvalPool).toBeNull();
    // Past the card's cap is refused, whoever approves.
    const over = await f.ask(requester.id, 60_000);
    expect((await f.budget.approve(over.requestId!, 'user:owner')).status).toBe('denied');
  });

  it('an agent draws only the part beyond the asker’s budget from its own task’s, and is refused past what is left (the request still waits)', async () => {
    const f = await fixture();
    const authorizer = await f.task('Authorizer', 1000, { avatar: { callableBy: ['@project'] } });
    const requester = await f.task('needs $8', 500);
    const first = await f.ask(requester.id, 800);
    expect((await f.budget.approve(first.requestId!, 'task-agent:fork:do', false, { approver: `avatar:${authorizer.id}` })).status).toBe('granted');
    // $5 of it was the asker's own budget: $3 drawn.
    expect(await f.left(authorizer.id)).toBe(700);
    // The asker's budget is used up: a $8 payment needs $8, $1 more than is left.
    const second = await f.ask(requester.id, 800);
    const refused = await f.budget.approve(second.requestId!, 'task-agent:fork:do', false, { approver: `avatar:${authorizer.id}` });
    expect(refused).toMatchObject({ status: 'needs_approval', shortfall: 100,
      approvalShort: { approver: `avatar:${authorizer.id}`, pool: `task:${authorizer.id}`, left: 700, cost: 800, shortfall: 100, currency: 'usd' } });
    expect((await f.store.getPaymentSpendRequest(second.requestId!)).status).toBe('pending_approval');
    // A person approves it instead.
    expect((await f.budget.approve(second.requestId!, 'user:admin')).status).toBe('granted');
    expect(await f.left(authorizer.id)).toBe(700);
  });

  it('gives an agent’s draw back when the reservation is cancelled, expires unspent, or is charged less', async () => {
    const f = await fixture('webhook');
    const ceo = await f.task('CEO', 1000);
    const requester = await f.task('webhook', 0);
    const approve = async (amount: number) => {
      const asked = await f.ask(requester.id, amount);
      expect((await f.budget.approve(asked.requestId!, `task-agent:${ceo.id}:do`)).status).toBe('granted');
      return asked.requestId!;
    };
    const a = await approve(400);
    expect(await f.left(ceo.id)).toBe(600);
    await f.store.updatePaymentSpendRequest(a, { status: 'canceled', reason: 'Withdrawn: not needed' });
    expect(await f.left(ceo.id)).toBe(1000);
    const b = await approve(300);
    await f.store.updatePaymentSpendRequest(b, { expiresAt: Date.now() - 1 });
    expect(await f.left(ceo.id)).toBe(1000);
    const c = await approve(500);
    expect(await f.left(ceo.id)).toBe(500);
    expect(await f.store.consumePaymentAuthorization(c, 'auth_lower', 200)).toBeTruthy();
    expect(await f.left(ceo.id)).toBe(800);
  });

  it('two approvals at once can’t overdraw an agent’s budget', async () => {
    const f = await fixture();
    const ceo = await f.task('CEO', 1000);
    const requests = [];
    for (let i = 0; i < 4; i++) requests.push((await f.ask((await f.task(`race ${i}`, 0)).id, 600)).requestId!);
    const results = await Promise.all(requests.map((id) => f.budget.approve(id, `task-agent:${ceo.id}:do`)));
    expect(results.filter((result) => result.status === 'granted')).toHaveLength(1);
    expect(results.filter((result) => result.approvalShort)).toHaveLength(3);
    expect(await f.left(ceo.id)).toBe(400);
  });

  it('an agent’s own family is counted once, and it never approves its own spend past its own budget', async () => {
    const f = await fixture();
    const ceo = await f.task('CEO', 5000);
    const sub = await f.task('sub', 500, { parentTaskId: ceo.id });
    const subAsk = await f.ask(sub.id, 800);
    expect(subAsk.status).toBe('needs_approval');
    expect((await f.budget.approve(subAsk.requestId!, `task-agent:${ceo.id}:do`)).status).toBe('granted');
    expect(await f.left(ceo.id)).toBe(4200);
    const own = await f.ask(ceo.id, 4500);
    expect((await f.budget.approve(own.requestId!, `task-agent:${ceo.id}:do`)).approvalShort).toMatchObject({ left: 4200, cost: 4500, shortfall: 300 });
  });

  it('an agent raising another task’s budget gives the raise from its own; a person raises it freely', async () => {
    const f = await fixture();
    const ceo = await f.task('CEO', 200);
    const target = await f.task('target', 500);
    let applied = 0;
    const apply = async () => { applied++; };
    const agent = `task-agent:${ceo.id}:do`;
    await expect(f.budget.budgetEdited(f.org, target, 500, 1000, 'usd', agent, apply)).rejects.toThrow(/left to give/);
    await expect(f.budget.budgetEdited(f.org, target, 500, null, 'usd', agent, apply)).rejects.toThrow(/unlimited/);
    expect(applied).toBe(0);
    await f.budget.budgetEdited(f.org, target, 500, 650, 'usd', agent, apply);
    expect(await f.left(ceo.id)).toBe(50);
    // Its own sub-task's budget shares its own: nothing given.
    const sub = await f.task('sub', 100, { parentTaskId: ceo.id });
    await f.budget.budgetEdited(f.org, sub, 100, 10_000, 'usd', agent, apply);
    expect(await f.left(ceo.id)).toBe(50);
    await f.budget.budgetEdited(f.org, target, 650, null, 'usd', 'user:admin', apply);
    expect(applied).toBe(3);
  });
});
