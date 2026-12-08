/**
 * Who decides for a person's own item (wiki features/personal-items § Who
 * decides): its owner — their own session or app grant, never an agent acting
 * for them — or the authorized agent they chose for their personal items in that
 * organization. Organization authority (`credential:*`, `payment:write`), a
 * project's maintainers and the organization's or project's authorized agent (the judge)
 * never do.
 */
import type { Avatar } from '../domain/types.js';
import { personalAskText, possessive } from '../domain/personal-items.js';
import { formatMinorUnits } from '../util/currency.js';
import { personalAvatarId, personalAvatarKey } from '../autonomy/personal-avatars.js';
import type { Store } from '../store/db.js';
import { avatarAllows, avatarEnabled } from './avatars.js';
import { decidingPrincipal } from './decision-maker.js';
import { NotFoundError, ValidationError } from './errors.js';
import type { ScopedToken } from './tokens.js';
import { judgePersonal } from './authz/rules/personal.js';

type AvatarStore = Pick<Store, 'kvGet' | 'getAvatar' | 'avatarAvailability' | 'hasOrganizationMembershipAsync'>;
type DeciderStore = AvatarStore & Pick<Store, 'getTask'>;

/** Why `avatar` cannot decide for `userId`'s personal items in `organizationId`; undefined when it can. */
function unfit(avatar: Avatar | undefined, userId: string, organizationId: string): string | undefined {
  if (!avatar) return 'no such authorized agent';
  if (avatar.ownerUserId !== userId) return `Authorized agent ${JSON.stringify(avatar.name)} isn't yours`;
  if (avatar.organizationId !== organizationId) return `Authorized agent ${JSON.stringify(avatar.name)} is in another organization`;
  if (avatar.duties) return `Authorized agent ${JSON.stringify(avatar.name)} is its project's authorized agent, which never decides for personal items`;
  if (!avatarAllows(avatar, 'decide')) return `Authorized agent ${JSON.stringify(avatar.name)} can't decide requests: let it be forked as a Reviewer`;
  return undefined;
}

/** The authorized agent deciding for `userId`'s personal items in `organizationId`,
 * judged now: still theirs, still able to decide, authorized agents still enabled
 * there, and its person still a member. Else none: asks go to the person. */
export async function personalAvatar(store: AvatarStore, userId: string, organizationId: string): Promise<Avatar | undefined> {
  const id = await personalAvatarId(store, userId, organizationId);
  if (!id) return undefined;
  const avatar = await store.getAvatar(id);
  if (!avatar || unfit(avatar, userId, organizationId)) return undefined;
  if (!(await store.hasOrganizationMembershipAsync(organizationId, userId))) return undefined;
  return (await avatarEnabled(store as Store, avatar)) ? avatar : undefined;
}

/** Choose (or with `null` clear) the authorized agent deciding for a person's items in an organization. */
export async function setPersonalAvatar(store: Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete' | 'getAvatar' | 'hasOrganizationMembershipAsync'>,
  userId: string, organizationId: string, avatarId: string | null): Promise<void> {
  if (!(await store.hasOrganizationMembershipAsync(organizationId, userId))) throw new NotFoundError(`you are not a member of ${organizationId}`);
  if (avatarId === null) { await store.kvDelete(personalAvatarKey(userId, organizationId)); return; }
  const why = unfit(await store.getAvatar(avatarId), userId, organizationId);
  if (why) throw new ValidationError(`${why}.`);
  await store.kvSet(personalAvatarKey(userId, organizationId), avatarId);
}

/** Who among the deciders `caller` is for `owner`'s item: the owner
 * themself, their chosen authorized agent's fork, or neither.
 *
 * Every fork of an authorized agent carries its principal, whoever started it and for
 * whatever role, so the principal alone proves nothing: anyone who may call
 * the authorized agent could start one and approve their own request with it. Only a
 * fork tavya itself started to decide for this owner counts (`callAvatar(…,
 * 'decide', {person: owner})`: `_avatarRole` is platform metadata no caller can
 * set, and `calledFor` names the person it was called for). */
export async function personalDecider(store: DeciderStore, caller: ScopedToken, owner: string,
  organizationId: string): Promise<'owner' | 'avatar' | undefined> {
  return (await judgePersonal(store, { id: decidingPrincipal(caller), taskId: caller.taskId }, { owner, organizationId },
    () => personalAvatar(store, owner, organizationId))).decider;
}

/** Whether `taskId` is a fork tavya started for `owner`'s authorized agent to decide a request of theirs. */
export async function isOwnersDecisionFork(store: Pick<Store, 'getTask'>, taskId: string | undefined, owner: string): Promise<boolean> {
  const params = taskId ? (await store.getTask(taskId))?.params as Record<string, any> | undefined : undefined;
  return params?._avatarRole === 'decide' && params?._authorization?.calledFor === owner;
}

/** "Only Abhimanyu can decide use of their “GitHub” login." */
export async function ownerOnlyText(store: Pick<Store, 'userDisplayName'>, owner: string, label: string, what = 'use of'): Promise<string> {
  const name = (await store.userDisplayName(owner)) ?? 'its owner';
  return `Only ${name} (or the authorized agent they chose) can decide ${what} their “${label}”: it is ${possessive(name)} own.`;
}

/** "Let Jane’s task #42 pay 12.00 USD at example.com with Abhimanyu’s Visa?":
 * a spend on a person's card, as it is asked of them (and shown to anyone).
 * Without `merchant` (an agent chose it), for tavya's own words to an agent:
 * the merchant then goes in an untrusted block beside it. */
export async function personalSpendAsk(store: Pick<Store, 'userDisplayName' | 'getTask' | 'taskPersonUserId'>,
  request: { taskId: string; amount: number; currency: string; merchant?: string | null }, card: { scopeId?: string; label: string },
  opts: { merchant?: boolean } = {}): Promise<string> {
  const task = await store.getTask(request.taskId);
  const requester = await store.taskPersonUserId(request.taskId);
  const code = String(request.currency || 'usd').toUpperCase();
  const at = opts.merchant !== false && request.merchant ? ` at ${request.merchant}` : '';
  const money = `${formatMinorUnits(request.amount, code)} ${code}${at}`;
  return personalAskText({ requester: requester ? (await store.userDisplayName(requester)) ?? undefined : undefined,
    taskNum: task?.num ?? request.taskId, owner: (card.scopeId && (await store.userDisplayName(card.scopeId))) || 'its owner',
    label: card.label, verb: `pay ${money} with` });
}
