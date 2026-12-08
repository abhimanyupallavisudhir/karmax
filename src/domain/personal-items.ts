/**
 * A person's own items — vault items, payment cards, app accounts, password
 * managers — and how they are shared (wiki features/personal-items).
 *
 * Pure: no I/O. What a person's item says about who may see it, whose tasks use
 * it without asking, who decides the rest, and the order in which tavya picks
 * an item for a task's need.
 */
import { ValidationError } from '../platform/errors.js';

/** Who sees a person's item: other people's tasks in their organizations
 * (`organization`), or only the owner's own tasks (`private`). */
export type PersonalVisibility = 'organization' | 'private';
/** Who answers asks for it: the owner, or the authorized agent they chose for their
 * personal items in the asking task's organization. */
export type PersonalDecider = 'me' | 'avatar';
/** Plain use (fill, inject, spend, call an app) or plaintext to the agent. */
export type PersonalMode = 'use' | 'reveal';

export interface PersonalSharing {
  visibility: PersonalVisibility;
  /** The owner's own tasks use it without asking (`allow`), or ask (`ask`). */
  ownTasks: 'allow' | 'ask';
  decides: PersonalDecider;
  /** "Always for this person": whose tasks use it without asking, and for
   * which mode (a reveal also covers use). */
  people?: Record<string, PersonalMode>;
}

export const DEFAULT_SHARING: PersonalSharing = Object.freeze({ visibility: 'organization', ownTasks: 'allow', decides: 'me' }) as PersonalSharing;

const VISIBILITIES: PersonalVisibility[] = ['organization', 'private'];
const OWN_TASKS: PersonalSharing['ownTasks'][] = ['allow', 'ask'];
const DECIDERS: PersonalDecider[] = ['me', 'avatar'];

/** A stored or requested sharing, completed with the defaults. Partial input
 * updates `prior` (absent fields keep theirs); bad values are refused. */
export function normalizeSharing(value: unknown, prior: PersonalSharing = DEFAULT_SHARING): PersonalSharing {
  if (value === undefined || value === null) return { ...prior, ...(prior.people ? { people: { ...prior.people } } : {}) };
  if (typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('sharing must be an object');
  const v = value as Record<string, unknown>;
  const pick = <T extends string>(key: string, allowed: T[], current: T): T => {
    if (v[key] === undefined) return current;
    if (typeof v[key] !== 'string' || !allowed.includes(v[key] as T))
      throw new ValidationError(`sharing.${key} must be ${allowed.join(' | ')}`);
    return v[key] as T;
  };
  const out: PersonalSharing = {
    visibility: pick('visibility', VISIBILITIES, prior.visibility),
    ownTasks: pick('ownTasks', OWN_TASKS, prior.ownTasks),
    decides: pick('decides', DECIDERS, prior.decides),
  };
  let people = prior.people;
  if (v.people !== undefined) {
    if (v.people === null) people = undefined;
    else if (typeof v.people !== 'object' || Array.isArray(v.people)) throw new ValidationError('sharing.people must map user ids to use | reveal');
    else {
      people = {};
      for (const [userId, mode] of Object.entries(v.people as Record<string, unknown>)) {
        if (!userId || (mode !== 'use' && mode !== 'reveal')) throw new ValidationError('sharing.people must map user ids to use | reveal');
        people[userId] = mode;
      }
    }
  }
  if (people && Object.keys(people).length) out.people = people;
  return out;
}

/** What `next` would let more tasks do than `prior` does, in words; undefined
 * when it only narrows. Widening needs the owner themself (not an agent acting
 * for them). */
export function widensSharing(prior: PersonalSharing, next: PersonalSharing): string | undefined {
  if (prior.visibility === 'private' && next.visibility === 'organization') return 'show it to your organizations';
  if (prior.ownTasks === 'ask' && next.ownTasks === 'allow') return 'let your own tasks use it without asking';
  if (prior.decides !== next.decides) return 'change who decides for it';
  for (const [userId, mode] of Object.entries(next.people ?? {})) {
    const before = prior.people?.[userId];
    if (!before || (before === 'use' && mode === 'reveal')) return 'let someone use it without asking';
  }
  return undefined;
}

/** Does the person `personUserId` (whose task asks) use it for `mode` without
 * asking, by the owner's sharing? Never for nobody. */
export function sharingAllows(sharing: PersonalSharing, ownerUserId: string, personUserId: string | undefined, mode: PersonalMode): boolean {
  if (!personUserId) return false;
  if (personUserId === ownerUserId) return mode === 'use' && sharing.ownTasks === 'allow';
  const granted = sharing.people?.[personUserId];
  return granted === 'reveal' || (granted === 'use' && mode === 'use');
}

/** May a task acting for `personUserId` see the item at all? Its owner's own
 * tasks always; another person's only when it is visible in the organization.
 * (Membership of the organization is the caller's to check, live.) */
export function sharingShows(sharing: PersonalSharing, ownerUserId: string, personUserId: string | undefined): boolean {
  if (!personUserId) return false;
  return personUserId === ownerUserId || sharing.visibility === 'organization';
}

/** The sharing after an "always for this person" answer for `mode`. */
export function sharingAlwaysFor(sharing: PersonalSharing, ownerUserId: string, personUserId: string, mode: PersonalMode): PersonalSharing {
  if (personUserId === ownerUserId) return mode === 'use' ? { ...sharing, ownTasks: 'allow' } : sharing;
  const before = sharing.people?.[personUserId];
  const kept: PersonalMode = before === 'reveal' || mode === 'reveal' ? 'reveal' : 'use';
  return { ...sharing, people: { ...sharing.people, [personUserId]: kept } };
}

// ── whose it is, and the order tavya picks in ──

export type ItemOwner =
  | { kind: 'organization' }
  | { kind: 'project'; projectId: string }
  | { kind: 'person'; userId: string };

export function itemOwner(item: { ownerUserId?: string; ownerProjectId?: string }): ItemOwner {
  if (item.ownerUserId) return { kind: 'person', userId: item.ownerUserId };
  if (item.ownerProjectId) return { kind: 'project', projectId: item.ownerProjectId };
  return { kind: 'organization' };
}

/**
 * Where an item stands for a task's need (wiki features/personal-items §
 * Resolution): 0 chosen on the task, 1 the task's person's own, 2 the
 * project's, 3 the organization's, 4 another person's.
 */
export type ResolutionTier = 0 | 1 | 2 | 3 | 4;
export function resolutionTier(item: { ownerUserId?: string; ownerProjectId?: string },
  ctx: { chosen: boolean; personUserId?: string }): ResolutionTier {
  if (ctx.chosen) return 0;
  if (item.ownerUserId) return item.ownerUserId === ctx.personUserId ? 1 : 4;
  return item.ownerProjectId ? 2 : 3;
}

/**
 * Candidates for a need in the order tavya picks them. Another person's item
 * (tier 4) comes in only when nothing earlier fits — or when `named` (the agent
 * named that very item). Stable within a tier.
 */
export function inResolutionOrder<T>(candidates: Array<{ item: T; tier: ResolutionTier; named?: boolean }>): T[] {
  const sorted = candidates.map((candidate, index) => ({ ...candidate, index }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index);
  const earlier = sorted.some((candidate) => candidate.tier < 4);
  return sorted.filter((candidate) => candidate.tier < 4 || !earlier || candidate.named).map((candidate) => candidate.item);
}

/** What an agent (and a person) is told of an item's owner. */
export interface OwnerView {
  kind: ItemOwner['kind'];
  /** The person's or project's name; the organization's. */
  name?: string;
  userId?: string;
  projectId?: string;
  /** The task's own person: "yours". */
  you?: true;
}

/** "Abhimanyu's GitHub login" — possessive of a person's name. */
export function possessive(name: string): string {
  return /s$/i.test(name) ? `${name}’` : `${name}’s`;
}

/** "Let Jane's task #42 use Abhimanyu's GitHub login?"; with `verb`, "Let
 * Jane's task #42 pay 12.00 USD with Abhimanyu's Visa?" */
export function personalAskText(args: { requester?: string; taskNum?: number | string; owner: string; label: string;
  what?: string; mode?: PersonalMode; ownTask?: boolean; verb?: string }): string {
  const task = `${args.ownTask ? 'your' : args.requester ? possessive(args.requester) : 'a'} task${args.taskNum !== undefined ? ` #${args.taskNum}` : ''}`;
  const whose = args.ownTask ? 'your' : possessive(args.owner);
  const verb = args.verb ?? (args.mode === 'reveal' ? 'see' : 'use');
  return `Let ${task} ${verb} ${whose} ${args.label}${args.what ? ` ${args.what}` : ''}?`;
}
