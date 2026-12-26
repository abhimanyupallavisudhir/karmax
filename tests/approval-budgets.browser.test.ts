// Approval budgets in the shipped console (wiki features/approval-budgets): the
// money pill beside every approver — the task list's Authorizers, the task
// form's Authorizer picker and chips, a request card's asked and decided-by
// lines, Settings → People, Profile — coloured by what is left of the last
// top-up, with its history and Top up behind a click. Screens land in
// design/approval-budgets/ when SHOTS=1.
import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn } from './helpers/browser.js';
import { organizationScope } from '../src/platform/authorization.js';
import { BudgetService, MockPaymentProvider } from '../src/autonomy/payments.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { setPersonalAvatar } from '../src/platform/personal-owner.js';
import { policyVersions } from '../src/launch/legal.js';
import { hostedOnboardingKey } from '../src/gateway/hosted-onboarding.js';

let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); }, 60_000);
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'approval-budgets') : '';
const shoot = async (page: Page, name: string, target?: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  if (target) await page.locator(target).first().screenshot({ path: path.join(shots, `${name}.png`) });
  else await page.screenshot({ path: path.join(shots, `${name}.png`) });
};
const PASSWORD = 'correct horse battery staple 42';
const pill = (page: Page, scope: string, principal: string) => page.locator(`${scope} .ab-slot[data-ab="${principal}"] .ab-pill`).first();

it('shows what each approver has left to approve spending, wherever they show', async () => {
  let provider!: MockPaymentProvider;
  const g = await hostedGateway(({ store }) => { provider = new MockPaymentProvider(store); return { payments: provider as any }; });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.97', viewport: { width: 1280, height: 900 } });
  try {
    const { user: ada, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
    const org = organization.id;
    await g.store.setOrganizationPlan(org, 'team');
    const ben = await g.identity.createUser({ name: 'Ben', email: 'ben@example.test', password: PASSWORD });
    await g.store.setOrganizationMembership(org, ben.id, 'admin');
    await g.authorization.grant('system:test', { principalId: `user:${ben.id}`, scopeKey: organizationScope(org), profileId: 'superadmin' });
    await g.store.recordPolicyAcceptance({ userId: ben.id, context: 'signup', versions: policyVersions('signup') });
    await g.store.kvSet(hostedOnboardingKey(ben.id, org), JSON.stringify({ display: 'closed' }));
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${org}/projects`, { name: 'Website' });
    const card = await provider.provisionCard({ scope: 'organization', scopeId: org, label: 'Company', cap: 100_000 });
    await provider.fund(card.id, 100_000);
    const policy = (budget: number) => ({ budget, cardIds: [card.id], currency: 'usd' });
    // Two Authorizers: one with its $10, one with nothing left.
    const authorizer = async (title: string, budget: number) => {
      const task = await g.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: ada.id }, params: { prompt: `You are ${title}.`, draft: true, avatar: { callableBy: ['@project'] },
          paymentPolicy: policy(budget), _authorization: { capabilities: ['payment:write', 'use-card:*'] } } });
      await g.store.numberTask(task.id);
      return (await g.store.getTask(task.id))!;
    };
    const treasurer = await authorizer('Treasurer', 1000);
    const scout = await authorizer('Scout', 0);
    // Ben: $50 set by Ada on 12 Dec, $37.60 of it drawn approving a task's purchase.
    const budget = new BudgetService(g.store, provider);
    await budget.topUp(org, `user:${ben.id}`, 5000, `user:${ada.id}`);
    const buyer = await g.store.createTask({ projectId: project.id, title: 'Buy the domain', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: ada.id }, params: { prompt: 'Buy acme.dev', paymentPolicy: policy(0), _authorization: { capabilities: ['use-card:*'] } } });
    await g.store.numberTask(buyer.id);
    const asked = await budget.request({ projectId: project.id, taskId: buyer.id, organizationId: org, capabilities: ['use-card:*'] },
      { amount: 3760, cardId: card.id, merchant: 'registrar.example', why: 'Register acme.dev' });
    expect((await budget.approve(asked.requestId!, `user:${ben.id}`, false, { approver: `user:${ben.id}` })).status).toBe('granted');
    const row = (await g.store.getApprovalBudget(org, `user:${ben.id}`))!;
    await g.store.putApprovalBudget({ ...row, toppedUpAt: Date.UTC(2026, 11, 12, 12) });

    await step('the task list: each Authorizer with what it has left', async () => {
      await page.goto(`${g.url}/acme/website?q=is:avatar`);
      const green = pill(page, `.task-row[data-draft="${treasurer.id}"]`, `avatar:${treasurer.id}`);
      await green.waitFor();
      expect(await green.innerText()).toBe('$10.00');
      expect(await green.getAttribute('data-tone')).toBe('ok');
      expect(await green.getAttribute('title')).toMatch(/^\$10\.00 of \$10\.00 left to approve spending/);
      const red = pill(page, `.task-row[data-draft="${scout.id}"]`, `avatar:${scout.id}`);
      expect(await red.innerText()).toBe('$0.00');
      expect(await red.getAttribute('data-tone')).toBe('out');
      await shoot(page, 'task-list', '.task-list, #task-list, main');
    });

    await step('the task form: the Authorizer picker and its chip', async () => {
      await page.goto(`${g.url}/acme/website`);
      await page.locator('#expand-task').click();
      const row = page.locator('#tf-body [data-row="authorizer"]');
      await row.waitFor();
      await row.locator('.az-input').click();
      await row.locator('.az-input').fill('Treas');
      const option = page.locator(`.combo-opt[data-v="authorizer:${treasurer.id}"]`);
      await option.waitFor();
      await expect.poll(() => option.locator('.ab-pill').count()).toBe(1);
      await shoot(page, 'form-picker', '#tf-body [data-row="authorizer"]');
      if (shots) await page.screenshot({ path: path.join(shots, 'form-picker-page.png'), clip: await row.boundingBox().then((box) => ({ x: box!.x - 8, y: box!.y - 8, width: Math.min(900, box!.width + 16), height: 320 })) });
      await option.click();
      const chip = row.locator(`.az-chip[data-az="authorizer:${treasurer.id}"]`);
      await chip.waitFor();
      await expect.poll(() => chip.locator('.ab-pill').innerText()).toBe('$10.00');
      await shoot(page, 'form-chip', '#tf-body [data-row="authorizer"]');
    });

    await step('a request card: asked of Ben, and decided by Ben', async () => {
      const task = await g.store.createTask({ projectId: project.id, title: 'Release', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: ada.id }, params: { prompt: 'Release it' } });
      await g.store.numberTask(task.id);
      await g.store.saveView(task.id, { taskId: task.id, title: 'Release', workflow: 'software-dev', stage: 'do', status: 'active',
        messages: [{ id: 'm1', role: 'user', text: 'Release it', ts: Date.now() }], actions: [], state: {}, updatedAt: Date.now() } as any);
      const service = new PermissionRequests(g.store, org);
      await service.request({ taskId: task.id, projectId: project.id, role: 'do', capabilities: ['organization:edit'], audience: [`user:${ben.id}`],
        recipients: [ben.id], reason: 'Rename the organization', requestedBy: `task-agent:${task.id}:do` });
      const decided = await service.request({ taskId: task.id, projectId: project.id, role: 'do', capabilities: ['review:approve'],
        audience: [`user:${ben.id}`], recipients: [ben.id], reason: 'Approve the release', requestedBy: `task-agent:${task.id}:do` });
      await service.resolve(decided.id, { action: 'approve', by: `user:${ben.id}` });
      const num = (await g.store.getTask(task.id))!.num;
      await page.goto(`${g.url}/acme/website/tasks/${num}`);
      const open = page.locator('#approval-history-open');
      await open.waitFor({ state: 'attached' });
      await open.evaluate((button) => (button as unknown as { click(): void }).click());
      const dialog = page.locator('#task-approval-history');
      await expect.poll(() => dialog.locator(`.ab-slot[data-ab="user:${ben.id}"] .ab-pill`).count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
      const amber = dialog.locator(`.ab-slot[data-ab="user:${ben.id}"] .ab-pill`).first();
      expect(await amber.innerText()).toBe('$12.40');
      expect(await amber.getAttribute('data-tone')).toBe('low');
      expect(await amber.getAttribute('title')).toBe('$12.40 of $50.00 left to approve spending · topped up 12 Dec');
      await shoot(page, 'request-cards', '.ah-dialog');
      await page.keyboard.press('Escape');
    });

    await step('Settings → People: each person’s pill; its history and Top up behind a click', async () => {
      await page.goto(`${g.url}/acme/settings#settings-people`);
      const benRow = page.locator(`#org-members [data-org-member="${ben.id}"]`);
      await benRow.waitFor();
      const benPill = benRow.locator('.ab-pill');
      await expect.poll(() => benPill.innerText()).toBe('$12.40');
      // Ada, an Owner, is unlimited: no pill, only a quiet +$ to set herself one (it limits only automatic approvals).
      await expect.poll(() => page.locator(`#org-members [data-org-member="${ada.id}"] .ab-pill`).innerText()).toBe('+$');
      await page.locator('#org-members').scrollIntoViewIfNeeded();
      await shoot(page, 'settings-people', '#org-members');
      await benPill.click();
      const pop = page.locator('.ab-pop');
      await pop.locator('.ab-row').first().waitFor();
      expect(await pop.locator('.ab-row').count()).toBe(2);
      expect(await pop.locator('.ab-row[data-kind="draw"]').innerText()).toMatch(/−\$37\.60/);
      await shoot(page, 'popover', '.ab-pop');
      await pop.locator('.ab-topup-amount').fill('20');
      await pop.locator('.ab-topup button[type="submit"]').click();
      await expect.poll(() => benPill.innerText()).toBe('$32.40');
      expect(await benPill.getAttribute('data-tone')).toBe('ok');
      expect(await benPill.getAttribute('title')).toMatch(/^\$32\.40 of \$32\.40 left to approve spending · topped up /);
      await shoot(page, 'settings-people-topped-up', '#org-members');
    });

    await step('Profile: your own row, and your Authorizer', async () => {
      await setPersonalAvatar(g.store, ada.id, org, treasurer.id);
      await page.goto(`${g.url}/profile#autonomy`);
      const mine = page.locator('#profile-personal [data-personal="avatars"]');
      await expect.poll(() => mine.locator(`.ab-slot[data-ab="avatar:${treasurer.id}"] .ab-pill`).innerText(), { timeout: 10_000 }).toBe('$10.00');
      const auto = page.locator('#profile-personal [data-personal="auto-approve"]');
      await expect.poll(() => auto.locator('.ab-pill').innerText()).toBe('+$');
      await shoot(page, 'profile', '#profile-personal [data-personal="avatars"]');
      // An Owner sets herself a budget: it limits only what is approved automatically.
      await auto.locator('.ab-pill').click();
      await page.locator('.ab-pop .ab-topup-amount').fill('25');
      await page.locator('.ab-pop .ab-topup button[type="submit"]').click();
      await expect.poll(() => auto.locator('.ab-pill').innerText()).toBe('$25.00');
      expect(await auto.locator('.ab-pill').getAttribute('title')).toMatch(/left to approve automatically/);
      await shoot(page, 'profile-auto', '#profile-personal [data-personal="auto-approve"]');
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await g.close();
  }
}, 180_000);
