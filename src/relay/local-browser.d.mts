export const BROWSER_PROTOCOL: string;
export function browserCandidates(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string): string[];
export function findBrowser(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, exists?: (file: string) => boolean): string | undefined;
export function noDisplay(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): string | undefined;
export function profileDir(configDir: string, server: string, accountId: string): string;
export function chromeArgs(profile: string, title: string): string[];
export function browserName(file: string): 'Chrome' | 'Chromium' | 'Edge';

export type LocalBrowserEvent =
  | { type: 'status'; status: 'opening' | 'online' | 'offline' | 'closed' | 'ended'; detail?: string }
  | { type: 'action'; task: { id: string; num?: number }; site: string; action: string; outcome: string; kind?: string };

export interface LocalBrowserOptions {
  server: string;
  /** Its own profile directory (profileDir). */
  profile: string;
  /** The Chrome to start (default: findBrowser()). */
  chrome?: string;
  /** Its window's title. */
  title?: string;
  /** The CLI's version, said in its hello. */
  version?: string;
  /** The account's access token; `renew` forces a fresh one. Throws `{refused: true}` when the sign-in is gone. */
  token(options: { renew?: boolean }): Promise<string>;
  onEvent?(event: LocalBrowserEvent): void;
}

export class LocalBrowser {
  constructor(options: LocalBrowserOptions);
  /** connecting → online → offline …; closed (the person closed it) or ended (signed out, stopped). */
  state?: string;
  /** "Chrome 143 on macOS", once it answered. */
  label?: string;
  log: Array<Record<string, unknown>>;
  start(): Promise<void>;
  stop(): Promise<void>;
}
