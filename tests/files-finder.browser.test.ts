// tavya in Finder, the console's side (wiki features/project-files § Desktop sync (macOS)), in the shipped
// console against a real hosted gateway: window.Capacitor plays the Mac app's preload with a stand-in
// TavyaFinder (the real one is desktop/src/plugins/finder.cjs over the File Provider extension). A project's
// view picker offers Add to Finder; adding mints a token for that project's Files and hands it to the app;
// then Show in Finder and Remove from Finder; nothing appears where the app can't sync.
// Screens: SHOTS=1 writes design/files/finder-*.png (not tracked).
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

/** The Mac app's preload as the page sees it, with an in-memory TavyaFinder. */
function fakeMacApp(available: boolean) {
  const w = globalThis as any;
  const domains = new Map<string, any>();
  const calls: Array<[string, any]> = [];
  const finder = {
    status: async () => (calls.push(['status', null]), available ? { available: true, domains: [...domains.values()] } : { available: false, reason: 'This build of the app isn’t signed for Finder.', domains: [] }),
    add: async (o: any) => { calls.push(['add', o]); domains.set(o.projectId, { projectId: o.projectId, name: o.name, expiresAt: o.expiresAt }); return { added: o.projectId }; },
    // An edit not yet uploaded: macOS moved it to a folder of kept edits rather than deleting it.
    remove: async (o: any) => { calls.push(['remove', o]); domains.delete(o.projectId); return { removed: o.projectId, kept: '/Users/ada/Library/Application Support/FileProvider/Preserved/Holiday' }; },
    reveal: async (o: any) => { calls.push(['reveal', o]); return { path: o.path }; },
    show: async (o: any) => { calls.push(['show', o]); return { path: '/Users/ada/Library/CloudStorage/tavya' }; },
    signal: async (o: any) => { calls.push(['signal', o]); return {}; },
    removeAll: async () => { calls.push(['removeAll', null]); domains.clear(); return {}; },
  };
  w.__finder = { calls };
  const Plugins = { TavyaFinder: finder, TavyaDesktop: { setBadge: async () => {}, show: async () => {}, addListener: async () => ({ remove: async () => {} }) } };
  w.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'electron', isPluginAvailable: (name: string) => name in Plugins, Plugins };
}

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
  org = (await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' })).organization;
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

async function projectPage(available: boolean) {
  const opened = await openConsole(browser, { ip: available ? '192.0.2.91' : '192.0.2.92' });
  await signIn(opened.context, g.url, 'ada@example.test', PASSWORD);
  const project = await consoleRequest(opened.context, g.url, 'POST', `/api/organizations/${org.id}/projects`, { name: available ? 'Holiday' : 'Taxes' });
  await opened.context.addInitScript(fakeMacApp, available);
  return { ...opened, project };
}

it('adds a project to Finder with a token for its Files, then shows and removes it', async () => {
  const { page, context, errors, step, project } = await projectPage(true);
  try {
    await page.goto(`${g.url}/${org.slug}/${project.slug ?? project.name.toLowerCase()}/files`);
    await page.locator('#files-view').waitFor();
    await step('the view picker offers Add to Finder, with what it does in its tooltip', async () => {
      await page.locator('#files-view').click();
      const add = page.locator('.files-view-menu [role="option"]', { hasText: 'Add to Finder' });
      await add.waitFor();
      expect(await add.locator('[title]').getAttribute('title')).toMatch(/download when you open them/);
      await shot(page, 'finder-add');
      await add.click();
    });
    await step('adding mints a token for this project and hands it to the app', async () => {
      await page.locator('.toast', { hasText: 'In Finder' }).waitFor();
      const added = (await page.evaluate('window.__finder.calls') as Array<[string, any]>).filter(([op]) => op === 'add').map(([, o]) => o);
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ projectId: project.id, name: 'Holiday' });
      expect(added[0].token).toMatch(/^tvp_/);
      // A personal token of this project only, a year long, listed where tokens are revoked.
      const grants = await consoleRequest(context, g.url, 'GET', '/api/user/app-grants');
      const grant = grants.grants.find((entry: any) => entry.name === 'Finder · Holiday');
      expect(grant).toBeTruthy();
      expect(JSON.stringify(grant)).toContain(project.id);
      expect(added[0].expiresAt).toBeGreaterThan(Date.now() + 360 * 86_400_000);
    });
    await step('then: Show in Finder and Remove from Finder', async () => {
      await page.locator('#files-view').click();
      await page.locator('.files-view-menu [role="option"]', { hasText: 'Show in Finder' }).waitFor();
      expect(await page.locator('.files-view-menu [role="option"]', { hasText: 'Add to Finder' }).count()).toBe(0);
      await shot(page, 'finder-added');
      await page.locator('.files-view-menu [role="option"]', { hasText: 'Show in Finder' }).click();
      await expect.poll(async () => (await page.evaluate('window.__finder.calls') as Array<[string, any]>).some(([op]) => op === 'show')).toBe(true);
      await page.locator('#files-view').click();
      const remove = page.locator('.files-view-menu [role="option"]', { hasText: 'Remove from Finder' });
      expect(await remove.locator('[title]').getAttribute('title')).toMatch(/Edits not yet in tavya stay on this Mac/);
      await remove.click();
    });
    await step('removing keeps edits not yet in tavya, and says where', async () => {
      const toast = page.locator('.toast', { hasText: 'Removed from Finder · edits kept on this Mac' });
      await toast.waitFor();
      await toast.locator('button', { hasText: 'Show' }).click();
      await expect.poll(async () => (await page.evaluate('window.__finder.calls') as Array<[string, any]>).filter(([op]) => op === 'reveal').map(([, o]) => o.path))
        .toEqual(['/Users/ada/Library/Application Support/FileProvider/Preserved/Holiday']);
      await page.locator('#files-view').click();
      await page.locator('.files-view-menu [role="option"]', { hasText: 'Add to Finder' }).waitFor();
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

it('offers nothing where the app can’t sync (a build without its profiles, macOS 12)', async () => {
  const { page, context, errors, project } = await projectPage(false);
  try {
    await page.goto(`${g.url}/${org.slug}/${project.slug ?? project.name.toLowerCase()}/files`);
    await page.locator('#files-view').click();
    await page.locator('.files-view-menu [role="option"]', { hasText: 'Trash' }).waitFor();
    expect(await page.locator('.files-view-menu').innerText()).not.toMatch(/Finder/);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
