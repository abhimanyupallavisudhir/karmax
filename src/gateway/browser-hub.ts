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

export interface BrowserDevice { id: string; browser: string; version: string }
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
  /** The extension speaks the decide protocol (`policy: {decide: 1}` in its hello): it acknowledges each policy version itself. */
  decides: boolean;
  /** It types vault values tavya sends (`capabilities: {credentials: 1}` in its hello, extension 1.3.0): fill_credential. */
  credentials?: boolean;
  /** It keeps a receipt of each command it ran (`capabilities: {receipts: 1}`, extension 1.3.x): asked with `result-of` after a drop (receipt()). */
  receipts?: boolean;
  /** It brings a task's tab to the front when its person asks (`capabilities: {reveal: 1}`, extension 1.4.0, CLI 1.10.0, app 1.3.0): reveal(). */
  reveal?: boolean;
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
  /** The policy this browser holds (wiki features/autonomy § Old extensions): the version last sent, the JSON sent, the version it acknowledged. */
  policy: { version: number; json: string; acked: number; waiters: Array<() => void> };
  /** Tasks attached to it (they hold pages or sent it a command), each with what decide() needs to judge for it; sites decide() allowed for one of them. */
  attached: Map<string, { organizationId: string; projectId: string; person?: string; at: number }>;
  learned: Set<string>;
}
/** A page as its person's Show tab names it: its title and address when a command last saw them, and when. */
export interface PageInfo { title?: string; url?: string; at: number }
/** What an extension answered: `ok` with data, or not, with its refusal's code and details. */
export type BrowserResult = { ok: true; data: Record<string, unknown> } | ({ ok: false; error: string; code?: string } & Record<string, unknown>);

export interface HubEvents<K extends string = BrowserKind> {
  /** The extension connected (after `hello`): send it the person's policy. */
  hello(connection: BrowserConnection<K>, stopped: boolean, said?: { resumed?: { of?: number } }): Promise<void>;
  /** A message the extension sent on the person's behalf (stop, resume, a site's rule). */
  message(connection: BrowserConnection<K>, message: Record<string, unknown>): Promise<void>;
  /** Whether its grant still stands (checked on every ping: revoking signs it out at once). */
  grantLive(grantId: string): Promise<boolean>;
  /** A question the extension asks and waits for (`{type: 'request', id, op, …}` → `{type: 'response', id, ok, data | error}`). */
  request?(connection: BrowserConnection<K>, message: Record<string, unknown>): Promise<unknown>;
  /** What a browser holds of a task changed (a page opened, closed or went elsewhere): its person's Show tab keeps it (BrowserPages). */
  pagesChanged?(connection: BrowserConnection<K>, taskId: string): Promise<void>;
  /** It ran a command for a task (answered ok): that task is working in the person's browser now (its turns are a live flow). */
  used?(connection: BrowserConnection<K>, taskId: string): Promise<void>;
  /** A connection that had said hello closed: its code, its words, and tavya's own reason when tavya ended it (the history). */
  closed?(connection: BrowserConnection<K>, close: { code: number; reason: string; endedBy?: string }): Promise<void>;
}

const PING_MS = 20_000;
/** The task id of a policy barrier's command (an older extension answers it after storing the policy before it). */
export const BARRIER_TASK = 'tavya-policy-barrier';
const HELLO_MS = 10_000;
/** What every command still waiting gets when its browser disconnects (never the browser's own answer). */
const DISCONNECTED: BrowserResult = Object.freeze({ ok: false, error: 'The browser disconnected', code: 'offline' });

export class BrowserHub<K extends string = BrowserKind> {
  private connections = new Map<string, Set<BrowserConnection<K>>>();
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
      device: { id: '', browser: '', version: '' }, pages: new Set(), pageInfo: new Map(), pending: new Map(), alive: true, lastHeard: Date.now(), decides: false,
      policy: { version: 0, json: '', acked: 0, waiters: [] }, attached: new Map(), learned: new Set() };
    const hello = setTimeout(() => ws.close(4001, 'hello expected'), HELLO_MS);
    ws.on('message', (raw) => {
      let message: Record<string, any>;
      try { message = JSON.parse(String(raw)); } catch { return; }
      connection.alive = true;
      connection.lastHeard = Date.now();
      if (message.type === 'hello') {
        clearTimeout(hello);
        const device = message.device ?? {};
        connection.device = { id: String(device.id ?? '').slice(0, 64), browser: String(device.browser ?? '').slice(0, 80), version: String(device.version ?? '').slice(0, 20) };
        connection.decides = Number(message.policy?.decide) >= 1;
        connection.credentials = Number(message.capabilities?.credentials) >= 1;
        connection.receipts = Number(message.capabilities?.receipts) >= 1;
        connection.reveal = Number(message.capabilities?.reveal) >= 1;
        connection.ordinary = Number(message.capabilities?.ordinary) >= 1;
        connection.files = Number(message.capabilities?.files) >= 1;
        connection.transfers = Number(message.capabilities?.transfers) >= 1;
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
        void this.events.hello(connection, message.stopped === true,
          message.resumed && typeof message.resumed === 'object' ? { resumed: { of: Number(message.resumed.of) } } : {}).then(() => this.arrived(connection.userId, connection.kind), () => ws.close(1011, 'unavailable'));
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
      if (message.type === 'pong') return;
      // The extension checking the connection itself (after a network change): any answer proves it.
      if (message.type === 'ping') { this.send(connection, { type: 'pong' }); return; }
      if (message.type === 'policy-ack') { this.acknowledged(connection, Number(message.version)); return; }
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
      // A wait for its policy-ack ends now (not after ACK_WAIT_MS): the command it guards finds the socket closed.
      for (const waiter of connection.policy.waiters.splice(0)) waiter();
      if (connection.helloAt === undefined || !this.events.closed) return;
      const written = this.events.closed(connection, { code: Number(code) || 1006, reason: String(reason ?? ''), ...(connection.endedBy ? { endedBy: connection.endedBy } : {}) })
        .catch((error) => console.warn('[browser] history write failed:', error?.message ?? error));
      this.writes.add(written);
      void written.finally(() => this.writes.delete(written));
    });
    ws.on('error', () => {});
  }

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

  /**
   * Send a browser a policy, numbered (`policyVersion`), unless it holds the same one. It counts as
   * held once the browser acknowledges it: an extension speaking the decide protocol says so
   * (`policy-ack`); an older one is sent a harmless command right behind it (a barrier: the
   * socket is ordered and it handles messages in turn, so its answer comes after the policy was
   * stored). Returns the version it must hold.
   */
  pushPolicy(connection: BrowserConnection<K>, policy: Record<string, unknown>, type: 'policy' | 'welcome' = 'policy', extra: Record<string, unknown> = {}): number {
    const json = JSON.stringify(policy);
    if (type === 'policy' && json === connection.policy.json) return connection.policy.version;
    const version = ++connection.policy.version;
    connection.policy.json = json;
    this.send(connection, { type, ...extra, policy: { ...policy, policyVersion: version } });
    if (!connection.decides) this.barrier(connection, version);
    return version;
  }

  /**
   * An older extension's acknowledgement: its own answer (`result`) to a command sent behind the
   * policy. Silence is none: a barrier no answer reaches in time is forgotten, a disconnect settles
   * nothing, and until a later one is answered that browser's actions ask.
   */
  private barrier(connection: BrowserConnection<K>, version: number) {
    if (connection.ws.readyState !== 1) return;
    const id = crypto.randomUUID();
    const timer = setTimeout(() => connection.pending.delete(id), PING_MS);
    connection.pending.set(id, { timer, resolve: (result) => { if (result !== DISCONNECTED) this.acknowledged(connection, version); } });
    this.send(connection, { type: 'command', id, name: 'list_pages', args: {}, task: { id: BARRIER_TASK } });
  }

  private acknowledged(connection: BrowserConnection<K>, version: number) {
    if (!Number.isFinite(version) || version <= connection.policy.acked || version > connection.policy.version) return;
    connection.policy.acked = version;
    for (const waiter of connection.policy.waiters.splice(0)) waiter();
  }

  /** Whether the browser holds the newest policy sent to it, waiting up to `ms` for it to say so. */
  async policyHeld(connection: BrowserConnection<K>, ms: number): Promise<boolean> {
    const held = () => connection.policy.acked >= connection.policy.version;
    if (held() || ms <= 0) return held();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      connection.policy.waiters.push(() => { clearTimeout(timer); resolve(); });
    });
    return held();
  }

  /** The browser of this kind a task's command goes to: the one holding its page, else one with its pages, else the newest. */
  pick(userId: string, taskId: string, pageId?: number, kind: K = 'extension' as K): BrowserConnection<K> | undefined {
    const connections = this.online(userId, kind);
    const holder = pageId !== undefined ? connections.find((c) => c.pages.has(`${taskId}:${pageId}`)) : undefined;
    const ownPages = connections.find((c) => [...c.pages].some((page) => page.startsWith(`${taskId}:`)));
    return holder ?? ownPages ?? connections[0];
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

  /** Every connected extension a task is attached to (it holds pages there or sent it a command). */
  attachedTo(taskId: string): BrowserConnection<K>[] {
    const out: BrowserConnection<K>[] = [];
    for (const set of this.connections.values()) for (const connection of set) if (connection.attached.has(taskId)) out.push(connection);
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
    if (result.ok && command.taskId !== BARRIER_TASK)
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
    if (data && typeof data.closed === 'number') this.forgetPage(connection, command.taskId, data.closed);
    if (data && Array.isArray(data.pages)) {
      for (const page of connection.pages) if (page.startsWith(`${command.taskId}:`)) connection.pages.delete(page);
      for (const page of data.pages as Array<{ page_id?: number }>) seen(page);
      for (const page of connection.pageInfo.keys()) if (!connection.pages.has(page)) connection.pageInfo.delete(page);
    }
    if (data && (typeof data.page_id === 'number' || typeof data.closed === 'number' || Array.isArray(data.pages)) && command.taskId !== BARRIER_TASK)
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
