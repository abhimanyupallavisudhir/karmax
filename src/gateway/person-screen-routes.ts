/**
 * HTTP and WebSocket surface of computer use on a person's own screen (wiki features/person-computer-use):
 * - `/ws/screen`: the tavya app's socket for one signed-in account while its "Let agents use this screen" is on,
 *   authenticated by the app's own sign-in (its access token as a subprotocol, as `/ws/browser`). Only the desktop
 *   app's, whole and made by the person: the CLI never lends a screen (on a Mac its permissions would go to the
 *   terminal, and a terminal shows no indicator).
 * - `POST /api/person-screen`: the `desktop` tool's `screen: "person"`, for a task's agent.
 */
import type http from 'node:http';
import type { WebSocket } from 'ws';
import type { AppGrants } from '../auth/app-grants.js';
import type { ScopedToken } from '../platform/tokens.js';
import type { BrowserConnection, BrowserHub } from './browser-hub.js';
import type { PersonScreen } from '../platform/person-screen.js';
import { browserAdmission } from './person-browser-routes.js';
import { SCREEN_PROTOCOL } from '../domain/person-screen.js';
import { markPersonDeviceUse } from '../scheduling/live-flow.js';

type Json = (res: http.ServerResponse, status: number, body: unknown) => void;
type Body = (req: http.IncomingMessage) => Promise<any>;

export interface PersonScreenRouteDeps {
  grants: Pick<AppGrants, 'authenticate' | 'get'>;
  hub: BrowserHub<'screen'>;
  service: PersonScreen;
  store: { kvSet(key: string, value: string): Promise<void> | void };
}

/** Route → capability, for the gateway's table: using a person's screen uses their computer, as an app connection is used. */
export function personScreenRouteCapability(p: string): string | undefined {
  return p === '/api/person-screen' ? 'connection:use' : undefined;
}

/** Whether a sign-in may lend its person's screen, and why not when it is the app's but may not. */
export function screenAdmission(grant: Parameters<typeof browserAdmission>[0]): { ok: boolean; refused?: string } {
  const admission = browserAdmission(grant);
  if (admission.refused) return { ok: false, refused: admission.refused.replace('open tavya’s browser', 'lend this screen to agents') };
  return admission.kind === 'computer' && admission.app === 'desktop' ? { ok: true } : { ok: false };
}

const grantsOnUpgrade = new WeakMap<http.IncomingMessage, { id: string; userId: string } | { refused: string }>();

export class PersonScreenRoutes {
  constructor(private deps: PersonScreenRouteDeps) {}

  async upgradePrincipal(req: http.IncomingMessage): Promise<string | undefined> {
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((part) => part.trim());
    if (!offered.includes(SCREEN_PROTOCOL)) return undefined;
    const token = offered.find((part) => part.startsWith('tva_'));
    const grant = token ? await this.deps.grants.authenticate(token) : undefined;
    if (!grant) return undefined;
    const admission = screenAdmission(grant);
    if (admission.refused) { grantsOnUpgrade.set(req, { refused: admission.refused }); return `screen:${grant.id}`; }
    if (!admission.ok) return undefined;
    grantsOnUpgrade.set(req, { id: grant.id, userId: grant.userId });
    return `screen:${grant.id}`;
  }

  static handleProtocols(protocols: Set<string>): string | false {
    return protocols.has(SCREEN_PROTOCOL) ? SCREEN_PROTOCOL : false;
  }

  connection(ws: WebSocket, req: http.IncomingMessage): void {
    const grant = grantsOnUpgrade.get(req);
    if (!grant) { ws.close(4001, 'unauthorized'); return; }
    if ('refused' in grant) { ws.close(4003, grant.refused); return; }
    this.deps.hub.accept(ws, { ...grant, kind: 'screen', app: 'desktop' });
  }

  /** The screen hub's events. */
  hubEvents(service: () => PersonScreen) {
    return {
      hello: async (connection: BrowserConnection<'screen'>) => { await service().connected(connection); },
      message: async (connection: BrowserConnection<'screen'>, message: Record<string, unknown>) => { await service().message(connection, message); },
      grantLive: async (grantId: string) => !!(await this.deps.grants.get(grantId)),
      // Its quota turns are a live flow now (src/scheduling/live-flow.ts), as the person's browser's are.
      used: (_connection: BrowserConnection<'screen'>, taskId: string) => markPersonDeviceUse(this.deps.store, taskId, 'screen'),
      closed: (connection: BrowserConnection<'screen'>, close: { code: number; reason: string; endedBy?: string }) => service().disconnected(connection, close),
    };
  }

  async handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: { record: ScopedToken; token?: string; json: Json; body: Body }): Promise<boolean> {
    if (url.pathname !== '/api/person-screen') return false;
    const { json } = ctx;
    if ((req.method ?? 'GET') !== 'POST') return json(res, 405, { error: 'POST /api/person-screen {action, …}' }), true;
    const taskId = ctx.record.taskId && ctx.record.taskId !== '*' ? ctx.record.taskId : undefined;
    if (!taskId) return json(res, 400, { error: 'desktop {screen: "person"} is a task agent’s tool: call it with a task’s token' }), true;
    const abort = new AbortController();
    res.once('close', () => { if (!res.writableEnded) abort.abort(); });
    const args = (await ctx.body(req)) ?? {};
    return json(res, 200, await this.deps.service.run({ taskId, ...(ctx.token ? { token: ctx.token } : {}), args: typeof args === 'object' ? args : {}, signal: abort.signal })), true;
  }
}
