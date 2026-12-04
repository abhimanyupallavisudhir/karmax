/**
 * Route browsing through a person's computer (wiki features/browsing-relay):
 * the rules, without I/O. Who a relay serves, which relay a task's browsing
 * uses, and what the task's computer is told.
 */
import { possessive, sharingAllows, sharingShows, type PersonalSharing } from './personal-items.js';

/** When a task's browser goes through its person's computer: never, for sites
 * that turn the task's own computer away (and those its agent asks for), or
 * for every site. */
export type BrowseVia = 'off' | 'blocked' | 'always';
export const BROWSE_VIA: readonly BrowseVia[] = ['off', 'blocked', 'always'];
export const BROWSE_VIA_DEFAULT: BrowseVia = 'blocked';

export function isBrowseVia(value: unknown): value is BrowseVia {
  return typeof value === 'string' && (BROWSE_VIA as readonly string[]).includes(value);
}

/** What the task's computer is told about its relay. */
export type RelayState = 'online' | 'offline' | 'none' | 'disabled' | 'not-allowed' | 'nobody';

/** A relay tavya knows of: its owner's settings, and whether it is connected now. */
export interface RelayCandidate {
  owner: string;
  sharing: PersonalSharing;
  online: boolean;
  /** The owner is a member of the task's organization (live). */
  member: boolean;
}

export type RelayChoice =
  | { owner: string; via: 'own' | 'granted' | 'always-for'; others: string[] }
  | { refusal: Exclude<RelayState, 'online' | 'offline'>; owner?: string; others: string[] };

/**
 * Whose relay carries a task's browsing (wiki features/personal-items §
 * Resolution, applied to relays):
 * 1. the one its owner approved for this task (an answer to its request);
 * 2. the task's person's own, when it serves their own tasks without asking
 *    and is connected;
 * 3. another member's that answers "always for this person", connected now;
 * 4. the person's own while it is offline (theirs to turn on).
 * `others` are the visible, connected relays of other people it may ask for.
 * A task acting for nobody never uses one; neither does a task whose
 * organization turned relays off.
 */
export function chooseRelay(args: { person?: string; candidates: RelayCandidate[]; grantedOwner?: string; disabled?: boolean }): RelayChoice {
  if (args.disabled) return { refusal: 'disabled', others: [] };
  const { person } = args;
  if (!person) return { refusal: 'nobody', others: [] };
  const usable = args.candidates.filter((candidate) => candidate.member);
  const others = usable.filter((candidate) => candidate.owner !== person && candidate.online && sharingShows(candidate.sharing, candidate.owner, person))
    .map((candidate) => candidate.owner);
  const granted = args.grantedOwner ? usable.find((candidate) => candidate.owner === args.grantedOwner) : undefined;
  if (granted && sharingShows(granted.sharing, granted.owner, person)) return { owner: granted.owner, via: 'granted', others: [] };
  const own = usable.find((candidate) => candidate.owner === person);
  const ownAllowed = !!own && sharingAllows(own.sharing, own.owner, person, 'use');
  if (own && ownAllowed && own.online) return { owner: person, via: 'own', others: [] };
  const always = usable.find((candidate) => candidate.owner !== person && candidate.online && sharingAllows(candidate.sharing, candidate.owner, person, 'use'));
  if (always) return { owner: always.owner, via: 'always-for', others: [] };
  if (own && ownAllowed) return { owner: person, via: 'own', others };
  if (own) return { refusal: 'not-allowed', owner: person, others };
  return { refusal: 'none', others };
}

/** What the task's computer (and through it, the agent) is told. Names are
 * display names; `ownTask` says whether the relay is the task's person's. */
export function relayStatusText(args: { state: RelayState; ownerName?: string; ownTask?: boolean; label?: string;
  personName?: string; organization?: string }): string {
  const whose = args.ownTask || !args.ownerName ? 'the person’s' : possessive(args.ownerName);
  switch (args.state) {
    case 'online': return `Browsing can go through ${whose} computer${args.label ? ` (“${args.label}”)` : ''}.`;
    case 'offline': return `${args.ownTask || !args.ownerName ? 'The person’s' : possessive(args.ownerName)} relay is offline. `
      + 'They can turn on “Route agents’ browsing through this computer” in the tavya app, or run `tavya relay`.';
    case 'disabled': return `${args.organization ?? 'This organization'} turned off browsing through people’s computers.`;
    case 'not-allowed': return `${args.ownerName ?? 'The person'} set their relay to ask before their tasks use it; ask them with the browser tool’s request.`;
    case 'nobody': return 'This task acts for nobody, so no one’s computer carries its browsing.';
    case 'none': default:
      return `${args.personName ? `${args.personName} has` : 'The person has'} no relay. They can turn on “Route agents’ browsing through this computer” in the tavya app, or run \`tavya relay\`.`;
  }
}

/** One row of a relay's log: which task reached which host (never paths or contents). */
export interface RelayLogEntry {
  taskId: string;
  taskNum?: number;
  projectId?: string;
  organizationId?: string;
  host: string;
  connections: number;
  bytes: number;
  first: number;
  last: number;
  /** Connections the relay refused (private address, limits). */
  refused?: number;
}

/** Rows kept per relay owner, newest first; older ones are dropped. */
export const RELAY_LOG_LIMIT = 500;
/** How long a row is kept. */
export const RELAY_LOG_DAYS = 30;
