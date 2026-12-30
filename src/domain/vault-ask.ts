import { registrableDomain, sharedRegistrableDomain } from './site-domains.js';

/**
 * How a vault request names its item to a person, everywhere it is shown (the
 * Status card's Needs-you rows, For you, the Vault page, an Authorizer's
 * prompt): the Vault page's words, "Show “Wise” to the agent?" / "Use “Wise”
 * without seeing it?", never an item id (`vi_…`).
 *
 * The name rule (one rule, every sentence): a label that is a password-store
 * path (`finances/banks/wise.com/alice@example.com`, synced by the pass
 * connectors) is named by its site segment — the first segment that is a
 * hostname — else by its last segment (`finances/banks/WISE` → “WISE”). The
 * folders and the account are left to the Vault page's list, where the full
 * label shows. A plain label is used as it is. The site follows in brackets
 * when it says something the name does not (“Wise” (wise.com)).
 *
 * An item that is gone, or that the reader may not know of, is "a saved login"
 * / "a saved key" / … by its type. Pure: the server and its tests use it, and
 * web/app.js keeps the same rule (vaultItemName there; web-regressions checks
 * they agree).
 */

export interface NamedItem { label?: string; domains?: readonly string[]; type?: string }

const HOST = /^(?!-)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

/** The name a sentence calls `label` by (see the module comment). */
export function vaultItemName(label: string | undefined): string {
  const text = String(label ?? '').trim();
  if (!text.includes('/')) return text;
  const parts = text.split('/').map((part) => part.trim()).filter(Boolean);
  return parts.find((part) => !part.includes('@') && HOST.test(part)) ?? parts.at(-1) ?? text;
}

/** "a saved login", "a saved key"…: an item by its type alone (gone, or not the reader's to know). */
export function unnamedVaultItem(type?: string): string {
  const kind = String(type ?? '').toLowerCase();
  if (kind === 'login' || kind === 'passkey') return 'a saved login';
  if (kind === 'ssh-key') return 'a saved SSH key';
  if (kind === 'api-key' || kind === 'env') return 'a saved key';
  if (kind === 'session') return 'a saved session';
  if (kind === 'note') return 'a saved note';
  return 'a saved credential';
}

/** The item as a sentence names it: “Wise” (wise.com), or "a saved login" when it has no readable name. */
export function vaultItemPhrase(item: NamedItem | undefined): string {
  const name = vaultItemName(item?.label);
  if (!name || isVaultItemId(name)) return unnamedVaultItem(item?.type);
  const site = (item?.domains ?? []).find(Boolean);
  const same = site && name.toLowerCase().replace(/^www\./, '') === site.toLowerCase().replace(/^www\./, '');
  return `“${name}”${site && !same ? ` (${site})` : ''}`;
}

/** Whether `text` is an item id (`vi_…`), which no person is shown. */
export const isVaultItemId = (text: unknown): boolean => typeof text === 'string' && /^vi_[a-z0-9]+$/i.test(text.trim());

export interface VaultAskRequest { mode?: string; kind?: string; itemId?: string; name?: string; domain?: string; wants?: { label?: string };
  /** A site request (`kind: 'site'`): the site it asks to add to the item. */
  addSite?: string }

/**
 * A vault request in the Vault page's words: "Show “Wise” to the agent?",
 * "Use “Wise” without seeing it?", "“Wise” didn’t work"; one for something not
 * in the vault, "Use “Stripe key” without seeing it?" (what it asked for) or
 * "Use a sign-in for wise.com without seeing it?". `item` is the request's
 * vault item as the reader may know it (undefined: gone, or not theirs to know).
 */
export function vaultAskText(request: VaultAskRequest, item: NamedItem | undefined): string {
  const named = (text?: string) => text && !isVaultItemId(text) ? text.trim() : '';
  const wanted = request.itemId ? '' : named(request.wants?.label);
  const site = request.itemId ? '' : named(request.name) || named(request.domain);
  const what = item || request.itemId ? vaultItemPhrase(item) : wanted ? `“${wanted}”` : site ? `a sign-in for ${site}` : unnamedVaultItem();
  if (request.kind === 'reset') return `${what.charAt(0).toUpperCase()}${what.slice(1)} didn’t work`;
  if (request.kind === 'site') return siteAskText(item, request.addSite);
  return request.mode === 'reveal' ? `Show ${what} to the agent?` : `Use ${what} without seeing it?`;
}

// ── A site request: "Let agents use “NATWEST 9352” on onlinebanking.natwest.com?" (wiki features/login-sites § Adding a site)

/** The item by its name alone: its sites are said on the line under the question (`siteRequestLine`). */
function bareName(item: NamedItem | undefined): string {
  const name = vaultItemName(item?.label);
  return !name || isVaultItemId(name) ? unnamedVaultItem(item?.type) : `“${name}”`;
}

/** A site request as a question: "Let agents use “NATWEST 9352” on onlinebanking.natwest.com?" */
export function siteAskText(item: NamedItem | undefined, site: string | undefined): string {
  return `Let agents use ${bareName(item)} on ${site || 'another site'}?`;
}

/** At most this many of the item's sites on the line; the rest are counted. */
const SITES_SHOWN = 3;

/**
 * The line under a site request: the login's sites now, and whether the new one is on the same registrable domain as
 * one of them (`same`, e.g. natwest.com) or on another, which is the riskier case and says so first (⚠).
 */
export function siteRequestLine(site: string, domains: readonly string[] | undefined): string {
  const sites = (domains ?? []).filter(Boolean);
  const same = sharedRegistrableDomain(site, sites);
  if (!sites.length) return '⚠ It has no sites yet';
  const listed = sites.slice(0, SITES_SHOWN).join(', ') + (sites.length > SITES_SHOWN ? ` +${sites.length - SITES_SHOWN}` : '');
  return same ? `Same domain (${same}) as its sites: ${listed}` : `⚠ Another domain than its sites: ${listed}`;
}

/**
 * What a notification says for a site request (`TodoItemView.alertTitle`), short and site first, since a notification
 * shows one line of it: "Add onlinebanking.natwest.com to the natwest.com login?"; on another domain than the login's,
 * the riskier case, it starts with ⚠ as the Status card's line does. The login by its name when a notification may
 * show it (`shown`), else by its domain (a label with digits, `NATWEST 9352`); undefined when it has neither.
 */
export function siteAskAlertText(item: NamedItem | undefined, site: string | undefined, shown: boolean): string | undefined {
  if (!site) return undefined;
  const sites = (item?.domains ?? []).filter((domain) => domain && !/^app:/i.test(domain));
  const another = sites.length > 0 && !sharedRegistrableDomain(site, sites);
  const who = shown ? bareName(item) : sites.length ? `the ${registrableDomain(sites[0]!)} login` : undefined;
  return who ? `${another ? '⚠ ' : ''}Add ${site} to ${who}?` : undefined;
}
