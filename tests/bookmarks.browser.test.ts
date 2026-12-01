import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser } from 'playwright';
import type { Message, TaskView } from '../src/domain/types.js';
import { launchChromium, openConsole } from './helpers/browser.js';
import { artifactGalleryFixture } from './helpers/artifact-gallery-fixture.js';

// Bookmarks (wiki features/bookmarks) in the shipped console against a real
// gateway: the toggle on a message, stepping through them (also to one the
// page has not read yet), the Artifacts list in Files, its viewer and
// "Open in conversation", and a phone's tap. Screens land in
// design/bookmarks/ when SHOTS=1.

declare const document: any, getComputedStyle: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'bookmarks') : '';

/** A month of work: 250 messages, so the page reads only the newest 100. */
async function longTask(f: Awaited<ReturnType<typeof artifactGalleryFixture>>) {
  const task = f.tasks.active;
  const T0 = Date.now() - 30 * 86_400_000;
  const messages = Array.from({ length: 250 }, (_, i): Message => (i % 2
    ? { id: `a${i}`, role: 'agent', text: i === 11 ? '## Decision\n\nWe keep **Postgres** and drop the cache: it never hit above 3%.' : `Answer ${i}: done with step ${i}.`, ts: T0 + i * 60_000 }
    : { id: `m${i}`, role: 'user', text: `Question ${i}: please do step ${i + 1}.`, ts: T0 + i * 60_000 }) as Message);
  const view = (await f.store.taskSnapshotAsync(task.id))!;
  await f.store.saveView(task.id, { ...view, stage: 'do', status: 'waiting', waitingFor: { kind: 'human' }, messages,
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }] } as TaskView);
  return { task, num: task.num! };
}

it('bookmarks a message, steps through bookmarks (reading what is not loaded), and lists them under Artifacts', async () => {
  const f = await artifactGalleryFixture(cleanups);
  const { task, num } = await longTask(f);
  const owner = await f.tokenFor(['task:read', 'task:conversation:message', 'project:read']);
  const post = (messageId: string) => fetch(`${f.server.url}/api/tasks/${task.id}/bookmarks`, { method: 'POST',
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' }, body: JSON.stringify({ messageId }) });
  // The decision long ago (not among the newest 100), and the latest answer.
  expect((await post('a11')).status).toBe(201);
  expect((await post('a249')).status).toBe(201);

  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 900 } });
  cleanups.push(() => context.close());
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  const row = (id: string) => page.locator(`#ck-thread [data-message-id="${id}"]`);
  const count = page.locator('.ck-bookmark-count');
  const inView = (id: string) => row(id).evaluate((el: any) => {
    const thread = document.getElementById('ck-thread').getBoundingClientRect(), box = el.getBoundingClientRect();
    return box.top >= thread.top - 1 && box.top < thread.bottom - 40;
  });

  await step('the conversation shows its bookmarks and how many there are', async () => {
    await page.goto(`${f.server.url}/projects/site-builder/tasks/${num}`);
    await row('a249').waitFor();
    expect(await count.innerText()).toBe('2');
    expect(await row('a249').getAttribute('class')).toContain('bookmarked');
    expect(await row('a11').count()).toBe(0); // not read yet
    expect(await page.locator('#ck-thread [data-conversation-key^="message:"]').count()).toBe(100);
  });

  await step('one click on a message bookmarks it; hovering shows the toggle', async () => {
    await row('a245').scrollIntoViewIfNeeded();
    await row('a245').hover();
    const toggle = row('a245').locator('.msg-bookmark');
    await expect.poll(() => toggle.evaluate((el: any) => getComputedStyle(el).opacity)).not.toBe('0');
    expect(await toggle.getAttribute('title')).toMatch(/^Bookmark/);
    await toggle.click();
    await expect.poll(() => count.innerText()).toBe('3');
    expect(await row('a245').getAttribute('class')).toContain('bookmarked');
    expect(await row('a245').locator('.msg-bookmark').getAttribute('aria-pressed')).toBe('true');
    await shoot('conversation');
  });

  await step('b / B step through them in conversation order, reading earlier messages to reach one', async () => {
    // From the latest answer, back: a245, then a11, which the page reads first.
    await row('a249').scrollIntoViewIfNeeded();
    await page.locator('#ck-thread').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('Shift+B');
    await expect.poll(() => count.innerText()).toMatch(/^2 \/ 3$|^3 \/ 3$/);
    // Wherever it started, stepping back lands on a11 within two steps.
    if ((await count.innerText()) === '3 / 3') await page.keyboard.press('Shift+B');
    await expect.poll(() => count.innerText()).toBe('2 / 3');
    expect(await inView('a245')).toBe(true);
    await page.keyboard.press('Shift+B');
    await row('a11').waitFor();
    await expect.poll(() => count.innerText()).toBe('1 / 3');
    await expect.poll(() => inView('a11')).toBe(true);
    expect(await row('a11').getAttribute('class')).toMatch(/msg-target/);
    // And forward, round from the last to the first.
    await page.locator('.ck-bookmark-next').click();
    await expect.poll(() => count.innerText()).toBe('2 / 3');
    await expect.poll(() => inView('a245')).toBe(true);
    await page.keyboard.press('b');
    await expect.poll(() => count.innerText()).toBe('3 / 3');
    await expect.poll(() => inView('a249')).toBe(true);
    await page.keyboard.press('b');
    await expect.poll(() => count.innerText()).toBe('1 / 3');
    await expect.poll(() => inView('a11')).toBe(true);
  });

  await step('a second click removes it', async () => {
    await row('a245').scrollIntoViewIfNeeded();
    await row('a245').hover();
    await row('a245').locator('.msg-bookmark').click();
    await expect.poll(() => count.innerText()).toMatch(/^2$|\/ 2$/);
    expect(await row('a245').getAttribute('class')).not.toContain('bookmarked');
  });

  await step('Files lists them among the artifacts: excerpt, who said it, its task', async () => {
    await page.goto(`${f.server.url}/projects/site-builder/files`);
    const tiles = page.locator('#files-artifacts .gallery-message');
    await tiles.first().waitFor();
    expect(await tiles.count()).toBe(2);
    const decision = tiles.filter({ hasText: 'Decision' });
    expect(await decision.locator('.gallery-message-text').innerText()).toContain('We keep Postgres and drop the cache');
    expect(await decision.locator('.review-tile-label').innerText()).toMatch(/^Agent · /);
    expect(await decision.locator('.gallery-tile-meta').innerText()).toBe(`#${num}`);
    await shoot('artifacts');
  });

  await step('it opens in the viewer, and Open in conversation goes to that message, read and highlighted', async () => {
    await page.locator('#files-artifacts .gallery-message', { hasText: 'Decision' }).click();
    const viewer = page.locator('dialog.artifact-reader');
    await viewer.locator('.artifact-reader-content h2', { hasText: 'Decision' }).waitFor();
    expect(await viewer.locator('.artifact-reader-content strong').innerText()).toBe('Postgres');
    expect(await viewer.locator('[data-download]').isHidden()).toBe(true);
    expect(await viewer.locator('.tex-toggle').count()).toBe(0);
    expect(await viewer.locator('a', { hasText: `#${num}` }).getAttribute('href')).toBe(`/personal/site-builder/tasks/${num}`);
    expect(await viewer.locator('a', { hasText: 'Open in conversation' }).getAttribute('href')).toBe(`/personal/site-builder/tasks/${num}#message-a11`);
    await shoot('viewer');
    await viewer.locator('a', { hasText: 'Open in conversation' }).click();
    await page.waitForURL(new RegExp(`/tasks/${num}#message-a11$`));
    await row('a11').waitFor();
    await expect.poll(() => inView('a11')).toBe(true);
    expect(await row('a11').getAttribute('class')).toContain('msg-target');
  });

  await step('a reload of that address shows the same message', async () => {
    await page.reload();
    await row('a11').waitFor();
    await expect.poll(() => inView('a11')).toBe(true);
  });
  expect(errors).toEqual([]);
}, 180_000);

it('on a phone, a tap on a message shows its bookmark toggle', async () => {
  const f = await artifactGalleryFixture(cleanups);
  const { num } = await longTask(f);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  cleanups.push(() => context.close());
  const row = (id: string) => page.locator(`#ck-thread [data-message-id="${id}"]`);

  await step('tap, then tap the bookmark', async () => {
    await page.goto(`${f.server.url}/projects/site-builder/tasks/${num}`);
    await row('a247').waitFor();
    await row('a247').scrollIntoViewIfNeeded();
    const toggle = row('a247').locator('.msg-bookmark');
    expect(await toggle.evaluate((el: any) => getComputedStyle(el).opacity)).toBe('0');
    await row('a247').locator('.msg-text').tap();
    await expect.poll(() => toggle.evaluate((el: any) => getComputedStyle(el).opacity)).not.toBe('0');
    await toggle.tap();
    await page.locator('.ck-bookmark-count', { hasText: '1' }).waitFor();
    expect(await row('a247').getAttribute('class')).toContain('bookmarked');
    if (shots) await page.screenshot({ path: path.join(shots, 'phone.png') });
  });
  expect(errors).toEqual([]);
}, 120_000);
