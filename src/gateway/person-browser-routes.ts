/**
 * HTTP and WebSocket surface of agents in people's own browsers (wiki
 * features/browser-extension):
 * - `/ws/browser`: the tavya extension's one outbound socket, authenticated by
 *   its own grant's access token (sent as a WebSocket subprotocol: browsers
 *   cannot set headers on a WebSocket). Those tokens open nothing else.
 * - `POST /api/person-browser`: the `person_browser` tool, for a task's agent.
 * - `/api/person-browser/uploads…`: a large file that tool stages before upload_file (wiki features/browser-capabilities
 *   § Large files): register it, each chunk's address (or its bytes, where the store has no addresses), complete.
 * - `GET /api/user/browser/uploads/:id/chunks/:n`: the person's own relay fetches a staged chunk (its own sign-in).
 * - `/api/user/browser…`: Profile → Browser & computer (the person, their CLI,
 *   or an agent acting for them, which may only narrow): always the caller's
 *   own browser, so nobody (an admin included) sets another person's, such as
 *   who answers its requests (`answeredBy`). `…/pages` and `…/pages/show`: Show
 *   tab, the person themself only.
 * - `/api/organizations/:id/browser-settings`: admins may turn it off.
 */
import { markPersonDeviceUse } from '../scheduling/live-flow.js';
import type http from 'node:http';
import type { WebSocket } from 'ws';
import type { Store } from '../store/db.js';
import { onceGiven } from '../platform/browser-connections.js';
import type { AppGrants } from '../auth/app-grants.js';
import { BROWSER_CLIENT_ID, CLI_CLIENT_ID, DESKTOP_CLIENT_ID } from '../auth/oauth-server.js';
import { requireHumanSubject, actorPrincipal, onlyYouText, personDecides, type CallerIdentity } from '../platform/identity.js';
import { DECIDE_IN_BROWSER } from '../platform/authz/presence.js';
import type { ScopedToken } from '../platform/tokens.js';
import { defaultParticipant } from '../platform/agent-authority.js';
import type { AgentRole } from '../domain/types.js';
import { normalizeSharing, widensSharing } from '../domain/personal-items.js';
import { ValidationError } from '../platform/errors.js';
import { queryNumber } from './query-params.js';
import { organizationSettingKey, storedDevice, type PersonBrowser } from '../platform/person-browser.js';
import { revokeSite } from '../platform/lent.js';
import type { BrowserConnection, BrowserHub, BrowserKind } from './browser-hub.js';
import type { AppGrant } from '../auth/app-grants.js';
import { hostOf } from '../../browser-extension/lib/policy.js';
import type { SignInHandovers } from '../platform/sign-in-handover.js';
import type { ModelLoginRenewals } from '../platform/model-login-renewal.js';
import { taskAddress, type BrowserPages } from '../platform/browser-pages.js';
import { UploadRefused } from '../platform/person-browser-uploads.js';
import { PERSON_BROWSER_UPLOAD_CHUNK_BYTES } from '../domain/person-browser-tool.js';
import { inputBudget, tabInputEvents } from '../domain/tab-input.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** A request's bytes, at most `limit` (a staged chunk sent to tavya itself). */
async function rawBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of req) {
    length += (part as Buffer).length;
    if (length > limit) throw new UploadRefused('bad_request', `a chunk is at most ${limit} bytes`);
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}

export const BROWSER_SOCKET_PATH = '/ws/browser';
/** Show tab's live view, for the person's console (tabView). */
export const TAB_VIEW_SOCKET_PATH = '/ws/tab-view';
/** A frame waiting to reach a console that slow is dropped: the browser sends the next once the console catches up. */
const TAB_VIEW_BUFFER_BYTES = 4 * 1024 * 1024;
/** A browser that only sends pictures is asked for one this often while its live view is open. */
const TAB_VIEW_PICTURE_MS = 2_500;
/** An offline browser, or one that ended its view (a drop), is asked again this often. */
const TAB_VIEW_RETRY_MS = 4_000;
/** A view that cannot become the tab by waiting: its tab is gone, or not this person's (the socket closes). */
const FINAL = new Set<string>(['closed', 'not_found', 'elsewhere']);
export const BROWSER_PROTOCOL = 'tavya-browser.v1';

/** Route → capability, for the gateway's table. */
export function personBrowserRouteCapability(p: string, read: boolean): string | undefined {
  // An agent using a person's browser uses one of their accounts, as an app connection does.
  if (p === '/api/person-browser' || p === '/api/person-browser/uploads' || p.startsWith('/api/person-browser/uploads/')) return 'connection:use';
  // Renewing a model login's sign-in in its signer's browser (task #1624): narrower than credential:write.
  if (p === '/api/model-logins/renew') return 'model-login:renew';
  // The person's own settings: the handler checks the subject.
  if (p === '/api/user/browser' || p.startsWith('/api/user/browser/')) return 'none';
  if (/^\/api\/organizations\/[^/]+\/browser-settings$/.test(p)) return read ? 'organization:read' : 'organization:edit';
  return undefined;
}

export interface PersonBrowserRouteDeps {
  store: Store;
  grants: AppGrants;
  service: PersonBrowser;
  hub: BrowserHub;
  /** tavya's own hosts, for the extension's never-open list. */
  consoleHosts(): string[];
  /** Sign-ins people give their tasks from the extension (wiki features/browser-extension § Sign-in handover). */
  handovers?: SignInHandovers;
  /** `renew_model_login` (src/platform/model-login-renewal.ts). */
  renewals?: ModelLoginRenewals;
  /** Show tab: a task's pages in its person's own browser (src/platform/browser-pages.ts). */
  pages?: BrowserPages;
  /**
   * Whether the caller may read a task (its pages are listed only then), judged where that task is: a person's
   * session is minted per scope, and `/api/user/browser/…` names none, so its own token holds no organization's
   * rights (indike #96: every task outside the operator's organization was dropped). `req` is the caller's request.
   */
  mayReadTask?(caller: { req: http.IncomingMessage; record?: ScopedToken; token: string }, taskId: string): Promise<boolean>;
}

type Json = (res: http.ServerResponse, status: number, body: unknown) => void;
type Body = (req: http.IncomingMessage) => Promise<any>;

const grantsOnUpgrade = new WeakMap<http.IncomingMessage, { id: string; userId: string; kind: BrowserKind; app?: 'cli' | 'desktop' } | { refused: string }>();

/**
 * Which browser a sign-in may connect as (wiki features/computer-browser): the
 * extension's own grant is the person's everyday browser; the person's own CLI or desktop app sign-in,
 * whole (no ceiling) and approved by them (not minted by an agent), is tavya's browser on their computer.
 * Anything else opens no browser socket (a task's token, an app password, a narrowed or agent-made grant).
 */
export function browserKindOf(grant: Pick<AppGrant, 'kind' | 'clientId' | 'ceiling' | 'createdBy'>): BrowserKind | undefined {
  return browserAdmission(grant).kind;
}

/**
 * Whether a sign-in may connect as one of its person's browsers, and why not when it is a CLI or desktop sign-in
 * that may not (said to it as it is closed, so `tavya relay` stops trying and says why instead of retrying quietly).
 */
export function browserAdmission(grant: Pick<AppGrant, 'kind' | 'clientId' | 'ceiling' | 'createdBy'>): { kind?: BrowserKind; refused?: string; app?: 'cli' | 'desktop' } {
  if (grant.clientId === BROWSER_CLIENT_ID && grant.kind === 'browser') return { kind: 'extension' };
  const whole = !grant.ceiling || !Object.keys(grant.ceiling).length;
  const computer = (grant.clientId === CLI_CLIENT_ID && grant.kind === 'cli') || (grant.clientId === DESKTOP_CLIENT_ID && grant.kind === 'app');
  if (!computer) return {};
  // A browser acts as its person everywhere: only a sign-in they made themselves, with nothing held back, may be one.
  if (grant.createdBy?.kind === 'agent') return { refused: 'An agent approved this sign-in: sign in yourself (tavya login) to open tavya’s browser' };
  if (!whole) return { refused: 'This sign-in is limited: sign in with full access (tavya login) to open tavya’s browser' };
  // Which program opened it (the CLI's `tavya relay` or the desktop app), from its sign-in: the person's step names that one.
  return { kind: 'computer', app: grant.clientId === DESKTOP_CLIENT_ID ? 'desktop' : 'cli' };
}

export class PersonBrowserRoutes {
  constructor(private deps: PersonBrowserRouteDeps) {}

  /** The extension's socket: its access token among the offered subprotocols. */
  async upgradePrincipal(req: http.IncomingMessage): Promise<string | undefined> {
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((part) => part.trim());
    if (!offered.includes(BROWSER_PROTOCOL)) return undefined;
    const token = offered.find((part) => part.startsWith('tva_'));
    const grant = token ? await this.deps.grants.authenticate(token) : undefined;
    const admission = grant ? browserAdmission(grant) : {};
    if (grant && admission.refused) { grantsOnUpgrade.set(req, { refused: admission.refused }); return `browser:${grant.id}`; }
    if (!grant || !admission.kind) return undefined;
    grantsOnUpgrade.set(req, { id: grant.id, userId: grant.userId, kind: admission.kind, ...(admission.app ? { app: admission.app } : {}) });
    return `browser:${grant.id}`;
  }

  /** The subprotocol the server answers with (the token is never echoed). */
  static handleProtocols(protocols: Set<string>): string | false {
    return protocols.has(BROWSER_PROTOCOL) ? BROWSER_PROTOCOL : false;
  }

  connection(ws: WebSocket, req: http.IncomingMessage): void {
    const grant = grantsOnUpgrade.get(req);
    if (!grant) { ws.close(4001, 'unauthorized'); return; }
    if ('refused' in grant) { ws.close(4003, grant.refused); return; }
    this.deps.hub.accept(ws, grant);
  }

  /**
   * Show tab's live view (wiki features/browser-extension § Show tab), the console's socket `/ws/tab-view?task=&page=`:
   * the person themself only (their own session; the gateway admits nobody else, `interactive`), about a task acting
   * for them that they may read. It says where the page is and paints the last picture tavya has at once (`view`, as
   * GET …/pages/view answers), then streams the page (`live`, then `frame`s) and sends the person's input (`input`,
   * checked by src/domain/tab-input.ts) and painted frames (`ack`) to their browser. A browser too old to be driven
   * sends a picture every few seconds instead (`view`, saying so); an offline one is asked again until it is back.
   */
  async tabView(ws: WebSocket, who: { userId: string; token: string; req: http.IncomingMessage; interactive: boolean; taskId: string; page?: number;
    maxWidth?: number; maxHeight?: number }): Promise<void> {
    const { pages, hub, store } = this.deps;
    const send = (message: Record<string, unknown>) => { if (ws.readyState === 1) ws.send(JSON.stringify(message)); };
    const { userId, taskId, page } = who;
    if (!who.interactive) { ws.close(4403, 'Only the person can see or use the tabs open in their browser.'); return; }
    if (!pages || !taskId || (page !== undefined && !Number.isInteger(page))) { ws.close(4400, 'task (its id) and page (a number, optional)'); return; }
    let open = true;
    let viewId: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    let audited = false;
    let told = false;
    const budget = inputBudget();
    ws.on('close', () => {
      open = false;
      clearTimeout(timer);
      if (viewId) hub.stopView(viewId);
      viewId = undefined;
    });
    ws.on('message', (raw) => {
      let message: Record<string, unknown>;
      try { message = JSON.parse(String(raw)); } catch { return; }
      if (!viewId) return;
      if (message.type === 'input') {
        const events = tabInputEvents(message.events);
        const allowed = budget.take(events.length);
        if (allowed) hub.viewInput(viewId, events.slice(0, allowed));
      } else if (message.type === 'ack' && Number.isInteger(message.seq)) hub.viewAck(viewId, message.seq as number);
    });
    const readable = !this.deps.mayReadTask || await this.deps.mayReadTask({ req: who.req, token: who.token }, taskId).catch(() => false);
    if (!readable) { send({ type: 'view', shown: false, code: 'not_found', reason: 'This task has no tab open in your browser.' }); ws.close(1000); return; }
    const first = await pages.view(userId, taskId, page, { last: true });
    if (!open) return;
    send({ type: 'view', ...first });
    if (!first.shown && FINAL.has(first.code)) {
      await store.appendAudit({ principalId: `user:${userId}`, action: 'person-browser.drive-tab', detail: { owner: userId, taskId, page: first.page ?? page, live: false, code: first.code } }).catch(() => undefined);
      ws.close(1000);
      return;
    }
    const later = (fn: () => Promise<void>, ms: number) => { clearTimeout(timer); if (open) timer = setTimeout(() => void fn().catch(() => undefined), ms); };
    /** Pictures, for a browser that cannot be driven. */
    const pictures = async (note: { reason: string; fix?: unknown; detail?: string }) => {
      if (!open) return;
      const answer = await pages.view(userId, taskId, page);
      if (!open) return;
      // Each picture says it is only one, and what to update (its `note`).
      send({ type: 'view', ...answer, ...(answer.shown ? { note } : {}) });
      if (!answer.shown && FINAL.has(answer.code)) { ws.close(1000); return; }
      later(() => pictures(note), TAB_VIEW_PICTURE_MS);
    };
    const begin = async () => {
      if (!open) return;
      const sink = {
        frame: (frame: { seq: number; data: string; w: number; h: number }) => {
          // A console that cannot keep up gets fewer frames, never a queue (the browser waits for its acks).
          if (ws.bufferedAmount > TAB_VIEW_BUFFER_BYTES) return;
          send({ type: 'frame', seq: frame.seq, image: `data:image/jpeg;base64,${frame.data}`, w: frame.w, h: frame.h, at: Date.now() });
        },
        ended: (why: { code: string; reason: string }) => {
          viewId = undefined;
          if (!open) return;
          send({ type: 'ended', ...why });
          // Closed, or taken over by the person's other device (asking again would take it back, and back again).
          if (why.code === 'closed' || why.code === 'replaced') { ws.close(1000); return; }
          later(begin, TAB_VIEW_RETRY_MS);
        },
      };
      const answer = await pages.drive(userId, taskId, page, sink, { ...(who.maxWidth ? { maxWidth: who.maxWidth } : {}), ...(who.maxHeight ? { maxHeight: who.maxHeight } : {}) });
      if (!open) { if (answer.live) hub.stopView(answer.view); return; }
      if (answer.live) {
        viewId = answer.view;
        const { view: _view, live: _live, ...rest } = answer;
        send({ type: 'live', ...rest });
        if (!audited) {
          audited = true;
          await store.appendAudit({ principalId: `user:${userId}`, action: 'person-browser.drive-tab', detail: { owner: userId, taskId, page: answer.page } }).catch(() => undefined);
        }
        return;
      }
      const { live: _live, ...said } = answer;
      // Once per view, what the person was told instead of the tab (a phone's Show tab sends no POST: this is its trace).
      if (!told) {
        told = true;
        await store.appendAudit({ principalId: `user:${userId}`, action: 'person-browser.drive-tab', detail: { owner: userId, taskId, page: answer.page ?? page, live: false, code: answer.code } }).catch(() => undefined);
      }
      if (answer.code === 'update') return void await pictures({ reason: answer.reason, ...(answer.fix ? { fix: answer.fix } : {}), ...(answer.detail ? { detail: answer.detail } : {}) });
      send({ type: 'view', shown: false, ...said });
      if (FINAL.has(answer.code)) { ws.close(1000); return; }
      later(begin, TAB_VIEW_RETRY_MS);
    };
    await begin();
  }

  /** Hub events: tell a new extension who and what; take the person's changes from it. */
  hubEvents() {
    const { service, store, grants } = this.deps;
    return {
      hello: async (connection: BrowserConnection) => {
        await service.rememberDevice(connection.grantId, storedDevice(connection));
        const name = (await store.userDisplayName(connection.userId)) ?? '';
        await service.welcome(connection, { id: connection.userId, name });
        // Kept in its history, and the tasks refused while it was away woken (not awaited: commands waiting for it go on now).
        void service.connected(connection).catch((error) => console.warn('[browser] connect not recorded:', error?.message ?? error));
        // Tabs closed while it was away no longer show (Show tab).
        void this.deps.pages?.reconcile(connection).catch((error) => console.warn('[browser] pages not reconciled:', error?.message ?? error));
      },
      pagesChanged: async (connection: BrowserConnection, taskId: string) => { await this.deps.pages?.remember(connection, taskId); },
      // The last picture of each page: Show tab's live view on another device paints it at once (and when no live one comes).
      pictured: (connection: BrowserConnection, taskId: string, pageId: number, png: string) => { this.deps.pages?.pictured(connection.userId, taskId, pageId, png); },
      // Its quota turns are a live flow now (src/scheduling/live-flow.ts): the person's page is open on it.
      used: (connection: BrowserConnection, taskId: string) =>
        markPersonDeviceUse(store, taskId, connection.kind === 'extension' ? 'browser' : 'computer-browser'),
      closed: (connection: BrowserConnection, close: { code: number; reason: string; endedBy?: string }) => service.disconnected(connection, close),
      message: async (connection: BrowserConnection, message: Record<string, unknown>) => {
        const by = `user:${connection.userId}`;
        const audit = (action: string, detail: Record<string, unknown>) => store.appendAudit({ principalId: by, action: `person-browser.${action}`,
          detail: { via: { kind: 'browser', grantId: connection.grantId }, ...detail } });
        try {
          // The extension's own Stop and Resume hold agents in that browser only (it refuses their commands itself).
          if (message.type === 'stop' || message.type === 'resume') await audit(message.type, {});
          else if (message.type === 'received' && message.file && typeof message.file === 'object') {
            // A large upload arrived whole on their computer (tavya's browser there): its staged copy goes, and the task waiting on it hears it.
            await service.received(connection, message.file as { upload?: unknown });
          }
        } catch (error) {
          this.deps.hub.send(connection, { type: 'error', error: error instanceof Error ? error.message : String(error) });
        }
      },
      grantLive: async (grantId: string) => !!(await grants.get(grantId)),
      request: async (connection: BrowserConnection, message: Record<string, unknown>) => this.request(connection, message),
    };
  }

  /** The extension's questions: giving a site's sign-in to a task, and the sign-ins given. */
  private async request(connection: BrowserConnection, message: Record<string, unknown>): Promise<unknown> {
    // The person takes a site back from agents in their extension: for every task of theirs.
    if (message.op === 'revoke-site') {
      const site = String(message.site ?? '');
      if (await revokeSite(this.deps.store, connection.userId, site)) {
        await this.deps.store.appendAudit({ principalId: `user:${connection.userId}`, action: 'identity.revoke-site',
          detail: { site, via: { kind: 'browser', grantId: connection.grantId } } });
        await this.deps.service.pushPolicies(connection.userId);
      }
      return { ok: true };
    }
    const handovers = this.deps.handovers;
    if (!handovers) throw new Error('Giving sign-ins is not available on this tavya.');
    const userId = connection.userId;
    const by = `user:${userId}`;
    const taskId = typeof message.taskId === 'string' ? message.taskId : '';
    switch (message.op) {
      case 'handover-options': return handovers.options(userId, String(message.url ?? ''));
      case 'handover-key': return handovers.key(userId, taskId);
      case 'handover-give': {
        // Sent again after a drop (same giveId): the first answer, not a second sign-in (wiki features/person-devices § 5).
        return onceGiven(this.deps.store, userId, message.giveId, () => handovers.give(userId, { taskId, site: String(message.site ?? ''),
          scope: message.scope === 'mine' ? 'mine' : 'task', ...(message.sealed ? { sealed: message.sealed as never } : {}),
          ...(message.session ? { session: message.session } : {}), from: connection.device.browser }, by));
      }
      case 'handover-list': return { given: await handovers.list(userId) };
      case 'handover-revoke': return handovers.revoke(userId, String(message.itemId ?? ''), by);
      default: throw new Error('unknown request');
    }
  }

  /**
   * The routes behind the session gate. Returns false for paths that are not
   * its own. `record`: the caller's verified token; `identity`: who it is.
   */
  async handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL,
    ctx: { record: ScopedToken; identity: CallerIdentity; token: string; json: Json; body: Body }): Promise<boolean> {
    const p = url.pathname;
    const method = req.method ?? 'GET';
    const { json } = ctx;
    const { service, store, hub } = this.deps;
    try {
      if (p === '/api/person-browser') {
        if (method !== 'POST') return json(res, 405, { error: 'POST /api/person-browser {action, …}' }), true;
        const taskId = ctx.record.taskId && ctx.record.taskId !== '*' ? ctx.record.taskId : undefined;
        if (!taskId) return json(res, 400, { error: 'person_browser is a task agent’s tool: call it with a task’s token' }), true;
        const b = await ctx.body(req);
        const role = ctx.identity.actor.kind === 'task-agent' ? String(ctx.identity.actor.role ?? 'do') : 'do';
        const abort = new AbortController();
        res.once('close', () => { if (!res.writableEnded) abort.abort(); });
        const { action, ...args } = (b ?? {}) as Record<string, unknown>;
        // Which agent acts: its own budget (Money's Do) may be smaller than the task's.
        const participant = ctx.record.participant ?? defaultParticipant(role as AgentRole);
        return json(res, 200, await service.run({ taskId, role, participant, token: ctx.token, action: String(action ?? ''), args, signal: abort.signal })), true;
      }

      const staging = p.match(/^\/api\/person-browser\/uploads(?:\/([^/]+)\/(?:chunks\/(\d+)(\/data)?|(complete)))?$/);
      if (staging) {
        const taskId = ctx.record.taskId && ctx.record.taskId !== '*' ? ctx.record.taskId : undefined;
        if (!taskId) return json(res, 400, { error: 'uploads are a task agent’s: call them with a task’s token' }), true;
        const uploads = service.uploads;
        if (!uploads) return json(res, 503, { error: 'large uploads are not available on this tavya' }), true;
        const [, id, index, data, complete] = staging;
        try {
          if (!id) {
            if (method !== 'POST') return json(res, 405, { error: 'POST /api/person-browser/uploads {name, size, browser?, person?, page_id?}' }), true;
            const b = await ctx.body(req);
            const role = ctx.identity.actor.kind === 'task-agent' ? String(ctx.identity.actor.role ?? 'do') : 'do';
            return json(res, 200, await service.stage({ taskId, role, token: ctx.token, action: 'upload_file', args: (b ?? {}) as Record<string, unknown> })), true;
          }
          if (complete) {
            if (method !== 'POST') return json(res, 405, { error: 'POST …/complete {sha256}' }), true;
            return json(res, 200, await uploads.complete(decodeURIComponent(id), taskId, String((await ctx.body(req))?.sha256 ?? ''))), true;
          }
          if (data) {
            // The chunk's bytes, where the store has no address of its own (a self-hosted tavya on its own disk).
            if (method !== 'POST' && method !== 'PUT') return json(res, 405, { error: 'POST the chunk’s bytes' }), true;
            await uploads.putChunk(decodeURIComponent(id), taskId, Number(index), await rawBody(req, PERSON_BROWSER_UPLOAD_CHUNK_BYTES));
            return json(res, 200, { stored: true }), true;
          }
          if (method !== 'POST') return json(res, 405, { error: 'POST …/chunks/:n {sha256}' }), true;
          return json(res, 200, await uploads.chunk(decodeURIComponent(id), taskId, Number(index), String((await ctx.body(req))?.sha256 ?? ''))), true;
        } catch (error) {
          if (error instanceof UploadRefused) return json(res, 200, { status: 'refused', code: error.code, reason: error.message }), true;
          throw error;
        }
      }

      if (p === '/api/model-logins/renew') {
        if (method !== 'POST') return json(res, 405, { error: 'POST /api/model-logins/renew {login}' }), true;
        const taskId = ctx.record.taskId && ctx.record.taskId !== '*' ? ctx.record.taskId : undefined;
        if (!taskId) return json(res, 400, { error: 'renew_model_login is a task agent’s tool: call it with a task’s token' }), true;
        if (!this.deps.renewals) return json(res, 400, { error: 'Renewing sign-ins is not available here' }), true;
        const b = await ctx.body(req);
        const role = ctx.identity.actor.kind === 'task-agent' ? String(ctx.identity.actor.role ?? 'do') : 'do';
        const abort = new AbortController();
        res.once('close', () => { if (!res.writableEnded) abort.abort(); });
        return json(res, 200, await this.deps.renewals.renew({ taskId, role, token: ctx.token, login: String(b?.login ?? ''), signal: abort.signal })), true;
      }

      const organizationSettings = p.match(/^\/api\/organizations\/([^/]+)\/browser-settings$/);
      if (organizationSettings) {
        const organizationId = decodeURIComponent(organizationSettings[1]!);
        if (!(await store.getOrganization(organizationId))) return json(res, 404, { error: 'organization not found' }), true;
        if (method === 'PUT') {
          const b = await ctx.body(req);
          if (typeof b?.enabled !== 'boolean') return json(res, 400, { error: 'enabled must be a boolean' }), true;
          await store.kvSet(organizationSettingKey(organizationId), b.enabled ? 'enabled' : 'disabled');
          await store.appendAudit({ principalId: actorPrincipal(ctx.identity.actor), action: 'person-browser.organization-policy.changed',
            scopeKey: `organization:${organizationId}`, detail: { enabled: b.enabled } });
        } else if (method !== 'GET') return json(res, 405, { error: 'GET or PUT {enabled}' }), true;
        return json(res, 200, { enabled: await service.organizationEnabled(organizationId) }), true;
      }

      if (p !== '/api/user/browser' && !p.startsWith('/api/user/browser/')) return false;
      let userId: string;
      try { userId = requireHumanSubject(ctx.identity).userId; }
      catch { return json(res, 403, { error: 'a person (or an agent acting for one) is required' }), true; }
      // The person themself: their session or their CLI. Only their browser widens what agents may do in it;
      // a token or an agent acting for them may only narrow (#1816).
      const themself = ctx.identity.actor.kind === 'interactive-human';
      const decides = personDecides(ctx.identity);
      const by = actorPrincipal(ctx.identity.actor);
      const audit = (action: string, detail: Record<string, unknown>) => store.appendAudit({ principalId: by, action: `person-browser.${action}`, detail: { owner: userId, ...detail } });

      if (p === '/api/user/browser') {
        if (method === 'PATCH') {
          const b = await ctx.body(req);
          const prior = await service.settings(userId);
          if (b.sharing !== undefined) {
            const next = normalizeSharing(b.sharing, prior.sharing);
            const widens = widensSharing(prior.sharing, next);
            if (widens && !decides) return json(res, 403, { error: onlyYouText(widens), code: DECIDE_IN_BROWSER }), true;
            await service.setSharing(userId, next, { by, mayLoosen: decides });
            await audit('sharing', { sharing: next });
          }
        } else if (method !== 'GET') return json(res, 405, { error: 'GET or PATCH /api/user/browser' }), true;
        return json(res, 200, await this.view(userId)), true;
      }
      const chunk = p.match(/^\/api\/user\/browser\/uploads\/([^/]+)\/chunks\/(\d+)$/);
      if (chunk) {
        // The person's own relay (their CLI's or app's sign-in), for a file staged for their computer: never anyone else's.
        if (method !== 'GET') return json(res, 405, { error: 'GET' }), true;
        if (!service.uploads) return json(res, 503, { error: 'large uploads are not available on this tavya' }), true;
        try {
          const got = await service.uploads.relayChunk(decodeURIComponent(chunk[1]!), userId, Number(chunk[2]));
          if ('url' in got) { res.writeHead(307, { location: got.url, 'cache-control': 'no-store' }); res.end(); return true; }
          const data = 'data' in got ? got.data : undefined;
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-length': String(data ? data.length : (got as { bytes: number }).bytes) });
          if (data) { res.end(data); return true; }
          await pipeline(Readable.from((got as { body: AsyncIterable<Buffer> }).body), res);
          return true;
        } catch (error) {
          if (error instanceof UploadRefused) return json(res, error.code === 'not_found' ? 404 : 400, { error: error.message }), true;
          throw error;
        }
      }
      const device = p.match(/^\/api\/user\/browser\/devices\/([^/]+)$/);
      if (device) {
        if (method !== 'DELETE') return json(res, 405, { error: 'DELETE signs that browser out' }), true;
        const grantId = decodeURIComponent(device[1]!);
        const grant = await this.deps.grants.get(grantId);
        if (!grant || grant.userId !== userId || grant.kind !== 'browser') return json(res, 404, { error: 'no such browser of yours' }), true;
        await this.deps.grants.revoke(grantId, userId);
        hub.disconnectGrant(grantId);
        await audit('signed-out', { grantId });
        return json(res, 200, await this.view(userId)), true;
      }
      const signIn = p.match(/^\/api\/user\/browser\/sign-ins\/([^/]+)$/);
      if (signIn) {
        if (method !== 'DELETE') return json(res, 405, { error: 'DELETE takes the sign-in back' }), true;
        if (!this.deps.handovers) return json(res, 404, { error: 'not found' }), true;
        await this.deps.handovers.revoke(userId, decodeURIComponent(signIn[1]!), by);
        return json(res, 200, await this.view(userId)), true;
      }
      // Show tab (src/platform/browser-pages.ts): only the person, about their own browser and the tasks acting for them.
      if (p === '/api/user/browser/pages' || p === '/api/user/browser/pages/show' || p === '/api/user/browser/pages/view') {
        const pages = this.deps.pages;
        if (!themself) return json(res, 403, { error: 'Only the person can see or show the tabs open in their browser.' }), true;
        if (!pages) return json(res, 404, { error: 'not found' }), true;
        const readable = async (taskId: string) => !this.deps.mayReadTask || await this.deps.mayReadTask({ req, record: ctx.record, token: ctx.token }, taskId).catch(() => false);
        if (p === '/api/user/browser/pages') {
          if (method !== 'GET') return json(res, 405, { error: 'GET /api/user/browser/pages' }), true;
          const tasks: Record<string, unknown> = {};
          // Each task's console path too, so a link to one of its tabs is its Show tab wherever it is drawn.
          const paths: Record<string, string> = {};
          for (const [taskId, list] of Object.entries(await pages.forPerson(userId))) {
            if (!(await readable(taskId))) continue;
            tasks[taskId] = list;
            const address = await taskAddress(this.deps.store, taskId).catch(() => undefined);
            if (address) paths[taskId] = new URL(address, 'https://console.invalid').pathname;
          }
          return json(res, 200, { tasks, paths }), true;
        }
        if (p === '/api/user/browser/pages/view') {
          // Show tab's live view: a picture of the page now (GET ?task=&page=&last=1?); the console asks again every few seconds while it is open.
          if (method !== 'GET') return json(res, 405, { error: 'GET /api/user/browser/pages/view?task=<id>&page=<n>' }), true;
          const taskId = url.searchParams.get('task') ?? '';
          const raw = url.searchParams.get('page');
          const page = raw === null || raw === '' ? undefined : Number(raw);
          if (!taskId || (page !== undefined && !Number.isInteger(page))) return json(res, 400, { error: 'task (its id) and page (a number, optional)' }), true;
          if (!(await readable(taskId))) return json(res, 200, { shown: false, code: 'not_found', reason: 'This task has no tab open in your browser.' }), true;
          // `last=1`: where it is and the last picture tavya has, at once (the viewer's first paint), without asking the browser.
          return json(res, 200, await pages.view(userId, taskId, page, { last: url.searchParams.get('last') === '1' })), true;
        }
        if (method !== 'POST') return json(res, 405, { error: 'POST {task, page?}' }), true;
        const b = await ctx.body(req);
        const taskId = typeof b?.task === 'string' ? b.task : '';
        const page = b?.page === undefined || b?.page === null ? undefined : Number(b.page);
        if (!taskId || (page !== undefined && !Number.isInteger(page))) return json(res, 400, { error: 'task (its id) and page (a number, optional)' }), true;
        if (!(await readable(taskId))) {
          await audit('show-tab', { taskId, page, shown: false, code: 'unreadable' });
          return json(res, 200, { shown: false, code: 'not_found', reason: 'This task has no tab open in your browser.' }), true;
        }
        const answer = await pages.show(userId, taskId, page);
        // Every click, shown or not: what a person was told is what a later "the button does nothing" needs (#1893).
        await audit('show-tab', { taskId, page: answer.page ?? page, ...(answer.shown ? {} : { shown: false, code: answer.code }) });
        return json(res, 200, answer), true;
      }
      if (p === '/api/user/browser/log') {
        const limit = Math.min(Math.max(queryNumber(url.searchParams, 'limit') || 100, 1), 500);
        return json(res, 200, { log: await this.logView(userId, limit) }), true;
      }
      return json(res, 404, { error: 'not found' }), true;
    } catch (error) {
      if (error instanceof ValidationError) return json(res, 400, { error: error.message }), true;
      throw error;
    }
  }

  /** Profile → Browser & computer: its browsers, sharing, and recent activity. */
  async view(userId: string) {
    const { service, store, hub, grants } = this.deps;
    const settings = await service.settings(userId);
    const online = hub.online(userId);
    const browsers = [];
    for (const grant of (await grants.list(userId)).filter((g) => g.kind === 'browser')) {
      const live = online.find((connection) => connection.grantId === grant.id);
      const stored = await service.device(grant.id);
      const device = live?.device ?? stored;
      const outdated = await service.outdatedStep(userId, 'extension', live ? storedDevice(live) : stored);
      browsers.push({ id: grant.id, browser: device?.browser || 'Browser', version: device?.version ?? '', online: !!live,
        signedInAt: grant.createdAt, lastSeenAt: live ? Date.now() : (stored?.lastSeenAt ?? grant.lastUsedAt ?? grant.createdAt), ...(outdated ? { outdated } : {}) });
    }
    // tavya's browser on their computers (`tavya relay`): a CLI or app sign-in that connected one. Its window stops it, not a sign-out here.
    const computers = hub.online(userId, 'computer');
    for (const grant of (await grants.list(userId)).filter((g) => browserKindOf(g) === 'computer')) {
      const live = computers.find((connection) => connection.grantId === grant.id);
      const stored = await service.device(grant.id);
      if (!live && !stored) continue;
      const device = live?.device ?? stored;
      const outdated = await service.outdatedStep(userId, 'computer', live ? storedDevice(live) : stored);
      browsers.push({ id: grant.id, kind: 'computer' as const, browser: device?.browser || 'Chrome', version: device?.version ?? '', online: !!live,
        signedInAt: grant.createdAt, lastSeenAt: live ? Date.now() : (stored?.lastSeenAt ?? grant.createdAt), ...(outdated ? { outdated } : {}) });
    }
    const people = Object.keys(settings.sharing.people ?? {});
    return { sharing: settings.sharing, browsers,
      ...(people.length ? { peopleNames: Object.fromEntries(await Promise.all(people.map(async (id) => [id, (await store.userDisplayName(id)) ?? 'a former member'] as const))) } : {}),
      ...(this.deps.handovers ? { signIns: await this.deps.handovers.list(userId) } : {}),
      log: await this.logView(userId, 50),
      // Connects and drops, newest first (wiki features/browser-extension § Connection).
      history: (await service.connectionHistory(userId)).slice(0, 50) };
  }

  private async logView(userId: string, limit: number) {
    const { store, service } = this.deps;
    const names = new Map<string, string>();
    return Promise.all((await service.log(userId, limit)).map(async (entry) => {
      if (entry.personUserId && !names.has(entry.personUserId)) names.set(entry.personUserId, (await store.userDisplayName(entry.personUserId)) ?? 'Someone');
      return { ...entry, ...(entry.personUserId ? { personName: names.get(entry.personUserId) } : {}) };
    }));
  }
}

/** tavya's own hosts, never open to agents: this installation's public address and tavya.io. */
export function consoleHosts(publicUrl: string | undefined, extra: string[] = []): string[] {
  const out = new Set<string>(['tavya.io', ...extra]);
  if (publicUrl) {
    const host = hostOf(publicUrl);
    const port = (() => { try { return new URL(publicUrl).port; } catch { return ''; } })();
    if (host) out.add(port && (/^\d|^localhost$/.test(host) || host.includes(':')) ? `${host}:${port}` : host);
  }
  return [...out];
}
