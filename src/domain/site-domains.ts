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

/**
 * The site a refused fill asks to add to a login (wiki features/login-sites § Adding a site): the host of the
 * field's page, without a leading `www.` while what is left is still below its registrable domain
 * (`www.onlinebanking.natwest.com` → `onlinebanking.natwest.com`; `www.example.com` stays). `frame`: the page the
 * field's frame is in, when it is in one. Nothing is asked, as a fill refuses it outright, for a page that is not https,
 * an address, a domain many people's sites share, or a frame from another site than its page.
 */
export function siteToAdd(origin: string, page?: string): { site: string } | { refusal: string } {
  let url: URL;
  try { url = new URL(origin); } catch { return { refusal: 'the field’s page has no address' }; }
  if (url.protocol !== 'https:') return { refusal: `${url.origin === 'null' ? origin : url.origin} is not https` };
  const host = bare(url.hostname);
  const parsed = parse(host, PSL);
  if (parsed.isIp || !host.includes('.')) return { refusal: `${host} is an address, not a site` };
  const own = getDomain(host, PSL);
  if (!own || isSharedDomain(host)) return { refusal: sharedDomainError(host) ?? `${host} is not a site of its own` };
  if (page) {
    let top = '';
    try { top = bare(new URL(page).hostname); } catch { /* compared below */ }
    if (!top || getDomain(top, PSL) !== own) return { refusal: `the field is in a frame from ${host}, another site than its page${top ? ` (${top})` : ''}` };
  }
  const short = host.replace(/^www\./, '');
  return { site: short !== host && short !== own && short.endsWith(`.${own}`) ? short : host };
}

/** A site's registrable domain (`onlinebanking.natwest.com` → `natwest.com`), else the site itself (an address, a name). */
export function registrableDomain(site: string): string {
  return getDomain(bare(site), PSL) ?? bare(site);
}

/** How a site stands to a login's sites: the registrable domain it shares with one (`natwest.com`), else none. */
export function sharedRegistrableDomain(site: string, domains: readonly string[]): string | undefined {
  const own = getDomain(bare(site), PSL);
  if (!own) return undefined;
  return domains.some((domain) => !/^app:/i.test(domain) && getDomain(bare(domain), PSL) === own) ? own : undefined;
}

/** The one site a login with none is checked against in a fill: matches no page (`.invalid` is reserved, RFC 2606), so
 *  the fill is refused like one on a site the login does not list, and asks to add the field's site. */
export const NO_SITE = 'no-site.invalid';
