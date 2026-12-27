// Phase 4 in the shipped console against a real gateway (wiki features/autonomy § Organizations and projects):
// Settings → People & authorization's Autonomy table and Preset for new members; an owner's Do on Lending and the
// one line that warns of it; a project's table in Project settings (Same as organization, never looser than it);
// and an organization card's ask with Always ▾ for whoever may change the organization's table, then Undo.
// With KARMAX_SHOTS=<dir>: each at desktop 1280 and phone 390.
import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { BudgetService, MockPaymentProvider, PaymentRegistry } from '../src/autonomy/payments.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { OWNER_DO_WARNING, tableOf } from '../src/domain/autonomy.js';
import type { TaskView } from '../src/domain/types.js';
// page.evaluate bodies run in the page; the tests are type-checked without the DOM library.
declare const document: any;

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

const shoot = async (page: Page, name: string, target?: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  // The toasts of the steps before (each change's Undo) would cover the page shown: gone from the shot.
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t: any) => t.remove()));
  if (target) await page.locator(target).first().screenshot({ path: path.join(SHOTS, `${name}.png`) });
  else await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
// The account banners (confirm your email, set up alerts) are another page's subject: hidden in the shots.
const go = async (page: Page, url: string) => { await page.goto(url); await page.addStyleTag({ content: '.verify-banner { display: none !important; }' }); };
const centre = (page: Page, selector: string) => page.locator(selector).first().evaluate((el) => (el as unknown as { scrollIntoView(o: unknown): void }).scrollIntoView({ block: 'start' }));

it('the organization’s and a project’s Autonomy, the owner’s Do warning and an organization card’s Always ▾', async () => {
  const { user: ada, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const org = organization.id;
  await g.store.setOrganizationPlan(org, 'team');
  const project = await g.store.createProject('Shop', {}, org);
  const tables = autonomyFor(g.store).deps.tables;
  const provider = registry.get('mock') as MockPaymentProvider;

  for (const [suffix, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
    // Each device starts where nothing was set: the organization Full (as before phase 4), the project following it.
    const who = { by: `user:${ada.id}`, via: 'settings' as const, mayLoosen: true, ownerDo: true };
    await tables.change({ kind: 'organization', id: org }, (s) => ({ ...s, preset: 'full', cells: {}, exceptions: [], newMembers: undefined }), who);
    await tables.change({ kind: 'project', id: project.id }, (s) => ({ ...s, inherit: true }), who);
    const { page, context, errors, step } = await openConsole(browser, { ip: suffix === 'desktop' ? '192.0.2.71' : '192.0.2.72', viewport, ...(suffix === 'phone' ? { hasTouch: true, isMobile: true } : {}) });
    await signIn(context, g.url, 'ada@example.test', PASSWORD);

    await step(`Settings → People & authorization: the organization’s table and new members (${suffix})`, async () => {
      await go(page, `${g.url}/acme/settings#settings-people`);
      const pane = page.locator('[data-scope-autonomy="organization"]');
      await pane.waitFor();
      expect(await pane.locator('[data-scope-preset="full"]').getAttribute('aria-pressed')).toBe('true');
      // Money: Ask (people who approve payments decide every payment with the organization's cards).
      await pane.locator('summary', { hasText: 'Customize table' }).click();
      await pane.locator('[data-scope-cell="money"]').selectOption('ask');
      await expect.poll(async () => tableOf(await tables.get({ kind: 'organization', id: org })).money).toBe('ask');
      await pane.locator('.autonomy-customized').waitFor();
      // The preset new members start with.
      // Balanced or stricter only: an organization never makes a newcomer looser.
      expect(await page.locator('[data-scope-new-members] option').evaluateAll((options: any[]) => options.map((o) => o.value))).toEqual(['careful', 'balanced']);
      await page.locator('[data-scope-new-members]').selectOption('careful');
      await expect.poll(async () => (await tables.get({ kind: 'organization', id: org })).newMembers).toBe('careful');
      await page.locator('[data-scope-autonomy="organization"] summary', { hasText: 'History' }).click();
      // Each change reads on one line: on a phone, below when and who, at the row's full width.
      const row = page.locator('[data-scope-autonomy="organization"] .browser-log-row').first();
      await row.waitFor();
      const [rowBox, whatBox] = [await row.boundingBox(), await row.locator(':scope > :nth-child(3)').boundingBox()];
      expect(whatBox!.width / rowBox!.width).toBeGreaterThan(suffix === 'phone' ? 0.9 : 0.4);
      await centre(page, '#organization-autonomy');
      await page.waitForTimeout(200);
      await shoot(page, `org-table-${suffix}`);
    });

    await step(`an owner’s Do on Lending: one line warns of it (${suffix})`, async () => {
      const pane = page.locator('[data-scope-autonomy="organization"]');
      if (!(await pane.locator('[data-scope-cell="lending"]').isVisible())) await pane.locator('summary', { hasText: 'Customize table' }).click();
      await pane.locator('[data-scope-cell="lending"]').selectOption('do');
      await expect.poll(async () => (await tables.get({ kind: 'organization', id: org })).cells.lending).toBe('do');
      await expect.poll(async () => (await tables.get({ kind: 'organization', id: org })).backedBy?.lending).toBe(ada.id);
      const warning = page.locator('[data-scope-autonomy="organization"] .scope-autonomy-warning');
      await warning.waitFor();
      expect(await warning.innerText()).toContain(OWNER_DO_WARNING);
      // Logged: the history says so.
      expect((await tables.history({ kind: 'organization', id: org }, 5))[0]!.after.cells.lending).toBe('do');
      await centre(page, '#organization-autonomy');
      await page.waitForTimeout(200);
      await shoot(page, `org-owner-do-${suffix}`);
      // Back to the Approver.
      await page.locator('[data-scope-autonomy="organization"] [data-scope-cell="lending"]').selectOption('authorizer');
      await expect.poll(async () => tableOf(await tables.get({ kind: 'organization', id: org })).lending).toBe('authorizer');
    });

    await step(`Project settings: the project’s table, never looser than the organization’s (${suffix})`, async () => {
      await go(page, `${g.url}/acme/shop/settings#project-people`);
      const pane = page.locator('[data-scope-autonomy="project"]');
      await pane.waitFor();
      expect(await pane.locator('[data-scope-preset="inherit"]').getAttribute('aria-pressed')).toBe('true');
      // The organization asks about Money: the project can't say Do.
      await pane.locator('summary', { hasText: 'Customize table' }).click();
      expect(await pane.locator('[data-scope-cell="money"] option[value="do"]').isDisabled()).toBe(true);
      await pane.locator('[data-scope-preset="careful"]').click();
      await expect.poll(async () => (await tables.getStored({ kind: 'project', id: project.id }))?.preset).toBe('careful');
      await expect.poll(() => pane.locator('[data-scope-preset="careful"]').getAttribute('aria-pressed')).toBe('true');
      await centre(page, '#project-autonomy');
      await page.waitForTimeout(200);
      await shoot(page, `project-table-${suffix}`);
      // Back to following the organization.
      await pane.locator('[data-scope-preset="inherit"]').click();
      await expect.poll(async () => tables.getStored({ kind: 'project', id: project.id })).toBeUndefined();
    });

    await step(`an organization card’s ask: Always ▾ for who may change its table, then Undo (${suffix})`, async () => {
      const card = await provider.provisionCard({ scope: 'organization', scopeId: org, label: `Acme card ${suffix}`, cap: 100_000 });
      await provider.fund(card.id, 100_000);
      const task = await g.store.createTask({ projectId: project.id, title: `Pay the host (${suffix})`, workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: ada.id }, params: { prompt: 'Renew the hosting',
          paymentPolicy: { cardIds: [card.id], budget: 6_000, currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] } } });
      await g.store.numberTask(task.id);
      await g.store.saveView(task.id, { taskId: task.id, title: `Pay the host (${suffix})`, workflow: 'software-dev', stage: 'do', status: 'active',
        messages: [{ id: 'm1', role: 'user', text: 'Renew the hosting', ts: Date.now() - 60_000, author: `user:${ada.id}` }],
        actions: [], state: {}, updatedAt: Date.now() } as unknown as TaskView);
      await g.store.claimTaskStart(task.id, {}, 'start');
      const paid = await new BudgetService(g.store, registry).request({ projectId: project.id, taskId: task.id, organizationId: org, capabilities: ['use-card:*'] },
        { amount: 2_400, why: 'Hosting for December', merchant: 'host.example' });
      expect(paid).toMatchObject({ status: 'needs_approval' });
      const num = (await g.store.getTask(task.id))!.num;
      const phone = suffix === 'phone';
      await go(page, `${g.url}/acme/shop/tasks/${num}${phone ? '/status' : ''}`);
      const items = page.locator(phone ? '#status-tab li.todo-ov-item' : '#task-status .todo-item');
      const one = items.filter({ hasText: '$24.00 at host.example' }).first();
      await one.waitFor();
      // One card per intent.
      expect((await items.allInnerTexts()).filter((text) => text.includes('$24.00 at host.example'))).toHaveLength(1);
      await one.scrollIntoViewIfNeeded();
      if (phone && !(await one.locator('summary', { hasText: 'Always' }).isVisible())) await one.locator('[data-todo-toggle]').first().click();
      await one.locator('summary', { hasText: 'Always' }).click();
      await one.getByRole('menuitem').first().waitFor({ state: 'visible' });
      const menu = await one.getByRole('menuitem').allInnerTexts();
      expect(menu.some((text) => text.startsWith('Money: always allow'))).toBe(true);
      await shoot(page, `org-card-${suffix}`);
      await one.getByRole('menuitem', { name: /Money: always allow/ }).click();
      await expect.poll(async () => tableOf(await tables.get({ kind: 'organization', id: org })).money).toBe('do');
      // Undo, on the organization's table.
      await page.locator('.toast button', { hasText: 'Undo' }).first().click();
      await expect.poll(async () => tableOf(await tables.get({ kind: 'organization', id: org })).money).toBe('ask');
    });
    expect(errors).toEqual([]);
    await context.close();
  }
}, 240_000);
