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
export function chooseRelay(args: { person?: string; candidates: RelayCandidate[]; grantedOwner?: string; disabled?: boolean;
  /** The owner whose computer this task's browsing already went through: it stays theirs, online or not, while it may
   *  (a session never moves to another person's computer; only an approval the agent asked for does that). */
  boundOwner?: string }): RelayChoice {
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
  const bound = args.boundOwner && args.boundOwner !== person ? usable.find((candidate) => candidate.owner === args.boundOwner) : undefined;
  if (bound && sharingAllows(bound.sharing, bound.owner, person, 'use')) return { owner: bound.owner, via: 'always-for', others: [] };
  if (args.boundOwner === person && own && ownAllowed) return { owner: person, via: 'own', others: own.online ? [] : others };
  if (own && ownAllowed && own.online) return { owner: person, via: 'own', others: [] };
  const always = usable.find((candidate) => candidate.owner !== person && candidate.online && sharingAllows(candidate.sharing, candidate.owner, person, 'use'));
  if (always) return { owner: always.owner, via: 'always-for', others: [] };
  if (own && ownAllowed) return { owner: person, via: 'own', others };
  if (own) return { refusal: 'not-allowed', owner: person, others };
  return { refusal: 'none', others };
}

/** How a turn-on ask works, for agents: so none asks "reply 'on'" in prose again (#1456). */
export const RELAY_ASK_RESUMES = 'they get a step to turn it on that ticks itself and resumes this task when it is online, so end your turn after asking; never ask for it in a message.';

/** What the task's computer (and through it, the agent) is told. Names are
 * display names; `ownTask` says whether the relay is the task's person's. */
export function relayStatusText(args: { state: RelayState; ownerName?: string; ownTask?: boolean; label?: string;
  personName?: string; organization?: string }): string {
  const whose = args.ownTask || !args.ownerName ? 'the person’s' : possessive(args.ownerName);
  switch (args.state) {
    case 'online': return `Browsing can go through ${whose} computer${args.label ? ` (“${args.label}”)` : ''}.`;
    case 'offline': return `${args.ownTask || !args.ownerName ? 'The person’s' : possessive(args.ownerName)} relay is offline. `
      + `If you need it, ask with use_person_computer {site, ask: "person"}: ${RELAY_ASK_RESUMES}`;
    case 'disabled': return `${args.organization ?? 'This organization'} turned off browsing through people’s computers.`;
    case 'not-allowed': return `${args.ownerName ?? 'The person'} set their relay to ask before their tasks use it; ask them with use_person_computer {site, ask: "person"}.`;
    case 'nobody': return 'This task acts for nobody, so no one’s computer carries its browsing.';
    case 'none': default:
      return `${args.personName ? `${args.personName} has` : 'The person has'} no relay online. If you need it, ask with use_person_computer {site, ask: "person"}: ${RELAY_ASK_RESUMES}`;
  }
}

// ── one person's several computers (standby relays) ──

/** One of a person's connected relays, as the choice between them reads it. */
export interface RelayComputer {
  /** The relay process's own id (stable across its reconnects). */
  id: string;
  /** Installed as a service (`tavya relay --install`): an always-on machine. */
  service: boolean;
  /** The address tavya sees it from: the public IP sites see. */
  ip: string;
  /** When it came online. */
  since: number;
  label?: string;
}

/**
 * Whether two addresses tavya sees relays from are one network, as sites see
 * it: IPv4 exactly (an IPv4-mapped IPv6 address as its plain form), IPv6 by
 * its /64. Machines on one home network share the /64 while their privacy
 * addresses differ and rotate daily. An address it cannot read compares as it is.
 */
export function sameNetwork(a: string, b: string): boolean {
  return networkOf(a) === networkOf(b);
}

function networkOf(address: string): string {
  const text = address.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (isIpv4(text)) return text;
  const groups = ipv6Groups(text);
  if (!groups) return address;
  // ::ffff:a.b.c.d (IPv4-mapped): the IPv4 address itself.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff)
    return [groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join('.');
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

function isIpv4(text: string): boolean {
  const parts = text.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** An IPv6 address's eight 16-bit groups, or undefined. */
function ipv6Groups(address: string): number[] | undefined {
  let text = address;
  // A dotted IPv4 tail (::ffff:198.51.100.7) is the last two groups.
  const tail = text.slice(text.lastIndexOf(':') + 1);
  if (tail.includes('.')) {
    if (!isIpv4(tail)) return undefined;
    const [a, b, c, d] = tail.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, text.length - tail.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parse = (part: string) => (part ? part.split(':') : []).map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const [head, back] = [parse(halves[0]!), halves.length === 2 ? parse(halves[1]!) : []];
  const missing = 8 - head.length - back.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => 0), ...back];
  return groups.some((g) => Number.isNaN(g)) ? undefined : groups;
}

/** Which computer a task's browsing went through last: it stays there while that computer is online. */
export interface RelayBinding { owner: string; relay: string; ip: string; label?: string; at: number; used: number }

/**
 * Which of a person's online computers carries a task's browsing (wiki
 * features/browsing-relay § Several computers):
 * 1. sticky: the one it already uses, while it is online — a switch changes
 *    the address sites see, so a computer coming back never takes a session over;
 * 2. that one gone: another on the same network (sameNetwork), if any (sites see no change);
 * 3. else (and for a new session) the most recently online, except that an
 *    installed one wins over an interactive one on the same network.
 */
export function pickComputer(online: readonly RelayComputer[], bound?: Pick<RelayBinding, 'relay' | 'ip'>): RelayComputer | undefined {
  if (!online.length) return undefined;
  if (bound) {
    const same = online.find((computer) => computer.id === bound.relay);
    if (same) return same;
    const sameIp = online.filter((computer) => sameNetwork(computer.ip, bound.ip));
    if (sameIp.length) return preferred(sameIp);
  }
  return preferred(online);
}

function preferred(list: readonly RelayComputer[]): RelayComputer {
  const newest = (items: readonly RelayComputer[]) => items.reduce((a, b) => (b.since > a.since ? b : a));
  const latest = newest(list);
  const installed = list.filter((computer) => computer.service && sameNetwork(computer.ip, latest.ip));
  return installed.length ? newest(installed) : latest;
}

/**
 * What a relay's sign-in is, re-read every 30 s: the sign-in it connected with
 * (an app grant, a console session), never the one-hour access token it
 * presented. Only a definite answer ends it; a re-check that fails or times
 * out keeps the relay (wiki features/browsing-relay § Sign-in).
 */
export type RelaySignInState = 'live' | RelaySignInEnd;
/** `revoked`: the app grant is gone (revoked, `tavya logout`, signed out elsewhere, idle expiry); `signed-out`: the console session ended. */
export type RelaySignInEnd = 'revoked' | 'signed-out' | 'account-closed';

const SIGN_IN_ENDED: Record<RelaySignInEnd, string> = {
  revoked: 'Stopped: this computer’s sign-in to tavya was revoked or signed out elsewhere.',
  'signed-out': 'Stopped: this sign-in to tavya was signed out, here or elsewhere.',
  'account-closed': 'Stopped: your tavya account was closed.',
};

/** What the relay is told (and shows) when its sign-in ends: why, never a generic line. */
export const relaySignInEndedText = (end: RelaySignInEnd): string => SIGN_IN_ENDED[end] ?? SIGN_IN_ENDED.revoked;

/** Why a relay went away, as the hub saw it close. */
export type RelayDropCause = 'unreachable' | 'stopped' | 'signed-out' | 'turned-off';

const DROP_CAUSE: Record<RelayDropCause, string> = {
  unreachable: 'it stopped answering, so their computer may be asleep (a closed laptop lid) or off the network',
  stopped: 'they turned it off',
  'signed-out': 'its sign-in to tavya ended',
  'turned-off': 'it was turned off from tavya',
};

const whoseComputer = (ownerName: string | undefined, label?: string) =>
  `${ownerName ? possessive(ownerName) : 'The person’s'} computer${label ? ` (“${label}”)` : ''}`;

/** What an agent using (or waiting on) a relay hears when it drops and nothing of theirs takes over. */
export function relayDropText(args: { ownerName?: string; label?: string; cause: RelayDropCause; at: number }): string {
  const when = new Date(args.at).toISOString().slice(11, 16);
  return `${whoseComputer(args.ownerName, args.label)} went offline at ${when} UTC: ${DROP_CAUSE[args.cause]}. `
    + 'Browsing goes through this task’s own connection meanwhile. If you need theirs, ask with the browser tool use_person_computer '
    + '{site, ask: "person"}: they get a "Turn on browsing through your computer" step that ticks itself and resumes this task when it is back.';
}

const MOVED = 'Its public IP address changed, so sites may treat the session as moved: re-check sign-ins before acting.';

/** A session's browsing moved to another of the same person's computers (its computer dropped). */
export function relaySwitchText(args: { ownerName?: string; from?: string; to?: string; ipChanged: boolean }): string {
  return `${whoseComputer(args.ownerName, args.from)} went offline; browsing now goes through ${args.to ? `“${args.to}”` : 'another of their computers'}`
    + `${args.ipChanged ? `. ${MOVED}` : ', on the same network.'}`;
}

/** The same computer reconnected from another network (a VPN switched, Wi-Fi changed) within the grace: nobody heard of a drop. */
export function relayNetworkChangedText(args: { ownerName?: string; label?: string }): string {
  return `${whoseComputer(args.ownerName, args.label)} reconnected from another network. ${MOVED}`;
}

/** The relay is back: what an agent that was told of its drop, or waits on it, hears. */
export function relayBackText(args: { ownerName?: string; label?: string; ipChanged: boolean; waited: boolean }): string {
  return `${whoseComputer(args.ownerName, args.label)} is online again: browsing through it works now.`
    + `${args.ipChanged ? ` ${MOVED}` : ''}${args.waited ? ' Continue the work that needed it.' : ''}`;
}

/** The "Needs you" step's title: the reader is the relay's owner ("your"), or
 * someone else's computer is named. The owner's own step names the account it
 * means, since a relay serves only the account it is signed in as: someone with
 * two accounts turned on the other one's (pramana#292). */
export function relayOnlineTitle(owner: { name?: string; yours?: boolean } = {}): string {
  if (owner.name && !owner.yours) return `Turn on browsing through ${possessive(owner.name)} computer`;
  return `Turn on browsing through your computer${owner.name ? ` (as ${owner.name})` : ''}`;
}

/** The person's step for a relay that is offline (the "Needs you" item's body). */
export const RELAY_TURN_ON_HOW = 'Turn on **Route agents’ browsing through this computer** in the tavya app, or run `tavya relay`. '
  + 'Laptops sleep with the lid shut: to keep one on, run `tavya relay --install` on an always-on machine.';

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
