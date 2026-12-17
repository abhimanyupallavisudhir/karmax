/**
 * "Decided by: you or Ada Owner" — the one muted line every request card ends
 * with (wiki reviews/concept-consolidation CC-2), with its why for the ⓘ.
 *
 * It names the routing, it does not change it: who may decide is what the
 * permission engine already answers for the request's buttons (`mayApprove`,
 * `waitingOn`), and whom it was sent to is the request's own record (its
 * audience and the task Authorizer's route). Before, a card said whom it was
 * sent to ("Requested from @maintainers") or, to anyone else, whom it waited
 * on, and never why: who decides can be the item's owner, their Authorizer,
 * the project's Approver, its maintainers or a task up the chain.
 */
import type { AuthorizerRoute } from '../domain/task-authorizer.js';
import type { Store } from '../store/db.js';
import { decisionMaker } from './decision-maker.js';

export interface RequestDecider {
  /** Who may decide it, the reader first as "you": "you or Ada Owner", "Ada Owner, Grace Admin or 2 others". */
  who: string;
  /** Why it is theirs, in a sentence or two: the rule, then whom it was sent to. */
  why: string;
}

type DeciderStore = Pick<Store, 'getTask' | 'userDisplayName' | 'getAvatar'>;

/** An audience selector in words: "the project’s maintainers", a person's name, "Task #12's agent". */
async function audienceWords(store: DeciderStore, selector: string): Promise<string> {
  const groups: Record<string, string> = {
    '@maintainers': 'the project’s maintainers', '@admins': 'the organization’s administrators', '@owners': 'the organization’s owners',
    '@superadmins': 'the organization’s super-administrators', '@project': 'the project’s members', '@all': 'everyone in the organization',
    '@creator': 'the task’s creator', '@organization': 'the organization’s members',
  };
  if (groups[selector]) return groups[selector];
  if (selector.startsWith('@team:')) return `team ${selector.slice('@team:'.length)}`;
  if (/^(user|avatar|task|task-agent):/.test(selector)) return (await decisionMaker(store, selector))?.label ?? selector;
  return selector;
}

/** "A", "A or B", "A, B or C". */
function orList(words: string[]): string {
  return words.length <= 1 ? words[0] ?? '' : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;
}

/** Who may decide, as decisions record them, in words; the reader (any of `readerIds`) first as "you". */
export async function decidersPhrase(store: DeciderStore, principals: string[], reader: { ids: string[]; may?: boolean },
  { max = 3 }: { max?: number } = {}): Promise<string | undefined> {
  const mine = new Set(reader.ids.filter(Boolean));
  const unique = [...new Set(principals)];
  const you = reader.may || unique.some((principal) => mine.has(principal));
  const others = unique.filter((principal) => !mine.has(principal));
  // People first, then agents, in the order given.
  const ordered = [...others.filter((principal) => principal.startsWith('user:')), ...others.filter((principal) => !principal.startsWith('user:'))];
  const room = Math.max(0, max - (you ? 1 : 0));
  // Over the room, the last place says how many more (always two or more).
  const shown = ordered.length > room ? ordered.slice(0, Math.max(0, room - 1)) : ordered;
  const labels = [...new Set((await Promise.all(shown.map(async (principal) => (await decisionMaker(store, principal))?.label)))
    .filter((label): label is string => !!label))];
  const rest = ordered.length - shown.length;
  const words = [...(you ? ['you'] : []), ...labels, ...(rest ? [`${rest} others`] : [])];
  return words.length ? orList(words) : undefined;
}

/** Whom it was sent to, and why there: the task's Authorizer, its parent, else its audience. */
export async function routeWhy(store: DeciderStore,
  request: { audience?: string[]; authorizerRoute?: AuthorizerRoute; taskRecipients?: string[] }): Promise<string> {
  const route = request.authorizerRoute;
  if (route?.auto) return 'Approved at once under “Approve all I hold”.';
  if (route?.fallback) return 'Its Authorizer can’t grant it, so everyone who can was asked.';
  if (route?.asked?.length) return `It went to the task’s Authorizer first: ${orList(await Promise.all(route.asked.map((who) => audienceWords(store, who))))}.`;
  if (request.taskRecipients?.length) return 'A sub-task asks its parent first.';
  const told = (request.audience ?? []).filter((selector) => !selector.startsWith('task:'));
  return told.length ? `It was sent to ${orList(await Promise.all(told.map((selector) => audienceWords(store, selector))))}.` : '';
}

/** The line for a request: who may decide it (the reader first) and why. */
export async function requestDecider(store: DeciderStore, input: { principals: string[]; reader: { ids: string[]; may?: boolean };
  rule: string; route?: string }): Promise<RequestDecider | undefined> {
  const who = await decidersPhrase(store, input.principals, input.reader);
  if (!who) return undefined;
  return { who, why: [input.rule, input.route].filter(Boolean).join(' ') };
}

/** The words of each kind's rule (src/platform/authz/rules/requests.ts and KarmaxApi.registerRequestRules). */
export const DECIDER_RULES = {
  permission: 'Anyone who holds this access where it is asked can grant it.',
  authorization: 'Anyone who holds this role and every vault item it asks for can grant it.',
  credentialPersonal: (owner: string) => `It is ${owner} own item: only they, or the Authorizer they chose, decide.`,
  credentialProject: 'The asking project’s maintainers decide, as does anyone who manages the organization’s vault.',
  credential: 'Anyone who manages the organization’s vault decides, as do the asking project’s maintainers.',
} as const;
