/**
 * Profile → Access over HTTP (wiki features/simple-permissions):
 * - `GET /api/user/lent`: the sites of the caller's own Chrome lent to agents (`{sites: [{site, by, at, via}]}`).
 * - `DELETE /api/user/lent/sites/:site`: take one back, for every task acting for them (an agent acting for them
 *   may too: it only narrows).
 * - `GET /api/user/actions?task&surface&since&cursor&limit`: "What agents did as you", newest first, paged. An agent
 *   acting for the person sees only its own organization's rows, of tasks it may read.
 */
import type http from 'node:http';
import type { Store } from '../store/db.js';
import { actorPrincipal, type CallerIdentity } from '../platform/identity.js';
import { agentActionsFor } from '../platform/agent-actions.js';
import { lentSites, revokeSite } from '../platform/lent.js';

type Json = (res: http.ServerResponse, status: number, body: unknown) => void;

export function accessRouteCapability(p: string): 'none' | undefined {
  // The caller's own: the handler checks who it is.
  return p === '/api/user/lent' || p.startsWith('/api/user/lent/') || p === '/api/user/actions' ? 'none' : undefined;
}

export interface AccessRouteDeps {
  store: Store;
  /** May this token read that task (an agent's view of the log)? */
  mayReadTask(token: string, taskId: string): Promise<boolean>;
  /** A site was taken back: their browsers get the new policy. */
  revoked(userId: string): Promise<void>;
}

export class AccessRoutes {
  constructor(private deps: AccessRouteDeps) {}

  async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: { identity: CallerIdentity; json: Json; token?: string }): Promise<boolean> {
    const p = url.pathname;
    if (!accessRouteCapability(p)) return false;
    const { json, identity } = ctx;
    const method = req.method ?? 'GET';
    const userId = identity.humanSubject?.userId;
    if (!userId) return json(res, 403, { error: 'a person (or an agent acting for one) is required' }), true;
    const { store } = this.deps;
    if (p === '/api/user/lent') {
      if (method !== 'GET') return json(res, 405, { error: 'GET /api/user/lent' }), true;
      return json(res, 200, { sites: await lentSites(store, userId) }), true;
    }
    const site = p.match(/^\/api\/user\/lent\/sites\/([^/]+)$/);
    if (site) {
      if (method !== 'DELETE') return json(res, 405, { error: 'DELETE /api/user/lent/sites/:site' }), true;
      const name = decodeURIComponent(site[1]!).toLowerCase();
      if (await revokeSite(store, userId, name)) {
        await store.appendAudit({ principalId: actorPrincipal(identity.actor), action: 'identity.revoke-site', scopeKey: `user:${userId}`, detail: { site: name } });
        await this.deps.revoked(userId);
      }
      return json(res, 200, { sites: await lentSites(store, userId) }), true;
    }
    if (method !== 'GET') return json(res, 405, { error: 'GET /api/user/actions' }), true;
    // An agent acting for the person: its own organization's rows, of tasks it may read.
    let agent: { organizationId: string; reads(id: string): Promise<boolean> } | undefined;
    if (identity.actor.kind !== 'interactive-human') {
      if (identity.actor.kind !== 'task-agent' || !ctx.token) return json(res, 200, { actions: [] }), true;
      const own = identity.actor.taskId;
      const task = await store.taskMetadata(own);
      const organizationId = task ? (await store.getProject(task.projectId))?.organizationId : undefined;
      if (!organizationId) return json(res, 200, { actions: [] }), true;
      const token = ctx.token;
      agent = { organizationId, reads: (id) => id === own ? Promise.resolve(true) : this.deps.mayReadTask(token, id).catch(() => false) };
    }
    const q = url.searchParams;
    const since = q.get('since') ? Number(q.get('since')) : undefined;
    const listed = await agentActionsFor(store).list(userId, { ...(q.get('task') ? { task: q.get('task')! } : {}),
      ...(agent ? { organizationId: agent.organizationId } : {}), ...(q.get('surface') ? { surface: q.get('surface')! } : {}),
      ...(since !== undefined && Number.isFinite(since) ? { since } : {}), ...(q.get('cursor') ? { cursor: q.get('cursor')! } : {}),
      limit: Math.min(Number(q.get('limit')) || 50, 200) });
    const actions = agent ? (await Promise.all(listed.actions.map(async (a) => a.taskId && await agent!.reads(a.taskId) ? a : undefined))).filter((a) => !!a) : listed.actions;
    const labels = new Map<string, { taskNum?: number; taskTitle?: string; projectId?: string }>();
    for (const id of new Set(actions.map((a) => a.taskId).filter((id): id is string => !!id))) {
      const task = await store.getTask(id).catch(() => undefined);
      labels.set(id, task ? { ...(task.num != null ? { taskNum: task.num } : {}), taskTitle: task.title, projectId: task.projectId } : {});
    }
    return json(res, 200, { ...listed, actions: actions.map((a) => ({ ...a, ...(a.taskId ? labels.get(a.taskId) : {}) })) }), true;
  }
}
