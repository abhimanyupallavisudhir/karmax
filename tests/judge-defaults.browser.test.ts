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
 * The store Avatār as the project's Responder and Reviewer (wiki
 * features/avatars § Task defaults): its install notice asks, in Task-defaults
 * words, whether it is the default Responder and Reviewer for future tasks —
 * the same switches as its form's — and Settings → Task defaults offers it as
 * a one-click choice for both, or "Install Avatār…" when there is none.
 * Switching back restores the route exactly. `SHOTS=<dir>` writes the screens.
 */
describe('the Avatār as Responder and Reviewer', () => {
  let dir: string, store: Store, factory: Project, plant: Project, mill: Project, browser: Browser, base: string, close: () => Promise<void>;
  const shots = process.env.SHOTS;
  const leads = { kind: 'human', audience: ['@maintainers'] };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-defaults-ui-'));
    store = await Store.create(':memory:');
    await seedProfiles(store, 'mock');
    const tokens = new TokenAuthority();
    const worlds = new WorldRegistry();
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const client = { workflow: { getHandle: () => ({ query: async () => [] }), start: async () => ({}) } } as any;
    const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir, broker });
    factory = await store.createProject('Factory');
    plant = await store.createProject('Plant');
    mill = await store.createProject('Mill');
    await store.createProject('Yard');
    // Someone set Factory's Responder: the Avatār replaces it, and switching off restores it.
    await store.setSettings(factory.id, '__common__', { responder: leads });
    const gateway = await Gateway.create({ store, tokens, worlds, client, api, broker, bus: new KarmaxBus(),
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'judge defaults ui test' } });
    const running = await gateway.listen(await findFreePortFrom(49260));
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
  const common = async (projectId: string) => (await store.getSettings(projectId, '__common__')) ?? {};
  const forks = (taskId: string) => expect.objectContaining({ kind: 'agent', resumeFrom: expect.objectContaining({ taskId }) });
  const duty = (page: Page, name: string) => page.locator(`.avatar-notice-duties input[data-duty="${name}"]`);
  const tipOf = async (page: Page, name: string) => duty(page, name).locator('xpath=..').locator('.info-dot').getAttribute('title');
  const responder = (page: Page) => page.locator('#review-route-project .responder-field[data-responder="responder"]');
  const reviewer = (page: Page) => page.locator('#review-route-project .confirmer-field[data-confirmer="confirm"]');
  const saveDefaults = async (page: Page) => {
    await page.locator('#task-defaults-project [data-save-task-defaults]').click();
    await page.locator('#task-defaults-project .save-state[data-state="saved"], #task-defaults-project [data-save-task-defaults].flash')
      .first().waitFor({ state: 'attached' }).catch(() => undefined);
  };

  it('installing from the store asks whether it is the default Responder and Reviewer; unticking one leaves that route alone', async () => {
    const { page, errors } = await open('/personal/factory?q=is%3Astore');
    const row = page.locator('.store-row[data-store-task="avatar"]');
    await row.waitFor();
    await row.locator('[data-store-run]').click();
    const notice = page.locator('.avatar-notice');
    await notice.waitFor();
    expect(await notice.locator('.avatar-notice-ok').textContent()).toBe('Install');
    expect(await duty(page, 'answers').isChecked()).toBe(true);
    expect(await duty(page, 'reviews').isChecked()).toBe(true);
    expect(await notice.locator('.avatar-notice-duties').innerText()).toMatch(/Default Responder for future tasks[\s\S]*Default Reviewer for future tasks[\s\S]*Change anytime in Settings → Task defaults/);
    // The link opens the right card.
    expect(await notice.locator('.avatar-notice-where a').getAttribute('href')).toBe('/personal/factory/settings#project-defaults');
    // What it replaces is said where it matters, in the tooltip; the built-in "task creator" is nobody's choice.
    await expect.poll(() => tipOf(page, 'answers')).toBe('Agents’ questions in Factory go to it. Replaces Project maintainers; switching it off restores it.');
    expect(await tipOf(page, 'reviews')).toBe('It reviews Factory’s work before it lands.');
    if (shots) await notice.screenshot({ path: path.join(shots, 'install-notice.png') });

    await duty(page, 'reviews').uncheck();
    await notice.locator('.avatar-notice-ok').click();
    await expect.poll(async () => row.textContent()).toMatch(/✓ Installed/);
    const avatar = (await judgeOf(factory.id))!;
    expect(avatar.params.judge).toEqual({ approves: true, answers: true, reviews: false });
    expect((await common(factory.id)).responder).toEqual(forks(avatar.id));
    expect((await common(factory.id)).confirm).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('Task defaults offer it in one click for each route, and switching back restores the route exactly', async () => {
    const avatar = (await judgeOf(factory.id))!;
    const { page, errors } = await open('/personal/factory/settings#project-defaults');
    await responder(page).locator('[data-route-avatar]').waitFor();
    // The Responder is the Avatār: chosen, with which one it is.
    expect(await responder(page).locator('[data-route-avatar]').getAttribute('aria-pressed')).toBe('true');
    expect(await responder(page).locator('.route-kind [data-route-kind="human"]').getAttribute('aria-pressed')).toBe('false');
    expect(await responder(page).locator('.route-row > .route-avatar').innerText()).toBe('✦ Factory');
    expect(await responder(page).locator('.rf-human').isHidden()).toBe(true);
    // The Reviewer is not: its steps, and the Avatār beside "+ Add step".
    const choose = reviewer(page).locator('[data-route-avatar]');
    expect(await choose.textContent()).toBe('✦ Avatār');
    expect(await choose.getAttribute('title')).toMatch(/^This project’s Avatār (\(#\d+\) )?reviews work before it lands/);

    await choose.click();
    expect(await reviewer(page).locator('.route-avatar-layer').isVisible()).toBe(true);
    expect(await reviewer(page).locator('.cf-layers').isHidden()).toBe(true);
    expect(await page.locator('#task-defaults-project .save-state').textContent()).toBe('Unsaved changes');
    if (shots) await page.locator('#review-route-project').screenshot({ path: path.join(shots, 'task-defaults-avatar.png') });
    // Nothing happens until saved, like every other field of the card.
    expect((await judgeOf(factory.id))!.params.judge).toMatchObject({ reviews: false });
    await saveDefaults(page);
    await expect.poll(async () => (await judgeOf(factory.id))!.params.judge).toEqual({ approves: true, answers: true, reviews: true });
    expect((await common(factory.id)).confirm).toEqual({ layers: [forks(avatar.id)] });
    expect((await common(factory.id)).responder).toEqual(forks(avatar.id));

    // Human again for the Responder, ✕ for the Reviewer: the routes before come back, shown and stored.
    await responder(page).locator('.route-kind [data-route-kind="human"]').click();
    expect(await responder(page).locator('.rf-audience').inputValue()).toBe('@maintainers');
    await reviewer(page).locator('.cf-avatar-off').click();
    expect(await reviewer(page).locator('.cf-layers').isVisible()).toBe(true);
    await saveDefaults(page);
    await expect.poll(async () => (await judgeOf(factory.id))!.params.judge).toEqual({ approves: true, answers: false, reviews: false });
    await expect.poll(() => common(factory.id)).toEqual({ responder: leads });

    // After a reload it reads as saved: the Avatār is a choice, not chosen.
    await page.reload();
    await responder(page).locator('[data-route-avatar]').waitFor();
    expect(await responder(page).locator('[data-route-avatar]').getAttribute('aria-pressed')).toBe('false');
    expect(await responder(page).locator('.route-kind [data-route-kind="human"]').getAttribute('aria-pressed')).toBe('true');
    if (shots) await page.locator('#review-route-project').screenshot({ path: path.join(shots, 'task-defaults-choice.png') });
    expect(errors).toEqual([]);
  });

  it('with none installed the choice reads "Install Avatār…" and installs it with that duty only', async () => {
    const { page, errors } = await open('/personal/plant/settings#project-defaults');
    const install = responder(page).locator('[data-route-avatar]');
    await install.waitFor();
    expect(await install.textContent()).toBe('Install Avatār…');
    expect(await reviewer(page).locator('[data-route-avatar]').textContent()).toBe('Install Avatār…');
    expect(await install.getAttribute('title')).toMatch(/^Install the Task store’s Avatār for this project: it answers agents’ questions/);
    if (shots) {
      await page.locator('#review-route-project').screenshot({ path: path.join(shots, 'task-defaults-install.png') });
      const phone = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 900 } })).newPage();
      await phone.goto(`${base}/personal/plant/settings#project-defaults`);
      await phone.locator('#review-route-project [data-route-avatar]').first().waitFor();
      await phone.locator('#review-route-project').screenshot({ path: path.join(shots, 'task-defaults-install-phone.png') });
      await phone.context().close();
    }
    await install.click();
    const notice = page.locator('.avatar-notice');
    await notice.waitFor();
    // The duty it was chosen for, preselected; no link to where it already is.
    expect(await duty(page, 'answers').isChecked()).toBe(true);
    expect(await duty(page, 'reviews').isChecked()).toBe(false);
    expect(await notice.locator('.avatar-notice-where').count()).toBe(0);
    if (shots) await notice.screenshot({ path: path.join(shots, 'task-defaults-install-notice.png') });
    await notice.locator('.avatar-notice-ok').click();
    await expect.poll(async () => (await judgeOf(plant.id))?.params.judge).toEqual({ approves: true, answers: true, reviews: false });
    const avatar = (await judgeOf(plant.id))!;
    expect((await common(plant.id)).responder).toEqual(forks(avatar.id));
    // The field now shows it chosen.
    await expect.poll(() => responder(page).locator('[data-route-avatar]').getAttribute('aria-pressed')).toBe('true');
    expect(await reviewer(page).locator('[data-route-avatar]').textContent()).toBe('✦ Avatār');
    expect(errors).toEqual([]);
  });

  it('in the CEO project it is the whole organization’s, and says so', async () => {
    const { project: ceo } = await store.ensureOrganizationCoordinatorProject('org_personal');
    expect(ceo.name).toBe('CEO');
    const { page, errors } = await open('/personal/ceo/settings#project-defaults');
    const install = reviewer(page).locator('[data-route-avatar]');
    await install.waitFor();
    expect(await install.getAttribute('title')).toMatch(/^Install the Task store’s Avatār for the whole organization: it reviews work/);
    await install.click();
    const notice = page.locator('.avatar-notice');
    await notice.waitFor();
    expect(await duty(page, 'answers').isChecked()).toBe(false);
    expect(await duty(page, 'reviews').isChecked()).toBe(true);
    await notice.locator('.avatar-notice-ok').click();
    await expect.poll(async () => (await judgeOf(ceo.id))?.params.judge).toEqual({ approves: true, answers: false, reviews: true });
    expect(String((await judgeOf(ceo.id))!.params.prompt)).toMatch(/people of this organization/);
    await expect.poll(() => reviewer(page).locator('.route-avatar-layer .route-avatar').innerText().catch(() => '')).toBe('✦ Avatār · Whole organization');
    expect(await reviewer(page).locator('.route-avatar-layer').isVisible()).toBe(true);
    // Another project is told the organization's is there, and offered its own. (This gateway has no
    // authorization service, so the install's organization-wide grant is written as the real one is.)
    const installed = (await judgeOf(ceo.id))!;
    await store.patchTaskParams(installed.id, { _authorization: { ...(installed.params._authorization as object), level: 'superadmin', scope: 'organization' } });
    await page.goto(`${base}/personal/yard/settings#project-defaults`);
    await responder(page).locator('[data-route-avatar]').waitFor();
    expect(await responder(page).locator('[data-route-avatar]').getAttribute('title')).toMatch(/The organization’s decides requests here, but answers and reviews only in its CEO project\.$/);
    expect(errors).toEqual([]);
  });

  it('its form’s notice mirrors the form’s switches: unticking there switches the duty off before it installs', async () => {
    const { page, errors } = await open('/personal/mill/store/avatar');
    await page.locator('#tf-page:not([aria-busy])').waitFor();
    const answers = page.locator('.tf-judge-duties input[value="answers"]');
    const reviews = page.locator('.tf-judge-duties input[value="reviews"]');
    await reviews.uncheck();
    await page.locator('#tf-queue').click();
    const notice = page.locator('.avatar-notice');
    await notice.waitFor();
    expect(await duty(page, 'answers').isChecked()).toBe(true);
    expect(await duty(page, 'reviews').isChecked()).toBe(false);
    await duty(page, 'answers').uncheck();
    await notice.locator('.avatar-notice-ok').click();
    await expect.poll(async () => (await judgeOf(mill.id))?.params.judge).toEqual({ approves: true, answers: false, reviews: false });
    expect(await answers.isChecked().catch(() => false)).toBe(false);
    expect(await common(mill.id)).toEqual({});
    expect(errors).toEqual([]);
  });

  it('after "Don’t show this again" the store install still asks about its routes, without the warning', async () => {
    const { page, errors } = await open('/personal/yard?q=is%3Astore');
    await page.evaluate(() => localStorage.setItem('tavya.avatarNoticeDismissed', '1'));
    const row = page.locator('.store-row[data-store-task="avatar"]');
    await row.waitFor();
    await row.locator('[data-store-run]').click();
    const notice = page.locator('.avatar-notice');
    await notice.waitFor();
    expect(await notice.locator('p').count()).toBe(0);
    expect(await notice.locator('.avatar-notice-dismiss').count()).toBe(0);
    expect(await duty(page, 'answers').isChecked()).toBe(true);
    await notice.locator('.avatar-notice-cancel').click();
    expect(errors).toEqual([]);
  });
});
