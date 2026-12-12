import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { artifactGalleryFixture } from './helpers/artifact-gallery-fixture.js';
import { insertFileActivity } from '../src/store/file-activity.js';

// Recent and bookmarks for files in the shipped console (wiki planned/files-drive
// D7, D8; features/project-files § Recent, Bookmarks), against a real gateway
// with real Git remotes and restic data. Screens land in design/files/ when SHOTS=1.

declare const document: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

it('shows Recent on the Files root, bookmarks files and folders from the menu, the key and the bar, and lists them in Artifacts', async () => {
  const f = await artifactGalleryFixture(cleanups);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 1000 } });
  cleanups.push(() => context.close());
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }); } };
  const root = `${f.server.url}/projects/site-builder/files`;
  const recent = page.locator('#files-recent');
  const recentRows = recent.locator('.files-recent-row');
  const tiles = page.locator('#files-artifacts .gallery-tile');
  let me = '';

  await step('Recent starts empty, says so, and is a section of the root (no tab)', async () => {
    await page.goto(root);
    await recent.locator('.files-recent-empty', { hasText: 'Nothing yet' }).waitFor();
    expect(await page.locator('.tabs .tab').allInnerTexts()).toEqual(['Tasks', 'Queues', 'Files', 'Wiki', 'Settings']);
    // Above Artifacts.
    expect(await page.evaluate(() => {
      const a = document.querySelector('#files-recent'), b = document.querySelector('#files-artifacts');
      return !!(a.compareDocumentPosition(b) & 4);
    })).toBe(true);
  });

  await step('opening a file puts it in Recent, linking back to it', async () => {
    await page.locator('.files-link', { hasText: /^site$/ }).click();
    await page.locator('.files-link', { hasText: /^docs$/ }).click();
    await page.locator('.files-link', { hasText: 'report.md' }).click();
    await page.locator('.files-rendered', { hasText: 'Final.' }).waitFor();
    await page.waitForResponse((response) => response.url().includes('/files/opens') && response.status() === 200).catch(() => undefined);
    await page.goto(root);
    await recentRows.first().waitFor();
    expect(await recentRows.first().locator('.files-recent-file').innerText()).toBe('report.md');
    expect(await recentRows.first().locator('.files-recent-where').innerText()).toBe('site / docs');
    expect(await recentRows.first().locator('.files-recent-when').innerText()).toMatch(/· you$/);
  });

  await step('a file someone changed after you: Recent says who, and the newest comes first; Show all pages on', async () => {
    // The console's own person is whoever opened report.md: read it back from the log.
    const opened = await f.store.db.prepare('SELECT personId FROM file_opens LIMIT 1').get() as { personId: string };
    me = opened.personId;
    const now = Date.now();
    // Six files you changed (one batch), then a task of the project changes the report after you opened it.
    await insertFileActivity(f.store.db, { projectId: f.project.id, place: 'site', version: 'c-mine', at: now - 60_000, actor: me, via: 'files',
      changes: Array.from({ length: 6 }, (_, i) => ({ path: `notes/day-${i + 1}.md`, op: 'add' as const, size: 1_000 + i })) });
    await insertFileActivity(f.store.db, { projectId: f.project.id, place: 'site', version: 'c-task', at: now, actor: `task:${f.tasks.active.id}`, via: 'task',
      changes: [{ path: 'docs/report.md', op: 'change', size: 2_048 }] });
    await page.reload();
    await recentRows.nth(4).waitFor();
    expect(await recentRows.count()).toBe(5);
    expect(await recentRows.first().locator('.files-recent-when').innerText()).toMatch(new RegExp(`· #${f.tasks.active.num}$`));
    expect(await recentRows.first().locator('.files-recent-size').innerText()).toBe('2 KB');
    await recent.locator('#files-recent-all').click();
    await recentRows.nth(6).waitFor();
    expect(await recentRows.count()).toBe(7);
    expect(await recent.locator('#files-recent-all').isHidden()).toBe(true);
    await recentRows.first().click();
    await page.waitForURL(/\/files\/site\/docs\/report\.md$/);
  });

  await step('the file’s bar bookmarks it for the project', async () => {
    const button = page.locator('#files-bookmark');
    await button.waitFor();
    expect(await button.getAttribute('aria-pressed')).toBe('false');
    await button.click();
    await page.locator('#files-bookmark[aria-pressed="true"]').waitFor();
    await shoot('bookmark-file-head');
  });

  await step('a row’s right-click menu bookmarks a folder; ⇧B on a row bookmarks it after the type-ahead pause', async () => {
    await page.locator('.files-crumb', { hasText: /^site$/ }).click();
    const docs = page.locator('.files-row[data-name="docs"]');
    await docs.waitFor();
    await docs.click({ button: 'right' });
    const item = page.locator('.files-menu [role="menuitemcheckbox"]', { hasText: 'Bookmark' });
    expect(await item.locator('kbd').innerText()).toMatch(/^(?:⇧\s*)?B$/);
    await item.click();
    await docs.locator('.bookmark-mark').waitFor();
    // ⇧B from the list waits out a typed name, then acts on the selection, else the focused row.
    await page.evaluate(() => document.querySelectorAll('.files-row.selected').length);
    await page.locator('.files-row[data-name="README.md"] .files-link').focus();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#files-body .files-row.selected'));
    await page.locator('.files-row[data-name="README.md"] .files-link').focus();
    await page.keyboard.press('Shift+B');
    await page.locator('.files-row[data-name="README.md"] .bookmark-mark').waitFor({ timeout: 4_000 });
    // The menu now says it is one, and removing it takes the mark off.
    await page.locator('.files-row[data-name="README.md"]').click({ button: 'right' });
    expect(await item.getAttribute('aria-checked')).toBe('true');
    await page.keyboard.press('Escape');
    await shoot('bookmark-marks');
  });

  await step('Artifacts lists bookmarked files and folders beside what tasks attached; the chips pick either', async () => {
    await page.goto(root);
    await tiles.first().waitFor();
    const bookmarked = page.locator('#files-artifacts .gallery-file');
    await bookmarked.nth(2).waitFor();
    expect(await bookmarked.locator('.review-tile-label').allInnerTexts()).toEqual(['README.md', 'docs', 'report.md']);
    await page.locator('.files-show-chip[data-show="bookmarked"]').click();
    expect(await tiles.count()).toBe(3);
    await page.locator('.files-show-chip[data-show="all"]').click();
    expect(await tiles.count()).toBeGreaterThan(3);
    await shoot('recent-and-artifacts');
    // A bookmarked file opens in the viewer, which links back to Files.
    await page.locator('.files-show-chip[data-show="bookmarked"]').click();
    await bookmarked.filter({ hasText: 'report.md' }).click();
    const viewer = page.locator('dialog.artifact-reader');
    await viewer.locator('.artifact-reader-content', { hasText: 'Final.' }).waitFor();
    expect(await viewer.locator('a', { hasText: 'Show in Files' }).count()).toBe(1);
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });
    // A bookmarked folder goes to it.
    await bookmarked.filter({ has: page.locator('.review-tile-label', { hasText: /^docs$/ }) }).click();
    await page.waitForURL(/\/files\/site\/docs$/);
  });

  await step('a bookmarked file deleted since says it is gone, and can be removed', async () => {
    const del = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST', headers: { 'content-type': 'application/json',
      authorization: `Bearer ${await f.tokenFor(['repository:read', 'merge-into:*'])}` }, body: JSON.stringify({ changes: [{ op: 'delete', path: 'site/README.md' }] }) });
    expect(del.status).toBe(200);
    await page.goto(root);
    const gone = page.locator('#files-artifacts .gallery-gone');
    await gone.waitFor();
    expect(await gone.locator('.review-tile-label').innerText()).toMatch(/README\.md · gone/);
    await shoot('bookmark-gone');
    await gone.click();
    await page.locator('.toast', { hasText: 'Nothing at site/README.md now' }).locator('.toast-action', { hasText: 'Remove bookmark' }).click();
    await page.waitForFunction(() => !document.querySelector('#files-artifacts .gallery-gone') && document.querySelectorAll('#files-artifacts .gallery-file').length === 2);
  });

  await step('the organization’s Files shows Recent across its projects', async () => {
    await page.locator('#rail-files, [data-rail="files"], a[href$="/files"]').first().click().catch(async () => page.goto(`${f.server.url}/personal/files`));
    await page.waitForURL(/\/files$/);
    await recentRows.first().waitFor();
    expect(await recentRows.first().locator('.files-recent-where').innerText()).toBe('site-builder / site / docs');
    await shoot('recent-organization');
  });

  await step('a Recent read that fails ends in words and Try again, never in Loading…', async () => {
    let fail = true;
    await page.route('**/files/recent**', (route) => fail ? route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"upstream down"}' }) : route.continue());
    await page.goto(root);
    await recent.locator('.files-status.error', { hasText: 'upstream down' }).waitFor();
    fail = false;
    await recent.locator('#files-recent-retry').click();
    await recentRows.first().waitFor();
    await page.unroute('**/files/recent**');
  });

  await step('on a phone it keeps the name and when', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(root);
    await recentRows.first().waitFor();
    expect(await recentRows.first().locator('.files-recent-size').isHidden()).toBe(true);
    await shoot('recent-phone');
  });

  expect(errors).toEqual([]);
}, 240_000);
