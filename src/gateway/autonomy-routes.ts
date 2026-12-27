/**
 * Autonomy over HTTP (wiki features/autonomy § API): every control of
 * Profile → Autonomy and of a card's "Always ▾" is one of these routes.
 * - `GET|PATCH /api/user/autonomy`: the caller's own table (preset, cells,
 *   exceptions, burst brake). The person in their browser may loosen it; a
 *   token (the CLI, an app) or an agent acting for them may only tighten it (403 otherwise),
 *   and its change is logged with `by` = its task.
 * - `GET /api/user/autonomy/history`, `POST /api/user/autonomy/undo {version}`.
 * - `POST /api/autonomy/shortcut {card, task, kind: here|kind|preset}`: the
 *   card's own person, in their browser, on a card they answer themself (never an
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
import { actorPrincipal, onlyYouText, personDecides, type CallerIdentity } from '../platform/identity.js';
import { DECIDE_IN_BROWSER } from '../platform/authz/presence.js';
import {
  applyShortcut, AutonomyValidationError, loosening, PROJECT_RUNS_ITSELF, changeSummary, DEFAULT_PRESET, nextPreset, normalizeException, normalizeSettings, ORG_PRESETS, OWNER_DO_ROWS, OWNER_DO_WARNING,
  presetNeedsAuthorizer, presetPreview, PRESETS, presetsFor, ROWS, SHORTCUT_KINDS, stricter, tableOf, type AutonomySettings, type CardSubject, type ShortcutKind, type Table,
} from '../domain/autonomy.js';
import { LooseningRefused, OwnerDoRefused, type ChangeRecord } from '../platform/autonomy/tables.js';
import type { Autonomy } from '../platform/autonomy/decide.js';
import { ElicitationError, type McpElicitations } from '../platform/mcp-elicitations.js';
import { ValidationError } from '../platform/errors.js';
import { queryNumber } from './query-params.js';

/**
 * An organization's or a project's table (phase 4, wiki features/autonomy § Organizations and projects):
 * `GET|PATCH /api/organizations/:id/autonomy` (organization:read | organization:edit), `…/history`, `POST …/undo {version}`;
 * a project's `PATCH /api/projects/:id/autonomy`, `…/history`, `…/undo` (project:read | project:settings:write; its
 * GET and POST {preset} are the gateway's, beside setting up an autonomous project). Agents tighten only; a Do on
 * Security or Lending is an owner's, from their own session (Decision 2).
 */
export function scopeAutonomyRoute(p: string): { kind: 'organization' | 'project'; id: string; rest: '' | 'history' | 'undo' } | undefined {
  const m = p.match(/^\/api\/(organizations|projects)\/([^/]+)\/autonomy(?:\/(history|undo))?$/);
  return m ? { kind: m[1] === 'organizations' ? 'organization' : 'project', id: decodeURIComponent(m[2]!), rest: (m[3] ?? '') as '' | 'history' | 'undo' } : undefined;
}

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
  /** May this bearer change an organization's (organization:edit) or a project's (project:settings:write) table? */
  mayEditScope?(token: string, scope: { kind: 'organization' | 'project'; id: string }): Promise<boolean>;
}

type Json = (res: http.ServerResponse, status: number, body: unknown) => void;
type Body = (req: http.IncomingMessage) => Promise<any>;

export { changeSummary };

type AgentScope = { taskId: string; organizationId: string; reads(taskId: string): Promise<boolean> } | 'none' | undefined;

export class AutonomyRoutes {
  constructor(private deps: AutonomyRouteDeps) {}

  private get tables() { return this.deps.autonomy.deps.tables; }

  /** “Always ▾” on a request's kept card: its own person, on an open card they decide themself; changes their table once. */
  private async requestShortcut(res: http.ServerResponse, json: Json, b: Record<string, unknown>, kind: ShortcutKind, userId: string, by: string, token?: string): Promise<void> {
    const scope = { kind: 'user' as const, id: userId };
    const { requestCard } = await import('../platform/autonomy/cards.js');
    const strings = [b.request, b.id, b.task, b.organizationId].every((v) => typeof v === 'string' && v);
    const raw = strings && this.deps.openRequest ? await this.deps.openRequest(b.organizationId as string, b.task as string, b.request as string, b.id as string) : undefined;
    const card = raw ? await requestCard(this.deps.store, raw) : undefined;
    if (card?.decider === 'organization') return this.orgShortcut(res, json, card, kind, by, token);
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

  /** The organization a scope belongs to (a project's), or undefined if it does not exist. */
  private async organizationOf(scope: { kind: 'organization' | 'project'; id: string }): Promise<string | undefined> {
    if (scope.kind === 'organization') return (await this.deps.store.getOrganization(scope.id)) ? scope.id : undefined;
    return (await this.deps.store.getProject(scope.id))?.organizationId ?? undefined;
  }

  /** Whether `userId` is an owner of the organization (a Do on Security or Lending is theirs alone to set). */
  private async ownerOf(organizationId: string, userId: string | undefined): Promise<boolean> {
    return !!userId && (await this.deps.store.organizationMembership(organizationId, userId))?.role === 'owner';
  }

  /**
   * What Settings shows of an organization's or project's table: its rows, which owner-only Do it has (and the line
   * that warns of it), the organization's preset for new members; a project's also what its organization's says and
   * what applies (the strictest of both, row by row). `canEdit` / `owner`: what this viewer may change.
   */
  async scopeView(scope: { kind: 'organization' | 'project'; id: string }, viewer: { canEdit: boolean; owner: boolean }) {
    const settings = await this.tables.get(scope);
    const table = tableOf(settings);
    const presets = presetsFor(scope.kind);
    const ownerDo = OWNER_DO_ROWS.filter((row) => table[row] === 'do' || settings.exceptions.some((e) => e.cell === 'do' && (e.rows === '*' || e.rows.includes(row))));
    // The owners who back its Do on Security or Lending (each cell its own; an exception's its own `by`).
    const backerIds = [...new Set([...Object.values(settings.backedBy ?? {}), ...settings.exceptions
      .filter((e) => e.cell === 'do' && e.by?.startsWith('user:') && (e.rows === '*' || e.rows.some((row) => OWNER_DO_ROWS.includes(row)))).map((e) => e.by!.slice(5))])];
    const backer = backerIds.length ? (await Promise.all(backerIds.map(async (id) => (await this.deps.store.userDisplayName(id).catch(() => undefined)) ?? id))).join(', ') : undefined;
    const base = {
      ...settings, table, customized: !settings.inherit && ROWS.some((row) => table[row] !== presets[settings.preset][row]),
      stored: await this.tables.stored(scope), presets: ORG_PRESETS,
      ...(ownerDo.length ? { ownerDo, warning: OWNER_DO_WARNING, ...(backer ? { backer } : {}) } : {}),
      canEdit: viewer.canEdit, owner: viewer.owner,
    };
    if (scope.kind === 'organization') return { ...base, newMembers: settings.newMembers ?? DEFAULT_PRESET };
    const organizationId = await this.organizationOf(scope);
    const organization = organizationId ? await this.tables.get({ kind: 'organization', id: organizationId }) : undefined;
    const orgTable = organization ? tableOf(organization) : undefined;
    const own = await this.tables.getStored(scope);
    // What applies: the strictest of the organization's and the project's, row by row (a project is never looser).
    const effective = Object.fromEntries(ROWS.map((row) => [row, own && orgTable ? stricter(orgTable[row], table[row]) : orgTable?.[row] ?? table[row]])) as Table;
    return { ...base, inherit: !own, ...(organization ? { organization: { id: organizationId, preset: organization.preset, table: orgTable } } : {}), effective };
  }

  /** PATCH of an organization's or project's table: preset (or `inherit`, a project's “Same as organization”), cells, exceptions, new members. */
  private async patchScope(scope: { kind: 'organization' | 'project'; id: string }, b: Record<string, any>, who: { by: string; themself: boolean; ownerDo: boolean }) {
    const via = who.themself ? 'profile' as const : 'api' as const;
    const organizationRunsItself = scope.kind === 'project' && !who.themself
      && await (await import('../platform/elicitation-policy.js')).organizationRunsItself(this.deps.store, scope.id);
    return this.tables.change(scope, (draft) => {
      const next: AutonomySettings = { ...draft };
      if (scope.kind === 'project' && b.inherit === true) return normalizeSettings({ ...next, inherit: true }, scope);
      if (b.preset !== undefined || b.cells !== undefined || b.exceptions !== undefined || b.addExceptions !== undefined) delete next.inherit;
      if (b.preset !== undefined) { next.preset = b.preset; if (b.cells === undefined) next.cells = {}; }
      if (b.cells !== undefined) next.cells = b.cells && typeof b.cells === 'object' ? { ...b.cells } : {};
      if (Array.isArray(b.exceptions)) next.exceptions = b.exceptions.map((raw: unknown) => ({ ...normalizeException(raw), by: who.by, via }));
      if (Array.isArray(b.removeExceptions)) next.exceptions = next.exceptions.filter((e) => !b.removeExceptions.includes(e.id));
      if (Array.isArray(b.addExceptions))
        next.exceptions = [...next.exceptions, ...b.addExceptions.map((raw: unknown) => ({ ...normalizeException(raw), at: Date.now(), by: who.by, via }))];
      if (b.newMembers !== undefined) {
        if (scope.kind !== 'organization') throw new AutonomyValidationError('newMembers is an organization’s');
        next.newMembers = b.newMembers;
      }
      return normalizeSettings(next, scope);
    }, { by: who.by, via: who.themself ? 'settings' : 'api', mayLoosen: who.themself, ownerDo: who.ownerDo, organizationRunsItself, ...(Number.isInteger(b.version) ? { expectVersion: b.version } : {}) });
  }

  /**
   * A project's preset (POST /api/projects/:id/autonomy {preset}): Full is set up by the gateway (an autonomous project);
   * the others only change its table. An agent may only tighten.
   */
  async setProjectPreset(projectId: string, preset: unknown, identity: CallerIdentity) {
    const themself = personDecides(identity);
    const organizationId = await this.organizationOf({ kind: 'project', id: projectId });
    const owner = organizationId ? await this.ownerOf(organizationId, identity.humanSubject?.userId) : false;
    if (preset === 'inherit') return this.patchScope({ kind: 'project', id: projectId }, { inherit: true }, { by: actorPrincipal(identity.actor), themself, ownerDo: themself && owner });
    return this.patchScope({ kind: 'project', id: projectId }, { preset }, { by: actorPrincipal(identity.actor), themself, ownerDo: themself && owner });
  }

  /** The routes of {@link scopeAutonomyRoute} (their capability checked by the gateway: organization:edit / project:settings:write to write). */
  async handleScope(req: http.IncomingMessage, res: http.ServerResponse, url: URL,
    ctx: { identity: CallerIdentity; json: Json; body: Body; token?: string }): Promise<boolean> {
    const route = scopeAutonomyRoute(url.pathname);
    if (!route) return false;
    const method = req.method ?? 'GET';
    const { json, identity } = ctx;
    // A project's GET and POST are the gateway's (beside its autonomous set-up).
    if (route.kind === 'project' && route.rest === '' && method !== 'PATCH') return false;
    const scope = { kind: route.kind, id: route.id };
    const organizationId = await this.organizationOf(scope);
    if (!organizationId) return json(res, 404, { error: `${route.kind} not found` }), true;
    const themself = personDecides(identity);
    const by = actorPrincipal(identity.actor);
    const owner = await this.ownerOf(organizationId, identity.humanSubject?.userId);
    const view = async () => this.scopeView(scope, { canEdit: ctx.token && this.deps.mayEditScope ? await this.deps.mayEditScope(ctx.token, scope) : method !== 'GET', owner: owner && themself });
    try {
      if (route.rest === '') {
        if (method === 'PATCH') await this.patchScope(scope, (await ctx.body(req)) ?? {}, { by, themself, ownerDo: themself && owner });
        else if (method !== 'GET') return json(res, 405, { error: `GET or PATCH ${url.pathname}` }), true;
        return json(res, 200, await view()), true;
      }
      if (route.rest === 'history') {
        if (method !== 'GET') return json(res, 405, { error: `GET ${url.pathname}` }), true;
        return json(res, 200, { changes: this.history(await this.tables.history(scope, Math.min(queryNumber(url.searchParams, 'limit') || 50, 200))) }), true;
      }
      if (method !== 'POST') return json(res, 405, { error: `POST ${url.pathname} {version}` }), true;
      const b = (await ctx.body(req)) ?? {};
      if (!Number.isInteger(b.version) || b.version < 1) return json(res, 400, { error: 'version: the change to undo' }), true;
      await this.tables.undo(scope, b.version, { by, mayLoosen: themself, ownerDo: themself && owner });
      return json(res, 200, await view()), true;
    } catch (error) {
      if (error instanceof LooseningRefused || error instanceof OwnerDoRefused) return json(res, 403, { error: error.message,
        ...(error instanceof LooseningRefused ? { code: error.code } : {}) }), true;
      if (error instanceof AutonomyValidationError || error instanceof ValidationError) return json(res, 400, { error: error.message }), true;
      throw error;
    }
  }

  /**
   * “Always ▾” on an organization's or project's card (phase 4): someone who may change that table (organization:edit /
   * project:settings:write), from their own session; changes the table that asked, once. Never a Do on Security or
   * Lending (the shortcuts never offer one; the table refuses it without an owner's session in the table itself).
   */
  private async orgShortcut(res: http.ServerResponse, json: Json, card: Awaited<ReturnType<typeof import('../platform/autonomy/cards.js')['requestCard']>> & object,
    kind: ShortcutKind, by: string, token?: string): Promise<void> {
    const scope = card.scope;
    if (!scope || (scope.kind !== 'organization' && scope.kind !== 'project')) return json(res, 400, { error: 'This card does not offer that' });
    const target = { kind: scope.kind, id: scope.id } as { kind: 'organization' | 'project'; id: string };
    if (!token || !this.deps.mayEditScope || !(await this.deps.mayEditScope(token, target)))
      return json(res, 403, { error: `Only people who may change the ${target.kind}’s Autonomy can choose “Always…” on its cards.` });
    if (!card.open) return json(res, 409, { error: 'This card was already answered' });
    if (!card.shortcuts.some((s) => s.kind === kind)) return json(res, 400, { error: 'This card does not offer that' });
    const task = card.taskId ? await this.deps.store.taskMetadata(card.taskId).catch(() => undefined) : undefined;
    const judge = !!(await this.deps.autonomy.judgeOf(target.kind === 'project' ? target.id : task?.projectId ?? ''));
    const seen = await this.tables.get(target);
    const apply = (draft: AutonomySettings) => applyShortcut(draft, card as CardSubject, kind, { authorizerChosen: judge, by, at: Date.now() });
    const claim = `autonomy-shortcut:${card.kind}:${card.id}`;
    if (!(await this.deps.store.kvClaim(claim, String(Date.now())))) return json(res, 409, { error: 'This card was already answered' });
    let after;
    try {
      if (loosening(seen, apply(structuredClone(seen))) === PROJECT_RUNS_ITSELF) throw new AutonomyValidationError('A project starts running itself in Project settings, not from a card');
      ({ after } = await this.tables.change(target, apply, { by, via: 'card', mayLoosen: true, force: true, expectVersion: seen.version }));
    } catch (error) {
      await this.deps.store.kvDelete(claim);
      if (error instanceof OwnerDoRefused) return json(res, 403, { error: error.message });
      if (error instanceof AutonomyValidationError) return json(res, 400, { error: error.message });
      if (!(error instanceof ValidationError)) throw error;
      return json(res, 409, { error: `The ${target.kind}’s Autonomy changed meanwhile, so “Always…” was not applied: choose it again.` });
    }
    json(res, 200, { done: true, undo: after.version, scope: target, allowOnce: true, autonomy: await this.scopeView(target, { canEdit: true, owner: false }) });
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
    // Only the person themself, in their browser, loosens; a token or an agent acting for them may only tighten (#1816).
    const themself = personDecides(identity);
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
        return json(res, 200, { changes: this.history(await this.tables.history(scope, Math.min(queryNumber(url.searchParams, 'limit') || 50, 200))) }), true;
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
        if (!themself) return json(res, 403, { error: onlyYouText('let a paused task go on'), code: DECIDE_IN_BROWSER }), true;
        const b = (await ctx.body(req)) ?? {};
        if (typeof b.task !== 'string' || !b.task) return json(res, 400, { error: 'task: the paused task' }), true;
        // Its open card is answered too (the brake's released hook: one place to say it; the agent is told).
        await this.deps.autonomy.deps.brake?.release(userId, b.task, by);
        return json(res, 200, await view()), true;
      }
      if (p === '/api/autonomy/shortcut') {
        if (method !== 'POST') return json(res, 405, { error: 'POST /api/autonomy/shortcut {card, task, kind: here|kind|preset}' }), true;
        // The card's own person, in their browser: never a token, an agent or the Authorizer.
        if (!personDecides(identity)) return json(res, 403, { error: onlyYouText('choose “Always…”'), code: DECIDE_IN_BROWSER }), true;
        const b = (await ctx.body(req)) ?? {};
        const kind = b.kind as ShortcutKind;
        if (!SHORTCUT_KINDS.includes(kind)) return json(res, 400, { error: 'kind must be here, kind or preset' }), true;
        if (typeof b.request === 'string') { await this.requestShortcut(res, json, b, kind, userId, by, ctx.token); return true; }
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
      if (error instanceof LooseningRefused) return json(res, 403, { error: error.message, code: error.code }), true;
      if (error instanceof AutonomyValidationError || error instanceof ValidationError) return json(res, 400, { error: error.message }), true;
      throw error;
    }
  }
}
