import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { fakeOfflineApp } from './helpers/offline-app.js';

// Camera backup's setting in the phone apps' Files (wiki features/project-files
// § Camera backup), in the shipped console against a real gateway, with the
// app's TavyaCameraBackup plugin played by a stand-in that records what the
// console asks and emits the statuses a test gives it. A row in the view
// picker (This device) opens a small dialog: the switch, the project (only
// those whose top level takes files), Wi-Fi only, Videos, the first run's
// question, and the status line with its tooltip and action.
// Screens: SHOTS=1 writes design/camera-backup/*.png (not tracked).

declare const window: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'camera-backup') : '';
const shoot = async (page: Page, name: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
};

/** The app's camera backup plugin (runs in the page). */
function fakeCameraBackup() {
  const w = window as any;
  const saved = JSON.parse(localStorage.getItem('fake-camera') || 'null');
  const state = saved || { enabled: false, projectId: null, projectName: null, organizationId: null, owner: null, wifiOnly: true, videos: true,
    since: 0, cameraOnly: true, folders: true, access: 'undetermined', running: false, status: { state: 'off', done: 0, total: 0, skipped: 0, reason: null, detail: null, at: 0, next: 0 } };
  const listeners: Array<(state: any) => void> = [];
  const keep = () => localStorage.setItem('fake-camera', JSON.stringify(state));
  const copy = () => JSON.parse(JSON.stringify(state));
  w.__camera = { calls: [] as any[], state,
    emit(status: any) { Object.assign(state.status, status); keep(); for (const l of listeners) l(copy()); } };
  const call = (name: string, args?: any) => w.__camera.calls.push(args === undefined ? [name] : [name, args]);
  w.Capacitor.Plugins.TavyaCameraBackup = {
    async state(options?: any) { call('state', options); return { ...copy(), ...(options?.count && state.access !== 'denied' ? { photos: 1204 } : {}) }; },
    async configure(changes: any) {
      call('configure', changes);
      Object.assign(state, changes);
      if (changes.enabled) Object.assign(state.status, { state: 'uploading', done: 0, total: 3, at: Date.now() });
      if (changes.enabled === false) Object.assign(state.status, { state: 'off', done: 0, total: 0 });
      keep();
      return copy();
    },
    async requestAccess() { call('requestAccess'); state.access = 'granted'; keep(); return { ...copy(), photos: 1204 }; },
    async chooseMore() { call('chooseMore'); return copy(); },
    async runNow() { call('runNow'); return copy(); },
    async reset() { call('reset'); Object.assign(state, { enabled: false, projectId: null, owner: null, status: { state: 'off', done: 0, total: 0 } }); keep(); return copy(); },
    async openSettings() { call('openSettings'); },
    addListener(event: string, fn: (state: any) => void) { if (event === 'state') listeners.push(fn); return { remove() {} }; },
  };
}

async function setup() {
  const f = await projectFilesFixture(cleanups);
  // A second repository: the project's top level holds files of its own (camera backup goes there).
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-backup-ui-'));
  cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
  sh(work, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'index.md'), '# Docs\n');
  sh(work, 'add', '-A');
  sh(work, 'commit', '-qm', 'docs');
  sh(path.join(f.remotes, f.owner), 'clone', '-q', '--bare', work, 'docs.git');
  const docs = await f.store.upsertRepository({ organizationId: f.project.organizationId!, provider: 'github', providerId: '3', owner: f.owner,
    name: 'docs', sshUrl: `git@github.com:${f.owner}/docs.git`, defaultBranch: 'main', private: true });
  await f.store.attachProjectRepository({ projectId: f.project.id, repositoryId: docs.id });
  // A project whose top level is its one repository: nothing to back up into.
  const code = await f.store.createProject('Code Only');
  await f.store.attachProjectRepository({ projectId: code.id, repositoryId: docs.id });
  // A second project that takes files at its top level (no repository at all).
  const photos = await f.store.createProject('Family Photos');
  return { ...f, code, photos };
}

it('a Camera backup row in Files turns backup on for a project the person can add files to, and shows what it is doing', async () => {
  const f = await setup();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  cleanups.push(() => context.close());
  await context.addInitScript(fakeOfflineApp);
  await context.addInitScript(fakeCameraBackup);
  const calls = () => page.evaluate(() => window.__camera.calls);
  const dialog = page.locator('#camera-backup');

  await step('the view picker has it under This device, saying it is off', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files`);
    await page.locator('#files-view').waitFor();
    await page.locator('#files-view').click();
    const row = page.locator('.files-view-menu [role="option"]', { hasText: 'Camera backup' });
    await row.waitFor();
    expect(await row.locator('.files-view-note').innerText()).toBe('Off');
    await shoot(page, 'picker');
    await row.click();
    await dialog.waitFor();
    expect(await dialog.locator('h2').innerText()).toBe('Camera backup');
    expect(await dialog.locator('.camera-options').isHidden()).toBe(true);
    expect(await dialog.locator('[data-camera-line]').innerText()).toBe('Off');
    await shoot(page, 'off');
  });

  await step('only projects whose top level takes files are offered, the one Files shows chosen', async () => {
    const options = dialog.locator('[data-camera="project"] option');
    await expect.poll(async () => (await options.allInnerTexts()).sort()).toEqual(['Family Photos', 'Site Builder']);
    expect(await dialog.locator('[data-camera="project"] option:checked').innerText()).toBe('Site Builder');
  });

  await step('on: photo access, then "the photos already here, or only new?"; then it backs up', async () => {
    await dialog.locator('[data-camera="enabled"]').click();
    const first = dialog.locator('.camera-first');
    await first.waitFor();
    expect(await first.locator('p').innerText()).toBe('Back up the 1,204 photos already here?');
    await shoot(page, 'first-run');
    const before = Date.now();
    await first.locator('[data-new]').click();
    await expect.poll(async () => (await calls()).some(([name]: [string]) => name === 'configure')).toBe(true);
    const configure = (await calls()).find(([name]: [string]) => name === 'configure')[1];
    expect(configure).toMatchObject({ enabled: true, projectId: f.project.id, projectName: 'Site Builder', organizationId: f.project.organizationId });
    expect(configure.since).toBeGreaterThanOrEqual(before);
    // Who turned it on (null in this console without accounts): another person signing in on this phone turns it off.
    expect(configure).toHaveProperty('owner');
    expect((await calls()).map(([name]: [string]) => name)).toContain('requestAccess');
    expect(await dialog.locator('.camera-options').isVisible()).toBe(true);
    expect(await dialog.locator('[data-camera-line]').innerText()).toBe('Backing up 0 of 3');
    await page.evaluate(() => window.__camera.emit({ state: 'uploading', done: 34, total: 1204 }));
    await expect.poll(() => dialog.locator('[data-camera-line]').innerText()).toBe('Backing up 34 of 1,204');
    await shoot(page, 'uploading');
    await page.evaluate(() => window.__camera.emit({ state: 'done', done: 1204, total: 1204, at: Date.now() }));
    await expect.poll(() => dialog.locator('[data-camera-line]').innerText()).toBe('Up to date');
  });

  await step('Wi-Fi only, Videos and (on Android) Camera only are switches, remembered by the app', async () => {
    expect(await dialog.locator('[data-camera="wifiOnly"]').isChecked()).toBe(true);
    expect(await dialog.locator('[data-camera="cameraOnly"]').isChecked()).toBe(true);
    await dialog.locator('[data-camera="wifiOnly"]').click();
    await dialog.locator('[data-camera="videos"]').click();
    await dialog.locator('[data-camera="cameraOnly"]').click();
    const changes = (await calls()).filter(([name]: [string]) => name === 'configure').map(([, args]: [string, any]) => args);
    expect(changes).toContainEqual({ wifiOnly: false });
    expect(changes).toContainEqual({ videos: false });
    expect(changes).toContainEqual({ cameraOnly: false });
  });

  await step('a full storage: the reason, the detail in its tooltip, and Try now', async () => {
    await page.evaluate(() => window.__camera.emit({ state: 'stopped', reason: 'storage-full', next: Date.now() + 900_000,
      detail: 'Not enough storage: the organization’s storage quota is used up.' }));
    await expect.poll(() => dialog.locator('[data-camera-line]').innerText()).toBe('Storage full');
    const tip = await dialog.locator('.camera-status .info-dot').getAttribute('title');
    expect(tip).toMatch(/^Your organization’s storage is full\. Backup goes on by itself once there is room\. Looks again at /);
    await shoot(page, 'storage-full');
    await dialog.locator('[data-camera-action]', { hasText: 'Try now' }).click();
    await expect.poll(async () => (await calls()).some(([name]: [string]) => name === 'runNow')).toBe(true);
    await page.evaluate(() => window.__camera.emit({ state: 'stopped', reason: 'signed-out', next: 0, detail: null }));
    await expect.poll(() => dialog.locator('[data-camera-line]').innerText()).toBe('Signed out');
    expect(await dialog.locator('[data-camera-action]').isHidden()).toBe(true);
  });

  await step('the picker row says the same; Done closes', async () => {
    await dialog.locator('[data-close]').click();
    await page.locator('#files-view').click();
    await expect.poll(() => page.locator('.files-view-menu [data-camera-note]').innerText()).toBe('Signed out');
    await page.keyboard.press('Escape');
  });

  expect(errors).toEqual([]);
}, 120_000);

it('from a project whose top level takes no files, it asks which project instead of picking the first', async () => {
  const f = await setup();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  cleanups.push(() => context.close());
  await context.addInitScript(fakeOfflineApp);
  await context.addInitScript(fakeCameraBackup);
  const calls = () => page.evaluate(() => window.__camera.calls);
  const dialog = page.locator('#camera-backup');

  await step('nothing is chosen for the person', async () => {
    await page.goto(`${f.server.url}/personal/code-only/files`);
    await page.locator('#files-view').waitFor();
    await page.locator('#files-view').click();
    await page.locator('.files-view-menu [role="option"]', { hasText: 'Camera backup' }).click();
    await dialog.waitFor();
    await expect.poll(() => dialog.locator('[data-camera="project"] option:checked').innerText()).toBe('Choose a project');
    await dialog.locator('[data-camera="enabled"]').click();
    await page.locator('.toast', { hasText: 'Choose a project first.' }).waitFor();
    expect((await calls()).map(([name]: [string]) => name)).not.toContain('configure');
    expect(await dialog.locator('[data-camera="enabled"]').isChecked()).toBe(false);
  });

  await step('the project chosen is the one backed up into', async () => {
    await dialog.locator('[data-camera="project"]').selectOption({ label: 'Family Photos' });
    await dialog.locator('[data-camera="enabled"]').click();
    await dialog.locator('.camera-first [data-all]').click();
    await expect.poll(async () => (await calls()).find(([name]: [string]) => name === 'configure')?.[1]).toMatchObject({ enabled: true, projectId: f.photos.id, projectName: 'Family Photos', since: 0 });
  });

  expect(errors).toEqual([]);
}, 120_000);
