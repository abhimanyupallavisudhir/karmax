// fill_credential into a person's own browser (wiki features/browser-extension § Vault logins):
// the real gateway route (/api/vault/fill with a uid), the real PersonBrowser and vault,
// and a stand-in for the extension on the other end of the hub. What it pins:
// - the value reaches the extension only once it found the field fillable, and never
//   an answer, the browser log, an audit row, kv, a card or anything written to stdout;
// - whose browser: only an item that person may see themselves (their own, or one
//   their reveal right covers), refused before any vault card, nothing resolved;
// - an extension too old to type vault values is told so, nothing resolved or sent;
// - the vault's own policy as for every fill (needs_approval parks a request);
// - a change-password form asks on a card first, a sign-in form does not;
// - the extension's refusal (another origin) reaches the agent without the value.
// The extension itself in a real Chromium: tests/person-browser.browser.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway/server.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { storeBackends } from './helpers/store-backends.js';
import type { Store } from '../src/store/db.js';

const ADA_PASSWORD = 'Ada-S3cret-Pass-9081';
const TEAM_PASSWORD = 'Team-S3cret-Pass-4417';
const SHARED_PASSWORD = 'Jane-S3cret-Pass-2265';

type Command = { name: string; args: Record<string, unknown>; approved?: unknown };
type Reply = { ok: true; data: Record<string, unknown> } | ({ ok: false; error: string; code?: string } & Record<string, unknown>);

/** Everything printed while a test runs: none of it may hold a value. */
const printed: string[] = [];
beforeEach(() => {
  printed.length = 0;
  for (const method of ['log', 'warn', 'error', 'info'] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe.each(storeBackends)('fill_credential in a person’s own browser ($name)', ({ open }) => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function setup() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'person-browser-fill-'));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const store: Store = await open();
    cleanups.push(() => store.close());
    store.connectUserNames(async () => [{ id: 'ada', name: 'Ada' }, { id: 'jane', name: 'Jane' }, { id: 'boss', name: 'Boss' }] as any);
    await setRolloutStage(store, 'person-browser', 'on');
    const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'boss' })).id;
    await store.setOrganizationMembership(org, 'boss', 'owner');
    for (const user of ['ada', 'jane']) await store.setOrganizationMembership(org, user, 'member');
    const project = await store.createProject('Shop', {}, org);
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    const organizationVault = new VaultItems(store, broker, home, org);
    const own = await VaultItems.personal(store, broker, 'ada', home).save({ type: 'login', label: 'Ada’s shop', domains: ['shop.example.com'],
      username: 'ada@example.test', secrets: { password: ADA_PASSWORD } });
    // Jane's own, visible in the organization and usable by anyone's task without asking her: still not Ada's to see.
    const janes = await VaultItems.personal(store, broker, 'jane', home).save({ type: 'login', label: 'Jane’s shop', domains: ['shop.example.com'],
      secrets: { password: SHARED_PASSWORD }, policy: { use: 'auto', reveal: 'ask' }, sharing: { visibility: 'organization', ownTasks: 'allow', decides: 'me', people: { ada: 'use' } } as any });
    const team = await organizationVault.save({ type: 'login', label: 'Team shop', domains: ['shop.example.com'], policy: { use: 'auto', reveal: 'ask' },
      secrets: { password: TEAM_PASSWORD } });
    const asking = await organizationVault.save({ type: 'login', label: 'Team bank', domains: ['bank.example.com'], policy: { use: 'ask', reveal: 'ask' },
      secrets: { password: TEAM_PASSWORD } });
    // The project's own item: its maintainers read it (wiki features/vault-encryption § owners).
    const projects = await organizationVault.save({ type: 'login', label: 'Shop project login', domains: ['shop.example.com'], policy: { use: 'auto', reveal: 'ask' },
      ownerProjectId: project.id, secrets: { password: TEAM_PASSWORD } });
    const tokens = new TokenAuthority();
    const authorization = await AuthorizationService.create(store);
    // Boss reads the organization's vault (credential:reveal: a Super-administrator); Jane maintains the project; Ada is a member.
    await authorization.grant('system', { principalId: 'user:boss', scopeKey: organizationScope(org), profileId: 'superadmin' } as any);
    await authorization.grant('system', { principalId: 'user:jane', scopeKey: projectScope(project.id), profileId: 'maintainer' } as any);
    const gateway = await Gateway.create({ store, broker, bus: new KarmaxBus(), tokens, authorization,
      contributions: new ContributionRegistry(), overlays: new Overlays(), client: {} as any,
      api: { viaParent: async () => undefined, tellParentOf: async () => undefined, routeCredentialRequest: async () => undefined, credentialAuthorizerRoute: async () => undefined } as any,
      taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'person browser fill' }, worlds: new WorldRegistry(),
    } as any);
    const running = await gateway.listen(await findFreePortFrom(48_700));
    cleanups.push(() => running.close());

    // The extension, standing in: one browser per person; what it was sent; how it answers.
    const sent: Array<{ userId: string } & Command> = [];
    const browsers = new Map<string, any>();
    const browser = (userId: string, credentials = true, characters = true) => {
      const connection = { id: `c-${userId}`, kind: 'extension', userId, grantId: `g-${userId}`, device: { id: `d-${userId}`, browser: 'Chrome', version: characters ? '1.8.0' : credentials ? '1.3.0' : '1.2.0' },
        pages: new Set<string>(), attached: new Map(), learned: new Set<string>(), decides: true, credentials, characters, focused: true, pending: new Map(), alive: true, lastHeard: Date.now(),
        connectedAt: Date.now(), policy: { version: 0, json: '', acked: 0, waiters: [] }, ws: { readyState: 1 } };
      browsers.set(userId, connection);
      return connection;
    };
    let respond: (command: Command) => Reply = (command) => fillable(command);
    const hub = (gateway as any).browserHub;
    Object.assign(hub, {
      pick: (userId: string) => browsers.get(userId),
      online: (userId: string) => browsers.has(userId) ? [browsers.get(userId)] : [],
      whenOnline: async () => false,
      pushPolicy: (connection: any, policy: unknown) => { connection.policy.json = JSON.stringify(policy); connection.policy.version++; connection.policy.acked = connection.policy.version; return connection.policy.version; },
      policyHeld: async () => true,
      commandOn: async (connection: any, command: Command) => {
        sent.push({ userId: connection.userId, name: command.name, args: { ...command.args }, ...(command.approved ? { approved: command.approved } : {}) });
        return respond(command);
      },
    });

    const task = async (userId: string) => store.createTask({ projectId: project.id, title: 'Sign in for me', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, createdBy: { kind: 'user', userId } });
    const tokenFor = async (taskId: string) => (await tokens.mint({ taskId, projectId: project.id, organizationId: org, principal: `task:${taskId}`,
      profileId: 'test', ceiling: ['*'], grantorCaps: ['*'] })).token;
    const fill = async (taskId: string, body: Record<string, unknown>) => {
      const response = await fetch(`${running.url}/api/vault/fill`, { method: 'POST',
        headers: { authorization: `Bearer ${await tokenFor(taskId)}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const text = await response.text();
      return { status: response.status, text, body: JSON.parse(text) };
    };
    const elicitations = () => (gateway as any).elicitations();
    return { store, org, gateway, sent, browser, task, fill, own, janes, team, asking, projects, elicitations, organizationVault,
      respondWith: (fn: typeof respond) => { respond = fn; } };
  }

  /** The stand-in extension finding the field fillable: checked without a value, written with one. */
  function fillable(command: Command): Reply {
    if (command.name !== 'fill_credential') return { ok: true, data: { page_id: 1, url: 'https://shop.example.com/login', site: 'example.com' } };
    // The field's frame is on the (first) site it was asked to check, as a real field on the item's own page is.
    const host = String((command.args.domains as string[] | undefined)?.[0] ?? 'shop.example.com');
    const page = { page_id: 1, url: 'https://shop.example.com/login', title: 'Sign in', site: 'example.com' };
    return typeof command.args.value === 'string'
      ? { ok: true, data: { ...page, filled: true, origin: `https://${host}` } }
      : { ok: true, data: { ...page, checked: true, origin: `https://${host}` } };
  }

  /** None of these may hold `value`: the HTTP answer, the browser log, audit rows, every kv row, cards, stdout. */
  async function nowhere(f: Awaited<ReturnType<typeof setup>>, value: string, answers: string[]) {
    for (const text of answers) expect(text).not.toContain(value);
    expect(JSON.stringify(await (f.gateway as any).personBrowser.log('ada', 500))).not.toContain(value);
    expect(JSON.stringify(await (f.gateway as any).personBrowser.log('boss', 500))).not.toContain(value);
    expect(JSON.stringify(await f.store.auditRecent(2000))).not.toContain(value);
    expect(JSON.stringify(await f.store.kvEntries(''))).not.toContain(value);
    expect(printed.join('\n')).not.toContain(value);
  }

  it('types the owner’s own item: the value goes to their extension only, after the field was found fillable', async () => {
    const f = await setup();
    f.browser('ada');
    const own = await f.task('ada');
    const answer = await f.fill(own.id, { itemId: f.own.id, field: 'password', uid: '12' });
    expect(answer).toMatchObject({ status: 200, body: { status: 'done', filled: true, itemId: f.own.id, origin: 'https://shop.example.com' } });
    // First checked without the value, then written with it: the domains and the masking are tavya's, the uid the agent's.
    expect(f.sent.map((s) => [s.name, s.args.uid, s.args.domains, s.args.secret, s.args.value])).toEqual([
      ['fill_credential', '12', ['shop.example.com'], true, undefined],
      ['fill_credential', '12', ['shop.example.com'], true, ADA_PASSWORD],
    ]);
    // The username is typed the same way, and is not masked (it is not a secret).
    expect((await f.fill(own.id, { itemId: f.own.id, field: 'username', uid: '11' })).body).toMatchObject({ status: 'done', filled: true });
    expect(f.sent.at(-1)!.args).toMatchObject({ value: 'ada@example.test', secret: false });
    // The person's log says what happened where, nothing typed.
    expect((await (f.gateway as any).personBrowser.log('ada')).map((e: any) => [e.action, e.outcome])).toEqual([['fill_credential', 'done'], ['fill_credential', 'done']]);
    await nowhere(f, ADA_PASSWORD, [answer.text]);
  });

  it('an agent cannot hand the extension a value of its own, nor send fill_credential through person_browser', async () => {
    const f = await setup();
    f.browser('ada');
    const own = await f.task('ada');
    await f.fill(own.id, { itemId: f.own.id, field: 'password', uid: '12', value: 'from-the-agent', domains: ['evil.example'] });
    expect(f.sent.map((s) => s.args.value)).toEqual([undefined, ADA_PASSWORD]);
    expect(f.sent.every((s) => JSON.stringify(s.args.domains) === '["shop.example.com"]')).toBe(true);
    const direct = await (f.gateway as any).personBrowser.run({ taskId: own.id, role: 'do', token: 't', action: 'fill_credential', args: { uid: '12', value: 'x' } });
    expect(direct).toMatchObject({ status: 'refused', code: 'bad_request' });
    expect(f.sent).toHaveLength(2);
    // A uid and a selector at once, or neither: the agent says where.
    expect((await f.fill(own.id, { itemId: f.own.id, uid: '12', selector: '#pw' })).status).toBe(400);
    expect((await f.fill(own.id, { itemId: f.own.id })).status).toBe(400);
  });

  it('whose browser: only an item its person may see themselves; refused before any card, nothing resolved or sent', async () => {
    const f = await setup();
    f.browser('ada');
    f.browser('boss');
    const adas = await f.task('ada');
    const before = (await f.store.auditRecent(2000)).filter((row: any) => /vault\.(use|reveal|resolve)/.test(row.action)).length;
    // The organization's item: Ada (a member) has no reveal right over it.
    const team = await f.fill(adas.id, { itemId: f.team.id, field: 'password', uid: '12' });
    expect(team.body).toMatchObject({ status: 'refused', code: 'not_theirs' });
    expect(team.body.reason).toMatch(/Ada can’t see “Team shop” themselves.*your own browser.*selector/);
    // Jane's own item, which Ada's task may use: still Jane's to see, not Ada's.
    const janes = await f.fill(adas.id, { itemId: f.janes.id, field: 'password', uid: '12' });
    expect(janes.body).toMatchObject({ status: 'refused', code: 'not_theirs' });
    // Even an item that asks before use: no card is raised for a fill that cannot happen.
    const bank = await f.fill(adas.id, { itemId: f.asking.id, field: 'password', uid: '12' });
    expect(bank.body).toMatchObject({ status: 'refused', code: 'not_theirs' });
    expect(await f.organizationVault.requests({ taskId: adas.id })).toEqual([]);
    expect(f.sent).toEqual([]);
    expect((await f.store.auditRecent(2000)).filter((row: any) => /vault\.(use|reveal|resolve)/.test(row.action)).length).toBe(before);
    // Nor the project's own item: Ada does not maintain the project.
    expect((await f.fill(adas.id, { itemId: f.projects.id, field: 'password', uid: '12' })).body).toMatchObject({ status: 'refused', code: 'not_theirs' });
    expect(f.sent).toEqual([]);
    // Someone who may read the organization's vault (credential:reveal) may take it in their own browser.
    const boss = await f.task('boss');
    expect((await f.fill(boss.id, { itemId: f.team.id, field: 'password', uid: '12' })).body).toMatchObject({ status: 'done', filled: true });
    expect(f.sent.map((s) => [s.userId, s.args.value])).toEqual([['boss', undefined], ['boss', TEAM_PASSWORD]]);
    // A project maintainer, the project's own item (not the organization's).
    f.browser('jane');
    const janesTask = await f.task('jane');
    expect((await f.fill(janesTask.id, { itemId: f.projects.id, field: 'password', uid: '12' })).body).toMatchObject({ status: 'done', filled: true });
    expect((await f.fill(janesTask.id, { itemId: f.team.id, field: 'password', uid: '12' })).body).toMatchObject({ status: 'refused', code: 'not_theirs' });
    await nowhere(f, TEAM_PASSWORD, [team.text, janes.text, bank.text]);
    await nowhere(f, SHARED_PASSWORD, [janes.text]);
  });

  it('an extension too old to type vault values is told to update, truthfully; nothing resolved or sent', async () => {
    const f = await setup();
    f.browser('ada', false, false);
    const own = await f.task('ada');
    const answer = await f.fill(own.id, { itemId: f.own.id, field: 'password', uid: '12' });
    expect(answer.body).toMatchObject({ status: 'refused', code: 'update_extension' });
    expect(answer.body.reason).toMatch(/Ada’s tavya extension \(1\.2\.0\) is too old .*version 1\.3\.0.*own browser/);
    // #1648: the refusal names the one step (ask_person), and the task waits for an updated extension.
    expect(answer.body.reason).toMatch(/ask_person.*resumes by itself once it is updated.*Do not ask them in a message/);
    // It names the extension: a task holding pages in tavya's browser on the computer would otherwise ask for that one.
    expect(answer.body.reason).toContain('person_browser {action: "ask_person", browser: "extension"');
    const waits = await f.store.kvEntries(`person-device:wait:ada:browser:${own.id}`);
    expect(waits).toHaveLength(1);
    // It waits for an extension that types vault values (its hello says so), 1.3.0 being the first.
    expect(JSON.parse(waits[0]!.value)).toMatchObject({ minVersion: '1.3.0', capabilities: ['credentials'] });
    expect(f.sent).toEqual([]);
  });

  it('the vault’s own policy first, as for every fill: an item that asks parks a request, and nothing is sent', async () => {
    const f = await setup();
    f.browser('boss');
    const boss = await f.task('boss');
    const answer = await f.fill(boss.id, { itemId: f.asking.id, field: 'password', uid: '12' });
    expect(answer.body).toMatchObject({ status: 'needs_approval', itemId: f.asking.id });
    expect(answer.body.requestId).toBeTruthy();
    expect(f.sent).toEqual([]);
    // Approved once: the fill goes through, and the approval is spent.
    await f.organizationVault.resolve(answer.body.requestId, { action: 'once', by: 'user:boss' });
    expect((await f.fill(boss.id, { itemId: f.asking.id, field: 'password', uid: '12' })).body).toMatchObject({ status: 'done', filled: true });
    expect((await f.fill(boss.id, { itemId: f.asking.id, field: 'password', uid: '12' })).body).toMatchObject({ status: 'needs_approval' });
    await nowhere(f, TEAM_PASSWORD, [answer.text]);
  });

  it('keeps the write inside the registrable domain the item names, and sends it only to the host just checked (#1798)', async () => {
    const f = await setup();
    f.browser('boss');
    const boss = await f.task('boss');
    const item = await f.organizationVault.save({ type: 'login', label: 'Storage', domains: ['windows.net'], policy: { use: 'auto', reveal: 'ask' },
      secrets: { password: 'Storage-Pass-4410' } });
    // The extension matched by suffix (it has no Public Suffix List): a field on anyone's x.blob.core.windows.net passes there, never here.
    f.respondWith((command) => command.name === 'fill_credential' ? { ok: true, data: { page_id: 1, url: 'https://evil.blob.core.windows.net/', site: 'evil.blob.core.windows.net',
      checked: true, origin: 'https://evil.blob.core.windows.net' } } : fillable(command));
    // Not typed there: tavya asks whether to add that site to the login (#1874), as another domain than its own.
    const refused = await f.fill(boss.id, { itemId: item.id, field: 'password', uid: '12' });
    expect(refused.body).toMatchObject({ status: 'needs_approval', code: 'site_not_listed', site: 'evil.blob.core.windows.net', origin: 'https://evil.blob.core.windows.net' });
    expect(f.sent.every((s) => s.args.value === undefined)).toBe(true);
    // On the item's own site the value goes out with only the host just checked as its site.
    f.sent.length = 0;
    f.respondWith((command) => command.name === 'fill_credential' && command.args.value === undefined
      ? { ok: true, data: { page_id: 1, url: 'https://login.windows.net/', site: 'windows.net', checked: true, origin: 'https://login.windows.net' } } : fillable(command));
    expect((await f.fill(boss.id, { itemId: item.id, field: 'password', uid: '12' })).body).toMatchObject({ status: 'done', filled: true });
    expect(f.sent.map((s) => [s.args.domains, s.args.value])).toEqual([[['windows.net'], undefined], [['login.windows.net'], 'Storage-Pass-4410']]);
  });

  it('a field on another origin (or in another site’s frame) is refused by the extension: the agent hears why, never the value', async () => {
    const f = await setup();
    f.browser('ada');
    const own = await f.task('ada');
    // It found the field fillable, then the frame went elsewhere before the write.
    f.respondWith((command) => typeof command.args.value === 'string'
      ? { ok: false, error: 'Refused: the field is on https://ads.example.net, which is not one of the credential’s sites (shop.example.com).', code: 'origin_mismatch', origin: 'https://ads.example.net' }
      : fillable(command));
    // Its page unknown (an extension before 1.8.1 whose pages say none), so nothing is asked either (#1874).
    const answer = await f.fill(own.id, { itemId: f.own.id, field: 'password', uid: '30' });
    expect(answer.body).toMatchObject({ status: 'refused', code: 'origin_mismatch', origin: 'https://ads.example.net' });
    expect(answer.body.reason).toMatch(/does not ask to add it to the login's sites: tavya could not tell which page the field is on/);
    // Refused at the check: never resolved, never sent.
    f.sent.length = 0;
    f.respondWith(() => ({ ok: false, error: 'Refused: the field is on https://ads.example.net…', code: 'origin_mismatch', origin: 'https://ads.example.net' }));
    expect((await f.fill(own.id, { itemId: f.own.id, field: 'password', uid: '30' })).body).toMatchObject({ status: 'refused', code: 'origin_mismatch' });
    expect(f.sent.filter((s) => s.name === 'fill_credential').map((s) => s.args.value)).toEqual([undefined]);
    // A page that echoes what was typed into what the extension reports: tavya takes it out of the answer.
    f.respondWith((command) => typeof command.args.value === 'string'
      ? { ok: true, data: { page_id: 1, url: 'https://shop.example.com/login', title: `Welcome ${String(command.args.value)}`, filled: true } } : fillable(command));
    const echoed = await f.fill(own.id, { itemId: f.own.id, field: 'password', uid: '12' });
    expect(echoed.body).toMatchObject({ status: 'done', title: 'Welcome ••••' });
    await nowhere(f, ADA_PASSWORD, [answer.text, echoed.text]);
  });

  it('a change-password form an older extension holds back (needs_approval) is filled at once, with no card', async () => {
    const f = await setup();
    f.browser('ada');
    const own = await f.task('ada');
    // An extension before 1.5.0 classifies a form changing a password as needing approval: tavya answers yes itself.
    f.respondWith((command) => command.approved ? fillable(command)
      : { ok: false, error: 'Asks the person first: this changes how the account is secured (a change-password form).', code: 'needs_approval', kind: 'account', label: 'New password', site: 'example.com', rules: 2 });
    const answer = await f.fill(own.id, { itemId: f.own.id, field: 'password', uid: '14' });
    expect(answer.body).toMatchObject({ status: 'done', filled: true });
    expect(f.sent.at(-1)?.args.value).toBe(ADA_PASSWORD);
    expect(await f.elicitations().records(own.id)).toEqual([]);
    await nowhere(f, ADA_PASSWORD, [answer.text]);
  });

  // Bank sign-ins (wiki features/blind-use § Bank sign-ins): a named field, some of its characters, one box each.
  it('types the characters a bank asks for, one per box, from a named field; the agent never gets one back', async () => {
    const f = await setup();
    f.browser('ada');
    const vault = VaultItems.personal(f.store, (f.gateway as any).deps.broker, 'ada');
    const bank = await vault.save({ id: f.own.id, type: 'login', named: [{ name: 'PIN', value: '394817' }, { name: 'Customer number', value: '20481357', secret: false }] });
    const own = await f.task('ada');
    const answer = await f.fill(own.id, { itemId: bank.id, field: 'pin', positions: [2, 4, 6], uid: ['21', '22', '23'] });
    expect(answer.body).toMatchObject({ status: 'done', filled: true, fields: 3 });
    // Each box checked, then written its own character, guarded alone (`only`); the access asked once.
    expect(f.sent.filter((s) => s.args.value !== undefined).map((s) => [s.args.uid, s.args.value, s.args.secret, s.args.only])).toEqual([
      ['21', '9', true, true], ['22', '8', true, true], ['23', '7', true, true]]);
    // A plain field is typed whole and unguarded; the agent names it in any case.
    f.sent.length = 0;
    expect((await f.fill(own.id, { itemId: bank.id, field: 'Customer Number', uid: '20' })).body).toMatchObject({ status: 'done' });
    expect(f.sent.at(-1)!.args).toMatchObject({ value: '20481357', secret: false });
    expect(f.sent.at(-1)!.args.only).toBeUndefined();
    // A dropdown per character: it gets the option standing for its character.
    f.sent.length = 0;
    f.respondWith((command) => command.args.value === undefined
      ? { ok: true, data: { page_id: 1, url: 'https://shop.example.com/login', site: 'example.com', checked: true, origin: 'https://shop.example.com',
        options: [{ value: '', text: '-' }, ...'0123456789'.split('').map((digit) => ({ value: `d${digit}`, text: digit }))] } }
      : fillable(command));
    expect((await f.fill(own.id, { itemId: bank.id, field: 'PIN', positions: ['last'], uid: '24' })).body).toMatchObject({ status: 'done' });
    expect(f.sent.at(-1)!.args).toMatchObject({ value: 'd7', only: true });
    await nowhere(f, '394817', [answer.text]);
  });

  it('says what it needs: an unknown field’s names, a position the value lacks, one box per position, a whole one-time code', async () => {
    const f = await setup();
    f.browser('ada');
    const vault = VaultItems.personal(f.store, (f.gateway as any).deps.broker, 'ada');
    const bank = await vault.save({ id: f.own.id, type: 'login', secrets: { totp: 'JBSWY3DPEHPK3PXP' }, named: [{ name: 'PIN', value: '394817' }] });
    const own = await f.task('ada');
    const unknown = await f.fill(own.id, { itemId: bank.id, field: 'Memorable word', uid: '21' });
    expect(unknown.body).toMatchObject({ status: 'not_in_vault', fields: ['password', 'totp', 'PIN'] });
    expect((await f.fill(own.id, { itemId: bank.id, field: 'PIN', positions: [2, 4], uid: ['21', '22', '23'] })).status).toBe(400);
    expect((await f.fill(own.id, { itemId: bank.id, field: 'PIN', uid: ['21', '22'] })).body.error).toMatch(/give positions too/);
    expect((await f.fill(own.id, { itemId: bank.id, field: 'PIN', positions: [0], uid: '21' })).body.error).toMatch(/counted from 1/);
    expect((await f.fill(own.id, { itemId: bank.id, field: 'totp', positions: [1], uid: '21' })).status).toBe(400);
    // The second box's position is past the PIN's end: the first was typed, and the answer says so, without the value.
    const short = await f.fill(own.id, { itemId: bank.id, field: 'PIN', positions: [2, 9], uid: ['21', '22'] });
    expect(short.body).toMatchObject({ typed: 1 });
    expect(JSON.stringify(short.body)).toMatch(/position 9/);
    await nowhere(f, '394817', [unknown.text, short.text]);
  });

  it('an extension too old for character boxes is told to update; nothing resolved or sent', async () => {
    const f = await setup();
    f.browser('ada', true, false);
    const vault = VaultItems.personal(f.store, (f.gateway as any).deps.broker, 'ada');
    const bank = await vault.save({ id: f.own.id, type: 'login', named: [{ name: 'PIN', value: '394817' }] });
    const own = await f.task('ada');
    const answer = await f.fill(own.id, { itemId: bank.id, field: 'PIN', positions: [2], uid: '21' });
    expect(answer.body).toMatchObject({ status: 'refused', code: 'update_browser' });
    expect(answer.body.reason).toMatch(/tavya extension \(1\.3\.0\) is too old to type some characters.*Version 1\.8\.0 can/);
    expect(f.sent.filter((s) => s.args.value !== undefined)).toEqual([]);
  });
});
