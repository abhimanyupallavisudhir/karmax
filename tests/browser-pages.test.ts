import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { BrowserHub, type BrowserConnection, type BrowserKind } from '../src/gateway/browser-hub.js';
import { BrowserPages, DRIVE_VERSIONS, REVEAL_VERSIONS, type KnownBrowser, noteTabLinks, resolveTaskTabLinks, tabAttachment, tabNoticeKey, taskAddress, taskTabs, updateText } from '../src/platform/browser-pages.js';
import { withTabLinks } from '../src/platform/person-browser.js';
import { PersonBrowserRoutes } from '../src/gateway/person-browser-routes.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { tabAnchor } from '../src/domain/console-links.js';
import { versionAtLeast } from '../src/domain/person-devices.js';
import manifest from '../browser-extension/manifest.json' with { type: 'json' };
import cli from '../cli/package.json' with { type: 'json' };
import desktop from '../desktop/package.json' with { type: 'json' };

/**
 * Show tab (task #1758, wiki features/browser-extension § Show tab): a task's pages in its
 * person's own browser, listed for that person only, and brought to the front on their click
 * through a `reveal` message the browser answers. When it cannot be, one line says why: the
 * tab was closed, the browser is offline or too old to know the message (never sent it, so it
 * never hangs), or the task is not theirs. The real console's button: web/show-tab.browser.test.cjs.
 */
class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: Record<string, any>[] = [];
  /** How the browser answers a reveal (undefined: it stays silent, as an old one would). */
  reveal?: (message: Record<string, any>) => Record<string, unknown> | undefined;
  send(raw: string) {
    const message = JSON.parse(raw);
    this.sent.push(message);
    if (message.type === 'ping') queueMicrotask(() => this.from({ type: 'pong' }));
    if (message.type === 'reveal' && this.reveal) {
      const answer = this.reveal(message);
      if (answer) queueMicrotask(() => this.from({ type: 'result', id: message.id, ...answer }));
    }
    if (message.type === 'view-start' && this.viewStart) {
      const answer = this.viewStart(message);
      if (answer) queueMicrotask(() => this.from({ type: 'result', id: message.id, ...answer }));
    }
    if (message.type === 'command') {
      const answer = this.command(message);
      if (answer) queueMicrotask(() => this.from({ type: 'result', id: message.id, ...answer }));
    }
  }
  /** How it answers Show tab's live view starting (undefined: silent). */
  viewStart?: (message: Record<string, any>) => Record<string, unknown> | undefined;
  /** How it answers a screenshot (undefined: it stays silent, as an asleep or locked computer does). */
  screenshot?: (message: Record<string, any>) => Record<string, unknown> | undefined;
  command(message: Record<string, any>): Record<string, unknown> | undefined {
    if (message.name === 'take_screenshot') return this.screenshot ? this.screenshot(message) : undefined;
    if (message.name === 'new_page') return { ok: true, data: { page_id: 2, url: 'https://trello.com/signup?code=secret', title: 'Create your Trello account' } };
    return { ok: true, data: {} };
  }
  close() { this.readyState = 3; this.emit('close'); }
  terminate() { this.close(); }
  from(message: Record<string, unknown>) { this.emit('message', Buffer.from(JSON.stringify(message))); }
}

const stores: Store[] = [];
afterEach(async () => { for (const store of stores.splice(0)) await store.close?.(); vi.useRealTimers(); });

async function fixture({ flag = true } = {}) {
  const store = await Store.create(':memory:');
  stores.push(store);
  if (flag) await setRolloutStage(store, 'person-browser', 'on');
  const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  for (const user of ['ada', 'jane']) await store.setOrganizationMembership(org, user, 'member');
  const project = await store.createProject('Admin docs', {}, org);
  const task = await store.createTask({ projectId: project.id, title: 'Sign up for Trello', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
    createdBy: { kind: 'user' as const, userId: 'ada' } });
  let pages!: BrowserPages;
  const hellos: BrowserConnection[] = [];
  const hub = new BrowserHub({ hello: async (c) => { hellos.push(c); await pages.reconcile(c); }, message: async () => {}, grantLive: async () => true,
    pagesChanged: (c, taskId) => pages.remember(c, taskId), pictured: (c, taskId, pageId, png) => pages.pictured(c.userId, taskId, pageId, png) });
  const enabled = { value: true };
  /** What person devices know (the computer's name, when the browser was last connected) and the steps they give. */
  const devices = { computer: 'manyu-ThinkPad-T480' as string | undefined, seenAt: 0, steps: [] as Array<{ kind: BrowserKind; cause: string; minVersion?: string }>,
    /** The person's signed-in browsers (the gateway's grants and each one's last hello); unset: not known (as before #1893). */
    known: undefined as KnownBrowser[] | undefined };
  pages = new BrowserPages({ store, hub, reveal: (c, taskId, pageId, ms) => hub.reveal(c, taskId, pageId, ms), organizationEnabled: async () => enabled.value,
    startView: (c, view, sink, ms) => hub.startView(c, view, sink, ms),
    capture: (c, t, page, ms) => hub.commandOn(c, { taskId: t.id, pageId: page, name: 'take_screenshot', args: { page_id: page, view: true }, task: t }, ms),
    device: async (_user, kind) => ({ ...(kind === 'computer' && devices.computer ? { computer: devices.computer } : {}), ...(devices.seenAt ? { seenAt: devices.seenAt } : {}) }),
    browsers: async () => { if (!devices.known) throw new Error('not known'); return devices.known; },
    step: async (_user, kind, cause, minVersion) => {
      devices.steps.push({ kind, cause, ...(minVersion ? { minVersion } : {}) });
      return cause === 'too-old' ? { title: 'Update the tavya CLI', command: 'npm install -g @tavya/cli@latest && tavya relay --account ada@example.com' }
        : { title: 'Open tavya’s browser on your computer', command: 'tavya relay --account ada@example.com' };
    } });
  /** One of Ada's browsers connects (its hello says what it can do, and the pages it holds). */
  const connect = async (opts: { kind?: BrowserKind; app?: 'cli' | 'desktop'; reveal?: boolean; drive?: boolean; device?: string; holds?: Array<{ taskId: string; pageId: number }>; user?: string;
    version?: string } = {}) => {
    const ws = new FakeSocket();
    const before = hellos.length;
    hub.accept(ws as never, { id: `grant_${opts.device ?? 'd1'}`, userId: opts.user ?? 'ada', kind: opts.kind ?? 'extension', ...(opts.app ? { app: opts.app } : {}) });
    ws.from({ type: 'hello', device: { id: opts.device ?? 'd1', browser: opts.kind === 'computer' ? 'Chrome 131 on Linux' : 'Chrome on macOS', version: opts.version ?? '1.4.0' },
      policy: { decide: 1 }, capabilities: { credentials: 1, receipts: 1, ...(opts.reveal === false ? {} : { reveal: 1 }), ...(opts.drive ? { drive: 1 } : {}) }, pages: opts.holds ?? [] });
    await vi.waitFor(() => expect(hellos.length).toBe(before + 1));
    return { ws, connection: hellos.at(-1)! };
  };
  /** An agent's new_page in that browser (through the hub, as person_browser's are). */
  const opened = async (connection: BrowserConnection) => {
    await hub.commandOn(connection, { taskId: task.id, name: 'new_page', args: { url: 'https://trello.com/signup' }, task: { id: task.id } }, 1000);
    await vi.waitFor(async () => expect(Object.keys(await pages.forPerson('ada'))).toEqual([task.id]));
  };
  return { store, org, project, task, hub, pages, connect, opened, enabled, devices };
}

describe('Show tab: the reveal command', () => {
  it('lists the task’s page for its person (title and site, never the address) and brings it to the front', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect();
    await f.opened(connection);
    expect(await f.pages.forPerson('ada')).toEqual({ [f.task.id]: [expect.objectContaining({ page: 2, kind: 'extension', browser: 'Chrome on macOS',
      title: 'Create your Trello account', site: 'trello.com', online: true })] });
    expect(JSON.stringify(await f.pages.forPerson('ada'))).not.toContain('secret');
    ws.reveal = () => ({ ok: true, data: { page_id: 2 } });
    expect(await f.pages.show('ada', f.task.id)).toEqual({ shown: true, page: 2, browser: 'Chrome on macOS' });
    expect(ws.sent.filter((m) => m.type === 'reveal')).toEqual([expect.objectContaining({ task: { id: f.task.id }, page_id: 2 })]);
    // Never an agent's command: no policy round, no receipt.
    expect(ws.sent.filter((m) => m.type === 'command').map((m) => m.name)).toEqual(['new_page']);
  });

  it('tavya’s browser on the computer answers it too', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect({ kind: 'computer', app: 'cli', device: 'c1' });
    await f.opened(connection);
    ws.reveal = () => ({ ok: true, data: { page_id: 2 } });
    expect(await f.pages.show('ada', f.task.id, 2)).toEqual({ shown: true, page: 2, browser: 'Chrome 131 on Linux' });
  });
});

describe('Show tab: why a tab cannot be shown, in one line', () => {
  it('the tab was closed: said, and it is no longer offered', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect();
    await f.opened(connection);
    ws.reveal = () => ({ ok: false, error: 'That tab was closed.', code: 'no_page' });
    expect(await f.pages.show('ada', f.task.id, 2)).toMatchObject({ shown: false, code: 'closed', reason: 'That tab was closed.' });
    await vi.waitFor(async () => expect(await f.pages.forPerson('ada')).toEqual({}));
    // A page the person closes says so itself (page-closed), with no click needed.
    await f.opened(connection);
    ws.from({ type: 'page-closed', taskId: f.task.id, pageId: 2 });
    await vi.waitFor(async () => expect(await f.pages.forPerson('ada')).toEqual({}));
    expect(await f.pages.show('ada', f.task.id)).toMatchObject({ shown: false, code: 'closed' });
  });

  it('an extension or CLI too old to show tabs is never sent the message: “Update …”', async () => {
    for (const [opts, text] of [[{}, 'Update the tavya extension to show its tabs.'], [{ kind: 'computer' as const, app: 'cli' as const }, 'Update the tavya CLI to show its tabs.'],
      [{ kind: 'computer' as const, app: 'desktop' as const }, 'Update the tavya app to show its tabs.']] as const) {
      const f = await fixture();
      const { ws, connection } = await f.connect({ ...opts, reveal: false });
      await f.opened(connection);
      expect(await f.pages.show('ada', f.task.id)).toMatchObject({ shown: false, code: 'update', reason: text });
      expect(ws.sent.some((m) => m.type === 'reveal')).toBe(false);
    }
  });

  it('the computer is offline: its pages still show where they are, and a click says it is offline', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect();
    await f.opened(connection);
    ws.close();
    expect(await f.pages.forPerson('ada')).toEqual({ [f.task.id]: [expect.objectContaining({ page: 2, title: 'Create your Trello account', online: false, browser: 'Chrome on macOS' })] });
    expect(await f.pages.show('ada', f.task.id)).toMatchObject({ shown: false, code: 'offline', reason: 'Chrome on macOS is offline.' });
    // Back without that tab (closed while away): it is gone.
    await f.connect({ holds: [] });
    await vi.waitFor(async () => expect(await f.pages.forPerson('ada')).toEqual({}));
  });

  it('back with the tab (a tavya restart): offered again, with what was known of it', async () => {
    const f = await fixture();
    const first = await f.connect();
    await f.opened(first.connection);
    first.ws.close();
    const { ws } = await f.connect({ holds: [{ taskId: f.task.id, pageId: 2 }] });
    expect((await f.pages.forPerson('ada'))[f.task.id]).toEqual([expect.objectContaining({ page: 2, online: true, title: 'Create your Trello account' })]);
    ws.reveal = () => ({ ok: true, data: { page_id: 2 } });
    expect(await f.pages.show('ada', f.task.id)).toMatchObject({ shown: true });
  });

  it('a browser that does not answer: “didn’t answer”, never a hang', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = await fixture();
    const { connection } = await f.connect();
    await f.opened(connection);
    const shown = f.pages.show('ada', f.task.id);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await shown).toMatchObject({ shown: false, code: 'no_answer', reason: 'Chrome on macOS didn’t answer. Try again.' });
  });

  it('only for the person the task acts for, where agents may use people’s browsers', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect();
    await f.opened(connection);
    ws.reveal = () => ({ ok: true, data: { page_id: 2 } });
    // Jane's own browser holds nothing of Ada's task; and Ada's pages are never listed to Jane.
    expect(await f.pages.forPerson('jane')).toEqual({});
    expect(await f.pages.show('jane', f.task.id)).toMatchObject({ shown: false, code: 'elsewhere' });
    // A task acting for Jane in Ada's browser is not Ada's to see either... unless it was pointed at Ada's browser (person: "ada").
    const janes = await f.store.createTask({ projectId: f.project.id, title: 'Jane’s', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
      createdBy: { kind: 'user' as const, userId: 'jane' } });
    await f.hub.commandOn(connection, { taskId: janes.id, name: 'new_page', args: {}, task: { id: janes.id } }, 1000);
    expect(Object.keys(await f.pages.forPerson('ada'))).toEqual([f.task.id]);
    await f.store.kvSet(`person-browser:task-owner:${janes.id}`, 'ada');
    await vi.waitFor(async () => expect(Object.keys(await f.pages.forPerson('ada')).sort()).toEqual([f.task.id, janes.id].sort()));
    // The organization's admins turned it off; the person left the organization.
    f.enabled.value = false;
    expect(await f.pages.forPerson('ada')).toEqual({});
    expect(await f.pages.show('ada', f.task.id)).toMatchObject({ shown: false, code: 'not_found' });
    f.enabled.value = true;
    await f.store.removeOrganizationMembership(f.org, 'ada');
    expect(await f.pages.show('ada', f.task.id)).toMatchObject({ shown: false, code: 'not_found' });
    expect(ws.sent.filter((m) => m.type === 'reveal')).toEqual([]);
  });

  it('nothing before the operator rolls agents-in-browsers out', async () => {
    const f = await fixture({ flag: false });
    const { connection } = await f.connect();
    await f.hub.commandOn(connection, { taskId: f.task.id, name: 'new_page', args: {}, task: { id: f.task.id } }, 1000);
    expect(await f.pages.forPerson('ada')).toEqual({});
    expect(await f.pages.show('ada', f.task.id)).toMatchObject({ shown: false, code: 'not_found' });
  });
});

/**
 * Show tab on another device (#1833): the owner pressed Show tab on his phone for admin-docs #15's BILL tab, open in
 * tavya's browser on his ThinkPad (CLI 1.11.1), and the viewer sat on "Loading…". That browser refused to picture
 * bill.com (its own sensitive sites, before simple permissions) and tavya called it "didn't answer". Now every answer
 * says where the page is, and one without a live picture says why in one line, the fix to copy, and the last picture.
 */
describe('Show tab’s live view: the page, or where it is and why not', () => {
  const PNG = 'iVBORw0KGgo=';
  const computer = async (f: Awaited<ReturnType<typeof fixture>>, version = '1.15.0') => {
    const { ws, connection } = await f.connect({ kind: 'computer', app: 'cli', device: 'c1', version });
    await f.opened(connection);
    return { ws, connection };
  };

  it('a picture: the page as its window shows it, with where it is; kept, so the next viewer paints it at once', async () => {
    const f = await fixture();
    const { ws } = await computer(f);
    ws.screenshot = (m) => ({ ok: true, data: { page_id: m.args.page_id, png: PNG, url: 'https://app.bill.com/login', title: 'Sign in or create an account | BILL' } });
    expect(await f.pages.view('ada', f.task.id, 2)).toMatchObject({ shown: true, image: `data:image/png;base64,${PNG}`, page: 2, kind: 'computer',
      browser: 'Chrome 131 on Linux', computer: 'manyu-ThinkPad-T480', online: true, title: 'Sign in or create an account | BILL', site: 'bill.com' });
    expect(ws.sent.filter((m) => m.name === 'take_screenshot').map((m) => m.args)).toEqual([{ page_id: 2, view: true }]);
    // The first paint asks nothing of the browser: where, and the last picture.
    const first = await f.pages.view('ada', f.task.id, 2, { last: true });
    expect(first).toMatchObject({ shown: false, code: 'pending', reason: 'Asking manyu-ThinkPad-T480 for the page…', computer: 'manyu-ThinkPad-T480',
      last: { image: `data:image/png;base64,${PNG}` } });
    expect(ws.sent.filter((m) => m.name === 'take_screenshot')).toHaveLength(1);
    // The list says which computer too.
    expect((await f.pages.forPerson('ada'))[f.task.id]).toEqual([expect.objectContaining({ computer: 'manyu-ThinkPad-T480', online: true })]);
  });

  it('an agent’s own screenshot is the last picture; a whole-page one is not (the window does not show that)', async () => {
    const f = await fixture();
    const { ws, connection } = await computer(f);
    ws.screenshot = (m) => ({ ok: true, data: { page_id: 2, png: m.args.full_page ? 'WHOLE' : 'AGENTS' } });
    await f.hub.commandOn(connection, { taskId: f.task.id, name: 'take_screenshot', args: { page_id: 2, full_page: true }, task: { id: f.task.id } }, 1000);
    expect(await f.pages.view('ada', f.task.id, 2, { last: true })).not.toHaveProperty('last');
    await f.hub.commandOn(connection, { taskId: f.task.id, name: 'take_screenshot', args: { page_id: 2 }, task: { id: f.task.id } }, 1000);
    expect(await f.pages.view('ada', f.task.id, 2, { last: true })).toMatchObject({ last: { image: 'data:image/png;base64,AGENTS' } });
    // Nobody else's: Jane has no last picture of Ada's page.
    expect(await f.pages.view('jane', f.task.id, 2, { last: true })).toMatchObject({ shown: false, code: 'elsewhere' });
    expect(await f.pages.view('jane', f.task.id, 2, { last: true })).not.toHaveProperty('last');
  });

  it('too old (CLI 1.11.1 refusing bill.com): “too old to show bill.com”, the exact update command, and the last picture', async () => {
    const f = await fixture();
    const { ws, connection } = await computer(f, '1.11.1');
    ws.screenshot = () => ({ ok: true, data: { page_id: 2, png: 'EARLIER' } });
    await f.hub.commandOn(connection, { taskId: f.task.id, name: 'take_screenshot', args: { page_id: 2 }, task: { id: f.task.id } }, 1000);
    ws.screenshot = () => ({ ok: false, error: 'bill.com isn’t allowed yet.', code: 'needs_site', site: 'bill.com' });
    const answer = await f.pages.view('ada', f.task.id, 2);
    expect(answer).toMatchObject({ shown: false, code: 'update', reason: 'tavya’s browser on manyu-ThinkPad-T480 is too old to show bill.com.',
      fix: { title: 'Update the tavya CLI', command: 'npm install -g @tavya/cli@latest && tavya relay --account ada@example.com' },
      detail: 'tavya CLI 1.11.1 refuses to picture bill.com; 1.12.0 or later does.', last: { image: 'data:image/png;base64,EARLIER' } });
    expect(f.devices.steps).toEqual([{ kind: 'computer', cause: 'too-old', minVersion: '1.12.0' }]);
  });

  it('a newer browser that keeps the site from agents: said, never “update”', async () => {
    const f = await fixture();
    const { ws } = await computer(f, '1.15.0');
    ws.screenshot = () => ({ ok: false, error: 'tavya’s own pages are not for agents.', code: 'blocked', site: 'tavya.io' });
    expect(await f.pages.view('ada', f.task.id, 2)).toMatchObject({ shown: false, code: 'blocked',
      reason: 'tavya.io is kept from agents in tavya’s browser on manyu-ThinkPad-T480, so tavya can’t picture it.' });
  });

  it('no answer (asleep, locked): “No picture from <computer>: it may be asleep or locked”, within the capture time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = await fixture();
    await computer(f);
    const viewed = f.pages.view('ada', f.task.id, 2);
    await vi.advanceTimersByTimeAsync(10_500);
    expect(await viewed).toMatchObject({ shown: false, code: 'no_answer', reason: 'No picture from manyu-ThinkPad-T480: it may be asleep or locked.',
      detail: 'tavya CLI 1.15.0 sent nothing within 10 s.' });
    // The relay's own "not painted" (a screen locked or off, CLI with this release) says the same, at once.
    vi.useRealTimers();
    const g = await fixture();
    const { ws } = await computer(g);
    ws.screenshot = () => ({ ok: false, error: 'The page is not being painted (the screen may be locked or off).', code: 'timeout' });
    expect(await g.pages.view('ada', g.task.id, 2)).toMatchObject({ code: 'no_answer', reason: 'No picture from manyu-ThinkPad-T480: it may be asleep or locked.' });
  });

  it('offline: where it is, since when, how to open it again (its exact command), and the last picture; nothing is sent', async () => {
    const f = await fixture();
    const { ws, connection } = await computer(f);
    ws.screenshot = () => ({ ok: true, data: { page_id: 2, png: 'BEFORE' } });
    await f.hub.commandOn(connection, { taskId: f.task.id, name: 'take_screenshot', args: { page_id: 2 }, task: { id: f.task.id } }, 1000);
    ws.close();
    f.devices.seenAt = Date.now() - 3 * 3_600_000;
    const answer = await f.pages.view('ada', f.task.id, 2);
    expect(answer).toMatchObject({ shown: false, code: 'offline', reason: 'tavya’s browser on manyu-ThinkPad-T480 is offline.', online: false,
      seenAt: f.devices.seenAt, title: 'Create your Trello account', site: 'trello.com',
      fix: { title: 'Open tavya’s browser on your computer', command: 'tavya relay --account ada@example.com' }, last: { image: 'data:image/png;base64,BEFORE' } });
    expect((await f.pages.forPerson('ada'))[f.task.id]).toEqual([expect.objectContaining({ online: false, seenAt: f.devices.seenAt })]);
    // Without its computer's name: "your computer"; the extension: its own label.
    f.devices.computer = undefined;
    expect(await f.pages.view('ada', f.task.id, 2)).toMatchObject({ reason: 'tavya’s browser on your computer is offline.' });
  });

  it('closed meanwhile: said, and its last picture is forgotten', async () => {
    const f = await fixture();
    const { ws } = await computer(f);
    ws.screenshot = () => ({ ok: true, data: { page_id: 2, png: PNG } });
    await f.pages.view('ada', f.task.id, 2);
    ws.screenshot = () => ({ ok: false, error: 'That tab was closed.', code: 'no_page' });
    const answer = await f.pages.view('ada', f.task.id, 2);
    expect(answer).toMatchObject({ shown: false, code: 'closed', reason: 'That tab was closed.' });
    expect(answer).not.toHaveProperty('last');
  });
});

/**
 * #1893 (owner, 2026-12-31 04:15 UTC, after #1884 went live: "I still can't press the tab buttons"). On production no
 * Show tab reached a browser after the fix: one task's tabs (the other account's) had been dropped when its 1.0.0
 * extension, which lets go of a tab without a word, reconnected without them; the owner's own tabs were in a 1.0.0 they
 * had just replaced with 1.10.0, both "Chromium on Linux", so a click said "Chromium on Linux is offline" while it was
 * plainly online; and from the other account every link said "isn't open any more". Each now says what is true, and
 * what to do.
 */
describe('Show tab says what is true when it cannot show the tab (#1893)', () => {
  const at = (minutesAgo: number) => Date.now() - minutesAgo * 60_000;

  it('a replaced extension (the same browser, a new copy signed in after it was last seen): “replaced”, where to find the tab, its own last-seen', async () => {
    const f = await fixture();
    const old = await f.connect({ device: 'old', version: '1.0.0', reveal: false });
    await f.opened(old.connection);
    old.ws.close();
    // A new copy signs in after the old one was last seen (the owner's 04:14:50 → 04:15:26).
    await f.connect({ device: 'new', version: '1.10.0', holds: [] });
    f.devices.seenAt = Date.now();
    f.devices.known = [{ device: 'old', kind: 'extension', browser: 'Chrome on macOS', seenAt: at(2), signedInAt: at(60 * 24) },
      { device: 'new', kind: 'extension', browser: 'Chrome on macOS', seenAt: at(1), signedInAt: at(1) }];
    const listed = (await f.pages.forPerson('ada'))[f.task.id];
    expect(listed).toEqual([expect.objectContaining({ page: 2, online: false, gone: 'replaced', seenAt: expect.any(Number) })]);
    // Its own last hello, never the new copy's ("last seen just now").
    expect(listed![0]!.seenAt).toBeLessThan(at(1.5));
    expect(JSON.stringify(listed)).not.toContain('"device"');
    const said = { shown: false, code: 'gone', reason: 'The tavya extension that opened it was replaced.',
      fix: { title: `Find it in its “#${f.task.num}” tab group, or ask the agent to open it again.` } };
    expect(await f.pages.show('ada', f.task.id, 2)).toMatchObject(said);
    expect(await f.pages.view('ada', f.task.id, 2)).toMatchObject(said);
    expect(await f.pages.view('ada', f.task.id, 2, { last: true })).toMatchObject(said);
    const { shown: _shown, ...driven } = said;
    expect(await f.pages.drive('ada', f.task.id, 2, { frame: () => {}, ended: () => {} })).toMatchObject({ live: false, ...driven });
  });

  it('another computer’s browser that is only asleep is offline (its own last-seen), never “replaced”', async () => {
    const f = await fixture();
    const laptop = await f.connect({ device: 'laptop' });
    await f.opened(laptop.connection);
    laptop.ws.close();
    await f.connect({ device: 'desktop', holds: [] });
    // The desktop signed in long before the laptop was last seen; a Chrome on another system is never its replacement.
    f.devices.known = [{ device: 'laptop', kind: 'extension', browser: 'Chrome on macOS', seenAt: at(180), signedInAt: at(10_000) },
      { device: 'desktop', kind: 'extension', browser: 'Chrome on macOS', seenAt: at(1), signedInAt: at(20_000) }];
    expect(await f.pages.show('ada', f.task.id, 2)).toMatchObject({ code: 'offline', reason: 'Chrome on macOS is offline.' });
    expect((await f.pages.forPerson('ada'))[f.task.id]![0]).toMatchObject({ online: false, seenAt: expect.any(Number) });
    expect((await f.pages.forPerson('ada'))[f.task.id]![0]).not.toHaveProperty('gone');
    f.devices.known[1] = { ...f.devices.known[1]!, browser: 'Chrome on Windows', signedInAt: at(1) };
    expect(await f.pages.show('ada', f.task.id, 2)).toMatchObject({ code: 'offline' });
  });

  it('a browser no sign-in connects any more: “isn’t signed in to tavya any more”', async () => {
    const f = await fixture();
    const gone = await f.connect({ device: 'gone' });
    await f.opened(gone.connection);
    gone.ws.close();
    f.devices.known = [];
    expect(await f.pages.show('ada', f.task.id, 2)).toMatchObject({ shown: false, code: 'gone',
      reason: 'The browser that opened it isn’t signed in to tavya any more.' });
  });

  it('a tab tavya no longer holds is never “closed” for certain: it may still be open, out of tavya’s hands', async () => {
    const f = await fixture();
    const { connection } = await f.connect();
    await f.opened(connection);
    expect(await f.pages.show('ada', f.task.id, 9)).toMatchObject({ shown: false, code: 'closed', reason: 'That tab is closed, or no longer tavya’s.',
      fix: { title: 'Ask the agent to open it again.' } });
    expect(await f.pages.view('ada', f.task.id, 9)).toMatchObject({ code: 'closed', reason: 'That tab is closed, or no longer tavya’s.' });
  });

  it('the same page number in a new copy and an old one: the connected one is shown', async () => {
    const f = await fixture();
    const old = await f.connect({ device: 'old' });
    await f.opened(old.connection);
    old.ws.close();
    const fresh = await f.connect({ device: 'new', holds: [] });
    await f.hub.commandOn(fresh.connection, { taskId: f.task.id, name: 'new_page', args: { url: 'https://trello.com/signup' }, task: { id: f.task.id } }, 1000);
    await vi.waitFor(async () => expect((await f.pages.forPerson('ada'))[f.task.id]).toHaveLength(2));
    fresh.ws.reveal = () => ({ ok: true, data: { page_id: 2 } });
    expect(await f.pages.show('ada', f.task.id, 2)).toMatchObject({ shown: true, page: 2 });
  });

  it('from another account: whose browser the tabs are in, and which account to use', async () => {
    const f = await fixture();
    f.store.connectUserNames(() => [{ id: 'ada', name: 'Ada', email: 'ada@example.com' }, { id: 'jane', name: 'Jane', email: 'jane@example.com' }] as never);
    const { connection } = await f.connect();
    await f.opened(connection);
    const said = { code: 'elsewhere', reason: 'This task’s tabs are in Ada’s browser.', fix: { title: 'Sign in to tavya as Ada to see them.' } };
    expect(await f.pages.show('jane', f.task.id, 2)).toMatchObject({ shown: false, ...said });
    expect(await f.pages.view('jane', f.task.id, 2)).toMatchObject({ shown: false, ...said });
    expect(await f.pages.drive('jane', f.task.id, 2, { frame: () => {}, ended: () => {} })).toMatchObject({ live: false, ...said });
    // Nothing of where or what: only whose.
    expect(Object.keys(await f.pages.show('jane', f.task.id, 2)).sort()).toEqual(['code', 'fix', 'reason', 'shown']);
    // A task with no tab anywhere says so.
    const other = await f.store.createTask({ projectId: f.project.id, title: 'No tabs', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
      createdBy: { kind: 'user' as const, userId: 'ada' } });
    expect(await f.pages.show('jane', other.id)).toMatchObject({ code: 'not_found', reason: 'This task has no tab open in your browser.' });
  });
});

describe('Show tab: the routes', () => {
  const call = async (routes: PersonBrowserRoutes, method: string, path: string, body: unknown, actor: Record<string, unknown>) => {
    let answer: { status: number; body: any } | undefined;
    const req = { method, headers: {} } as never;
    const res = { once: () => {} } as never;
    await routes.handleApi(req, res, new URL(`http://tavya.test${path}`), {
      record: {} as never, token: 'tok', identity: { actor, humanSubject: { userId: 'ada', presence: 'interactive' } } as never,
      json: (_res, status, json) => { answer = { status, body: json }; }, body: async () => body });
    return answer!;
  };

  it('the person themself lists and shows; an agent acting for them cannot', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect();
    await f.opened(connection);
    ws.reveal = () => ({ ok: true, data: { page_id: 2 } });
    const readable = new Set([f.task.id]);
    const routes = new PersonBrowserRoutes({ store: f.store, grants: {} as never, service: {} as never, hub: f.hub, consoleHosts: () => [], pages: f.pages,
      mayReadTask: async (_caller, taskId) => readable.has(taskId) });
    const me = { kind: 'interactive-human', userId: 'ada' };
    expect(await call(routes, 'GET', '/api/user/browser/pages', undefined, me)).toMatchObject({ status: 200, body: { tasks: { [f.task.id]: [{ page: 2 }] } } });
    expect(await call(routes, 'POST', '/api/user/browser/pages/show', { task: f.task.id, page: 2 }, me)).toMatchObject({ status: 200, body: { shown: true, page: 2 } });
    const agent = { kind: 'task-agent', taskId: 'other', role: 'do' };
    expect(await call(routes, 'POST', '/api/user/browser/pages/show', { task: f.task.id }, agent)).toMatchObject({ status: 403 });
    expect(await call(routes, 'GET', '/api/user/browser/pages', undefined, agent)).toMatchObject({ status: 403 });
    // A task they can no longer read is neither listed nor shown.
    readable.clear();
    expect(await call(routes, 'GET', '/api/user/browser/pages', undefined, me)).toMatchObject({ body: { tasks: {} } });
    expect(await call(routes, 'POST', '/api/user/browser/pages/show', { task: f.task.id }, me)).toMatchObject({ body: { shown: false, code: 'not_found' } });
    expect(await call(routes, 'POST', '/api/user/browser/pages/show', { task: f.task.id, page: 'x' }, me)).toMatchObject({ status: 400 });
    expect(ws.sent.filter((m) => m.type === 'reveal')).toHaveLength(1);
    // Every click is in the audit log with what the person was told (#1893: "the button does nothing" left no trace).
    readable.add(f.task.id);
    expect(await call(routes, 'POST', '/api/user/browser/pages/show', { task: f.task.id, page: 9 }, me)).toMatchObject({ body: { shown: false, code: 'closed' } });
    const shows = (await f.store.auditSince(0, 500)).filter((entry: { action: string }) => entry.action === 'person-browser.show-tab').map((entry: { detail: unknown }) =>
      typeof entry.detail === 'string' ? JSON.parse(entry.detail) : entry.detail);
    expect(shows).toEqual([expect.objectContaining({ taskId: f.task.id, page: 2 }), expect.objectContaining({ taskId: f.task.id, shown: false, code: 'unreadable' }),
      expect.objectContaining({ taskId: f.task.id, page: 9, shown: false, code: 'closed' })]);
  });

  it('the live view: the person themself; `last=1` answers at once without asking the browser', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect({ kind: 'computer', app: 'cli', device: 'c1', version: '1.15.0' });
    await f.opened(connection);
    ws.screenshot = () => ({ ok: true, data: { page_id: 2, png: 'LIVE' } });
    const routes = new PersonBrowserRoutes({ store: f.store, grants: {} as never, service: {} as never, hub: f.hub, consoleHosts: () => [], pages: f.pages,
      mayReadTask: async () => true });
    const me = { kind: 'interactive-human', userId: 'ada' };
    expect(await call(routes, 'GET', `/api/user/browser/pages/view?task=${f.task.id}&page=2&last=1`, undefined, me))
      .toMatchObject({ status: 200, body: { shown: false, code: 'pending', computer: 'manyu-ThinkPad-T480' } });
    expect(ws.sent.filter((m) => m.name === 'take_screenshot')).toHaveLength(0);
    expect(await call(routes, 'GET', `/api/user/browser/pages/view?task=${f.task.id}&page=2`, undefined, me))
      .toMatchObject({ status: 200, body: { shown: true, image: 'data:image/png;base64,LIVE' } });
    expect(await call(routes, 'GET', `/api/user/browser/pages/view?task=${f.task.id}&page=2&last=1`, undefined, me))
      .toMatchObject({ body: { last: { image: 'data:image/png;base64,LIVE' } } });
    expect(await call(routes, 'GET', `/api/user/browser/pages/view?task=${f.task.id}&page=2`, undefined, { kind: 'task-agent', taskId: 'other', role: 'do' }))
      .toMatchObject({ status: 403 });
  });
});

describe('Tab links: an agent’s words are resolved against its task’s real tabs (#1812)', () => {
  it('admin-docs #12’s #tab-1 link stays a link while that tab is open, and is plain text with a note once it is not', async () => {
    const f = await fixture();
    const { connection } = await f.connect({ kind: 'computer', app: 'cli' });
    await f.opened(connection);
    const tabs = await taskTabs(f.store, f.task.id);
    expect(tabs).toEqual([{ page: 2, title: 'Create your Trello account', site: 'trello.com' }]);
    const own = String(await taskAddress(f.store, f.task.id));
    // Absolute where the console has an origin (KARMAX_PUBLIC_URL), else a path.
    expect(own).toMatch(/^(https?:\/\/[^/]+)?\/.+\/tasks\/\d+$/);
    // As #12 wrote it, but for this task's address and its open tab.
    const said = `Please open [Tello checkout](${own}#tab-2), enter card ending 8390 privately`;
    expect(await resolveTaskTabLinks(f.store, f.task.id, said)).toEqual({ text: said, notes: [] });
    const stale = await resolveTaskTabLinks(f.store, f.task.id, `Please open [Tello checkout](${own}#tab-1), enter card ending 8390 privately`);
    expect(stale.text).toBe('Please open Tello checkout, enter card ending 8390 privately');
    expect(stale.notes[0]).toContain(`[Create your Trello account](${own}#tab-2)`);
    // An ask's `tab`: its Show tab attachment; a tab it does not have is refused, naming those it has.
    expect(await tabAttachment(f.store, f.task.id, 2)).toEqual({ kind: 'open', label: 'Create your Trello account', target: `${own}#tab-2` });
    expect(await tabAttachment(f.store, f.task.id, undefined)).toBeUndefined();
    await expect(tabAttachment(f.store, f.task.id, 1)).rejects.toThrow('its open tabs are 2 (Create your Trello account)');
    // Notes wait for the agent's next turn, once each.
    await noteTabLinks(f.store, f.task.id, 'do', stale.notes);
    await noteTabLinks(f.store, f.task.id, 'do', stale.notes);
    expect(await f.store.kvGet(tabNoticeKey(f.task.id, 'do'))).toBe(stale.notes[0]);
  });
});

describe('Show tab: what agents and browsers are told', () => {
  it('a page’s answer carries its ready-made Show tab link, and a page just opened says to paste it', () => {
    const address = 'https://tavya.io/personal/admin-docs/tasks/12';
    expect(withTabLinks({ status: 'done', page_id: 2, url: 'https://trello.com/signup', site: 'trello.com', title: 'Sign up [free] | Trello' } as never, address, true)).toMatchObject({
      link: `${address}#tab-2`, show_tab: `[Sign up free | Trello](${address}#tab-2)`, link_note: expect.stringContaining('paste show_tab') });
    expect(withTabLinks({ status: 'done', page_id: 2 } as never, address)).not.toHaveProperty('link_note');
    expect(withTabLinks({ status: 'done', page_id: 2, site: 'trello.com' } as never, address)).toMatchObject({ show_tab: `[trello.com](${address}#tab-2)` });
    expect(withTabLinks({ status: 'done', pages: [{ page_id: 1 }, { page_id: 3, title: 'Checkout' }] } as never, address)).toMatchObject({
      pages: [{ page_id: 1, link: `${address}#tab-1`, show_tab: `[Tab 1](${address}#tab-1)` }, { page_id: 3, link: `${address}#tab-3`, show_tab: `[Checkout](${address}#tab-3)` }] });
    expect(tabAnchor(7)).toBe('#tab-7');
  });

  // The first versions that know it, a floor: later releases (desktop 1.3.1) still know it, and raising it would ask them to update.
  it('the versions that know the message are no later than what this release ships', () => {
    expect(versionAtLeast(manifest.version, REVEAL_VERSIONS.extension)).toBe(true);
    expect(versionAtLeast(cli.version, REVEAL_VERSIONS.cli)).toBe(true);
    expect(versionAtLeast(desktop.version, REVEAL_VERSIONS.desktop)).toBe(true);
    // The live view the person can use (`drive`) ships in these.
    expect(versionAtLeast(manifest.version, DRIVE_VERSIONS.extension)).toBe(true);
    expect(versionAtLeast(cli.version, DRIVE_VERSIONS.cli)).toBe(true);
    expect(versionAtLeast(desktop.version, DRIVE_VERSIONS.desktop)).toBe(true);
    expect(updateText({ kind: 'extension' })).toBe('Update the tavya extension to show its tabs.');
  });
});

/**
 * #1840: the owner, at the ThinkPad where tavya's browser runs, got a picture he could not use, and the agent had asked
 * him to click on that page. The live view is the tab itself now: its frames stream to the console, and the person's
 * clicks, scrolling and typing go to that tab (browser-extension/lib/live-view.js on the browser's side).
 */
describe('Show tab’s live view, driven: the person uses the page from tavya', () => {
  /** A console's socket for PersonBrowserRoutes.tabView: what it was sent, and what it says. */
  class ConsoleSocket extends EventEmitter {
    readyState = 1;
    bufferedAmount = 0;
    sent: Record<string, any>[] = [];
    closed?: { code: number; reason?: string };
    send(raw: string) { this.sent.push(JSON.parse(raw)); }
    close(code = 1000, reason?: string) { if (this.readyState === 3) return; this.readyState = 3; this.closed = { code, ...(reason ? { reason } : {}) }; this.emit('close', code); }
    say(message: Record<string, unknown>) { this.emit('message', Buffer.from(JSON.stringify(message))); }
  }
  const routesOf = (f: Awaited<ReturnType<typeof fixture>>, readable = true) => new PersonBrowserRoutes({ store: f.store, grants: {} as never, service: {} as never, hub: f.hub,
    consoleHosts: () => [], pages: f.pages, mayReadTask: async () => readable });

  it('streams the page and sends the person’s input, checked, to that tab; frames go to the console, acks back', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect({ kind: 'computer', app: 'cli', device: 'c1', drive: true, version: '1.18.0' });
    await f.opened(connection);
    ws.viewStart = () => ({ ok: true, data: { page_id: 2, width: 1200, height: 800 } });
    const console = new ConsoleSocket();
    const audit = vi.spyOn(f.store, 'appendAudit');
    await routesOf(f).tabView(console as never, { userId: 'ada', token: 't', req: {} as never, interactive: true, taskId: f.task.id, page: 2, maxWidth: 1170 });
    // First: where it is (and the last picture tavya has), at once; then live.
    expect(console.sent[0]).toMatchObject({ type: 'view', shown: false, code: 'pending', kind: 'computer', computer: 'manyu-ThinkPad-T480', page: 2 });
    expect(console.sent[1]).toMatchObject({ type: 'live', page: 2, width: 1200, height: 800, kind: 'computer', title: 'Create your Trello account' });
    expect(console.sent[1]).not.toHaveProperty('view');
    const start = ws.sent.find((m) => m.type === 'view-start')!;
    expect(start).toMatchObject({ task: { id: f.task.id, title: 'Sign up for Trello' }, page_id: 2, max_width: 1170, view: expect.stringMatching(/^view_/) });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ principalId: 'user:ada', action: 'person-browser.drive-tab', detail: expect.objectContaining({ taskId: f.task.id, page: 2 }) }));
    // A frame the browser paints reaches the console as a picture; the console's ack goes back to that browser.
    ws.from({ type: 'frame', view: start.view, seq: 1, data: '/9j/AAA', w: 1200, h: 800 });
    expect(console.sent.at(-1)).toEqual({ type: 'frame', seq: 1, image: 'data:image/jpeg;base64,/9j/AAA', w: 1200, h: 800, at: expect.any(Number) });
    console.say({ type: 'ack', seq: 1 });
    expect(ws.sent.at(-1)).toEqual({ type: 'view-ack', view: start.view, seq: 1 });
    // Input: only known shapes, finite numbers, bounded text; anything else is dropped before it reaches the browser.
    console.say({ type: 'input', events: [{ t: 'mouse', type: 'down', x: 10.04, y: 20, button: 'left', clicks: 1 }, { t: 'exec', code: 'rm -rf /' },
      { t: 'mouse', type: 'down', x: Number.NaN, y: 1 }, { t: 'text', text: 'hello' }, { t: 'key', type: 'down', key: 'Enter', keyCode: 13, code: 'Enter' }] });
    expect(ws.sent.at(-1)).toEqual({ type: 'view-input', view: start.view, events: [{ t: 'mouse', type: 'down', x: 10, y: 20, button: 'left', clicks: 1 },
      { t: 'text', text: 'hello' }, { t: 'key', type: 'down', key: 'Enter', keyCode: 13, code: 'Enter' }] });
    // Another view's frame on this browser is not this console's.
    ws.from({ type: 'frame', view: 'view_other', seq: 9, data: 'x', w: 1, h: 1 });
    expect(console.sent.filter((m) => m.type === 'frame')).toHaveLength(1);
    // The console closes: the browser stops streaming.
    console.close(1000);
    expect(ws.sent.at(-1)).toEqual({ type: 'view-stop', view: start.view });
    console.say({ type: 'input', events: [{ t: 'text', text: 'late' }] });
    expect(ws.sent.filter((m) => m.type === 'view-input')).toHaveLength(1);
  });

  it('only the person themself, present: a token or an agent acting for them may not drive their browser', async () => {
    const f = await fixture();
    const { connection } = await f.connect({ kind: 'computer', app: 'cli', device: 'c1', drive: true });
    await f.opened(connection);
    const console = new ConsoleSocket();
    await routesOf(f).tabView(console as never, { userId: 'ada', token: 't', req: {} as never, interactive: false, taskId: f.task.id, page: 2 });
    expect(console.closed).toMatchObject({ code: 4403 });
    expect(console.sent).toEqual([]);
    // Jane is no person this task acts for: she learns nothing of Ada's tab but whose browser it is in (#1893).
    const jane = new ConsoleSocket();
    await routesOf(f).tabView(jane as never, { userId: 'jane', token: 't', req: {} as never, interactive: true, taskId: f.task.id, page: 2 });
    expect(jane.sent).toEqual([{ type: 'view', shown: false, code: 'elsewhere', reason: 'This task’s tabs are in another person’s browser.',
      fix: { title: 'Sign in to tavya as the person it acts for to see them.' } }]);
    expect(jane.closed?.code).toBe(1000);
    // Nor anyone who may not read the task.
    const unread = new ConsoleSocket();
    await routesOf(f, false).tabView(unread as never, { userId: 'ada', token: 't', req: {} as never, interactive: true, taskId: f.task.id, page: 2 });
    expect(unread.sent).toEqual([expect.objectContaining({ type: 'view', code: 'not_found' })]);
  });

  it('a browser too old to be driven: pictures, each saying it is only one and the exact update command', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect({ kind: 'computer', app: 'cli', device: 'c1', version: '1.16.0' });
    await f.opened(connection);
    ws.screenshot = () => ({ ok: true, data: { page_id: 2, png: 'iVBOR', title: 'Create your Trello account', url: 'https://trello.com/signup' } });
    const console = new ConsoleSocket();
    await routesOf(f).tabView(console as never, { userId: 'ada', token: 't', req: {} as never, interactive: true, taskId: f.task.id, page: 2 });
    await vi.waitFor(() => expect(console.sent.some((m) => m.type === 'view' && m.shown)).toBe(true));
    const picture = console.sent.find((m) => m.type === 'view' && m.shown)!;
    expect(picture).toMatchObject({ image: 'data:image/png;base64,iVBOR', note: { reason: 'Picture only: update the tavya CLI to use it here.',
      fix: { title: 'Update the tavya CLI', command: 'npm install -g @tavya/cli@latest && tavya relay --account ada@example.com' },
      detail: `1.16.0 sends pictures only; ${DRIVE_VERSIONS.cli} or later takes your clicks and typing.` } });
    expect(f.devices.steps).toContainEqual({ kind: 'computer', cause: 'too-old', minVersion: DRIVE_VERSIONS.cli });
    expect(ws.sent.some((m) => m.type === 'view-start')).toBe(false);
    expect(console.sent.some((m) => m.type === 'live')).toBe(false);
    console.close();
  });

  it('the tab closes, the browser drops, another device takes over: said; a drop is tried again, the others end', async () => {
    const f = await fixture();
    const first = await f.connect({ kind: 'computer', app: 'cli', device: 'c1', drive: true });
    await f.opened(first.connection);
    first.ws.viewStart = () => ({ ok: true, data: { page_id: 2, width: 1200, height: 800 } });
    const console = new ConsoleSocket();
    await routesOf(f).tabView(console as never, { userId: 'ada', token: 't', req: {} as never, interactive: true, taskId: f.task.id, page: 2 });
    const view = first.ws.sent.find((m) => m.type === 'view-start')!.view;
    // Taken over by her phone: said, and this console's socket ends (asking again would take it back).
    first.ws.from({ type: 'view-ended', view, code: 'replaced', reason: 'Opened on another device.' });
    expect(console.sent.at(-1)).toEqual({ type: 'ended', code: 'replaced', reason: 'Opened on another device.' });
    expect(console.closed?.code).toBe(1000);
    // A browser that drops ends its views with `offline`.
    const again = new ConsoleSocket();
    await routesOf(f).tabView(again as never, { userId: 'ada', token: 't', req: {} as never, interactive: true, taskId: f.task.id, page: 2 });
    first.ws.close();
    expect(again.sent.at(-1)).toEqual({ type: 'ended', code: 'offline', reason: 'The browser disconnected.' });
    expect(again.closed).toBeUndefined();
    again.close();
    // A tab closed under it: `closed`, from the browser's answer.
    const second = await f.connect({ kind: 'computer', app: 'cli', device: 'c1', drive: true, holds: [{ taskId: f.task.id, pageId: 2 }] });
    second.ws.viewStart = () => ({ ok: false, error: 'That tab was closed.', code: 'no_page' });
    const gone = new ConsoleSocket();
    await routesOf(f).tabView(gone as never, { userId: 'ada', token: 't', req: {} as never, interactive: true, taskId: f.task.id, page: 2 });
    expect(gone.sent.at(-1)).toMatchObject({ type: 'view', shown: false, code: 'closed', reason: 'That tab was closed.' });
    expect(gone.closed?.code).toBe(1000);
  });

  it('Show tab says whether the window came in front there, and which window or tab group it is', async () => {
    const f = await fixture();
    const { ws, connection } = await f.connect({ kind: 'computer', app: 'cli', device: 'c1' });
    await f.opened(connection);
    ws.reveal = () => ({ ok: true, data: { page_id: 2, raised: false, window: 'tavya — Ada' } });
    expect(await f.pages.show('ada', f.task.id, 2)).toEqual({ shown: true, page: 2, browser: 'Chrome 131 on Linux', raised: false, window: 'tavya — Ada' });
    const extension = await f.connect({ device: 'e1' });
    await f.opened(extension.connection);
    extension.ws.reveal = () => ({ ok: true, data: { page_id: 2, raised: true, group: 'Admin docs #1' } });
    expect(await f.pages.show('ada', f.task.id, 2)).toMatchObject({ shown: true, raised: true, group: 'Admin docs #1' });
  });
});
