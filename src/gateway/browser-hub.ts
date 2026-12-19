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
export interface BrowserConnection {
  id: string; userId: string; grantId: string; device: BrowserDevice; connectedAt: number; ws: WebSocket;
  /** Pages it holds: `<taskId>:<pageId>`. */
  pages: Set<string>;
  pending: Map<string, { resolve(result: BrowserResult): void; timer: NodeJS.Timeout }>;
  alive: boolean;
  /** The extension speaks the decide protocol (`policy: {decide: 1}` in its hello): it acknowledges each policy version itself. */
  decides: boolean;
  /** The policy this browser holds (wiki features/autonomy § Old extensions): the version last sent, the JSON sent, the version it acknowledged. */
  policy: { version: number; json: string; acked: number; waiters: Array<() => void> };
  /** Tasks attached to it (they hold pages or sent it a command), each with what decide() needs to judge for it; sites decide() allowed for one of them. */
  attached: Map<string, { organizationId: string; projectId: string; person?: string; at: number }>;
  learned: Set<string>;
}
/** What an extension answered: `ok` with data, or not, with its refusal's code and details. */
export type BrowserResult = { ok: true; data: Record<string, unknown> } | ({ ok: false; error: string; code?: string } & Record<string, unknown>);

export interface HubEvents {
  /** The extension connected (after `hello`): send it the person's policy. */
  hello(connection: BrowserConnection, stopped: boolean): Promise<void>;
  /** A message the extension sent on the person's behalf (stop, resume, a site's rule). */
  message(connection: BrowserConnection, message: Record<string, unknown>): Promise<void>;
  /** Whether its grant still stands (checked on every ping: revoking signs it out at once). */
  grantLive(grantId: string): Promise<boolean>;
  /** A question the extension asks and waits for (`{type: 'request', id, op, …}` → `{type: 'response', id, ok, data | error}`). */
  request?(connection: BrowserConnection, message: Record<string, unknown>): Promise<unknown>;
}

const PING_MS = 20_000;
/** The task id of a policy barrier's command (an older extension answers it after storing the policy before it). */
export const BARRIER_TASK = 'tavya-policy-barrier';
const HELLO_MS = 10_000;
/** What every command still waiting gets when its browser disconnects (never the browser's own answer). */
const DISCONNECTED: BrowserResult = Object.freeze({ ok: false, error: 'The browser disconnected', code: 'offline' });

export class BrowserHub {
  private connections = new Map<string, Set<BrowserConnection>>();
  private timer?: NodeJS.Timeout;
  constructor(private events: HubEvents) {}

  /** A socket the gateway authenticated for this grant's person. */
  accept(ws: WebSocket, grant: { id: string; userId: string }): void {
    const connection: BrowserConnection = { id: crypto.randomUUID(), userId: grant.userId, grantId: grant.id, ws, connectedAt: Date.now(),
      device: { id: '', browser: '', version: '' }, pages: new Set(), pending: new Map(), alive: true, decides: false,
      policy: { version: 0, json: '', acked: 0, waiters: [] }, attached: new Map(), learned: new Set() };
    const hello = setTimeout(() => ws.close(4001, 'hello expected'), HELLO_MS);
    ws.on('message', (raw) => {
      let message: Record<string, any>;
      try { message = JSON.parse(String(raw)); } catch { return; }
      connection.alive = true;
      if (message.type === 'hello') {
        clearTimeout(hello);
        const device = message.device ?? {};
        connection.device = { id: String(device.id ?? '').slice(0, 64), browser: String(device.browser ?? '').slice(0, 80), version: String(device.version ?? '').slice(0, 20) };
        connection.decides = Number(message.policy?.decide) >= 1;
        for (const page of Array.isArray(message.pages) ? message.pages.slice(0, 500) : [])
          if (page?.taskId && page.pageId !== undefined) connection.pages.add(`${page.taskId}:${page.pageId}`);
        let set = this.connections.get(grant.userId);
        if (!set) this.connections.set(grant.userId, set = new Set());
        set.add(connection);
        void this.events.hello(connection, message.stopped === true).catch(() => ws.close(1011, 'unavailable'));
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
      if (message.type === 'policy-ack') { this.acknowledged(connection, Number(message.version)); return; }
      if (message.type === 'request' && typeof message.id === 'string') {
        const id = message.id.slice(0, 64);
        const answer = this.events.request ? this.events.request(connection, message) : Promise.reject(new Error('unknown request'));
        void answer.then((data) => this.send(connection, { type: 'response', id, ok: true, data: data ?? {} }),
          (error) => this.send(connection, { type: 'response', id, ok: false, error: error instanceof Error ? error.message : String(error) }));
        return;
      }
      void this.events.message(connection, message).catch(() => undefined);
    });
    ws.on('close', () => {
      clearTimeout(hello);
      this.connections.get(grant.userId)?.delete(connection);
      if (!this.connections.get(grant.userId)?.size) this.connections.delete(grant.userId);
      for (const [, waiting] of connection.pending) { clearTimeout(waiting.timer); waiting.resolve(DISCONNECTED); }
      connection.pending.clear();
    });
  }

  private ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.ping(), PING_MS);
    this.timer.unref();
  }

  private async ping() {
    for (const set of this.connections.values()) for (const connection of set) {
      if (!connection.alive || !(await this.events.grantLive(connection.grantId).catch(() => true))) { connection.ws.terminate(); continue; }
      connection.alive = false;
      this.send(connection, { type: 'ping' });
    }
  }

  send(connection: BrowserConnection, message: Record<string, unknown>): void {
    if (connection.ws.readyState === 1) connection.ws.send(JSON.stringify(message));
  }

  /**
   * Send a browser a policy, numbered (`policyVersion`), unless it holds the same one. It counts as
   * held once the browser acknowledges it: an extension speaking the decide protocol says so
   * (`policy-ack`); an older one is sent a harmless command right behind it (a barrier: the
   * socket is ordered and it handles messages in turn, so its answer comes after the policy was
   * stored). Returns the version it must hold.
   */
  pushPolicy(connection: BrowserConnection, policy: Record<string, unknown>, type: 'policy' | 'welcome' = 'policy', extra: Record<string, unknown> = {}): number {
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
  private barrier(connection: BrowserConnection, version: number) {
    if (connection.ws.readyState !== 1) return;
    const id = crypto.randomUUID();
    const timer = setTimeout(() => connection.pending.delete(id), PING_MS);
    connection.pending.set(id, { timer, resolve: (result) => { if (result !== DISCONNECTED) this.acknowledged(connection, version); } });
    this.send(connection, { type: 'command', id, name: 'list_pages', args: {}, task: { id: BARRIER_TASK } });
  }

  private acknowledged(connection: BrowserConnection, version: number) {
    if (!Number.isFinite(version) || version <= connection.policy.acked || version > connection.policy.version) return;
    connection.policy.acked = version;
    for (const waiter of connection.policy.waiters.splice(0)) waiter();
  }

  /** Whether the browser holds the newest policy sent to it, waiting up to `ms` for it to say so. */
  async policyHeld(connection: BrowserConnection, ms: number): Promise<boolean> {
    const held = () => connection.policy.acked >= connection.policy.version;
    if (held() || ms <= 0) return held();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      connection.policy.waiters.push(() => { clearTimeout(timer); resolve(); });
    });
    return held();
  }

  /** The browser a task's command goes to: the one holding its page, else one with its pages, else the newest. */
  pick(userId: string, taskId: string, pageId?: number): BrowserConnection | undefined {
    const connections = this.online(userId);
    const holder = pageId !== undefined ? connections.find((c) => c.pages.has(`${taskId}:${pageId}`)) : undefined;
    const ownPages = connections.find((c) => [...c.pages].some((page) => page.startsWith(`${taskId}:`)));
    return holder ?? ownPages ?? connections[0];
  }

  /** Every connected extension of a person, newest first. */
  online(userId: string): BrowserConnection[] {
    return [...(this.connections.get(userId) ?? [])].sort((a, b) => b.connectedAt - a.connectedAt);
  }

  /** Every connected extension with a task of this person's attached (a task of theirs in someone else's browser too), or theirs. */
  servingPerson(userId: string): BrowserConnection[] {
    const out = this.online(userId);
    for (const set of this.connections.values()) for (const connection of set)
      if (connection.userId !== userId && [...connection.attached.values()].some((task) => task.person === userId)) out.push(connection);
    return out;
  }

  /** Every connected extension a task is attached to (it holds pages there or sent it a command). */
  attachedTo(taskId: string): BrowserConnection[] {
    const out: BrowserConnection[] = [];
    for (const set of this.connections.values()) for (const connection of set) if (connection.attached.has(taskId)) out.push(connection);
    return out;
  }

  /** Tell every extension of a person (a policy change, a stop). */
  broadcast(userId: string, message: Record<string, unknown>): void {
    for (const connection of this.online(userId)) this.send(connection, message);
  }

  /** Close the sockets of a grant (signed out from Profile, or revoked). */
  disconnectGrant(grantId: string): void {
    for (const set of this.connections.values()) for (const connection of set) if (connection.grantId === grantId) connection.ws.close(4003, 'signed out');
  }

  /**
   * Run a command in a person's browser: on the extension holding the task's
   * page when one is named (else the one connected last), answered within `ms`.
   */
  async command(userId: string, command: { taskId: string; pageId?: number; name: string } & Record<string, unknown>, ms: number): Promise<BrowserResult> {
    const connection = this.pick(userId, command.taskId, command.pageId);
    if (!connection) return { ok: false, error: 'not connected', code: 'offline' };
    return this.commandOn(connection, command, ms);
  }

  /** Run a command on one browser. */
  async commandOn(connection: BrowserConnection, command: { taskId: string; pageId?: number; name: string } & Record<string, unknown>, ms: number): Promise<BrowserResult> {
    if (connection.ws.readyState !== 1) return { ok: false, error: 'not connected', code: 'offline' };
    const id = crypto.randomUUID();
    const { taskId: _taskId, pageId: _pageId, ...message } = command;
    const result = await new Promise<BrowserResult>((resolve) => {
      const timer = setTimeout(() => { connection.pending.delete(id); resolve({ ok: false, error: 'The browser did not answer in time', code: 'timeout' }); }, ms);
      connection.pending.set(id, { resolve, timer });
      this.send(connection, { type: 'command', id, ...message });
    });
    const data = result.ok ? result.data : undefined;
    if (data && typeof data.page_id === 'number') connection.pages.add(`${command.taskId}:${data.page_id}`);
    if (data && typeof data.closed === 'number') connection.pages.delete(`${command.taskId}:${data.closed}`);
    if (data && Array.isArray(data.pages)) {
      for (const page of connection.pages) if (page.startsWith(`${command.taskId}:`)) connection.pages.delete(page);
      for (const page of data.pages as Array<{ page_id?: number }>) if (typeof page.page_id === 'number') connection.pages.add(`${command.taskId}:${page.page_id}`);
    }
    return result;
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    for (const set of this.connections.values()) for (const connection of set) connection.ws.terminate();
    this.connections.clear();
  }
}
