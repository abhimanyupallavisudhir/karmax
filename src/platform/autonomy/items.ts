/**
 * A person's own things on decide() (wiki features/autonomy § Personal items;
 * design planned/autonomy mechanisms 4, 8 and 13): vault items, cards, app
 * accounts, their browsing relay and their browser.
 *
 * - Their own task uses one at its kind's use row (an item, the relay, the
 *   browser: `read`; a card: `money`; an account: opening it is `read`, its
 *   tools by their rows) and reveals a secret at `security`.
 * - Anyone else's task: `lending`, through Sharing (visible to them? "Always for
 *   this person"?) — never by the owner's Do (Decision 3) — and within that
 *   person's own limits.
 * - Sharing's old `ownTasks` / `decides` are the owner's exceptions at the
 *   thing's place now: old clients read them as the table says
 *   (`legacySharing`) and write them as exception changes
 *   (`withLegacySharing`), which never loosen unless the person themself asks.
 */
import { cellAt, ROWS, strictness, type AutonomySettings, type Cell, type Exception, type Place, type Row } from '../../domain/autonomy.js';
import { sharingShows, type PersonalMode, type PersonalSharing } from '../../domain/personal-items.js';
import type { Store } from '../../store/db.js';
import type { Action, Autonomy, JudgeInput, Verdict } from './decide.js';
import type { AutonomyTables } from './tables.js';

export type ThingKind = 'vault' | 'card' | 'account' | 'relay' | 'browser';
/** The row its owner's own task uses a thing on (Sharing's old `ownTasks`). */
export const USE_ROW: Readonly<Record<ThingKind, Row>> = { vault: 'read', card: 'money', account: 'read', relay: 'read', browser: 'read' };

/** An item's place: its id (a person's relay and browser: `relay`, `browser` — one each). */
export const itemPlace = (id: string): Place => ({ kind: 'item', key: id.toLowerCase() });

/** A task acting for nobody (a system's, a trigger's, a team's) using a person's thing: lent, never by Do (Decision 3), never "Always for this person". */
export const NOBODY_SHARING: NonNullable<JudgeInput['sharing']> = Object.freeze({ otherPerson: 'a task acting for nobody', visible: true, always: false });

/** decide()'s Sharing input when `person`'s task uses `owner`'s thing (none for the owner's own task; a task acting for nobody: NOBODY_SHARING). */
export async function sharingInput(tables: Pick<AutonomyTables, 'get'>, owner: string, person: string | undefined, sharing: PersonalSharing,
  mode: PersonalMode = 'use'): Promise<Pick<JudgeInput, 'sharing'>> {
  if (person === owner) return {};
  if (!person) return { sharing: NOBODY_SHARING };
  const granted = sharing.people?.[person];
  const always = granted === 'reveal' || (granted === 'use' && mode === 'use');
  return { sharing: { otherPerson: person, visible: sharingShows(sharing, owner, person), always, settings: await tables.get({ kind: 'user', id: person }) } };
}

/** One use of `owner`'s thing by a task. */
export interface ThingUse {
  taskId: string; organizationId: string; owner: string; thing: ThingKind; place: Place; resource: { id: string; label: string };
  sharing: PersonalSharing; what: string; surface: Action['surface']; mode?: PersonalMode; why?: string;
  /** The use happens now (decide(): logged, counted by the burst brake); else only what it would say (evaluate(): routing, a rule's check). */
  using?: boolean;
}

/** decide() for a task's use of a person's thing: their own task at its use row, anyone else's at Lending through its Sharing. */
export async function judgeThing(autonomy: Pick<Autonomy, 'decide' | 'evaluate' | 'deps'>, store: Pick<Store, 'getTask' | 'taskPersonUserId'>, use: ThingUse): Promise<{ verdict: Verdict; action: Action; person?: string }> {
  const task = await store.getTask(use.taskId).catch(() => undefined);
  const person = (await store.taskPersonUserId(use.taskId).catch(() => undefined)) ?? undefined;
  const own = person === use.owner;
  const action: Action = { surface: use.surface, row: own ? USE_ROW[use.thing] : 'lending', ...(use.mode ? { kind: use.mode } : use.thing === 'account' ? { kind: 'connect' as const } : {}), place: use.place,
    resource: use.resource, owner: { kind: 'user', userId: use.owner }, what: use.what, ...(use.why ? { why: use.why } : {}), outward: use.mode === 'reveal' || !own };
  const actor = { taskId: use.taskId, ...(person ? { personUserId: person } : {}), organizationId: use.organizationId, projectId: task?.projectId ?? '', principal: `task:${use.taskId}` };
  const sharing = await sharingInput(autonomy.deps.tables, use.owner, person, use.sharing, use.mode ?? 'use');
  const verdict = use.using ? await autonomy.decide(actor, action, sharing) : await autonomy.evaluate(actor, action, sharing);
  return { verdict, action, ...(person ? { person } : {}) };
}

/** May the owner's Authorizer answer this (decide() sends it to them, or would let it go anyway)? */
export const authorizerMay = (verdict: Verdict): boolean => verdict.verdict === 'allow' || (verdict.verdict === 'ask' && verdict.decider.kind === 'authorizer');

/** Sharing's old fields as the owner's table now says them (what an old client reads; the server's verdict wins). */
/**
 * `settings` as a thing whose use the table's row does not judge sees them: `base` where no exception at the thing
 * says otherwise (a person's browser: its sites ask as Read says, so its own tasks' use is Do unless an exception there
 * says otherwise, never a second card).
 */
export const viewedAt = (settings: AutonomySettings, row: Row, base?: Cell): AutonomySettings =>
  base ? { ...settings, cells: { ...settings.cells, [row]: base } } : settings;

export function legacySharing(settings: AutonomySettings, place: Place, useRow: Row, sharing: PersonalSharing, base?: Cell): PersonalSharing {
  const own = cellAt(viewedAt(settings, useRow, base), useRow, place);
  const lend = cellAt(settings, 'lending', place);
  // (A card's own payments are Money, never an Authorizer's; someone else's task paying with it is Lending, which may be.)
  const avatar = own === 'authorizer' || lend === 'authorizer';
  return { ...sharing, ownTasks: own === 'do' ? 'allow' : 'ask', decides: avatar ? 'avatar' : 'me' };
}

/** The cells the old fields meant: own tasks' use, and what someone else's task's ask goes to. */
function cellsOf(fields: Pick<PersonalSharing, 'ownTasks' | 'decides'>, useRow: Row): { own: Cell; lend: Cell } {
  const asked: Cell = fields.decides === 'avatar' ? 'authorizer' : 'ask';
  // Money is never decided by an Authorizer: a card's own payments ask the person.
  return { own: fields.ownTasks === 'allow' ? 'do' : useRow === 'money' ? 'ask' : asked, lend: asked };
}

const exceptionId = () => `ex_${Math.random().toString(36).slice(2, 10)}`;
const samePlace = (e: Exception, place: Place) => e.place.kind === place.kind && e.place.key.toLowerCase() === place.key.toLowerCase();

/** `settings` with `row` at `place` (kind-free) set to `cell`: the place's own rules for it dropped (others kept), one added unless the table says the same. */
export function withPlaceCell(settings: AutonomySettings, place: Place, row: Row, cell: Cell, who: Pick<Exception, 'by' | 'at' | 'via'> & { label?: string }, base?: Cell): AutonomySettings {
  const exceptions: Exception[] = [];
  for (const e of settings.exceptions) {
    if (!samePlace(e, place) || e.kinds || e.cell === 'block' || (e.rows !== '*' && !e.rows.includes(row))) { exceptions.push(e); continue; }
    // (`*` to the Authorizer never covered Money.)
    const rows = (e.rows === '*' ? ROWS.filter((r) => e.cell !== 'authorizer' || r !== 'money') : e.rows).filter((r) => r !== row);
    if (rows.length) exceptions.push({ ...e, rows });
  }
  const next = { ...settings, exceptions };
  if (cellAt(viewedAt(next, row, base), row, place) !== cell)
    exceptions.push({ id: exceptionId(), rows: [row], place: { kind: place.kind, key: place.key.toLowerCase() }, cell, ...(who.label ? { label: who.label.slice(0, 120) } : {}), at: who.at, by: who.by, via: who.via });
  return next;
}

/**
 * An old client's `ownTasks` / `decides`, as exception changes at the thing's place: only a field that differs
 * from what the table says now changes anything (an old client sending back what it read changes nothing).
 * Loosening goes through the table's own check (`AutonomyTables.change`: the person themself only).
 */
export function withLegacySharing(settings: AutonomySettings, place: Place, useRow: Row, wanted: Partial<Pick<PersonalSharing, 'ownTasks' | 'decides'>>,
  who: Pick<Exception, 'by' | 'at' | 'via'> & { label?: string }, base?: Cell): AutonomySettings {
  const now = legacySharing(settings, place, useRow, { visibility: 'private', ownTasks: 'allow', decides: 'me' }, base);
  const fields = { ownTasks: wanted.ownTasks ?? now.ownTasks, decides: wanted.decides ?? now.decides };
  if (fields.ownTasks === now.ownTasks && fields.decides === now.decides) return settings;
  const target = cellsOf(fields, useRow);
  let next = settings;
  // Their own tasks' use: when that field changed, or when it asks and who answers changed (an allowed use has no one to decide it).
  if (fields.ownTasks !== now.ownTasks || cellAt(viewedAt(settings, useRow, base), useRow, place) !== 'do') next = withPlaceCell(next, place, useRow, target.own, who, base);
  if (fields.decides !== now.decides) next = withPlaceCell(next, place, 'lending', target.lend, who);
  return next;
}

/** The old fields of a stored Sharing that the table does not say yet (the migration's input): the cells they meant, where stricter or looser than the table's. */
export function legacyCells(settings: AutonomySettings, place: Place, useRow: Row, sharing: Pick<PersonalSharing, 'ownTasks' | 'decides'>): Array<{ row: Row; cell: Cell }> {
  const target = cellsOf(sharing, useRow);
  const out: Array<{ row: Row; cell: Cell }> = [];
  if (sharing.ownTasks === 'ask' && cellAt(settings, useRow, place) !== target.own) out.push({ row: useRow, cell: target.own });
  // Someone else's task: their ask goes to the person, or (decides avatar) their Authorizer. A looser table row (Delegated's
  // Authorizer, Full's Do) is held to it; a stricter one (Balanced asks the person) is kept looser only for `avatar`.
  const at = cellAt(settings, 'lending', place);
  const lend = at === 'do' ? 'ask' : at; // Do never lends to someone else's task (Decision 3): it asks
  if (lend !== 'block' && lend !== target.lend && (strictness(lend) < strictness(target.lend) || sharing.decides === 'avatar')) out.push({ row: 'lending', cell: target.lend });
  return out;
}

/** An old client's Sharing fields for a person's thing, written to their table (none differing: nothing). Loosening needs `mayLoosen`. */
export async function applyLegacySharing(tables: Pick<AutonomyTables, 'change'>, owner: string, place: Place, useRow: Row, raw: unknown,
  who: { by: string; mayLoosen: boolean; label?: string; base?: Cell }): Promise<void> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<PersonalSharing>;
  const wanted = { ...(value.ownTasks === 'allow' || value.ownTasks === 'ask' ? { ownTasks: value.ownTasks } : {}),
    ...(value.decides === 'me' || value.decides === 'avatar' ? { decides: value.decides } : {}) };
  if (!Object.keys(wanted).length) return;
  const stamp = { by: who.by, at: Date.now(), via: 'api' as const, ...(who.label ? { label: who.label } : {}) };
  await tables.change({ kind: 'user', id: owner }, (settings) => withLegacySharing(settings, place, useRow, wanted, stamp, who.base),
    { by: who.by, via: 'api', mayLoosen: who.mayLoosen });
}

/**
 * What a Sharing stores now: who sees it and who always may, and its old fields as the owner's table says them at the
 * thing when it is written (never looser), so a release that still reads them — draining beside this one, or after a
 * rollback — does not let go what the table asks about. Nothing in this release reads them stored (`legacySharing`).
 */
export async function storedSharing(tables: Pick<AutonomyTables, 'get'>, owner: string, place: Place, useRow: Row, sharing: PersonalSharing, base?: Cell): Promise<PersonalSharing> {
  return legacySharing(await tables.get({ kind: 'user', id: owner }), place, useRow, sharing, base);
}
