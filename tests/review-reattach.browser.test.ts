import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';
import { preserveReviewArtifacts, recordArtifactChanges } from '../src/store/review-artifacts.js';
import type { ReviewAction, TaskView } from '../src/domain/types.js';

const svg = (width: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="100"><rect width="${width}" height="100" fill="#2a6"/></svg>`;
const pdf = (text: string) => `%PDF-1.4\n% ${text}\n%%EOF\n`;
const PAPER: ReviewAction = { kind: 'open', label: 'Rewritten paper (PDF)', target: 'paper/main.pdf' };
const NOTE: ReviewAction = { kind: 'open', label: 'Theory note', target: 'paper/note.md' };
const CHART: ReviewAction = { kind: 'open', label: 'Chart', target: 'paper/chart.svg' };

/** Run in the page: leave the tab, or come back to it. */
const setHidden = (hidden: boolean) => `(() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => ${hidden ? "'hidden'" : "'visible'"} });
  document.dispatchEvent(new Event('visibilitychange'));
})()`;

/**
 * nonvf #2 (2026-11-30): the agent rebuilt a PDF and attached it again, and
 * Review still opened the old one. The saved copy was right; the console kept
 * the signed URL of the copy it had opened before (a URL that names its copy,
 * whose bytes the browser keeps), and only a `review.updated` event dropped
 * it, which a page out of sight never hears. An open action shows what was
 * attached last, whatever this page missed.
 */
describe('a file attached again', () => {
  let dir: string, priorHome: string | undefined, close: () => Promise<void>;
  let page: Page, errors: string[], heard: number, store: Store, taskId: string;
  let attach: (files: Record<string, string>, actions: ReviewAction[]) => Promise<void>;
  let announce: () => Promise<void>;

  beforeEach(async () => {
    priorHome = process.env.KARMAX_HOME;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-reattach-'));
    process.env.KARMAX_HOME = dir;
    store = await Store.create(':memory:');
    const objects = new LocalObjectStore(path.join(dir, 'objects'));
    const tokens = new TokenAuthority(store);
    const authorization = await AuthorizationService.create(store);
    const worlds = new WorldRegistry();
    const project = await store.createProject('Papers');
    await seedProfiles(store, 'mock');
    const task = await store.createTask({ projectId: project.id, title: 'Rewrite the paper', workflow: 'just-do',
      workflowVersion: '1.0.0', params: { prompt: 'rewrite it' } });
    taskId = task.id;
    const world = await worlds.create('memory', { taskId, base: 'main' });
    const client = { workflow: { getHandle: () => ({ query: async () => (await store.getTask(taskId))?.lastView }),
      start: async () => ({}) } } as any;
    const api = new KarmaxApi({ store, tokens, worlds, client, authorization, taskQueue: 'test', contentDir: dir });
    const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, objects, bus: new KarmaxBus(),
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'review re-attach test' } });
    const running = await gateway.listen(await findFreePortFrom(49_120));
    const browser = await chromium.launch({ headless: true });
    close = async () => { await browser.close(); await running.close(); await store.close(); };
    const view: TaskView = { taskId, title: task.title, workflow: task.workflow, stage: 'done', status: 'done',
      state: {}, messages: [], actions: [], updatedAt: Date.now(), world: world.handle };
    await store.saveView(taskId, view);
    // What create_review_info does (onReviewInfo in runAgentTurn), but for telling open pages:
    // its files saved, which Artifacts changed recorded (each is new again then), its info kept.
    attach = async (files, actions) => {
      for (const [file, text] of Object.entries(files)) await world.writeFileBuffer!(file, Buffer.from(text));
      await preserveReviewArtifacts(store, objects, world, taskId, { actions });
      await recordArtifactChanges(store, taskId, { actions }, actions);
      await store.checkpointReviewInfo(taskId, { actions });
    };
    announce = async () => { await store.appendEvent({ type: 'review.updated', taskId, ts: Date.now(), payload: {} }); };

    await attach({ 'paper/main.pdf': pdf('Correction of the Ackermann example'), 'paper/note.md': 'First note', 'paper/chart.svg': svg(100) },
      [PAPER, NOTE, CHART]);
    page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    errors = [];
    heard = 0;
    page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => {
      if (String(payload).includes('"review.updated"')) heard++;
    }));
    page.on('pageerror', (error) => errors.push(error.message));
    // A finished task's review files are the Artifacts at the top of its Status tab, new to this reader.
    await page.goto(`${running.url}/personal/papers/tasks/${task.num}/status`);
    await page.getByRole('button', { name: PAPER.label, exact: true }).waitFor();
  }, 60_000);

  afterEach(async () => {
    await close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME;
    else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const viewer = () => page.locator('dialog.artifact-reader');
  const closeViewer = async () => {
    await page.keyboard.press('Escape');
    await expect.poll(() => viewer().count()).toBe(0);
    // A control ignores clicks while it shows its request as pending (180 ms at least).
    await expect.poll(() => page.locator('.action-pending').count()).toBe(0);
  };
  /** The PDF the viewer shows, as this browser reads it (its HTTP cache included), and its URL. */
  const openPaper = async () => {
    await page.getByRole('button', { name: PAPER.label, exact: true }).click();
    // Drawn by pdf.js from the URL its "Open in a new tab" names.
    await viewer().locator('.pdf-view:is([data-state="ready"], [data-state="error"])').waitFor();
    const url = await viewer().locator('[data-new-tab]').evaluate((el: any) => el.href);
    const text = await page.evaluate(async (src) => (await fetch(src)).text(), url);
    await closeViewer();
    return { url, text };
  };
  const thumbnailWidth = () => page.locator('.review-tile[data-tile="image"] img')
    .evaluateAll((images: any[]) => images.map((image) => image.naturalWidth));

  it('opens as attached last, in a page that showed the old one out of sight of the change', async () => {
    const before = await openPaper();
    expect(before.text).toContain('Correction of the Ackermann example');
    await expect.poll(thumbnailWidth).toEqual([100]);

    await page.evaluate(setHidden(true));
    await attach({ 'paper/main.pdf': pdf('Rebuilt'), 'paper/chart.svg': svg(200) }, [PAPER, NOTE, CHART]);
    await announce();
    await expect.poll(() => heard).toBe(1); // reached this page's socket, which a page out of sight does not act on
    await page.waitForTimeout(100);
    await page.evaluate(setHidden(false));

    const after = await openPaper();
    expect(after.text).toContain('Rebuilt');
    expect(after.url).not.toBe(before.url); // the browser may keep each copy's bytes
    await expect.poll(thumbnailWidth).toEqual([200]);
    expect(errors).toEqual([]);
  }, 60_000);

  it('opens as attached last, in a page no event ever reached', async () => {
    expect((await openPaper()).text).toContain('Correction of the Ackermann example');
    await page.getByRole('button', { name: NOTE.label, exact: true }).click();
    await expect.poll(() => viewer().locator('.artifact-reader-content').innerText()).toContain('First note');
    await closeViewer();

    // Attached in another order too: a tile opens its own file, not the one now in its place.
    await attach({ 'paper/main.pdf': pdf('Rebuilt'), 'paper/note.md': 'Second note' }, [NOTE, PAPER, CHART]);
    const after = await openPaper();
    expect(after.text).toContain('Rebuilt');
    await page.getByRole('button', { name: NOTE.label, exact: true }).click();
    await expect.poll(() => viewer().locator('.artifact-reader-content').innerText()).toContain('Second note');
    await closeViewer();
    // Unchanged, it keeps its URL, so the browser reuses the bytes it has.
    expect((await openPaper()).url).toBe(after.url);

    // Taken down meanwhile: said, rather than another file shown for it.
    await attach({}, [NOTE, CHART]);
    await page.getByRole('button', { name: PAPER.label, exact: true }).click();
    await expect.poll(() => page.locator('.toast').allInnerTexts()).toEqual([expect.stringContaining('no longer attached')]);
    expect(await viewer().count()).toBe(0);
    expect(errors).toEqual([]);
  }, 60_000);

  it('opens as attached last from the Files page\'s gallery', async () => {
    await page.goto(`${new URL(page.url()).origin}/personal/papers/files`);
    const open = async () => {
      await page.locator('.gallery-tile', { hasText: NOTE.label }).click();
      const text = await viewer().locator('.artifact-reader-content').innerText();
      await closeViewer();
      return text;
    };
    expect(await open()).toContain('First note');
    await attach({ 'paper/note.md': 'Second note' }, [NOTE, PAPER, CHART]);
    expect(await open()).toContain('Second note');
    expect(errors).toEqual([]);
  }, 60_000);

  it('shows its new thumbnail in an open page, keeping the row and an unchanged thumbnail', async () => {
    await expect.poll(thumbnailWidth).toEqual([100]);
    const image = page.locator('.review-tile[data-tile="image"] img');
    const rebuild = async (text: string) => {
      await attach({ 'paper/main.pdf': pdf(text) }, [PAPER, NOTE, CHART]);
      const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/tasks/${taskId}`);
      await announce();
      await refreshed;
      await page.waitForTimeout(300);
    };
    // Attached again, the PDF is new again and takes its place among the Artifacts as the latest change.
    await rebuild('Rebuilt');
    await image.evaluate((el: any) => { el.marker = 'first'; });
    // Rebuilt once more, the row and the chart's unchanged thumbnail stay as they are.
    await rebuild('Rebuilt again');
    expect(await image.evaluate((el: any) => el.marker)).toBe('first');

    await attach({ 'paper/chart.svg': svg(300) }, [PAPER, NOTE, CHART]);
    await announce();
    await expect.poll(thumbnailWidth).toEqual([300]);
    expect(errors).toEqual([]);
  }, 60_000);
});
