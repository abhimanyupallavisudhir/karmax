import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { WebSocket, WebSocketServer } from 'ws';
import { Store } from '../src/store/db.js';
import { BrowserHub } from '../src/gateway/browser-hub.js';
import { PersonDevices } from '../src/platform/person-devices.js';
import { PersonScreen, BUSY_MS, type ScreenIdentity } from '../src/platform/person-screen.js';
import { PersonScreenRoutes, screenAdmission } from '../src/gateway/person-screen-routes.js';
import { personDeviceUseKey, readDeviceUse } from '../src/scheduling/live-flow.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { deviceAskCall, deviceStepText } from '../src/domain/person-devices.js';
import { PERSON_ONLY_APPS, PERSON_SCREEN_MARK, SCRUBBED_TEXT, SCREEN_PROTOCOL, appSite, appSignInSites, loginFitsApp, screenFillField, scrubJsonl, scrubPersonScreenshots, scrubTree } from '../src/domain/person-screen.js';
import { scrubTurnSessions } from '../src/agent/session-scrub.js';
import { DESKTOP_TOOL_NAME, DESKTOP_TOOL_SCHEMA, desktopActionTitle, desktopToolSchema, forWorld, personScreenHandler } from '../src/agent/desktop-tool.js';
import { BROWSER_CLIENT_ID, CLI_CLIENT_ID, DESKTOP_CLIENT_ID } from '../src/auth/oauth-server.js';

/**
 * Computer use on a person's own screen (wiki features/person-computer-use), tavya's side: the device kind and its
 * step, the tool's schema and words, what crosses the screen socket (a fake tavya app over a real hub and a real
 * WebSocket), identity apps borrowed through the one identity request, one task at a time, Esc and the lock, and
 * screenshots removed from agents' sessions. The app itself is desktop/test/screen.test.cjs.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64').toString('base64');

describe('the screen as a person device', () => {
  it('its step names the account and the app’s switch, never a terminal command', () => {
    const never = deviceStepText({ kind: 'screen', cause: 'never', name: 'Ada', email: 'ada@x.io', selector: 'ada@x.io', severalAccounts: true });
    expect(never.title).toBe('Let agents use your screen');
    expect(never.how).toContain('**Ada** (ada@x.io)');
    expect(never.how).toContain('Let agents use this screen');
    expect(never.how).toContain('tavya.io/download');
    expect(never.command).toBeUndefined();
    const away = deviceStepText({ kind: 'screen', cause: 'away', name: 'Ada', selector: 'ada@x.io' });
    expect(away.title).toBe('Open the tavya app on your computer');
    const old = deviceStepText({ kind: 'screen', cause: 'too-old', name: 'Ada', selector: 'ada', version: '1.3.1', minVersion: '1.4.0', appVersion: '1.3.1' });
    expect(old).toMatchObject({ title: 'Update the tavya app' });
    expect(old.how).toContain('Check for updates');
    expect(deviceAskCall('screen')).toBe('desktop {screen: "person", action: "ask_person", why: "…"}');
  });
  it('only the person’s own desktop app sign-in, whole and made by them, may lend a screen', () => {
    const grant = (over: Record<string, unknown>) => ({ kind: 'app', clientId: DESKTOP_CLIENT_ID, ceiling: undefined, createdBy: { kind: 'user' }, ...over }) as any;
    expect(screenAdmission(grant({}))).toEqual({ ok: true });
    expect(screenAdmission(grant({ kind: 'cli', clientId: CLI_CLIENT_ID })).ok).toBe(false);
    expect(screenAdmission(grant({ kind: 'browser', clientId: BROWSER_CLIENT_ID })).ok).toBe(false);
    expect(screenAdmission(grant({ createdBy: { kind: 'agent' } }))).toMatchObject({ ok: false, refused: expect.stringContaining('lend this screen to agents') });
    expect(screenAdmission(grant({ ceiling: { level: 'read' } }))).toMatchObject({ ok: false, refused: expect.stringContaining('limited') });
  });
});

describe('the desktop tool', () => {
  it('is offered for the person’s screen only where it is rolled out, and keeps each rail’s schema shape', () => {
    const headless = { handle: { meta: {} } } as any;
    const desktop = { handle: { meta: { environmentFlavor: 'desktop' } }, desktop: () => ({}) } as any;
    const schemas = [{ name: 'x' }, DESKTOP_TOOL_SCHEMA];
    expect(forWorld(headless, schemas).map((s) => s.name)).toEqual(['x']);
    expect(forWorld(desktop, schemas)).toEqual(schemas);
    const person = forWorld(headless, schemas, { personScreen: true }).find((s) => s.name === DESKTOP_TOOL_NAME) as any;
    expect(person.parameters.properties.screen.enum).toEqual(['person']);
    expect(person.parameters.required).toEqual(['screen', 'action']);
    expect(person.parameters.properties.action.enum).toContain('ask_person');
    expect(person.description).toContain('Its browser windows are hidden');
    const both = forWorld(desktop, schemas, { personScreen: true }).find((s) => s.name === DESKTOP_TOOL_NAME) as any;
    expect(both.parameters.properties.screen.enum).toEqual(['own', 'person']);
    // The Messages API's and Codex's dynamic tools keep their own key for the schema.
    const messages = forWorld(headless, [{ name: DESKTOP_TOOL_NAME, description: '', input_schema: {} }], { personScreen: true })[0] as any;
    expect(messages.input_schema.properties.screen).toBeDefined();
    expect(messages.parameters).toBeUndefined();
    const codex = forWorld(headless, [{ name: DESKTOP_TOOL_NAME, description: '', inputSchema: {} }], { personScreen: true })[0] as any;
    expect(codex.inputSchema.properties.screen).toBeDefined();
    expect(desktopToolSchema({ own: true, person: false }).parameters.properties).not.toHaveProperty('screen');
  });
  it('says in the timeline whose screen it acted on', () => {
    expect(desktopActionTitle({ action: 'click', x: 3, y: 4 })).toBe('Desktop · Clicked (3, 4)');
    expect(desktopActionTitle({ screen: 'person', action: 'click', x: 3, y: 4 })).toBe('Person’s screen · Clicked (3, 4)');
    expect(desktopActionTitle({ screen: 'person', action: 'ask_person' })).toBe('Person’s screen · Asked to use the screen');
  });
  it('the person’s screenshot reaches the model as an image beside words carrying the marker', async () => {
    const calls: unknown[] = [];
    const handler = personScreenHandler(async (method, p, body) => {
      calls.push([method, p, body]);
      return { status: 'done', result: { done: 'click at (1, 2)', of: PERSON_SCREEN_MARK }, image: { data: PNG, mimeType: 'image/png' } };
    });
    const out = await handler({ screen: 'person', action: 'click', x: 1, y: 2 }) as any;
    expect(calls).toEqual([['POST', '/api/person-screen', { action: 'click', x: 1, y: 2 }]]);
    expect(out.images).toEqual([{ data: PNG, mimeType: 'image/png' }]);
    expect(out.text).toContain(PERSON_SCREEN_MARK);
    const refused = personScreenHandler(async () => ({ status: 'refused', code: 'browser', reason: 'use person_browser' }));
    expect(JSON.parse(await refused({ screen: 'person', action: 'click' }) as string)).toEqual({ status: 'refused', code: 'browser', reason: 'use person_browser' });
  });
});

describe('a saved login on the person’s screen: which app it is for', () => {
  it('every field but the user name and a one-time code is a secret, named by its own name (a PIN, a memorable word)', () => {
    expect(screenFillField('username')).toEqual({ secret: false, what: 'username' });
    expect(screenFillField('totp')).toEqual({ secret: false, what: 'one-time code' });
    expect(screenFillField('password')).toEqual({ secret: true, what: 'password' });
    expect(screenFillField('key')).toEqual({ secret: true, what: 'key' });
    expect(screenFillField('pin')).toEqual({ secret: true, what: 'pin' });
    expect(screenFillField('memorable_word')).toEqual({ secret: true, what: 'memorable word' });
    expect(screenFillField('Card number')).toEqual({ secret: true, what: 'Card number' });
    expect(screenFillField('__')).toEqual({ secret: true, what: 'secret' });
    // A field of the item's own (#1849): secret as the item says, by its own name.
    expect(screenFillField('pin', { name: 'PIN', secret: true })).toEqual({ secret: true, what: 'PIN' });
    expect(screenFillField('customer number', { name: 'Customer number', secret: false })).toEqual({ secret: false, what: 'Customer number' });
    expect(screenFillField('card number', { name: 'card number', secret: true })).toEqual({ secret: true, what: 'card number' });
  });
  it('an app named in its sites (any of the app’s names), or the app’s own sign-in site; never another', () => {
    const slack = { key: 'slack', name: 'Slack', ids: ['com.tinyspeck.slackmacgap'] };
    expect(appSignInSites(slack)).toEqual(['slack.com']);
    expect(loginFitsApp(['slack.com'], slack)).toEqual({ ok: true, by: 'slack.com' });
    expect(loginFitsApp(['acme.slack.com'], slack)).toEqual({ ok: true, by: 'acme.slack.com' });
    expect(loginFitsApp(['app:slack'], slack)).toEqual({ ok: true, by: 'app:slack' });
    expect(loginFitsApp(['App:com.tinyspeck.slackmacgap'], slack)).toMatchObject({ ok: true });
    // The same app on Windows (its executable) and Linux (its Flatpak id).
    expect(loginFitsApp(['slack.com'], { key: 'slack.exe', name: 'Slack', ids: ['slack.exe', 'slack'] })).toMatchObject({ ok: true });
    expect(loginFitsApp(['slack.com'], { key: 'com.slack.slack', name: 'com.slack.Slack' })).toMatchObject({ ok: true });
    // Not another app's site, nor a look-alike, nor a site many people's sites share.
    expect(loginFitsApp(['zoom.us'], slack)).toEqual({ ok: false, site: 'app:slack', signIn: ['slack.com'] });
    expect(loginFitsApp(['slack.com.evil.example', 'notslack.com'], slack)).toMatchObject({ ok: false });
    expect(loginFitsApp(['app:slack'], { key: 'gedit', name: 'Text Editor', ids: ['org.gnome.texteditor'] })).toMatchObject({ ok: false, site: 'app:text-editor', signIn: [] });
    // An app with no site of its own: only by name.
    const vpn = { key: 'com.fortinet.forticlient', name: 'FortiClient' };
    expect(loginFitsApp(['fortinet.com'], vpn)).toMatchObject({ ok: false, site: 'app:forticlient' });
    expect(loginFitsApp(['app:forticlient'], vpn)).toEqual({ ok: true, by: 'app:forticlient' });
    expect(appSite('FortiClient')).toBe('app:forticlient');
  });
  it('fill_credential says screen "person" only where the person’s screen is offered', () => {
    const fill = { name: 'fill_credential', description: 'Type a vault credential.', parameters: { type: 'object', properties: { item_id: { type: 'string' } } } };
    const headless = { handle: { meta: {} } } as any;
    expect(forWorld(headless, [fill])).toEqual([fill]);
    const offered = forWorld(headless, [fill], { personScreen: true })[0] as any;
    expect(Object.keys(offered.parameters.properties)).toEqual(['item_id', 'screen', 'x', 'y']);
    expect(offered.parameters.properties.screen.enum).toEqual(['person']);
    expect(offered.description).toMatch(/^Type a vault credential\. screen: "person".*app:<name>.*painted over/);
    const messages = forWorld(headless, [{ name: 'fill_credential', description: '', input_schema: { type: 'object', properties: {} } }], { personScreen: true })[0] as any;
    expect(messages.input_schema.properties.screen).toBeDefined();
    // The desktop tool points there, and never types into a password field itself.
    expect(desktopToolSchema({ own: false, person: true }).description).toContain('fill_credential {screen: "person"');
  });
});

describe('screenshots leave agents’ sessions when the turn ends', () => {
  const claudeLine = (mark: boolean) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [
    { type: 'text', text: `{"done":"screenshot"${mark ? `,"of":"${PERSON_SCREEN_MARK}"` : ''}}` },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] }] } });
  it('replaces the image beside the marker in Claude Code’s, Codex’s and MCP’s shapes, and nothing else', () => {
    const scrubbed = scrubJsonl([claudeLine(true), claudeLine(false), 'not json'].join('\n'));
    expect(scrubbed.replaced).toBe(1);
    const [person, own, other] = scrubbed.text.split('\n');
    expect(person).not.toContain(PNG);
    expect(person).toContain(SCRUBBED_TEXT);
    // A screenshot of the task's own computer stays.
    expect(own).toContain(PNG);
    expect(other).toBe('not json');
    const codex = { type: 'function_call_output', output: [{ type: 'input_text', text: `x ${PERSON_SCREEN_MARK}` }, { type: 'input_image', image_url: `data:image/png;base64,${PNG}` }] };
    expect(scrubPersonScreenshots(codex)).toBe(1);
    expect(codex.output[1]).toEqual({ type: 'input_text', text: SCRUBBED_TEXT });
    const mcp = { content: [{ type: 'text', text: PERSON_SCREEN_MARK }, { type: 'image', data: PNG, mimeType: 'image/png' }] };
    expect(scrubPersonScreenshots(mcp)).toBe(1);
    expect(JSON.stringify(mcp)).not.toContain(PNG);
  });
  it('rewrites only session files that hold one, written since the turn began', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrub-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'projects', 'p'), { recursive: true });
    const fresh = path.join(dir, 'projects', 'p', 'session.jsonl');
    const old = path.join(dir, 'projects', 'p', 'old.jsonl');
    const untouched = path.join(dir, 'projects', 'p', 'own.jsonl');
    fs.writeFileSync(fresh, `${claudeLine(true)}\n`);
    fs.writeFileSync(old, `${claudeLine(true)}\n`);
    fs.utimesSync(old, new Date(1000), new Date(1000));
    fs.writeFileSync(untouched, `${claudeLine(false)}\n`);
    const before = fs.statSync(untouched).mtimeMs;
    expect(scrubTree(dir, Date.now() - 60_000)).toEqual({ files: 1, replaced: 1 });
    expect(fs.readFileSync(fresh, 'utf8')).not.toContain(PNG);
    expect(fs.readFileSync(old, 'utf8')).toContain(PNG);
    expect(fs.statSync(untouched).mtimeMs).toBe(before);
  });
  it('the same file runs as a command inside a cloud computer', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrub-cli-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'a.jsonl'), `${claudeLine(true)}\n`);
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(process.execPath, [path.resolve('src/domain/person-screen-scrub.mjs'), dir, '0'], { encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual({ files: 1, replaced: 1 });
  });
  it('on the host it runs beside the app, never holding its event loop', async () => {
    // It reads every session file written in the last hour, whole: in tavya.io's worker that held the event loop
    // still for 1.3–1.5 s several times an hour (#1897).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrub-host-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'projects', 'p'), { recursive: true });
    const session = path.join(dir, 'projects', 'p', 'session.jsonl');
    fs.writeFileSync(session, `${claudeLine(true)}\n${claudeLine(false)}\n`);
    const inDir = (target: unknown) => typeof target === 'string' && target.startsWith(dir);
    const readdir = vi.spyOn(fs, 'readdirSync');
    const readFile = vi.spyOn(fs, 'readFileSync');
    const stat = vi.spyOn(fs, 'statSync');
    try {
      expect(await scrubTurnSessions({ configHome: dir, since: Date.now() })).toEqual({ files: 1, replaced: 1 });
      expect(readdir.mock.calls.filter(([target]) => inDir(target))).toEqual([]);
      expect(readFile.mock.calls.filter(([target]) => inDir(target))).toEqual([]);
      expect(stat.mock.calls.filter(([target]) => inDir(target))).toEqual([]);
    } finally {
      readdir.mockRestore(); readFile.mockRestore(); stat.mockRestore();
    }
    const [person, own] = fs.readFileSync(session, 'utf8').split('\n');
    expect(person).toContain(SCRUBBED_TEXT);
    expect(own).toContain(PNG);
  });
});

/** A fake tavya app on a real hub over a real WebSocket, and the service tavya runs for it. */
async function fixture(options: { flag?: boolean; lent?: string[]; borrow?: ScreenIdentity['borrow'] } = {}) {
  const store = await Store.create(':memory:');
  cleanups.push(() => store.close());
  store.connectUserNames(async () => [{ id: 'ada', name: 'Ada' }] as any);
  if (options.flag !== false) await setRolloutStage(store, 'person-screen', 'on');
  const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  await store.setOrganizationMembership(org, 'ada', 'member');
  const project = await store.createProject('Home', {}, org);
  const task = async (userId?: string) => store.createTask({ projectId: project.id, title: 'Tidy my files', workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '' }, ...(userId ? { createdBy: { kind: 'user' as const, userId } } : {}) });
  const woke: Array<{ taskId: string; text: string }> = [];
  const devices = new PersonDevices({ store, wake: async (taskId, text) => { woke.push({ taskId, text }); } });
  const lent = new Set(options.lent ?? []);
  const borrowed: unknown[] = [];
  const identity: ScreenIdentity = {
    lent: async () => [...lent],
    borrow: options.borrow ?? (async (args) => { borrowed.push(args); return { status: 'needs_approval', requestId: 'vreq_1' }; }),
  };
  let service!: PersonScreen;
  const grants = { authenticate: async (token: string) => token === 'tva_ada' ? { id: 'g1', userId: 'ada', kind: 'app', clientId: DESKTOP_CLIENT_ID, createdBy: { kind: 'user' } } : undefined,
    get: async (id: string) => id === 'g1' ? { id } : undefined } as any;
  let routes!: PersonScreenRoutes;
  const hub = new BrowserHub<'screen'>({ hello: (c) => routes.hubEvents(() => service).hello(c), message: (c, m) => routes.hubEvents(() => service).message(c, m),
    grantLive: (id) => routes.hubEvents(() => service).grantLive(id), closed: (c, close) => routes.hubEvents(() => service).closed(c, close),
    used: (c, taskId) => routes.hubEvents(() => service).used(c, taskId) });
  cleanups.push(() => hub.close());
  devices.setPresence('screen', (user) => hub.online(user, 'screen').filter((c) => c.helloAt !== undefined).map((c) => ({ user, kind: 'screen' as const, version: c.device.version })));
  service = new PersonScreen({ store, hub, devices, identity, wake: async (taskId, text) => { woke.push({ taskId, text }); } });
  routes = new PersonScreenRoutes({ grants, hub, service, store });
  // The gateway's upgrade, as server.ts does it.
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true, handleProtocols: PersonScreenRoutes.handleProtocols });
  server.on('upgrade', async (req, socket, head) => {
    if (!(await routes.upgradePrincipal(req))) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => routes.connection(ws, req));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => { wss.close(); server.close(() => resolve(undefined)); }));
  const port = (server.address() as { port: number }).port;
  /** The app: says hello, then answers each command with `answer` (what it received is kept). */
  const commands: any[] = [];
  let answer: (command: any) => Record<string, unknown> = () => ({ ok: true, data: { done: 'screenshot', window: { app: 'LibreOffice Calc', title: 'Budget.ods' },
    screenshot: { width: 1280, height: 800 }, image: PNG, mimeType: 'image/png' } });
  const app = async (token = 'tva_ada') => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/screen`, [SCREEN_PROTOCOL, token]);
    cleanups.push(() => ws.close());
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (message.type !== 'command') return;
      commands.push(message);
      ws.send(JSON.stringify({ type: 'result', id: message.id, ...answer(message) }));
    });
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); ws.once('unexpected-response', () => reject(new Error('refused'))); });
    ws.send(JSON.stringify({ type: 'hello', device: { id: 'thinkpad', browser: 'manyu-ThinkPad-T480 · GNOME on Wayland', version: 'desktop 1.4.0' } }));
    for (let i = 0; i < 100 && !hub.online('ada', 'screen').some((c) => c.helloAt !== undefined); i++) await new Promise((r) => setTimeout(r, 10));
    return ws;
  };
  return { store, task, service, hub, devices, woke, lent, borrowed, commands, app, port, answer: (fn: typeof answer) => { answer = fn; } };
}

describe('the person’s screen over the tavya app', () => {
  it('nothing until it is rolled out; a task acting for nobody has no screen', async () => {
    const off = await fixture({ flag: false });
    expect(await off.service.run({ taskId: (await off.task('ada')).id, args: { action: 'screenshot' } })).toMatchObject({ status: 'refused', code: 'unavailable' });
    const f = await fixture();
    expect(await f.service.run({ taskId: (await f.task()).id, args: { action: 'screenshot' } })).toMatchObject({ status: 'refused', code: 'no_person' });
  });
  it('an action reaches the app with the lent apps and the task, and comes back with its screenshot and the marker', async () => {
    const f = await fixture({ lent: ['app:org.mozilla.thunderbird'] });
    await f.app();
    const t = await f.task('ada');
    const answer = await f.service.run({ taskId: t.id, args: { action: 'click', x: 10, y: 20, screen: 'person', lent: ['app:evil'], task: { id: 'x' } } });
    expect(answer).toMatchObject({ status: 'done', image: { data: PNG, mimeType: 'image/png' },
      result: { done: 'screenshot', window: { app: 'LibreOffice Calc' }, of: PERSON_SCREEN_MARK, screen: expect.stringContaining('ThinkPad') } });
    expect((answer as any).result.image).toBeUndefined();
    // Only the action's own arguments are passed on; what the app is told beside them is tavya's, not the agent's.
    expect(f.commands).toHaveLength(1);
    expect(f.commands[0]).toMatchObject({ name: 'desktop', args: { action: 'click', x: 10, y: 20 }, lent: ['app:org.mozilla.thunderbird'], task: { id: t.id } });
    expect(f.commands[0].args).not.toHaveProperty('lent');
    expect(f.commands[0].args).not.toHaveProperty('screen');
    // The person's screen ran something for the task: its quota turns are a live flow now, as with their browser.
    expect(readDeviceUse(await f.store.kvGet(personDeviceUseKey(t.id)))).toMatchObject({ kind: 'screen' });
  });
  it('a CLI sign-in cannot connect as a screen', async () => {
    const f = await fixture();
    await expect(f.app('tva_nobody')).rejects.toThrow();
    expect(f.hub.online('ada', 'screen')).toEqual([]);
  });
  it('offline: the task waits for the screen, and its hello wakes it', async () => {
    const f = await fixture();
    const t = await f.task('ada');
    const answer = await f.service.run({ taskId: t.id, args: { action: 'screenshot' } });
    expect(answer).toMatchObject({ status: 'refused', code: 'offline' });
    expect((answer as any).reason).toContain('desktop {screen: "person", action: "ask_person"');
    expect((await f.devices.waitingFor(t.id)).map((w) => w.kind)).toEqual(['screen']);
    await f.app();
    for (let i = 0; i < 100 && !f.woke.length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(f.woke).toEqual([expect.objectContaining({ taskId: t.id })]);
  });
  it('ask_person opens the person’s one step for their screen', async () => {
    const f = await fixture();
    const t = await f.task('ada');
    const answer = await f.service.run({ taskId: t.id, args: { action: 'ask_person', why: 'to export the budget' } });
    expect(answer).toMatchObject({ status: 'done', result: { online: false, asked: true } });
    expect((await f.devices.openAsk('ada', 'screen'))?.tasks.map((x) => x.taskId)).toEqual([t.id]);
  });
  it('an app holding the person’s identity is borrowed through the one identity request, and the action is sent again once lent', async () => {
    const f = await fixture();
    await f.app();
    const t = await f.task('ada');
    f.answer((command) => command.lent.includes(appSite('org.mozilla.Thunderbird'))
      ? { ok: true, data: { done: 'click', image: PNG } }
      : { ok: false, code: 'needs_app', error: 'Thunderbird holds Ada’s identity', app: { key: 'org.mozilla.Thunderbird', name: 'Thunderbird' } });
    // Asked: the agent pauses until the person (or their Authorizer) answers.
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 1, y: 1, why: 'archive the newsletters' } }))
      .toMatchObject({ status: 'waiting', requestId: 'vreq_1', reason: expect.stringContaining('Thunderbird') });
    expect(f.borrowed).toEqual([expect.objectContaining({ owner: 'ada', taskId: t.id, app: { key: 'org.mozilla.Thunderbird', name: 'Thunderbird' }, why: 'archive the newsletters' })]);
    // Lent meanwhile (a yes): the next call goes through at once.
    f.lent.add(appSite('org.mozilla.Thunderbird'));
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 1, y: 1 } })).toMatchObject({ status: 'done' });
  });
  it('the Terminal is asked of the person alone, never their Authorizer, saying what lending it means; other apps are not', async () => {
    const f = await fixture();
    await f.app();
    const t = await f.task('ada');
    f.answer((command) => command.lent.includes('app:terminal') ? { ok: true, data: { done: 'typed 2 characters', image: PNG } }
      : { ok: false, code: 'needs_app', error: 'Terminal holds Ada’s identity', app: { key: 'terminal', name: 'Terminal' } });
    const asked = await f.service.run({ taskId: t.id, args: { action: 'type', text: 'ls' } }) as any;
    expect(asked).toMatchObject({ status: 'waiting', requestId: 'vreq_1' });
    expect(asked.reason).toMatch(/asked Ada \(only they can lend it\)/);
    expect(asked.reason).not.toMatch(/Authorizer/);
    expect(f.borrowed).toEqual([expect.objectContaining({ owner: 'ada', app: { key: 'terminal', name: 'Terminal' }, personOnly: true,
      note: 'Lending Terminal lends everything your account can do on this computer, tavya included. Only you can lend it.' })]);
    f.lent.add(appSite('terminal'));
    expect(await f.service.run({ taskId: t.id, args: { action: 'type', text: 'ls' } })).toMatchObject({ status: 'done' });
    // Mail goes the usual way (Authorizer first): no personOnly.
    f.answer(() => ({ ok: false, code: 'needs_app', app: { key: 'thunderbird', name: 'Thunderbird' } }));
    await f.service.run({ taskId: t.id, args: { action: 'click', x: 1, y: 1 } });
    expect(f.borrowed[1]).not.toHaveProperty('personOnly');
    expect(PERSON_ONLY_APPS).toEqual(new Set(['terminal']));
  });
  it('a yes given at once (lent already elsewhere) sends the action again; a no is said and not asked again', async () => {
    let yes = true;
    const f = await fixture({ borrow: async () => yes ? { status: 'granted' } : { status: 'denied' } });
    await f.app();
    const t = await f.task('ada');
    f.answer((command) => command.lent.length || !yes ? { ok: false, code: 'needs_app', app: { key: 'com.bank.app', name: 'Bank' } } : { ok: false, code: 'needs_app', app: { key: 'com.bank.app', name: 'Bank' } });
    // Granted but the app still refuses (it was not told): one retry, then said plainly, never a loop.
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 1, y: 1 } })).toMatchObject({ status: 'refused', code: 'failed' });
    expect(f.commands).toHaveLength(2);
    yes = false;
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 1, y: 1 } })).toMatchObject({ status: 'refused', code: 'declined', reason: expect.stringContaining('did not lend Bank') });
  });
  it('what is never done is refused with why, and browser windows point to person_browser', async () => {
    const f = await fixture();
    await f.app();
    const t = await f.task('ada');
    f.answer(() => ({ ok: false, code: 'blocked', error: 'That is tavya’s own window' }));
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 1, y: 1 } })).toMatchObject({ status: 'refused', code: 'blocked', reason: expect.stringContaining('tavya’s own window') });
    f.answer(() => ({ ok: false, code: 'browser' }));
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 1, y: 1 } })).toMatchObject({ status: 'refused', code: 'browser', reason: expect.stringContaining('person_browser') });
    f.answer(() => ({ ok: false, code: 'paused', resume_in: 4 }));
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 1, y: 1 } })).toMatchObject({ status: 'refused', code: 'paused', resume_in: 4, reason: expect.stringContaining('Ada is using the computer') });
  });
  it('Esc or a locked screen holds the task, and the app’s “available” wakes it', async () => {
    const f = await fixture();
    const ws = await f.app();
    const t = await f.task('ada');
    f.answer(() => ({ ok: false, code: 'stopped' }));
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 1, y: 1 } })).toMatchObject({ status: 'refused', code: 'stopped' });
    ws.send(JSON.stringify({ type: 'available' }));
    for (let i = 0; i < 100 && !f.woke.length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(f.woke).toEqual([expect.objectContaining({ taskId: t.id, text: expect.stringContaining('available to agents again') })]);
    // Woken once.
    ws.send(JSON.stringify({ type: 'available' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(f.woke).toHaveLength(1);
  });
  it('one task at a time per screen: another hears who has it', async () => {
    const f = await fixture();
    await f.app();
    const [a, b] = [await f.task('ada'), await f.task('ada')];
    expect(await f.service.run({ taskId: a.id, args: { action: 'screenshot' } })).toMatchObject({ status: 'done' });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    expect(await f.service.run({ taskId: b.id, args: { action: 'screenshot' }, signal: abort.signal })).toMatchObject({ status: 'refused', code: 'busy',
      reason: expect.stringContaining(`task #${a.num}`) });
    expect(BUSY_MS).toBe(30_000);
  });
});

/**
 * The real app's side on a real screen: desktop/src/plugins/screen.cjs (the switch's socket, as the tavya app runs it)
 * with the X11 backend on an Xvfb of its own, against tavya's screen service — the whole path an agent's call takes,
 * but the model and the Electron window. Skipped where Xvfb, openbox or xterm is missing.
 */
const hasBin = (bin: string) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
const x11Missing = process.platform !== 'linux' ? 'Linux' : ['Xvfb', 'openbox', 'xterm'].find((bin) => !hasBin(bin));
describe.skipIf(!!x11Missing)('the tavya app’s screen switch on a real X11 screen', () => {
  it('an agent’s click lands in an ordinary app and comes back with a screenshot; a browser is refused; an identity app is borrowed', async () => {
    const require = createRequire(import.meta.url);
    const { createScreen, createSharedScreen } = require('../desktop/src/plugins/screen.cjs');
    const { LinuxX11Screen } = require('../desktop/src/screen/linux-x11.cjs');
    const children: ChildProcess[] = [];
    cleanups.push(() => { for (const child of children) child.kill('SIGKILL'); });
    let display = '';
    for (let n = 150; n < 200; n++) if (!fs.existsSync(`/tmp/.X11-unix/X${n}`) && !fs.existsSync(`/tmp/.X${n}-lock`)) { display = `:${n}`; break; }
    const run = (bin: string, args: string[]) => { children.push(spawn(bin, args, { env: { ...process.env, DISPLAY: display }, stdio: 'ignore' })); };
    run('Xvfb', [display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp']);
    for (let i = 0; i < 300 && !fs.existsSync(`/tmp/.X11-unix/X${display.slice(1)}`); i++) await new Promise((r) => setTimeout(r, 50));
    run('openbox', []);
    await new Promise((r) => setTimeout(r, 800));
    run('xterm', ['-geometry', '80x24+0+0', '-title', 'Notes', '-e', 'sleep', '120']);
    run('xterm', ['-geometry', '40x10+700+0', '-name', 'chromium', '-class', 'Chromium', '-title', 'Bank — Chromium', '-e', 'sleep', '120']);
    run('xterm', ['-geometry', '40x10+700+400', '-name', 'thunderbird', '-class', 'thunderbird', '-title', 'Inbox', '-e', 'sleep', '120']);

    const f = await fixture();
    const shared = createSharedScreen({ settleMs: 100, open: async () => {
      const screen = await LinuxX11Screen.open({ display, self: 0, a11y: false });
      for (let i = 0; i < 300 && (await screen.windows()).length < 3; i++) await new Promise((r) => setTimeout(r, 50));
      return screen;
    } });
    const values: Record<string, any> = {};
    const app = createScreen({ origin: `http://127.0.0.1:${f.port}`, version: '1.4.0', label: 'ThinkPad', account: () => ({ id: 'ada' }),
      settings: { get: (k: string, d: unknown) => values[k] ?? d, set: (k: string, v: unknown) => { values[k] = v; } },
      deviceToken: { has: () => true, secure: () => true, accessToken: async () => 'tva_ada' }, shared, unavailable: () => undefined, onChange: () => {} });
    cleanups.push(() => app.stop());
    await app.set({ enabled: true });
    for (let i = 0; i < 200 && !f.hub.online('ada', 'screen').some((c) => c.helloAt !== undefined); i++) await new Promise((r) => setTimeout(r, 10));
    expect(app.view()).toMatchObject({ status: 'online', checked: true });
    const t = await f.task('ada');

    // The Notes window is a terminal: asked of the person alone, then lent.
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 100, y: 200 } })).toMatchObject({ status: 'waiting', requestId: 'vreq_1' });
    expect(f.borrowed).toEqual([expect.objectContaining({ owner: 'ada', app: { key: 'terminal', name: 'Terminal' }, personOnly: true })]);
    f.lent.add(appSite('terminal'));
    const clicked = await f.service.run({ taskId: t.id, args: { action: 'click', x: 100, y: 200 } }) as any;
    expect(clicked).toMatchObject({ status: 'done', result: { done: 'click at (100, 200)', window: { title: 'Notes' }, hidden: expect.stringMatching(/^Hidden from you: (?=.*Chromium)(?=.*Thunderbird)/),
      of: PERSON_SCREEN_MARK, screen: 'Ada’s screen (ThinkPad)' }, image: { mimeType: 'image/png' } });
    expect(Buffer.from(clicked.image.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
    expect(JSON.stringify(clicked.result)).not.toContain('Bank');

    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 900, y: 60 } })).toMatchObject({ status: 'refused', code: 'browser',
      reason: expect.stringContaining('person_browser') });
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 900, y: 460, why: 'file the receipts' } })).toMatchObject({ status: 'waiting', requestId: 'vreq_1' });
    expect(f.borrowed[1]).toEqual(expect.objectContaining({ owner: 'ada', app: { key: 'thunderbird', name: 'Thunderbird' }, why: 'file the receipts' }));
    f.lent.add(appSite('thunderbird'));
    expect(await f.service.run({ taskId: t.id, args: { action: 'click', x: 900, y: 460 } })).toMatchObject({ status: 'done', result: { window: { app: 'Thunderbird', title: 'Inbox' } } });
  }, 60_000);
});
