import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';

declare const window: any, document: any, requestAnimationFrame: any;

/**
 * One click takes a Status item away at once, and it stays away (task #1602,
 * wiki features/task-status § One click), through the real gateway, API,
 * store and console in Chromium. The owner's report (2026-12-18): a ticked
 * item "doesn't disappear until I click it several times". On tavya.io a read
 * of the CEO's card takes 1.5–3.2 s and its page re-reads at every publish and
 * every update_status, so a read begun before the tick's save landed after it
 * and brought the item back for ~2 s. Here reads are slowed the same way and
 * the agent writes and publishes in the same moment as the tick.
 * KARMAX_SCREENSHOT_DIR=<dir> writes a failed save's line on the card and the phone.
 */

type Fixture = Awaited<ReturnType<typeof start>>;
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

async function start() {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-one-click-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const worlds = new WorldRegistry();
  const project = await store.createProject('Release');
  await seedProfiles(store, 'mock');
  const client = { workflow: { getHandle: () => ({ query: async () => undefined, signal: async () => {} }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, authorization, taskQueue: 'test', contentDir: dir });
  const task = await store.createTask({ projectId: project.id, title: 'Run the company', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'Run the company', 'agent:do': { provider: 'mock' } } });
  await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', branch: `tavya/${task.id}`, targetBranch: 'main', state: {},
    messages: [{ id: 'm0', role: 'user', text: 'Run it', ts: 1 }], stage: 'do', status: 'active', updatedAt: 10,
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }] } as any);
  const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  for (let i = 0; i < 12; i++) await api.addTodo(agent, task.id, { id: `q${i}`, title: `Question ${i}?`, section: 'answers', body: `Answer ${i}.` });
  await api.addTodo(agent, task.id, { id: 'dns', title: 'Add the DNS record', section: 'you', body: 'A TXT record at the registrar.' });
  await api.addTodo(agent, task.id, { id: 'deploy', title: 'Deploy it', status: 'working' });
  // tavya.io: the CEO's card is read early in a 1.5–3.2 s read, so it is that old when it lands.
  const slow = { ms: 0 };
  const getTaskView = api.getTaskView.bind(api);
  (api as any).getTaskView = async (...args: any[]) => {
    const view = await (getTaskView as any)(...args);
    if (slow.ms) await new Promise((resolve) => setTimeout(resolve, slow.ms));
    return view;
  };
  const bus = new KarmaxBus();
  store.onEventRecorded((event) => bus.emit(event));
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus,
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'one click test' } });
  const running = await gateway.listen(await findFreePortFrom(49385));
  let step = 0;
  // The agent at work: an update_status, and the publish that makes every open page read the task again.
  const agentWrites = async () => {
    step++;
    await api.addTodo(agent, task.id, { id: 'deploy', title: 'Deploy it', body: `Step ${step}.` });
    await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: Date.now(), payload: { stage: 'do', status: 'active' } } as any);
  };
  return {
    api, store, task, agent, slow, agentWrites, url: `${running.url}/personal/release/tasks/${task.num}`,
    async close() {
      await running.close();
      await store.close();
      if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Every save of a seen mark or tick the page sends.
function saves(page: Page) {
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET' && /\/status\/(seen|[^/]+)$/.test(new URL(request.url()).pathname)) sent.push(`${request.method()} ${new URL(request.url()).pathname.replace(/^.*\/status/, '/status')}`);
  });
  return sent;
}

// Watch, frame by frame, whether `selector` is on the page: when it went, and whether it ever came back.
async function watch(page: Page, selector: string) {
  await page.evaluate((sel) => {
    const w = window as any;
    w.__watch = { frames: [] as Array<[number, boolean]>, t0: performance.now(), on: true };
    const tick = () => { if (!w.__watch.on) return; w.__watch.frames.push([performance.now() - w.__watch.t0, !!document.querySelector(sel)]); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }, selector);
  return async () => page.evaluate(() => {
    const w = window as any;
    w.__watch.on = false;
    const frames: Array<[number, boolean]> = w.__watch.frames;
    const gone = frames.findIndex(([, shown]) => !shown);
    return { goneAfterMs: gone < 0 ? null : Math.round(frames[gone]![0]), cameBack: gone >= 0 && frames.slice(gone).some(([, shown]) => shown), frames: frames.length };
  });
}

const cardRow = (id: string) => `#task-status .status-sec > .todo-list:not(.todo-done-list) [data-todo-id="${id}"]`;
const tabRow = (id: string) => `#status-tab .todo-ov-item[data-todo-id="${id}"]`;

// A tick while a read begun before it is on its way and the agent writes and publishes: gone at once, never back, one save.
async function tickDuringRace(f: Fixture, page: Page, row: string, click: () => Promise<void>) {
  const sent = saves(page);
  f.slow.ms = 1500;
  await f.agentWrites();
  await page.waitForTimeout(300); // the page's re-read has begun, and will land after the save
  const done = await watch(page, row);
  const clicked = click();
  await new Promise((resolve) => setTimeout(resolve, 80));
  await f.agentWrites(); // and another update_status and publish, in the same moment
  await clicked;
  await page.waitForTimeout(5000); // both reads land, and whatever they bring
  const seen = await done();
  f.slow.ms = 0;
  return { ...seen, sent };
}

it('side card: one ✓ hides the answer at once and no read begun before it brings it back', async () => {
  const f = await start();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(f.url);
    await page.locator(cardRow('q0')).waitFor();
    await page.locator(cardRow('q0')).hover();
    const result = await tickDuringRace(f, page, cardRow('q0'), () => page.locator(`${cardRow('q0')} [data-status-seen="q0"]`).click());
    expect(result.goneAfterMs).not.toBeNull();
    expect(result.goneAfterMs!).toBeLessThan(300);
    expect(result.cameBack).toBe(false);
    expect(result.sent).toEqual(['POST /status/seen']);
    // A Needs-you step ticked in the same race stays ticked.
    const step = await tickDuringRace(f, page, `#task-status .status-sec[data-section="you"] > .todo-list:not(.todo-done-list) [data-todo-id="dns"]`,
      () => page.locator('#task-status [data-todo-tick="dns"]').click());
    expect(step.goneAfterMs!).toBeLessThan(300);
    expect(step.cameBack).toBe(false);
    expect(step.sent).toEqual(['PATCH /status/dns']);
    expect((await f.api.listTodos(f.agent, f.task.id)).items.find((item) => item.id === 'dns')).toMatchObject({ done: true });
    expect(errors).toEqual([]);
  } finally { await f.close(); }
}, 90_000);

it('Status tab: one ✓ hides the answer at once and it stays away', async () => {
  const f = await start();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await page.goto(`${f.url}/status`);
    await page.locator(tabRow('q1')).waitFor();
    await page.locator(tabRow('q1')).hover();
    const result = await tickDuringRace(f, page, tabRow('q1'), () => page.locator(`${tabRow('q1')} [data-status-seen="q1"]`).click());
    expect(result.goneAfterMs!).toBeLessThan(300);
    expect(result.cameBack).toBe(false);
    expect(result.sent).toEqual(['POST /status/seen']);
  } finally { await f.close(); }
}, 90_000);

it('phone: Mark as seen in the Status tab hides the answer at once and it stays away', async () => {
  const f = await start();
  try {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
    await page.goto(f.url);
    await page.locator('#status-peek').click();
    await page.locator(tabRow('q2')).waitFor();
    await page.locator(`${tabRow('q2')} .todo-ov-title`).click(); // opens it: Mark as seen is at its foot
    const result = await tickDuringRace(f, page, tabRow('q2'), () => page.locator(`${tabRow('q2')} .todo-detail-foot [data-status-seen="q2"]`).tap());
    expect(result.goneAfterMs!).toBeLessThan(300);
    expect(result.cameBack).toBe(false);
    expect(result.sent).toEqual(['POST /status/seen']);
  } finally { await f.close(); }
}, 90_000);

it('side card: a press and release that straddle a repaint of the card are one click', async () => {
  const f = await start();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    const sent = saves(page);
    await page.goto(f.url);
    const button = page.locator(`${cardRow('q3')} [data-status-seen="q3"]`);
    await page.locator(cardRow('q3')).hover();
    const box = (await button.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    // The agent adds an item below this one (its work, after Answers; a new answer would go on top, wiki
    // features/task-status § Order, and move the row): the card is drawn again under the pressed button.
    await f.api.addTodo(f.agent, f.task.id, { id: 'late', title: 'A late step', section: 'work', status: 'working' });
    await f.store.appendEvent({ taskId: f.task.id, type: 'view.updated', ts: Date.now(), payload: { stage: 'do', status: 'active' } } as any);
    await page.locator(cardRow('late')).waitFor();
    await page.mouse.up();
    await page.locator(cardRow('q3')).waitFor({ state: 'detached' });
    expect(sent).toEqual(['POST /status/seen']);
  } finally { await f.close(); }
}, 60_000);

it('a save that fails puts the item back with its error and Retry; Retry saves it', async () => {
  const f = await start();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await page.goto(f.url);
    let refuse = true;
    await page.route('**/status/seen', (route) => refuse
      ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'The database is away. Try again.' }) })
      : route.continue());
    await page.locator(cardRow('q4')).hover();
    await page.locator(`${cardRow('q4')} [data-status-seen="q4"]`).click();
    const line = page.locator(`${cardRow('q4')} .status-save-error`);
    await line.waitFor();
    expect(await line.locator('.status-save-error-text').innerText()).toBe('The database is away. Try again.');
    if (process.env.KARMAX_SCREENSHOT_DIR) await page.locator('#task-status').screenshot({ path: path.join(process.env.KARMAX_SCREENSHOT_DIR, 'status-save-failed-card.png') });
    refuse = false;
    await line.locator('[data-status-retry="q4"]').click();
    await page.locator(cardRow('q4')).waitFor({ state: 'detached' });
    await expect.poll(async () => page.locator('.status-save-error').count()).toBe(0);
  } finally { await f.close(); }
}, 60_000);

it('a save with no answer in 15 s puts the item back with Retry, never hidden for good', async () => {
  const f = await start();
  try {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
    await page.goto(`${f.url}/status`);
    let hang = true;
    await page.route('**/status/seen', (route) => { if (!hang) return route.continue(); /* never answered */ });
    await page.locator(tabRow('q5')).waitFor();
    await page.locator(`${tabRow('q5')} .todo-ov-title`).click();
    const t0 = Date.now();
    await page.locator(`${tabRow('q5')} .todo-detail-foot [data-status-seen="q5"]`).tap();
    await page.locator(tabRow('q5')).waitFor({ state: 'detached' });
    const line = page.locator(`${tabRow('q5')} .status-save-error`);
    await line.waitFor({ timeout: 20_000 });
    const waited = Date.now() - t0;
    expect(waited).toBeGreaterThanOrEqual(14_500);
    expect(waited).toBeLessThan(19_000);
    expect(await line.locator('.status-save-error-text').innerText()).toBe('Not saved: no answer');
    if (process.env.KARMAX_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.KARMAX_SCREENSHOT_DIR, 'status-save-timeout-phone.png') });
    hang = false;
    await line.locator('[data-status-retry="q5"]').tap();
    await page.locator(tabRow('q5')).waitFor({ state: 'detached' });
    await page.waitForTimeout(500);
    expect(await page.locator(tabRow('q5')).count()).toBe(0);
  } finally { await f.close(); }
}, 60_000);
