import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';

/** The page's own, inside page.evaluate. */
declare const document: any;

// The organization's storage meter in Files (wiki features/project-files §
// Storage meter, planned/files-drive D5), driven in the shipped console against
// a real gateway: "X of Y" with a small bar at the end of the Files bar, at the
// organization's Files and a project's; amber from 80 %, red at the limit,
// with the over-quota rules in its tooltip; a click goes to Plan & billing;
// each project's stored data in the root's Size column; nothing left loading
// when the read fails. Screens land in design/files/usage-*.png when SHOTS=1.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';
const shoot = async (page: Page, name: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `usage-${name}.png`) });
};
const GB = 1024 ** 3;

it('shows the organization’s storage against its limit, each project’s size, and what happens near and over it', async () => {
  const f = await projectFilesFixture(cleanups);
  const organizationId = f.project.organizationId!;
  const archive = await f.store.createProject('Archive', {}, organizationId);
  const old = await f.store.createResourceAttachment({ organizationId, projectId: archive.id, name: 'scans', driver: 'volume@1',
    target: { kind: 'path', path: 'scans' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
  // Archive's data: 12 GB of packs (recorded as the repository server records an upload).
  for (let i = 0; i < 12; i++)
    await f.store.recordRepositoryFile({ repository: `res-${old.id}`, attachmentId: old.id, organizationId, kind: 'data', name: `pack${i}`, bytes: GB });
  const siteBytes = await f.store.resourceStoredBytes(f.data.id);
  // The organization's managed storage with a 50 GB limit (as a plan gives one).
  const managed = { id: `loc_managed_${organizationId}`, organizationId, name: 'Managed storage', kind: 'managed' as const, config: {},
    isDefault: true, status: 'ready' as const, quotaBytes: 50 * GB };
  await f.store.saveStorageLocation(managed);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 760 } });
  cleanups.push(() => context.close());
  const meter = page.locator('#files-usage .files-usage');

  await step('the organization’s Files: the meter at the end of the bar, project sizes in the Size column', async () => {
    await page.goto(`${f.server.url}/personal/files`);
    await meter.waitFor();
    expect(await meter.innerText()).toMatch(/^12(\.\d+)? GB\s+of 50 GB$/);
    expect(await meter.getAttribute('class')).toBe('files-usage ok');
    expect(await meter.getAttribute('href')).toBe('/personal/settings#settings-plan');
    const tip = (await meter.getAttribute('title'))!;
    expect(tip).toContain('Storage: 12');
    expect(tip).toContain('Counts project data (every version, stored once)');
    expect(tip).toContain('Plan & billing, where 100 GB packs are added');
    expect(await page.locator('.files-row[data-name="archive"] .files-size').innerText()).toBe('12 GB');
    await page.locator('.files-row[data-name="site-builder"] .files-size').filter({ hasText: /KB$/ }).waitFor();
    // Size sorts the projects' folders, largest first.
    await page.locator('.files-head [data-sort="size"]').click();
    expect(await page.locator('#files-body .files-row').evaluateAll((rows: any[]) => rows.map((row) => row.dataset.name))).toEqual(['archive', 'site-builder']);
    expect(siteBytes).toBeGreaterThan(0);
    await shoot(page, 'org');
  });

  await step('a project’s Files shows the same meter', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files`);
    await page.locator('.files-row[data-name="site"]').waitFor();
    await meter.waitFor();
    expect(await meter.innerText()).toMatch(/of 50 GB$/);
  });

  await step('past 80 %: amber, and the tooltip says what happens at the limit', async () => {
    for (let i = 12; i < 42; i++)
      await f.store.recordRepositoryFile({ repository: `res-${old.id}`, attachmentId: old.id, organizationId, kind: 'data', name: `pack${i}`, bytes: GB });
    await page.goto(`${f.server.url}/personal/files`);
    await page.locator('#files-usage .files-usage.near').waitFor();
    expect(await page.locator('#files-usage .plan-meter').getAttribute('class')).toBe('plan-meter near');
    expect(await meter.getAttribute('title')).toContain('Nearly full: at 50 GB, adding data pauses.');
    await shoot(page, 'near');
  });

  await step('over the limit: red, paused, and when deletion would start', async () => {
    for (let i = 42; i < 53; i++)
      await f.store.recordRepositoryFile({ repository: `res-${old.id}`, attachmentId: old.id, organizationId, kind: 'data', name: `pack${i}`, bytes: GB });
    const since = Date.UTC(2026, 11, 1);
    await f.store.setStorageOverQuota(organizationId, { since, notices: ['over'] });
    await page.goto(`${f.server.url}/personal/site-builder/files`);
    await page.locator('#files-usage .files-usage.full').waitFor();
    expect(await page.locator('#files-usage .plan-meter').getAttribute('class')).toBe('plan-meter over');
    const tip = (await meter.getAttribute('title'))!;
    expect(tip).toContain('Full: adding data is paused. Free some space or add a 100 GB pack by');
    expect(tip).toContain(new Date(since + 365 * 86_400_000).toLocaleDateString('en-US'));
    expect(tip).toContain('older versions first, until it fits');
    await meter.hover();
    await shoot(page, 'full');
  });

  await step('a click goes to Plan & billing, where packs are added', async () => {
    await meter.click();
    await page.waitForURL(/\/personal\/settings#settings-plan$/);
  });

  await step('a phone keeps the bar and the figure, the limit in the tooltip', async () => {
    await page.setViewportSize({ width: 390, height: 760 });
    await page.goto(`${f.server.url}/personal/files`);
    await meter.waitFor();
    expect(await page.locator('#files-usage .files-usage-of').isVisible()).toBe(false);
    expect(await page.locator('#files-usage .plan-meter').isVisible()).toBe(true);
    await shoot(page, 'phone');
    await page.setViewportSize({ width: 1280, height: 760 });
  });
  expect(errors).toEqual([]);
});

it('without the organization’s total shows no bar, only project sizes; a failed read leaves nothing loading', async () => {
  const f = await projectFilesFixture(cleanups);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 760 } });
  cleanups.push(() => context.close());

  await step('a caller who may read projects but not the organization’s usage', async () => {
    // What the API answers such a caller (tests/storage-usage-api.test.ts): their readable projects only.
    await page.route('**/storage-usage*', (route) => route.fulfill({ json: { organizationId: f.project.organizationId, projects: [{ projectId: f.project.id, bytes: 3 * 1024 ** 2 }] } }));
    await page.goto(`${f.server.url}/personal/files`);
    await page.locator('.files-row[data-name="site-builder"] .files-size', { hasText: '3 MB' }).waitFor();
    expect(await page.locator('#files-usage').innerHTML()).toBe('');
    await page.unroute('**/storage-usage*');
  });

  await step('a project’s answer without a projects list, after a full one: no page error', async () => {
    // The organization's full answer is kept; a project's narrower one that lists nothing must not throw while merging.
    await page.goto(`${f.server.url}/personal/files`);
    await page.locator('.files-row[data-name="site-builder"] .files-size').filter({ hasText: /B$/ }).waitFor();
    await page.route('**/storage-usage?project=*', (route) => route.fulfill({ json: { organizationId: f.project.organizationId } }));
    // Within the page (no reload), as a click on the project's folder goes there.
    await page.evaluate(() => {
      const a = document.createElement('a');
      a.dataset.spa = ''; a.href = '/personal/site-builder/files'; a.textContent = 'site-builder';
      document.querySelector('#main')!.append(a);
      a.click();
    });
    await page.locator('.files-row[data-name="site"]').waitFor();
    await page.waitForResponse('**/storage-usage?project=*').catch(() => undefined);
    await page.waitForTimeout(200);
    expect(errors).toEqual([]);
    await page.unroute('**/storage-usage?project=*');
  });

  await step('the read fails: no meter, no spinner, the folder list as before', async () => {
    await page.route('**/storage-usage*', (route) => route.fulfill({ status: 500, json: { error: 'boom' } }));
    await page.goto(`${f.server.url}/personal/site-builder/files`);
    await page.locator('.files-row[data-name="site"]').waitFor();
    await page.waitForResponse('**/storage-usage*').catch(() => undefined);
    expect(await page.locator('#files-usage').innerHTML()).toBe('');
    expect(await page.locator('[aria-busy="true"]').count()).toBe(0);
  });
  expect(errors).toEqual([]);
});
