/**
 * Calling an authorized agent (wiki features/avatars § Callable by): whether a task
 * acting for a person — or for nobody — may fork or call the authorized agent in.
 *
 * Callable by lists people; an agent's task is its person's
 * (`Store.taskPersonUserId`); "Everyone" is every task, a person behind it or
 * not. Its own person always may. Groups and teams are resolved live.
 */
import type { Avatar } from '../../../domain/types.js';
import type { Store } from '../../../store/db.js';
import { allowed, refused, step, type Decision } from '../decision.js';
import type { Rule } from '../engine.js';

export const EVERYONE = '@everyone';

export interface CallAvatar {
  kind: 'call-avatar';
  avatar: Pick<Avatar, 'id' | 'name' | 'ownerUserId' | 'callableBy'> & Partial<Pick<Avatar, 'projectId'>>;
  /** The person the call is for; `null`: for nobody. Default: the principal's person. */
  forPerson?: string | null;
  /** The project it is called from: an authorized agent is called only within its own project. */
  projectId?: string;
  /** Whether authorized agents are enabled there now (checked by the caller that read it). */
  enabled?: boolean;
}

/** The rule itself, judged from facts only (no bearer needed): what `avatarCallableBy` always decided. */
export async function judgeAvatarCall(store: Pick<Store, 'humanAudience'>, action: Omit<CallAvatar, 'kind'>, person: string | undefined): Promise<Decision> {
  const { avatar } = action;
  const name = `{avatar:${avatar.id}}`;
  if (action.projectId && avatar.projectId && avatar.projectId !== action.projectId)
    return refused([step('avatar.project', false, `${name} is an authorized agent of another project`)], { text: 'an authorized agent of this project' });
  if (action.enabled === false)
    return refused([step('avatar.enabled', false, `Authorized agents are turned off in ${name}'s project`)], { text: 'Authorized agents turned on' });
  if (avatar.callableBy.includes(EVERYONE))
    return allowed(step('avatar.callable', true, `${name} is callable by Everyone`));
  if (!person)
    return refused([step('avatar.callable', false, `no person is behind this task, and ${name}'s Callable by isn't Everyone`)],
      { text: 'Callable by Everyone, or a person behind the task' });
  if (avatar.ownerUserId === person)
    return allowed(step('avatar.callable', true, `{user:${person}} is ${name}'s own person`));
  const listed = avatar.callableBy.length > 0 && (await store.humanAudience(avatar.id, avatar.callableBy)).includes(person);
  return listed ? allowed(step('avatar.callable', true, `{user:${person}} is on ${name}'s Callable by`))
    : refused([step('avatar.callable', false, `the task acts for {user:${person}}, who isn't on ${name}'s Callable by list`)],
      { text: `a place on ${name}'s Callable by` }, avatar.ownerUserId ? [`user:${avatar.ownerUserId}`] : undefined);
}

export const callAvatarRule: Rule<CallAvatar> = async (engine, principal, action) => {
  if (!engine.store) throw new Error('calling an authorized agent needs the store');
  const person = action.forPerson === null ? undefined : action.forPerson ?? principal.person;
  return judgeAvatarCall(engine.store, action, person);
};
