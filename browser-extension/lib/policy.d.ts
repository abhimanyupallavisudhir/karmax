export interface SitesJson { movedSessions?: { domains: string[]; refused?: { reason: string; domains?: string[]; patterns?: string[] } } }
export interface LentSite { access: 'allowed' | 'blocked'; by?: string; at?: number }
export interface SitePolicy { sites?: Record<string, LentSite>; identity?: unknown; otherSites?: 'ask' | 'allow' }
export interface SiteAccess { access: 'allowed' | 'blocked' | 'ask' | 'check'; site: string; category?: 'tavya'; why?: string }
export interface SsoTarget { site: string; via: string; to: string }
type SiteOf = (host: string) => string | null | undefined;
export function approxSite(host: string): string;
export function hostOf(url: string): string;
export function siteKey(url: string, siteOf?: SiteOf): string;
export function siteAccess(policy: SitePolicy | undefined, url: string, options?: { consoleHosts?: string[]; siteOf?: SiteOf }): SiteAccess;
export function ssoTarget(url: string, siteOf?: SiteOf): SsoTarget | undefined;
export function cameFromSite(value: unknown, siteOf?: SiteOf): string | undefined;
export function signInAddress(url: string): boolean;
export function cameFromWords(from: string, signIn: boolean, to?: string): string;
export const NOT_SIGN_IN_COOKIES: RegExp;
export function signInCookies<T extends { name?: string }>(cookies: T[] | undefined): T[];
export function refusedSignIn(sites: SitesJson, host: string): string | undefined;
/** Older names of the same types. */
export type SensitiveSites = SitesJson;
export type SitePolicyRule = LentSite;
