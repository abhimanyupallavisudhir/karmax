// Which sites agents may use in a person's browser (wiki features/browser-extension § Sites).
// One module for the extension (which enforces it on every navigation and
// command) and the server (which asks the person, and checks before it sends):
// plain JavaScript without dependencies, so the extension needs no build step.

/** A host without its port, lower-case and without a trailing dot. */
export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, ''); } catch { return ''; }
}

/** The registrable domain, approximately: the last two labels, or three under a
 * common two-letter country's second level (example.co.uk). The server uses the
 * public suffix list instead; where they differ the extension's is longer, so
 * it errs towards blocking. */
export function approxSite(host) {
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const [second, top] = labels.slice(-2);
  const n = top.length === 2 && ['co', 'com', 'org', 'net', 'gov', 'ac', 'edu', 'gob', 'go', 'or', 'ne', 'gv', 'govt', 'nic'].includes(second) ? 3 : 2;
  return labels.slice(-n).join('.');
}

const isIp = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
const covers = (entry, host) => host === entry || host.endsWith(`.${entry}`);

/** The key a rule for this URL is kept under: the registrable domain
 * (`siteOf`, the server passes the public suffix list's), else the host; an IP
 * address or `localhost` with its port, since there the port is the site. */
export function siteKey(url, siteOf = approxSite) {
  let parsed;
  try { parsed = new URL(url); } catch { return ''; }
  const host = hostOf(url);
  if (!host) return '';
  if (isIp(host) || host === 'localhost') return parsed.port ? `${host}:${parsed.port}` : host;
  return siteOf(host) || host;
}

/** The sensitive category a host is in ({category, label, entry}), from sites.json; undefined for others. */
export function sensitive(sites, host, siteOf = approxSite) {
  let best;
  for (const [category, info] of Object.entries(sites.categories)) {
    const consider = (entry) => { if (!best || entry.length > best.entry.length) best = { category, label: info.label, entry }; };
    for (const domain of info.domains ?? []) if (covers(domain, host)) consider(domain);
    for (const suffix of info.suffixes ?? []) if (host.endsWith(`.${suffix}`) || host === suffix) consider(siteOf(host) || host);
    for (const word of info.words ?? []) if (host.split('.').slice(0, -1).some((label) => label.replace(/-/g, '').includes(word))) consider(siteOf(host) || host);
  }
  return best;
}

/**
 * Whether agents may use this URL now:
 * - `allowed`; `blocked` (tavya itself, not a web page, or the person blocked
 *   it: `rule` names their rule); or `ask` (the person has not decided: the
 *   agent's call raises a card for them). A sensitive site (email, banking,
 *   sign-in…, `category`) is `ask` until the person allows that very site,
 *   whatever they chose for other sites.
 * - `rule`: the person's own rule that decided it (its site key), if any.
 *
 * `policy`: {sites: {<site>: {access: 'allowed'|'blocked'|'ask', …}}, otherSites: 'ask'|'allow'}. An `ask` key
 * (tavya's broadcast: decide() does not open it for every task here) asks there, under an allowed
 * shorter key too; an extension older than that reads it as blocked, and the server asks instead.
 * `consoleHosts`: tavya's own hosts, never usable (an agent in the console would act as the person).
 * A rule covers its site and subdomains; the longest covering rule wins. An
 * allow does not reach a sensitive entry longer than it (mail.google.com under
 * an allowed google.com asks); a block does.
 */
export function siteAccess(sites, policy, url, { consoleHosts = [], siteOf } = {}) {
  if (url === 'about:blank') return { access: 'allowed', site: '' };
  let parsed;
  try { parsed = new URL(url); } catch { return { access: 'blocked', site: '', why: 'not a web address' }; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { access: 'blocked', site: '', why: 'only web pages (http and https)' };
  const host = hostOf(url);
  const site = siteKey(url, siteOf);
  const withPort = parsed.port ? `${host}:${parsed.port}` : host;
  if (consoleHosts.some((console) => covers(console, host) || console === withPort))
    return { access: 'blocked', site, category: 'tavya', label: 'tavya', why: 'tavya itself is never open to agents' };
  let rule;
  for (const [key, value] of Object.entries(policy?.sites ?? {})) {
    const matches = key.includes(':') ? key === withPort : covers(key, host);
    if (matches && (!rule || key.length > rule.key.length)) rule = { key, value };
  }
  const risky = sensitive(sites, host, siteOf);
  const kind = risky ? { category: risky.category, label: risky.label } : {};
  if (rule && (rule.value.access !== 'allowed' || !risky || rule.key.length >= risky.entry.length))
    return { access: rule.value.access === 'allowed' ? 'allowed' : rule.value.access === 'ask' ? 'ask' : 'blocked', site: rule.key, rule: rule.key, ...kind };
  if (risky) return { access: 'ask', site: risky.entry, ...kind };
  return { access: policy?.otherSites === 'allow' ? 'allowed' : 'ask', site };
}

/** The person's rule for a site key, with defaults (approvals by the person, no downloads or uploads without asking). */
export function siteRule(policy, key) {
  const rule = policy?.sites?.[key];
  return { access: rule?.access ?? 'ask', approvals: rule?.approvals === 'avatar' ? 'avatar' : 'me', downloads: rule?.downloads === true, uploads: rule?.uploads === true };
}

/**
 * Is a sign-in to this host never given to an agent (sites.json
 * `movedSessions.refused`: Google)? Its one-line reason, else undefined. The
 * extension checks before it copies anything and the server refuses it
 * anyway (older extensions), with the same words.
 */
export function refusedSignIn(sites, host) {
  const refused = sites?.movedSessions?.refused;
  const name = String(host ?? '').toLowerCase().replace(/\.$/, '');
  if (!refused || !name) return undefined;
  const hit = (refused.domains ?? []).some((domain) => covers(domain, name))
    || (refused.patterns ?? []).some((pattern) => new RegExp(pattern).test(name));
  return hit ? String(refused.reason) : undefined;
}

/**
 * Which kind of request a consequential action (classify.js's verdict, on `site` as the
 * page's verdict named it) is: `money`, `security`, `sensitive` (sending, posting, deleting
 * or uploading on a sensitive site: email, banking, sign-in… — sites.json's categories), or
 * `ordinary`; undefined for none. Only classification: `actionAsks` decides.
 */
export function actionRow(sites, verdict, site, siteOf = approxSite) {
  if (!verdict) return undefined;
  if (verdict.kind === 'purchase') return 'money';
  // A script can do anything the person can there: judged as a security change (always asks unless their table says otherwise).
  if (verdict.kind === 'account' || verdict.kind === 'script') return 'security';
  const host = String(site ?? '').replace(/:\d+$/, '');
  return host && sensitive(sites, host, siteOf) ? 'sensitive' : 'ordinary';
}

/**
 * Does it ask the person first? (wiki features/browser-extension § Consequential actions.)
 * Money and security always do, and so does the sensitive row. An ordinary action asks only
 * when the person chose “Actions on ordinary sites: Ask first” (`policy.ordinaryActions:
 * 'ask'`; a policy that does not say, from an older tavya, asks). An upload the person
 * allowed for the site never asks.
 */
export function actionAsks(sites, policy, verdict, site, siteOf = approxSite) {
  const row = actionRow(sites, verdict, site, siteOf);
  if (!row) return false;
  if (verdict.kind === 'upload' && site && siteRule(policy, site).uploads) return false;
  if (row !== 'ordinary') return true;
  return policy?.ordinaryActions !== 'allow';
}
