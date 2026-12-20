/**
 * Autonomy over HTTP (wiki features/autonomy § API): every control of
 * Profile → Autonomy and of a card's "Always ▾" is one of these routes.
 * - `GET|PATCH /api/user/autonomy`: the caller's own table (preset, cells,
 *   exceptions, burst brake). The person's own session (console or CLI) may
 *   loosen it; an agent acting for them may only tighten it (403 otherwise),
 *   and its change is logged with `by` = its task.
 * - `GET /api/user/autonomy/history`, `POST /api/user/autonomy/undo {version}`.
 * - `POST /api/autonomy/shortcut {card, task, kind: here|kind|preset}`: the
 *   card's own person, interactively, on a card they answer themself (never an
 *   Authorizer's): changes the table, answers the card, returns the version to Undo.
 *   `{request, id, task, organizationId, kind}`: the same for a request kept with
 *   a card of its own (a vault use, a spend, a permission, an authorization,
 *   repository access, a connection): it changes the table only; the card's Allow
 *   once then answers the request through its own route.
 * - `POST /api/user/autonomy/stop {stopped}`: Stop all (anyone acting for the
 *   person may stop; only the person resumes).
 * - `GET /api/user/autonomy/actions?task&surface&row&since&cursor&limit`: "What
 *   agents did as you", newest first, paged; `POST …/actions/:id/undo`.
 * - `POST /api/user/autonomy/release {task}`: let a task the burst brake paused go on (the person only).
 * A task's own field is `PUT /api/tasks/:id/autonomy` (KarmaxApi.setTaskAutonomy).
 */
import type http from 'node:http';
import type { Store } from '../store/db.js';
import { actorPrincipal, requireInteractiveHuman, type CallerIdentity } from '../platform/identity.js';
import {
  applyShortcut, AutonomyValidationError, changeSummary, nextPreset, normalizeException, normalizeSettings, presetNeedsAuthorizer, presetPreview, PRESETS,
  ROWS, SHORTCUT_KINDS, tableOf, type AutonomySettings, type CardSubject, type ShortcutKind,
} from '../domain/autonomy.js';
import { LooseningRefused, type ChangeRecord } from '../platform/autonomy/tables.js';
import type { Autonomy } from '../platform/autonomy/decide.js';
import { ElicitationError, type McpElicitations } from '../platform/mcp-elicitations.js';
import { ValidationError } from '../platform/errors.js';

export function autonomyRouteCapability(p: string): 'none' | undefined {
  // The caller's own table: the handler checks who it is.
  if (p === '/api/user/autonomy' || p.startsWith('/api/user/autonomy/') || p === '/api/autonomy/shortcut') return 'none';
  return undefined;
}

export interface AutonomyRouteDeps {
  store: Store;
  autonomy: Autonomy;
  elicitations(): McpElicitations | undefined;
  /** An open request of a task (a vault use, a spend, a permission…), for its card's “Always ▾”. */
  openRequest?(organizationId: string, taskId: string, kind: string, id: string): Promise<{ kind: string; request: any } | undefined>;
  /** How many actions old extensions took that decide() would have refused (policy breaches), for this person. */
  breaches?(userId: string): Promise<number>;
  /** Stop all and Resume (the browser's Stop is the same switch: PersonBrowser.setStopped); default: the table alone. */
  setStopped?(userId: string, stopped: boolean, by: string, who: { mayLoosen: boolean }): Promise<unknown>;
  /** May this bearer read this task (an agent's view of the log names only tasks it may read)? */
  mayReadTask?(token: string, taskId: string): Promise<boolean>;
  /** Tell a task's agent something (wakes it): a paused task let go on from Profile. */
  tell?(taskId: string, text: string): Promise<unknown>;
}

type Json = (res: http.ServerResponse, status: number, body: unknown) => void;
type Body = (req: http.IncomingMessage) => Promise<any>;

export { changeSummary };

type AgentScope = { taskId: string; organizationId: string; reads(taskId: string): Promise<boolean> } | 'none' | undefined;

export class AutonomyRoutes {
  constructor(private deps: AutonomyRouteDeps) {}

  private get tables() { return this.deps.autonomy.deps.tables; }

  /** “Always ▾” on a request's kept card: its own person, on an open card they decide themself; changes their table once. */
  private async requestShortcut(res: http.ServerResponse, json: Json, b: Record<string, unknown>, kind: ShortcutKind, userId: string, by: string): Promise<void> {
    const scope = { kind: 'user' as const, id: userId };
    const { requestCard } = await import('../platform/autonomy/cards.js');
    const strings = [b.request, b.id, b.task, b.organizationId].every((v) => typeof v === 'string' && v);
    const raw = strings && this.deps.openRequest ? await this.deps.openRequest(b.organizationId as string, b.task as string, b.request as string, b.id as string) : undefined;
    const card = raw ? await requestCard(this.deps.store, raw) : undefined;
    if (!card || card.owner !== userId) return json(res, 404, { error: 'No such card of yours' });
    if (card.decider !== 'person') return json(res, 403, { error: 'Your Authorizer decides this card: “Always…” is not offered on it.' });
    if (!card.open) return json(res, 409, { error: 'This card was already answered' });
    if (!card.shortcuts.some((s) => s.kind === kind)) return json(res, 400, { error: 'This card does not offer that' });
    const authorizerChosen = !!(await this.deps.autonomy.authorizerOf(userId, b.organizationId as string));
    const seen = await this.tables.get(scope);
    const apply = (draft: AutonomySettings) => applyShortcut(draft, card as CardSubject, kind, { authorizerChosen, by, at: Date.now() });
    // Its “Always…” is chosen once (of several clicks, one wins), as an answered card's is; a refused one (Money beyond
    // the budget, a preset that needs an Authorizer) gives the claim back, so it can be chosen again.
    const claim = `autonomy-shortcut:${card.kind}:${card.id}`;
    if (!(await this.deps.store.kvClaim(claim, String(Date.now())))) return json(res, 409, { error: 'This card was already answered' });
    try { apply(structuredClone(seen)); } catch (error) { await this.deps.store.kvDelete(claim); throw error; }
    let after;
    try { ({ after } = await this.tables.change(scope, apply, { by, via: 'card', mayLoosen: true, force: true, expectVersion: seen.version })); }
    catch (error) {
      await this.deps.store.kvDelete(claim);
      if (!(error instanceof ValidationError)) throw error;
      return json(res, 409, { error: 'Your Autonomy changed meanwhile, so “Always…” was not applied: choose it again.' });
    }
    // Allow once is the card's own button (its route keeps every rule of its surface): the console sends it next.
    json(res, 200, { done: true, undo: after.version, allowOnce: true, autonomy: await this.view(userId, b.organizationId as string) });
  }

  /**
   * What Profile → Autonomy shows. `organizationId`: whose Authorizer (it is chosen per organization). `viewer`: an
   * agent acting for the person sees only its own organization's paused tasks that it may read (agentScope).
   */
  async view(userId: string, organizationId?: string, viewer?: AgentScope) {
    const scope = { kind: 'user' as const, id: userId };
    const settings = await this.tables.get(scope);
    const table = tableOf(settings);
    const authorizer = organizationId ? await this.deps.autonomy.authorizerOf(userId, organizationId) : undefined;
    const next = nextPreset(settings.preset);
    return {
      ...settings, table, customized: ROWS.some((row) => table[row] !== PRESETS[settings.preset][row]),
      stored: await this.tables.stored(scope),
      ...(organizationId ? { authorizer: authorizer ?? null } : {}),
      ...(next ? { next: { preset: next, preview: presetPreview(settings, next), ...(organizationId && presetNeedsAuthorizer(next) && !authorizer ? { needsAuthorizer: true } : {}) } } : {}),
      breaches: (await this.deps.breaches?.(userId)) ?? 0,
      stopped: settings.stopped ?? null,
      // Tasks the burst brake paused (waiting on its card) or the person kept paused.
      paused: viewer === 'none' ? [] : (await Promise.all((await this.deps.autonomy.deps.brake?.pausedFor(userId) ?? []).map(async (p) => {
        if (viewer && !(await this.visibleTo(viewer, p.taskId))) return undefined;
        return { taskId: p.taskId, ...await this.taskLabel(p.taskId), state: p.state, at: p.at, summary: p.summary ?? '', ...(p.card ? { card: p.card.id } : {}) };
      }))).filter((p) => p !== undefined),
    };
  }

  /** A task of the viewer's organization that it may read. */
  private async visibleTo(viewer: Exclude<AgentScope, 'none' | undefined>, taskId: string): Promise<boolean> {
    const task = await this.deps.store.taskMetadata(taskId).catch(() => undefined);
    const organizationId = task ? (await this.deps.store.getProject(task.projectId))?.organizationId : undefined;
    return organizationId === viewer.organizationId && await viewer.reads(taskId);
  }

  private async taskLabel(taskId: string): Promise<{ taskNum?: number; taskTitle?: string; projectId?: string }> {
    const task = await this.deps.store.getTask(taskId).catch(() => undefined);
    return task ? { ...(task.num != null ? { taskNum: task.num } : {}), taskTitle: task.title, projectId: task.projectId } : {};
  }

  private history(records: ChangeRecord[]) {
    return records.map((r) => ({ version: r.version, at: r.at, by: r.by, via: r.via, what: changeSummary(r.before, r.after) }));
  }

  /**
   * What of the person's log an agent acting for them may see: its own organization's rows, of tasks it may read
   * (the person sees all of theirs). `undefined`: the person.
   */
  private async agentScope(identity: CallerIdentity, token: string | undefined): Promise<AgentScope> {
    if (identity.actor.kind === 'interactive-human') return undefined;
    if (identity.actor.kind !== 'task-agent' || !token || !this.deps.mayReadTask) return 'none';
    const taskId = identity.actor.taskId;
    const task = await this.deps.store.taskMetadata(taskId);
    const organizationId = task ? (await this.deps.store.getProject(task.projectId))?.organizationId : undefined;
    if (!organizationId) return 'none';
    const known = new Map<string, Promise<boolean>>();
    const reads = (id: string) => { let v = known.get(id); if (!v) known.set(id, v = id === taskId ? Promise.resolve(true) : this.deps.mayReadTask!(token, id).catch(() => false)); return v; };
    return { taskId, organizationId, reads };
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: { identity: CallerIdentity; json: Json; body: Body; token?: string }): Promise<boolean> {
    const p = url.pathname;
    if (!autonomyRouteCapability(p)) return false;
    const method = req.method ?? 'GET';
    const { json, identity } = ctx;
    const subject = identity.humanSubject;
    if (!subject) return json(res, 403, { error: 'a person (or an agent acting for one) is required' }), true;
    const userId = subject.userId;
    const scope = { kind: 'user' as const, id: userId };
    // Only the person themself (their console or CLI) loosens; an agent acting for them may only tighten.
    const themself = identity.actor.kind === 'interactive-human';
    const by = actorPrincipal(identity.actor);
    const organizationId = url.searchParams.get('organizationId') ?? undefined;
    // What this caller may see of Profile → Autonomy (an agent: its own organization's tasks it may read).
    const view = async () => this.view(userId, organizationId, await this.agentScope(identity, ctx.token));
    try {
      if (p === '/api/user/autonomy') {
        if (method === 'PATCH') {
          const b = (await ctx.body(req)) ?? {};
          await this.tables.change(scope, (draft) => {
            const next: AutonomySettings = { ...draft };
            if (b.preset !== undefined) { next.preset = b.preset; if (b.cells === undefined) next.cells = {}; }
            if (b.cells !== undefined) next.cells = b.cells && typeof b.cells === 'object' ? { ...b.cells } : {};
            if (b.burstBrake !== undefined) next.burstBrake = b.burstBrake !== false;
            if (Array.isArray(b.exceptions)) next.exceptions = b.exceptions.map((raw: unknown) => ({ ...normalizeException(raw), by, via: themself ? 'profile' : 'api' }));
            if (Array.isArray(b.removeExceptions)) next.exceptions = next.exceptions.filter((e) => !b.removeExceptions.includes(e.id));
            if (Array.isArray(b.addExceptions))
              next.exceptions = [...next.exceptions, ...b.addExceptions.map((raw: unknown) => ({ ...normalizeException(raw), at: Date.now(), by, via: themself ? 'profile' as const : 'api' as const }))];
            return normalizeSettings(next, scope);
          }, { by, via: themself ? 'profile' : 'api', mayLoosen: themself, ...(Number.isInteger(b.version) ? { expectVersion: b.version } : {}) });
        } else if (method !== 'GET') return json(res, 405, { error: 'GET or PATCH /api/user/autonomy' }), true;
        return json(res, 200, await view()), true;
      }
      if (p === '/api/user/autonomy/history') {
        if (method !== 'GET') return json(res, 405, { error: 'GET /api/user/autonomy/history' }), true;
        return json(res, 200, { changes: this.history(await this.tables.history(scope, Math.min(Number(url.searchParams.get('limit')) || 50, 200))) }), true;
      }
      if (p === '/api/user/autonomy/undo') {
        if (method !== 'POST') return json(res, 405, { error: 'POST /api/user/autonomy/undo {version}' }), true;
        const b = (await ctx.body(req)) ?? {};
        if (!Number.isInteger(b.version) || b.version < 1) return json(res, 400, { error: 'version: the change to undo' }), true;
        await this.tables.undo(scope, b.version, { by, mayLoosen: themself });
        return json(res, 200, await view()), true;
      }
      if (p === '/api/user/autonomy/stop') {
        if (method !== 'POST') return json(res, 405, { error: 'POST /api/user/autonomy/stop {stopped}' }), true;
        const b = (await ctx.body(req)) ?? {};
        const stopped = b.stopped !== false;
        // Resume loosens: the person's own, refused before anything is touched (whatever holds the Stop).
        if (!stopped && !themself) throw new LooseningRefused('let agents act for you again');
        if (this.deps.setStopped) await this.deps.setStopped(userId, stopped, by, { mayLoosen: themself });
        else await this.tables.change(scope, (draft) => { if (stopped) draft.stopped = draft.stopped ?? { by, at: Date.now() }; else delete draft.stopped; },
          { by, via: themself ? 'profile' : 'api', mayLoosen: themself });
        await this.deps.store.appendAudit({ principalId: by, action: stopped ? 'autonomy.stop' : 'autonomy.resume', scopeKey: `user:${userId}`, detail: {} });
        return json(res, 200, await view()), true;
      }
      if (p === '/api/user/autonomy/actions') {
        if (method !== 'GET') return json(res, 405, { error: 'GET /api/user/autonomy/actions' }), true;
        const actions = this.deps.autonomy.deps.actions;
        if (!actions) return json(res, 200, { actions: [] }), true;
        const q = url.searchParams;
        const since = q.get('since') ? Number(q.get('since')) : undefined;
        const agent = await this.agentScope(identity, ctx.token);
        if (agent === 'none') return json(res, 200, { actions: [] }), true;
        const listed = await actions.list(userId, { ...(q.get('task') ? { task: q.get('task')! } : {}), ...(agent ? { organizationId: agent.organizationId } : {}),
          ...(q.get('surface') ? { surface: q.get('surface')! } : {}),
          ...(q.get('row') ? { row: q.get('row')! } : {}), ...(since !== undefined && Number.isFinite(since) ? { since } : {}),
          ...(q.get('cursor') ? { cursor: q.get('cursor')! } : {}), limit: Math.min(Number(q.get('limit')) || 50, 200) });
        // An agent: only rows of tasks it may read (a page may come back shorter; its cursor still goes on from where it stopped).
        const page = agent ? { ...listed, actions: (await Promise.all(listed.actions.map(async (a) => a.taskId && await agent.reads(a.taskId) ? a : undefined))).filter((a) => !!a) } : listed;
        const labels = new Map<string, Awaited<ReturnType<AutonomyRoutes['taskLabel']>>>();
        for (const id of new Set(page.actions.map((a) => a.taskId).filter((id): id is string => !!id))) labels.set(id, await this.taskLabel(id));
        return json(res, 200, { ...page, actions: page.actions.map((a) => ({ ...a, ...(a.taskId ? labels.get(a.taskId) : {}) })) }), true;
      }
      const undoAction = p.match(/^\/api\/user\/autonomy\/actions\/([^/]+)\/undo$/);
      if (undoAction) {
        if (method !== 'POST') return json(res, 405, { error: 'POST /api/user/autonomy/actions/:id/undo' }), true;
        const actions = this.deps.autonomy.deps.actions;
        if (!actions) return json(res, 404, { error: 'No such action of yours' }), true;
        const id = decodeURIComponent(undoAction[1]!);
        // An agent undoes only what its own task did (the person: anything of theirs).
        if (!themself) {
          const agent = await this.agentScope(identity, ctx.token);
          const row = agent === 'none' ? undefined : await actions.get(userId, id);
          if (!agent || agent === 'none' || !row || row.taskId !== agent.taskId)
            return json(res, 403, { error: 'An agent may undo only what its own task did; the person undoes the rest.' }), true;
        }
        const action = await actions.undo(userId, id, { by, mayLoosen: themself });
        return json(res, 200, { action, autonomy: await view() }), true;
      }
      if (p === '/api/user/autonomy/release') {
        if (method !== 'POST') return json(res, 405, { error: 'POST /api/user/autonomy/release {task}' }), true;
        // Letting a paused task act again loosens: the person themself only.
        if (!themself) return json(res, 403, { error: 'Only you can let a paused task go on, from your own session; an agent cannot.' }), true;
        const b = (await ctx.body(req)) ?? {};
        if (typeof b.task !== 'string' || !b.task) return json(res, 400, { error: 'task: the paused task' }), true;
        // Its open card is answered too (the brake's released hook: one place to say it; the agent is told).
        await this.deps.autonomy.deps.brake?.release(userId, b.task, by);
        return json(res, 200, await view()), true;
      }
      if (p === '/api/autonomy/shortcut') {
        if (method !== 'POST') return json(res, 405, { error: 'POST /api/autonomy/shortcut {card, task, kind: here|kind|preset}' }), true;
        // The card's own person, from their own session: never an agent, never the Authorizer.
        try { requireInteractiveHuman(identity); }
        catch { return json(res, 403, { error: 'Only you can choose “Always…”, from your own session; an agent cannot.' }), true; }
        const b = (await ctx.body(req)) ?? {};
        const kind = b.kind as ShortcutKind;
        if (!SHORTCUT_KINDS.includes(kind)) return json(res, 400, { error: 'kind must be here, kind or preset' }), true;
        if (typeof b.request === 'string') { await this.requestShortcut(res, json, b, kind, userId, by); return true; }
        const elicitations = this.deps.elicitations();
        const record = elicitations && typeof b.task === 'string' && typeof b.card === 'string' ? await elicitations.get(b.task, b.card) : undefined;
        if (!record || !('userId' in record.deciders) || record.deciders.userId !== userId) return json(res, 404, { error: 'No such card of yours' }), true;
        if (record.policy === 'avatar') return json(res, 403, { error: 'Your Authorizer decides this card: “Always…” is not offered on it.' }), true;
        if (record.status !== 'open') return json(res, 409, { error: 'This card was already answered' }), true;
        if (!record.autonomy || !record.autonomy.shortcuts.some((s) => s.kind === kind)) return json(res, 400, { error: 'This card does not offer that' }), true;
        const authorizerChosen = !!(await this.deps.autonomy.authorizerOf(userId, record.organizationId));
        // The table as this click saw it; then the card is claimed (its answer is atomic: of several clicks, one wins), and only
        // the winner changes the table, from that version — so a double click changes it once, never one step per click.
        const seen = await this.tables.get(scope);
        // Refused before the card is touched if it cannot apply (Money beyond the budget…).
        applyShortcut(structuredClone(seen), record.autonomy as CardSubject, kind, { authorizerChosen, by, at: Date.now() });
        let answered;
        try { answered = await elicitations!.answer(b.task, b.card, userId, 'accept'); }
        catch (error) { if (error instanceof ElicitationError) return json(res, error.status, { error: error.message }), true; throw error; }
        let after;
        try {
          ({ after } = await this.tables.change(scope, (draft) => applyShortcut(draft, record.autonomy as CardSubject, kind, { authorizerChosen, by, at: Date.now() }),
            { by, via: 'card', mayLoosen: true, force: true, expectVersion: seen.version }));
        } catch (error) {
          if (!(error instanceof ValidationError)) throw error;
          return json(res, 409, { error: 'Allowed once. Your Autonomy changed meanwhile, so “Always…” was not applied: choose it again.', card: answered }), true;
        }
        return json(res, 200, { done: true, undo: after.version, card: answered, autonomy: await this.view(userId, record.organizationId) }), true;
      }
      return json(res, 404, { error: 'not found' }), true;
    } catch (error) {
      if (error instanceof LooseningRefused) return json(res, 403, { error: error.message }), true;
      if (error instanceof AutonomyValidationError || error instanceof ValidationError) return json(res, 400, { error: error.message }), true;
      throw error;
    }
  }
}
