/**
 * The tavya extensions connected to this gateway (wiki features/browser-extension
 * § Transport): each signed-in browser keeps one outbound WebSocket here, so
 * nothing listens on the person's computer. Commands for a person's browser go
 * down the socket of the extension that holds the task's page (else the one
 * connected last) and are answered on it, matched by id.
 *
 * In memory, per gateway process: a second app host would need the sockets'
 * owner looked up (a trade-off, wiki planned/host-local-state).
 */
import crypto from 'node:crypto';
import type { WebSocket } from 'ws';

export interface BrowserDevice { id: string; browser: string; version: string;
  /** The extension's own ID (its hello's `extension.id`; copies before 2026-12-31 never said): which copy it is (src/domain/extension-ids.ts). */
  extensionId?: string }
/**
 * Which browser of the person: their own Chrome through the tavya extension (`extension`), or tavya's
 * browser on their computer, started by `tavya relay` (`computer`; src/relay/local-browser.mjs). Decided
 * by the sign-in that opened the socket (the extension's grant, or the CLI's), never by what it says. A hub of
 * another kind (the tavya app lending its screen: `BrowserHub<'screen'>`, src/gateway/person-screen-routes.ts) speaks
 * the same protocol.
 */
export type BrowserKind = 'extension' | 'computer';
export const BROWSER_KINDS: readonly BrowserKind[] = ['extension', 'computer'];
export interface BrowserConnection<K extends string = BrowserKind> {
  id: string; userId: string; grantId: string; kind: K; device: BrowserDevice; connectedAt: number; ws: WebSocket;
  /** tavya's browser on a computer: which program runs it (its sign-in says: `tavya relay` or the desktop app). */
  app?: 'cli' | 'desktop';
  /** Pages it holds: `<taskId>:<pageId>`. */
  pages: Set<string>;
  pending: Map<string, { resolve(result: BrowserResult): void; timer: NodeJS.Timeout }>;
  alive: boolean;
  /** When it last sent anything (a silent drop is noticed later than it happened: the history says when it was last heard). */
  lastHeard: number;
  /** Why tavya itself ended it (`heartbeat`, `replaced`, `signed out`, `restarting`), for the history. */
  endedBy?: string;
  /** When it said hello (closes before one are not in the history). */
  helloAt?: number;
  /** It types vault values tavya sends (`capabilities: {credentials: 1}` in its hello, extension 1.3.0): fill_credential. */
  credentials?: boolean;
  /** It keeps a receipt of each command it ran (`capabilities: {receipts: 1}`, extension 1.3.x): asked with `result-of` after a drop (receipt()). */
  receipts?: boolean;
  /** It brings a task's tab to the front when its person asks (`capabilities: {reveal: 1}`, extension 1.4.0, CLI 1.10.0, app 1.3.0): reveal(). */
  reveal?: boolean;
  /** Show tab's live view streams a tab and takes its person's input there (`capabilities: {drive: 1}`, extension 1.6.0, CLI 1.16.0,
   *  app 1.8.0; browser-extension/lib/live-view.js): startView(). Older ones send a picture when asked (take_screenshot). */
  drive?: boolean;
  /** What tavya last saw of each page it holds (`<taskId>:<pageId>`), from its commands' answers: the person's Show tab names it. */
  pageInfo: Map<string, PageInfo>;
  /** tavya's browser on a computer that tells sites nothing about automation (`capabilities: {ordinary: 1}`: no
   *  `navigator.webdriver`, src/relay/local-browser.mjs chromeArgs). Older ones are refused by Google's sign-in. */
  ordinary?: boolean;
  /** It gives files through any door a page has (`capabilities: {files: 1}`, #1786: a button's file chooser, showOpenFilePicker,
   *  a drop zone; several at once, as `files`). Older ones take one file (`name`, `type`, `data`) for a file input only. */
  files?: boolean;
  /** tavya's browser on a computer that receives large files first and gives them to a page from disk
   *  (`capabilities: {transfers: 1}`, #1815: CLI 1.13.0, app 1.5.0; the receive_files command). */
  transfers?: boolean;
  /** fill_credential writes a dropdown too: its check answers a <select>'s options, its write chooses one (`capabilities:
   *  {selects: 1}`, tavya-error 94a3a037240a7e17: fill_payment_card into Tello's Month and Year; extension 1.5.0, CLI 1.15.0, app 1.7.0). */
  selects?: boolean;
  /** The tavya app's screen types saved logins tavya sends into a desktop app (`capabilities: {fills: 1}`, app 1.11.0): fill_credential {screen: "person"}. */
  fills?: boolean;
  /** Its agent tabs act as in a focused window (driver.js § A focused window: a tab behind others takes clicks, a field's
   *  blur fires) and a click says what followed (`after`) (`capabilities: {focused: 1}`, #1839, admin-docs #12: Tello's
   *  Finalize Order did nothing; extension 1.7.1, CLI 1.19.0, app 1.10.0). */
  focused?: boolean;
  /** fill_credential guards one field alone (`only`: keep-masked.js), a dropdown a secret chose included, from screenshots,
   *  snapshots and scripts: some characters of a PIN or memorable word, one box or dropdown each (`capabilities:
   *  {characters: 1}`, #1849, wiki features/blind-use § Bank sign-ins; extension 1.8.0, CLI 1.20.0, app 1.11.0). */
  characters?: boolean;
  /** Sites tavya named to it as open after it refused them (tavya's browser on a computer only): one from before simple
   *  permissions (CLI ≤ 1.11.x, app ≤ 1.3.x) judges payments, banking, government and password sites by its own categories
   *  and opens one only when its policy names it (tavya-error df96fe87b088163d). Kept for this connection. */
  named?: Set<string>;
  /** The policy last sent (its sites lent to agents): its version and JSON. */
  policy: { version: number; json: string };
  /** Tasks attached to it (they hold pages or sent it a command). */
  attached: Map<string, { organizationId: string; projectId: string; person?: string; at: number }>;
}
/**
 * Where a live view's stream goes (the person's console socket, src/gateway/person-browser-routes.ts tabView): each frame the
 * browser paints (a JPEG, base64; `w`×`h` the page's viewport in CSS pixels), and once, why it ended.
 */
export interface ViewSink {
  frame(frame: { seq: number; data: string; w: number; h: number }): void;
  ended(why: { code: string; reason: string }): void;
}
/** A page as its person's Show tab names it: its title and address when a command last saw them, and when. */
export interface PageInfo { title?: string; url?: string; at: number }
/** What an extension answered: `ok` with data, or not, with its refusal's code and details. */
export type BrowserResult = { ok: true; data: Record<string, unknown> } | ({ ok: false; error: string; code?: string } & Record<string, unknown>);

export interface HubEvents<K extends string = BrowserKind> {
  /** The extension connected (after `hello`): send it the person's policy. */
  hello(connection: BrowserConnection<K>): Promise<void>;
  /** A message the extension sent on the person's behalf (stop, resume, a site's rule). */
  message(connection: BrowserConnection<K>, message: Record<string, unknown>): Promise<void>;
  /** Whether its grant still stands (checked on every ping: revoking signs it out at once). */
  grantLive(grantId: string): Promise<boolean>;
  /** A question the extension asks and waits for (`{type: 'request', id, op, …}` → `{type: 'response', id, ok, data | error}`). */
  request?(connection: BrowserConnection<K>, message: Record<string, unknown>): Promise<unknown>;
  /** What a browser holds of a task changed (a page opened, closed or went elsewhere): its person's Show tab keeps it (BrowserPages). */
  pagesChanged?(connection: BrowserConnection<K>, taskId: string): Promise<void>;
  /** A picture of a task's page as its window shows it (an agent's screenshot, or Show tab's live view): its person's live view keeps the last. */
  pictured?(connection: BrowserConnection<K>, taskId: string, pageId: number, png: string): void;
  /** It ran a command for a task (answered ok): that task is working in the person's browser now (its turns are a live flow). */
  used?(connection: BrowserConnection<K>, taskId: string): Promise<void>;
  /** A connection that had said hello closed: its code, its words, and tavya's own reason when tavya ended it (the history). */
  closed?(connection: BrowserConnection<K>, close: { code: number; reason: string; endedBy?: string }): Promise<void>;
}

const PING_MS = 20_000;
const HELLO_MS = 10_000;
/** What every command still waiting gets when its browser disconnects (never the browser's own answer). */
const DISCONNECTED: BrowserResult = Object.freeze({ ok: false, error: 'The browser disconnected', code: 'offline' });

export class BrowserHub<K extends string = BrowserKind> {
  private connections = new Map<string, Set<BrowserConnection<K>>>();
  /** Live views (Show tab), by their id: the browser streaming it and where its frames go. */
  private views = new Map<string, { connection: BrowserConnection<K>; sink: ViewSink }>();
  private timer?: NodeJS.Timeout;
  /** Commands waiting for a person's browser to connect (whenOnline). */
  private arrivals = new Map<string, Set<() => void>>();
  /** History writes of closes still under way (close() lets them land). */
  private writes = new Set<Promise<void>>();
  constructor(private events: HubEvents<K>) {}

  /** A socket the gateway authenticated for this grant's person. */
  accept(ws: WebSocket, grant: { id: string; userId: string; kind?: K; app?: 'cli' | 'desktop' }): void {
    const connection: BrowserConnection<K> = { id: crypto.randomUUID(), userId: grant.userId, grantId: grant.id, kind: grant.kind ?? 'extension' as K, ws, connectedAt: Date.now(),
      ...(grant.app ? { app: grant.app } : {}),
      device: { id: '', browser: '', version: '' }, pages: new Set(), pageInfo: new Map(), pending: new Map(), alive: true, lastHeard: Date.now(),
      policy: { version: 0, json: '' }, attached: new Map() };
    const hello = setTimeout(() => ws.close(4001, 'hello expected'), HELLO_MS);
    ws.on('message', (raw) => {
      let message: Record<string, any>;
      try { message = JSON.parse(String(raw)); } catch { return; }
      connection.alive = true;
      connection.lastHeard = Date.now();
      if (message.type === 'hello') {
        clearTimeout(hello);
        const device = message.device ?? {};
        const extensionId = String(message.extension?.id ?? '');
        connection.device = { id: String(device.id ?? '').slice(0, 64), browser: String(device.browser ?? '').slice(0, 80), version: String(device.version ?? '').slice(0, 20),
          ...(/^[a-p]{32}$/.test(extensionId) ? { extensionId } : {}) };
        connection.credentials = Number(message.capabilities?.credentials) >= 1;
        connection.receipts = Number(message.capabilities?.receipts) >= 1;
        connection.reveal = Number(message.capabilities?.reveal) >= 1;
        connection.ordinary = Number(message.capabilities?.ordinary) >= 1;
        connection.files = Number(message.capabilities?.files) >= 1;
        connection.transfers = Number(message.capabilities?.transfers) >= 1;
        connection.selects = Number(message.capabilities?.selects) >= 1;
        connection.drive = Number(message.capabilities?.drive) >= 1;
        connection.focused = Number(message.capabilities?.focused) >= 1;
        connection.fills = Number(message.capabilities?.fills) >= 1;
        connection.characters = Number(message.capabilities?.characters) >= 1;
        for (const page of Array.isArray(message.pages) ? message.pages.slice(0, 500) : [])
          if (page?.taskId && page.pageId !== undefined) connection.pages.add(`${page.taskId}:${page.pageId}`);
        let set = this.connections.get(grant.userId);
        if (!set) this.connections.set(grant.userId, set = new Set());
        // The same browser profile again (its old socket died silently, a VPN switched): the old one is dead or
        // about to be. It goes now, and the tasks attached to it stay attached here (their strictest policy with them).
        const replaced = [...set].filter((old) => connection.device.id && old.device.id === connection.device.id && old.grantId === connection.grantId && old.kind === connection.kind);
        set.add(connection);
        for (const old of replaced) {
          for (const [taskId, task] of old.attached) if (!connection.attached.has(taskId)) connection.attached.set(taskId, task);
          for (const [page, info] of old.pageInfo) if (connection.pages.has(page)) connection.pageInfo.set(page, info);
          old.endedBy = 'replaced';
          set.delete(old);
          old.ws.terminate();
        }
        connection.helloAt = Date.now();
        void this.events.hello(connection).then(() => this.arrived(connection.userId, connection.kind), () => ws.close(1011, 'unavailable'));
        this.ensureTimer();
        return;
      }
      if (message.type === 'result' && typeof message.id === 'string') {
        const waiting = connection.pending.get(message.id);
        if (!waiting) return;
        connection.pending.delete(message.id);
        clearTimeout(waiting.timer);
        const { type: _type, id: _id, ok, data, ...rest } = message;
        waiting.resolve(ok === true ? { ok: true, data: data ?? {} } : { ok: false, error: String(rest.error ?? 'failed'), ...rest });
        return;
      }
      // A live view's frame, and its end (Show tab): to the console that watches it, never kept.
      if (message.type === 'frame' && typeof message.view === 'string') {
        const view = this.views.get(message.view);
        if (view?.connection === connection && typeof message.data === 'string')
          view.sink.frame({ seq: Number(message.seq) || 0, data: message.data, w: Number(message.w) || 0, h: Number(message.h) || 0 });
        return;
      }
      if (message.type === 'view-ended' && typeof message.view === 'string') {
        const view = this.views.get(message.view);
        if (view?.connection !== connection) return;
        this.views.delete(message.view);
        view.sink.ended({ code: String(message.code ?? 'ended').slice(0, 40), reason: String(message.reason ?? '').slice(0, 300) });
        return;
      }
      if (message.type === 'pong') return;
      // The extension checking the connection itself (after a network change): any answer proves it.
      if (message.type === 'ping') { this.send(connection, { type: 'pong' }); return; }
      // Extensions acknowledge each policy (an older protocol): nothing waits on it now.
      if (message.type === 'policy-ack') return;
      // A tab of a task's closed in the browser (the person closed it, or its window): it can no longer be shown (extension 1.4.0).
      if (message.type === 'page-closed' && typeof message.taskId === 'string' && message.pageId !== undefined) {
        this.forgetPage(connection, message.taskId, Number(message.pageId));
        return;
      }
      if (message.type === 'request' && typeof message.id === 'string') {
        const id = message.id.slice(0, 64);
        const answer = this.events.request ? this.events.request(connection, message) : Promise.reject(new Error('unknown request'));
        void answer.then((data) => this.send(connection, { type: 'response', id, ok: true, data: data ?? {} }),
          (error) => this.send(connection, { type: 'response', id, ok: false, error: error instanceof Error ? error.message : String(error) }));
        return;
      }
      void this.events.message(connection, message).catch(() => undefined);
    });
    ws.on('close', (code: number, reason: Buffer | string) => {
      clearTimeout(hello);
      this.connections.get(grant.userId)?.delete(connection);
      if (!this.connections.get(grant.userId)?.size) this.connections.delete(grant.userId);
      for (const [, waiting] of connection.pending) { clearTimeout(waiting.timer); waiting.resolve(DISCONNECTED); }
      connection.pending.clear();
      for (const [id, view] of this.views) if (view.connection === connection) {
        this.views.delete(id);
        view.sink.ended({ code: 'offline', reason: 'The browser disconnected.' });
      }
      if (connection.helloAt === undefined || !this.events.closed) return;
      const written = this.events.closed(connection, { code: Number(code) || 1006, reason: String(reason ?? ''), ...(connection.endedBy ? { endedBy: connection.endedBy } : {}) })
        .catch((error) => console.warn('[browser] history write failed:', error?.message ?? error));
      this.writes.add(written);
      void written.finally(() => this.writes.delete(written));
    });
    ws.on('error', () => {});
  }

  /** Until the closes it is still writing to the history are written: what a command reads of that history then says why each browser left. */
  async closesWritten(): Promise<void> { await Promise.allSettled(this.writes); }

  private ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.ping(), PING_MS);
    this.timer.unref();
  }

  private async ping() {
    for (const set of this.connections.values()) for (const connection of set) {
      if (!connection.alive) { connection.endedBy ??= 'heartbeat'; connection.ws.terminate(); continue; }
      if (!(await this.events.grantLive(connection.grantId).catch(() => true))) { connection.endedBy ??= 'signed out'; connection.ws.terminate(); continue; }
      connection.alive = false;
      this.send(connection, { type: 'ping' });
    }
  }

  send(connection: BrowserConnection<K>, message: Record<string, unknown>): void {
    if (connection.ws.readyState === 1) connection.ws.send(JSON.stringify(message));
  }

  /** Send a browser a policy, numbered (`policyVersion`), unless it holds the same one. Returns its version. */
  pushPolicy(connection: BrowserConnection<K>, policy: Record<string, unknown>, type: 'policy' | 'welcome' = 'policy', extra: Record<string, unknown> = {}): number {
    const json = JSON.stringify(policy);
    if (type === 'policy' && json === connection.policy.json) return connection.policy.version;
    const version = ++connection.policy.version;
    connection.policy.json = json;
    this.send(connection, { type, ...extra, policy: { ...policy, policyVersion: version } });
    return version;
  }

  /**
   * The browser of this kind a task's command goes to: the one holding its page, else one with its pages, else the
   * newest that agents may give input to (an outdated copy left installed beside the store's: wiki features/person-devices
   * § Outdated browsers), else the newest.
   */
  pick(userId: string, taskId: string, pageId?: number, kind: K = 'extension' as K): BrowserConnection<K> | undefined {
    const connections = this.online(userId, kind);
    const holder = pageId !== undefined ? connections.find((c) => c.pages.has(`${taskId}:${pageId}`)) : undefined;
    const ownPages = connections.find((c) => [...c.pages].some((page) => page.startsWith(`${taskId}:`)));
    return holder ?? ownPages ?? connections.find((c) => c.focused) ?? connections[0];
  }

  /** Every connected browser of a person of this kind (default their extensions; `any`: every kind), newest first. */
  online(userId: string, kind: K | 'any' = 'extension' as K): BrowserConnection<K>[] {
    // A socket tavya is closing (a close handshake lasts up to 30 s) stays in the set until it ends, but carries
    // nothing: a command or policy sent to it would vanish, and every action after it would ask.
    return [...(this.connections.get(userId) ?? [])].filter((c) => c.ws.readyState !== 2 && c.ws.readyState !== 3 && (kind === 'any' || c.kind === kind))
      .sort((a, b) => b.connectedAt - a.connectedAt);
  }

  /** The kind of browser holding this task's pages, when only one kind does (a call that names none goes there). */
  holdingKind(userId: string, taskId: string): K | undefined {
    const kinds = new Set(this.online(userId, 'any').filter((c) => [...c.pages].some((page) => page.startsWith(`${taskId}:`))).map((c) => c.kind));
    return kinds.size === 1 ? [...kinds][0] : undefined;
  }

  /** Every connected extension with a task of this person's attached (a task of theirs in someone else's browser too), or theirs. */
  servingPerson(userId: string): BrowserConnection<K>[] {
    const out = this.online(userId, 'any');
    for (const set of this.connections.values()) for (const connection of set)
      if (connection.userId !== userId && [...connection.attached.values()].some((task) => task.person === userId)) out.push(connection);
    return out;
  }

  /** Tell every browser of a person (a policy change, a stop). */
  broadcast(userId: string, message: Record<string, unknown>): void {
    for (const connection of this.online(userId, 'any')) this.send(connection, message);
  }

  /** Close the sockets of a grant (signed out from Profile, or revoked). */
  disconnectGrant(grantId: string): void {
    for (const set of this.connections.values()) for (const connection of set) if (connection.grantId === grantId) {
      connection.endedBy ??= 'signed out';
      connection.ws.close(4003, 'signed out');
    }
  }

  /**
   * Run a command in a person's browser: on the extension holding the task's
   * page when one is named (else the one connected last), answered within `ms`.
   */
  async command(userId: string, command: { taskId: string; pageId?: number; name: string } & Record<string, unknown>, ms: number,
    kind: K = 'extension' as K): Promise<BrowserResult> {
    const connection = this.pick(userId, command.taskId, command.pageId, kind);
    if (!connection) return { ok: false, error: 'not connected', code: 'offline' };
    return this.commandOn(connection, command, ms);
  }

  /**
   * Run a command on one browser, as command `id` (the receipt it is asked about after a drop).
   * A socket already closed sends nothing: `unsent`, so it may be sent elsewhere as it is.
   */
  async commandOn(connection: BrowserConnection<K>, command: { taskId: string; pageId?: number; name: string } & Record<string, unknown>, ms: number,
    id: string = crypto.randomUUID()): Promise<BrowserResult> {
    if (connection.ws.readyState !== 1) return { ok: false, error: 'not connected', code: 'offline', unsent: true };
    const { taskId: _taskId, pageId: _pageId, ...message } = command;
    const result = await new Promise<BrowserResult>((resolve) => {
      const timer = setTimeout(() => { connection.pending.delete(id); resolve({ ok: false, error: 'The browser did not answer in time', code: 'timeout' }); }, ms);
      connection.pending.set(id, { resolve, timer });
      this.send(connection, { type: 'command', id, ...message });
    });
    if (result.ok)
      void this.events.used?.(connection, command.taskId).catch((error) => console.warn('[browser] use not kept:', error?.message ?? error));
    const data = result.ok ? result.data : undefined;
    const seen = (page: { page_id?: unknown; url?: unknown; title?: unknown }) => {
      if (typeof page.page_id !== 'number') return;
      const key = `${command.taskId}:${page.page_id}`;
      connection.pages.add(key);
      const before = connection.pageInfo.get(key);
      connection.pageInfo.set(key, { ...(typeof page.title === 'string' ? { title: page.title.slice(0, 200) } : before?.title ? { title: before.title } : {}),
        ...(typeof page.url === 'string' ? { url: page.url } : before?.url ? { url: before.url } : {}), at: Date.now() });
    };
    if (data) seen(data);
    // A page held on its way to a site (a refusal naming its page: the tab stays open on tavya's held page) is the task's too.
    const refused = result.ok ? undefined : result;
    const held = typeof refused?.page_id === 'number' ? refused.page_id : undefined;
    if (held !== undefined) seen({ page_id: held, ...(typeof refused?.url === 'string' ? { url: refused.url } : {}) });
    if (data && command.name === 'take_screenshot' && typeof data.png === 'string' && typeof data.page_id === 'number'
      && (command.args as { full_page?: unknown } | undefined)?.full_page !== true) {
      try { this.events.pictured?.(connection, command.taskId, data.page_id, data.png); } catch (error) { console.warn('[browser] picture not kept:', (error as Error)?.message ?? error); }
    }
    if (data && typeof data.closed === 'number') this.forgetPage(connection, command.taskId, data.closed);
    if (data && Array.isArray(data.pages)) {
      for (const page of connection.pages) if (page.startsWith(`${command.taskId}:`)) connection.pages.delete(page);
      for (const page of data.pages as Array<{ page_id?: number }>) seen(page);
      for (const page of connection.pageInfo.keys()) if (!connection.pages.has(page)) connection.pageInfo.delete(page);
    }
    if (held !== undefined || (data && (typeof data.page_id === 'number' || typeof data.closed === 'number' || Array.isArray(data.pages))))
      this.pagesChanged(connection, command.taskId);
    return result;
  }

  forgetPage(connection: BrowserConnection<K>, taskId: string, pageId: number): void {
    connection.pages.delete(`${taskId}:${pageId}`);
    connection.pageInfo.delete(`${taskId}:${pageId}`);
    this.pagesChanged(connection, taskId);
  }

  private pagesChanged(connection: BrowserConnection<K>, taskId: string): void {
    void this.events.pagesChanged?.(connection, taskId).catch((error) => console.warn('[browser] pages not kept:', error?.message ?? error));
  }

  /**
   * Bring a task's page to the front in its person's browser (`reveal`, never an agent's command: its person's
   * Show tab): its window focused, its tab active, its group expanded. Answered within `ms`; a browser too old
   * to know the message is never sent it (it would stay silent): `update`.
   */
  async reveal(connection: BrowserConnection<K>, taskId: string, pageId: number, ms: number): Promise<BrowserResult> {
    if (!connection.reveal) return { ok: false, error: 'too old to show tabs', code: 'update' };
    if (connection.ws.readyState !== 1) return { ok: false, error: 'not connected', code: 'offline' };
    const id = crypto.randomUUID();
    const result = await new Promise<BrowserResult>((resolve) => {
      const timer = setTimeout(() => { connection.pending.delete(id); resolve({ ok: false, error: 'The browser did not answer in time', code: 'timeout' }); }, ms);
      connection.pending.set(id, { resolve, timer });
      this.send(connection, { type: 'reveal', id, task: { id: taskId }, page_id: pageId });
    });
    if (!result.ok && result.code === 'no_page') this.forgetPage(connection, taskId, pageId);
    return result;
  }

  /**
   * Show tab's live view (`drive`, never an agent's command: its person's own look and input): the browser streams the
   * task's page to `sink` until stopView, the page closes or either side goes. Answered within `ms` with the page's
   * viewport ({page_id, width, height}); a browser without `drive` is never sent it: `update`.
   */
  async startView(connection: BrowserConnection<K>, view: { id: string; task: { id: string } & Record<string, unknown>; pageId: number;
    maxWidth?: number; maxHeight?: number; quality?: number }, sink: ViewSink, ms: number): Promise<BrowserResult> {
    if (!connection.drive) return { ok: false, error: 'too old to be used from tavya', code: 'update' };
    if (connection.ws.readyState !== 1) return { ok: false, error: 'not connected', code: 'offline' };
    const id = crypto.randomUUID();
    // Its frames may come before its answer: they go to the sink from the start.
    this.views.set(view.id, { connection, sink });
    const result = await new Promise<BrowserResult>((resolve) => {
      const timer = setTimeout(() => { connection.pending.delete(id); resolve({ ok: false, error: 'The browser did not answer in time', code: 'timeout' }); }, ms);
      connection.pending.set(id, { resolve, timer });
      this.send(connection, { type: 'view-start', id, view: view.id, task: view.task, page_id: view.pageId,
        ...(view.maxWidth ? { max_width: view.maxWidth } : {}), ...(view.maxHeight ? { max_height: view.maxHeight } : {}), ...(view.quality ? { quality: view.quality } : {}) });
    });
    if (!result.ok) {
      if (this.views.get(view.id)?.sink === sink) this.views.delete(view.id);
      if (result.code === 'no_page') this.forgetPage(connection, view.task.id, view.pageId);
    }
    return result;
  }

  /** The person's input to a live view (checked by src/domain/tab-input.ts), and the frames their console painted. */
  viewInput(viewId: string, events: unknown[]): void {
    const view = this.views.get(viewId);
    if (view) this.send(view.connection, { type: 'view-input', view: viewId, events });
  }
  viewAck(viewId: string, seq: number): void {
    const view = this.views.get(viewId);
    if (view) this.send(view.connection, { type: 'view-ack', view: viewId, seq });
  }
  /** The console stopped watching: the browser stops streaming. */
  stopView(viewId: string): void {
    const view = this.views.get(viewId);
    if (!view) return;
    this.views.delete(viewId);
    this.send(view.connection, { type: 'view-stop', view: viewId });
  }

  /**
   * What became of command `of`, sent on a socket that dropped before it answered (wiki
   * features/person-devices § 3): asked of the browser that is back. Its own answer when it kept
   * a receipt of having run it (waiting for one still running, up to `ms`); undefined when it has
   * none (never received, or cut off mid-run), so the caller never sends a click twice blind.
   */
  async receipt(connection: BrowserConnection<K>, of: string, ms: number): Promise<BrowserResult | undefined> {
    if (!connection.receipts || connection.ws.readyState !== 1) return undefined;
    const id = crypto.randomUUID();
    const answer = await new Promise<BrowserResult>((resolve) => {
      const timer = setTimeout(() => { connection.pending.delete(id); resolve({ ok: false, error: 'timeout', code: 'timeout' }); }, ms);
      connection.pending.set(id, { resolve, timer });
      this.send(connection, { type: 'result-of', id, of });
    });
    if (!answer.ok || answer.data.receipt !== 'done' || !answer.data.answer || typeof answer.data.answer !== 'object') return undefined;
    const { type: _type, id: _id, ok, data, ...rest } = answer.data.answer as Record<string, unknown>;
    return ok === true ? { ok: true, data: (data ?? {}) as Record<string, unknown> } : { ok: false, error: String(rest.error ?? 'failed'), ...rest };
  }

  /**
   * Wait for one of a person's browsers to connect (its hello handled, so it holds its policy's welcome):
   * true when one did within `ms`, false when not (or `signal` aborted).
   */
  whenOnline(userId: string, ms: number, signal?: AbortSignal, kind: K = 'extension' as K): Promise<boolean> {
    if (ms <= 0 || signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const key = `${kind}:${userId}`;
      const waiters = this.arrivals.get(key) ?? new Set();
      this.arrivals.set(key, waiters);
      const done = (value: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        waiters.delete(waiter);
        if (!waiters.size && this.arrivals.get(key) === waiters) this.arrivals.delete(key);
        resolve(value);
      };
      const waiter = () => done(true);
      const aborted = () => done(false);
      const timer = setTimeout(() => done(false), ms);
      timer.unref?.();
      signal?.addEventListener('abort', aborted, { once: true });
      waiters.add(waiter);
    });
  }

  private arrived(userId: string, kind: K) {
    // Each waiter removes itself as it runs (deleting the current entry is safe while iterating a Set).
    for (const waiter of this.arrivals.get(`${kind}:${userId}`) ?? []) waiter();
  }

  /** tavya is stopping: every socket ends (recorded as `restarting`), and the history writes get a moment to land. */
  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    const closed: Promise<unknown>[] = [];
    for (const set of this.connections.values()) for (const connection of set) {
      connection.endedBy ??= 'restarting';
      // A real socket says `close` a moment after terminate(): its history write starts then.
      if (connection.ws.readyState !== 3) closed.push(new Promise((resolve) => connection.ws.once('close', resolve)));
      // 1012 (service restart) first, so the extension spreads its return over a wider window (jitter
      // after a deploy); a socket that does not finish the handshake at once is cut.
      try { connection.ws.close(1012, 'tavya restarting'); } catch {}
      const ws = connection.ws;
      setTimeout(() => { if (ws.readyState !== 3) ws.terminate(); }, 500).unref?.();
    }
    this.connections.clear();
    const deadline = new Promise((resolve) => setTimeout(resolve, 2_000).unref());
    await Promise.race([Promise.allSettled(closed).then(() => Promise.allSettled(this.writes)), deadline]);
  }
}
