import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { BrowserHub, type BrowserConnection, type BrowserKind } from '../src/gateway/browser-hub.js';
import { BrowserPages, REVEAL_VERSIONS, noteTabLinks, resolveTaskTabLinks, tabAttachment, tabNoticeKey, taskAddress, taskTabs, updateText } from '../src/platform/browser-pages.js';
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
    if (message.type === 'command') queueMicrotask(() => this.from({ type: 'result', id: message.id, ...this.command(message) }));
  }
  command(message: Record<string, any>): Record<string, unknown> {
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
    pagesChanged: (c, taskId) => pages.remember(c, taskId) });
  const enabled = { value: true };
  pages = new BrowserPages({ store, hub, reveal: (c, taskId, pageId, ms) => hub.reveal(c, taskId, pageId, ms), organizationEnabled: async () => enabled.value });
  /** One of Ada's browsers connects (its hello says what it can do, and the pages it holds). */
  const connect = async (opts: { kind?: BrowserKind; app?: 'cli' | 'desktop'; reveal?: boolean; device?: string; holds?: Array<{ taskId: string; pageId: number }>; user?: string } = {}) => {
    const ws = new FakeSocket();
    const before = hellos.length;
    hub.accept(ws as never, { id: `grant_${opts.device ?? 'd1'}`, userId: opts.user ?? 'ada', kind: opts.kind ?? 'extension', ...(opts.app ? { app: opts.app } : {}) });
    ws.from({ type: 'hello', device: { id: opts.device ?? 'd1', browser: opts.kind === 'computer' ? 'Chrome 131 on Linux' : 'Chrome on macOS', version: '1.4.0' },
      policy: { decide: 1 }, capabilities: { credentials: 1, receipts: 1, ...(opts.reveal === false ? {} : { reveal: 1 }) }, pages: opts.holds ?? [] });
    await vi.waitFor(() => expect(hellos.length).toBe(before + 1));
    return { ws, connection: hellos.at(-1)! };
  };
  /** An agent's new_page in that browser (through the hub, as person_browser's are). */
  const opened = async (connection: BrowserConnection) => {
    await hub.commandOn(connection, { taskId: task.id, name: 'new_page', args: { url: 'https://trello.com/signup' }, task: { id: task.id } }, 1000);
    await vi.waitFor(async () => expect(Object.keys(await pages.forPerson('ada'))).toEqual([task.id]));
  };
  return { store, org, project, task, hub, pages, connect, opened, enabled };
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
    expect(await f.pages.show('jane', f.task.id)).toMatchObject({ shown: false, code: 'not_found' });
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
      mayReadTask: async (_token, taskId) => readable.has(taskId) });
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
    expect(updateText({ kind: 'extension' })).toBe('Update the tavya extension to show its tabs.');
  });
});
