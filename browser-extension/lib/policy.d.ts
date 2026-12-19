export interface SiteCategoryInfo { label: string; domains?: string[]; suffixes?: string[]; words?: string[] }
export interface SensitiveSites { categories: Record<string, SiteCategoryInfo>; movedSessions?: { domains: string[]; categories: string[]; refused?: { reason: string; domains?: string[]; patterns?: string[] } } }
export interface SitePolicyRule { access: 'allowed' | 'blocked' | 'ask'; approvals?: 'me' | 'avatar'; downloads?: boolean; uploads?: boolean; by?: string; at?: number }
export interface SitePolicy { sites?: Record<string, SitePolicyRule>; otherSites?: 'ask' | 'allow'; ordinaryActions?: 'ask' | 'allow' }
export interface SiteAccess { access: 'allowed' | 'blocked' | 'ask'; site: string; rule?: string; category?: string; label?: string; why?: string }
export function approxSite(host: string): string;
export function hostOf(url: string): string;
export function siteKey(url: string, siteOf?: (host: string) => string | null | undefined): string;
export function sensitive(sites: SensitiveSites, host: string, siteOf?: (host: string) => string | null | undefined):
  { category: string; label: string; entry: string } | undefined;
export function siteAccess(sites: SensitiveSites, policy: SitePolicy | undefined, url: string,
  options?: { consoleHosts?: string[]; siteOf?: (host: string) => string | null | undefined }): SiteAccess;
export function siteRule(policy: SitePolicy | undefined, key: string): { access: 'allowed' | 'blocked' | 'ask'; approvals: 'me' | 'avatar'; downloads: boolean; uploads: boolean };
export function refusedSignIn(sites: SensitiveSites, host: string): string | undefined;
export function actionRow(sites: SensitiveSites, verdict: { kind: string } | undefined, site: string,
  siteOf?: (host: string) => string | null | undefined): 'money' | 'security' | 'sensitive' | 'ordinary' | undefined;
export function actionAsks(sites: SensitiveSites, policy: SitePolicy | undefined, verdict: { kind: string } | undefined, site: string,
  siteOf?: (host: string) => string | null | undefined): boolean;
