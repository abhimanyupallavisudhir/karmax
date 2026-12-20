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
 * A task's own field is `PUT /api/tasks/:id/autonomy` (KarmaxApi.setTaskAutonomy).
 */
import type http from 'node:http';
import type { Store } from '../store/db.js';
import { actorPrincipal, requireInteractiveHuman, type CallerIdentity } from '../platform/identity.js';
import {
  applyShortcut, AutonomyValidationError, CELL_LABELS, nextPreset, normalizeException, normalizeSettings, presetNeedsAuthorizer, presetPreview, PRESET_LABELS, PRESETS,
  ROW_LABELS, ROWS, SHORTCUT_KINDS, tableDiff, tableOf, type AutonomySettings, type CardSubject, type ShortcutKind,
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
}

type Json = (res: http.ServerResponse, status: number, body: unknown) => void;
type Body = (req: http.IncomingMessage) => Promise<any>;

/** One line for a change in the history ("Preset: Balanced → Delegated", "Exception: shop.example · Money · Do"). */
export function changeSummary(before: AutonomySettings | undefined, after: AutonomySettings): string {
  const parts: string[] = [];
  // A person's first table: what it changed from its preset as is, else the preset itself.
  if (!before) {
    const changed = changeSummary({ ...after, cells: {}, exceptions: [] }, after);
    return changed === 'No change' ? `Preset: ${PRESET_LABELS[after.preset]}` : changed;
  }
  if (before.preset !== after.preset) parts.push(`Preset: ${PRESET_LABELS[before.preset]} → ${PRESET_LABELS[after.preset]}`);
  const diff = tableDiff(tableOf(before), tableOf(after));
  if (diff !== 'Nothing changes' && before.preset === after.preset) parts.push(diff);
  const ids = new Set(before.exceptions.map((e) => e.id));
  const kept = new Set(after.exceptions.map((e) => e.id));
  const rows = (e: AutonomySettings['exceptions'][number]) => e.rows === '*' ? 'Everything' : e.rows.map((row) => ROW_LABELS[row]).join(', ');
  for (const e of after.exceptions) if (!ids.has(e.id)) parts.push(`Exception: ${e.place.key} · ${rows(e)} · ${CELL_LABELS[e.cell]}`);
  for (const e of before.exceptions) if (!kept.has(e.id)) parts.push(`Exception removed: ${e.place.key} · ${rows(e)}`);
  if (before.burstBrake !== after.burstBrake) parts.push(`Burst brake ${after.burstBrake ? 'on' : 'off'}`);
  return parts.join(' · ') || 'No change';
}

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

  /** What Profile → Autonomy shows. `organizationId`: whose Authorizer (it is chosen per organization). */
  async view(userId: string, organizationId?: string) {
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
    };
  }

  private history(records: ChangeRecord[]) {
    return records.map((r) => ({ version: r.version, at: r.at, by: r.by, via: r.via, what: changeSummary(r.before, r.after) }));
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: { identity: CallerIdentity; json: Json; body: Body }): Promise<boolean> {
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
        return json(res, 200, await this.view(userId, organizationId)), true;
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
        return json(res, 200, await this.view(userId, organizationId)), true;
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
