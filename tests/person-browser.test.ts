import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { PersonDevices } from '../src/platform/person-devices.js';
import { PersonBrowserUploads } from '../src/platform/person-browser-uploads.js';
import { LocalObjectStore } from '../src/store/objects.js';
import crypto from 'node:crypto';
import { PersonBrowserRoutes, browserAdmission, browserKindOf } from '../src/gateway/person-browser-routes.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { CLOSED_BY_PERSON, PersonBrowser, browserCapabilities, deviceKindOf, normalizeSite, organizationSettingKey, siteRefusedBrowserNote } from '../src/platform/person-browser.js';
import { lendSite, lentSites, revokeSite, siteLent } from '../src/platform/lent.js';
import type { BrowserKind } from '../src/gateway/browser-hub.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { approxSite, siteAccess, ssoTarget } from '../browser-extension/lib/policy.js';
import { siteAccess as siteAccess1111 } from './fixtures/tavya-browser-1.11.1/policy.js';
import sites1111 from './fixtures/tavya-browser-1.11.1/sites.json' with { type: 'json' };
import { extensionIdFromKey, bundledExtensionId, browserRedirectUris, STORE_EXTENSION_IDS } from '../src/auth/browser-extension-ids.js';
import { extensionFiles, storeFiles, zip } from '../src/gateway/extension-download.js';
import { PERSON_BROWSER_ACTIONS, PERSON_BROWSER_SERVER_ACTIONS } from '../src/domain/person-browser-tool.js';
import manifest from '../browser-extension/manifest.json' with { type: 'json' };
import { getDomain } from 'tldts';
import { taskRequests } from '../src/platform/task-asks.js';
import { alertText } from '../src/domain/alert-text.js';

/**
 * Agents in a person's own browser (wiki features/browser-extension, features/simple-permissions), below the browser:
 * agents act freely; only borrowing the person's identity asks — a site their Chrome is signed in to, or a sign-in
 * through another site into one agents have not used — once per site, for every task acting for them. tavya's browser
 * on their computer never asks. The real extension in a real Chromium is tests/person-browser.browser.test.ts; its
 * sign-in detection, tests/extension-identity.test.ts.
 */
describe('sites', () => {
  const at = (policy: any, url: string) => siteAccess(policy, url, { consoleHosts: ['tavya.io', '127.0.0.1:4505'], siteOf: (h) => getDomain(h) ?? h });
  const identity = { identity: 1, sites: { 'github.com': { access: 'allowed' } } };
  it('a lent site opens; any other is checked for sign-in data; tavya itself and what is not a web page never open', () => {
    expect(at(identity, 'https://github.com/settings')).toMatchObject({ access: 'allowed', site: 'github.com' });
    expect(at(identity, 'https://shop.example.com/cart')).toMatchObject({ access: 'check', site: 'example.com' });
    expect(at(identity, 'about:blank').access).toBe('allowed');
    expect(at(identity, 'file:///etc/passwd').access).toBe('blocked');
    expect(at({ ...identity, sites: { 'tavya.io': { access: 'allowed' } } }, 'https://tavya.io/personal')).toMatchObject({ access: 'blocked', category: 'tavya' });
    expect(at(identity, 'http://127.0.0.1:4505/api')).toMatchObject({ access: 'blocked', category: 'tavya' });
    // There are no sensitive categories any more: a bank's or a mail site's page is checked like any other.
    expect(at(identity, 'https://mail.google.com/mail')).toMatchObject({ access: 'check' });
    expect(at(identity, 'https://www.chase.com/')).toMatchObject({ access: 'check' });
  });
  it('an older policy (no identity) asks for every site not lent; tavya’s browser’s opens every site', () => {
    expect(at({ sites: {}, otherSites: 'ask' }, 'https://shop.example.com/').access).toBe('ask');
    expect(at({ sites: {}, otherSites: 'allow' }, 'https://shop.example.com/').access).toBe('allowed');
  });
  it('a sign-in through another site names the site signed in to', () => {
    expect(ssoTarget('https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=https%3A%2F%2Fapp.replicate.com%2Fauth&response_type=code'))
      .toMatchObject({ site: 'replicate.com' });
    expect(ssoTarget('https://shop.example.com/')).toBeUndefined();
  });
  it('the extension’s approximate site agrees with the public suffix list on common hosts', () => {
    for (const host of ['shop.example.com', 'www.bbc.co.uk', 'a.b.example.com.au', 'example.org', 'news.ycombinator.com'])
      expect(approxSite(host), host).toBe(getDomain(host));
    expect(approxSite('x.github.io').length).toBeGreaterThanOrEqual('github.io'.length);
  });
  it('names a site the way the person writes it', () => {
    expect(normalizeSite('https://Shop.Example.com/cart?x=1')).toBe('shop.example.com');
    expect(normalizeSite('localhost:3000')).toBe('localhost:3000');
    expect(() => normalizeSite('not a site')).toThrow(/not a site/);
  });
});

describe('the extension', () => {
  it('signs in only as itself: the copy from tavya.io/download (its ID from its key) and the stores’ listed copies', () => {
    expect(bundledExtensionId()).toBe(extensionIdFromKey((manifest as { key: string }).key));
    expect(bundledExtensionId()).toMatch(/^[a-p]{32}$/);
    expect(STORE_EXTENSION_IDS.chrome).toBe('bpldfmjddhjgnpkhceagkkcnlpkgnjpg');
    // The first listing's copies, installed before it went unavailable, keep signing in.
    expect(STORE_EXTENSION_IDS.chromeLegacy).toBe('mhonfehplnhlolcnadgcpiablgmdiclc');
    expect(browserRedirectUris()).toEqual([bundledExtensionId(), STORE_EXTENSION_IDS.chrome, STORE_EXTENSION_IDS.chromeLegacy].map((id) => `https://${id}.chromiumapp.org/signed-in`));
  });
  it('asks for no permission to read the person’s tabs, history, bookmarks, passwords or pages', () => {
    const permissions = (manifest as { permissions: string[] }).permissions;
    expect(permissions.sort()).toEqual(['activeTab', 'alarms', 'debugger', 'identity', 'storage', 'tabGroups']);
    expect(manifest).not.toHaveProperty('host_permissions');
    expect(manifest).not.toHaveProperty('content_scripts');
    expect(manifest).not.toHaveProperty('externally_connectable');
  });
  it('zips what it runs, and nothing else', () => {
    const names = extensionFiles().map((file) => file.name);
    expect(names).toEqual(expect.arrayContaining(['tavya-extension/manifest.json', 'tavya-extension/background.js', 'tavya-extension/lib/sites.json', 'tavya-extension/icons/128.png']));
    expect(names.some((name) => name.endsWith('.d.ts') || name.includes('/store/'))).toBe(false);
    const archive = zip(extensionFiles());
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);
    expect(archive.readUInt32LE(archive.length - 22)).toBe(0x06054b50);
    expect(zip(extensionFiles()).equals(archive)).toBe(true);
  });
  it('packages for the stores: at the zip’s root, and without the key (a store gives its listing an ID of its own)', () => {
    const files = storeFiles();
    expect(files.map((file) => file.name)).toEqual(extensionFiles().map((file) => file.name.replace(/^tavya-extension\//, '')));
    const packaged = JSON.parse(files.find((file) => file.name === 'manifest.json')!.data.toString('utf8'));
    expect(packaged).not.toHaveProperty('key');
    const source = JSON.parse(fs.readFileSync(path.resolve('browser-extension/manifest.json'), 'utf8'));
    expect({ ...packaged, key: source.key }).toEqual(source);
  });
  it('its store listing fits the stores’ limits', () => {
    const listing = fs.readFileSync(path.resolve('browser-extension/store/listing.md'), 'utf8');
    const fields = [...listing.matchAll(/^(#{3,4}) (.+) \((\d+)\)$/gm)];
    expect(fields.length, "name, summary, description, single purpose and the permission justifications").toBeGreaterThanOrEqual(13);
    for (const [heading, , field, limit] of fields) {
      const block = listing.slice(listing.indexOf(heading)).match(/```\n([\s\S]*?)\n```/)![1]!;
      expect([...block].length, field).toBeLessThanOrEqual(Number(limit));
    }
    // The store shows the manifest's description as the listing's summary and refuses an upload over 132.
    const summary = listing.slice(listing.indexOf('### Summary')).match(/```\n([\s\S]*?)\n```/)![1]!;
    expect(manifest.description).toBe(summary);
  });
  it('its store listing justifies exactly the permissions the package asks for (a stale one misleads the store review)', () => {
    const listing = fs.readFileSync(path.resolve('browser-extension/store/listing.md'), 'utf8');
    const section = listing.slice(listing.indexOf('### Permission justifications'), listing.indexOf('### Remote code'));
    const justified = [...section.matchAll(/^#### (\w+)(?: \(optional\))? \(\d+\)$/gm)].map(([, permission]) => permission!).sort();
    expect(justified).toEqual([...manifest.permissions, ...(manifest.optional_permissions ?? [])].sort());
    expect(section, 'host permissions are justified too').toMatch(/^#### Host permissions/m);
  });
  it('/download and the docs send people to the Chrome Web Store listing first, the unpacked folder second', () => {
    const store = `https://chromewebstore.google.com/detail/tavya/${STORE_EXTENSION_IDS.chrome}`;
    for (const page of ['web/download.md', 'web/docs/browser-extension.md']) {
      const text = fs.readFileSync(path.resolve(page), 'utf8');
      expect(text, page).toContain(`](${store})`);
      expect(text.indexOf(store), page).toBeLessThan(text.indexOf('/download/browser-extension.zip'));
    }
  });
  it('knows every action the tool offers', () => {
    const background = fs.readFileSync(path.resolve('browser-extension/lib/commands.js'), 'utf8');
    for (const action of PERSON_BROWSER_ACTIONS) {
      if (PERSON_BROWSER_SERVER_ACTIONS.includes(action)) expect(background, action).not.toContain(`case '${action}':`);
      // chrome-devtools' names for an action it has (#1786): press_key is type_text's key, fill_form is fill's elements.
      else if (action === 'press_key' || action === 'fill_form') expect(background, action).toContain(`if (name === '${action}') name = `);
      else expect(background, action).toContain(`case '${action}':`);
    }
  });
});
// ── the service, with a stand-in for the extension's socket ───────────────
const BROWSER_KINDS = ['extension', 'computer'] as const;
const dirs: string[] = [];
const stores: Store[] = [];
/** Calls a test left waiting: settled before their store closes. */
const inflight: Promise<unknown>[] = [];
afterEach(async () => {
  await Promise.allSettled(inflight.splice(0));
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Reply = { ok: true; data: Record<string, unknown> } | ({ ok: false; error: string; code?: string } & Record<string, unknown>);
/**
 * Ada's browser, as the extension answers: a page opens unless the policy tavya last sent says otherwise — a site not lent
 * that Chrome holds sign-in data for (`signedIn`), or a sign-in through another site into one not lent, is `needs_site`.
 * tavya's browser on her computer holds no identity of hers (`free`): it opens everything.
 */
async function fixture(options: { flag?: boolean; open?: () => Promise<Store>; reconnectWaitMs?: number; kind?: BrowserKind; version?: string;
  uploads?: (store: Store) => PersonBrowserUploads; transferWaitMs?: number } = {}) {
  const kind: BrowserKind = options.kind ?? 'extension';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'person-browser-'));
  dirs.push(home);
  const store = await (options.open ?? (() => Store.create(':memory:')))();
  stores.push(store);
  store.connectUserNames(async () => [{ id: 'ada', name: 'Ada' }, { id: 'jane', name: 'Jane' }] as any);
  if (options.flag !== false) await setRolloutStage(store, 'person-browser', 'on');
  const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  for (const user of ['ada', 'jane']) await store.setOrganizationMembership(org, user, 'member');
  const project = await store.createProject('Shop', {}, org);
  const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
  const vault = new VaultItems(store, broker, home, org, undefined, project.id);
  const online = new Set<string>(['ada']);
  const sent: Array<{ userId: string; name: string; args: Record<string, unknown>; approved?: unknown }> = [];
  const broadcasts: Array<{ userId: string; message: any }> = [];
  /** Sites Ada's Chrome holds sign-in data for. */
  const signedIn = new Set<string>();
  // A current browser says it takes agents' input (`focused`); an outdated one is made by `focused: undefined`.
  const browser: any = { userId: 'ada', grantId: 'g1', kind, device: { id: 'd', browser: 'Chrome', version: options.version ?? manifest.version }, pages: new Set<string>(),
    attached: new Map(), policy: { version: 0, json: '' }, focused: true };
  const opened = (url: string) => ({ ok: true as const, data: { page_id: 1, url, title: 'Page', site: getDomain(new URL(url).hostname) ?? '' } });
  const extension = (command: { name: string; args: Record<string, unknown>; approved?: any }): Reply => {
    const url = typeof command.args.url === 'string' ? command.args.url : undefined;
    if (!url || url === 'about:blank') return opened('https://shop.example.com/');
    const policy = JSON.parse(browser.policy.json || '{}');
    const verdict = siteAccess(policy, url, { consoleHosts: ['tavya.io'], siteOf: (h) => getDomain(h) ?? h });
    if (verdict.access === 'blocked') return { ok: false, error: 'blocked', code: 'blocked', site: verdict.site, url };
    const sso = policy.identity ? ssoTarget(url) : undefined;
    if (sso && siteAccess({ sites: policy.sites }, sso.to).access !== 'allowed')
      return { ok: false, error: 'asks', code: 'needs_site', site: sso.site, url, acted: false, reason: 'sso', via: sso.via };
    if (verdict.access === 'ask' || (verdict.access === 'check' && signedIn.has(verdict.site)))
      return { ok: false, error: 'asks', code: 'needs_site', site: verdict.site, url, acted: false, ...(verdict.access === 'check' ? { reason: 'signed-in' } : {}) };
    return opened(url);
  };
  let respond: (command: { name: string; args: Record<string, unknown>; approved?: any }) => Reply = extension;
  const arrivals: Array<() => void> = [];
  const told: Array<{ taskId: string; text: string; opts: { wake: boolean } }> = [];
  const hub = {
    whenOnline: (_userId: string, ms: number) => new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      arrivals.push(() => { clearTimeout(timer); resolve(true); });
    }),
    online: (userId: string, which: BrowserKind | 'any' = 'extension') => online.has(userId) && (which === 'any' || which === kind) ? [browser] : [],
    closesWritten: async () => {},
    holdingKind: () => undefined,
    servingPerson: (userId: string) => online.has('ada') && userId === 'ada' ? [browser] : [],
    pick: (userId: string, _taskId?: string, _pageId?: number, which: BrowserKind = 'extension') => online.has(userId) && which === kind ? browser : undefined,
    command: async (userId: string, command: any) => { sent.push({ userId, name: command.name, args: command.args, approved: command.approved }); return respond(command); },
    commandOn: async (connection: any, command: any) => { sent.push({ userId: connection.userId, name: command.name, args: command.args, approved: command.approved }); return respond(command); },
    pushPolicy: (connection: any, policy: any, type = 'policy') => {
      const json = JSON.stringify(policy);
      if (type === 'policy' && json === connection.policy.json) return connection.policy.version;
      connection.policy.version++; connection.policy.json = json;
      broadcasts.push({ userId: connection.userId, message: { type, policy: { ...policy, policyVersion: connection.policy.version } } });
      return connection.policy.version;
    },
    broadcast: (userId: string, message: any) => broadcasts.push({ userId, message }),
    send: () => {},
  } as any;
  const woke: Array<{ taskId: string; text: string }> = [];
  const devices = new PersonDevices({ store, wake: async (taskId, text) => { woke.push({ taskId, text }); } });
  // As the gateway says it (src/gateway/server.ts): what each connected browser's hello said, its version and what it can.
  devices.setPresence(deviceKindOf(kind), (user) => online.has(user) ? [{ user, kind: deviceKindOf(kind), version: browser.device.version,
    capabilities: browserCapabilities(browser), ...(browser.app ? { app: browser.app } : {}) }] : []);
  /** Identity requests raised, as the gateway raises them (VaultItems.requestSite; the gateway routes them Authorizer first). */
  const raised: string[] = [];
  const service: PersonBrowser = new PersonBrowser({ store, hub, consoleHosts: () => ['tavya.io'], devices,
    ...(options.uploads ? { uploads: options.uploads(store) } : {}), ...(options.transferWaitMs !== undefined ? { transferWaitMs: options.transferWaitMs } : {}),
    reconnectWaitMs: options.reconnectWaitMs ?? 2_000, tell: async (taskId, text, opts) => { told.push({ taskId, text, opts }); },
    borrow: async (input) => {
      const out = await new VaultItems(store, broker, home, input.organizationId, undefined, input.projectId)
        .requestSite({ taskId: input.taskId, projectId: input.projectId, owner: input.owner, site: input.site });
      if (out.status !== 'needs_approval') return out;
      if (out.raised) raised.push(out.requestId);
      return { status: 'needs_approval', requestId: out.requestId };
    } });
  const task = (userId: string | undefined) => store.createTask({ projectId: project.id, title: 'Shop for me', workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '' }, ...(userId ? { createdBy: { kind: 'user' as const, userId } } : {}) });
  const run = (taskId: string, action: string, args: Record<string, unknown> = {}) => {
    const call = service.run({ taskId, role: 'do', token: 't', action, args: kind === 'computer' && !('browser' in args) ? { ...args, browser: 'computer' } : args });
    inflight.push(call);
    return call;
  };
  /** The person (or their Authorizer) answers a task's open identity request, as the gateway applies it. */
  const decide = async (taskId: string, action: 'always' | 'deny', by = 'user:ada') => {
    const open = (await vault.requests({ taskId })).find((r) => r.status === 'pending');
    if (!open) throw new Error('no open request');
    const resolved = await vault.resolve(open.id, { action, by });
    if (action !== 'deny') { await vault.settleLentSite(resolved.ownerUserId!, resolved.site!.site, by); await service.pushPolicies('ada'); }
    return resolved;
  };
  const requests = async () => (await vault.requests()).filter((r) => r.site);
  return { store, org, project, service, vault, hub, online, sent, broadcasts, task, run, decide, requests, raised, browser, told, woke, devices, signedIn,
    respondWith: (fn: typeof respond) => { respond = fn; },
    /** Ada's browser connects again: the commands waiting for it go on. */
    back: () => { online.add('ada'); for (const arrived of arrivals.splice(0)) arrived(); } };
}

describe.each(BROWSER_KINDS)('who may use whose browser (%s)', (kind) => {
  it('nothing until the operator rolls it out, and organization admins can turn it off', async () => {
    const off = await fixture({ kind, flag: false });
    expect(await off.run((await off.task('ada')).id, 'list_pages')).toMatchObject({ status: 'refused', code: 'unavailable' });
    const f = await fixture({ kind });
    await f.store.kvSet(organizationSettingKey(f.org), 'disabled');
    expect(await f.run((await f.task('ada')).id, 'list_pages')).toMatchObject({ status: 'refused', code: 'disabled' });
    expect(f.sent).toEqual([]);
  });
  it('a task acting for nobody has no browser; an unconnected browser says so', async () => {
    const f = await fixture({ kind });
    expect(await f.run((await f.task(undefined)).id, 'list_pages')).toMatchObject({ status: 'refused', code: 'no_person' });
    f.online.delete('ada');
    expect(await f.run((await f.task('ada')).id, 'list_pages')).toMatchObject({ status: 'refused', code: 'offline' });
    expect(f.sent).toEqual([]);
  });
  it('the owner’s own task uses it; another person’s task asks the owner once, and a yes covers every task of that person', async () => {
    const f = await fixture({ kind });
    expect(await f.run((await f.task('ada')).id, 'list_pages')).toMatchObject({ status: 'done' });
    const janes = await f.task('jane');
    const waiting = await f.run(janes.id, 'list_pages', { person: 'ada' });
    expect(waiting).toMatchObject({ status: 'waiting' });
    expect((await f.requests())[0]).toMatchObject({ ownerUserId: 'ada', site: { site: '*' }, taskId: janes.id });
    await f.decide(janes.id, 'always');
    expect(await f.run(janes.id, 'list_pages', { person: 'ada' })).toMatchObject({ status: 'done' });
    // Jane's next task: lent already, nothing asks.
    expect(await f.run((await f.task('jane')).id, 'list_pages', { person: 'ada' })).toMatchObject({ status: 'done' });
    expect(await f.requests()).toHaveLength(1);
    expect((await f.service.settings('ada')).sharing.people).toEqual({ jane: 'use' });
  });
  it('“Only my tasks” hides it from everyone else; an agent may narrow who sees it, never widen', async () => {
    const f = await fixture({ kind });
    await f.service.setSharing('ada', { visibility: 'private' });
    expect(await f.run((await f.task('jane')).id, 'list_pages', { person: 'ada' })).toMatchObject({ status: 'refused', code: 'no_person' });
    await expect(f.service.setSharing('ada', { visibility: 'organization' }, { by: 'task:x', mayLoosen: false })).rejects.toThrow(/Only the person/);
  });
});

describe('borrowing Ada’s identity in her own Chrome (one request, Authorizer first)', () => {
  it('her task acts freely on a site her Chrome holds no sign-in for: nothing asks', async () => {
    const f = await fixture();
    const own = await f.task('ada');
    for (const action of ['new_page', 'click', 'fill', 'type_text', 'navigate_page'] as const)
      expect(await f.run(own.id, action, action.endsWith('page') ? { url: 'https://shop.example.com/checkout' } : { uid: '1', value: 'x', text: 'x' }), action)
        .toMatchObject({ status: 'done' });
    expect(await f.requests()).toEqual([]);
  });
  it('a site her Chrome is signed in to asks once; after a yes, none of her tasks asks for it again', async () => {
    const f = await fixture();
    f.signedIn.add('github.com');
    const first = await f.task('ada');
    expect(await f.run(first.id, 'new_page', { url: 'https://github.com/settings' })).toMatchObject({ status: 'waiting' });
    // A second task asking meanwhile joins nothing of the first's: it has its own request, settled with the first's yes.
    const second = await f.task('ada');
    expect(await f.run(second.id, 'new_page', { url: 'https://github.com/' })).toMatchObject({ status: 'waiting' });
    expect((await f.requests()).map((r) => r.site)).toEqual([{ site: 'github.com', reason: 'signed-in' }, { site: 'github.com', reason: 'signed-in' }]);
    await f.decide(first.id, 'always');
    expect((await f.requests()).map((r) => r.status)).toEqual(['granted', 'granted']);
    expect(await lentSites(f.store, 'ada')).toEqual([expect.objectContaining({ site: 'github.com' })]);
    // The policy the extension holds now lends it: every task of hers, now and later, opens it without a word.
    expect(f.broadcasts.at(-1)?.message.policy.sites).toMatchObject({ 'github.com': { access: 'allowed' } });
    for (const task of [first, second, await f.task('ada')])
      expect(await f.run(task.id, 'new_page', { url: 'https://github.com/settings/keys' })).toMatchObject({ status: 'done' });
    expect(await f.requests()).toHaveLength(2);
  });
  it('“Sign in with Google” into a site agents have not used asks once, even with Google lent', async () => {
    const f = await fixture();
    await lendSite(f.store, 'ada', 'google.com', 'user:ada');
    expect(await siteLent(f.store, 'ada', 'google.com')).toBe(true);
    await f.service.pushPolicies('ada');
    const own = await f.task('ada');
    const sso = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=https%3A%2F%2Fapp.replicate.com%2Fauth&response_type=code';
    expect(await f.run(own.id, 'new_page', { url: sso })).toMatchObject({ status: 'waiting' });
    expect((await f.requests())[0]?.site).toMatchObject({ site: 'replicate.com', reason: 'sso' });
    await f.decide(own.id, 'always');
    expect(await f.run(own.id, 'new_page', { url: sso })).toMatchObject({ status: 'done' });
    expect(await f.run((await f.task('ada')).id, 'new_page', { url: sso })).toMatchObject({ status: 'done' });
    expect(await f.requests()).toHaveLength(1);
  });
  it('a page held on its way to a site (indike #96): the agent hears it goes on by itself; lent, that page goes on, never a second tab', async () => {
    const f = await fixture();
    const LOGIN = 'https://en.wikipedia.org/wiki/Special:UserLogin';
    const AUTH = 'https://auth.wikimedia.org/enwiki/wiki/Special:UserLogin';
    const tasks: any[] = [];
    // Her extension (1.9.0): Wikipedia's sign-in redirects to wikimedia.org, held on tavya's page in page 3.
    f.respondWith((command: any) => {
      tasks.push(command.task);
      const lent = JSON.parse(f.browser.policy.json || '{}').sites?.['wikimedia.org']?.access === 'allowed';
      if (command.name === 'new_page' && !lent)
        return { ok: false, error: 'asks', code: 'needs_site', site: 'wikimedia.org', url: AUTH, acted: true, method: 'GET', page_id: 3, reason: 'signed-in' };
      return { ok: true, data: { page_id: 3, url: AUTH, title: 'Log in', site: 'wikimedia.org' } };
    });
    const own = await f.task('ada');
    const waiting = await f.run(own.id, 'new_page', { url: LOGIN });
    expect(waiting).toMatchObject({ status: 'waiting' });
    expect(String((waiting as any).reason)).toMatch(/Page 3 waits on its way there and goes on by itself once it is lent: don’t open it again\./);
    // The held page's link: the task's Status in tavya, sent with every command.
    expect(tasks[0]).toMatchObject({ id: own.id, status: expect.stringMatching(new RegExp(`/tasks/${own.num}/status$`)) });

    // Lent already when the browser still held it (Approve all I hold, or a policy it had not had yet): page 3 goes on.
    const again = await f.task('ada');
    await lendSite(f.store, 'ada', 'wikimedia.org', 'user:ada');
    f.respondWith((command: any) => command.name === 'new_page'
      ? { ok: false, error: 'asks', code: 'needs_site', site: 'wikimedia.org', url: AUTH, acted: true, method: 'GET', page_id: 3, reason: 'signed-in' }
      : { ok: true, data: { page_id: 3, url: AUTH, title: 'Log in', site: 'wikimedia.org' } });
    const before = f.sent.length;
    expect(await f.run(again.id, 'new_page', { url: LOGIN })).toMatchObject({ status: 'done', page_id: 3, url: AUTH });
    expect(f.sent.slice(before).map((c) => [c.name, c.args])).toEqual([['new_page', { url: LOGIN }],
      ['navigate_page', { type: 'url', url: AUTH, resume: true, page_id: 3 }]]);
  });

  it('a page held on its way from a site agents use: the one ask names where it came from, by site only (#1887)', async () => {
    const f = await fixture();
    const LOGIN = 'https://en.wikipedia.org/w/index.php?title=Special:UserLogin&returnto=Main+Page';
    const AUTH = 'https://auth.wikimedia.org/enwiki/wiki/Special:UserLogin?returnto=Main+Page';
    const held = (extra: Record<string, unknown>) => () => ({ ok: false as const, error: 'asks', code: 'needs_site', site: 'wikimedia.org', url: AUTH,
      acted: true, method: 'GET', page_id: 3, reason: 'signed-in', ...extra });
    // The ask as every place shows it: its question, the line under it, and a notification's title.
    const ask = async (taskId: string) => {
      const record: any = (await taskRequests(f.store, f.org, taskId)).find((r) => r.kind === 'credential' && r.state === 'open');
      return [record.title, record.line, record.alertTitle];
    };

    // Extension 1.10.0: Wikipedia's sign-in redirected to auth.wikimedia.org (a sign-in page): the ask says so.
    f.respondWith(held({ from: 'wikipedia.org', redirect: true }));
    const own = await f.task('ada');
    const waiting = await f.run(own.id, 'new_page', { url: LOGIN });
    expect(waiting).toMatchObject({ status: 'waiting' });
    expect(String((waiting as any).reason)).toContain('signed in to wikimedia.org (the page went there from wikipedia.org)');
    expect((await f.requests())[0]?.site).toEqual({ site: 'wikimedia.org', reason: 'signed-in', came: { from: 'wikipedia.org', signIn: true } });
    expect(await ask(own.id)).toEqual(['Let agents use wikimedia.org as you?', 'wikipedia.org’s sign-in goes there.',
      'Let agents use wikimedia.org as you? wikipedia.org’s sign-in goes there.']);
    // The notification's words and the event (counted by #1887's follow-up): the site it came from, never an address.
    const event = (await f.store.eventsSince(own.id, 0)).find((e) => e.type === 'credential.approval-requested')!;
    expect(event.payload).toMatchObject({ site: 'wikimedia.org', from: 'wikipedia.org', signIn: true });
    expect(JSON.stringify(event.payload)).not.toMatch(/index\.php|UserLogin|returnto/);
    expect(alertText({ kind: 'approval-requested', task: { num: 12, title: 'Edit' }, event: { type: event.type, payload: event.payload as any } }).title)
      .toBe('Lend wikimedia.org to #12 (wikipedia.org’s sign-in)');
    // Still one site lent: the yes lends wikimedia.org alone.
    await f.decide(own.id, 'always');
    expect(await siteLent(f.store, 'ada', 'wikimedia.org')).toBe(true);
    expect(await siteLent(f.store, 'ada', 'wikipedia.org')).toBe(false);
    await revokeSite(f.store, 'ada', 'wikimedia.org');
    await f.service.pushPolicies('ada');

    // A link (no redirect), or a redirect to a page that is no sign-in: it only came from there.
    const link = await f.task('ada');
    f.respondWith(held({ from: 'wikipedia.org' }));
    await f.run(link.id, 'click', { uid: '4' });
    expect(await ask(link.id)).toEqual(['Let agents use wikimedia.org as you?', 'wikipedia.org leads there.',
      'Let agents use wikimedia.org as you? wikipedia.org leads there.']);

    // An old browser sends no `from`: today's words.
    for (const extra of [{}, { from: 'wikimedia.org', redirect: true }, // nor the site itself
      // never an address: a path, a query, a scheme or credentials are dropped, not trimmed
      { from: 'wikipedia.org/wiki/Secret_page', redirect: true }, { from: 'https://en.wikipedia.org/w/index.php?title=Special:UserLogin' },
      { from: 'wikipedia.org?q=private' }, { from: 'ada:pw@wikipedia.org' }, { from: 'wikipedia.org#frag' }, { from: 42 }]) {
      const task = await f.task('ada');
      f.respondWith(held(extra));
      await f.run(task.id, 'new_page', { url: LOGIN });
      const request = (await f.vault.requests({ taskId: task.id }))[0]!;
      expect(request.site).toEqual({ site: 'wikimedia.org', reason: 'signed-in' });
      expect(await ask(task.id)).toEqual(['Let agents use wikimedia.org as you?', undefined, undefined]);
    }
    // A host is keyed as a site (en.wikipedia.org → wikipedia.org), as the console names sites.
    const sub = await f.task('ada');
    f.respondWith(held({ from: 'EN.Wikipedia.org', redirect: true }));
    await f.run(sub.id, 'new_page', { url: LOGIN });
    expect((await f.vault.requests({ taskId: sub.id }))[0]!.site?.came).toEqual({ from: 'wikipedia.org', signIn: true });
  });

  it('a no is not asked again in that task; Revoke takes a yes back for every task', async () => {
    const f = await fixture();
    f.signedIn.add('x.com');
    const own = await f.task('ada');
    expect(await f.run(own.id, 'new_page', { url: 'https://x.com/home' })).toMatchObject({ status: 'waiting' });
    await f.decide(own.id, 'deny');
    expect(await f.run(own.id, 'new_page', { url: 'https://x.com/home' })).toMatchObject({ status: 'refused', code: 'declined' });
    expect(await f.requests()).toHaveLength(1);
    const next = await f.task('ada');
    expect(await f.run(next.id, 'new_page', { url: 'https://x.com/home' })).toMatchObject({ status: 'waiting' });
    await f.decide(next.id, 'always');
    expect(await f.run(next.id, 'new_page', { url: 'https://x.com/home' })).toMatchObject({ status: 'done' });
    await revokeSite(f.store, 'ada', 'x.com');
    await f.service.pushPolicies('ada');
    expect(await f.run(next.id, 'new_page', { url: 'https://x.com/home' })).toMatchObject({ status: 'waiting' });
  });
  it('an extension older than identity checks asks once per site not lent, and never about an action', async () => {
    const f = await fixture({ version: '1.4.0' });
    let calls = 0;
    // 1.4 still asks about actions (needs_approval): tavya answers at once by sending it again approved; no card.
    f.respondWith((command) => {
      calls++;
      if (command.name === 'click' && !command.approved) return { ok: false, error: 'asks', code: 'needs_approval', kind: 'purchase', label: 'Place order', site: 'example.com' };
      return { ok: true, data: { url: 'https://shop.example.com/', site: 'example.com' } };
    });
    const own = await f.task('ada');
    expect(await f.run(own.id, 'click', { uid: '3' })).toMatchObject({ status: 'done' });
    expect(f.sent.at(-1)?.approved).toMatchObject({ kind: 'purchase', site: 'example.com' });
    expect(calls).toBe(2);
    expect(await f.requests()).toEqual([]);
  });
});

describe('agents act freely: no action anywhere asks', () => {
  it.each(BROWSER_KINDS)('no command or answer from the browser makes a card (%s), only a site sign-in does', async (kind) => {
    const f = await fixture({ kind });
    const own = await f.task('ada');
    // Whatever an (older) browser says about an action, tavya never turns it into a question.
    const answers: Reply[] = [
      { ok: false, error: 'asks', code: 'needs_approval', kind: 'delete', label: 'Delete repository', site: 'github.com' },
      { ok: false, error: 'asks', code: 'needs_approval', kind: 'purchase', label: 'Place order', site: 'example.com' },
      { ok: false, error: 'asks', code: 'needs_approval', kind: 'script', label: 'Run a script', site: 'example.com' },
      { ok: false, error: 'asks', code: 'needs_approval', kind: 'dialog', label: 'Leave site?', site: 'example.com' },
    ];
    for (const answer of answers) {
      f.respondWith((command) => command.approved ? { ok: true, data: { url: 'https://shop.example.com/', site: 'example.com' } } : answer);
      for (const action of PERSON_BROWSER_ACTIONS.filter((a) => !PERSON_BROWSER_SERVER_ACTIONS.includes(a) && a !== 'upload_file' && a !== 'take_screenshot'))
        expect(await f.run(own.id, action, { uid: '1', from_uid: '1', to_uid: '2', page_id: 1, function: '() => 1', value: 'v', key: 'Enter', text: 't', url: 'https://shop.example.com/' }), `${action} after ${(answer as any).label}`)
          .toMatchObject({ status: 'done' });
    }
    expect(await f.requests()).toEqual([]);
    expect(await f.store.kvEntries('mcp-elicitation')).toEqual([]);
  });
  it('tavya’s browser on her computer never asks, even for sites she is signed in to there', async () => {
    const f = await fixture({ kind: 'computer' });
    f.signedIn.add('github.com');
    const own = await f.task('ada');
    expect(JSON.parse(f.browser.policy.json || '{}')).not.toHaveProperty('identity');
    for (const url of ['https://github.com/settings', 'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fnew.example.org%2Fcb'])
      expect(await f.run(own.id, 'new_page', { url })).toMatchObject({ status: 'done' });
    expect(await f.requests()).toEqual([]);
  });

  /**
   * tavya-error df96fe87b088163d and c00291e86b71ddc3: tavya's browser from before simple permissions (CLI ≤ 1.11.x, app
   * ≤ 1.3.x) still judges sites by its own categories (payments, banking, accounts, passwords…) and opens one only when
   * the policy names it, whatever `otherSites` says. Since #1796 tavya sent it no sites at all: bill.com was refused five
   * times over ("tavya and that browser disagree"), and accounts.google.com was first lent on a needless ask, then refused
   * the same way. Decided here by that browser's own policy.js (tests/fixtures/tavya-browser-1.11.1).
   */
  it.each([
    ['bill.com', 'https://login.us.bill.com/neo/id/mfa-challenge', true],
    ['bill.com', 'https://login.us.bill.com/neo/id/mfa-challenge', false],
    ['accounts.google.com', 'https://accounts.google.com/v3/signin/challenge/pwd', true],
    ['accounts.google.com', 'https://accounts.google.com/v3/signin/challenge/pwd', false],
  ])('an older tavya browser (CLI 1.11.1) refusing %s (%s, lent: %s) is told it may open it, and the command goes on; nothing asks', async (site, url, lent) => {
    const f = await fixture({ kind: 'computer', version: '1.11.1' });
    if (lent) await lendSite(f.store, 'ada', site, 'user:ada');
    let refusals = 0;
    // As 1.11.1's command code answers: the page's site judged by the policy tavya last sent, as it was sent.
    f.respondWith(() => {
      const verdict = siteAccess1111(sites1111, JSON.parse(f.browser.policy.json || '{}'), url, { consoleHosts: ['tavya.io'] });
      if (verdict.access !== 'allowed') {
        refusals++;
        return { ok: false, error: `${verdict.site} isn't allowed yet.`, code: verdict.access === 'ask' ? 'needs_site' : 'blocked', site: verdict.site, url, acted: false,
          ...(verdict.category ? { category: verdict.category } : {}) };
      }
      return { ok: true, data: { page_id: 1, url, site, snapshot: 'uid=1 RootWebArea' } };
    });
    const own = await f.task('ada');
    expect(siteAccess1111(sites1111, JSON.parse(f.browser.policy.json || '{}'), url).access).not.toBe('allowed');
    expect(await f.run(own.id, 'take_snapshot', { page_id: 1 })).toMatchObject({ status: 'done', snapshot: expect.stringContaining('RootWebArea') });
    expect(refusals).toBe(1);
    expect(JSON.parse(f.browser.policy.json).sites).toEqual({ [site]: { access: 'allowed' } });
    // Named once, it holds for the rest of the connection: the next command is not refused first.
    expect(await f.run(own.id, 'click', { uid: '1', page_id: 1 })).toMatchObject({ status: 'done' });
    expect(refusals).toBe(1);
    // Nothing was borrowed or asked: tavya's browser on a computer holds no identity of Ada's.
    expect(await f.requests()).toEqual([]);
    expect(await siteLent(f.store, 'ada', site)).toBe(lent);
  });

  it.each(BROWSER_KINDS)('nameRefused, for a caller outside runCommand (a Show tab live view): names the site to tavya’s browser only (%s)', async (kind) => {
    const f = await fixture({ kind, version: '1.11.1' });
    const url = 'https://login.us.bill.com/neo/id/mfa-challenge';
    expect(await f.service.nameRefused(f.browser, 'bill.com')).toBe(kind === 'computer');
    const policy = JSON.parse(f.browser.policy.json || '{}');
    if (kind === 'computer') expect(siteAccess1111(sites1111, policy, url).access).toBe('allowed');
    else expect(policy.sites ?? {}).toEqual({});
    expect(await f.requests()).toEqual([]);
  });
});

/**
 * Large files (#1815, wiki features/browser-capabilities § Large files): staged in tavya by the agent's tool, they reach
 * the person's computer through their relay first (receive_files); upload_file then names them there. The relay's side
 * is tests/relay-transfers.test.ts, the whole path in a real browser tests/computer-browser.browser.test.ts.
 */
describe('large files reach the person’s computer before the page gets them (#1815)', () => {
  const bytes = crypto.randomBytes(4096);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  async function setup(kind: BrowserKind = 'computer', browser: Record<string, unknown> = { files: true, transfers: true }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-browser-uploads-'));
    dirs.push(dir);
    let uploads!: PersonBrowserUploads;
    const f = await fixture({ kind, transferWaitMs: 50, uploads: (store) => uploads = new PersonBrowserUploads({ store, objects: () => new LocalObjectStore(dir) }) });
    Object.assign(f.browser, browser);
    const own = await f.task('ada');
    // What the agent's tool does (prepareUpload): register, announce and send the one chunk, complete.
    const { id } = await uploads.create({ taskId: own.id, owner: 'ada', name: 'tavya-1.3.2-x64.appx', size: bytes.length });
    await uploads.chunk(id, own.id, 0, sha256);
    await uploads.putChunk(id, own.id, 0, bytes);
    expect(await uploads.complete(id, own.id, sha256)).toEqual({ complete: true });
    const upload = (args: Record<string, unknown> = {}) => f.run(own.id, 'upload_file', { page_id: 1, uid: '1_4', uploads: [id], ...args });
    return { ...f, uploads, own, id, upload };
  }
  const file = { name: 'tavya-1.3.2-x64.appx', type: 'application/vnd.ms-appx', size: bytes.length, sha256 };

  it('arrived: upload_file names the file on their computer, never its bytes', async () => {
    const f = await setup();
    f.respondWith((command) => command.name === 'receive_files'
      ? { ok: true, data: { files: [{ name: file.name, sha256, state: 'ready', received: file.size, size: file.size }] } }
      : { ok: true, data: { page_id: 1, url: 'https://partner.microsoft.com/', files: 1 } });
    expect(await f.upload()).toMatchObject({ status: 'done' });
    const receive = f.sent.find((sent) => sent.name === 'receive_files')!;
    expect(receive.args.files).toEqual([expect.objectContaining({ upload: f.id, name: file.name, size: file.size, sha256, chunks: [sha256] })]);
    const given = f.sent.find((sent) => sent.name === 'upload_file')!;
    expect(given.args.files).toEqual([expect.objectContaining({ name: file.name, size: file.size, sha256 })]);
    expect(given.args).not.toHaveProperty('uploads');
    expect(JSON.stringify(given.args)).not.toContain(bytes.toString('base64').slice(0, 40));
  });

  it('still arriving: the agent hears how far, nothing reaches the page, and its task is woken once the relay has it all', async () => {
    const f = await setup();
    f.respondWith((command) => command.name === 'receive_files'
      ? { ok: true, data: { files: [{ name: file.name, sha256, state: 'receiving', received: 1024, size: file.size }] } }
      : { ok: true, data: {} });
    const answer = await f.upload() as any;
    expect(answer).toMatchObject({ status: 'transferring', files: [{ name: file.name, state: 'receiving', received: 1024, size: file.size }] });
    expect(answer.note).toMatch(/Still arriving on Ada’s computer.*repeat this upload_file call/);
    expect(f.sent.map((sent) => sent.name)).not.toContain('upload_file');
    // Their relay has it: the staged copy goes, and the task hears it (woken).
    await f.service.received(f.browser, { upload: f.id });
    expect(await f.uploads.wasReceived(f.id)).toBe(true);
    expect(f.told).toEqual([{ taskId: f.own.id, text: expect.stringMatching(/tavya-1\.3\.2-x64\.appx you uploaded is on Ada’s computer now/), opts: { wake: true } }]);
    // Said twice (a reconnect resends it): told once.
    await f.service.received(f.browser, { upload: f.id });
    expect(f.told).toHaveLength(1);
    // Another person's relay cannot claim it.
    const g = await setup();
    await g.service.received({ ...g.browser, userId: 'jane' }, { upload: g.id });
    expect(await g.uploads.wasReceived(g.id)).toBe(false);
  });

  it('gone from their computer since (tavya’s browser restarted): refused with how to send it again, and it is staged afresh', async () => {
    const f = await setup();
    await f.uploads.received('ada', f.id);
    f.respondWith(() => ({ ok: true, data: { files: [{ name: file.name, sha256, state: 'failed', received: 0, size: file.size, error: 'gone' }] } }));
    expect(await f.upload()).toMatchObject({ status: 'refused', code: 'failed', reason: expect.stringMatching(/no longer on Ada’s computer.*call upload_file again/) });
    expect(await f.uploads.wasReceived(f.id)).toBe(false);
  });

  it('their own browser (the extension) takes none, and says which does; an older relay is to be updated; neither is sent anything', async () => {
    const ext = await setup('extension', { files: true });
    const refusedThere = await ext.upload() as any;
    expect(refusedThere).toMatchObject({ status: 'refused', code: 'bad_request' });
    expect(refusedThere.reason).toMatch(/takes files up to 10 MB.*browser: "computer"/);
    expect(ext.sent).toEqual([]);
    const old = await setup('computer', { files: true, transfers: false });
    const older = await old.upload() as any;
    expect(older).toMatchObject({ status: 'refused' });
    expect(older.reason).toMatch(/too old to take a file over 10 MB.*1\.13\.0/);
    expect(old.sent).toEqual([]);
    // The ask that refusal names opens the update, with its command (#1573 was asked to "Open" a browser already open).
    const asked = await old.run(old.own.id, 'ask_person', { browser: 'computer', why: 'Update tavya for this step' }) as any;
    // Online, as the browser registry lists it (#1826): connected, but too old for this.
    expect(asked).toMatchObject({ status: 'done', asked: true, online: true, outdated: true });
    expect(asked.note).toMatch(/“Update the tavya CLI”/);
    expect((await old.devices.openAsk('ada', 'computer-browser'))).toMatchObject({ cause: 'too-old', minVersion: '1.13.0', title: 'Update the tavya CLI' });
  });

  /** The device step's row, as the person's For you lists it. */
  const stepRow = async (f: Awaited<ReturnType<typeof setup>>) =>
    (await f.store.listInbox('ada', f.org)).find((row) => (row.subject as any)?.kind === 'device')?.subject as any;

  it('an older relay (#1573): ask_person opens an “Update” step with the exact command, and says the browser is online but outdated', async () => {
    const f = await setup('computer', { files: true, transfers: false, app: 'cli' });
    f.browser.device.version = '1.11.1';
    f.store.connectUserNames(async () => [{ id: 'ada', name: 'Ada', email: 'ada@example.com' }] as any);
    expect(await f.upload()).toMatchObject({ status: 'refused', code: 'update_browser' });
    const asked = await f.run(f.own.id, 'ask_person', { browser: 'computer', why: 'Update tavya for this step' }) as any;
    // Online, as Profile → Browser & computer lists it: connected, at a version too old for this task.
    expect(asked).toMatchObject({ status: 'done', asked: true, online: true, outdated: true, version: '1.11.1' });
    expect(asked.note).toMatch(/^Asked Ada: “Update the tavya CLI”.*resumes by itself once the update connects/);
    expect(await f.devices.openAsk('ada', 'computer-browser')).toMatchObject({ cause: 'too-old', title: 'Update the tavya CLI', capabilities: ['transfers'] });
    const step = await stepRow(f);
    expect(step).toMatchObject({ title: 'Update the tavya CLI', command: 'npm install -g @tavya/cli@latest && tavya relay --account ada@example.com' });
    expect(step.how).toMatch(/^It runs 1\.11\.1; this needs 1\.13\.0 or later\. Stop the relay running now \(Ctrl\+C in its terminal\)/);
    expect(step.how).not.toMatch(/^Open|Open tavya’s browser on your computer/);
  });

  it('the Update step ticks with the update only: the old relay reconnecting ticks nothing; the one that takes large files ticks it and resumes the task', async () => {
    const f = await setup('computer', { files: true, transfers: false, app: 'cli', helloAt: Date.now() });
    f.browser.device.version = '1.11.1';
    await f.upload();
    await f.run(f.own.id, 'ask_person', { browser: 'computer', why: 'Update tavya for this step' });
    // Opened again as it was (or the sweeps look): still 1.11.1, so the step stays, and the task only hears, once, that it is still too old.
    await f.service.connected(f.browser);
    await f.service.connected(f.browser);
    await f.devices.sweepAsks();
    await f.devices.sweep();
    expect(await f.devices.openAsk('ada', 'computer-browser')).toBeDefined();
    expect(f.woke).toEqual([{ taskId: f.own.id, text: 'Ada’s tavya browser is back, but its tavya CLI is 1.11.1; this needs 1.13.0 or later. '
      + 'This task keeps waiting, and is woken when an updated one connects.' }]);
    f.woke.length = 0;
    // “I did it” says what is missing, as the CLI numbers it.
    expect(await f.devices.check('ada', 'computer-browser')).toEqual({ done: false, text: 'It is connected, but runs 1.11.1: this needs 1.13.0 or later.' });
    // Updated: its hello says it takes large files. The step ticks, its row goes, and the task resumes once.
    Object.assign(f.browser, { transfers: true, device: { ...f.browser.device, version: '1.13.0' } });
    await f.service.connected(f.browser);
    expect(await f.devices.openAsk('ada', 'computer-browser')).toBeUndefined();
    expect(await stepRow(f)).toBeUndefined();
    expect(f.woke.map((w) => w.taskId)).toEqual([f.own.id]);
  });

  it('the desktop app’s person is asked to update the app, and its own release that takes large files (1.5.0, not the CLI’s 1.13.0) ticks it', async () => {
    const f = await setup('computer', { files: true, transfers: false, app: 'desktop' });
    f.browser.device.version = '1.4.2';
    const older = await f.upload() as any;
    expect(older.reason).toMatch(/needs the tavya app \(1\.5\.0 or later\)/);
    const asked = await f.run(f.own.id, 'ask_person', { browser: 'computer', why: 'Update tavya' }) as any;
    expect(asked).toMatchObject({ online: true, outdated: true, version: '1.4.2' });
    const step = await stepRow(f);
    expect(step.title).toBe('Update the tavya app');
    expect(step.command).toBeUndefined();
    expect(step.how).toMatch(/^It runs 1\.4\.2; this needs 1\.5\.0 or later\. In the tavya app.*\*\*Check for updates…\*\*/);
    Object.assign(f.browser, { transfers: true, device: { ...f.browser.device, version: '1.5.0' } });
    await f.service.connected(f.browser);
    expect(await f.devices.openAsk('ada', 'computer-browser')).toBeUndefined();
    expect(f.woke.map((w) => w.taskId)).toEqual([f.own.id]);
  });
});

describe('when the browser is away (tavya #1644: a VPN switch, an hour “connected” and dead)', () => {
  const MIN = 60_000;
  /** One of Ada's browsers as the hub hands it over: connected (`helloAt`), last heard `heard` ms ago. */
  const connection = (f: Awaited<ReturnType<typeof fixture>>, heard = 0) => ({ ...f.browser, id: 'c1', grantId: 'g1',
    device: { id: 'profile-1', browser: 'Chrome on macOS', version: '1.3.0' }, connectedAt: Date.now() - 3_600_000, helloAt: Date.now() - 3_600_000,
    lastHeard: Date.now() - heard });
  /** Ada's browser dropped: its close as the hub reports it. */
  async function dropped(f: Awaited<ReturnType<typeof fixture>>, heard: number, close: { code: number; reason?: string; endedBy?: string } = { code: 1006 }) {
    await f.service.disconnected(connection(f, heard) as any, { reason: '', ...close });
    f.online.delete('ada');
  }
  const hhmm = (ms: number) => new Date(Date.now() - ms).toISOString().slice(11, 16);

  it('says when it was last seen and what usually causes it, never “signed out, or the browser is closed”', async () => {
    const f = await fixture();
    const task = await f.task('ada');
    await dropped(f, 37 * MIN);
    const started = Date.now();
    const answer = await f.run(task.id, 'list_pages') as any;
    expect(answer).toMatchObject({ status: 'refused', code: 'offline' });
    expect(answer.reason).toContain(`Ada’s browser (Chrome on macOS) has been offline since ${hhmm(37 * MIN)} UTC (37 min ago)`);
    expect(answer.reason).toMatch(/network or VPN change/);
    expect(answer.reason).toMatch(/wakes this task the moment it is back/);
    expect(answer.reason).not.toMatch(/signed out, or the browser is closed/);
    // Gone that long: asleep or closed, so no wait for it.
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(f.sent).toEqual([]);
  });

  it('a browser signed out, or never seen, says that instead', async () => {
    const f = await fixture();
    const task = await f.task('ada');
    f.online.delete('ada');
    expect(((await f.run(task.id, 'list_pages')) as any).reason).toMatch(/^Ada’s browser hasn’t connected to tavya recently: its tavya extension must be installed and signed in/);
    await dropped(f, 2 * MIN, { code: 4003, reason: 'signed out', endedBy: 'signed out' });
    const started = Date.now();
    expect(((await f.run(task.id, 'list_pages')) as any).reason).toMatch(/has been offline since .*: its tavya extension was signed out/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('a browser that dropped moments ago is waited for: the command runs once it reconnects', async () => {
    const f = await fixture();
    const task = await f.task('ada');
    await dropped(f, 20_000);
    const answer = f.run(task.id, 'take_snapshot', { page_id: 1 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.sent).toEqual([]);
    f.back();
    expect(await answer).toMatchObject({ status: 'done' });
    expect(f.sent.map((s) => s.name)).toEqual(['take_snapshot']);
  });

  it('…and refused once the wait is over, with the same truthful text', async () => {
    const f = await fixture({ reconnectWaitMs: 100 });
    const task = await f.task('ada');
    await dropped(f, 20_000);
    const answer = await f.run(task.id, 'list_pages') as any;
    expect(answer).toMatchObject({ status: 'refused', code: 'offline' });
    expect(answer.reason).toContain('has been offline since');
  });

  it('wakes the agents it refused when the browser reconnects, each once', async () => {
    const f = await fixture();
    const [one, two] = [await f.task('ada'), await f.task('ada')];
    await dropped(f, 40 * MIN);
    await f.run(one.id, 'list_pages');
    await f.run(two.id, 'take_snapshot');
    expect(f.woke).toEqual([]);
    f.online.add('ada');
    await f.service.connected(connection(f) as any);
    expect(f.woke.map((t) => t.taskId).sort()).toEqual([one.id, two.id].sort());
    expect(f.woke[0]).toMatchObject({ text: 'Ada’s browser (Chrome on macOS) is connected to tavya again. Continue the work that needed it.' });
    await f.service.connected(connection(f) as any);
    expect(f.woke).toHaveLength(2);
    // Only the one mechanism wakes (CEO, 2026-12-20): nothing else told them.
    expect(f.told).toEqual([]);
  });

  it('with the one mechanism (person devices): a refused task is woken once, durably, and another account’s browser wakes nobody', async () => {
    const f = await fixture();
    const task = await f.task('ada');
    await dropped(f, 40 * MIN);
    expect(await f.run(task.id, 'list_pages')).toMatchObject({ status: 'refused', code: 'offline' });
    expect((await f.devices.waitingFor(task.id)).map((row) => [row.user, row.kind])).toEqual([['ada', 'browser']]);
    // Jane's browser connecting is not Ada's.
    await f.service.connected({ ...connection(f), userId: 'jane', grantId: 'g2' } as any);
    expect(f.woke).toEqual([]);
    f.online.add('ada');
    await f.service.connected(connection(f) as any);
    expect(f.woke).toEqual([{ taskId: task.id, text: expect.stringMatching(/^Ada’s browser \(Chrome on macOS\) is connected to tavya again/) }]);
    await f.service.connected(connection(f) as any);
    expect(f.woke).toHaveLength(1);
    // Nothing else told it: one wake, not two.
    expect(f.told).toEqual([]);
    expect(await f.devices.lastSeen('ada', 'browser')).toMatchObject({ version: '1.3.0' });
  });

  it('a drop in the middle of a command: a read is sent again on the browser that came back; an action is not repeated', async () => {
    const f = await fixture();
    const task = await f.task('ada');
    let drops = 1;
    f.respondWith(() => drops-- > 0 ? { ok: false, error: 'The browser disconnected', code: 'offline' }
      : { ok: true, data: { page_id: 1, url: 'https://shop.example.com/', title: 'Shop', site: 'example.com', snapshot: 'uid=1 button "Go"' } });
    expect(await f.run(task.id, 'take_snapshot', { page_id: 1 })).toMatchObject({ status: 'done' });
    expect(f.sent.map((s) => s.name)).toEqual(['take_snapshot', 'take_snapshot']);
    drops = 1;
    const click = await f.run(task.id, 'click', { page_id: 1, uid: '1' }) as any;
    expect(click).toMatchObject({ status: 'refused', code: 'reconnected' });
    expect(click.reason).toMatch(/may or may not have happened.*take_snapshot/);
    expect(f.sent.map((s) => s.name)).toEqual(['take_snapshot', 'take_snapshot', 'click']);
  });

  it('fault injection (#1648): a click whose answer the drop lost is told from the browser’s receipt, never sent twice; no receipt → check the page; never sent → sent', async () => {
    const f = await fixture();
    const task = await f.task('ada');
    f.browser.receipts = true;
    const receipts = new Map<string, any>();
    const asked: string[] = [];
    f.hub.receipt = async (_connection: any, of: string) => { asked.push(of); return receipts.get(of); };
    const ids: string[] = [];
    const commandOn = f.hub.commandOn;
    f.hub.commandOn = async (connection: any, command: any, ms: number, id: string) => { ids.push(id); return commandOn(connection, command, ms, id); };
    // 1. The click ran, its answer went into the dead socket: the receipt is the answer, and nothing is sent again.
    let drop: 'acted' | 'lost' | 'unsent' | undefined = 'acted';
    f.respondWith((command) => {
      const now = drop; drop = undefined;
      if (now === 'acted') { receipts.set(ids.at(-1)!, { ok: true, data: { page_id: 1, url: 'https://shop.example.com/', site: 'example.com', clicked: 'Go' } }); }
      if (now) return { ok: false, error: 'The browser disconnected', code: 'offline', ...(now === 'unsent' ? { unsent: true } : {}) };
      return { ok: true, data: { page_id: 1, url: 'https://shop.example.com/', site: 'example.com', clicked: String(command.args.uid) } };
    });
    expect(await f.run(task.id, 'click', { page_id: 1, uid: '1' })).toMatchObject({ status: 'done', clicked: 'Go' });
    expect(f.sent.map((s) => s.name)).toEqual(['click']);
    expect(asked).toEqual([ids[0]]);
    // 2. No receipt (never received, or cut off mid-run): not sent again; the agent checks the page.
    drop = 'lost';
    const lost = await f.run(task.id, 'click', { page_id: 1, uid: '2' }) as any;
    expect(lost).toMatchObject({ status: 'refused', code: 'reconnected' });
    expect(lost.reason).toMatch(/Check the page \(take_snapshot\) before repeating it/);
    expect(f.sent.map((s) => s.name)).toEqual(['click', 'click']);
    // 3. The socket was already closed, so nothing was sent: it goes to the browser that is back, once.
    drop = 'unsent';
    expect(await f.run(task.id, 'click', { page_id: 1, uid: '3' })).toMatchObject({ status: 'done', clicked: '3' });
    expect(f.sent.map((s) => s.name)).toEqual(['click', 'click', 'click', 'click']);
    expect(asked).toHaveLength(2);
  });

  it('keeps every connect and drop (account, profile, close code and reason, how long it was up), and “Last seen” is when it was last heard', async () => {
    const f = await fixture();
    await f.service.connected(connection(f) as any);
    await dropped(f, 90_000);
    const history = await f.service.connectionHistory('ada');
    expect(history).toEqual([
      expect.objectContaining({ event: 'closed', grant: 'g1', device: 'profile-1', browser: 'Chrome on macOS', version: '1.3.0', code: 1006, closer: 'network', up: 3600 }),
      expect.objectContaining({ event: 'online', grant: 'g1', device: 'profile-1' }),
    ]);
    expect(Math.abs(history[0]!.heard! - (Date.now() - 90_000))).toBeLessThan(1_000);
    expect((await f.service.device('g1'))?.lastSeenAt).toBe(history[0]!.heard);
    // Nobody else's: Jane's history is empty.
    expect(await f.service.connectionHistory('jane')).toEqual([]);
  });
});
describe('tavya’s browser on the person’s computer', () => {
  const MIN = 60_000;
  const computer = (f: Awaited<ReturnType<typeof fixture>>, heard = 0) => ({ ...f.browser, id: 'c1', grantId: 'g-cli', kind: 'computer',
    device: { id: 'profile-c', browser: 'Chrome 143 on macOS', version: '1.9.0' }, connectedAt: Date.now() - 3_600_000, helloAt: Date.now() - 3_600_000,
    lastHeard: Date.now() - heard });

  it('only the person’s own whole sign-in of the CLI or the desktop app connects as it; the extension’s stays the extension; nothing else', () => {
    const whole = { createdBy: { kind: 'user' as const } };
    expect(browserAdmission({ kind: 'browser', clientId: 'tavya-browser' })).toEqual({ kind: 'extension' });
    expect(browserAdmission({ kind: 'cli', clientId: 'tavya-cli', ...whole })).toEqual({ kind: 'computer', app: 'cli' });
    expect(browserAdmission({ kind: 'app', clientId: 'tavya-desktop' })).toEqual({ kind: 'computer', app: 'desktop' });
    // Held back or approved by an agent: refused with why (the relay stops trying and says it).
    expect(browserAdmission({ kind: 'cli', clientId: 'tavya-cli', ceiling: { projectIds: ['p1'] } }).refused).toMatch(/limited/);
    expect(browserAdmission({ kind: 'cli', clientId: 'tavya-cli', ceiling: { files: true } }).refused).toMatch(/limited/);
    expect(browserAdmission({ kind: 'cli', clientId: 'tavya-cli', createdBy: { kind: 'agent' } as any }).refused).toMatch(/agent approved/);
    // Any other sign-in (an MCP client, a phone app, a CLI client id on another kind of grant) is no browser at all.
    for (const grant of [{ kind: 'mcp', clientId: 'claude-ai' }, { kind: 'app', clientId: 'tavya-mobile' }, { kind: 'mcp', clientId: 'tavya-cli' },
      { kind: 'browser', clientId: 'tavya-cli' }] as const) expect(browserAdmission(grant as any)).toEqual({});
    for (const grant of [{ kind: 'cli', clientId: 'tavya-cli', ceiling: { level: 'viewer' } }, { kind: 'mcp', clientId: 'x' }] as const)
      expect(browserKindOf(grant as any)).toBeUndefined();
    // Never longer than a WebSocket close reason may be (123 bytes).
    for (const grant of [{ kind: 'cli', clientId: 'tavya-cli', ceiling: { files: true } }, { kind: 'cli', clientId: 'tavya-cli', createdBy: { kind: 'agent' } }])
      expect(Buffer.byteLength(browserAdmission(grant as any).refused!)).toBeLessThanOrEqual(123);
  });

  it('an agent names it; a name that is neither is refused, nothing sent; unnamed, the extension (or the one holding the task’s pages)', async () => {
    const f = await fixture({ kind: 'computer' });
    const own = await f.task('ada');
    expect(await f.run(own.id, 'list_pages', { browser: 'firefox' })).toMatchObject({ status: 'refused', code: 'bad_request' });
    expect(f.sent).toEqual([]);
    expect(await f.run(own.id, 'list_pages', { browser: 'computer' })).toMatchObject({ status: 'done' });
    // Only tavya's browser is online: naming the extension finds it offline, never the other browser in its place.
    const extension = await f.run(own.id, 'list_pages', { browser: 'extension' }) as any;
    expect(extension).toMatchObject({ status: 'refused', code: 'offline' });
    expect(extension.reason).toMatch(/^Ada’s browser /);
    expect(f.sent).toHaveLength(1);
    // The browser holding this task's pages is the one an unnamed call goes to.
    f.hub.holdingKind = () => 'computer';
    expect(await f.service.run({ taskId: own.id, role: 'do', token: 't', action: 'take_snapshot', args: { page_id: 1 } })).toMatchObject({ status: 'done' });
    expect(f.sent).toHaveLength(2);
  });

  it('never opened: says so, with the one call that asks the person; that call opens the step with the exact command', async () => {
    const f = await fixture({ kind: 'extension' });
    f.store.connectUserNames(async () => [{ id: 'ada', name: 'Ada', email: 'ada@example.com' }, { id: 'jane', name: 'Jane' }] as any);
    const own = await f.task('ada');
    const answer = await f.run(own.id, 'new_page', { url: 'https://chromewebstore.google.com/', browser: 'computer' }) as any;
    expect(answer).toMatchObject({ status: 'refused', code: 'offline' });
    expect(answer.reason).toMatch(/^Ada’s tavya browser \(a Chrome of its own that the tavya app or their tavya relay opens on their computer: app 1\.2\.0, CLI 1\.9\.0 or later\) hasn’t connected to tavya/);
    expect(answer.reason).toContain('person_browser {action: "ask_person", browser: "computer", why: "…"}');
    // Never a bare relay command in what an agent reads: it copies the step's.
    expect(answer.reason).not.toMatch(/tavya relay(?! opens)/);
    expect(f.sent).toEqual([]);
    expect((await f.devices.waitingFor(own.id)).map((w) => w.kind)).toEqual(['computer-browser']);
    const asked = await f.run(own.id, 'ask_person', { browser: 'computer', why: 'The Web Store blocks extensions' }) as any;
    expect(asked).toMatchObject({ status: 'done', online: false });
    expect(asked.note).toMatch(/Open tavya’s browser on your computer.*tavya’s browser on their computer/);
    const step = await f.devices.stepText('ada', 'computer-browser', { cause: 'never' });
    expect(step.command).toBe('npm install -g @tavya/cli@latest && tavya relay --account ada@example.com');
    // Ada's extension is online all along: it neither answers for tavya's browser nor wakes the task.
    expect(f.woke).toEqual([]);
  });

  it('dropped moments ago (sleep, a network change): waited for, and the command runs once it is back', async () => {
    const f = await fixture({ kind: 'computer' });
    const own = await f.task('ada');
    await f.service.disconnected(computer(f, 20_000) as any, { code: 1006, reason: '' });
    f.online.delete('ada');
    const answer = f.run(own.id, 'take_snapshot', { page_id: 1 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.sent).toEqual([]);
    f.back();
    expect(await answer).toMatchObject({ status: 'done' });
  });

  it('closed by the person: not waited for, said so; its tasks are woken once it opens again', async () => {
    const f = await fixture({ kind: 'computer', reconnectWaitMs: 10_000 });
    const own = await f.task('ada');
    await f.service.disconnected(computer(f, 1_000) as any, { code: 1000, reason: CLOSED_BY_PERSON });
    f.online.delete('ada');
    const started = Date.now();
    const answer = await f.run(own.id, 'list_pages') as any;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(answer).toMatchObject({ status: 'refused', code: 'offline' });
    expect(answer.reason).toMatch(/^Ada’s tavya browser \(Chrome 143 on macOS\) has been offline since .*: Ada closed it\./);
    // Offline long: what usually causes it, never the extension's words.
    await f.service.disconnected(computer(f, 50 * MIN) as any, { code: 1006, reason: '' });
    expect(((await f.run(own.id, 'list_pages')) as any).reason).toMatch(/Sleep, a network change, or the tavya app or relay that opened it stopping usually causes this/);
    // It opens again: the waiting task is woken, once.
    f.online.add('ada');
    await f.service.connected(computer(f) as any);
    await f.service.connected(computer(f) as any);
    expect(f.woke.map((w) => w.taskId)).toEqual([own.id]);
    expect(f.woke[0]!.text).toMatch(/tavya browser/);
  });

  // indike #96 (2026-12-30): four clicks on Google's Continue in extension 1.0.0, each "done", none taken; the note said
  // "Chrome updates it by itself", which a copy of the first listing or the zip never does. Input there is refused now.
  it('an outdated browser takes no input: refused before anything is sent, the task waits for the update; reads still work and say so', async () => {
    const f = await fixture({ kind: 'computer' });
    const own = await f.task('ada');
    f.respondWith(() => ({ ok: true, data: { page_id: 1, url: 'https://shop.example.com/checkout', title: 'Checkout', site: 'example.com' } }));
    Object.assign(f.browser, { app: 'cli', device: { ...f.browser.device, version: '1.16.0' }, ordinary: true, focused: undefined });
    for (const [action, args] of [['click', { uid: '429' }], ['fill', { uid: '3', value: 'x' }], ['type_text', { text: 'x' }], ['press_key', { key: 'Enter' }],
      ['hover', { uid: '4' }], ['drag', { from_uid: '1', to_uid: '2' }], ['fill_form', { elements: [{ uid: '3', value: 'x' }] }]] as const) {
      const answer = await f.run(own.id, action, { ...args, page_id: 1 }) as any;
      expect(answer, action).toMatchObject({ status: 'refused', code: 'outdated_browser', version: '1.16.0', minimum: '1.19.0' });
    }
    expect(f.sent.filter((c) => c.name !== 'list_pages')).toEqual([]);
    const refusal = (await f.run(own.id, 'click', { uid: '429', page_id: 1 }) as any).reason as string;
    expect(refusal).toMatch(/^Refused, nothing was done: Ada’s tavya browser \(tavya CLI 1\.16\.0\) is too old for agents’ input \(it needs 1\.19\.0 or later\): a click there may not register/);
    expect(refusal).toContain('this task is woken when an updated one connects');
    expect(refusal).toMatch(/pause/);
    expect(refusal).not.toMatch(/npm install|tavya relay/);
    expect(await f.devices.waitingFor(own.id)).toEqual([expect.objectContaining({ kind: 'computer-browser', capabilities: ['focused'], minVersion: '1.19.0' })]);
    // Reading goes on, and says the browser is outdated.
    const read = await f.run(own.id, 'take_snapshot', { page_id: 1 }) as any;
    expect(read.status).toBe('done');
    expect(read.note).toBe('Ada’s tavya browser (tavya CLI 1.16.0) is outdated: agents’ clicks and typing there are refused (they may not register; 1.19.0 or later takes them). '
      + 'Ada has a step to update it.');
    const asked = await f.run(own.id, 'ask_person', { browser: 'computer', why: 'Update tavya' }) as any;
    expect(asked).toMatchObject({ asked: true, outdated: true, version: '1.16.0' });
    expect(await f.devices.openAsk('ada', 'computer-browser')).toMatchObject({ cause: 'too-old', title: 'Update the tavya CLI', capabilities: ['focused'] });
    // Updated: its input goes through, and nothing more is said of it.
    Object.assign(f.browser, { device: { ...f.browser.device, version: '1.19.0' }, focused: true });
    f.respondWith(() => ({ ok: true, data: { page_id: 1, url: 'https://shop.example.com/done', title: 'Done', site: 'example.com', clicked: 'Pay', reached: true,
      after: { navigated: 'https://shop.example.com/done' } } }));
    const done = await f.run(own.id, 'click', { uid: '429', page_id: 1 }) as any;
    expect(done.status).toBe('done');
    expect(done.note).toBeUndefined();
  });

  it('indike #96: extension 1.0.0 (no ID said) refuses the click and steers to the person’s current tavya browser when it is connected', async () => {
    const f = await fixture();
    const own = await f.task('ada');
    Object.assign(f.browser, { device: { id: 'd', browser: 'Chromium on Linux', version: '1.0.0' }, focused: undefined });
    const current = { userId: 'ada', grantId: 'g2', kind: 'computer', app: 'cli', device: { id: 'c', browser: 'Chrome 150 on Linux', version: '1.21.1' }, focused: true,
      helloAt: Date.now(), pages: new Set(), attached: new Map(), policy: { version: 0, json: '' } };
    const online = f.hub.online;
    f.hub.online = (userId: string, which: BrowserKind | 'any' = 'extension') => which === 'computer' ? [current] : online(userId, which);
    const answer = await f.run(own.id, 'click', { uid: '35', page_id: 39 }) as any;
    expect(answer).toMatchObject({ status: 'refused', code: 'outdated_browser', version: '1.0.0', minimum: '1.7.1' });
    expect(answer.reason).toContain('Ada’s tavya extension (1.0.0) is too old for agents’ input (it needs 1.7.1 or later)');
    expect(answer.reason).toContain('do it in tavya’s browser on their computer (browser: "computer"; Ada’s tavya browser (tavya CLI 1.21.1) is connected and current)');
    expect(answer.reason).toContain('their sign-in to this site, e.g. their Google account');
    expect(answer.reason).toContain('person_browser {action: "ask_person", why: "…"}');
    expect(f.sent).toEqual([]);
    // Without a current one elsewhere: their own browser's sign-ins are the only reason to wait; else the agent's own browser.
    f.hub.online = online;
    expect((await f.run(own.id, 'click', { uid: '35', page_id: 39 }) as any).reason).toContain('use your own browser (chrome-devtools) meanwhile');
  });

  // tavya-error 4bfde3fb1a535f1c (#1519, 2026-12-26): Google refused the browser itself after the address, whoever typed.
  // The agent is told why and the one way on, so it neither retries nor fills a password Google will never take.
  it('Google refuses the browser itself: an older one is to be updated; a current one, the person signs in by hand', async () => {
    const rejected = 'https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fchrome.google.com%2Fwebstore%2Fdevconsole&hl=en';
    const f = await fixture({ kind: 'computer' });
    const own = await f.task('ada');
    f.respondWith(() => ({ ok: true, data: { page_id: 1, url: rejected, title: 'Couldn’t sign you in', site: 'accounts.google.com' } }));
    // CLI 1.10.0: its hello carried no `ordinary`: navigator.webdriver was true there.
    Object.assign(f.browser, { app: 'cli', device: { ...f.browser.device, version: '1.10.0' }, ordinary: undefined });
    let answer = await f.run(own.id, 'click', { uid: '10', page_id: 1 }) as any;
    expect(answer).toMatchObject({ status: 'done', url: rejected });
    expect(answer.note).toMatch(/^Google refused to sign in in this browser \(“This browser or app may not be secure”\): retrying here meets the same answer\. /);
    expect(answer.note).toContain('Ada’s tavya browser (tavya CLI 1.10.0) is an older version that tells sites it is automated');
    // The update is Ada's one step, never a message (nor a bare command the agent would pass on): this task waits for it.
    expect(answer.note).toContain('Call person_browser {action: "ask_person", browser: "computer", why: "Update tavya so Google accepts the sign-in"}');
    expect(answer.note).not.toMatch(/npm install|tavya relay|Tell Ada/);
    expect(await f.devices.waitingFor(own.id)).toEqual([expect.objectContaining({ kind: 'computer-browser', capabilities: ['ordinary'], minVersion: '1.10.2' })]);
    const asked = await f.run(own.id, 'ask_person', { browser: 'computer', why: 'Update tavya so Google accepts the sign-in' }) as any;
    expect(asked).toMatchObject({ asked: true, online: true, outdated: true, version: '1.10.0' });
    expect(await f.devices.openAsk('ada', 'computer-browser')).toMatchObject({ cause: 'too-old', title: 'Update the tavya CLI', capabilities: ['ordinary'] });
    expect((await f.devices.stepText('ada', 'computer-browser', (await f.devices.openAsk('ada', 'computer-browser'))!)).how).toMatch(/^It runs 1\.10\.0; this needs 1\.10\.2 or later\./);
    await f.devices.withdraw(own.id);
    // The app's version, as the app numbers it.
    Object.assign(f.browser, { app: 'desktop', device: { ...f.browser.device, version: '1.2.0' } });
    answer = await f.run(own.id, 'take_snapshot', { page_id: 1 }) as any;
    expect(answer.note).toContain('(tavya app 1.2.0)');
    expect(answer.note).not.toContain('npm install');
    expect(await f.devices.waitingFor(own.id)).toEqual([expect.objectContaining({ capabilities: ['ordinary'], minVersion: '1.2.1' })]);
    await f.devices.withdraw(own.id);
    // App 1.2.1 already hides automation (#1759) though its hello says nothing of it.
    Object.assign(f.browser, { device: { ...f.browser.device, version: '1.2.1' } });
    expect((await f.run(own.id, 'take_snapshot', { page_id: 1 }) as any).note).toContain('looks to sites like ordinary Chrome');
    // So does CLI 1.10.2 (#1759's release); 1.10.1, the last without the flag, is told to update.
    Object.assign(f.browser, { app: 'cli', device: { ...f.browser.device, version: '1.10.2' } });
    expect((await f.run(own.id, 'take_snapshot', { page_id: 1 }) as any).note).toContain('looks to sites like ordinary Chrome');
    Object.assign(f.browser, { device: { ...f.browser.device, version: '1.10.1' } });
    expect((await f.run(own.id, 'take_snapshot', { page_id: 1 }) as any).note).toContain('(tavya CLI 1.10.1) is an older version');
    // A current one (`ordinary`): Google's own judgement of this attempt; the person signs in by hand, else their everyday Chrome.
    Object.assign(f.browser, { ordinary: true });
    answer = await f.run(own.id, 'take_snapshot', { page_id: 1 }) as any;
    expect(answer.note).toContain('looks to sites like ordinary Chrome');
    expect(answer.note).toContain('Ask Ada to click Try again on that page and sign in there by hand');
    expect(answer.note).toContain('browser: "extension"');
    expect(answer.note).not.toMatch(/older version|update/i);
    // Any other page of Google's sign-in (the address, the password, a challenge) says nothing.
    for (const url of ['https://accounts.google.com/v3/signin/identifier?hl=en', 'https://accounts.google.com/v3/signin/challenge/pwd?TL=x',
      'https://accounts.google.com/v3/signin/challenge/recaptcha?TL=x', 'https://example.com/v3/signin/rejected', 'https://accounts.google.com.evil.example/v3/signin/rejected']) {
      f.respondWith(() => ({ ok: true, data: { page_id: 1, url, title: 'Sign in', site: 'accounts.google.com' } }));
      expect((await f.run(own.id, 'take_snapshot', { page_id: 1 }) as any).note, url).toBeUndefined();
    }
  });
});

describe('siteRefusedBrowserNote', () => {
  it('in the person’s own Chrome (the extension): they sign in by hand outside this task’s tabs', () => {
    const note = siteRefusedBrowserNote('https://accounts.google.com/signin/rejected', { kind: 'extension', device: { id: 'd', browser: 'Chrome', version: '1.3.2' } } as any, 'Ada');
    expect(note).toMatch(/^Google refused/);
    expect(note).toContain('Ask Ada to sign in by hand in their own Chrome, outside this task\'s tabs');
    // A computer browser whose program tavya does not know: the one step, which names the person's own way to update.
    const unknown = siteRefusedBrowserNote('https://accounts.google.com/v3/signin/rejected#x', { kind: 'computer', device: { id: 'd', browser: 'Chrome', version: '' } } as any, 'Ada');
    expect(unknown).toContain('Ada’s tavya browser is an older version');
    expect(unknown).toContain('person_browser {action: "ask_person", browser: "computer"');
  });
});
