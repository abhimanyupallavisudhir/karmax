import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { consoleRequest, launchApp, launchChromium, openConsole, stopEmbeddedTemporal, type AppProcess } from './helpers/browser.js';
import { ensureIdentity, gitOrThrow } from '../src/world/git.js';

// A console tab out of sight, or whose socket dropped, catches up on return
// (task #1111; wiki features/live-updates § Catching up). It used to drop every
// live message while hidden and read part of its page again when shown — not
// the sidebar's project names, not what a dropped socket's notices said — and
// a reconnect re-read everything at once, whatever had changed.
//
// On the installed app (src/main.ts, embedded Temporal, mock agent): one task
// page, out of sight and then offline, while the agent answers, attaches review
// info and asks with a form, and someone else adds a to-do, sets the priority,
// renames the project and saves a draft. Shown again (reconnected), the page is
// what a fresh tab shows, and it got there in a handful of requests.
const PASSWORD = 'long-home-password';
const WebSocket_OPEN = 1;
let browser: Browser;
let root: string;
let app: AppProcess | undefined;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-catch-up-'));
  browser = await launchChromium();
});
afterAll(async () => {
  await app?.stop();
  await stopEmbeddedTemporal(path.join(root, 'home'));
  await browser?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

// A catch-up's reads that were not needed: the history read again, or a read
// made twice (but the counts', read again once the ask on screen is marked read).
const coalesced = (calls: string[]) => calls.filter((call, index) => call.startsWith('GET ')
  && (/^GET \/api\/tasks\/[^/]+\/events$/.test(call) || (calls.indexOf(call) !== index && !call.endsWith('/search'))));

// What a person sees of the task page and the sidebar, without the clock's words.
const snapshot = (page: Page) => page.evaluate<Record<string, string | undefined>>(String.raw`(() => {
  const text = (selector) => [...document.querySelectorAll(selector)].map((el) => el.innerText).join('\n')
    .replace(/\b(?:just now|\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hour|hours|d|day|days)( ago)?|yesterday|today)\b/gi, '·')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?\b/gi, '·')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  const bell = document.querySelector('#bell-badge');
  return {
    rail: text('#rail'),
    bell: bell?.classList.contains('hidden') ? '' : bell?.textContent,
    priority: document.querySelector('select.org-priority')?.value,
    page: text('#main'),
    address: location.pathname,
  };
})()`);

it('a hidden tab, and one whose socket dropped, catch up to what a fresh tab shows, in a few requests', async () => {
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const repo = path.join(root, 'website');
  await gitOrThrow(root, ['init', '-q', '-b', 'main', repo]);
  await ensureIdentity(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# website\n');
  await gitOrThrow(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-q', '-m', 'init']);
  app = await launchApp(home);
  const A = await openConsole(browser, { viewport: { width: 1280, height: 900 } });
  const { context, step } = A;
  await step('create the administrator on the fresh install', async () => {
    await A.page.goto(app!.url);
    await A.page.getByLabel('Name').fill('Hana Home');
    await A.page.getByLabel('Email').fill('hana@example.test');
    await A.page.getByLabel('Password (10+ characters)').fill(PASSWORD);
    await A.page.locator('#setup-btn').click();
    await A.page.locator('#new-project').waitFor();
  });
  // Every live socket the page opens, and a switch that keeps new ones from connecting.
  await A.page.addInitScript(`{
    const Native = WebSocket;
    const sockets = window.liveSockets = [];
    window.WebSocket = class extends Native {
      constructor(url, protocols) {
        super(window.gatewayDown && String(url).includes('/ws?') ? 'ws://127.0.0.1:9/down' : url, protocols);
        if (String(url).includes('/ws')) sockets.push(this);
      }
    };
  }`);
  const request = (method: string, route: string, body?: unknown) => consoleRequest(context, app!.url, method, route, body);
  const project = await request('POST', '/api/projects', { name: 'Website',
    config: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } });
  const task = await request('POST', `/api/projects/${project.id}/tasks`, { title: 'Write the report', workflow: 'software-dev',
    prompt: '@say First draft is in.\n@pause 120' });
  const view = () => request('GET', `/api/tasks/${task.id}`);
  // The task's log has stopped growing: its turn's last events (review.built and the views after it, which can
  // come after it shows as waiting) are out, so what a page reads after this is what it missed, not what happens next.
  const settled = async () => {
    let seen = -1;
    for (;;) {
      const events = await request('GET', `/api/tasks/${task.id}/events`);
      const last = Number((Array.isArray(events) ? events : events.events).at(-1)?.seq ?? 0);
      if (last === seen) return;
      seen = last;
      await A.page.waitForTimeout(1_500);
    }
  };
  const say = (text: string) => request('POST', `/api/tasks/${task.id}/signal`, { signal: 'followUp', role: 'do', text });
  const taskUrl = `${app.url}/personal/website/tasks/${task.num}`;
  const within = { timeout: 60_000 };

  // Every request the tab makes, and a wait until it has made none for a while.
  const calls: string[] = [];
  A.page.on('request', (req) => {
    const url = new URL(req.url());
    // The For me count (bell, tab title) is a count-only search: name it apart from a list's.
    if (url.pathname.startsWith('/api/')) calls.push(`${req.method()} ${url.pathname}${url.searchParams.get('countBy') ? ' (count)' : ''}`);
  });
  const quiet = async (page: Page, list: string[]) => {
    let seen = -1;
    while (seen !== list.length) { seen = list.length; await page.waitForTimeout(2_500); }
  };
  // What a fresh tab shows of the same page, once it has read everything.
  const fresh = async (projectName: string) => {
    const B = await context.newPage();
    const own: string[] = [];
    B.on('request', (req) => { if (new URL(req.url()).pathname.startsWith('/api/')) own.push(req.url()); });
    // The task's address as it is now: its project's follows the project's name.
    await B.goto(`${app!.url}/personal/${projectName.toLowerCase()}/tasks/${task.num}`);
    await B.locator('#ck-thread').waitFor();
    await quiet(B, own);
    const shown = await snapshot(B);
    await B.close();
    return shown;
  };

  await step('the task page is open and its agent has answered', async () => {
    await A.page.goto(taskUrl);
    await expect.poll(async () => (await view()).status, within).toBe('waiting');
    await expect.poll(() => A.page.locator('#ck-thread').innerText(), within).toContain('First draft is in.');
    await quiet(A.page, calls);
  });
  calls.splice(0);

  // ── out of sight ──────────────────────────────────────────────────────────
  await A.page.evaluate(`{
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.pageHidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window.pageHidden ? 'hidden' : 'visible') });
    window.pageHidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
  }`);
  const draft = await step('while hidden: the agent works and asks; others write', async () => {
    await say('@step command Built the report :: make report\n@review Report attached\n'
      + '@say Report is ready.\\n```form\\n{"label":"Ship it?","options":["Yes","No"]}\\n```\n@pause 120 :: input -- Ship it?');
    await request('POST', `/api/tasks/${task.id}/todos`, { title: 'Proofread the summary', owner: 'you' });
    await request('PUT', `/api/tasks/${task.id}/priority`, { priority: 4 });
    await request('PATCH', `/api/projects/${project.id}`, { name: 'Storefront' });
    const made = await request('POST', `/api/projects/${project.id}/tasks`, { title: 'Offline mode', prompt: 'later', workflow: 'software-dev', draft: true });
    await expect.poll(async () => (await view()).waitingFor?.kind, within).toBe('human');
    return made;
  });
  // A hidden tab reads only its inbox and the For me count its title shows: nothing else until it is looked at.
  await quiet(A.page, calls);
  const hiddenCalls = calls.splice(0);
  expect(hiddenCalls.filter((call) => !call.startsWith('GET /api/inbox') && call !== 'GET /api/search (count)')).toEqual([]);

  const [shown, freshShown] = await step('shown again, it shows what a fresh tab shows', async () => {
    await A.page.evaluate("window.pageHidden = false; document.dispatchEvent(new Event('visibilitychange'))");
    await quiet(A.page, calls);
    const expected = await fresh('Storefront');
    expect(expected.page).toContain('Report is ready.');
    expect(expected.rail).toContain('Storefront');
    return [await snapshot(A.page), expected];
  });
  expect(shown).toEqual(freshShown);
  const shownCalls = calls.splice(0);
  // What it read: what changed, each once — never its whole history again.
  expect(coalesced(shownCalls)).toEqual([]);

  // ── offline ───────────────────────────────────────────────────────────────
  // The network goes: the socket closes and no new one connects until it is back.
  await A.page.evaluate('window.gatewayDown = true; window.liveSockets.at(-1).close()');
  await step('while offline: the agent answers the form, others write', async () => {
    await say('@say Shipped.\n@pause 120');
    await request('PUT', `/api/tasks/${task.id}/priority`, { priority: 1 });
    await request('PATCH', `/api/projects/${project.id}`, { name: 'Shopfront' });
    await request('DELETE', `/api/tasks/${draft.id}`);
    const { items } = await request('GET', `/api/tasks/${task.id}/todos`);
    await request('PATCH', `/api/tasks/${task.id}/todos/${items.find((item: any) => item.title === 'Proofread the summary').id}`, { done: true });
    await expect.poll(async () => { const v = await view(); return v.status === 'waiting' && JSON.stringify(v).includes('Shipped.'); }, within).toBe(true);
    await settled();
    // The gateway's log has passed all of it (it polls every 500 ms).
    await A.page.waitForTimeout(1_000);
  });
  await quiet(A.page, calls);
  calls.splice(0);
  const [back, freshBack] = await step('back online, it shows what a fresh tab shows', async () => {
    await A.page.evaluate("window.gatewayDown = false; window.dispatchEvent(new Event('online'))");
    await expect.poll(() => A.page.evaluate('window.liveSockets.at(-1).readyState')).toBe(WebSocket_OPEN);
    await quiet(A.page, calls);
    const expected = await fresh('Shopfront');
    expect(expected.page).toContain('Shipped.');
    expect(expected.rail).toContain('Shopfront');
    return [await snapshot(A.page), expected];
  });
  expect(back).toEqual(freshBack);
  const reconnectCalls = calls.splice(0);
  expect(coalesced(reconnectCalls)).toEqual([]);
  console.log(`catch-up requests — shown again: ${shownCalls.length} (${shownCalls.join(', ')}); reconnected: ${reconnectCalls.length} (${reconnectCalls.join(', ')})`);
  expect(A.errors).toEqual([]);
}, 420_000);
