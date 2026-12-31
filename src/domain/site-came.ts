// Where a page held on its way to a site came from (wiki features/simple-permissions § Where it came from): a navigation
// from a site agents may use (lent, or open), held on its way to one not lent (wikipedia.org's sign-in redirecting to
// auth.wikimedia.org), asks in words that name the site it came from. Still one ask, and the same one site lent.
// The browser's `from` is page-influenced, so it is used for wording only, and only ever as a site: anything that is
// not a bare host (an address with a path or a query) is dropped, never trimmed.
import { cameFromSite, cameFromWords, signInAddress } from '../../browser-extension/lib/policy.js';

/** A site request's origin: the site its page came from, and whether a redirect took it to a sign-in page. */
export interface SiteCame { from: string; signIn?: true }

/**
 * What a browser's `needs_site` refusal says of where its held page came from (`from`, `redirect`; extension 1.10.0+),
 * for a request for `site` reached at `url`: a site key (`siteOf`: the server's registrable domain), or undefined
 * (an older browser, a value that is not a site, the site itself, or a sign-in through another site, whose ask
 * already names the account it uses).
 */
export function siteCame(result: Readonly<Record<string, unknown>>, site: string,
  siteOf?: (host: string) => string | null | undefined): SiteCame | undefined {
  if (result.reason === 'sso') return undefined;
  const from = cameFromSite(result.from, siteOf);
  if (!from || from === site) return undefined;
  const signIn = result.redirect === true && typeof result.url === 'string' && signInAddress(result.url);
  return { from, ...(signIn ? { signIn: true as const } : {}) };
}

/** The words after an ask: "wikipedia.org’s sign-in goes there." / "wikipedia.org leads there." */
export function siteCameWords(came: SiteCame | undefined): string {
  return came ? cameFromWords(came.from, came.signIn === true) : '';
}
