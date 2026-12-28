export const BROWSER_PROTOCOL: string;
export function browserCandidates(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string): string[];
export function findBrowser(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, exists?: (file: string) => boolean): string | undefined;
export function noDisplay(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): string | undefined;
export function tavyaConfigDir(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string): string;
export function profileDir(configDir: string, server: string, accountId: string): string;
export const HELD_RECHECK_MS: number;
/** The program holding a profile: `tavya relay` (cli) or the desktop app; none known for a Chrome some older CLI opened. */
export interface ProfileHolder { app?: 'cli' | 'desktop'; pid?: number; host?: string; since?: number; closed?: boolean }
export function chromeHolds(profile: string, platform?: NodeJS.Platform): boolean;
export function profileHolder(profile: string, self?: number): ProfileHolder | undefined;
export function holdProfile(profile: string, app: 'cli' | 'desktop'): { held: ProfileHolder; release?: undefined } | { release: () => void; held?: undefined };
export function holderName(holder: ProfileHolder | undefined): string;
/** The title Show tab raises and names tavya's window by: its own when titled, else its active page's (none: undefined). */
export function windowTitle(options: { titled?: boolean; title?: string; pageTitle?: string }): string | undefined;
export function chromeArgs(profile: string): string[];
export function windowArgs(profile: string, title: string): string[];
export function browserName(file: string): 'Chrome' | 'Chromium' | 'Edge';

export type LocalBrowserEvent =
  | { type: 'status'; status: 'opening' | 'online' | 'offline' | 'closed' | 'ended' | 'elsewhere' | 'unavailable'; detail?: string }
  | { type: 'action'; task: { id: string; num?: number }; site: string; action: string; outcome: string; kind?: string }
  /** A large upload arriving on this computer (transfers.mjs). */
  | { type: 'transfer'; name: string; state: 'queued' | 'receiving' | 'ready' | 'failed'; received: number; size: number; error?: string };

export interface LocalBrowserOptions {
  server: string;
  /** Its own profile directory (profileDir). */
  profile: string;
  /** The Chrome to start (default: findBrowser()). */
  chrome?: string;
  /** Its window's title. */
  title?: string;
  /** Where large uploads are received (default: beside the profile, `<profile>-uploads`). */
  uploads?: string;
  /** The program's version, said in its hello. */
  version?: string;
  /** Which program runs it (the profile's holder file says so to the other one). Default cli. */
  app?: 'cli' | 'desktop';
  /** What its `closed` status says (default: the CLI's words). */
  closedText?: string;
  /** The account's access token; `renew` forces a fresh one. Throws `{refused: true}` when the sign-in is gone. */
  token(options: { renew?: boolean }): Promise<string>;
  onEvent?(event: LocalBrowserEvent): void;
  /** How Show tab tries to bring the window forward (default raiseWindow of raise-window.mjs). */
  raise?(options: { title: string; pid?: number }): Promise<{ raised: boolean; how?: string }>;
}

export class LocalBrowser {
  constructor(options: LocalBrowserOptions);
  /** opening → online → offline …; closed (the person closed it) or ended (signed out, stopped); elsewhere (another program holds it). */
  state?: string;
  /** "Chrome 143 on macOS", once it answered. */
  label?: string;
  /** Its window came from Chrome's own launch (windowArgs: titled, no startup bar); false: CDP opened one, untitled. */
  titled?: boolean;
  log: Array<Record<string, unknown>>;
  /** Another program's, while `elsewhere`. */
  holder?: ProfileHolder;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** A large upload is arriving, or a page may still be sending one it was given within the hour. */
  busy(): boolean;
  /** The computer woke or its network came back: reconnect now if the connection is gone. */
  nudge(): void;
}
