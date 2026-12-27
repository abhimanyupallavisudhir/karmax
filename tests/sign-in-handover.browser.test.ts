// Sign-in handover end to end (wiki features/browser-extension § Sign-in handover):
// real Temporal, worker and gateway with real identity; a person's real Chromium
// (headful, on a virtual display) with the unpacked tavya extension signed in
// through the real consent page; local HTTPS test sites; a task whose (mock)
// agent calls use_session; and the task's own browser, a second Chromium whose
// sites resolve to another address (127.0.0.2), as a task's computer would be
// another computer. The person opens the extension over their tab with its
// keyboard shortcut (which grants activeTab, as a click on its icon does),
// picks the task, and accepts Chrome's own permission prompt, all with real
// key presses (xdotool).
//
// Covers: only the site's cookies and its origin's storage are copied (another
// site's never), sealed in the browser (tavya stores ciphertext), Chrome's
// permissions dropped again; the agent told; the task's browser signed in by
// use_session from inside its computer, the site routed through the person's
// computer first; another task of theirs and another person's task cannot use
// it; a site that ties sessions to an address turns it away and is learned;
// taking it back from the extension deletes it and signs the task's browser
// out; "All my tasks"; and the task's end deletes what was given to it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page, type Worker } from 'playwright';
import { bootHarness, type Harness } from './helpers/harness.js';
import { launchChromium } from './helpers/browser.js';
import { IdentityService } from '../src/auth/identity.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { bundledExtensionId } from '../src/auth/browser-extension-ids.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import * as taskBrowser from '../src/autonomy/task-browser.js';
import { newId } from '../src/util/id.js';

const EXTENSION = path.resolve('browser-extension');
const SHOTS = process.env.KARMAX_SHOTS;
const tools = ['Xvfb', 'xdotool', 'openssl'].every((tool) => spawnSync('which', [tool]).status === 0);
if (!tools) console.warn('[sign-in-handover] skipped: needs Xvfb, xdotool and openssl (CI installs them)');

let h: Harness, gateway: Awaited<ReturnType<Harness['startGateway']>>, identity: IdentityService;
/** A second connection sees the extension's popup, which Playwright's own does not list. */
let personCdp: Browser | undefined;
let person: BrowserContext, task: Browser, xvfb: ChildProcess | undefined;
let worker: Worker;
let url = '', cookie = '', userId = '', display = '', devtools = '', personPort = 0, sitePort = 0, profile = '';
const servers: Array<http.Server | https.Server> = [];
const routed: Array<Record<string, unknown>> = [];
const previousGateway = process.env.KARMAX_GATEWAY_URL;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-handover-'));

/** The test sites. shop.test: signed in by an HttpOnly cookie, a domain cookie
 *  and a localStorage token together. other.test: another site the person is
 *  signed into (never copied). strict.test: ties a session to the address it
 *  signed in from, as banks and Google do. */
const sessions = new Map<string, { site: string; ip: string }>();
const TOKEN = `tok-${crypto.randomUUID()}`;
function handler(req: http.IncomingMessage, res: http.ServerResponse) {
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
  const ip = String(req.socket.localAddress ?? '').replace(/^::ffff:/, '');
  const cookies = Object.fromEntries(String(req.headers.cookie ?? '').split(/;\s*/).filter(Boolean).map((c) => c.split('=') as [string, string]));
  const name = host.split('.')[0]!;
  res.setHeader('content-type', 'text/html');
  if (req.url === '/login') {
    const sid = `${name}-${crypto.randomUUID()}`;
    sessions.set(sid, { site: host, ip });
    res.setHeader('set-cookie', [`${name}_sid=${sid}; Secure; HttpOnly; Path=/; Max-Age=3600`,
      ...(host === 'shop.test' ? ['shop_pref=dark; Domain=shop.test; Secure; Path=/; Max-Age=3600'] : [])]);
    res.end(`<!doctype html><script>localStorage.setItem('${name}_token', '${host === 'shop.test' ? TOKEN : 'x'}'); location.replace('/');</script>`);
    return;
  }
  const sid = cookies[`${name}_sid`];
  let known = sid ? sessions.get(sid) : undefined;
  if (known && host === 'strict.test' && known.ip !== ip) {
    // Moved to another address: signed out.
    res.setHeader('set-cookie', `${name}_sid=; Secure; HttpOnly; Path=/; Max-Age=0`);
    known = undefined;
  }
  const server = known?.site === host ? 'ada' : '';
  res.end(`<!doctype html><title>${host}</title><div id="who"></div><script>
    const local = localStorage.getItem('${name}_token');
    document.getElementById('who').textContent = ${JSON.stringify(server)} && (${JSON.stringify(host)} !== 'shop.test' || local === ${JSON.stringify(TOKEN)}) ? 'ada' : 'signed out';
  </script>`);
}

const describeIf = tools ? describe : describe.skip;
describeIf('sign-in handover', () => {
  beforeAll(async () => {
    // A virtual display: Chrome's permission prompt and the extension's popup are real windows.
    for (let n = 90; n < 110 && !xvfb; n++) {
      if (fs.existsSync(`/tmp/.X11-unix/X${n}`)) continue;
      xvfb = spawn('Xvfb', [`:${n}`, '-screen', '0', '1400x1000x24'], { stdio: 'ignore' });
      display = `:${n}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 800));

    spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=shop.test',
      '-keyout', path.join(dir, 'tls.key'), '-out', path.join(dir, 'tls.crt')], { stdio: 'ignore' });
    const tls = { key: fs.readFileSync(path.join(dir, 'tls.key')), cert: fs.readFileSync(path.join(dir, 'tls.crt')) };
    // The same sites on two addresses: the person's browser reaches them on 127.0.0.1, the task's on 127.0.0.2.
    const first = https.createServer(tls, handler);
    await new Promise<void>((resolve) => first.listen(0, '127.0.0.1', resolve));
    sitePort = (first.address() as AddressInfo).port;
    const second = https.createServer(tls, handler);
    await new Promise<void>((resolve) => second.listen(sitePort, '127.0.0.2', resolve));
    servers.push(first, second);
    // Stands in for the task computer's relay proxy (src/relay/world-proxy.mjs): records the sites routed through the person's
    // computer and answers as its `/route` does (`relay` a plain state; once an object here hid personal-website#9's "relay offline").
    const proxy = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const input = JSON.parse(body || '{}');
        routed.push(input);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, site: input.site, relay: 'online', message: `${input.site} now loads through “Ada’s laptop”.` }));
      });
    });
    await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(18233, '127.0.0.1', resolve); });
    servers.push(proxy);

    // The (mock) agent waits after tavya tells it a sign-in arrived, as it does after every message here.
    fs.writeFileSync(path.join(dir, 'mock-script.json'), JSON.stringify([{ match: 'gave this task their sign-in', directives: '@pause 60' }]));
    process.env.KARMAX_MOCK_SCRIPT = path.join(dir, 'mock-script.json');
    const port = await findFreePortFrom(49410);
    identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}` });
    h = await bootHarness('mock', undefined, { apiAuthorization: true });
    gateway = await h.startGateway({ identity, port });
    url = gateway.url;
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
    await setRolloutStage(h.store, 'person-browser', 'on');
    const setup = await fetch(`${url}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ name: 'Ada', email: 'ada@example.test', password: 'correct horse battery staple' }) });
    expect(setup.status).toBe(200);
    cookie = setup.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
    userId = ((await (await fetch(`${url}/api/session`, { headers: { cookie } })).json()) as { user: { id: string } }).user.id;

    // The task's computer's browser: another address for every *.test site.
    const cdpPort = await findFreePortFrom(49700);
    devtools = `http://127.0.0.1:${cdpPort}`;
    task = await launchChromium({ args: [`--remote-debugging-port=${cdpPort}`, '--host-resolver-rules=MAP *.test 127.0.0.2', '--ignore-certificate-errors'] });
    // Which browser is a task's: pinned, as the custody lookup needs a running agent.
    vi.spyOn(taskBrowser, 'localTaskBrowserUrl').mockImplementation(() => devtools);

    // The person's own browser, with the extension.
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-ext-person-'));
    personPort = await findFreePortFrom(49800);
    person = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: false, viewport: { width: 1200, height: 800 },
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, env: { ...process.env, DISPLAY: display },
      args: ['--no-sandbox', `--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`, `--remote-debugging-port=${personPort}`,
        '--host-resolver-rules=MAP *.test 127.0.0.1', '--ignore-certificate-errors'] });
    person.setDefaultTimeout(20_000);
    worker = person.serviceWorkers()[0] ?? await person.waitForEvent('serviceworker');
    const [name, value] = cookie.split('=');
    await person.addCookies([{ name: name!, value: value!, url }]);
  }, 180_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await personCdp?.close().catch(() => {});
    await person?.close().catch(() => {});
    await task?.close().catch(() => {});
    await gateway?.close();
    await h?.stop();
    await identity?.close();
    for (const server of servers) server.close();
    xvfb?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
    if (profile) fs.rmSync(profile, { recursive: true, force: true });
    if (previousGateway === undefined) delete process.env.KARMAX_GATEWAY_URL; else process.env.KARMAX_GATEWAY_URL = previousGateway;
    delete process.env.KARMAX_MOCK_SCRIPT;
  });

  const api = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${url}${route}`, { method, headers: { cookie, origin: url, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  const inExtension = <T>(fn: string): Promise<T> => (worker as any).evaluate(fn) as Promise<T>;
  const x = (...args: string[]) => { try { return execFileSync('xdotool', args, { env: { ...process.env, DISPLAY: display }, encoding: 'utf8' }).trim(); } catch (e) { return `(${(e as Error).message.split('\n')[0]})`; } };
  const windows = () => x('search', '--name', '.').split('\n').filter(Boolean).map((id) => `${id}:${x('getwindowname', id)}:${x('getwindowgeometry', id).replace(/\s+/g, ' ')}`);
  const key = (...keys: string[]) => execFileSync('xdotool', ['key', '--clearmodifiers', ...keys], { env: { ...process.env, DISPLAY: display } });
  const shot = async (page: Page, name: string) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };

  /** Open the extension over the person's tab as they would: its shortcut, which grants activeTab. */
  async function popupOver(tab: Page): Promise<Page> {
    await tab.bringToFront();
    await tab.waitForTimeout(300);
    key('alt+shift+y');
    let popup: Page | undefined;
    await expect.poll(async () => {
      // A fresh connection: one made before the popup opened does not list it.
      await personCdp?.close().catch(() => {});
      personCdp = await chromium.connectOverCDP(`http://127.0.0.1:${personPort}`);
      popup = personCdp.contexts().flatMap((c) => c.pages()).find((p) => p.url().endsWith('/popup.html'));
      return popup !== undefined;
    }, { timeout: 15_000 }).toBe(true);
    await popup!.locator('#stop').waitFor({ state: 'visible' });
    return popup!;
  }

  /** In the popup: give the site's sign-in to task #num, accepting Chrome's prompt (Allow is one Tab from Chrome's default, Cancel). */
  async function give(tab: Page, num: number, scope: 'task' | 'mine', shotName?: string) {
    const popup = await popupOver(tab);
    await popup.locator('#give-open').click();
    await popup.locator('#give-task').waitFor({ state: 'visible' });
    const value = await popup.locator('#give-task option').evaluateAll((options, n) =>
      (options as Array<{ textContent: string | null; value: string }>).find((o) => o.textContent!.startsWith(`#${n} `))?.value, num);
    await popup.locator('#give-task').selectOption(value!);
    await popup.locator('#give-scope').selectOption(scope);
    if (shotName) await popup.locator('body').screenshot({ path: path.join(SHOTS ?? dir, `${shotName}.png`) }).catch(() => {});
    // Chrome's prompt may close the popup during or right after the click: from here on, nothing waits on the popup.
    await popup.locator('#give-go').click().catch((error) => { if (!popup.isClosed()) throw error; });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    // Chrome's prompt belongs to the browser window; inspecting the popup can open a DevTools window that takes the keyboard.
    const browserWindow = windows().find((w) => / - (Google Chrome|Chromium)/.test(w) && !w.split(':')[1]!.startsWith('DevTools'))?.split(':')[0];
    if (browserWindow) x('windowfocus', '--sync', browserWindow);
    if (process.env.HANDOVER_DEBUG) console.log('windows at prompt', windows(), 'focus', x('getwindowfocus'));
    key('Tab');
    key('Return');
    // The outcome, from the popup if Chrome's prompt left it open (it may be hidden behind it), else from the extension.
    let outcome = '';
    await expect.poll(async () => {
      const status = popup.isClosed() ? undefined : await popup.locator('#give-done').evaluate((el) => /\b(ok|failed)\b/.test(el.className) ? el.textContent : '').catch(() => undefined);
      if (status) return (outcome = status);
      const kept = await inExtension<any>('chrome.storage.session.get("handover")');
      const done = kept.handover?.done;
      return (outcome = done ? (done.error ?? `Given to #${num}.`) : '');
    }, { timeout: 120_000 }).not.toBe('').catch(async (error) => {
      throw new Error(`${error.message}; extension: ${JSON.stringify(await inExtension('chrome.storage.session.get("handover")'))}`);
    });
    if (shotName && SHOTS && !popup.isClosed()) await popup.locator('body').screenshot({ path: path.join(SHOTS, `${shotName}-given.png`) }).catch(() => {});
    await popup.close().catch(() => {});
    return outcome;
  }

  it('gives one site’s sign-in to a running task, sealed; the task’s browser is signed in; taken back and ended, it is gone', async () => {
    // 1. The extension signs in through tavya's consent page.
    const signIn = await person.newPage();
    await signIn.goto(`chrome-extension://${bundledExtensionId()}/popup.html`);
    await signIn.locator('.server summary').click();
    await signIn.locator('#server').fill(url);
    const consent = person.waitForEvent('page');
    await signIn.locator('#sign-in').click();
    const window = await consent;
    await window.locator('#consent-allow').click();
    await signIn.locator('#stop').waitFor({ state: 'visible' });
    await signIn.close();

    // 2. The person is signed into three sites in their own browser.
    const mine = await person.newPage();
    for (const site of ['other', 'strict', 'shop']) {
      await mine.goto(`https://${site}.test:${sitePort}/login`);
      await expect.poll(() => mine.locator('#who').textContent()).toBe('ada');
    }

    // 3. Their task, running (its agent waits), in a project of theirs.
    const repo = await h.makeRepo(newId('handover'));
    const project = await h.store.createProject(newId('Handover'), { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
    await h.store.setProjectMembership(project.id, { kind: 'user', userId }, 'owner');
    const created = await api('POST', `/api/projects/${project.id}/tasks`, { title: 'Order the usual', workflow: 'software-dev',
      params: { 'agent:do': { provider: 'mock' }, prompt: '@pause 60' } });
    const view = async () => h.client.workflow.getHandle(created.id).query<any>('view');
    const replies = async () => (await view()).messages.filter((m: any) => m.role === 'agent' || m.role === 'assistant').map((m: any) => String(m.text));
    let seen = 0;
    const turn = async (text?: string) => {
      if (text) await h.client.workflow.getHandle(created.id).signal('followUp', { id: newId('f'), role: 'user', ts: Date.now(), text: `${text}\n@pause 60` });
      // The reply that answers it (the agent may first answer tavya's notice of a sign-in).
      const answered = (all: string[]) => all.slice(seen).find((reply) => !text || reply.includes('use_session: '));
      await expect.poll(async () => answered(await replies()) !== undefined, { timeout: 90_000 }).toBe(true);
      const all = await replies();
      const reply = answered(all)!;
      seen = all.indexOf(reply) + 1;
      return reply.split('\n').filter((line) => line.startsWith('use_session: ')).map((line) => JSON.parse(line.slice('use_session: '.length)));
    };
    await turn();

    // 4. Give shop.test's sign-in to the task: the popup, the task, Chrome's prompt.
    const given = await give(mine, created.num, 'task', 'popup-give');
    expect(given).toMatch(new RegExp(`Given to #${created.num}`));
    const listed = (await api('GET', '/api/user/browser')).signIns;
    expect(listed).toEqual([expect.objectContaining({ site: 'shop.test', scope: 'task', sealed: true, task: expect.objectContaining({ id: created.id }) })]);
    // Nothing stays granted.
    expect(await inExtension<any>('chrome.permissions.getAll()')).toMatchObject({ origins: [] });
    expect((await inExtension<any>('chrome.permissions.getAll()')).permissions).not.toContain('cookies');
    // tavya holds only ciphertext: no cookie or token of the site, nor anything of other.test.
    const vault = VaultItems.personal(h.store, h.broker, userId);
    const item = (await vault.list()).find((i) => i.handover?.site === 'shop.test')!;
    expect(item).toMatchObject({ type: 'session', ownerUserId: userId, domains: ['shop.test'], policy: { reveal: 'never' },
      sharing: { visibility: 'private' }, handover: { taskId: created.id, sealed: { kid: expect.any(String) } } });
    const stored = (await vault.readSecret(item, 'session'))!;
    expect(JSON.parse(stored)).toMatchObject({ v: 1, alg: 'ECDH-P256+HKDF-SHA256+A256GCM', kid: item.handover!.sealed!.kid });
    for (const secret of [...sessions.keys(), TOKEN, 'shop_sid', 'other', 'dark']) expect(stored).not.toContain(secret);
    // The task's computer keeps the private half, out of Git and checkpoints.
    const worldRoot = (await h.store.currentWorld(created.id))!.root!;
    expect(JSON.parse(fs.readFileSync(path.join(worldRoot, '.karmax-injection/handover/key.json'), 'utf8')).privateJwk.d).toBeTruthy();

    // 4b. Google's sign-in is never given: the popup says why in one line, before anything is asked or copied,
    // and offers what works instead (agents use it in this browser).
    await person.route(/^https:\/\/(www\.google\.co\.uk|www\.google\.com)\//, (route) => route.fulfill({ contentType: 'text/html', body: '<title>Google</title><p>Google</p>' }));
    const google = await person.newPage();
    await google.goto('https://www.google.co.uk/');
    const refusal = await popupOver(google);
    await refusal.locator('#give-open').click();
    await refusal.locator('#give-refused').waitFor({ state: 'visible' });
    expect(await refusal.locator('#give-refused-text').textContent()).toBe('Google signs out a sign-in moved to another browser, and may sign you out here too.');
    expect(await refusal.locator('#give-go').isVisible()).toBe(false);
    expect(await refusal.locator('#give-fields').isVisible()).toBe(false);
    if (SHOTS) await refusal.locator('body').screenshot({ path: path.join(SHOTS, 'popup-google-refused.png') }).catch(() => {});
    // What works instead: agents use it in this browser (they ask once to borrow it); the popup lends nothing itself.
    expect(await refusal.locator('#give-instead').isVisible()).toBe(true);
    expect((await api('GET', '/api/user/lent')).sites.map((s: any) => s.site)).not.toContain('google.co.uk');
    expect(await inExtension<any>('chrome.permissions.getAll()')).toMatchObject({ origins: [] });
    expect((await api('GET', '/api/user/browser')).signIns.map((g: any) => g.site)).toEqual(['shop.test']);
    await refusal.close().catch(() => {});
    await google.close();

    // 5. The agent was told, and uses it: its page on the site reloads signed in.
    await expect.poll(async () => (await view()).messages.some((m: any) => /gave this task their sign-in for \*\*shop\.test\*\*/.test(String(m.text))), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await replies()).length, { timeout: 90_000 }).toBeGreaterThan(seen);
    seen = (await replies()).length;
    const context = task.contexts()[0] ?? await task.newContext();
    const page = await context.newPage();
    await page.goto(`https://shop.test:${sitePort}/`);
    expect(await page.locator('#who').textContent()).toBe('signed out');
    routed.length = 0;
    let [used] = await turn('@tool use_session {"domain":"shop.test"}');
    expect(used).toMatchObject({ status: 'granted', site: 'shop.test', from: 'Ada', cookies: 2, localStorage: true, via: { through: 'Ada’s computer' } });
    expect(routed).toEqual([{ site: 'shop.test', through: 'relay' }]);
    await expect.poll(() => page.locator('#who').textContent()).toBe('ada');
    if (SHOTS) await shot(page, 'task-browser-signed-in');
    // Only shop.test's cookies came: other.test's and strict.test's never did.
    const cookies = await context.cookies();
    expect(cookies.map((c) => c.name).sort()).toEqual(['shop_pref', 'shop_sid']);

    // 6. No other task uses it: another of Ada's, or one of Bob's.
    await h.store.setOrganizationMembership(project.organizationId ?? 'org_personal', 'bob', 'member');
    const other = async (createdBy: string) => {
      const record = await h.store.createTask({ projectId: project.id, title: `other ${createdBy}`, workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
        createdBy: { kind: 'user', userId: createdBy } } as any);
      const token = (await h.tokens.mint({ taskId: record.id, projectId: project.id, organizationId: project.organizationId ?? 'org_personal',
        principal: `task:${record.id}`, profileId: 'test', ceiling: ['credential:read'], grantorCaps: ['credential:read'] })).token;
      const response = await fetch(`${url}/api/vault/session/use`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ domain: 'shop.test' }) });
      return response.json() as Promise<any>;
    };
    expect(await other(userId)).toMatchObject({ status: 'not_in_vault' });
    expect(await other('bob')).toMatchObject({ status: 'not_in_vault' });

    // 7. A site that ties a session to its address turns the moved one away; the next person is warned.
    const strictPage = await context.newPage();
    await strictPage.goto(`https://strict.test:${sitePort}/`);
    await mine.goto(`https://strict.test:${sitePort}/`);
    expect(await give(mine, created.num, 'task')).toMatch(/Given/);
    [used] = await turn('@tool use_session {"domain":"strict.test"}');
    expect(used).toMatchObject({ status: 'rejected', site: 'strict.test', why: expect.stringMatching(/removed 1 of the 1 restored cookies/) });
    expect(used.next).toMatch(/person_browser/);
    expect(await strictPage.locator('#who').textContent()).toBe('signed out');
    const popup = await popupOver(mine);
    await popup.locator('#give-open').click();
    await popup.locator('#give-risk').waitFor({ state: 'visible' });
    expect(await popup.locator('#give-risk-text').innerText()).toBe('Signed out when moved before');
    await popup.locator('#give-cancel').click();

    // 8. Taken back from the extension: deleted, and the task's browser is signed out of the site.
    await popup.locator('#given-panel summary').click();
    expect(await popup.locator('.given-row').count()).toBe(2);
    if (SHOTS) await popup.locator('body').screenshot({ path: path.join(SHOTS, 'popup-given.png') });
    await popup.locator('.given-row', { hasText: 'shop.test' }).locator('button').click();
    await expect.poll(async () => (await api('GET', '/api/user/browser')).signIns.map((g: any) => g.site)).toEqual(['strict.test']);
    await expect.poll(async () => (await context.cookies()).filter((c) => c.domain.endsWith('shop.test')).length).toBe(0);
    await expect.poll(() => page.locator('#who').textContent()).toBe('signed out');
    [used] = await turn('@tool use_session {"domain":"shop.test"}');
    expect(used).toMatchObject({ status: 'not_in_vault' });
    await popup.close();

    // 9. "All my tasks": kept by the vault; Ada's other tasks may use it, Bob's still not.
    await mine.goto(`https://shop.test:${sitePort}/`);
    expect(await give(mine, created.num, 'mine')).toMatch(/Given/);
    const kept = (await vault.list()).find((i) => i.handover?.site === 'shop.test')!;
    expect(kept.handover).not.toHaveProperty('taskId');
    expect(JSON.parse((await vault.readSecret(kept, 'session'))!)).toMatchObject({ version: 1, cookies: expect.any(Array) });
    expect(await other('bob')).toMatchObject({ status: 'not_in_vault' });
    expect((await other(userId)).status).not.toBe('not_in_vault');
    [used] = await turn('@tool use_session {"domain":"shop.test"}');
    expect(used).toMatchObject({ status: 'granted', site: 'shop.test' });
    await expect.poll(() => page.locator('#who').textContent()).toBe('ada');

    // 10. The task ends: what was given to it alone goes with it; "All my tasks" stays.
    await h.client.workflow.getHandle(created.id).signal('cancel');
    await expect.poll(async () => (await api('GET', '/api/user/browser')).signIns.map((g: any) => `${g.site}:${g.scope}`), { timeout: 90_000 })
      .toEqual(['shop.test:mine']);
    expect((await vault.list()).filter((i) => i.handover?.taskId === created.id)).toEqual([]);
    if (SHOTS) {
      const profilePage = await person.newPage();
      await profilePage.goto(`${url}/profile#browser`);
      const card = profilePage.locator('[data-personal="browser"]');
      await card.waitFor();
      await card.scrollIntoViewIfNeeded();
      await profilePage.waitForTimeout(400);
      await card.screenshot({ path: path.join(SHOTS, 'profile-sign-ins.png') });
      await profilePage.close();
    }
  }, 600_000);
});
