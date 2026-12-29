/**
 * Computer use on a person's own screen (wiki features/person-computer-use): what crosses the socket between tavya
 * and the tavya app, and what agents hear. Pure.
 *
 * The permission model is #1796's (wiki features/simple-permissions): agents act freely. Turning on "Let agents use
 * this screen" in the tavya app is the person's yes for that computer; an app holding their signed-in identity (mail
 * and messages, banking, password managers) is borrowed once, through the one identity request, and a yes lends it to
 * every task acting for them until they revoke it. Three things are never done, whatever was lent: acting on tavya's
 * own windows (an agent would approve its own requests), on the system's permission and password prompts, and typing
 * into a password field (the vault's blind-use promise: only tavya's fill_credential types a saved login there, the
 * value never reaching the agent, into an app the login names). Browser windows are refused too: agents use
 * person_browser, which knows the site. The app enforces these on the computer, where it sees the window under each
 * action; tavya sends it the apps that are lent (its policy).
 */
import { possessive } from './personal-items.js';
import { siteMatches } from './site-domains.js';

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

// ── Saved logins typed into desktop apps (fill_credential {screen: "person"}) ──

/** The tavya app types saved logins tavya sends (`capabilities: {credentials: 1}` in its hello) from this version. */
export const SCREEN_FILL_APP_VERSION = '1.11.0';

/**
 * How a vault field is typed on a person's screen: a secret (only into a field accessibility calls a password field)
 * unless it is the user name or a one-time code (spent within the minute; get_credential reads it without a reveal);
 * `what` names it in the app's pill and the audit row. Any other built-in field (password, key) is a secret; a field
 * of the item's own (`own`: a named field, a sign-in card's number or expiry) is secret as it says, by its own name.
 */
export function screenFillField(field: string, own?: { name: string; secret: boolean }): { secret: boolean; what: string } {
  const named = (name: string) => name.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || 'secret';
  // A field of the item's own (a named field, a sign-in card's number): secret as it says, called by its name.
  if (own) return { secret: own.secret, what: named(own.name) };
  if (field === 'username') return { secret: false, what: 'username' };
  if (field === 'totp') return { secret: false, what: 'one-time code' };
  return { secret: true, what: named(field) };
}

/** An app as the tavya app's check names the window a saved login would be typed into. */
export interface FillApp { key: string; name: string; ids?: string[] }

/**
 * Desktop apps that sign in to a site of their own, by any id the tavya app reports for them (a Mac bundle id, a Linux
 * desktop id or WM_CLASS, a Windows executable or product name; lower case): a login saved for the site is that app's
 * login too (Slack ↔ slack.com). Any other app is named in the login's sites as `app:<key>`.
 */
export const APP_SIGN_IN: ReadonlyArray<{ ids: readonly string[]; sites: readonly string[] }> = [
  { ids: ['slack', 'com.slack.slack', 'com.tinyspeck.slackmacgap'], sites: ['slack.com'] },
  { ids: ['zoom', 'zoom.us', 'us.zoom.zoom', 'us.zoom.xos', 'zoom meetings', 'zoom workplace'], sites: ['zoom.us', 'zoom.com'] },
  { ids: ['discord', 'com.discordapp.discord', 'com.hnc.discord'], sites: ['discord.com'] },
  { ids: ['teams', 'ms-teams', 'teams-for-linux', 'com.github.isakhammer.teams-for-linux', 'com.microsoft.teams', 'com.microsoft.teams2', 'microsoft teams'],
    sites: ['microsoft.com', 'microsoftonline.com', 'live.com'] },
  { ids: ['outlook', 'olk', 'com.microsoft.outlook'], sites: ['microsoft.com', 'microsoftonline.com', 'live.com', 'outlook.com'] },
  { ids: ['onedrive', 'com.microsoft.onedrive'], sites: ['microsoft.com', 'microsoftonline.com', 'live.com'] },
  { ids: ['skype', 'com.skype.client', 'com.skype.skype'], sites: ['skype.com', 'live.com'] },
  { ids: ['webex', 'cisco webex meetings', 'com.cisco.webexmeetingsapp', 'com.cisco.webex.webex', 'ciscowebexstart'], sites: ['webex.com'] },
  { ids: ['1password', 'com.1password.1password', 'com.agilebits.onepassword7'], sites: ['1password.com', '1password.eu', '1password.ca'] },
  { ids: ['bitwarden', 'com.bitwarden.desktop'], sites: ['bitwarden.com', 'bitwarden.eu'] },
  { ids: ['proton-mail', 'proton mail', 'protonmail', 'proton-pass', 'proton pass', 'me.proton.pass', 'protonvpn', 'proton vpn', 'ch.protonvpn.mac', 'proton-mail-bridge', 'protonmail-bridge', 'proton mail bridge'],
    sites: ['proton.me', 'protonmail.com'] },
  { ids: ['element', 'element-desktop', 'im.riot.riot', 'im.riot.app'], sites: ['element.io', 'matrix.org'] },
  { ids: ['mailspring', 'com.getmailspring.mailspring'], sites: ['getmailspring.com'] },
  { ids: ['dropbox', 'com.getdropbox.dropbox'], sites: ['dropbox.com'] },
  { ids: ['spotify', 'com.spotify.client'], sites: ['spotify.com'] },
  { ids: ['steam', 'steamwebhelper', 'com.valvesoftware.steam'], sites: ['steampowered.com', 'steamcommunity.com'] },
  { ids: ['epicgameslauncher', 'epic games launcher', 'com.epicgames.epicgameslauncher'], sites: ['epicgames.com'] },
  { ids: ['battle.net', 'net.battle.app'], sites: ['battle.net', 'blizzard.com'] },
  { ids: ['figma', 'figma-linux', 'com.figma.desktop', 'io.github.figma_linux.figma_linux'], sites: ['figma.com'] },
  { ids: ['notion', 'notion-app', 'notion.id', 'notion-app-enhanced'], sites: ['notion.so', 'notion.com'] },
  { ids: ['linear', 'com.linear'], sites: ['linear.app'] },
  { ids: ['todoist', 'com.todoist.mac.todoist'], sites: ['todoist.com'] },
  { ids: ['evernote', 'com.evernote.evernote'], sites: ['evernote.com'] },
  { ids: ['obsidian', 'md.obsidian', 'md.obsidian.obsidian'], sites: ['obsidian.md'] },
  { ids: ['postman', 'com.postmanlabs.mac', 'com.getpostman.postman'], sites: ['postman.com'] },
  { ids: ['github desktop', 'githubdesktop', 'com.github.githubclient', 'io.github.shiftey.desktop'], sites: ['github.com'] },
  { ids: ['docker desktop', 'com.docker.docker'], sites: ['docker.com'] },
  { ids: ['jetbrains-toolbox', 'jetbrains toolbox', 'com.jetbrains.toolbox'], sites: ['jetbrains.com'] },
  { ids: ['creative cloud', 'adobe creative cloud', 'com.adobe.acc.accmac'], sites: ['adobe.com'] },
  { ids: ['nordvpn', 'nordvpn-gui', 'com.nordvpn.macos'], sites: ['nordvpn.com', 'nordaccount.com'] },
  { ids: ['expressvpn', 'com.expressvpn.expressvpn'], sites: ['expressvpn.com'] },
];

const idOf = (value: string) => value.trim().toLowerCase().replace(/\.(desktop|exe)$/, '');
const slugOf = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Every name an app goes by here: its key, its ids and its name as a slug (`app:zoom` covers every packaging of Zoom). */
export function appNames(app: FillApp): string[] {
  return [...new Set([app.key, ...(app.ids ?? []), slugOf(app.name ?? '')].map((id) => idOf(String(id ?? ''))).filter(Boolean))];
}

/** The sites an app signs in to (APP_SIGN_IN), by any of its names. */
export function appSignInSites(app: FillApp): string[] {
  const names = new Set([...appNames(app), idOf(app.name ?? '')]);
  return [...new Set(APP_SIGN_IN.filter((entry) => entry.ids.some((id) => names.has(id))).flatMap((entry) => entry.sites))];
}

/**
 * Whether a login saved for `domains` may be typed into this app: its sites name it (`app:<key>`, any of its names),
 * or one of them is the app's own sign-in site (inside one registrable domain, either way: zoom.us ↔ us02web.zoom.us).
 * `by` says which.
 */
export function loginFitsApp(domains: readonly string[], app: FillApp): { ok: true; by: string } | { ok: false; site: string; signIn: string[] } {
  const names = appNames(app);
  const named = domains.map((domain) => domain.trim().toLowerCase()).find((domain) => domain.startsWith('app:') && names.includes(idOf(domain.slice(4))));
  if (named) return { ok: true, by: named };
  const signIn = appSignInSites(app);
  const site = domains.find((domain) => !domain.startsWith('app:') && signIn.some((own) => siteMatches(own, domain) || siteMatches(domain, own)));
  if (site) return { ok: true, by: site };
  return { ok: false, site: appSite(slugOf(app.name ?? '') || app.key), signIn };
}

/** Why a login is not typed into this app, and the one way on. */
export function wrongAppText(args: { label: string; domains: readonly string[]; app: FillApp; site: string; signIn: string[]; ownerName: string }): string {
  const sites = args.domains.length ? args.domains.join(', ') : 'none';
  return `Refused: “${args.label}” is not ${args.app.name}’s login, so nothing was typed. A saved login is typed only into an app its sites name `
    + `(${args.site})${args.signIn.length ? ` or whose own sign-in site it is saved for (${args.signIn.join(', ')})` : ''}; its sites are ${sites}. `
    + `If it is the right login, ${args.ownerName} (or whoever edits it in the vault) adds ${args.site} to its sites. Never type it some other way.`;
}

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
