import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { seal, open, newRecipientKey, keyId, isEnvelope, sealContext } from '../browser-extension/lib/seal.js';
import { fromChromeCookies, fitSession, rejectedAfterRestore, sessionBytes, MAX_SESSION_BYTES, SESSION_IN_PAGE } from '../browser-extension/lib/session.js';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { SignInHandovers } from '../src/platform/sign-in-handover.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { MAX_SEALED_BYTES } from '../src/domain/sign-in-handover.js';
import manifest from '../browser-extension/manifest.json' with { type: 'json' };
import sites from '../browser-extension/lib/sites.json' with { type: 'json' };
import { refusedSignIn } from '../browser-extension/lib/policy.js';

/**
 * Sign-in handover below the browser (wiki features/browser-extension § Sign-in
 * handover): sealing, which cookies are a site's, the size limit, the
 * "turned away" judgement, and who may give, use, list and take back one. The
 * real extension, prompt and task browser are tests/sign-in-handover.browser.test.ts.
 */
describe('sealing', () => {
  const session = { version: 1, capturedAt: 1, cookies: [{ name: 'sid', value: 'SECRET-VALUE', domain: 'shop.example', path: '/', secure: true, httpOnly: true }], storage: [] };
  it('opens only with the task computer’s key, for the same task, site and key', async () => {
    const key = await newRecipientKey();
    const context = { taskId: 'task_a', site: 'shop.example', kid: key.kid };
    const envelope = await seal(key.publicJwk, { session, site: 'shop.example', taskId: 'task_a' }, context);
    expect(isEnvelope(envelope)).toBe(true);
    expect(JSON.stringify(envelope)).not.toContain('SECRET-VALUE');
    expect(envelope.kid).toBe(await keyId(key.publicJwk));
    expect((await open(key.privateJwk, envelope, context)).session).toEqual(session);
    // Another task, another site, another key, or a changed byte: it does not open.
    await expect(open(key.privateJwk, envelope, { ...context, taskId: 'task_b' })).rejects.toThrow(/does not open here/);
    await expect(open(key.privateJwk, envelope, { ...context, site: 'other.example' })).rejects.toThrow(/does not open here/);
    const other = await newRecipientKey();
    await expect(open(other.privateJwk, envelope, { ...context, kid: other.kid })).rejects.toThrow(/sealed to another key/);
    await expect(open(other.privateJwk, { ...envelope, kid: other.kid }, { ...context, kid: other.kid })).rejects.toThrow(/does not open here/);
    const flipped = envelope.ct[5] === 'A' ? 'B' : 'A';
    await expect(open(key.privateJwk, { ...envelope, ct: envelope.ct.slice(0, 5) + flipped + envelope.ct.slice(6) }, context)).rejects.toThrow(/does not open here/);
  });

  it('refuses a key that does not match its id, or is not a P-256 public key', async () => {
    const key = await newRecipientKey();
    await expect(seal(key.publicJwk, {}, { taskId: 't', site: 's.example', kid: 'forged' })).rejects.toThrow(/does not match its id/);
    await expect(seal({ ...key.publicJwk, d: 'x' } as any, {}, { taskId: 't', site: 's.example', kid: key.kid })).rejects.toThrow(/P-256 public key/);
    expect(() => sealContext({ taskId: '', site: 's', kid: 'k' })).toThrow();
  });

  it('a session at the vault’s limit still fits one item once sealed (deflated, even of random values)', async () => {
    const key = await newRecipientKey();
    const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(600))).toString('base64url');
    const cookies = Array.from({ length: 200 }, (_, i) => ({ name: `c${i}`, value: random(), domain: 'shop.example', path: '/', secure: true, httpOnly: false }));
    const { saved } = fitSession({ version: 1, capturedAt: 1, cookies: cookies.slice(0, 1), storage: [{ origin: 'https://shop.example', localStorage: cookies.map((c) => [c.name, c.value]) as Array<[string, string]> }] });
    expect(sessionBytes(saved)).toBeLessThanOrEqual(MAX_SESSION_BYTES);
    const nearLimit = fitSession({ ...saved, storage: [{ origin: 'https://shop.example', localStorage: cookies.slice(0, 57).map((c) => [c.name, c.value]) as Array<[string, string]> }] }).saved;
    expect(sessionBytes(nearLimit)).toBeGreaterThan(40 * 1024);
    const envelope = await seal(key.publicJwk, { session: nearLimit, site: 'shop.example', taskId: 't' }, { taskId: 't', site: 'shop.example', kid: key.kid });
    expect(JSON.stringify(envelope).length).toBeLessThanOrEqual(MAX_SEALED_BYTES);
  });
});

describe('what a site’s sign-in is', () => {
  const now = Date.UTC(2026, 11, 4) ;
  it('keeps the site’s own cookies from chrome.cookies, never another site’s, partitioned or expired ones', () => {
    const chrome = [
      { name: 'sid', value: 'a', domain: 'app.shop.example', hostOnly: true, path: '/', secure: true, httpOnly: true, sameSite: 'lax', session: true },
      { name: 'pref', value: 'b', domain: '.shop.example', hostOnly: false, path: '/', secure: true, httpOnly: false, sameSite: 'no_restriction', session: false, expirationDate: now / 1000 + 3600 },
      { name: 'old', value: 'c', domain: '.shop.example', hostOnly: false, path: '/', secure: true, httpOnly: false, sameSite: 'unspecified', session: false, expirationDate: now / 1000 - 10 },
      { name: 'idp', value: 'd', domain: '.accounts.idp.example', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'none', session: true },
      { name: 'evil', value: 'e', domain: 'shop.example.evil.example', hostOnly: true, path: '/', secure: true, httpOnly: true, session: true },
      { name: 'chips', value: 'f', domain: 'shop.example', hostOnly: true, path: '/', secure: true, httpOnly: true, session: true, partitionKey: { topLevelSite: 'https://x.example' } },
    ];
    expect(fromChromeCookies(chrome, ['shop.example'], now)).toEqual([
      { name: 'sid', value: 'a', domain: 'app.shop.example', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
      { name: 'pref', value: 'b', domain: '.shop.example', path: '/', secure: true, httpOnly: false, sameSite: 'None', expires: now / 1000 + 3600 },
    ]);
  });

  it('the page script is one source for the server, the extension and the task’s computer', () => {
    expect(SESSION_IN_PAGE.startsWith('async function sessionInPage(')).toBe(true);
    expect(SESSION_IN_PAGE).not.toMatch(/__name|_\$\$|import\(/);
  });

  it('judges a restored sign-in turned away by the cookies the site removed or a sign-in page, not by a rotation', () => {
    const restored = [{ name: 'sid', value: 'a', domain: 'shop.example', path: '/', secure: true, httpOnly: true }];
    const base = { restored, before: 'https://shop.example/orders', domains: ['shop.example'] };
    expect(rejectedAfterRestore({ ...base, now: [{ name: 'sid', value: 'rotated', domain: 'shop.example', path: '/' }], after: 'https://shop.example/orders' })).toBeUndefined();
    expect(rejectedAfterRestore({ ...base, now: [], after: 'https://shop.example/orders' })).toMatch(/removed 1 of the 1/);
    expect(rejectedAfterRestore({ ...base, now: [{ name: 'sid', value: '', domain: 'shop.example', path: '/' }], after: 'https://shop.example/' })).toMatch(/removed/);
    expect(rejectedAfterRestore({ ...base, now: restored, after: 'https://shop.example/login?next=/orders' })).toMatch(/sign-in page/);
    expect(rejectedAfterRestore({ ...base, now: restored, after: 'https://accounts.idp.example/' })).toMatch(/went to accounts\.idp\.example/);
    expect(rejectedAfterRestore({ ...base, before: 'https://shop.example/login', now: restored, after: 'https://shop.example/login' })).toBeUndefined();
  });

  it('asks for cookies and one site’s access only at the click: optional, never granted up front', () => {
    const m = manifest as any;
    expect(m.permissions).not.toContain('cookies');
    expect(m.permissions).not.toContain('scripting');
    expect(m.optional_permissions.sort()).toEqual(['cookies', 'scripting']);
    expect(m).not.toHaveProperty('host_permissions');
    expect(m.commands._execute_action.suggested_key.default).toBe('Alt+Shift+Y');
  });
});

describe('who gives, uses, sees and takes back a sign-in', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

  async function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handover-')); dirs.push(dir);
    const store = await Store.create(':memory:');
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    await setRolloutStage(store, 'person-browser', 'on');
    const org = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' })).id;
    for (const user of ['ada', 'bob']) await store.setOrganizationMembership(org, user, 'member');
    const project = await store.createProject('Shop', {}, org);
    const task = async (userId: string, status = 'active') => {
      const record = await store.createTask({ projectId: project.id, title: `${userId}'s task`, workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
        createdBy: { kind: 'user', userId } } as any);
      await store.subscribeTask(record.id, { kind: 'user', userId });
      await store.saveView(record.id, { taskId: record.id, title: record.title, workflow: 'just-do', stage: 'do', status } as any);
      return record;
    };
    const told: Array<[string, string]> = [];
    const key = await newRecipientKey();
    const handovers = new SignInHandovers({ store, broker,
      // Stands in for the task's computer: its key is made here.
      taskComputer: async () => ({ world: { handle: { root: dir }, exec: async (_cmd: string, args: string[]) =>
        ({ code: 0, stderr: '', stdout: args[1] === 'key' ? JSON.stringify({ kid: key.kid, publicKey: key.publicJwk }) : JSON.stringify({ cleared: 1, pending: false }) }),
        writeFile: async () => undefined } as any, cdpUrl: 'http://127.0.0.1:9222', release: async () => undefined }),
      computerRunning: async () => true, tell: async (taskId, text) => { told.push([taskId, text]); },
      relayOnline: () => false, organizationEnabled: async () => true, consoleHosts: () => ['tavya.io', '127.0.0.1:4505'] });
    return { store, broker, org, project, task, handovers, told, key };
  }

  it('gives a sealed sign-in to the person’s own running task only; it is theirs, private, never revealed, and only that task reaches it', async () => {
    const { store, broker, org, task, handovers, told, key } = await setup();
    const mine = await task('ada'), other = await task('ada'), bobs = await task('bob'), ended = await task('ada', 'done');
    expect((await handovers.tasks('ada')).map((t) => t.id).sort()).toEqual([mine.id, other.id].sort());
    expect((await handovers.options('ada', 'https://www.shop.example/cart')).site).toBe('shop.example');
    await expect(handovers.options('ada', 'https://tavya.io/')).rejects.toThrow(/never given to an agent/);
    await expect(handovers.options('ada', 'chrome://settings')).rejects.toThrow(/Only a website/);
    await expect(handovers.key('ada', bobs.id)).rejects.toThrow(/acts for you/);
    await expect(handovers.key('ada', ended.id)).rejects.toThrow(/has ended/);

    const { kid, publicKey } = await handovers.key('ada', mine.id);
    expect(kid).toBe(key.kid);
    const context = { taskId: mine.id, site: 'shop.example', kid };
    const sealed = await seal(publicKey, { session: { version: 1, capturedAt: 1, cookies: [], storage: [] }, site: 'shop.example', taskId: mine.id }, context);
    await expect(handovers.give('ada', { taskId: mine.id, site: 'shop.example', scope: 'task' })).rejects.toThrow(/arrives sealed/);
    await expect(handovers.give('ada', { taskId: mine.id, site: 'shop.example', scope: 'task', sealed: { ...sealed, kid: 'old' } })).rejects.toThrow(/new key/);
    await expect(handovers.give('ada', { taskId: mine.id, site: 'example', scope: 'task', sealed })).rejects.toThrow();
    const { given } = await handovers.give('ada', { taskId: mine.id, site: 'shop.example', scope: 'task', sealed, from: 'Chrome on Linux' });
    expect(given).toMatchObject({ site: 'shop.example', scope: 'task', sealed: true, from: 'Chrome on Linux', task: { id: mine.id } });
    expect(told).toEqual([[mine.id, expect.stringContaining('use_session {"domain": "shop.example"}')]]);

    const item = (await VaultItems.personal(store, broker, 'ada').list())[0]!;
    expect(item).toMatchObject({ type: 'session', ownerUserId: 'ada', sharing: { visibility: 'private', ownTasks: 'allow' }, policy: { use: 'auto', reveal: 'never' },
      handover: { site: 'shop.example', taskId: mine.id, sealed: { kid } } });
    const reach = (taskId: string) => new VaultItems(store, broker, dirs[0], org, undefined, undefined, { taskId });
    expect((await reach(mine.id).findByDomain('shop.example')).map((i) => i.id)).toEqual([item.id]);
    expect(await reach(other.id).findByDomain('shop.example')).toEqual([]);
    expect(await reach(bobs.id).findByDomain('shop.example')).toEqual([]);
    expect((await reach(mine.id).access([], mine.id, item, 'use')).status).toBe('granted');
    expect((await reach(mine.id).access([], mine.id, item, 'reveal')).status).toBe('denied');
    expect((await reach(other.id).access([], other.id, item, 'use')).status).toBe('denied');

    // Giving again replaces it; a different site is another.
    await handovers.give('ada', { taskId: mine.id, site: 'shop.example', scope: 'task', sealed });
    expect((await handovers.list('ada')).length).toBe(1);
  });

  it('the same give sent again after a dropped answer (same giveId) is answered as the first, never made twice', async () => {
    const { store, task, handovers, key } = await setup();
    const { onceGiven } = await import('../src/platform/browser-connections.js');
    const mine = await task('ada');
    const sealed = await seal(key.publicJwk, { session: { version: 1, capturedAt: 1, cookies: [{ name: 'sid', value: 'v', domain: 'shop.example', path: '/' }], storage: [] },
      site: 'shop.example', taskId: mine.id }, { taskId: mine.id, site: 'shop.example', kid: key.kid });
    await handovers.key('ada', mine.id);
    let gives = 0;
    const give = () => { gives++; return handovers.give('ada', { taskId: mine.id, site: 'shop.example', scope: 'task', sealed, from: 'Chrome' }, 'user:ada'); };
    const first = await onceGiven(store, 'ada', 'give-0001-abc', give);
    const again = await onceGiven(store, 'ada', 'give-0001-abc', give);
    expect(again).toEqual(first);
    expect(gives).toBe(1);
    // Another person's same id is theirs; an old answer (past 10 min) is gone; no id: given each time.
    await onceGiven(store, 'bob', 'give-0001-abc', async () => { gives++; return { given: 'x' } as any; });
    expect(gives).toBe(2);
    await onceGiven(store, 'ada', 'give-0002-abc', give, Date.now() + 11 * 60_000);
    expect(await store.kvGet('handover:give:ada:give-0001-abc')).toBeUndefined();
    await onceGiven(store, 'ada', undefined, give);
    expect(gives).toBe(4);
    // Erased with the account.
    await (await import('../src/platform/browser-connections.js')).deleteBrowserConnectionData(store, 'ada');
    expect(await store.kvEntries('handover:give:ada:')).toEqual([]);
  });

  it('a resend arriving while the first give is still running awaits it: one sign-in, one answer', async () => {
    const { store } = await setup();
    const { onceGiven } = await import('../src/platform/browser-connections.js');
    let gives = 0;
    let finish!: (value: { given: string }) => void;
    const give = () => { gives++; return new Promise<{ given: string }>((resolve) => { finish = resolve; }); };
    const first = onceGiven(store, 'ada', 'give-0003-abc', give);
    const resend = onceGiven(store, 'ada', 'give-0003-abc', give);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gives).toBe(1);
    finish({ given: 'item_1' });
    expect(await first).toEqual({ given: 'item_1' });
    expect(await resend).toEqual({ given: 'item_1' });
    // Once settled, a later resend is answered from the kept answer, still without a second give.
    expect(await onceGiven(store, 'ada', 'give-0003-abc', give)).toEqual({ given: 'item_1' });
    expect(gives).toBe(1);
    // A first give that fails fails its resend too, and is not kept: the next one gives again.
    const failing = () => { gives++; return Promise.reject(new Error('sealed for another key')); };
    await expect(Promise.all([onceGiven(store, 'ada', 'give-0004-abc', failing), onceGiven(store, 'ada', 'give-0004-abc', failing)])).rejects.toThrow('another key');
    expect(gives).toBe(2);
    expect(await onceGiven(store, 'ada', 'give-0004-abc', async () => { gives++; return { given: 'item_2' }; })).toEqual({ given: 'item_2' });
    expect(gives).toBe(3);
  });

  it('“All my tasks” keeps the session itself, only the site’s, for every task of its owner', async () => {
    const { store, broker, org, task, handovers } = await setup();
    const mine = await task('ada'), other = await task('ada'), bobs = await task('bob');
    const cookie = (domain: string) => ({ name: 'sid', value: 'v', domain, path: '/', secure: true, httpOnly: true });
    await expect(handovers.give('ada', { taskId: mine.id, site: 'shop.example', scope: 'mine', session: { version: 1, capturedAt: 1, cookies: [cookie('.idp.example')], storage: [] } }))
      .rejects.toThrow(/other than shop\.example/);
    await expect(handovers.give('ada', { taskId: mine.id, site: 'shop.example', scope: 'mine', session: { version: 1, capturedAt: 1, cookies: [], storage: [{ origin: 'https://evil.example', localStorage: [['a', 'b']] }] } }))
      .rejects.toThrow(/storage of sites other/);
    await handovers.give('ada', { taskId: mine.id, site: 'shop.example', scope: 'mine', session: { version: 1, capturedAt: 1, cookies: [cookie('app.shop.example')], storage: [] } });
    const reach = (taskId: string) => new VaultItems(store, broker, dirs[0], org, undefined, undefined, { taskId });
    expect((await reach(other.id).findByDomain('shop.example')).length).toBe(1);
    expect(await reach(bobs.id).findByDomain('shop.example')).toEqual([]);
  });

  it('a task’s end deletes what was given to it; taking one back deletes it and signs its browser out; a list drops ended tasks’', async () => {
    const { store, broker, task, handovers } = await setup();
    const first = await task('ada'), second = await task('ada');
    const giveTo = async (taskId: string, site: string) => {
      const { kid, publicKey } = await handovers.key('ada', taskId);
      return handovers.give('ada', { taskId, site, scope: 'task', sealed: await seal(publicKey, {}, { taskId, site, kid }) });
    };
    await giveTo(first.id, 'shop.example');
    await giveTo(second.id, 'news.example');
    expect(await handovers.taskEnded(first.id)).toBe(1);
    expect((await handovers.list('ada')).map((g) => g.site)).toEqual(['news.example']);
    const [news] = await handovers.list('ada');
    expect(await handovers.revoke('ada', news!.itemId)).toEqual({ signedOut: true });
    await expect(handovers.revoke('bob', news!.itemId)).rejects.toThrow(/No such sign-in/);
    expect(await VaultItems.personal(store, broker, 'ada').list()).toEqual([]);
    // Given to a task that then ended without its world being destroyed (a lost world): gone from the list too.
    await giveTo(second.id, 'mail2.example');
    await store.saveView(second.id, { taskId: second.id, title: 't', workflow: 'just-do', stage: 'done', status: 'cancelled' } as any);
    expect(await handovers.list('ada')).toEqual([]);
  });

  it('warns about sites that tie a sign-in to its computer: known ones, and ones learned from restores', async () => {
    const { store, handovers } = await setup();
    expect(await handovers.risk('mail.google.com')).toMatchObject({ learned: false });
    expect(await handovers.risk('chase.com')).toMatchObject({ learned: false });
    expect(await handovers.risk('mybank.example')).toMatchObject({ learned: false });
    expect(await handovers.risk('shop.example')).toBeUndefined();
    await store.kvSet('handover:site:shop.example', JSON.stringify({ held: 0, rejected: 1 }));
    expect(await handovers.risk('shop.example')).toMatchObject({ learned: true });
    await store.kvSet('handover:site:shop.example', JSON.stringify({ held: 3, rejected: 1 }));
    expect(await handovers.risk('shop.example')).toBeUndefined();
  });

  it('never keeps a Google sign-in: one shared list says why, and the server refuses an older extension’s share with the same words', async () => {
    const { store, broker, task, handovers, told } = await setup();
    const reason = 'Google signs out a sign-in moved to another browser, and may sign you out here too.';
    // The one list (browser-extension/lib/sites.json via lib/policy.js), read by the extension and the server alike.
    for (const host of ['google.com', 'accounts.google.com', 'mail.google.com', 'google.co.uk', 'www.google.de', 'google.com.au', 'youtube.com',
      'm.youtube.com', 'gmail.com', 'blogger.com', 'www.blogger.com', 'thewindingnumber.blogspot.com'])
      expect(refusedSignIn(sites as any, host), host).toBe(reason);
    for (const host of ['googleapis.com', 'shop.example', 'mygoogle.com', 'google.example.com', 'notgoogle.de'])
      expect(refusedSignIn(sites as any, host), host).toBeUndefined();
    // What the extension is shown before anything is copied.
    expect(await handovers.options('ada', 'https://accounts.google.com/v3/signin')).toMatchObject({ site: 'google.com', risk: { reason, refused: true } });
    expect(await handovers.risk('blogger.com')).toEqual({ reason, learned: false, refused: true });
    expect(await handovers.risk('chase.com')).not.toHaveProperty('refused');

    // An older extension (personal-website#9's) still offers Give and sends one: refused with the same words, nothing kept, nobody told.
    const mine = await task('ada');
    const { kid, publicKey } = await handovers.key('ada', mine.id);
    const session = { version: 1, capturedAt: Date.now(), storage: [],
      cookies: [{ name: '__Secure-1PSID', value: 'x', domain: '.google.com', path: '/', secure: true, httpOnly: true }] };
    const sealed = await seal(publicKey, { session, site: 'google.com', taskId: mine.id }, { taskId: mine.id, site: 'google.com', kid });
    await expect(handovers.give('ada', { taskId: mine.id, site: 'google.com', scope: 'task', sealed })).rejects.toThrow(reason);
    await expect(handovers.give('ada', { taskId: mine.id, site: 'blogger.com', scope: 'mine',
      session: { ...session, cookies: [{ ...session.cookies[0], domain: '.blogger.com' }] } })).rejects.toThrow(reason);
    expect(await VaultItems.personal(store, broker, 'ada').list()).toEqual([]);
    expect(told).toEqual([]);
  });
});
