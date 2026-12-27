import { getDomain, parse } from 'tldts';

/**
 * Which pages a saved login may be typed into (wiki features/browser-secret-redaction § Shared domains).
 *
 * A login names its sites by domain, and tavya types it on that domain and its subdomains. Typed by hand, a domain
 * can be one that many people's sites share: a public suffix (`com`, `co.uk`) or a hosting service's (`github.io`,
 * `vercel.app`, `pages.dev`, `herokuapp.com`). A login saved for `github.io` was typed on `evil.github.io`, anyone's
 * page (#1764). So such a domain is refused when a login is saved and when it is filled, and a fill stays inside the
 * one registrable domain the login names: never across a shared suffix below it (`windows.net` does not reach
 * `x.blob.core.windows.net`, which is anyone's). Both come from the Public Suffix List, its private section included
 * (tldts, updated with the package).
 */

const PSL = { allowPrivateDomains: true } as const;

/** A domain as the matcher compares it: lower case, no `*.` and no trailing dot. */
const bare = (domain: string) => domain.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');

/** A site as people type it ("https://github.com/login", "*.example.com", "GitHub.com.") → the host it names. */
export function siteHost(input: string): string {
  const text = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try { return bare(new URL(text).hostname); } catch { return bare(text); }
  }
  return bare(text.replace(/[/?#].*$/, ''));
}

/** Whether `domain` is shared by many people's sites: exactly a public suffix, ICANN's or a hosting service's. */
export function isSharedDomain(domain: string): boolean {
  const d = bare(domain);
  if (!d) return false;
  const parsed = parse(d, PSL);
  if (parsed.isIp) return false;
  // `localhost` or a one-word intranet name is no listed suffix: nobody else's sites live under it.
  return parsed.publicSuffix === d && (parsed.isIcann === true || parsed.isPrivate === true);
}

/** Why `domain` cannot be a login's site, in the words the save form shows; undefined when it can. */
export function sharedDomainError(domain: string): string | undefined {
  const d = bare(domain);
  if (!isSharedDomain(d)) return undefined;
  return `${d} is shared by many people’s sites, so tavya would type this login on all of them. Name your own site instead (e.g. yours.${d}).`;
}

/**
 * Does `host` belong to `domain`: the domain itself or a subdomain, inside the one registrable domain it names?
 * Never for a shared domain, nor across a shared suffix under it.
 */
export function siteMatches(host: string, domain: string): boolean {
  const h = bare(host);
  const d = bare(domain);
  if (!d || !(h === d || h.endsWith(`.${d}`))) return false;
  if (isSharedDomain(d)) return false;
  const own = getDomain(d, PSL);
  // An address or `localhost`: nothing registrable to stay inside.
  return own === null || getDomain(h, PSL) === own;
}

/** What a fill of a login saved for a shared domain (before saving refused one) answers; undefined when none is. */
export function sharedSiteRefusal(label: string, domains: readonly string[]): string | undefined {
  const shared = domains.map(bare).find(isSharedDomain);
  if (!shared) return undefined;
  return `“${label}” is saved for ${shared}, which many people’s sites share, so tavya will not type it on any of them. `
    + `Ask the person to edit its sites in the vault to name their own site (e.g. yours.${shared}).`;
}
