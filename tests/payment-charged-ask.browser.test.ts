// "Was the card charged?" in the shipped console against a real gateway (wiki
// features/payments § Payments that didn't go through): an agent reports that a
// payment it typed the card into failed; whoever decides payments on the card is
// asked a question about the real world — was it charged, and where (the site
// it paid, not the checkout's processor) — with the agent's words and "Check your
// statement." under it, and No charge · Charged, on For you and on the task's
// Status card alike. The approval it had is history, not part of the question.
// With KARMAX_SHOTS=<dir>: For you and the Status card at desktop 1280 and phone 390.
import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { BudgetService, MockPaymentProvider, PaymentRegistry } from '../src/autonomy/payments.js';
import type { TaskView } from '../src/domain/types.js';

const SHOTS = process.env.KARMAX_SHOTS;
const PASSWORD = 'correct horse battery staple 42';
let browser: Browser;
let g: HostedGateway;
let registry: PaymentRegistry;
beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway(({ store }) => {
    registry = new PaymentRegistry(store);
    registry.register(new MockPaymentProvider(store));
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

const TITLE = 'Was “Company Visa” charged $20.00 at fal.ai?';
const LINE = 'The agent says it failed: “Stripe couldn’t authenticate the card”. Check your statement.';

it('asks whether the card was charged at the site it paid, the agent’s words under it, No charge · Charged', async () => {
  const { user: ada, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const org = organization.id;
  const project = await g.store.createProject('Studio', {}, org);
  const mock = registry.get('mock') as MockPaymentProvider;
  const card = await mock.provisionCard({ scope: 'organization', scopeId: org, label: 'Company Visa', cap: 100_000 });
  await mock.fund(card.id, 100_000);
  const task = await g.store.createTask({ projectId: project.id, title: 'Generate the launch images', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: ada.id }, params: { prompt: 'Generate the launch images with fal.ai',
      paymentPolicy: { cardIds: [card.id], budget: 5_000, currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] } } });
  await g.store.numberTask(task.id);
  await g.store.saveView(task.id, { taskId: task.id, title: 'Generate the launch images', workflow: 'software-dev', stage: 'do', status: 'active',
    messages: [{ id: 'm1', role: 'user', text: 'Generate the launch images with fal.ai', ts: Date.now() - 60_000, author: `user:${ada.id}` }],
    actions: [], state: {}, updatedAt: Date.now() } as unknown as TaskView);
  // The payment: granted on the checkout's host (where the card is typed), for the site the agent names.
  const paid = await new BudgetService(g.store, registry).request({ projectId: project.id, taskId: task.id, organizationId: org, capabilities: ['use-card:*'] },
    { amount: 2_000, merchant: 'checkout.stripe.com', why: 'Buy $20 of fal.ai credits for the launch images' });
  expect(paid.status).toBe('granted');
  // An Authorizer had approved it: history, not what is asked now.
  await g.store.kvSet(`avatar-decision:${task.id}:${paid.requestId}`, JSON.stringify({ requestId: paid.requestId, avatarId: 'avatar_x', forTaskId: task.id,
    at: Date.now() - 120_000, decided: { action: 'pay', at: Date.now() - 120_000 } }));
  // Typed into the checkout, then reported failed by its agent: only the bank knows now.
  await g.store.kvSet(`payment-fill:${paid.requestId}`, '1');
  const caps = ['task:read', 'use-card:*'];
  const agent = (await g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${ada.id}`, projectId: project.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
  const reported = await fetch(`${g.url}/api/payments/requests/${paid.requestId}/failed`, { method: 'POST',
    headers: { authorization: `Bearer ${agent}`, 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Stripe couldn’t authenticate the card' }) });
  expect(reported.status, await reported.clone().text()).toBe(200);

  const num = (await g.store.getTask(task.id))!.num;
  for (const [suffix, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
    const phone = suffix === 'phone';
    const { page, context, errors, step } = await openConsole(browser, { ip: phone ? '192.0.2.72' : '192.0.2.71', viewport, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    await step(`For you (${suffix})`, async () => {
      await go(page, `${g.url}/acme`);
      const row = page.locator('.row-decision[data-ask]').first();
      await row.waitFor();
      await row.scrollIntoViewIfNeeded();
      await shoot(page, `payment-charged-for-you-${suffix}`);
      expect((await row.locator('.row-ask-q').innerText()).replace(/\s+/g, ' ').trim()).toBe(`${TITLE} ${LINE}`);
      expect((await row.locator('.row-ask-q .ask-line').innerText()).trim()).toBe(LINE);
      expect(await row.locator('.avatar-decision').count()).toBe(0);
      const buttons = row.locator('.row-ask-actions button');
      expect(await buttons.allInnerTexts()).toEqual(['No charge', 'Charged']);
      expect(await buttons.nth(0).getAttribute('title')).toBe('Returns $20.00 to the task’s budget');
      expect(await buttons.nth(1).getAttribute('title')).toBe('Keeps it counted as spent');
    });
    await step(`Status card (${suffix})`, async () => {
      await go(page, `${g.url}/acme/studio/tasks/${num}${phone ? '/status' : ''}`);
      const item = page.locator(phone ? '#status-tab li.todo-ov-item' : '#task-status .todo-item').filter({ hasText: 'charged' }).first();
      await item.waitFor();
      await item.scrollIntoViewIfNeeded();
      if (phone && !(await item.getByRole('button', { name: 'No charge' }).isVisible())) await item.locator('[data-todo-toggle]').first().click();
      await item.getByRole('button', { name: 'No charge' }).waitFor({ state: 'visible' });
      await shoot(page, `payment-charged-status-${suffix}`);
      const text = await item.innerText();
      expect(text).toContain(TITLE);
      expect(text).toContain(LINE);
      expect(text).not.toMatch(/release|approved/i);
    });
    expect(errors).toEqual([]);
    await context.close();
  }
}, 180_000);
