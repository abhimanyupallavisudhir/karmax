import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { seedProfiles } from '../src/agent/profiles.js';
import type { Project } from '../src/domain/types.js';

/**
 * The project's Avatār in the Task store (wiki features/avatars § The judge):
 * one click installs it after the Avatār notice, its row then opens it, and
 * its form says what it can do and switches what it does.
 * `SHOTS=<dir>` writes the store row and the form.
 */
describe('the Avatār in the Task store', () => {
  let dir: string, store: Store, factory: Project, plant: Project, browser: Browser, base: string, close: () => Promise<void>;
  const shots = process.env.SHOTS;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-ui-'));
    store = await Store.create(':memory:');
    await seedProfiles(store, 'mock');
    const tokens = new TokenAuthority();
    const worlds = new WorldRegistry();
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const client = { workflow: { getHandle: () => ({ query: async () => [] }), start: async () => ({}) } } as any;
    const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir, broker });
    factory = await store.createProject('Factory');
    plant = await store.createProject('Plant');
    const gateway = await Gateway.create({ store, tokens, worlds, client, api, broker, bus: new KarmaxBus(),
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'judge ui test' } });
    const running = await gateway.listen(await findFreePortFrom(49160));
    base = running.url;
    close = running.close;
    browser = await chromium.launch({ headless: true });
    if (shots) fs.mkdirSync(shots, { recursive: true });
  });
  afterAll(async () => {
    await browser?.close();
    await close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const open = async (route: string): Promise<{ page: Page; errors: string[] }> => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 1000 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}${route}`);
    return { page, errors };
  };
  const judgeOf = async (projectId: string) => (await store.listTasks(projectId)).find((task) => task.params?.template === 'avatar');

  it('installs in one click after the Avatār notice; its row then says Installed and opens it', async () => {
    const { page, errors } = await open('/personal/factory?q=is%3Astore');
    const row = page.locator('.store-row[data-store-task="avatar"]');
    await row.waitFor();
    expect(await row.locator('.task-title').textContent()).toMatch(/Avatār — decides for you/);
    expect(await row.locator('[data-store-run]').textContent()).toBe('Install');
    if (shots) await row.screenshot({ path: path.join(shots, 'store-row.png') });

    // Cancelling the notice takes nothing.
    await row.locator('[data-store-run]').click();
    const notice = page.locator('.avatar-notice');
    await notice.waitFor();
    expect(await notice.textContent()).toMatch(/At your own risk|Avatārs automatically grant/);
    await notice.locator('.avatar-notice-cancel').click();
    expect(await judgeOf(factory.id)).toBeUndefined();

    await row.locator('[data-store-run]').click();
    await notice.locator('.avatar-notice-ok').click();
    await expect.poll(async () => row.textContent()).toMatch(/✓ Installed[\s\S]*Open/);
    const avatar = (await judgeOf(factory.id))!;
    expect(avatar.params).toMatchObject({ draft: true, judge: { approves: true, answers: true, reviews: true }, avatar: { callableBy: ['@project'] } });
    expect((await store.getSettings(factory.id, '__common__'))?.responder).toMatchObject({ resumeFrom: { taskId: avatar.id } });
    if (shots) { await page.waitForTimeout(500); await row.screenshot({ path: path.join(shots, 'store-row-installed.png') }); }
    // Never recommended: an Avatār is at your own risk.
    await page.goto(`${base}/personal/plant`);
    await page.locator('.store-recs').waitFor();
    expect(await page.locator('.store-recs [data-store-task="avatar"]').count()).toBe(0);
    expect(errors).toEqual([]);
  });

  it('on the organization home it is the organization’s: its CEO project’s, never a project to choose', async () => {
    const { project: ceo } = await store.ensureOrganizationCoordinatorProject('org_personal');
    const { page, errors } = await open('/personal?q=is%3Astore');
    const row = page.locator('.store-row[data-store-task="avatar"]');
    await row.waitFor();
    // Every other row asks which project; this one is the organization's.
    expect(await page.locator('.store-row[data-store-task="tag-tasks"] [data-store-choose]').count()).toBeGreaterThan(0);
    expect(await row.locator('[data-store-choose]').count()).toBe(0);
    expect(await row.locator('[data-store-run]').getAttribute('data-store-project')).toBe(ceo.id);
    await row.locator('[data-store-run]').click();
    await page.locator('.avatar-notice .avatar-notice-ok').click();
    await expect.poll(async () => row.textContent()).toMatch(/✓ Installed[\s\S]*Open/);
    const avatar = (await judgeOf(ceo.id))!;
    expect(avatar).toMatchObject({ title: 'Organization Avatār', params: { judge: { approves: true } } });
    expect(String(avatar.params.prompt)).toMatch(/people of this organization/);
    await page.goto(`${base}/personal/ceo/store/avatar`);
    await expect.poll(() => page.url()).toMatch(/\/tasks\//);
    expect(errors).toEqual([]);
  });

  it('its form says what it can do and switches what it does; Install asks first, and the store route then opens it', async () => {
    const { page, errors } = await open('/personal/plant/store/avatar');
    const form = page.locator('#tf-page:not([aria-busy])');
    await form.waitFor();
    expect(await form.locator('.tf-head h2').textContent()).toBe('Avatār — decides for you');
    expect(await form.locator('#tf-avatar').isChecked()).toBe(true);
    expect(await form.locator('.tf-judge-can').textContent()).toBe('Everything a Project maintainer can do in this project, with every vault credential');
    const duty = (name: string) => form.locator('.tf-judge-duties label', { hasText: name }).locator('input');
    for (const name of ['Approves requests', 'Answers questions', 'Reviews work']) expect(await duty(name).isChecked()).toBe(true);
    expect(await form.locator('.tf-judge-duties .info-dot').count()).toBe(3);
    // One set of switches: its duties are its roles, so no "Forked as" and no Avatār forks;
    // who may call it stays (who can get its approvals).
    expect(await form.locator('.tf-avatar-roles').count()).toBe(0);
    expect(await form.locator('#tf-avatar-forks').count()).toBe(0);
    expect(await form.locator('.tf-avatar-callers').count()).toBe(1);
    // Nothing that would run it.
    expect(await form.locator('.tf-triggers').count()).toBe(0);
    expect(await form.locator('#tf-draft').count()).toBe(0);
    expect(await form.locator('#tf-save-avatar').count()).toBe(0);
    expect(await form.locator('#tf-queue').textContent()).toMatch(/^Install/);
    expect(await form.locator('#tf-vault-count').textContent()).toMatch(/All|Loading/);
    if (shots) {
      await form.locator('.tf-avatar').scrollIntoViewIfNeeded();
      await page.waitForTimeout(600); // the page's entrance animation
      await page.screenshot({ path: path.join(shots, 'store-form.png') });
      await form.locator('.tf-avatar').screenshot({ path: path.join(shots, 'store-form-avatar.png') });
    }

    await duty('Reviews work').uncheck();
    await form.locator('#tf-queue').click();
    await page.locator('.avatar-notice .avatar-notice-ok').click();
    await expect.poll(() => page.url()).toMatch(/\/personal\/plant\?q=is(:|%3A)store$/);
    const avatar = (await judgeOf(plant.id))!;
    expect(avatar.params).toMatchObject({ draft: true, judge: { approves: true, answers: true, reviews: false } });
    expect(avatar.params.avatar).toEqual({ callableBy: ['@project'], roles: ['responder', 'confirm'] });
    expect((avatar.params._authorization as any).capabilities).toContain('use-credential:*');
    const routes = (await store.getSettings(plant.id, '__common__')) ?? {};
    expect(routes.responder).toMatchObject({ resumeFrom: { taskId: avatar.id } });
    expect(routes.confirm).toBeUndefined();

    // Installing again opens the one it has, whose form switches what it does.
    await page.goto(`${base}/personal/plant/store/avatar`);
    await expect.poll(() => page.url()).toMatch(/\/personal\/plant\/tasks\//);
    const own = page.locator('#tf-page:not([aria-busy])');
    await own.waitFor();
    expect(await own.locator('#tf-queue').textContent()).toMatch(/^Save/);
    // (This gateway has no authorization service, so no level is stored: only its vault shows.)
    expect(await own.locator('.tf-judge-can').textContent()).toMatch(/with every vault credential$/);
    await own.locator('.tf-judge-duties label', { hasText: 'Answers questions' }).locator('input').uncheck();
    await own.locator('#tf-queue').click();
    await expect.poll(async () => (await store.getTask(avatar.id))?.params.judge).toEqual({ approves: true, answers: false, reviews: false });
    await expect.poll(async () => (await store.getSettings(plant.id, '__common__'))?.responder).toBeUndefined();
    // Its vault stays every credential through the form.
    expect(((await store.getTask(avatar.id))!.params._authorization as any).capabilities).toContain('use-credential:*');
    expect(errors).toEqual([]);
  });
});
