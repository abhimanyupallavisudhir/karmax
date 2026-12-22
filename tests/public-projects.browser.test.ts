// Public view-only organizations and projects in the real console against a
// real hosted gateway (wiki features/public-projects): Ada turns them on in
// People & authorization; a signed-out browser and Bob (signed in, no member)
// then read the project, a task with its Status card and a Review attachment,
// Files and the wiki, with no control that writes, nothing of the private
// project, and no request but reads of /api/public; Ada turns it off, and the
// same link asks to sign in at once.
// KARMAX_SCREENSHOT_DIR=<dir> writes the screens Review shows.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { launchChromium, openConsole, signIn } from './helpers/browser.js';
import { MARK, publicProjectsFixture } from './helpers/public-projects-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
let browser: Browser;
let f: Awaited<ReturnType<typeof publicProjectsFixture>>;
const shots = process.env.KARMAX_SCREENSHOT_DIR;
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

beforeAll(async () => {
  browser = await launchChromium();
  f = await publicProjectsFixture(cleanups);
}, 60_000);
afterAll(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); await browser?.close(); });

/** Every control a reader without access must never see. */
const WRITE_CONTROLS = ['.msg-fork', '#todo-plus', '#todo-ov-add', '#task-notes', '.org-priority', '.org-add-tag', '#files-view', '#share-task-conversation', '#fork-task-agent', '#save-task-template', '#rail-new-task', '#rail-ask', '#mobile-ask', '#bell', '#rail-palette', '.composer', '#composer', '.msg-input', 'textarea',
  '[data-action="confirm"]', 'button:has-text("Confirm")', 'button:has-text("Cancel task")', 'button:has-text("New task")', '.todo-reply', '.todo-dismiss',
  '.review-run', 'button:has-text("Deploy")', 'a[href$="/settings"]', '#org-switcher', '.rail-ask', '.tabs a[data-tab="settings"]', '.tabs a[data-tab="queue"]',
  'button:has-text("Fork")', '.bookmark-toggle', 'button:has-text("Share")', '[data-archive]', '[data-unarchive]', '[data-runnow]', '[data-runagain]',
  '[data-canceltrig]', '[data-delseries]', '[data-deldraft]', '[data-queue]', 'button:has-text("Run again")', 'button:has-text("Run now")', 'button:has-text("Save changes")',
  '.title-input', '#tf-body', '#tf-notes', '.trig-section', '.files-more', '#files-drive', '#files-share', '#files-upload', '.files-menu'];

async function expectNoWriteControls(page: Page, where: string) {
  for (const selector of WRITE_CONTROLS) {
    const visible = await page.locator(selector).evaluateAll((nodes) => nodes.filter((node: any) => node.offsetParent !== null || node.getClientRects().length > 0).length);
    expect(visible, `${where}: ${selector}`).toBe(0);
  }
}
async function expectNoLeaks(page: Page, where: string) {
  const text = await page.locator('body').innerText();
  const html = await page.content();
  for (const needle of ['Vault Room', MARK.privateTitle, MARK.draftTitle, MARK.adaEmail, MARK.bobEmail, MARK.envSecret, MARK.keyFile, MARK.notes, MARK.runCommand, MARK.needsYou,
    MARK.dataSecret, MARK.seriesPrompt, MARK.eventType, MARK.approvalTitle, 'PRIVATE-MODEL-NAME'])
    expect(text.includes(needle) || html.includes(needle), `${where}: ${needle}`).toBe(false);
}
async function axe(page: Page, where: string) {
  await page.evaluate(AXE);
  const result = await page.evaluate(async () => (globalThis as any).axe.run((globalThis as any).document, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } }));
  expect(result.violations.map((violation: any) => `${where}: ${violation.id} ${violation.nodes.map((node: any) => node.target.join(' ')).slice(0, 3).join(', ')}`)).toEqual([]);
}

it('opens a public project read-only to anyone, and closes it at once', async () => {
  const admin = await openConsole(browser, { ip: '192.0.2.10', viewport: { width: 1280, height: 860 } });
  const outsider = await openConsole(browser, { ip: '192.0.2.11', viewport: { width: 1280, height: 860 } });
  const member = await openConsole(browser, { ip: '192.0.2.12', viewport: { width: 1280, height: 860 } });
  try {
    await signIn(admin.context, f.url, MARK.adaEmail, MARK.password);
    await signIn(member.context, f.url, MARK.bobEmail, MARK.password);
    const { page: adminPage } = admin;

    await admin.step('Ada turns public projects on in People & authorization, and the Website project with it', async () => {
      await adminPage.goto(`${f.url}/acme/settings#settings-people`);
      const box = adminPage.locator('#organization-public-access');
      await box.locator('#public-projects-toggle').check();
      await box.locator(`[data-public-project="${f.website.id}"]`).waitFor();
      await box.locator(`[data-public-project="${f.website.id}"]`).check();
      await expect.poll(async () => (await (await adminPage.request.get(`${f.url}/api/public/projects/${f.website.id}`)).status())).toBe(200);
      // The other project stays private.
      expect(await box.locator(`[data-public-project="${f.vaultRoom.id}"]`).isChecked()).toBe(false);
      // "Data too" shows only under a public project, off.
      const data = box.locator(`[data-public-data="${f.website.id}"]`);
      await data.waitFor();
      expect(await data.isChecked()).toBe(false);
      expect(await box.locator(`[data-public-data="${f.vaultRoom.id}"]`).count()).toBe(0);
      expect(await box.locator('.setting-sub-2 .info-dot').first().getAttribute('title')).toBe('Anyone can also open this project’s data folders (read-only).');
      if (shots) {
        await expect.poll(() => adminPage.locator('.toast').count(), { timeout: 15_000 }).toBe(0);
        await box.screenshot({ path: path.join(shots, 'public-projects-settings.png') });
      }
    });
    await admin.step('Project settings show the same switch, on, and "Data too" under it, which Ada turns on', async () => {
      await adminPage.goto(`${f.url}/acme/website/settings#project-people`);
      await expect.poll(() => adminPage.locator('#project-public-toggle').isChecked()).toBe(true);
      const data = adminPage.locator('#project-public-data-toggle');
      await data.waitFor();
      expect(await data.isChecked()).toBe(false);
      await data.check();
      await expect.poll(async () => (await (await adminPage.request.get(`${f.url}/api/projects/${f.website.id}/public-access`)).json()).publicData).toBe(true);
      if (shots) {
        await expect.poll(() => adminPage.locator('.toast').count(), { timeout: 15_000 }).toBe(0);
        await adminPage.locator('#project-public-access').screenshot({ path: path.join(shots, 'public-data-switch.png') });
      }
      // Turned off, the project's switch alone shows.
      await adminPage.locator('#project-public-toggle').uncheck();
      await expect.poll(() => adminPage.locator('#project-public-data-toggle').count()).toBe(0);
      await adminPage.locator('#project-public-toggle').check();
      await expect.poll(() => adminPage.locator('#project-public-data-toggle').isChecked()).toBe(true);
    });

    const anonymous = await openConsole(browser, { ip: '192.0.2.13', viewport: { width: 1280, height: 860 } });
    const { page, step } = anonymous;
    const requests: string[] = [];
    page.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(`${request.method()} ${new URL(request.url()).pathname}`); });
    try {
      await step('signed out, the project opens in the real console, read-only, without a redirect to sign in', async () => {
        await page.goto(`${f.url}/acme/website`);
        await page.locator('.public-badge').waitFor();
        expect(page.url()).toBe(`${f.url}/acme/website`);
        expect((await page.locator('.public-badge').innerText()).trim()).toBe('Public · Read-only');
        await page.locator('#public-sign-in').waitFor();
        await page.locator('#public-get-started').waitFor();
        await page.getByText('Speed up the landing page').first().waitFor();
        await expectNoWriteControls(page, 'project list');
        await expectNoLeaks(page, 'project list');
        if (shots) await page.screenshot({ path: path.join(shots, 'public-project-list.png') });
      });
      await step('a task: its conversation by name, its Status card, its Review attachment — nothing to write with', async () => {
        await page.locator('.task-row', { hasText: 'Speed up the landing page' }).click();
        await page.waitForURL(`${f.url}/acme/website/tasks/${f.task.num}`);
        await page.getByText('Done: the hero image is lazy now.').waitFor();
        expect(await page.locator('body').innerText()).toContain('Ada Lovelace');
        await page.getByText('How much faster is it?').first().waitFor();
        await expectNoWriteControls(page, 'task page');
        await expectNoLeaks(page, 'task page');
        if (shots) await page.screenshot({ path: path.join(shots, 'public-task.png') });
      });
      await step('the Review attachment opens from its saved copy', async () => {
        await page.getByRole('button', { name: /Speed report/ }).first().click();
        await expect.poll(async () => (await page.locator('body').innerText()).includes('LCP went from 3.1 s to 1.2 s.'), { timeout: 10_000 }).toBe(true);
        if (shots) await page.screenshot({ path: path.join(shots, 'public-artifact.png') });
        await page.locator('dialog[open] [aria-label="Close"]').first().click();
        await expect.poll(() => page.locator('dialog[open]').count()).toBe(0);
        // Closing gives back the history entry the viewer held (a Back of its own).
        await page.waitForFunction(() => !(globalThis as any).history.state?.viewer);
      });
      await step('Files at its top: no Recent (a person’s own) and no search, and the page stays put', async () => {
        // A member route asked here read as signed out, and signedOut() reloads the page: it reloaded for ever.
        let loads = 0;
        const counted = (frame: any) => { if (frame === page.mainFrame()) loads++; };
        page.on('framenavigated', counted);
        await page.goto(`${f.url}/acme/website/files`);
        await page.locator('.files-row', { hasText: 'site' }).first().waitFor();
        await page.waitForTimeout(1500);
        page.off('framenavigated', counted);
        expect(loads).toBe(1);
        expect(await page.locator('#files-recent').count()).toBe(0);
        expect(await page.locator('#files-search-open').count()).toBe(0);
        await expectNoWriteControls(page, 'files top');
      });
      await step('Files: the repository without its secret files', async () => {
        await page.goto(`${f.url}/acme/website/files/site`);
        await page.getByText('README.md').first().waitFor();
        expect(await page.locator('body').innerText()).not.toContain('.env');
        // A row's right-click opens no menu of writes (Rename, Delete, Ask about this…).
        await page.locator('.files-row', { hasText: 'README.md' }).first().click({ button: 'right' });
        await expectNoWriteControls(page, 'files');
        await expectNoLeaks(page, 'files');
        if (shots) await page.screenshot({ path: path.join(shots, 'public-files.png') });
      });
      await step('a file the agent cited opens in Files, as the task landed it', async () => {
        await page.goto(`${f.url}/acme/website/tasks/${f.task.num}/file?path=${encodeURIComponent('site/README.md')}`);
        await page.waitForURL(/\/acme\/website\/files\/site\/README\.md/);
        await page.getByText('The public site.').first().waitFor();
        expect(page.url()).not.toContain('from');
      });
      await step('Files: a data folder, without its hidden files, and a data file opened', async () => {
        await page.goto(`${f.url}/acme/website/files/site`);
        await page.locator('.files-row', { hasText: 'stats' }).first().waitFor();
        await page.goto(`${f.url}/acme/website/files/site/stats`);
        await page.getByText('weekly').first().waitFor();
        await page.getByText('README.md').first().waitFor();
        const text = await page.locator('body').innerText();
        expect(text).not.toContain('.env');
        expect(text).not.toContain('server.pem');
        await page.locator('.files-row', { hasText: 'weekly' }).first().locator('a').first().click();
        await page.waitForURL(`${f.url}/acme/website/files/site/stats/weekly`);
        await page.locator('.files-row', { hasText: 'visits.csv' }).first().locator('a').first().click();
        await page.waitForURL(`${f.url}/acme/website/files/site/stats/weekly/visits.csv`);
        await page.getByText('180').first().waitFor();
        await expectNoWriteControls(page, 'data file');
        await expectNoLeaks(page, 'data file');
        if (shots) await page.screenshot({ path: path.join(shots, 'public-data-file.png') });
      });
      await step('a repeatable series: its row says its schedule, and its page shows only that and its runs', async () => {
        await page.goto(`${f.url}/acme/website`);
        const row = page.locator('.series-row', { hasText: 'Weekly dependency update' });
        await row.waitFor();
        expect(await row.innerText()).toContain('cron 0 9 * * 1');
        expect(await row.innerText()).toContain('1 run');
        const armed = page.locator('[data-armed]', { hasText: 'Publish the changelog' });
        await armed.waitFor();
        expect(await armed.innerText()).toContain('Waiting for trigger');
        await expectNoWriteControls(page, 'list with a series');
        await expectNoLeaks(page, 'list with a series');
        // Its runs nest under it.
        await row.locator('[data-expand]').click();
        await page.locator('.run-row').first().waitFor();
        if (shots) await page.screenshot({ path: path.join(shots, 'public-series-row.png') });
        await row.click();
        await page.waitForURL(`${f.url}/acme/website/tasks/${f.series.num}`);
        const head = page.locator('.public-trigger-page');
        await head.waitFor();
        await expect.poll(async () => (await head.innerText())).toContain('Waiting for trigger');
        expect(await head.innerText()).toContain('cron 0 9 * * 1');
        await head.locator('.series-runs .run-row').first().waitFor();
        expect(await head.locator('.series-runs .run-row').count()).toBe(1);
        await expectNoWriteControls(page, 'series page');
        await expectNoLeaks(page, 'series page');
        await axe(page, 'series page');
        if (shots) await page.screenshot({ path: path.join(shots, 'public-series-page.png') });
        // Opened from its address too (in dark: a fresh load, so no colour is caught mid-transition).
        await page.emulateMedia({ colorScheme: 'dark' });
        await page.goto(`${f.url}/acme/website/tasks/${f.series.num}`);
        await page.locator('.public-trigger-page .series-runs .run-row').first().waitFor();
        await axe(page, 'series page (dark)');
        if (shots) await page.screenshot({ path: path.join(shots, 'public-series-page-dark.png') });
        await page.emulateMedia({ colorScheme: 'light' });
        // A run opens as the task it is.
        await page.locator('.public-trigger-page .series-runs .run-row').first().click();
        await page.waitForURL(`${f.url}/acme/website/tasks/${f.run.num}`);
        await page.getByText('Updated 3 dependencies.').waitFor();
        await expectNoWriteControls(page, 'run page');
      });
      await step('the project wiki', async () => {
        await page.goto(`${f.url}/acme/website/wiki`);
        await page.getByText('Deploying the website').first().waitFor();
        await expectNoWriteControls(page, 'wiki');
        if (shots) await page.screenshot({ path: path.join(shots, 'public-wiki.png') });
      });
      await step('the organization page lists its public projects only', async () => {
        await page.goto(`${f.url}/acme`);
        await page.locator('.public-badge').waitFor();
        await page.locator(`.public-home a[href="/acme/website"]`).waitFor();
        await expectNoLeaks(page, 'organization');
        await expectNoWriteControls(page, 'organization');
        if (shots) await page.screenshot({ path: path.join(shots, 'public-organization.png') });
      });
      await step('accessible, in light and dark', async () => {
        await page.goto(`${f.url}/acme/website/tasks/${f.task.num}`);
        await page.getByText('Done: the hero image is lazy now.').waitFor();
        await axe(page, 'task page');
        await page.emulateMedia({ colorScheme: 'dark' });
        await page.goto(`${f.url}/acme/website`);
        await page.getByText('Speed up the landing page').first().waitFor();
        await axe(page, 'project list (dark)');
        await page.goto(`${f.url}/acme/website/files/site/stats`);
        await page.getByText('weekly').first().waitFor();
        await axe(page, 'data folder (dark)');
        await page.emulateMedia({ colorScheme: 'light' });
      });
      await step('it read only /api/public, and wrote nothing', async () => {
        const allowed = /^GET \/api\/(public\/|meta$|session$|launch$)/;
        expect(requests.filter((request) => !allowed.test(request))).toEqual([]);
      });
      expect(anonymous.errors).toEqual([]);
    } finally { await anonymous.context.close(); }

    await member.step('Bob, signed in but no member, reads it the same way, and keeps his own workspace a click away', async () => {
      await member.page.goto(`${f.url}/acme/website/tasks/${f.task.num}`);
      await member.page.getByText('Done: the hero image is lazy now.').waitFor();
      await member.page.locator('.public-badge').waitFor();
      await member.page.locator('#public-open-workspace').waitFor();
      await expectNoWriteControls(member.page, 'member task page');
      await expectNoLeaks(member.page, 'member task page');
    });

    await admin.step('Ada turns the project off', async () => {
      await adminPage.goto(`${f.url}/acme/settings#settings-people`);
      const toggle = adminPage.locator(`#organization-public-access [data-public-project="${f.website.id}"]`);
      await toggle.waitFor();
      await toggle.uncheck();
      await expect.poll(async () => (await (await adminPage.request.get(`${f.url}/api/public/projects/${f.website.id}`)).status())).toBe(404);
    });
    const after = await openConsole(browser, { ip: '192.0.2.14' });
    try {
      await after.step('the same link now asks to sign in, and shows nothing of the project', async () => {
        await after.page.goto(`${f.url}/acme/website/tasks/${f.task.num}`);
        await after.page.locator('input[type="email"]').first().waitFor();
        expect(await after.page.locator('body').innerText()).not.toContain('Speed up the landing page');
        expect(await after.page.locator('.public-badge').count()).toBe(0);
      });
    } finally { await after.context.close(); }
    await member.step('and Bob is told it is not found', async () => {
      await member.page.goto(`${f.url}/acme/website/tasks/${f.task.num}`);
      await expect.poll(async () => (await member.page.locator('body').innerText()).includes('Speed up the landing page')).toBe(false);
      expect(await member.page.locator('.public-badge').count()).toBe(0);
    });
    expect(admin.errors).toEqual([]);
  } finally {
    await admin.context.close();
    await outsider.context.close();
    await member.context.close();
  }
}, 180_000);
