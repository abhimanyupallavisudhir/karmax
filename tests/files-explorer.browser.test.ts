// tavya in File Explorer, the console's side (wiki features/project-files § Desktop sync (Windows)), in the shipped
// console against a real hosted gateway: window.Capacitor plays the Windows app's preload with a stand-in
// TavyaExplorer (the real one is desktop/src/plugins/explorer.cjs over tavya-files.exe). The same choices as on a Mac
// (tests/files-finder.browser.test.ts), named for File Explorer and a PC: Add to File Explorer mints a token for that
// project's Files and hands it to the app; then Show in File Explorer (with what stops it syncing, if anything) and
// Remove from File Explorer; nothing appears where the app can't sync (Windows before 1809).
// Screens: SHOTS=1 writes design/files/explorer-*.png (not tracked).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway, org: { id: string; slug?: string };
const PASSWORD = 'correct horse battery staple 42';
const shot = async (page: Page, name: string) => {
  if (!process.env.SHOTS) return;
  fs.mkdirSync('design/files', { recursive: true });
  await page.screenshot({ path: path.join('design/files', `${name}.png`) });
};

/** The Windows app's preload as the page sees it, with an in-memory TavyaExplorer. */
function fakeWindowsApp(available: boolean) {
  const w = globalThis as any;
  // Kept across a reload, as the real app keeps them (the page reads them again).
  const domains = new Map<string, any>(JSON.parse(sessionStorage.getItem('explorer-domains') || '[]'));
  const save = () => sessionStorage.setItem('explorer-domains', JSON.stringify([...domains]));
  const calls: Array<[string, any]> = [];
  const explorer = {
    status: async () => (calls.push(['status', null]), available ? { available: true, place: 'File Explorer', domains: [...domains.values()] }
      : { available: false, reason: 'Needs Windows 10 (version 1809) or later.', place: 'File Explorer', domains: [] }),
    add: async (o: any) => { calls.push(['add', o]); domains.set(o.projectId, { projectId: o.projectId, name: o.name, expiresAt: o.expiresAt }); save(); return { added: o.projectId }; },
    // An edit not yet uploaded: moved to a folder of kept edits rather than deleted.
    remove: async (o: any) => { calls.push(['remove', o]); domains.delete(o.projectId); save(); return { removed: o.projectId, kept: 'C:\\Users\\ada\\tavya (kept edits)\\Holiday' }; },
    reveal: async (o: any) => { calls.push(['reveal', o]); return { path: o.path }; },
    show: async (o: any) => { calls.push(['show', o]); return { path: 'C:\\Users\\ada\\tavya\\Holiday' }; },
    problem: (projectId: string, text: string) => { domains.set(projectId, { ...domains.get(projectId), problem: text }); save(); },
    signal: async (o: any) => { calls.push(['signal', o]); return {}; },
    removeAll: async () => { calls.push(['removeAll', null]); domains.clear(); return {}; },
  };
  w.__explorer = { calls, problem: explorer.problem };
  const Plugins = { TavyaExplorer: explorer, TavyaDesktop: { setBadge: async () => {}, show: async () => {}, addListener: async () => ({ remove: async () => {} }) } };
  w.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'electron', isPluginAvailable: (name: string) => name in Plugins, Plugins };
}

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
  org = (await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' })).organization;
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

async function projectPage(available: boolean) {
  const opened = await openConsole(browser, { ip: available ? '192.0.2.93' : '192.0.2.94' });
  await signIn(opened.context, g.url, 'ada@example.test', PASSWORD);
  const project = await consoleRequest(opened.context, g.url, 'POST', `/api/organizations/${org.id}/projects`, { name: available ? 'Holiday' : 'Taxes' });
  await opened.context.addInitScript(fakeWindowsApp, available);
  return { ...opened, project };
}

it('adds a project to File Explorer with a token for its Files, then shows and removes it', async () => {
  const { page, context, errors, step, project } = await projectPage(true);
  try {
    await page.goto(`${g.url}/${org.slug}/${project.slug ?? project.name.toLowerCase()}/files`);
    await page.locator('#files-view').waitFor();
    await step('the view picker offers Add to File Explorer, with what it does in its tooltip', async () => {
      await page.locator('#files-view').click();
      const add = page.locator('.files-view-menu [role="option"]', { hasText: 'Add to File Explorer' });
      await add.waitFor();
      expect(await add.locator('[title]').getAttribute('title')).toMatch(/download when you open them/);
      await shot(page, 'explorer-add');
      await add.click();
    });
    await step('adding mints a token for this project and hands it to the app', async () => {
      await page.locator('.toast', { hasText: 'In File Explorer' }).waitFor();
      const added = (await page.evaluate('window.__explorer.calls') as Array<[string, any]>).filter(([op]) => op === 'add').map(([, o]) => o);
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ projectId: project.id, name: 'Holiday' });
      expect(added[0].token).toMatch(/^tvp_/);
      // A personal token of this project only, a year long, listed where tokens are revoked.
      const grants = await consoleRequest(context, g.url, 'GET', '/api/user/app-grants');
      const grant = grants.grants.find((entry: any) => entry.name === 'File Explorer · Holiday');
      expect(grant).toBeTruthy();
      expect(JSON.stringify(grant)).toContain(project.id);
      expect(added[0].expiresAt).toBeGreaterThan(Date.now() + 360 * 86_400_000);
    });
    await step('what stops it syncing is said beside Show in File Explorer', async () => {
      await page.evaluate(() => (globalThis as any).__explorer.problem((globalThis as any).__explorer.calls.find(([op]: any) => op === 'add')[1].projectId, 'Your organization’s tavya storage is full.'));
      // The status is read again when the picker opens after a while; here, at once (a fresh page).
      await page.reload();
      await page.locator('#files-view').click();
      const show = page.locator('.files-view-menu [role="option"]', { hasText: 'Show in File Explorer' });
      await show.waitFor();
      expect(await show.locator('[title]').first().getAttribute('title')).toMatch(/storage is full/);
      await page.keyboard.press('Escape');
    });
    await step('then: Show in File Explorer and Remove from File Explorer', async () => {
      await page.locator('#files-view').click();
      await page.locator('.files-view-menu [role="option"]', { hasText: 'Show in File Explorer' }).waitFor();
      expect(await page.locator('.files-view-menu [role="option"]', { hasText: 'Add to File Explorer' }).count()).toBe(0);
      await shot(page, 'explorer-added');
      await page.locator('.files-view-menu [role="option"]', { hasText: 'Show in File Explorer' }).click();
      await expect.poll(async () => (await page.evaluate('window.__explorer.calls') as Array<[string, any]>).some(([op]) => op === 'show')).toBe(true);
      await page.locator('#files-view').click();
      const remove = page.locator('.files-view-menu [role="option"]', { hasText: 'Remove from File Explorer' });
      expect(await remove.locator('[title]').getAttribute('title')).toMatch(/Edits not yet in tavya stay on this PC/);
      await remove.click();
    });
    await step('removing keeps edits not yet in tavya, and says where', async () => {
      const toast = page.locator('.toast', { hasText: 'Removed from File Explorer · edits kept on this PC' });
      await toast.waitFor();
      await toast.locator('button', { hasText: 'Show' }).click();
      await expect.poll(async () => (await page.evaluate('window.__explorer.calls') as Array<[string, any]>).filter(([op]) => op === 'reveal').map(([, o]) => o.path))
        .toEqual(['C:\\Users\\ada\\tavya (kept edits)\\Holiday']);
      await page.locator('#files-view').click();
      await page.locator('.files-view-menu [role="option"]', { hasText: 'Add to File Explorer' }).waitFor();
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

it('offers nothing where the app can’t sync (Windows before 1809)', async () => {
  const { page, context, errors, project } = await projectPage(false);
  try {
    await page.goto(`${g.url}/${org.slug}/${project.slug ?? project.name.toLowerCase()}/files`);
    await page.locator('#files-view').click();
    await page.locator('.files-view-menu [role="option"]', { hasText: 'Trash' }).waitFor();
    expect(await page.locator('.files-view-menu').innerText()).not.toMatch(/File Explorer/);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
