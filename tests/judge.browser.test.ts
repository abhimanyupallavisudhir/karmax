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
import { removeJudge } from '../src/platform/judge.js';
import { forgetJudgeAsAuthorizer } from '../src/platform/task-authorizer-migration.js';
import type { Project } from '../src/domain/types.js';

/**
 * The project's Authorizer in the Task store (wiki features/avatars § The judge):
 * titled for what it does, with where it decides under it; on the
 * organization home Install asks "Whole organization or a specific project?"
 * first, and its form does too (the project picker only for a project); one
 * click installs it after the Authorizer notice (the risk warning and Install,
 * nothing else), its row then opens it, and its form says what it can do,
 * switches whether it approves requests — all it does — and installs on
 * ⌘/Ctrl+Enter. It never touches the Responder or Review route: Task defaults
 * offer people and agents there, never the Authorizer.
 * `SHOTS=<dir>` writes the store row, the notice, the form and Task defaults.
 */
describe('the Authorizer in the Task store', () => {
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

  const TITLE = 'Approve agent requests on your behalf (risky)';
  const segment = (page: Page, scope: string) => page.locator(`.tf-where-scope [data-scope="${scope}"]`);

  it('is titled for what it does, says where under it, and installs in one click after the Authorizer notice', async () => {
    const { page, errors } = await open('/personal/factory?q=is%3Astore');
    const row = page.locator('.store-row[data-store-task="avatar"]');
    await row.waitFor();
    expect((await row.locator('.task-title').innerText()).replace('ⓘ', '').trim()).toBe(TITLE);
    // Opened from a project, it is that project's: said under its name, not asked.
    expect(await row.locator('.store-where').textContent()).toBe('Factory');
    expect(await row.locator('.store-where').getAttribute('title')).toBe('In Factory, the project you are in');
    expect(await row.locator('[data-store-where]').count()).toBe(0);
    expect(await row.locator('[data-store-run]').textContent()).toBe('Install');
    if (shots) await row.screenshot({ path: path.join(shots, 'store-row.png') });

    // Cancelling the notice takes nothing.
    await row.locator('[data-store-run]').click();
    const notice = page.locator('.avatar-notice');
    await notice.waitFor();
    expect(await notice.textContent()).toMatch(/At your own risk|Authorizers automatically grant/);
    // Just the risk warning and Install: no Responder or Reviewer choices, no way to Task defaults.
    expect(await notice.locator('.avatar-notice-ok').textContent()).toBe('Install');
    expect(await notice.locator('input[type="checkbox"]').count()).toBe(1); // Don't show this again
    expect(await notice.locator('a').count()).toBe(0);
    expect(await notice.textContent()).not.toMatch(/Responder|Reviewer|Task defaults/);
    if (shots) { await page.waitForTimeout(300); await notice.screenshot({ path: path.join(shots, 'install-notice.png') }); }
    await notice.locator('.avatar-notice-cancel').click();
    expect(await judgeOf(factory.id)).toBeUndefined();

    await row.locator('[data-store-run]').click();
    await notice.locator('.avatar-notice-ok').click();
    await expect.poll(async () => row.textContent()).toMatch(/✓ Installed[\s\S]*Open/);
    const avatar = (await judgeOf(factory.id))!;
    expect(avatar.title).toBe(TITLE);
    expect(avatar.params).toMatchObject({ draft: true, judge: { approves: true }, avatar: { callableBy: ['@project'], roles: ['confirm'] } });
    // It names itself the Authorizer in Task defaults (features/task-authorizer) and writes nothing else there.
    expect(await store.getSettings(factory.id, '__common__')).toEqual({ authorizer: [`avatar:${avatar.id}`] });
    if (shots) { await page.waitForTimeout(500); await row.screenshot({ path: path.join(shots, 'store-row-installed.png') }); }
    // Never recommended: an Authorizer is at your own risk.
    await page.goto(`${base}/personal/plant`);
    await page.locator('.store-recs').waitFor();
    expect(await page.locator('.store-recs [data-store-task="avatar"]').count()).toBe(0);
    expect(errors).toEqual([]);
  });

  it('with no CEO project only a project can be meant: the organization is off, with why, and nothing asks', async () => {
    const { page, errors } = await open('/personal?q=is%3Astore');
    const row = page.locator('.store-row[data-store-task="avatar"]');
    await row.waitFor();
    // On the home it asks which project, like every other row.
    expect(await row.locator('[data-store-where]').count()).toBe(0);
    expect(await row.locator('button[data-store-choose]').textContent()).toBe('Install…');
    await page.goto(`${base}/personal/plant/store/avatar`);
    await page.locator('#tf-page:not([aria-busy])').waitFor();
    expect(await segment(page, 'project').getAttribute('aria-checked')).toBe('true');
    expect(await segment(page, 'organization').isDisabled()).toBe(true);
    expect(await segment(page, 'organization').getAttribute('title')).toBe('This organization has no CEO project');
    expect(errors).toEqual([]);
  });

  it('on the organization home Install asks "Whole organization or a specific project?"; the organization is its CEO project’s', async () => {
    const { project: ceo } = await store.ensureOrganizationCoordinatorProject('org_personal');
    const { page, errors } = await open('/personal?q=is%3Astore');
    const row = page.locator('.store-row[data-store-task="avatar"]');
    await row.waitFor();
    // Every other row asks which project; this one asks where first.
    expect(await page.locator('.store-row[data-store-task="tag-tasks"] [data-store-choose]').count()).toBeGreaterThan(0);
    expect(await row.locator('[data-store-choose]').count()).toBe(0);
    expect(await row.locator('.store-where').count()).toBe(0);
    const ask = row.locator('[data-store-where]');
    expect(await ask.textContent()).toBe('Install…');

    // A specific project: then, and only then, which one (never the CEO project).
    await ask.click();
    const where = page.locator('#jw-picker');
    await where.waitFor();
    expect(await where.getAttribute('aria-label')).toBe('Whole organization or a specific project?');
    expect(await where.locator('.tpl-name').allTextContents()).toEqual(['Whole organization', 'A specific project…']);
    if (shots) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(shots, 'store-where.png') }); }
    await where.locator('.opt', { hasText: 'A specific project' }).click();
    const which = page.locator('#pp-picker');
    await which.waitFor();
    expect(await which.locator('.tpl-name').allTextContents()).toEqual(['Factory', 'Plant']);
    await which.locator('.opt', { hasText: 'Plant' }).click();
    await page.locator('.avatar-notice .avatar-notice-ok').click();
    await expect.poll(async () => (await judgeOf(plant.id))?.title).toBe(TITLE);
    expect(String((await judgeOf(plant.id))!.params.prompt)).toMatch(/people of this project/);
    await page.locator('.toast', { hasText: 'Installed in Plant' }).waitFor();
    // The organization's is still to install.
    expect(await judgeOf(ceo.id)).toBeUndefined();

    // Whole organization: its CEO project, Super-administrator across it.
    await row.locator('[data-store-where]').click();
    await page.keyboard.press('1');
    await page.locator('.avatar-notice .avatar-notice-ok').click();
    await expect.poll(async () => row.textContent()).toMatch(/Whole organization[\s\S]*✓ Installed[\s\S]*Open/);
    const avatar = (await judgeOf(ceo.id))!;
    expect(avatar).toMatchObject({ title: TITLE, params: { judge: { approves: true } } });
    expect(String(avatar.params.prompt)).toMatch(/people of this organization/);
    expect(await row.locator('.store-where').getAttribute('title')).toBe('In the CEO project: it decides for the whole organization');
    if (shots) { await page.waitForTimeout(500); await row.screenshot({ path: path.join(shots, 'store-row-organization.png') }); }
    await page.goto(`${base}/personal/ceo/store/avatar`);
    await expect.poll(() => page.url()).toMatch(/\/tasks\//);
    expect(errors).toEqual([]);
  });

  it('its form asks where first: Whole organization moves it to the CEO project, A specific project shows the picker', async () => {
    // Plant's and the organization's were installed above; start over in Plant.
    for (const task of [await judgeOf(plant.id), await judgeOf((await store.organizationCoordinatorProject('org_personal'))!.id)])
      if (task) { await removeJudge(store, task.projectId, task.id); await forgetJudgeAsAuthorizer(store, task); await store.deleteTask(task.id); }
    const { page, errors } = await open('/personal/plant/store/avatar');
    const form = page.locator('#tf-page:not([aria-busy])');
    await form.waitFor();
    expect(await form.locator('.tf-head h2').textContent()).toBe(TITLE);
    // Opened from Plant: a specific project, Plant, preselected; the picker leaves out the CEO project.
    expect(await segment(page, 'project').getAttribute('aria-checked')).toBe('true');
    expect(await segment(page, 'organization').getAttribute('aria-checked')).toBe('false');
    await form.locator('#tf-project').click();
    expect(await form.locator('.project-pick-opt').allTextContents()).toEqual(['Factory', 'Plant']);
    await page.keyboard.press('Escape');
    expect(await form.locator('.tf-judge-can').textContent()).toBe('Everything a Project maintainer can do in this project, with every vault credential');
    if (shots) { await page.waitForTimeout(600); await form.locator('.tf-head').screenshot({ path: path.join(shots, 'store-form-head-project.png') }); }

    // What you switched comes along; the words are the organization's.
    await form.locator('.tf-judge-duties label', { hasText: 'Approves requests' }).locator('input').uncheck();
    await segment(page, 'organization').click();
    await expect.poll(() => page.url()).toMatch(/\/personal\/ceo\/store\/avatar$/);
    const moved = page.locator('#tf-page:not([aria-busy])');
    await moved.locator('.tf-where-scope [data-scope="organization"][aria-checked="true"]').waitFor();
    expect(await moved.locator('#tf-project').count()).toBe(0);
    expect(await moved.locator('.tf-judge-can').textContent()).toBe('Everything a Super-administrator can do in this organization, with every vault credential');
    expect(await moved.locator('.tf-judge-duties label', { hasText: 'Approves requests' }).locator('input').isChecked()).toBe(false);
    expect(await moved.locator('textarea[data-field="prompt"]').inputValue()).toMatch(/people of this organization/);
    if (shots) { await page.waitForTimeout(600); await moved.locator('.tf-head').screenshot({ path: path.join(shots, 'store-form-head-organization.png') }); }
    // And back: a specific project again — the one it came from — with its picker.
    await segment(page, 'project').click();
    await expect.poll(() => page.url()).toMatch(/\/personal\/plant\/store\/avatar$/);
    await page.locator('#tf-page:not([aria-busy]) #tf-project').waitFor();
    expect(errors).toEqual([]);
  });

  it('its form says what it can do and switches whether it approves — nothing else; its one button, Install, is ⌘/Ctrl+Enter, and the store route then opens it', async () => {
    const { page, errors } = await open('/personal/plant/store/avatar');
    const form = page.locator('#tf-page:not([aria-busy])');
    await form.waitFor();
    expect(await form.locator('#tf-avatar').isChecked()).toBe(true);
    const approves = form.locator('.tf-judge-duties label', { hasText: 'Approves requests' }).locator('input');
    expect(await approves.isChecked()).toBe(true);
    // Its one duty: no Answers questions or Reviews work.
    expect(await form.locator('.tf-judge-duties label').allTextContents()).toEqual([expect.stringMatching(/^ ?Approves requests/)]);
    expect(await form.locator('.tf-judge-duties .info-dot').count()).toBe(1);
    // It is forked only to decide requests, so no "Forked as" and no Authorizer forks;
    // who may call it stays (who can get its approvals).
    expect(await form.locator('.tf-avatar-roles').count()).toBe(0);
    expect(await form.locator('#tf-avatar-forks').count()).toBe(0);
    expect(await form.locator('.tf-avatar-callers').count()).toBe(1);
    // Nothing that would run it: its one button installs it.
    expect(await form.locator('.tf-triggers').count()).toBe(0);
    expect(await form.locator('#tf-draft').count()).toBe(0);
    expect(await form.locator('#tf-save-avatar').count()).toBe(0);
    expect(await form.locator('.tf-foot button.primary').count()).toBe(1);
    expect(await form.locator('#tf-queue').textContent()).toMatch(/^Install/);
    expect(await form.locator('#tf-queue').getAttribute('class')).toMatch(/\bprimary\b/);
    expect(await form.locator('#tf-vault-count').textContent()).toMatch(/All|Loading/);
    if (shots) {
      await form.locator('.tf-avatar').scrollIntoViewIfNeeded();
      await page.waitForTimeout(600); // the page's entrance animation
      await page.screenshot({ path: path.join(shots, 'store-form.png') });
      await form.locator('.tf-avatar').screenshot({ path: path.join(shots, 'store-form-avatar.png') });
    }
    // Callable by Everyone: off here (an ordinary project); ticked, the people box goes; unticked, it is back.
    const everyone = form.locator('#tf-avatar-everyone');
    expect(await everyone.isChecked()).toBe(false);
    await everyone.check();
    expect(await form.locator('.tf-avatar-people').isHidden()).toBe(true);
    if (shots) await form.locator('.tf-avatar').screenshot({ path: path.join(shots, 'store-form-everyone.png') });
    await everyone.uncheck();
    expect(await form.locator('.tf-avatar-people').isVisible()).toBe(true);

    await approves.uncheck();
    await form.locator('.tf-avatar-callers').focus();
    await page.keyboard.press('ControlOrMeta+Enter');
    await page.locator('.avatar-notice .avatar-notice-ok').click();
    await expect.poll(() => page.url()).toMatch(/\/personal\/plant\?q=is(:|%3A)store$/);
    const avatar = (await judgeOf(plant.id))!;
    expect(avatar.title).toBe(TITLE);
    expect(avatar.params).toMatchObject({ draft: true, judge: { approves: false } });
    expect(avatar.params.avatar).toEqual({ callableBy: ['@project'], roles: ['confirm'] });
    expect((avatar.params._authorization as any).capabilities).toContain('use-credential:*');
    // Not approving, it does not name itself the Authorizer: Task defaults stay empty.
    expect((await store.getSettings(plant.id, '__common__')) ?? {}).toEqual({});

    // Installing again opens the one it has, whose form switches what it does.
    await page.goto(`${base}/personal/plant/store/avatar`);
    await expect.poll(() => page.url()).toMatch(/\/personal\/plant\/tasks\//);
    const own = page.locator('#tf-page:not([aria-busy])');
    await own.waitFor();
    expect(await own.locator('#tf-queue').textContent()).toMatch(/^Save/);
    expect(await own.locator('#tf-save-avatar').count()).toBe(0);
    // (This gateway has no authorization service, so no level is stored: only its vault shows.)
    expect(await own.locator('.tf-judge-can').textContent()).toMatch(/with every vault credential$/);
    // Saving writes the task, then leaves its form like Back. Wait for that before opening
    // the form again: a reload made before it lands is overtaken by it, onto the project page.
    const formUrl = page.url();
    const save = async () => {
      await page.keyboard.press('ControlOrMeta+Enter');
      await expect.poll(() => page.url()).not.toBe(formUrl);
    };
    await own.locator('.tf-judge-duties label', { hasText: 'Approves requests' }).locator('input').check();
    await save();
    await expect.poll(async () => (await store.getTask(avatar.id))?.params.judge).toEqual({ approves: true });
    // Approving now, it names itself the Authorizer in Task defaults, and nothing else.
    expect(await store.getSettings(plant.id, '__common__')).toEqual({ authorizer: [`avatar:${avatar.id}`] });
    // Switched off again, Task defaults stop naming it.
    const approving = async (on: boolean) => {
      await page.goto(formUrl);
      const box = page.locator('#tf-page:not([aria-busy]) .tf-judge-duties label', { hasText: 'Approves requests' }).locator('input:not([aria-busy])');
      // The form may render once more after it loads, detaching the box mid-click: set it until it holds.
      await expect.poll(async () => {
        await box.setChecked(on, { timeout: 2000 }).catch(() => undefined);
        return box.isChecked({ timeout: 2000 }).catch(() => !on);
      }, { timeout: 15_000 }).toBe(on);
      await page.locator('#tf-page:not([aria-busy]) #tf-queue').focus();
      await save();
    };
    await approving(false);
    await expect.poll(async () => (await store.getTask(avatar.id))?.params.judge).toEqual({ approves: false });
    await expect.poll(async () => (await store.getSettings(plant.id, '__common__')) ?? {}).toEqual({});
    await approving(true);
    await expect.poll(async () => (await store.getSettings(plant.id, '__common__'))?.authorizer).toEqual([`avatar:${avatar.id}`]);
    // Its vault stays every credential through the form.
    expect(((await store.getTask(avatar.id))!.params._authorization as any).capabilities).toContain('use-credential:*');
    expect(errors).toEqual([]);
  });

  it('Task defaults offer people or agents for the Responder and the Review route — never the Authorizer, installed or not', async () => {
    expect(await judgeOf(plant.id)).toBeTruthy();
    const { page, errors } = await open('/personal/plant/settings#project-defaults');
    const responder = page.locator('#task-defaults-project .responder-field').first();
    await responder.waitFor();
    const review = page.locator('#task-defaults-project .confirmer-field').first();
    await review.waitFor();
    for (const field of [responder, review]) expect(await field.textContent()).not.toMatch(/Authorizer/);
    expect(await page.locator('#task-defaults-project').textContent()).not.toMatch(/Install Authorizer|✦ Authorizer|Approver/);
    expect(await page.locator('#task-defaults-project .route-avatar').count()).toBe(0);
    if (shots) {
      await responder.scrollIntoViewIfNeeded();
      await page.waitForTimeout(600);
      const card = page.locator('#task-defaults-project');
      const box = (await responder.boundingBox())!, end = (await review.boundingBox())!;
      const cardBox = (await card.boundingBox())!;
      await page.screenshot({ path: path.join(shots, 'task-defaults.png'),
        clip: { x: cardBox.x, y: Math.max(0, box.y - 40), width: cardBox.width, height: end.y + end.height - box.y + 60 } });
    }
    expect(errors).toEqual([]);
  });
});
