/**
 * Owner-only decisions (wiki features/personal-items § Who decides): use of a
 * person's own vault item, card, app account or password-manager item by
 * someone else's task is decided by its owner — their own session or app
 * grant, never an agent acting for them — or by the authorized agent they chose for
 * their personal items in that organization, when the item lets it. Never an
 * Administrator, a Super-administrator, `payment:write`, a project's
 * maintainers or the organization's or project's authorized agent.
 *
 * Every fork of an authorized agent carries its principal, whoever started it, so the
 * principal alone proves nothing: only a fork tavya itself started to decide
 * for this owner counts (`_avatarRole: 'decide'`, `calledFor: <owner>`).
 */
import type { Avatar } from '../../../domain/types.js';
import type { Store } from '../../../store/db.js';
import { allowed, refused, step, type Decision } from '../decision.js';
import type { Rule } from '../engine.js';
import type { Principal } from '../principal.js';

export interface DecidePersonal {
  kind: 'decide-personal';
  /** The item's owner. */
  owner: string;
  organizationId: string;
  /** Whether the item lets the owner's authorized agent decide (its sharing's `decides`). Default: it does. */
  avatarDecides?: boolean;
  /** The item, for words: "their “GitHub” login". */
  label?: string;
  /** What is decided, for words: "use of" (default), "payments on". */
  what?: string;
}

export type PersonalDeciderStore = Pick<Store, 'hasOrganizationMembershipAsync' | 'getTask'>;

/** Whose decision `principal` would be for `owner`'s item: theirs, their authorized agent's, or nobody's. */
export async function judgePersonal(store: PersonalDeciderStore, principal: Pick<Principal, 'id' | 'taskId'>,
  action: Omit<DecidePersonal, 'kind'>, personalAvatar: () => Promise<Pick<Avatar, 'id'> | undefined>): Promise<Decision & { decider?: 'owner' | 'avatar' }> {
  const { owner, organizationId } = action;
  const item = action.label ? `their “${action.label}”` : 'their own item';
  const who = `{user:${owner}}`;
  const headline = `only ${who} (or the authorized agent they chose) can decide ${action.what ?? 'use of'} ${item}`;
  const missing = { text: headline };
  if (principal.id === `user:${owner}`) {
    if (await store.hasOrganizationMembershipAsync(organizationId, owner))
      return { ...allowed(step('owner', true, `${who} decides ${item} as its owner`)), decider: 'owner' };
    return { ...refused([step('owner.member', false, `${who} is no longer a member of {organization:${organizationId}}`)], missing, [`user:${owner}`]), summary: headline };
  }
  if (!principal.id.startsWith('avatar:'))
    return { ...refused([step('owner', false, headline)], missing, [`user:${owner}`]), summary: headline };
  const chosen = await personalAvatar();
  const avatarId = principal.id.slice('avatar:'.length);
  if (chosen?.id !== avatarId)
    return { ...refused([step('owner.avatar', false, `{avatar:${avatarId}} is not the authorized agent ${who} chose for their personal items`)], missing, [`user:${owner}`]), summary: headline };
  const params = principal.taskId ? (await store.getTask(principal.taskId))?.params as Record<string, any> | undefined : undefined;
  if (params?._avatarRole !== 'decide' || params?._authorization?.calledFor !== owner)
    return { ...refused([step('owner.avatar.fork', false, `this fork of {avatar:${avatarId}} was not started by tavya to decide for ${who}`)], missing, [`user:${owner}`]), summary: headline };
  if (action.avatarDecides === false)
    return { ...refused([step('owner.avatar.allowed', false, `${item} is decided by ${who} alone, not their authorized agent`)], missing, [`user:${owner}`]), summary: headline };
  return { ...allowed(step('owner.avatar', true, `{avatar:${avatarId}} decides ${item} for ${who}, who chose it`)), decider: 'avatar' };
}

export const decidePersonalRule: Rule<DecidePersonal> = async (engine, principal, action) => {
  if (!engine.store) throw new Error('deciding for a personal item needs the store');
  const { personalAvatar } = await import('../../personal-owner.js');
  return judgePersonal(engine.store, principal, action, () => personalAvatar(engine.store!, action.owner, action.organizationId));
};
