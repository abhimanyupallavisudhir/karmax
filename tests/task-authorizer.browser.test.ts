// A task's Authorizer in the shipped console (wiki features/task-authorizer):
// the chip field in the task form, Task defaults and a started task's
// Parameters (saved at once); "Approve all I hold" in Profile → Personal (one
// toggle, a short red Dangerous, one confirmation) and the organization's
// switch that disables it; a request card's line for the fallback and for an
// automatic approval with Revoke. On a desktop and a phone. Screens land in
// design/task-authorizer/ when SHOTS=1.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn } from './helpers/browser.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { autoApproveKey, autoApproveOrganizationKey } from '../src/domain/task-authorizer.js';
import { recordAutoApproval } from '../src/platform/task-authorizer.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); }, 60_000);
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'task-authorizer') : '';
const shoot = async (page: Page, name: string, target?: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  if (target) await page.locator(target).first().screenshot({ path: path.join(shots, `${name}.png`) });
  else await page.screenshot({ path: path.join(shots, `${name}.png`) });
};
const PASSWORD = 'correct horse battery staple 42';
/** A field's chips as words (without × and ⚡). */
const chips = async (row: import('playwright').Locator) => (await row.locator('.az-chip').allInnerTexts()).map((text) => text.replace(/[×⚡\s]+/g, ' ').trim());

for (const device of [
  { name: 'desktop', viewport: { width: 1280, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
] as const) {
  it(`the Authorizer field, "Approve all I hold" and the request card (${device.name})`, async () => {
    const g = await hostedGateway();
    cleanups.push(() => g.close());
    const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
    const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.81', viewport: device.viewport,
      ...('isMobile' in device ? { isMobile: true, hasTouch: true } : {}) });
    cleanups.push(() => context.close());
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const draft = async () => (await g.store.listTasks(project.id)).find((task) => task.params?.draft && !task.params?.coordinator);

    await step('the task form: Creator by default, more added as chips', async () => {
      await page.goto(`${g.url}/acme/website`);
      await page.locator('#expand-task').click();
      const row = page.locator('#tf-body [data-row="authorizer"]');
      await row.waitFor();
      expect(await chips(row)).toEqual(['Creator']);
      expect(await row.locator('.info-dot').first().getAttribute('title')).toMatch(/Who approves this task’s requests/);
      await row.locator('.az-input').click();
      await row.locator('.az-input').fill('@admins');
      await row.locator('.az-input').press('Enter');
      await expect.poll(() => row.locator('.az-chip').count()).toBe(2);
      expect(await chips(row)).toEqual(['Creator', 'Administrators']);
      await page.locator('#tf-body textarea[data-field="prompt"]').click();
      await page.keyboard.type('Ship the landing page');
      await expect.poll(async () => (await draft())?.params?.authorizer, { timeout: 10_000 }).toEqual(['@creator', '@admins']);
      await shoot(page, `${device.name}-form-row`, '#tf-body [data-row="authorizer"]');
      await shoot(page, `${device.name}-form`);
    });

    await step('Profile → Personal: one toggle, Dangerous, one confirmation', async () => {
      await page.goto(`${g.url}/profile`);
      const toggle = page.locator('#profile-personal input[data-auto-org]');
      await toggle.waitFor({ state: 'attached' });
      const section = page.locator('#profile-personal [data-personal="auto-approve"]');
      expect(await section.locator('.dangerous-mark').innerText()).toBe('Dangerous');
      expect(await toggle.isChecked()).toBe(false);
      // openConsole accepts every dialog; this one is the confirmation.
      let asked = '';
      page.once('dialog', (dialog) => { asked = dialog.message(); });
      await page.locator('#profile-personal [data-personal="auto-approve"] .switch-inline').click();
      await expect.poll(() => g.store.kvGet(autoApproveKey(user.id, organization.id))).toBe('on');
      expect(asked).toMatch(/Approve automatically/);
      await section.scrollIntoViewIfNeeded();
      await shoot(page, `${device.name}-profile-toggle`, '#profile-personal [data-personal="auto-approve"]');
    });

    await step('the organization switch: on by default; off disables the person’s toggle', async () => {
      await page.goto(`${g.url}/acme/settings#settings-people`);
      const toggle = page.locator('#organization-auto-approve-toggle');
      await toggle.waitFor({ state: 'attached' });
      expect(await toggle.isChecked()).toBe(true);
      await page.locator('#organization-auto-approve').evaluate((box) => (box as unknown as { scrollIntoView(o: unknown): void }).scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(300);
      if (await page.locator('#organization-auto-approve').isVisible()) await shoot(page, `${device.name}-organization-switch`, '#organization-auto-approve');
      await toggle.evaluate((input) => (input as unknown as { click(): void }).click());
      await expect.poll(() => g.store.kvGet(autoApproveOrganizationKey(organization.id))).toBe('disabled');
      await page.goto(`${g.url}/profile`);
      const personal = page.locator('#profile-personal input[data-auto-org]');
      await personal.waitFor({ state: 'attached' });
      expect(await personal.isDisabled()).toBe(true);
      expect(await page.locator('#profile-personal [data-personal="auto-approve"] .switch-inline').getAttribute('title')).toMatch(/Turned off for this organization/);
      await shoot(page, `${device.name}-profile-disabled`, '#profile-personal [data-personal="auto-approve"]');
      await g.store.kvDelete(autoApproveOrganizationKey(organization.id));
    });

    await step('a started task: its Authorizer on Parameters, and a request card for each route', async () => {
      const task = await g.store.createTask({ projectId: project.id, title: 'Release', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: user.id }, params: { prompt: 'Release it' } });
      await g.store.numberTask(task.id);
      await g.store.saveView(task.id, { taskId: task.id, title: 'Release', workflow: 'software-dev', stage: 'do', status: 'active',
        messages: [{ id: 'm1', role: 'user', text: 'Release it', ts: Date.now() }], actions: [], state: {}, updatedAt: Date.now() } as any);
      await g.store.claimTaskStart(task.id, { authorizer: ['@creator'] }, 'start');
      const service = new PermissionRequests(g.store, organization.id);
      await service.request({ taskId: task.id, projectId: project.id, role: 'do', capabilities: ['organization:edit'], audience: ['@owners'],
        recipients: [user.id], reason: 'Rename the organization', requestedBy: `task-agent:${task.id}:do`,
        authorizerRoute: { field: ['@creator'], asked: [], fallback: true, unable: [`user:${user.id}`] } });
      const auto = await service.request({ taskId: task.id, projectId: project.id, role: 'do', capabilities: ['review:approve'],
        audience: [`user:${user.id}`], recipients: [user.id], reason: 'Approve the release', requestedBy: `task-agent:${task.id}:do`,
        authorizerRoute: { field: ['@creator'], asked: [`user:${user.id}`] } });
      await service.resolve(auto.id, { action: 'approve', by: `user:${user.id}` });
      await service.markAuto(auto.id, { userId: user.id, at: Date.now() });
      await recordAutoApproval(g.store, { kind: 'permission', requestId: auto.id, taskId: task.id, projectId: project.id, organizationId: organization.id,
        userId: user.id, at: Date.now(), what: 'approve reviews' });
      const num = (await g.store.getTask(task.id))!.num;

      await page.goto(`${g.url}/acme/website/tasks/${num}/parameters`);
      const row = page.locator('#tp-params [data-row="authorizer"]');
      await row.waitFor();
      expect(await chips(row)).toEqual(['Creator']);
      // Its own chip says it approves automatically (Ada opted in above).
      expect(await row.locator('.az-auto').count()).toBe(1);
      await row.locator('.az-input').click();
      await row.locator('.az-input').fill('@owners');
      await row.locator('.az-input').press('Enter');
      await expect.poll(async () => (await g.store.getTask(task.id))?.params?.authorizer).toEqual(['@creator', '@owners']);
      // Now the task's own: no source mark.
      await expect.poll(() => row.locator('.pf-src').count()).toBe(0);
      await row.scrollIntoViewIfNeeded();
      await shoot(page, `${device.name}-parameters-row`, '#tp-params [data-row="authorizer"]');

      // The request cards (the task's Requests): the pending card's "Decided by" line, whose ⓘ says the
      // Authorizer fell back to everyone who can; the history's automatic approval with Revoke.
      await page.goto(`${g.url}/acme/website/tasks/${num}`);
      const open = page.locator('#approval-history-open');
      await open.waitFor({ state: 'attached' });
      await open.evaluate((button) => (button as unknown as { click(): void }).click());
      const dialog = page.locator('#task-approval-history');
      await expect.poll(() => dialog.innerText(), { timeout: 10_000 }).toMatch(/Approved automatically for Ada/);
      const decider = dialog.locator('.approval-request .request-decider');
      expect(await decider.innerText()).toMatch(/^Decided by: /);
      expect(await decider.locator('.info-dot').getAttribute('title')).toMatch(/Its Authorizer can’t grant it, so everyone who can was asked\./);
      expect(await dialog.innerText()).not.toMatch(/asked everyone who can/);
      await shoot(page, `${device.name}-request-cards`, '.ah-dialog');
      await dialog.locator('[data-aa-revoke]').click();
      await expect.poll(async () => (await service.requests({ taskId: task.id })).find((request) => request.id === auto.id)?.status).toBe('revoked');
    });
    expect(errors).toEqual([]);
  }, 120_000);
}
