/**
 * Computer use on a person's own screen (wiki features/person-computer-use): what crosses the socket between tavya
 * and the tavya app, and what agents hear. Pure.
 *
 * The permission model is #1796's (wiki features/simple-permissions): agents act freely. Turning on "Let agents use
 * this screen" in the tavya app is the person's yes for that computer; an app holding their signed-in identity (mail
 * and messages, banking, password managers) is borrowed once, through the one identity request, and a yes lends it to
 * every task acting for them until they revoke it. Three things are never done, whatever was lent: acting on tavya's
 * own windows (an agent would approve its own requests), on the system's permission and password prompts, and typing
 * into a password field (the vault's blind-use promise). Browser windows are refused too: agents use person_browser,
 * which knows the site. The app enforces these on the computer, where it sees the window under each action; tavya
 * sends it the apps that are lent (its policy).
 */
import { possessive } from './personal-items.js';

/** The socket the tavya app lends its screen on (one per signed-in account), and its subprotocol. */
export const SCREEN_SOCKET_PATH = '/ws/screen';
export const SCREEN_PROTOCOL = 'tavya-screen.v1';

/** Early access first (src/config/feature-flags.ts). */
export const PERSON_SCREEN_FLAG = 'person-screen';

/**
 * Put in the text beside every screenshot of a person's screen, so the session scrubber finds it at the end of the
 * turn (scrubPersonScreenshots) whatever the rail stores its sessions as.
 */
export { PERSON_SCREEN_MARK } from './person-screen-scrub.mjs';
import { PERSON_SCREEN_MARK } from './person-screen-scrub.mjs';

/** How the app refuses an action (its result's `code`). */
export type ScreenRefusal =
  /** tavya's own window, a system permission or password prompt, or a password field: never. */
  | 'blocked'
  /** A web browser's window: person_browser instead. */
  | 'browser'
  /** An app holding the person's identity that is not lent to agents: `app` names it, tavya asks to borrow it. */
  | 'needs_app'
  /** The person is using the mouse or keyboard: agents wait until they stop (`resume_in` seconds). */
  | 'paused'
  /** The person pressed Esc, or Stop: until they resume it. */
  | 'stopped'
  /** The screen is locked or asleep. */
  | 'locked'
  /** The screen's frame moved under the action (a window opened, closed or moved): take a screenshot first. */
  | 'changed'
  | 'bad_request';

/** An app as the tavya app names it: a stable key per OS (Mac bundle id, Linux desktop id, Windows AUMID or exe). */
export interface ScreenApp { key: string; name: string }

/** The identity request's subject for a desktop app (#1796's `site`, kind app): one per app, across the person's computers. */
export const appSite = (key: string): string => `app:${key.trim().toLowerCase()}`;

/**
 * Apps only the person may lend, never their Authorizer (CEO, 2026-12-27): the Terminal (every terminal and command
 * launcher, one key) runs as them with the keyring their session unlocked, their tavya sign-in included, so lending it
 * lends all their account can do on that computer. Decided here by the key, never by what the app says.
 */
export const PERSON_ONLY_APPS: ReadonlySet<string> = new Set(['terminal']);
export const personOnlyApp = (key: string): boolean => PERSON_ONLY_APPS.has(key.trim().toLowerCase());
/** The ask's one line on what lending the Terminal means. */
export const TERMINAL_LEND_NOTE = 'Lending Terminal lends everything your account can do on this computer, tavya included. Only you can lend it.';

/** The policy the app holds: which identity apps are lent to agents. */
export interface ScreenPolicy { lentApps: string[] }

/** The text beside an agent's screenshot (the marker is what the scrubber looks for). */
export function screenshotNote(args: { owner: string; screen: string }): string {
  return `${possessive(args.owner)} screen (${args.screen}) · ${PERSON_SCREEN_MARK}`;
}

/** What an agent hears when the app refuses, by code. */
export function refusalText(code: ScreenRefusal | string, args: { ownerName: string; app?: ScreenApp; error?: string; resumeIn?: number }): string {
  const who = args.ownerName;
  switch (code) {
    case 'blocked': return `${args.error || 'That is off limits'}: agents never act on tavya’s own windows, the system’s permission or password prompts, or password fields. `
      + 'Do it another way, or ask the person in this task.';
    case 'browser': return `That is a web browser’s window, which is hidden from you. Use person_browser for ${possessive(who)} browser (it knows each site), or your own browser.`;
    case 'paused': return `Paused: ${who} is using the computer. Wait${args.resumeIn ? ` about ${Math.ceil(args.resumeIn)} s` : ''} (desktop {action: "wait"}), then take a screenshot before acting again.`;
    case 'stopped': return `${who} stopped agents on this screen. Do not retry: carry on without it, or end your turn; you are told when they resume it.`;
    case 'locked': return `${possessive(who)} screen is locked or asleep. Pause; this task resumes when it is back.`;
    case 'changed': return 'The screen changed under that action, so it was not done. Take a screenshot and try again.';
    default: return args.error || 'The tavya app refused that.';
  }
}

// Removing screenshots of a person's screen from agents' sessions: src/domain/person-screen-scrub.mjs (plain
// JavaScript: it also runs inside cloud computers).
export { scrubPersonScreenshots, scrubJsonl, scrubTree, SCRUBBED_TEXT } from './person-screen-scrub.mjs';
