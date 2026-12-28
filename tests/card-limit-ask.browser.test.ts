// A payment a card's tavya limit is short for, in the shipped console against a real gateway
// (wiki features/payments § A card's limit too low): an Authorizer approved $6.85 at tello.com
// but the organization's saved card ••8390 has $4.94 left of the $250 limit tavya keeps for it.
// For you and the task's Status card say what is needed — raise ••8390's limit by $1.91 — and
// that it is already approved; the one button for someone who may raise the limit raises it by
// exactly that and pays. Nothing failed, so nothing says Retry.
// With KARMAX_SHOTS=<dir>: For you and the Status card at desktop 1280 and phone 390.
import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { BudgetService, MockPaymentProvider, PaymentRegistry, VaultCardProvider } from '../src/autonomy/payments.js';
import type { TaskView } from '../src/domain/types.js';

const SHOTS = process.env.KARMAX_SHOTS;
const PASSWORD = 'correct horse battery staple 42';
let browser: Browser;
let g: HostedGateway;
let registry: PaymentRegistry;
beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway(({ store, broker }) => {
    registry = new PaymentRegistry(store);
    registry.register(new MockPaymentProvider(store));
    registry.register(new VaultCardProvider(store, broker));
    return { paymentRegistry: registry, payments: registry.get('mock') as never };
  });
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

const shoot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
const go = async (page: Page, url: string) => { await page.goto(url); await page.addStyleTag({ content: '.verify-banner { display: none !important; }' }); };

const TITLE = 'Raise ••8390’s limit by $1.91 to pay $6.85 at tello.com';
const LINE = 'Approved by Ada · waiting for ••8390’s limit ($4.94 left)';

it('says which card’s limit to raise and by how much, that it is approved, and raises it and pays in one click', async () => {
  const { user: ada, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const org = organization.id;
  const project = await g.store.createProject('Admin', {}, org);
  const vault = registry.get('vault-card') as VaultCardProvider;
  const card = await vault.provisionCard({ scope: 'organization', scopeId: org, label: 'abhimanyu-8390', cap: 25_000,
    details: { number: '4242424200018390', cvc: '123', expMonth: 12, expYear: 2035 } } as never);
  expect(card.last4).toBe('8390');
  await g.store.updateCard(card.id, { available: 494 });
  const task = await g.store.createTask({ projectId: project.id, title: 'Renew the Tello phone plan', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: ada.id }, params: { prompt: 'Renew the Tello plan',
      paymentPolicy: { cardIds: [card.id], budget: 5_000, currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] } } });
  await g.store.numberTask(task.id);
  await g.store.saveView(task.id, { taskId: task.id, title: 'Renew the Tello phone plan', workflow: 'software-dev', stage: 'do', status: 'active',
    messages: [{ id: 'm1', role: 'user', text: 'Renew the Tello plan', ts: Date.now() - 60_000, author: `user:${ada.id}` }],
    actions: [], state: {}, updatedAt: Date.now() } as unknown as TaskView);
  const budget = new BudgetService(g.store, registry);
  const asked = await budget.request({ projectId: project.id, taskId: task.id, organizationId: org, capabilities: ['use-card:*'] },
    { amount: 685, merchant: 'tello.com', why: 'Renew the $6.85 Tello plan for the office line' });
  expect(asked.status).toBe('needs_funding');
  // It was asked of Ada first (as routing a payment asks its deciders), then approved.
  await g.store.appendEvent({ taskId: task.id, type: 'spend.approval-requested', ts: Date.now(),
    payload: { requestId: asked.requestId, cardId: card.id, audience: [`user:${ada.id}`], amount: 685, currency: 'usd' } });
  // Approved (as an Authorizer would): the card is still short, so it waits on its limit.
  expect((await budget.approve(asked.requestId!, `user:${ada.id}`)).status).toBe('needs_funding');

  const num = (await g.store.getTask(task.id))!.num;
  for (const [suffix, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
    const phone = suffix === 'phone';
    const { page, context, errors, step } = await openConsole(browser, { ip: phone ? '192.0.2.82' : '192.0.2.81', viewport, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    await step(`For you (${suffix})`, async () => {
      await go(page, `${g.url}/acme`);
      const row = page.locator('.row-decision[data-ask]').first();
      await row.waitFor();
      await row.scrollIntoViewIfNeeded();
      await shoot(page, `card-limit-for-you-${suffix}`);
      expect((await row.locator('.row-ask-q').innerText()).replace(/\s+/g, ' ').trim()).toBe(`${TITLE} ${LINE}`);
      const buttons = row.locator('.row-ask-actions button');
      expect(await buttons.allInnerTexts()).toEqual(['Raise limit and pay']);
      expect(await buttons.nth(0).getAttribute('title')).toBe('tavya’s limit for ••8390: $250.00 → $251.91');
    });
    await step(`Status card (${suffix})`, async () => {
      await go(page, `${g.url}/acme/admin/tasks/${num}${phone ? '/status' : ''}`);
      const item = page.locator(phone ? '#status-tab li.todo-ov-item' : '#task-status .todo-item').filter({ hasText: '8390' }).first();
      await item.waitFor();
      await item.scrollIntoViewIfNeeded();
      if (phone && !(await item.getByRole('button', { name: 'Raise limit and pay' }).isVisible())) await item.locator('[data-todo-toggle]').first().click();
      await shoot(page, `card-limit-status-${suffix}`);
      await item.getByRole('button', { name: 'Raise limit and pay' }).waitFor({ state: 'visible' });
      const text = await item.innerText();
      expect(text).toContain(TITLE);
      expect(text).toContain(LINE);
      expect(text).not.toMatch(/Retry|Fund the card/);
    });
    expect(errors).toEqual([]);
    await context.close();
  }

  // One click from For you: the limit goes up by exactly the shortfall, and the payment is made.
  const { page, context, errors } = await openConsole(browser, { ip: '192.0.2.83', viewport: { width: 1280, height: 800 } });
  await signIn(context, g.url, 'ada@example.test', PASSWORD);
  await go(page, `${g.url}/acme`);
  const row = page.locator('.row-decision[data-ask]').first();
  await row.waitFor();
  await row.getByRole('button', { name: 'Raise limit and pay' }).click();
  await expect.poll(async () => (await g.store.getPaymentSpendRequest(asked.requestId!))?.status, { timeout: 10_000 }).toBe('settled');
  const raised = await g.store.getCard(card.id);
  expect(raised).toMatchObject({ cap: 25_191, available: 0 });
  await expect.poll(async () => page.locator('.row-decision[data-ask]').filter({ hasText: '8390' }).count(), { timeout: 10_000 }).toBe(0);
  await shoot(page, 'card-limit-for-you-after-click');
  expect(errors).toEqual([]);
  await context.close();
}, 180_000);
