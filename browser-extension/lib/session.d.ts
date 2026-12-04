export interface SessionCookie {
  name: string; value: string;
  /** As CDP reports it: a leading dot marks a domain cookie, none a host-only one. */
  domain: string; path: string; secure: boolean; httpOnly: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  /** Seconds since the epoch; absent for a cookie that ends with the browser. */
  expires?: number;
}
/** One IndexedDB database. Keys and values are tagged JSON, so dates, binary data, maps and sets survive the copy. */
export interface SavedDatabase {
  name: string; version: number;
  stores: Array<{ name: string; keyPath: string | string[] | null; autoIncrement: boolean;
    indexes: Array<{ name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }>;
    records: Array<[unknown, unknown]> }>;
}
export interface SavedStorage { origin: string; localStorage: Array<[string, string]>; sessionStorage?: Array<[string, string]>; indexedDB?: SavedDatabase[] }
export interface SavedSession { version: 1; capturedAt: number; cookies: SessionCookie[]; storage: SavedStorage[] }
export interface RestoreResult { cookies: number; expired: number; localStorage: boolean; sessionStorage: boolean; indexedDB: string[]; failed?: string[] }
export type CdpCall = (method: string, params?: Record<string, unknown>) => Promise<any>;

export const MAX_SESSION_BYTES: number;
export function sessionBytes(saved: SavedSession): number;
export function domainMatches(host: string, domain: string): boolean;
export function cookieBelongs(cookieDomain: string, domains: string[]): boolean;
export function originBelongs(origin: string, domains: string[]): boolean;
export function liveCookies(all: any[] | undefined, domains: string[], now?: number): SessionCookie[];
export function fromChromeCookies(all: any[] | undefined, domains: string[], now?: number): SessionCookie[];
export function sessionInPage(domains: string[], mode: 'probe' | 'read' | 'write', origin: string | null, payload: Partial<SavedStorage> | null, budget: number): Promise<any>;
export const SESSION_IN_PAGE: string;
export function storageOf(read: any): SavedStorage[];
export function fitSession(saved: SavedSession, options?: { limit?: number; weigh?: (saved: SavedSession) => number }): { saved: SavedSession; omitted: string[] };
export function sessionState(saved: SavedSession, domains: string[], now?: number): { live: SessionCookie[]; expired: number; usable: boolean };
export function inIsolatedWorld(call: CdpCall, domains: string[], mode: 'probe' | 'read' | 'write', origin?: string, payload?: Partial<SavedStorage>): Promise<any>;
export function restoreWith(call: CdpCall, domains: string[], saved: SavedSession, now?: number): Promise<RestoreResult>;
export function rejectedAfterRestore(args: { restored: SessionCookie[]; now: Array<{ name: string; value: string; domain: string; path: string }>; before: string; after: string; domains: string[] }): string | undefined;
