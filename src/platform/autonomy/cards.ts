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
