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
    // From the end of the conversation, back: a245, then a11, which the page reads first.
    // (At the end, a245 is above the view; the thread's height decides whether
    // it already was — the message box ends the thread since #1301.)
    await page.locator('#ck-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.locator('#ck-thread').click({ position: { x: 5, y: 5 } });
    // Wherever it started (a249 and a245 may both be in view at the end), stepping back
    // lands on a11 within three steps, through a245 when it was not in view yet.
    let seen = '';
    for (let press = 0; press < 3 && seen !== '1 / 3'; press++) {
      const before = seen;
      await page.keyboard.press('Shift+B');
      await expect.poll(() => count.innerText()).not.toBe(before || '3');
      seen = await count.innerText();
      if (seen === '2 / 3') expect(await inView('a245')).toBe(true);
    }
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

// A long task (#1105's limits): 2,000 turns of 10 steps, 4,000 messages. A
// jump to a bookmark far back reads it and a page either side, once; never
// what lies between (wiki features/bookmarks).
it('jumps to a bookmark at the start of a 20,000-step conversation with one read, and fills the gap only when asked', async () => {
  const f = await artifactGalleryFixture(cleanups);
  const task = f.tasks.active;
  const TURNS = 2_000, MIN = 60_000, WINDOW = 100, STEP_WINDOW = 300;
  const T0 = Date.now() - TURNS * 10 * MIN;
  const at = (turn: number, minutes: number) => T0 + Math.round((turn * 10 + minutes) * MIN);
  const messages: Message[] = [];
  for (let k = 0; k < TURNS; k++) {
    messages.push({ id: `m${2 * k}`, role: 'user', text: `Request ${k}.`, ts: at(k, 0) } as Message);
    messages.push({ id: `a${2 * k + 1}`, role: 'agent', text: k === 0 ? '## The plan\n\nMigrate the **billing** tables first.' : `Answer ${k}.`, ts: at(k, 9) } as Message);
  }
  const view = (await f.store.taskSnapshotAsync(task.id))!;
  await f.store.saveView(task.id, { ...view, stage: 'do', status: 'waiting', waitingFor: { kind: 'human' }, messages,
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }] } as TaskView);
  const seeded = Date.now();
  for (let k = 0; k < TURNS; k++) {
    const event = (id: string, ts: number, phase: string, kind = 'command') => f.store.appendEvent({ type: 'agent.activity', taskId: task.id, ts,
      payload: { id, kind, phase, title: kind === 'turn' ? (phase === 'started' ? 'Agent started working' : 'Agent finished') : `step ${k}.${id}`, role: 'do', attempt: 1, turnId: `t${k}` } });
    await event('turn', at(k, 0.5), 'started', 'turn');
    for (let s = 1; s <= 9; s++) await event(`s${s}`, at(k, 0.5 + s * 0.8), 'completed');
    await event('turn', at(k, 8.5), 'completed', 'turn');
  }
  console.log(`seeded 22,000 events in ${Date.now() - seeded} ms`);
  const owner = await f.tokenFor(['task:read', 'task:conversation:message', 'project:read']);
  for (const messageId of ['a1', 'a2001', 'a3999']) {
    const added = await fetch(`${f.server.url}/api/tasks/${task.id}/bookmarks`, { method: 'POST',
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' }, body: JSON.stringify({ messageId }) });
    expect(added.status).toBe(201);
  }

  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 900 } });
  cleanups.push(() => context.close());
  // Every conversation read the page makes, with what it carried.
  type Read = { url: string; messages: number; steps: Set<string>; turns: number };
  const reads: Read[] = [];
  const bodies: Promise<void>[] = [];
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (!url.pathname.startsWith(`/api/tasks/${task.id}/`) || !/\/(transcript|events)$/.test(url.pathname)) return;
    bodies.push(response.json().then((body: any) => {
      const steps = new Set<string>((body?.events || []).filter((e: any) => e.type === 'agent.activity').map((e: any) => `${e.payload.turnId}/${e.payload.id}`));
      reads.push({ url: `${url.pathname.split('/').at(-1)}${url.search}`, messages: body?.messages?.length ?? 0, steps, turns: body?.turns?.length ?? 0 });
    }, () => {}));
  });
  const settled = async () => { await page.waitForTimeout(300); await Promise.all(bodies); };
  const transcriptReads = () => reads.filter((read) => read.url.startsWith('transcript'));
  const stepsRead = () => new Set(reads.flatMap((read) => [...read.steps])).size;
  const row = (id: string) => page.locator(`#ck-thread [data-message-id="${id}"]`);
  const count = page.locator('.ck-bookmark-count');
  const inView = (id: string) => row(id).evaluate((el: any) => {
    const thread = document.getElementById('ck-thread').getBoundingClientRect(), box = el.getBoundingClientRect();
    return box.top >= thread.top - 1 && box.top < thread.bottom - 40;
  });

  await step('a link to the oldest bookmark reads it and a page either side, in one read; steps stay within two pages', async () => {
    await page.goto(`${f.server.url}/projects/site-builder/tasks/${task.num}#message-a1`);
    await row('a1').waitFor();
    await expect.poll(() => inView('a1')).toBe(true);
    expect(await row('a1').getAttribute('class')).toContain('msg-target');
    await settled();
    // The newest window when the page opened, then the one read around a1: nothing between.
    expect(transcriptReads().map((read) => read.url)).toEqual([`transcript?role=do&around=a1&limit=${WINDOW}`]);
    expect(transcriptReads()[0]!.messages).toBe(1 + 1 + WINDOW);
    expect(stepsRead()).toBeLessThanOrEqual(2 * STEP_WINDOW);
    // No turn's steps were paged; the turns around a1 were read for their counts, once.
    expect(reads.filter((read) => /^events\?steps=.*before=/.test(read.url))).toEqual([]);
    const spans = reads.filter((read) => /^events\?turns=.*after=/.test(read.url));
    expect(spans).toHaveLength(1);
    expect(spans[0]!.turns).toBeLessThanOrEqual(STEP_WINDOW);
    // Its turn's work, folded with its number of steps, as near the end.
    const fold = row('a1').locator('xpath=preceding-sibling::*[1]');
    await expect.poll(() => fold.locator('.fold-count').innerText()).toBe('10 steps');
    // Between the two: how many messages, and a page from either side on demand.
    const gap = page.locator('#ck-thread .conv-gap');
    expect(await gap.count()).toBe(1);
    expect(await gap.innerText()).toMatch(/Show 200 later\s*3,798 messages\s*Show 200 earlier/);
    expect(await count.innerText()).toBe('1 / 3');
    if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, 'far-jump.png') }); }
  });

  await step('b / B step through them in order, reading one in the gap the same way', async () => {
    await page.locator('#ck-thread').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('b');
    await row('a2001').waitFor();
    await expect.poll(() => count.innerText()).toBe('2 / 3');
    await expect.poll(() => inView('a2001')).toBe(true);
    await page.keyboard.press('b');
    await expect.poll(() => count.innerText()).toBe('3 / 3');
    await expect.poll(() => inView('a3999')).toBe(true);
    await page.keyboard.press('b');
    await expect.poll(() => count.innerText()).toBe('1 / 3');
    await expect.poll(() => inView('a1')).toBe(true);
    await page.keyboard.press('Shift+B');
    await expect.poll(() => count.innerText()).toBe('3 / 3');
    await expect.poll(() => inView('a3999')).toBe(true);
    await settled();
    expect(transcriptReads().map((read) => read.url)).toEqual([`transcript?role=do&around=a1&limit=${WINDOW}`, `transcript?role=do&around=a2001&limit=${WINDOW}`]);
    expect(await page.locator('#ck-thread .conv-gap').count()).toBe(2);
    expect(stepsRead()).toBeLessThanOrEqual(2 * STEP_WINDOW);
  });

  await step('a gap fills a page at a time, only when asked, and the reader keeps their place', async () => {
    const later = page.locator('#ck-thread .conv-gap').first().getByRole('button', { name: 'Show 200 later' });
    await later.evaluate((el: any) => el.scrollIntoView({ block: 'center' }));
    if (shots) await page.screenshot({ path: path.join(shots, 'gap.png') });
    const before = await later.evaluate((el: any) => el.getBoundingClientRect().top);
    await later.click();
    await row('m102').waitFor();
    // The first new message where the gap's row was.
    await expect.poll(() => row('m102').evaluate((el: any) => el.getBoundingClientRect().top)).toBeCloseTo(before, -1);
    expect(await page.locator('#ck-thread .conv-gap').first().innerText()).toMatch(/1,599 messages/); // 102 to 1,901 (a2001's page starts there), less 200
    await settled();
    expect(transcriptReads().at(-1)!.url).toBe('transcript?role=do&after=102&limit=200');
    expect(transcriptReads()).toHaveLength(3);

    // From below: the page before the newest run, which stays where the reader sees it.
    const earlier = page.locator('#ck-thread .conv-gap').last().getByRole('button', { name: 'Show 200 earlier' });
    await earlier.scrollIntoViewIfNeeded();
    const newest = await row('m3900').evaluate((el: any) => el.getBoundingClientRect().top);
    await earlier.click();
    await row('a3799').waitFor({ state: 'attached' });
    await expect.poll(() => row('m3900').evaluate((el: any) => el.getBoundingClientRect().top)).toBeCloseTo(newest, -1);
    expect(await page.locator('#ck-thread .conv-gap').last().innerText()).toMatch(/1,598 messages/); // 2,102 to 3,900, less 200
    await settled();
    expect(transcriptReads().at(-1)!.url).toBe('transcript?role=do&before=3900&limit=200');
    expect(transcriptReads()).toHaveLength(4);
  });
  expect(errors).toEqual([]);
}, 300_000);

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
