/**
 * Autonomy's cards (wiki features/autonomy § Cards):
 * - the one ask card's model from decide()'s ask: what · where · how much · why, its row, place and kind for
 *   “Always ▾”, and its shortcuts — the card's own person's only, never on a card their Authorizer decides.
 *   Every surface keeps it on its record as `autonomy`.
 * - the burst brake's one card per spike: an approval card on the task (McpElicitations, source kind
 *   `autonomy`), the person's alone — never their Authorizer's, never an agent's — made without waiting
 *   (the agent is told it waits, and told again when they answer).
 */
import type { Store } from '../../store/db.js';
import type { ElicitAction } from '../../mcp/elicitation.js';
import type { AutonomyCard, McpElicitation, McpElicitations } from '../mcp-elicitations.js';
import type { BrakeCard, BrakeRecord, BurstBrake } from './brake.js';
import type { Action, Verdict } from './decide.js';

export type AskVerdict = Extract<Verdict, { verdict: 'ask' }>;

export function askCardOf(verdict: AskVerdict, action: Pick<Action, 'kind' | 'place' | 'resource' | 'why'>): AutonomyCard {
  // An Authorizer's card offers none (only the card's own person changes their table); a judge's neither.
  const toAuthorizer = verdict.decider.kind === 'authorizer' || (verdict.decider.kind === 'organization' && !!verdict.decider.avatarId);
  const label = action.place?.kind === 'item' ? action.resource?.label : undefined;
  return {
    row: verdict.row, ...(action.kind ? { kind: action.kind } : {}),
    ...(action.place ? { place: { kind: action.place.kind, key: action.place.key.toLowerCase(), ...(label ? { label: label.slice(0, 120) } : {}) } } : {}),
    ...verdict.card, ...(action.why && !verdict.card.why ? { why: action.why.slice(0, 500) } : {}), shortcuts: toAuthorizer ? [] : verdict.shortcuts, ...(verdict.noAuthorizer ? { noAuthorizer: true } : {}),
  };
}

/** Who answers a card decide() asks: the person or the organization's people (`ask`), or their Authorizer or the judge (`avatar`). */
export const routeOf = (verdict: AskVerdict): 'ask' | 'avatar' => verdict.decider.kind === 'authorizer' || (verdict.decider.kind === 'organization' && verdict.decider.avatarId) ? 'avatar' : 'ask';

/**
 * Where a surface whose request has no record of its own keeps the card's model (a spend, a permission,
 * an authorization, repository access, a new connection): kv `autonomy-card:<kind>:<id>`, kept with the request.
 */
export type CardKind = 'spend' | 'permission' | 'authorization' | 'repository' | 'connection' | 'relay' | 'credential';
const cardKey = (kind: CardKind, id: string) => `autonomy-card:${kind}:${id}`;
/**
 * Who decides a kept card: a person (`owner` is them), their Authorizer, or — an organization's or project's thing —
 * its people or judge (`organization`: `owner` is the organization, `scope` the table its “Always ▾” changes).
 */
export type KeptCard = AutonomyCard & { decider: 'person' | 'authorizer' | 'organization'; owner: string; scope?: { kind: 'organization' | 'project'; id: string };
  /** An organization's card its judge may decide (an Authorizer cell where one approves requests); absent: its people only. */
  byJudge?: true };
export async function keepCard(store: { kvSet(key: string, value: string): unknown }, kind: CardKind, id: string, card: KeptCard): Promise<void> {
  await store.kvSet(cardKey(kind, id), JSON.stringify(card));
}
/** An organization's thing's card, as kept: its people (or judge) decide; its “Always ▾” is for those who may change its table. */
export function orgCardModel(verdict: AskVerdict, action: Pick<Action, 'kind' | 'place' | 'resource' | 'why'>, organizationId: string): KeptCard {
  const scope = verdict.scope && verdict.scope.kind !== 'user' ? { kind: verdict.scope.kind, id: verdict.scope.id } : undefined;
  return { ...askCardOf(verdict, action), shortcuts: scope ? verdict.shortcuts : [], decider: 'organization', owner: organizationId, ...(scope ? { scope } : {}),
    ...(verdict.decider.kind === 'organization' && verdict.decider.avatarId ? { byJudge: true as const } : {}) };
}
export async function keptCard(store: { kvGet(key: string): Promise<string | undefined | null> }, kind: CardKind, id: string): Promise<KeptCard | undefined> {
  const raw = await store.kvGet(cardKey(kind, id));
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}

/** The request kinds a card is kept for, as task asks name them (`RawRequest.kind`). */
export const REQUEST_CARD_KINDS = { credential: 'credential', spend: 'spend', permission: 'permission', authorization: 'authorization', 'repository-access': 'repository', connection: 'connection' } as const;
export type RequestCardKind = keyof typeof REQUEST_CARD_KINDS;
export type RequestCard = KeptCard & { kind: RequestCardKind; id: string; taskId?: string; organizationId?: string; open: boolean };

/**
 * An open request's card model, wherever its surface keeps it: a vault request on itself (`autonomy`, `decider`),
 * the others under kv `autonomy-card:<kind>:<id>`. Undefined: decide() made no card for it (an organization's or a
 * project's thing, or one decided before phase 2).
 */
export async function requestCard(store: { kvGet(key: string): Promise<string | undefined | null> },
  raw: { kind: string; request: { id: string; status?: string; taskId?: string; organizationId?: string } & Record<string, any> }): Promise<RequestCard | undefined> {
  if (!(raw.kind in REQUEST_CARD_KINDS)) return undefined;
  const kind = raw.kind as RequestCardKind;
  const r = raw.request;
  const open = r.status === undefined || r.status === 'pending' || r.status === 'open' || r.status === 'needs_connection' || r.status === 'pending_approval'; // (a payment's)
  const base = { kind, id: r.id, open, ...(r.taskId ? { taskId: r.taskId } : {}), ...(r.organizationId ? { organizationId: r.organizationId } : {}) };
  if (kind === 'credential') {
    // An organization's or project's item: kept like the other requests'.
    if (!r.ownerUserId) { const kept = await keptCard(store, 'credential', r.id); return kept ? { ...kept, ...base } : undefined; }
    if (!r.autonomy) return undefined;
    return { ...r.autonomy, ...base, decider: r.decider === 'avatar' ? 'authorizer' : 'person', owner: r.ownerUserId };
  }
  const kept = await keptCard(store, REQUEST_CARD_KINDS[kind], r.id);
  return kept ? { ...kept, ...base } : undefined;
}

/** Allow once · Deny of a request's card, through its own route (which keeps every rule of its surface). */
export function requestCardActions(raw: { kind: string; request: { id: string } }, organizationId: string): Array<{ label: string; primary?: true; route: { method: 'POST'; path: string; body: Record<string, unknown> } }> {
  const id = encodeURIComponent(raw.request.id);
  const org = `?organizationId=${encodeURIComponent(organizationId)}`;
  const [base, allow, deny] = raw.kind === 'credential' ? [`/api/vault/requests/${id}/resolve`, 'once', 'deny']
    : raw.kind === 'permission' ? [`/api/permission-requests/${id}/resolve`, 'approve', 'deny']
      : raw.kind === 'authorization' ? [`/api/authorization-requests/${id}/resolve`, 'approve', 'deny']
        : raw.kind === 'repository-access' ? [`/api/repository-access-requests/${id}/resolve`, 'approve', 'deny']
          : raw.kind === 'connection' ? [`/api/connections/${id}/allow`, 'task', 'deny'] : [];
  // A payment: its own approve and deny routes (every rule of its budget, card and merchant still holds there).
  if (raw.kind === 'spend') return [{ label: 'Allow once', primary: true, route: { method: 'POST', path: `/api/payments/requests/${id}/approve`, body: {} } },
    { label: 'Deny', route: { method: 'POST', path: `/api/payments/requests/${id}/deny`, body: {} } }];
  if (!base) return [];
  return [{ label: 'Allow once', primary: true, route: { method: 'POST', path: base + org, body: { action: allow } } },
    { label: 'Deny', route: { method: 'POST', path: base + org, body: { action: deny } } }];
}

/** A request its person's Lending asks about (decide() said ask): the one ask card's model, kept with it. */
export async function keepLendingCard(store: { kvSet(key: string, value: string): Promise<unknown> }, kind: CardKind, id: string,
  lending: { verdict: AskVerdict; action: Pick<Action, 'kind' | 'why'> } | undefined, person: string | undefined): Promise<void> {
  if (!lending || !person) return;
  await keepCard(store, kind, id, { ...askCardOf(lending.verdict, lending.action),
    decider: lending.verdict.decider.kind === 'authorizer' ? 'authorizer' : 'person', owner: person });
}

// ── The burst brake's card
const BRAKE_CONNECTION = 'autonomy-brake:';

export function brakeCards(deps: { store: Pick<Store, 'getTask'>; elicitations(): McpElicitations | undefined }): BrakeCard {
  return async ({ actor, owner, root, text, record }) => {
    const elicitations = deps.elicitations();
    if (!elicitations) throw new Error('no approval cards here (no vault)');
    // The tree is counted (and paused) at its root: the card names it, on the task whose action tripped it.
    const task = await deps.store.getTask(root).catch(() => undefined);
    const ref = task?.num != null ? `Task #${task.num}${root !== actor.taskId ? ' and its sub-tasks' : ''}` : root !== actor.taskId ? 'This task’s tree' : 'This task';
    // One sentence, the reason first: it is what the person decides on (a second sentence becomes a tooltip in a Status title).
    const message = `${ref} ${text}: let it go on acting as you?`;
    const outcome = await elicitations.ask({
      organizationId: actor.organizationId, projectId: actor.projectId, taskId: actor.taskId, role: actor.participant ?? 'do',
      source: { kind: 'autonomy', connectionId: `${BRAKE_CONNECTION}${owner}`, label: 'Burst brake', server: 'tavya' },
      deciders: { userId: owner }, tool: 'autonomy', args: { kind: 'brake', at: record.at, root },
      params: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
      policy: 'ask', autonomy: { row: 'act', what: message, note: 'Paused by your burst brake', shortcuts: [] }, waitMs: 0,
    });
    if ('waiting' in outcome) return { id: outcome.waiting.id, text: outcome.waiting.text };
    throw new Error('the burst brake’s card was answered before it was shown');
  };
}

/** Whether a paused tree's card is still open; an expired (its task ended, 7 days), answered or unknown one is not. */
export function brakeCardOpen(deps: { elicitations(): McpElicitations | undefined }) {
  return async (record: BrakeRecord): Promise<boolean> => {
    const elicitations = deps.elicitations();
    if (!elicitations || !record.card) return true;
    return (await elicitations.get(record.cardTask ?? record.taskId, record.card.id))?.status === 'open';
  };
}

/** An answer to the brake's card: the person's own lets the task go on, or keeps it paused. */
export async function brakeDecided(brake: BurstBrake | undefined, record: McpElicitation, action: ElicitAction, by: string): Promise<void> {
  if (!brake || record.source.kind !== 'autonomy' || !record.source.connectionId.startsWith(BRAKE_CONNECTION)) return;
  const named = (record as { args?: { root?: unknown } }).args?.root;
  const root = typeof named === 'string' ? named : record.taskId;
  await brake.answered(record.source.connectionId.slice(BRAKE_CONNECTION.length), root, action, by, record.id);
}

/**
 * A released tree's open card is answered (accept) on the task it is on, so its agent is told once; with no card
 * open, the task is told directly.
 */
export function brakeReleased(deps: { elicitations(): McpElicitations | undefined; tell?(taskId: string, text: string): Promise<unknown> }) {
  return async (record: BrakeRecord) => {
    const elicitations = deps.elicitations();
    const on = record.cardTask ?? record.taskId;
    const open = (await elicitations?.records(on))?.filter((r) => r.status === 'open' && r.source.kind === 'autonomy'
      && r.source.connectionId === `${BRAKE_CONNECTION}${record.owner}` && (!record.card || r.id === record.card.id)) ?? [];
    for (const card of open) await elicitations!.answer(on, card.id, record.owner, 'accept').catch(() => undefined);
    if (!open.length) await deps.tell?.(on, 'The person let this task go on acting as them (the burst brake had paused it). Repeat what was refused, once; keep to what they asked.');
  };
}
