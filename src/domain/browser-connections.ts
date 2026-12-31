/**
 * The connections of people's tavya extensions (wiki features/browser-extension
 * § Connection): when each browser connected and dropped, who ended it and why,
 * and what an agent is told while it is away. Pure: the hub and PersonBrowser
 * keep and read it (src/gateway/browser-hub.ts, src/platform/browser-connections.ts).
 *
 * Kept because a browser's connection can die silently: a VPN switched or the
 * Wi-Fi changed leaves an open socket that carries nothing (tavya #1644: an
 * hour "connected", refused as "signed out, or the browser is closed"). Ids,
 * browser names and numbers only: never an address, never a site.
 */
import { possessive } from './personal-items.js';
import { deviceMeanwhileText } from './person-devices.js';

/** Who ended a browser's connection: tavya (and why), the extension itself, or the network (no close at all). */
export type BrowserCloser = 'tavya' | 'browser' | 'network';

/** One line of a person's browser history (`person-browser:events:<user>`). */
export interface BrowserEvent {
  at: number;
  /** tavya's browser on the person's computer (`tavya relay`); absent: their own browser, through the extension. */
  kind?: 'computer';
  /** `online`: it said hello; `closed`: its socket closed. */
  event: 'online' | 'closed';
  /** The sign-in it connected with (one per browser profile: Profile → Browser & computer's rows). */
  grant: string;
  /** The extension's own id for its profile (chrome.storage of that profile). */
  device: string;
  /** "Chrome on macOS". */
  browser: string;
  version: string;
  /** online: the extension's own ID (which copy: the store's, the first listing's, the zip's), when its hello said it (copies released after 2026-12-30). */
  extension?: string;
  /** closed: the WebSocket close code. */
  code?: number;
  closer?: BrowserCloser;
  /** closed by tavya: `heartbeat`, `replaced`, `signed out`, `restarting`; by the extension: its words. */
  reason?: string;
  /** closed: seconds it was up (the last time, when `count` > 1). */
  up?: number;
  /** closed: when tavya last heard from it (a silent drop is noticed later than it happened). */
  heard?: number;
  /** closed: this connect-then-close happened this many times in a row (a flapping network), kept as one pair; `first` the first close. */
  count?: number;
  first?: number;
}

/** Events kept per person: the newest this many, none older than BROWSER_EVENTS_DAYS. */
export const BROWSER_EVENTS_LIMIT = 200;
export const BROWSER_EVENTS_DAYS = 30;

export function boundBrowserEvents(events: readonly BrowserEvent[], now: number): BrowserEvent[] {
  const cutoff = now - BROWSER_EVENTS_DAYS * 86_400_000;
  return events.filter((event) => event.at >= cutoff).sort((a, b) => a.at - b.at).slice(-BROWSER_EVENTS_LIMIT);
}

const sameBrowser = (a: BrowserEvent, b: BrowserEvent) => a.grant === b.grant && a.device === b.device && a.version === b.version;

/**
 * Append events, collapsing a repeat: a connect-then-close the same as the
 * pair before it (same browser and version, same code, closer and reason)
 * counts that pair up instead, so a flapping network costs one pair.
 */
export function addBrowserEvents(events: readonly BrowserEvent[], added: readonly BrowserEvent[], now: number): BrowserEvent[] {
  const out = [...events];
  for (const event of added) {
    const [online, closed, again] = out.slice(-3);
    if (event.event === 'closed' && online?.event === 'online' && closed?.event === 'closed' && again?.event === 'online'
      && sameBrowser(online, again) && sameBrowser(closed, event) && sameBrowser(again, event)
      && closed.code === event.code && closed.closer === event.closer && closed.reason === event.reason) {
      out.splice(-2, 2, { ...event, count: (closed.count ?? 1) + 1, first: closed.first ?? closed.at });
    } else out.push(event);
  }
  return boundBrowserEvents(out, now);
}

/** Who closed it and why, from the close the hub saw (`endedBy`: tavya's own reason). */
export function browserCloseOf(code: number, words: string, endedBy?: string): { closer: BrowserCloser; reason?: string } {
  if (endedBy) return { closer: 'tavya', reason: endedBy };
  if (code === 1006) return { closer: 'network' };
  if (code === 1001) return { closer: 'browser', reason: 'going away' };
  const clean = words.replace(/[^\w .:'’-]/g, '').slice(0, 60);
  return { closer: 'browser', ...(clean ? { reason: clean } : {}) };
}

/** The gateway's log line for a connect or a close (ids only). */
export function browserLogLine(event: BrowserEvent, userId: string): string {
  const who = `user ${userId} browser ${event.grant} profile ${event.device || '-'} (${event.browser || '?'} ${event.version || '?'})`;
  if (event.event === 'online') return `[browser] connected: ${who}${event.extension ? ` extension ${event.extension}` : ''}`;
  const by = event.closer === 'tavya' ? `tavya (${event.reason})` : event.closer === 'network'
    ? 'the connection (ended without a close: network, VPN, sleep)' : `the extension${event.reason ? ` (${event.reason})` : ''}`;
  return `[browser] closed: ${who} code ${event.code ?? '-'} by ${by}; ${Math.max(0, event.at - (event.heard ?? event.at))} ms since last heard, up ${event.up ?? 0} s`;
}

/**
 * What tavya last knew of a person's browsers, read while none is connected:
 * the newest event other than a socket its own browser replaced (that browser
 * reconnected). Usually a close; a connect when tavya stopped without
 * recording the close (it was seen then, at least).
 */
export function lastDrop(events: readonly BrowserEvent[], kind: 'extension' | 'computer' = 'extension'): BrowserEvent | undefined {
  return [...events].reverse().find((event) => (event.kind ?? 'extension') === kind && !(event.event === 'closed' && event.closer === 'tavya' && event.reason === 'replaced'));
}

/** When the person's browser was last seen working: when tavya last heard from it before it dropped. */
export const lastSeenAt = (drop: BrowserEvent): number => drop.heard ?? drop.at;

const hhmm = (at: number) => `${new Date(at).toISOString().slice(11, 16)} UTC`;
function ago(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'moments ago';
  if (minutes < 90) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/** The end of every "not connected" answer: what the agent may do meanwhile, and that it is woken. */
const MEANWHILE_ASK = deviceMeanwhileText('browser');

/**
 * What an agent hears when a person's browser is not connected (tavya #1644
 * replaced "its tavya extension is signed out, or the browser is closed",
 * which guessed, and guessed wrong): what tavya knows — when it was last seen,
 * how it went — and what usually causes it.
 */
export function browserOfflineText(args: { ownerName: string; drop?: BrowserEvent; now: number; /** In place of how to ask: the person said not now (deviceAsideText). */ aside?: string;
  /** tavya's browser on their computer (the tavya app or `tavya relay` opens it), not their own through the extension. */ kind?: 'extension' | 'computer' }): string {
  if (args.kind === 'computer') return computerBrowserOfflineText(args);
  const whose = `${possessive(args.ownerName)} browser`;
  const drop = args.drop;
  const MEANWHILE = args.aside ?? MEANWHILE_ASK;
  if (!drop) return `${whose} hasn’t connected to tavya recently: its tavya extension must be installed and signed in. ${MEANWHILE}`;
  const seen = lastSeenAt(drop);
  const since = `${whose}${drop.browser ? ` (${drop.browser})` : ''} has been offline since ${hhmm(seen)} (${ago(args.now - seen)})`;
  if (drop.closer === 'tavya' && drop.reason === 'signed out') return `${since}: its tavya extension was signed out. ${MEANWHILE}`;
  return `${since}. A network or VPN change, sleep or a closed browser usually causes this; the extension reconnects by itself. ${MEANWHILE}`;
}

/** tavya's browser on a person's computer is not connected: what tavya knows, and how the person opens it again. */
function computerBrowserOfflineText(args: { ownerName: string; drop?: BrowserEvent; now: number; aside?: string }): string {
  const whose = `${possessive(args.ownerName)} tavya browser`;
  const MEANWHILE = args.aside ?? deviceMeanwhileText('computer-browser');
  const drop = args.drop;
  if (!drop) return `${whose} (a Chrome of its own that the tavya app or their tavya relay opens on their computer: app 1.2.0, CLI 1.9.0 or later) hasn’t connected to tavya. ${MEANWHILE}`;
  const seen = lastSeenAt(drop);
  const since = `${whose}${drop.browser ? ` (${drop.browser})` : ''} has been offline since ${hhmm(seen)} (${ago(args.now - seen)})`;
  if (drop.closer === 'browser' && drop.reason === 'closed by the person') return `${since}: ${args.ownerName} closed it. ${MEANWHILE}`;
  if (drop.closer === 'tavya' && drop.reason === 'signed out') return `${since}: its sign-in to tavya ended. ${MEANWHILE}`;
  return `${since}. Sleep, a network change, or the tavya app or relay that opened it stopping usually causes this; it reconnects by itself while that runs. ${MEANWHILE}`;
}

/** The browser is back: what an agent refused while it was away hears (it is woken with it). */
export function browserBackText(args: { ownerName: string; browser?: string }): string {
  return `${possessive(args.ownerName)} browser${args.browser ? ` (${args.browser})` : ''} is connected to tavya again. Continue the work that needed it.`;
}

/** A command whose browser dropped while it ran and came back: whether it happened is unknown. */
export function browserReconnectedText(ownerName: string): string {
  return `${possessive(ownerName)} browser lost its connection while doing this and reconnected; it may or may not have happened. `
    + 'Check the page (take_snapshot) before repeating it.';
}
