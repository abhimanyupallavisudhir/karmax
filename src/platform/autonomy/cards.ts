/**
 * The one ask card's model (wiki features/autonomy § Cards) from decide()'s
 * ask: what · where · how much · why, its row, place and kind for “Always ▾”,
 * and its shortcuts — the card's own person's only, never on a card their
 * Authorizer decides. Every surface keeps it on its record as `autonomy`.
 */
import type { AutonomyCard } from '../mcp-elicitations.js';
import type { Action, Verdict } from './decide.js';

export type AskVerdict = Extract<Verdict, { verdict: 'ask' }>;

export function askCardOf(verdict: AskVerdict, action: Pick<Action, 'kind' | 'place' | 'resource'>): AutonomyCard {
  const toAuthorizer = verdict.decider.kind === 'authorizer';
  const label = action.place?.kind === 'item' ? action.resource?.label : undefined;
  return {
    row: verdict.row, ...(action.kind ? { kind: action.kind } : {}),
    ...(action.place ? { place: { kind: action.place.kind, key: action.place.key.toLowerCase(), ...(label ? { label: label.slice(0, 120) } : {}) } } : {}),
    ...verdict.card, shortcuts: toAuthorizer ? [] : verdict.shortcuts, ...(verdict.noAuthorizer ? { noAuthorizer: true } : {}),
  };
}

/** Who answers a card decide() asks: the person (`ask`) or their Authorizer (`avatar`). */
export const routeOf = (verdict: AskVerdict): 'ask' | 'avatar' => verdict.decider.kind === 'authorizer' ? 'avatar' : 'ask';
