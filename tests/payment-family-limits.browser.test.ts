// The shipped console for tavya-error 5e6eb678dc520584 (#1566): a card chosen on
// a task that a task it spends under excludes says so on the task's Parameters
// (⚠ on its chip, the task that limits it, Allow there); and a payment the merchant
// never took is released from Settings → Payments → Payment activity (Not charged).
// Screens land in design/payment-family-limits/ when SHOTS=1.
import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn } from './helpers/browser.js';
import { BudgetService, MockPaymentProvider } from '../src/autonomy/payments.js';

let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); }, 60_000);
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'payment-family-limits') : '';
const shoot = async (page: Page, name: string, target: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  const box = await page.locator(target).first().boundingBox();
  if (box) await page.screenshot({ path: path.join(shots, `${name}.png`), clip: { x: Math.max(0, box.x - 8), y: Math.max(0, box.y - 8), width: box.width + 16, height: box.height + 16 }, animations: 'disabled' });
};
const PASSWORD = 'correct horse battery staple 42';

it('says which task limits a chosen card, lets it be allowed there, and releases a payment never charged', async () => {
  let provider!: MockPaymentProvider;
  const g = await hostedGateway(({ store }) => { provider = new MockPaymentProvider(store); return { payments: provider as any }; });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.131', viewport: { width: 1280, height: 900 } });
  try {
    const { user: ada, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
    const org = organization.id;
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${org}/projects`, { name: 'Website' });
    const first = await provider.provisionCard({ scope: 'organization', scopeId: org, label: 'abhimanyu', cap: 100_000 });
    const added = await provider.provisionCard({ scope: 'organization', scopeId: org, label: 'abhimanyu-8390', cap: 100_000 });
    for (const card of [first, added]) await provider.fund(card.id, 100_000);
    const task = async (title: string, cardIds: string[], createdBy: any) => {
      const created = await g.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.30.0', createdBy,
        params: { prompt: title, paymentPolicy: { cardIds, budget: null, currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] } } });
      await g.store.numberTask(created.id);
      await g.store.saveView(created.id, { taskId: created.id, title, workflow: 'software-dev', stage: 'do', status: 'active',
        messages: [{ id: 'm1', role: 'user', text: title, ts: Date.now() }], actions: [], state: {}, updatedAt: Date.now() } as any);
      return (await g.store.getTask(created.id))!;
    };
    const parent = await task('Company formation', [first.id], { kind: 'user', userId: ada.id });
    const child = await task('Register the company', [first.id, added.id], { kind: 'task-agent', taskId: parent.id, role: 'do' });

    await step('the child’s Parameters: the excluded card, the task that limits it, Allow there', async () => {
      await page.goto(`${g.url}/acme/website/tasks/${child.num}/parameters`);
      const warning = page.locator('#tp-payments .payment-excluded-row');
      // Flagged on the collapsed Authorization row, shown when it opens.
      const row = page.locator('details.agent-authority', { has: page.locator('#tp-payments') });
      const flag = () => row.locator(':scope > summary .aa-summary').evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el, '::after').content);
      await expect.poll(flag).toContain('⚠');
      await row.locator(':scope > summary').click();
      await warning.waitFor();
      expect((await warning.innerText()).replace(/\s+/g, ' ')).toContain(`abhimanyu-8390 can’t pay: #${parent.num} limits cards`);
      expect(await warning.getAttribute('title')).toContain('add “abhimanyu-8390” to its cards too');
      expect(await page.locator('#tp-payments .mcp-chip.excluded').innerText()).toContain('abhimanyu-8390');
      await shoot(page, 'excluded-card', 'details.agent-authority[open]');
      await warning.locator('button', { hasText: 'Allow there' }).click();
      await expect.poll(async () => ((await g.store.getTask(parent.id))?.params?.paymentPolicy as { cardIds?: string[] } | undefined)?.cardIds).toEqual([first.id, added.id]);
      await expect.poll(() => page.locator('#tp-payments .payment-excluded-row').count()).toBe(0);
      expect(await page.locator('#tp-payments .mcp-chip.excluded').count()).toBe(0);
      expect(await flag()).not.toContain('⚠');
    });

    await step('Payment activity: Not charged releases a payment the merchant never took', async () => {
      const budget = new BudgetService(g.store, provider);
      const ctx = { projectId: project.id, taskId: child.id, organizationId: org, capabilities: ['use-card:*'] };
      const paid = await budget.request(ctx, { amount: 16_500, cardName: 'abhimanyu', merchant: 'rapidformations.co.uk', why: 'Filing fee' });
      expect(paid.status).toBe('granted');
      await budget.claimFill(ctx, paid.requestId!);
      await page.goto(`${g.url}/acme/settings#settings-payments`);
      const activity = page.locator('.pay-transactions details');
      await activity.waitFor();
      await activity.locator('summary').click();
      const release = activity.locator('[data-payrelease]');
      await release.waitFor();
      await shoot(page, 'not-charged', '.pay-transactions');
      await release.click();
      const dialog = page.locator('dialog.text-prompt');
      await dialog.locator('input').fill('3-D Secure failed');
      await dialog.locator('button.primary').click();
      await expect.poll(async () => (await g.store.getPaymentSpendRequest(paid.requestId!)).status).toBe('reversed');
      expect(await g.store.paymentSpent(child.id, false, 'usd')).toBe(0);
      await expect.poll(() => page.locator('.pay-transactions .chip', { hasText: 'Not charged' }).count()).toBe(1);
      expect(await page.locator('.pay-transactions [data-payrelease]').count()).toBe(0);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await g.close();
  }
}, 120_000);
