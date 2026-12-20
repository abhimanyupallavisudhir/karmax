/**
 * The one ask card's model (wiki features/autonomy § Cards) from decide()'s
 * ask: what · where · how much · why, its row, place and kind for “Always ▾”,
 * and its shortcuts — the card's own person's only, never on a card their
 * Authorizer decides. Every surface keeps it on its record as `autonomy`.
 */
import type { AutonomyCard } from '../mcp-elicitations.js';
import type { Action, Verdict } from './decide.js';

export type AskVerdict = Extract<Verdict, { verdict: 'ask' }>;

export function askCardOf(verdict: AskVerdict, action: Pick<Action, 'kind' | 'place' | 'resource' | 'why'>): AutonomyCard {
  const toAuthorizer = verdict.decider.kind === 'authorizer';
  const label = action.place?.kind === 'item' ? action.resource?.label : undefined;
  return {
    row: verdict.row, ...(action.kind ? { kind: action.kind } : {}),
    ...(action.place ? { place: { kind: action.place.kind, key: action.place.key.toLowerCase(), ...(label ? { label: label.slice(0, 120) } : {}) } } : {}),
    ...verdict.card, ...(action.why && !verdict.card.why ? { why: action.why.slice(0, 500) } : {}), shortcuts: toAuthorizer ? [] : verdict.shortcuts, ...(verdict.noAuthorizer ? { noAuthorizer: true } : {}),
  };
}

/** Who answers a card decide() asks: the person (`ask`) or their Authorizer (`avatar`). */
export const routeOf = (verdict: AskVerdict): 'ask' | 'avatar' => verdict.decider.kind === 'authorizer' ? 'avatar' : 'ask';

/**
 * Where a surface whose request has no record of its own keeps the card's model (a spend, a permission,
 * an authorization, repository access, a new connection): kv `autonomy-card:<kind>:<id>`, kept with the request.
 */
export type CardKind = 'spend' | 'permission' | 'authorization' | 'repository' | 'connection' | 'relay';
const cardKey = (kind: CardKind, id: string) => `autonomy-card:${kind}:${id}`;
export async function keepCard(store: { kvSet(key: string, value: string): Promise<unknown> }, kind: CardKind, id: string, card: AutonomyCard & { decider: 'person' | 'authorizer'; owner: string }): Promise<void> {
  await store.kvSet(cardKey(kind, id), JSON.stringify(card));
}
export async function keptCard(store: { kvGet(key: string): Promise<string | undefined | null> }, kind: CardKind, id: string): Promise<(AutonomyCard & { decider: 'person' | 'authorizer'; owner: string }) | undefined> {
  const raw = await store.kvGet(cardKey(kind, id));
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}

/** The request kinds a card is kept for, as task asks name them (`RawRequest.kind`). */
export const REQUEST_CARD_KINDS = { credential: 'credential', spend: 'spend', permission: 'permission', authorization: 'authorization', 'repository-access': 'repository', connection: 'connection' } as const;
export type RequestCardKind = keyof typeof REQUEST_CARD_KINDS;
export type RequestCard = AutonomyCard & { kind: RequestCardKind; id: string; decider: 'person' | 'authorizer'; owner: string; taskId?: string; organizationId?: string; open: boolean };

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
  const open = r.status === undefined || r.status === 'pending' || r.status === 'open' || r.status === 'needs_connection';
  const base = { kind, id: r.id, open, ...(r.taskId ? { taskId: r.taskId } : {}), ...(r.organizationId ? { organizationId: r.organizationId } : {}) };
  if (kind === 'credential') {
    if (!r.autonomy || !r.ownerUserId) return undefined;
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
