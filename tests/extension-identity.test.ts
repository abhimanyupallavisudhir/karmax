// Agents act freely in a person's browser; only borrowing their identity asks (wiki features/browser-extension § Sites).
// lib/policy.js (siteAccess, ssoTarget, signInCookies) and lib/commands.js with a fake host: a site the browser holds
// sign-in data for, or a single sign-on into a site not yet lent, is `needs_site`; anything else goes, and no command
// ever asks for an action's approval. tavya's own browser on a person's computer (the relay) never asks.
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import * as policy from '../browser-extension/lib/policy.js';
import { NOT_SIGN_IN_COOKIES, siteAccess, signInCookies, siteKey, ssoTarget } from '../browser-extension/lib/policy.js';
// @ts-expect-error plain ES module of the extension, no types
import { agentCommands } from '../browser-extension/lib/commands.js';
import { PERSON_BROWSER_ACTIONS, PERSON_BROWSER_SERVER_ACTIONS } from '../src/domain/person-browser-tool.js';

const TAVYA = { consoleHosts: ['tavya.io', 'localhost:8787'] };
const authorize = (idp: string, redirect: string, extra: Record<string, string> = {}) =>
  `${idp}?${new URLSearchParams({ client_id: 'abc', redirect_uri: redirect, response_type: 'code', scope: 'openid email', ...extra })}`;
const samlUrl = (idp: string, xml: string, { level = 6, relay }: { level?: number; relay?: string } = {}) =>
  `${idp}?${new URLSearchParams({ SAMLRequest: zlib.deflateRawSync(Buffer.from(xml), { level }).toString('base64'), ...(relay ? { RelayState: relay } : {}) })}`;
const authnRequest = (acs: string, padding = '') =>
  `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_1" Version="2.0" `
  + `AssertionConsumerServiceURL="${acs}" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">`
  + `<saml:Issuer>urn:example:sp</saml:Issuer>${padding}</samlp:AuthnRequest>`;

describe('lib/policy.js', () => {
  it('has the smaller API only: no sensitive categories, site rules or action rows', () => {
    expect(Object.keys(policy).sort()).toEqual(['NOT_SIGN_IN_COOKIES', 'approxSite', 'cameFromSite', 'cameFromWords', 'hostOf', 'refusedSignIn',
      'signInAddress', 'signInCookies', 'siteAccess', 'siteKey', 'ssoTarget']);
  });

  it('where a held page came from (#1887): a bare site only, never an address; a sign-in page by its address; the words', () => {
    expect(policy.cameFromSite('wikipedia.org')).toBe('wikipedia.org');
    expect(policy.cameFromSite(' EN.Wikipedia.ORG ')).toBe('wikipedia.org');
    expect(policy.cameFromSite('localhost:8787')).toBe('localhost:8787');
    for (const value of ['wikipedia.org/wiki/Secret', 'https://wikipedia.org', 'wikipedia.org?q=1', 'wikipedia.org#x', 'ada:pw@wikipedia.org',
      'wiki pedia.org', '', '.', 'a..b', 42, undefined, null, {}, 'x'.repeat(254)]) expect(policy.cameFromSite(value), String(value)).toBeUndefined();
    for (const url of ['https://auth.wikimedia.org/enwiki/wiki/Special:UserLogin?returnto=Main_Page', 'https://login.microsoftonline.com/common',
      'https://accounts.google.com/v3/signin/identifier', 'https://github.com/login', 'https://example.com/oauth2/authorize?x=1',
      'https://example.com/users/sign_in', 'https://example.com/account/log-in'])
      expect(policy.signInAddress(url), url).toBe(true);
    for (const url of ['https://wikimedia.org/', 'https://example.com/authors/ada', 'https://example.com/blog/login-tips-2026', 'https://www.example.com/',
      'https://example.com/?next=/login', 'https://example.com/w/index.php?title=Special:UserLogin', 'not a url'])
      expect(policy.signInAddress(url), url).toBe(false);
    // Only the address's first host label and its path count, never its query.
    expect(policy.cameFromWords('wikipedia.org', true)).toBe('wikipedia.org’s sign-in goes there.');
    expect(policy.cameFromWords('wikipedia.org', false)).toBe('wikipedia.org leads there.');
    expect(policy.cameFromWords('wikipedia.org', true, 'wikimedia.org')).toBe('wikipedia.org’s sign-in goes through wikimedia.org.');
    expect(policy.cameFromWords('wikipedia.org', false, 'wikimedia.org')).toBe('wikipedia.org leads to wikimedia.org.');
  });

  it('siteAccess: about:blank and web pages; never tavya; a lent key allows, a blocked one blocks; identity checks; an old policy asks', () => {
    expect(siteAccess(undefined, 'about:blank')).toEqual({ access: 'allowed', site: '' });
    expect(siteAccess({ otherSites: 'allow' }, 'file:///etc/passwd')).toMatchObject({ access: 'blocked' });
    expect(siteAccess({ otherSites: 'allow' }, 'not a url')).toMatchObject({ access: 'blocked' });
    // tavya's own hosts, their subdomains, and a host:port, even where lent.
    for (const url of ['https://tavya.io/', 'https://app.tavya.io/x', 'http://localhost:8787/tasks'])
      expect(siteAccess({ sites: { 'tavya.io': { access: 'allowed' } }, otherSites: 'allow' }, url, TAVYA), url).toMatchObject({ access: 'blocked', category: 'tavya' });
    expect(siteAccess({ otherSites: 'allow' }, 'http://localhost:3000/', TAVYA)).toEqual({ access: 'allowed', site: 'localhost:3000' });

    const lent = { identity: 1, sites: { 'example.com': { access: 'allowed' as const }, 'admin.example.com': { access: 'blocked' as const }, 'localhost:3000': { access: 'allowed' as const } } };
    expect(siteAccess(lent, 'https://www.example.com/a', TAVYA)).toEqual({ access: 'allowed', site: 'example.com' });
    expect(siteAccess(lent, 'https://x.admin.example.com/', TAVYA)).toMatchObject({ access: 'blocked', site: 'admin.example.com' });
    expect(siteAccess(lent, 'http://localhost:3000/app', TAVYA)).toEqual({ access: 'allowed', site: 'localhost:3000' });
    // host:port keys match that address only.
    expect(siteAccess(lent, 'http://localhost:3001/', TAVYA)).toEqual({ access: 'check', site: 'localhost:3001' });
    expect(siteAccess(lent, 'https://mail.google.com/mail', TAVYA)).toEqual({ access: 'check', site: 'google.com' });
    expect(siteAccess(lent, 'https://shop.example.co.uk/', TAVYA)).toEqual({ access: 'check', site: 'example.co.uk' });
    // A key that is neither lent nor blocked (an old `ask`) decides nothing.
    expect(siteAccess({ identity: 1, sites: { 'google.com': { access: 'ask' as any } } }, 'https://google.com/')).toEqual({ access: 'check', site: 'google.com' });
    expect(siteAccess({ otherSites: 'allow' }, 'https://bank.example/')).toEqual({ access: 'allowed', site: 'bank.example' });
    expect(siteAccess({ sites: {} }, 'https://bank.example/')).toEqual({ access: 'ask', site: 'bank.example' });
    expect(siteAccess({ sites: {}, otherSites: 'ask' }, 'https://bank.example/')).toEqual({ access: 'ask', site: 'bank.example' });
  });

  it('ssoTarget: Google, GitHub, Microsoft, Apple and Facebook authorize requests name the site signed in to', () => {
    expect(ssoTarget(authorize('https://accounts.google.com/o/oauth2/v2/auth', 'https://app.example.com/auth/callback')))
      .toMatchObject({ site: 'example.com', via: 'google.com' });
    // GitHub needs no response_type, nor a scope: its authorize path says it.
    expect(ssoTarget(`https://github.com/login/oauth/authorize?client_id=Iv1.abc&redirect_uri=${encodeURIComponent('https://ci.example.org/oauth')}&state=x`))
      .toMatchObject({ site: 'example.org', via: 'github.com' });
    expect(ssoTarget(authorize('https://login.microsoftonline.com/common/oauth2/v2.0/authorize', 'https://portal.contoso.co.uk/signin-oidc', { response_mode: 'form_post' })))
      .toMatchObject({ site: 'contoso.co.uk', via: 'microsoftonline.com' });
    expect(ssoTarget(authorize('https://appleid.apple.com/auth/authorize', 'https://www.example.net/apple')))?.toMatchObject({ site: 'example.net', via: 'apple.com' });
    expect(ssoTarget(`https://www.facebook.com/v19.0/dialog/oauth?client_id=1&redirect_uri=${encodeURIComponent('https://example.io/fb')}&scope=email`))
      .toMatchObject({ site: 'example.io', via: 'facebook.com' });
    // Google's popup forms: the page's origin.
    expect(ssoTarget(authorize('https://accounts.google.com/o/oauth2/auth', 'storagerelay://https/app.example.com?id=auth123')))
      .toMatchObject({ site: 'example.com', via: 'google.com' });
    // A sign-in page carrying the request on.
    const carried = authorize('https://accounts.google.com/o/oauth2/v2/auth', 'https://app.example.com/cb');
    expect(ssoTarget(`https://accounts.google.com/v3/signin/identifier?${new URLSearchParams({ continue: carried, flowName: 'GeneralOAuthFlow' })}`))
      .toMatchObject({ site: 'example.com', via: 'google.com' });
    expect(ssoTarget(`https://github.com/login?${new URLSearchParams({ return_to: `/login/oauth/authorize?client_id=1&redirect_uri=${encodeURIComponent('https://example.dev/cb')}` })}`))
      .toMatchObject({ site: 'example.dev', via: 'github.com' });
  });

  it('ssoTarget: nothing for a first-party sign-in, an app redirect or an ordinary page', () => {
    expect(ssoTarget(authorize('https://accounts.google.com/o/oauth2/v2/auth', 'https://mail.google.com/mail/'))).toBeUndefined();
    expect(ssoTarget(authorize('https://github.com/login/oauth/authorize', 'https://gist.github.com/auth'))).toBeUndefined();
    expect(ssoTarget(authorize('https://accounts.google.com/o/oauth2/v2/auth', 'com.example.app:/oauth2redirect'))).toBeUndefined();
    expect(ssoTarget('https://www.example.com/search?q=client_id&redirect_uri=x')).toBeUndefined();
    expect(ssoTarget('https://shop.example.com/?client_id=1')).toBeUndefined();
    expect(ssoTarget('about:blank')).toBeUndefined();
  });

  it('ssoTarget: a SAML request names its AssertionConsumerServiceURL (any deflate block type), else an http(s) RelayState', () => {
    const idp = 'https://example.okta.com/app/sso/saml';
    // Fixed Huffman (short), dynamic Huffman (long and varied) and stored (level 0) blocks.
    expect(ssoTarget(samlUrl(idp, authnRequest('https://sp.example.org/saml/acs')))).toMatchObject({ site: 'example.org', via: 'okta.com' });
    const padding = Array.from({ length: 400 }, (_, i) => `<!-- ${i.toString(36)} ${(i * 7919).toString(16)} -->`).join('');
    expect(ssoTarget(samlUrl(idp, authnRequest('https://sp.example.org/saml/acs?a=1&amp;b=2', padding)))).toMatchObject({ site: 'example.org', via: 'okta.com' });
    expect(ssoTarget(samlUrl(idp, authnRequest('https://hr.example-corp.com/acs'), { level: 0 }))).toMatchObject({ site: 'example-corp.com', via: 'okta.com' });
    // Undecodable: the RelayState if it is a web address, else nothing.
    expect(ssoTarget(`${idp}?SAMLRequest=%21%21notbase64&RelayState=${encodeURIComponent('https://wiki.example.com/start')}`)).toMatchObject({ site: 'example.com', via: 'okta.com' });
    expect(ssoTarget(`${idp}?SAMLRequest=AAAA&RelayState=token123`)).toBeUndefined();
    // Into the IdP's own site: first party.
    expect(ssoTarget(samlUrl(idp, authnRequest('https://admin.okta.com/acs')))).toBeUndefined();
  });

  it('signInCookies: analytics, consent, bot checks and Google’s preferences do not count; anything else does', () => {
    const noise = ['_ga', '_ga_ABC123', '_gid', '_gat', '_gat_UA-1', '_gcl_au', '_fbp', '_fbc', '__utma', '__utmz', '_hjSessionUser_1', 'ajs_anonymous_id',
      '_uetsid', '_uetvid', 'OptanonConsent', 'OptanonAlertBoxClosed', 'CookieConsent', 'cookieconsent_status', 'euconsent-v2', '__cf_bm', '_cfuvid',
      'cf_clearance', 'NID', 'AEC', 'SOCS', 'CONSENT'];
    const signIn = ['SID', '__Secure-1PSID', 'session', 'user_session', 'logged_in', '_gh_sess', 'JSESSIONID', 'auth_token', 'li_at', 'ga', 'my_ga'];
    for (const name of noise) expect(NOT_SIGN_IN_COOKIES.test(name), name).toBe(true);
    expect(signInCookies([...noise, ...signIn].map((name) => ({ name, value: 'v' }))).map((c) => c.name)).toEqual(signIn);
    expect(signInCookies(undefined)).toEqual([]);
  });
});

// ── commands.js with a fake host ─────────────────────────────────────────────
const LENT = { access: 'allowed' as const };
const GOOGLE_SSO = authorize('https://accounts.google.com/o/oauth2/v2/auth', 'https://app.example.com/auth/callback');

interface Page { url: string; history: string[] }
/** A browser with tabs that load (every main-frame navigation paused for commands.js, as Fetch does) and nothing else. */
function fakeBrowser(options: { policy: Record<string, any>; signedInto?: string[]; relay?: boolean; signedIn?: (url: string) => Promise<boolean>;
  openForPerson?: (url: string) => Promise<void> }) {
  const settings = { policy: options.policy, consoleHosts: ['tavya.io'], server: 'https://tavya.io' };
  const pages = new Map<number, Page>();
  const owner = new Map<number, { taskId: string; pageId: number }>();
  const state = new Map<number, any>();
  const paused = new Map<string, (go: boolean) => void>();
  const requested = new Map<string, string>();
  /** Tabs showing tavya's held page: its address and HTML. */
  const held = new Map<number, { url: string; body: string }>();
  const looked: string[] = [];
  const log: any[] = [];
  /** What each node is (DESCRIBE's answer) and where a click on it goes. */
  const described = new Map<number, Record<string, unknown>>();
  const clickTo = new Map<number, string>();
  let tabs = 0, requests = 0;
  let commands: any;
  const navigate = async (tabId: number, url: string, redirectedFrom?: string) => {
    const requestId = String(++requests);
    const go = await new Promise<boolean>((resolve) => {
      paused.set(requestId, resolve);
      requested.set(requestId, url);
      held.delete(tabId);
      // As Chrome names it: a redirect hop names the request that caused it (`redirectedRequestId`).
      commands.onEvent(tabId, 'Fetch.requestPaused', { requestId, frameId: 'main', request: { url, method: 'GET' },
        ...(redirectedFrom ? { redirectedRequestId: redirectedFrom } : {}) });
    });
    // A redirect (Wikipedia's sign-in to auth.wikimedia.org): the next request, paused in turn.
    if (go && redirects.has(url) && !held.has(tabId)) return navigate(tabId, redirects.get(url)!, requestId);
    if (go) { const page = pages.get(tabId)!; page.url = url; page.history.push(url); }
  };
  const redirects = new Map<string, string>();
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const cdp = {
    tabs: state,
    state(tabId: number) {
      let entry = state.get(tabId);
      if (!entry) state.set(tabId, entry = { attached: true, mainFrameId: 'main', uids: new Map(), children: new Map(), console: [], notes: [], loading: false, waiters: [], openWaiters: [], choosers: [], dialog: undefined, downloads: [], capturing: 0 });
      return entry;
    },
    async location(tabId: number) {
      const page = pages.get(tabId)!;
      return { url: page.url, title: '', history: { currentIndex: page.history.length - 1, entries: page.history.map((url, id) => ({ id, url })) } };
    },
    async send(tabId: number, method: string, params: any = {}) {
      if (method === 'Page.navigate') await navigate(tabId, params.url);
      else if (method === 'Page.reload') await navigate(tabId, pages.get(tabId)!.url);
      else if (method === 'Page.navigateToHistoryEntry') await navigate(tabId, pages.get(tabId)!.history[params.entryId]!);
      else if (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest' || method === 'Fetch.fulfillRequest') {
        // tavya's held page in its place: the tab is at that address, showing tavya's page (`held`), not the site.
        if (method === 'Fetch.fulfillRequest') held.set(tabId, { url: requested.get(params.requestId)!, body: Buffer.from(params.body, 'base64').toString('utf8') });
        paused.get(params.requestId)?.(method !== 'Fetch.failRequest');
        paused.delete(params.requestId);
      }
      return {};
    },
    async settle() { await flush(); },
    async callOn(_tabId: number, node: number) { return described.get(node) ?? { tag: 'button', label: 'Go' }; },
    async shown(_tabId: number, text: string) { return text; },
    DESCRIBE() {},
    async attach(tabId: number) { return cdp.state(tabId); },
    async snapshot(tabId: number) { for (const node of described.keys()) cdp.state(tabId).uids.set(String(node), node); return 'snapshot'; },
    async click(tabId: number, node: number) { const to = clickTo.get(node); if (to) await navigate(tabId, to); },
    // What followed a click (driver.js § What followed a click): here, the navigation it started.
    async watch(tabId: number) { return { from: pages.get(tabId)!.url }; },
    async followed(tabId: number, watching: { from: string }) { const url = pages.get(tabId)?.url; return { reached: true, after: url && url !== watching.from ? { navigated: url } : {} }; },
    async fill() {},
    async writeSecret(tabId: number) { return { origin: new URL(pages.get(tabId)!.url).origin }; },
    async remember() {},
    async press() {},
    parseKey: (key: string) => ({ key, modifiers: [] }),
    async screenshot() { return 'png'; },
    async texts() { return ['Order placed']; },
    async activeNode() { return undefined; },
    nextFileChooser: async () => ({ node: 99 }),
    async upload() { return true; },
    async hover() {}, async drag() {}, async script() { return { value: 'ok' }; }, async isSecret() { return false; },
    frameAttached() {}, frameDetached() {}, forgetSecrets() {}, fileChooserOpened() { return true; },
  };
  const host: Record<string, any> = {
    cdp,
    settings: async () => settings,
    stopped: async () => false,
    record: async (entry: unknown) => { log.push(entry); },
    pages: {
      async open(task: { id: string }) {
        const tabId = ++tabs;
        const pageId = [...owner.values()].filter((o) => o.taskId === task.id).length + 1;
        pages.set(tabId, { url: 'about:blank', history: ['about:blank'] });
        owner.set(tabId, { taskId: task.id, pageId });
        cdp.state(tabId);
        return { tabId, pageId };
      },
      async get(task: { id: string }, pageId?: number) {
        const mine = [...owner].filter(([, o]) => o.taskId === task.id && (pageId === undefined || o.pageId === Number(pageId)));
        const found = mine.at(-1);
        if (!found) throw Object.assign(new Error('no page'), { extra: { code: 'no_page' } });
        return { tabId: found[0], pageId: found[1].pageId };
      },
      async list(task: { id: string }) { return [...owner].filter(([, o]) => o.taskId === task.id).map(([tabId, o]) => ({ tabId, pageId: o.pageId, selected: false })); },
      async close(tabId: number) { owner.delete(tabId); pages.delete(tabId); state.delete(tabId); },
      async show() {},
    },
    taskOf: async (tabId: number) => owner.get(tabId)?.taskId,
  };
  if (options.openForPerson) host.openForPerson = options.openForPerson;
  if (!options.relay) {
    host.signedIn = async (url: string, tabId: number) => {
      expect(typeof tabId).toBe('number');
      looked.push(url);
      if (options.signedIn) return options.signedIn(url);
      return (options.signedInto ?? []).includes(siteKey(url));
    };
  }
  commands = agentCommands(host);
  const run = (name: string, args: Record<string, unknown> = {}, task: Record<string, unknown> = { id: 't1', num: 1 }) =>
    commands.run({ name, args, task }).then((data: unknown) => ({ ok: true as const, data }), (error: any) => ({ ok: false as const, message: String(error.message), extra: error.extra }));
  return { run, settings, pages, owner, looked, log, described, clickTo, commands, held, navigate, redirects };
}

describe('lib/commands.js: only borrowing an identity asks', () => {
  it('a site the browser holds sign-in data for is needs_site (signed-in), exactly; its tab is closed again', async () => {
    const browser = fakeBrowser({ policy: { identity: 1, sites: {} }, signedInto: ['example.com'] });
    const answer = await browser.run('new_page', { url: 'https://mail.example.com/inbox' });
    expect(answer.ok).toBe(false);
    expect(answer.extra).toEqual({ code: 'needs_site', site: 'example.com', url: 'https://mail.example.com/inbox', acted: false, reason: 'signed-in' });
    expect(answer.message).toMatch(/signed in to example\.com/);
    expect(browser.looked).toEqual(['https://mail.example.com/inbox']);
    expect(browser.owner.size).toBe(0);
    expect(browser.log.at(-1)).toMatchObject({ site: 'example.com', outcome: 'asked for site' });
  });

  it('a click that goes to a signed-in site: needs_site with acted, method and reason; the page stays where it was', async () => {
    const browser = fakeBrowser({ policy: { identity: 1, sites: {} }, signedInto: ['bank.example'] });
    expect(await browser.run('new_page', { url: 'https://news.example.org/' })).toMatchObject({ ok: true, data: { url: 'https://news.example.org/' } });
    browser.described.set(1, { tag: 'a', label: 'Your account' });
    browser.clickTo.set(1, 'https://www.bank.example/login');
    await browser.run('take_snapshot');
    const answer = await browser.run('click', { uid: '1' });
    // A link, from the page the tab shows: its site only (#1887).
    expect(answer.extra).toEqual({ code: 'needs_site', site: 'bank.example', url: 'https://www.bank.example/login', acted: true, method: 'GET', page_id: 1, reason: 'signed-in',
      from: 'example.org', notes: [] });
    // The tab is held on its way: tavya's page at that address, never the bank's (nor Chrome's "blocked by Chrome").
    expect([...browser.pages.values()][0]!.url).toBe('https://www.bank.example/login');
    expect(browser.held.get(1)?.body).toMatch(/Waiting for your OK to let agents use bank\.example as you\./);
    // The person lends it; tavya then goes there (the click is not sent twice), and nothing asks.
    browser.settings.policy = { identity: 1, sites: { 'bank.example': LENT } };
    expect(await browser.run('navigate_page', { url: 'https://www.bank.example/login' })).toMatchObject({ ok: true, data: { url: 'https://www.bank.example/login' } });
    expect(await browser.run('take_snapshot')).toMatchObject({ ok: true, data: { site: 'bank.example' } });
  });

  it('a page that went to a signed-in site by itself: the next command asks; once lent, the stopped navigation goes on first', async () => {
    const browser = fakeBrowser({ policy: { identity: 1, sites: {} }, signedInto: ['bank.example'] });
    await browser.run('new_page', { url: 'https://news.example.org/' });
    const [tabId] = [...browser.owner.keys()];
    browser.commands.onEvent(tabId, 'Fetch.requestPaused', { requestId: 'self', frameId: 'main', request: { url: 'https://bank.example/home', method: 'GET' } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await browser.run('take_snapshot')).extra).toEqual({ code: 'needs_site', site: 'bank.example', url: 'https://bank.example/home', acted: false, method: 'GET', reason: 'signed-in',
      from: 'example.org' });
    browser.settings.policy = { identity: 1, sites: { 'bank.example': LENT } };
    expect(await browser.run('take_snapshot')).toMatchObject({ ok: true, data: { url: 'https://bank.example/home', site: 'bank.example' } });
  });

  it('a site with no sign-in data opens without asking, and is not looked at again for that task', async () => {
    const browser = fakeBrowser({ policy: { identity: 1, sites: {} }, signedInto: ['other.example'] });
    expect(await browser.run('new_page', { url: 'https://docs.example.com/' })).toMatchObject({ ok: true, data: { url: 'https://docs.example.com/' } });
    expect(browser.looked).toEqual(['https://docs.example.com/']);
    // Data the agent's own visit leaves there is the agent's: the task goes on using the site.
    expect(await browser.run('take_snapshot')).toMatchObject({ ok: true });
    expect(await browser.run('navigate_page', { url: 'https://api.example.com/v1' })).toMatchObject({ ok: true });
    expect(browser.looked).toEqual(['https://docs.example.com/']);
  });

  it('a lent site never asks, and is never looked at', async () => {
    const browser = fakeBrowser({ policy: { identity: 1, sites: { 'example.com': LENT } }, signedInto: ['example.com'] });
    expect(await browser.run('new_page', { url: 'https://app.example.com/' })).toMatchObject({ ok: true });
    expect(await browser.run('take_snapshot')).toMatchObject({ ok: true, data: { site: 'example.com' } });
    expect(browser.looked).toEqual([]);
  });

  it('a single sign-on into a site not lent asks for that site, even with Google lent; once it is lent, Google goes on', async () => {
    const browser = fakeBrowser({ policy: { identity: 1, sites: { 'google.com': LENT } }, signedInto: ['google.com'] });
    const answer = await browser.run('new_page', { url: GOOGLE_SSO });
    expect(answer.extra).toEqual({ code: 'needs_site', site: 'example.com', url: GOOGLE_SSO, acted: false, reason: 'sso', via: 'google.com' });
    expect(answer.message).toMatch(/example\.com through google\.com/);
    expect(browser.looked).toEqual([]);
    browser.settings.policy = { identity: 1, sites: { 'google.com': LENT, 'example.com': LENT } };
    expect(await browser.run('new_page', { url: GOOGLE_SSO })).toMatchObject({ ok: true, data: { url: GOOGLE_SSO } });
  });

  it('a single sign-on into a lent site with Google not lent: Google itself asks (signed-in)', async () => {
    const browser = fakeBrowser({ policy: { identity: 1, sites: { 'example.com': LENT } }, signedInto: ['google.com'] });
    expect((await browser.run('new_page', { url: GOOGLE_SSO })).extra).toEqual({ code: 'needs_site', site: 'google.com', url: GOOGLE_SSO, acted: false, reason: 'signed-in' });
  });

  it('a single sign-on into tavya itself is blocked, lent or not', async () => {
    const browser = fakeBrowser({ policy: { identity: 1, sites: { 'google.com': LENT } } });
    const intoTavya = authorize('https://accounts.google.com/o/oauth2/v2/auth', 'https://tavya.io/auth/google/callback');
    expect((await browser.run('new_page', { url: intoTavya })).extra).toMatchObject({ code: 'blocked', category: 'tavya' });
    expect((await browser.run('new_page', { url: 'https://tavya.io/' })).extra).toMatchObject({ code: 'blocked', category: 'tavya' });
  });

  it('an error looking for sign-in data counts as signed in', async () => {
    const browser = fakeBrowser({ policy: { identity: 1, sites: {} }, signedIn: async () => { throw new Error('debugger detached'); } });
    expect((await browser.run('new_page', { url: 'https://example.com/' })).extra).toMatchObject({ code: 'needs_site', site: 'example.com', reason: 'signed-in' });
  });

  it('tavya’s own browser on a person’s computer (no signedIn hook, otherSites allow) never asks: signed-in sites and single sign-on go', async () => {
    const relay = fakeBrowser({ policy: { otherSites: 'allow', sites: {} }, relay: true });
    for (const url of ['https://mail.google.com/', GOOGLE_SSO, 'https://www.bank.example/'])
      expect(await relay.run('new_page', { url }), url).toMatchObject({ ok: true, data: { url } });
    expect((await relay.run('new_page', { url: 'https://tavya.io/' })).extra).toMatchObject({ code: 'blocked', category: 'tavya' });
  });

  it('the relay itself drops identity from any policy tavya sends, so even a policy with it never asks there', async () => {
    const { LocalBrowser } = await import('../src/relay/local-browser.mjs');
    // Its internals (no types for them): the policy it holds and its commands.
    const local: any = new LocalBrowser({ server: 'https://tavya.test' } as any);
    const sent: unknown[] = [];
    await local.onMessage({ readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) }, JSON.stringify({ type: 'welcome', user: { id: 'ada' }, policy: { identity: 1, sites: {}, policyVersion: 3 } }));
    expect(local.settings.policy).toMatchObject({ otherSites: 'allow', identity: undefined });
    expect(sent).toEqual([{ type: 'policy-ack', version: 3 }]);
    for (const url of [GOOGLE_SSO, 'https://mail.google.com/']) expect(await local.commands.access(url, 't1', 1), url).toMatchObject({ access: 'allowed' });
  });
});

describe('lib/commands.js: a held page, never Chrome’s “blocked by Chrome” (indike #96)', () => {
  const LOGIN = 'https://en.wikipedia.org/wiki/Special:UserLogin';
  const AUTH = 'https://auth.wikimedia.org/enwiki/wiki/Special:UserLogin?returnto=Main_Page';
  const STATUS = 'https://tavya.io/acme/indike-org/tasks/96/status';
  const TASK = { id: 't1', num: 96, status: STATUS };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
  /** Wikipedia lent, wikimedia.org not, and Chrome signed in there: its sign-in redirects to wikimedia.org. */
  function wikipedia(opened: string[] = []) {
    const browser = fakeBrowser({ policy: { identity: 1, sites: { 'wikipedia.org': LENT } }, signedInto: ['wikimedia.org'],
      openForPerson: async (url) => { opened.push(url); } });
    browser.redirects.set(LOGIN, AUTH);
    return browser;
  }

  it('a redirect to a site not lent holds the tab on tavya’s page: it names the site and why, links to the task’s Status, and has nothing to press', async () => {
    const browser = wikipedia();
    const answer = await browser.run('new_page', { url: LOGIN }, TASK);
    expect(answer.extra).toMatchObject({ code: 'needs_site', site: 'wikimedia.org', url: AUTH, acted: true, method: 'GET', page_id: 1, reason: 'signed-in' });
    expect(browser.pages.get(1)!.url).toBe(AUTH);
    const page = browser.held.get(1)!.body;
    expect(page).toContain('wikimedia.org');
    expect(page).toContain('wikipedia.org’s sign-in goes through wikimedia.org.');
    expect(page).toContain('Waiting for your OK to let agents use wikimedia.org as you.');
    expect(page).toContain(`href="${STATUS}"`);
    // No control an agent driving the tab could press, and no script at all.
    expect(page).not.toMatch(/<(button|form|input|select|textarea|script|iframe)\b|\son[a-z]+=|javascript:/i);
    expect(page).not.toMatch(/blocked by Chrome/i);
    // Agents cannot act on it: every action refuses until the site is lent.
    expect((await browser.run('take_snapshot', {}, TASK)).extra).toMatchObject({ code: 'needs_site', site: 'wikimedia.org' });
  });

  it('once lent, the held tab goes on by itself (no agent command), and tavya’s own resume then does nothing twice', async () => {
    const browser = wikipedia();
    await browser.run('new_page', { url: LOGIN }, TASK);
    // Not lent yet: a policy push moves nothing.
    expect(await browser.commands.resumeHeld()).toEqual([]);
    browser.settings.policy = { identity: 1, sites: { 'wikipedia.org': LENT, 'wikimedia.org': LENT } };
    expect(await browser.commands.resumeHeld()).toEqual([1]);
    await tick();
    expect(browser.pages.get(1)!.url).toBe(AUTH);
    expect(browser.held.has(1)).toBe(false);
    const visits = browser.pages.get(1)!.history.length;
    // tavya's navigate_page {resume} (a lend granted within the same call) finds it gone on already: no second load.
    expect(await browser.run('navigate_page', { type: 'url', url: AUTH, resume: true, page_id: 1 }, TASK)).toMatchObject({ ok: true, data: { page_id: 1, url: AUTH } });
    expect(browser.pages.get(1)!.history.length).toBe(visits);
    expect(await browser.run('take_snapshot', {}, TASK)).toMatchObject({ ok: true, data: { site: 'wikimedia.org' } });
  });

  it('navigate_page {resume} goes on when the tab is still held (the browser had not moved it yet)', async () => {
    const browser = wikipedia();
    await browser.run('new_page', { url: LOGIN }, TASK);
    browser.settings.policy = { identity: 1, sites: { 'wikipedia.org': LENT, 'wikimedia.org': LENT } };
    expect(await browser.run('navigate_page', { type: 'url', url: AUTH, resume: true, page_id: 1 }, TASK)).toMatchObject({ ok: true, data: { url: AUTH } });
    expect(browser.held.has(1)).toBe(false);
    expect(await browser.commands.resumeHeld()).toEqual([]);
  });

  it('a held tab that went elsewhere since, or a form’s POST, never goes on by itself', async () => {
    const browser = wikipedia();
    await browser.run('new_page', { url: LOGIN }, TASK);
    browser.commands.onEvent(1, 'Page.frameNavigated', { frame: { id: 'main', url: 'https://en.wikipedia.org/wiki/Main_Page' } });
    browser.settings.policy = { identity: 1, sites: { 'wikipedia.org': LENT, 'wikimedia.org': LENT } };
    expect(await browser.commands.resumeHeld()).toEqual([]);

    const post = wikipedia();
    await post.run('new_page', { url: 'https://en.wikipedia.org/' }, TASK);
    post.commands.onEvent(1, 'Fetch.requestPaused', { requestId: 'form', frameId: 'main', request: { url: AUTH, method: 'POST' } });
    await tick();
    expect(post.held.get(1)?.body).toContain('wikimedia.org');
    post.settings.policy = { identity: 1, sites: { 'wikipedia.org': LENT, 'wikimedia.org': LENT } };
    expect(await post.commands.resumeHeld()).toEqual([]);
  });

  it('its link, followed in the tab, opens the task’s Status in a tab of the person’s; the held tab stays', async () => {
    const opened: string[] = [];
    const browser = wikipedia(opened);
    await browser.run('new_page', { url: LOGIN }, TASK);
    browser.commands.onEvent(1, 'Fetch.requestPaused', { requestId: 'link', frameId: 'main', request: { url: STATUS, method: 'GET' } });
    await tick();
    expect(opened).toEqual([STATUS]);
    expect(browser.pages.get(1)!.url).toBe(AUTH);
    expect(browser.held.has(1)).toBe(true);
  });

  it('no link without a way to open it for the person (tavya’s browser on a computer), nor off tavya’s own host', async () => {
    const relayish = fakeBrowser({ policy: { identity: 1, sites: { 'wikipedia.org': LENT } }, signedInto: ['wikimedia.org'] });
    relayish.redirects.set(LOGIN, AUTH);
    await relayish.run('new_page', { url: LOGIN }, TASK);
    expect(relayish.held.get(1)!.body).not.toContain('<a ');
    const elsewhere = wikipedia();
    await elsewhere.run('new_page', { url: LOGIN }, { ...TASK, status: 'https://evil.example/phish' });
    expect(elsewhere.held.get(1)!.body).not.toContain('evil.example');
  });

  it('where it came from (#1887): the redirect’s site, never its address; a link names the page’s; nothing before it, nothing', async () => {
    // Wikipedia's sign-in redirected: from the hop Fetch names (the address let through last), as a site.
    const again = wikipedia();
    again.redirects.set(`${LOGIN}?returnto=Secret_page`, AUTH);
    const held = await again.run('new_page', { url: `${LOGIN}?returnto=Secret_page` }, TASK);
    expect(held.extra).toMatchObject({ code: 'needs_site', site: 'wikimedia.org', from: 'wikipedia.org', redirect: true });
    expect(JSON.stringify({ from: held.extra.from, redirect: held.extra.redirect })).not.toMatch(/Special|Secret|returnto|\//);
    // Still held on the next command, it says the same.
    expect((await again.run('take_snapshot', {}, TASK)).extra).toMatchObject({ code: 'needs_site', from: 'wikipedia.org', redirect: true });

    // A page's own link or script from a lent page: from that page's site, no redirect.
    const linked = wikipedia();
    await linked.run('new_page', { url: 'https://en.wikipedia.org/wiki/Main_Page' }, TASK);
    linked.commands.onEvent(1, 'Fetch.requestPaused', { requestId: 'link', frameId: 'main', request: { url: AUTH, method: 'GET' } });
    await tick();
    expect(linked.held.get(1)!.body).toContain('wikipedia.org leads to wikimedia.org.');
    const refused = await linked.run('take_snapshot', {}, TASK);
    expect(refused.extra).toMatchObject({ code: 'needs_site', site: 'wikimedia.org', from: 'wikipedia.org' });
    expect(refused.extra.redirect).toBeUndefined();

    // Straight to the site (the agent's own navigate_page, checked before anything happens): nothing came before it.
    const direct = wikipedia();
    expect((await direct.run('new_page', { url: AUTH }, TASK)).extra).not.toHaveProperty('from');
  });

  it('tavya itself, reached from a page, is held with its own words and no link', async () => {
    const browser = wikipedia();
    await browser.run('new_page', { url: 'https://en.wikipedia.org/' }, TASK);
    browser.commands.onEvent(1, 'Fetch.requestPaused', { requestId: 'tavya', frameId: 'main', request: { url: 'https://tavya.io/somewhere', method: 'GET' } });
    await tick();
    const page = browser.held.get(1)!.body;
    expect(page).toContain('Agents never use tavya itself.');
    expect(page).not.toContain('<a ');
  });
});

describe('lib/commands.js: no command ever asks for an action’s approval', () => {
  /** A small deterministic random. */
  const random = (() => { let seed = 1337; return () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31); })();
  const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const URLS = ['https://shop.example.com/checkout', 'https://mail.google.com/', GOOGLE_SSO, 'https://tavya.io/', 'https://bank.example/transfer',
    'about:blank', 'https://lent.example/', 'ftp://files.example/', 'https://www.paypal.com/checkout'];
  // What the nodes acted on look like: the targets that used to ask first (payments, password changes, sends, deletes, uploads).
  const TARGETS = [
    { tag: 'button', label: 'Place order', form: { hasCard: true, submitLabel: 'Place order' } },
    { tag: 'button', label: 'Change password', form: { hasPassword: true, passwordFields: 2, changesPassword: true } },
    { tag: 'button', label: 'Send', form: { hasRecipients: true, hasMessage: true } },
    { tag: 'button', label: 'Delete account' },
    { tag: 'input', inputType: 'password', autocomplete: 'new-password', form: { changesPassword: true } },
    { tag: 'input', inputType: 'text', autocomplete: 'cc-number', label: 'Card number' },
    { tag: 'input', inputType: 'file' },
    { tag: 'input', inputType: 'checkbox', label: 'I agree to pay' },
    { tag: 'a', label: 'Publish', href: 'https://blog.example/publish' },
  ];
  const ACTIONS = [...new Set([...PERSON_BROWSER_ACTIONS.filter((action) => !PERSON_BROWSER_SERVER_ACTIONS.includes(action)), 'fill_credential'])];

  it(`over ${ACTIONS.length} actions × random targets and sites: answers or refuses, never needs_approval`, async () => {
    const codes = new Set<string>();
    for (let round = 0; round < 30; round++) {
      const browser = fakeBrowser({ policy: { identity: 1, sites: { 'lent.example': LENT, 'paypal.com': LENT } }, signedInto: pick([[], ['example.com'], ['bank.example', 'google.com']]) });
      TARGETS.forEach((target, i) => browser.described.set(i + 1, target));
      browser.clickTo.set(1, pick(URLS));
      await browser.run('new_page', { url: pick(['https://shop.example.com/', 'https://lent.example/', 'https://www.paypal.com/']) });
      for (const action of ACTIONS) {
        await browser.run('take_snapshot');
        const uid = String(1 + Math.floor(random() * TARGETS.length));
        const args = {
          url: pick(URLS), uid, value: pick(['4242 4242 4242 4242', 'hunter2', 'hello']), elements: [{ uid, value: 'x' }], key: pick(['Enter', 'Control+Enter', 'Tab']),
          text: pick(['Order placed', 'hello']), consequence: pick(['purchase', 'account', 'send', 'delete', 'post', 'upload', undefined]), timeout_ms: 1,
          type: pick(['url', 'reload', undefined]), name: 'report.pdf', data: 'aGVsbG8=', domains: ['shop.example.com'], dbl_click: random() < 0.2,
          from_uid: uid, to_uid: '1', function: '() => document.title', page_id: 1, action: pick(['accept', 'dismiss']),
        };
        const answer = await browser.run(action, args);
        if (answer.ok) {
          expect(JSON.stringify(answer.data), action).not.toMatch(/needs_approval|"did"/);
        } else {
          codes.add(answer.extra?.code);
          expect(answer.extra?.code, `${action}: ${answer.message}`).not.toBe('needs_approval');
          expect(['needs_site', 'blocked', 'bad_request', 'stale_uid', 'no_page', 'timeout', 'origin_mismatch'], `${action}: ${answer.message}`).toContain(answer.extra?.code);
          if (answer.extra?.code === 'needs_site') expect(['signed-in', 'sso']).toContain(answer.extra.reason);
        }
      }
    }
    // It did refuse things, so the loop reached the checks.
    expect(codes.has('needs_site')).toBe(true);
    expect(codes.has('blocked')).toBe(true);
  });
});
