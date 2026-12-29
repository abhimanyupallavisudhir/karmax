// fill_credential on a person's own screen (wiki features/person-computer-use § Saved logins): the real gateway route
// (/api/vault/fill with screen "person"), the real PersonScreen and vault, and a stand-in for the tavya app on the other
// end of the screen hub. What it pins:
// - the value reaches the app only in the write, after its check (no value) named the focused app and field, the login
//   fits that app (its sites name app:<key>, or the app's own sign-in site) and the vault's policy granted it; never an
//   answer, an audit row, kv or anything printed;
// - a login that is not the app's is refused with the one way on, before the vault is asked and nothing resolved;
// - whose screen: only an item that person may see themselves, refused before anything is sent;
// - an app too old to type logins is told so and the task waits for one that can (its hello's `fills`);
// - the vault's own policy as for every fill (needs_approval parks a request; nothing written);
// - an agent's own value, or where it says to type, never reaches the app.
// The app itself: desktop/test/screen.test.cjs (rules), screen-x11.test.cjs (a real GTK password field over AT-SPI),
// screen-mac.test.cjs and screen-windows.test.cjs (real secure fields on those systems, in desktop.yml).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway/server.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { storeBackends } from './helpers/store-backends.js';
import type { Store } from '../src/store/db.js';

const ZOOM_PASSWORD = 'Ada-Zoom-S3cret-7731';
const VPN_PASSWORD = 'Ada-Vpn-S3cret-5519';
const TEAM_PASSWORD = 'Team-S3cret-Pass-4417';

type Command = { name: string; args: Record<string, unknown>; fill?: Record<string, unknown>; lent?: string[] };
type Reply = { ok: true; data: Record<string, unknown> } | ({ ok: false; error?: string; code?: string } & Record<string, unknown>);

const printed: string[] = [];
beforeEach(() => {
  printed.length = 0;
  for (const method of ['log', 'warn', 'error', 'info'] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

const ZOOM = { key: 'zoom', name: 'Zoom', ids: ['us.zoom.xos', 'zoom'] };

describe.each(storeBackends)('fill_credential on a person’s own screen ($name)', ({ open }) => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function setup(options: { flag?: boolean } = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'person-screen-fill-'));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const store: Store = await open();
    cleanups.push(() => store.close());
    store.connectUserNames(async () => [{ id: 'ada', name: 'Ada' }, { id: 'boss', name: 'Boss' }] as any);
    if (options.flag !== false) await setRolloutStage(store, 'person-screen', 'on');
    const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'boss' })).id;
    await store.setOrganizationMembership(org, 'boss', 'owner');
    await store.setOrganizationMembership(org, 'ada', 'member');
    const project = await store.createProject('Home', {}, org);
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    const organizationVault = new VaultItems(store, broker, home, org);
    const adas = VaultItems.personal(store, broker, 'ada', home);
    // Saved for Zoom's own sign-in site: the Zoom app's login too.
    const zoom = await adas.save({ type: 'login', label: 'Zoom', domains: ['zoom.us'], username: 'ada@example.test', secrets: { password: ZOOM_PASSWORD, totp: 'JBSWY3DPEHPK3PXP' } });
    // A VPN client with no site of its own: named in the login's sites.
    const vpn = await adas.save({ type: 'login', label: 'Office VPN', domains: ['app:forticlient'], username: 'ada', secrets: { password: VPN_PASSWORD } });
    const team = await organizationVault.save({ type: 'login', label: 'Team Zoom', domains: ['zoom.us'], policy: { use: 'auto', reveal: 'ask' }, secrets: { password: TEAM_PASSWORD } });
    const asking = await organizationVault.save({ type: 'login', label: 'Team Zoom (asks)', domains: ['zoom.us'], policy: { use: 'ask', reveal: 'ask' }, secrets: { password: TEAM_PASSWORD } });
    const tokens = new TokenAuthority();
    const authorization = await AuthorizationService.create(store);
    await authorization.grant('system', { principalId: 'user:boss', scopeKey: organizationScope(org), profileId: 'superadmin' } as any);
    const gateway = await Gateway.create({ store, broker, bus: new KarmaxBus(), tokens, authorization,
      contributions: new ContributionRegistry(), overlays: new Overlays(), client: {} as any,
      api: { viaParent: async () => undefined, tellParentOf: async () => undefined, routeCredentialRequest: async () => undefined, credentialAuthorizerRoute: async () => undefined } as any,
      taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'person screen fill' }, worlds: new WorldRegistry(),
    } as any);
    const running = await gateway.listen(await findFreePortFrom(48_900));
    cleanups.push(() => running.close());

    // The tavya app, standing in: one screen per person; what it was sent; how it answers.
    const sent: Array<{ userId: string } & Command> = [];
    const screens = new Map<string, any>();
    const screen = (userId: string, fills = true) => {
      const connection = { id: `s-${userId}`, userId, grantId: `g-${userId}`, kind: 'screen', app: 'desktop', helloAt: Date.now(),
        device: { id: `d-${userId}`, browser: 'ThinkPad', version: fills ? 'desktop 1.11.0' : 'desktop 1.10.0' }, fills,
        pages: new Set<string>(), attached: new Map(), pending: new Map(), alive: true, lastHeard: Date.now(), connectedAt: Date.now(),
        policy: { version: 0, json: '' }, ws: { readyState: 1 } };
      screens.set(userId, connection);
      return connection;
    };
    let app = ZOOM as Record<string, unknown>;
    let respond: (command: Command) => Reply = (command) => focused(command, app);
    Object.assign(gateway.screenHub, {
      online: (userId: string) => screens.has(userId) ? [screens.get(userId)] : [],
      commandOn: async (connection: any, command: Command) => {
        sent.push({ userId: connection.userId, name: command.name, args: { ...command.args }, ...(command.fill ? { fill: { ...command.fill } } : {}), lent: command.lent });
        return respond(command);
      },
    });
    const task = async (userId: string) => store.createTask({ projectId: project.id, title: 'Sign in to Zoom for me', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, createdBy: { kind: 'user', userId } });
    const tokenFor = async (taskId: string) => (await tokens.mint({ taskId, projectId: project.id, organizationId: org, principal: `task:${taskId}`,
      profileId: 'test', ceiling: ['*'], grantorCaps: ['*'] })).token;
    const fill = async (taskId: string, body: Record<string, unknown>) => {
      const response = await fetch(`${running.url}/api/vault/fill`, { method: 'POST',
        headers: { authorization: `Bearer ${await tokenFor(taskId)}`, 'content-type': 'application/json' }, body: JSON.stringify({ screen: 'person', ...body }) });
      const text = await response.text();
      return { status: response.status, text, body: JSON.parse(text) };
    };
    return { store, gateway, sent, screen, task, fill, zoom, vpn, team, asking, organizationVault,
      focus: (next: Record<string, unknown>) => { app = next; }, respondWith: (fn: typeof respond) => { respond = fn; } };
  }

  /** The stand-in app: its check names the focused app and field (no value); its write says it typed. */
  function focused(command: Command, app: Record<string, unknown>): Reply {
    if (command.fill?.phase === 'check')
      return { ok: true, data: { checked: true, nonce: 'n-1', field: command.fill.secret ? 'password' : 'text', app, window: { app: app.name, title: 'Sign in' } } };
    return { ok: true, data: { done: 'filled', field: command.fill?.secret ? 'password' : 'text', window: { app: app.name, title: 'Sign in' },
      ...(command.fill?.secret ? { masked: 'The field stays painted over in your screenshots…' } : {}) } };
  }

  async function nowhere(f: Awaited<ReturnType<typeof setup>>, value: string, answers: string[]) {
    for (const text of answers) expect(text).not.toContain(value);
    expect(JSON.stringify(await f.store.auditRecent(2000))).not.toContain(value);
    expect(JSON.stringify(await f.store.kvEntries(''))).not.toContain(value);
    expect(printed.join('\n')).not.toContain(value);
  }
  const vaultUses = async (f: Awaited<ReturnType<typeof setup>>) => (await f.store.auditRecent(2000)).filter((row: any) => /^vault\.(use|reveal|resolve|totp)/.test(row.action)).length;

  it('types the password into the app whose sign-in site the login is for: the value only in the write, after the check', async () => {
    const f = await setup();
    f.screen('ada');
    const t = await f.task('ada');
    const answer = await f.fill(t.id, { itemId: f.zoom.id, field: 'password', x: 420, y: 310 });
    expect(answer).toMatchObject({ status: 200, body: { status: 'done', filled: true, app: 'Zoom', by: 'zoom.us', field: 'password', itemId: f.zoom.id,
      screen: 'Ada’s screen (ThinkPad)', masked: expect.stringContaining('painted over') } });
    // Checked first (where to type: the agent's x and y; nothing else of the agent's), then written with the value.
    expect(f.sent.map((s) => [s.name, s.args, s.fill])).toEqual([
      ['desktop', { action: 'fill_credential', x: 420, y: 310 }, { phase: 'check', secret: true, what: 'password' }],
      ['desktop', { action: 'fill_credential' }, { phase: 'write', nonce: 'n-1', secret: true, what: 'password', value: ZOOM_PASSWORD }],
    ]);
    // What the person's account did as them: the app and how the login fitted it, never the value.
    expect((await f.store.auditRecent(200)).find((row: any) => row.action === 'person-screen.filled')).toMatchObject({ principalId: `task:${t.id}`,
      detail: { owner: 'ada', itemId: f.zoom.id, field: 'password', app: 'zoom', by: 'zoom.us' } });
    await nowhere(f, ZOOM_PASSWORD, [answer.text]);
  });

  it('a user name and a one-time code go into any field (no secret), a key or password only where the app says a password field is', async () => {
    const f = await setup();
    f.screen('ada');
    const t = await f.task('ada');
    expect((await f.fill(t.id, { itemId: f.zoom.id, field: 'username' })).body).toMatchObject({ status: 'done', field: 'text' });
    expect(f.sent.at(-1)!.fill).toMatchObject({ phase: 'write', secret: false, what: 'username', value: 'ada@example.test' });
    expect((await f.fill(t.id, { itemId: f.zoom.id, field: 'totp' })).body).toMatchObject({ status: 'done' });
    expect(f.sent.at(-1)!.fill).toMatchObject({ phase: 'write', secret: false, what: 'one-time code', value: expect.stringMatching(/^\d{6}$/) });
    // The app refuses a password into a field it does not see as one: the agent hears why; nothing resolved.
    const before = await vaultUses(f);
    f.respondWith((command) => command.fill?.phase === 'check'
      ? { ok: false, code: 'not_password', error: 'The focused field of Zoom is not a password field, as the system’s accessibility tells it' } : { ok: true, data: {} });
    const refused = await f.fill(t.id, { itemId: f.zoom.id, field: 'password' });
    expect(refused.body).toMatchObject({ status: 'refused', code: 'not_password', reason: expect.stringContaining('not a password field') });
    expect(f.sent.at(-1)!.fill).toMatchObject({ phase: 'check' });
    expect(await vaultUses(f)).toBe(before);
  });

  it('a named field (#1849): a secret one only into a password field, called by its name; some of its characters together; a plain one anywhere', async () => {
    const f = await setup();
    f.screen('ada');
    const t = await f.task('ada');
    const adas = VaultItems.personal(f.store, (f.gateway as any).deps.broker, 'ada', (f.gateway as any).deps.staticDir);
    const bank = await adas.save({ type: 'login', label: 'Northwind Bank', domains: ['app:northwind'],
      named: [{ name: 'PIN', value: '394817' }, { name: 'Customer number', value: '20481357', secret: false }] });
    f.focus({ key: 'northwind', name: 'Northwind', ids: ['com.northwind.bank'] });
    const whole = await f.fill(t.id, { itemId: bank.id, field: 'pin' });
    expect(whole.body).toMatchObject({ status: 'done', app: 'Northwind', by: 'app:northwind' });
    expect(f.sent.slice(-2).map((s) => s.fill)).toEqual([
      { phase: 'check', secret: true, what: 'PIN' }, { phase: 'write', nonce: 'n-1', secret: true, what: 'PIN', value: '394817' }]);
    // "Enter the 2nd, 4th and 6th digits": only those, together, into the one focused field.
    const some = await f.fill(t.id, { itemId: bank.id, field: 'PIN', positions: [2, 4, 6] });
    expect(some.body).toMatchObject({ status: 'done', characters: 3 });
    expect(f.sent.at(-1)!.fill).toMatchObject({ phase: 'write', secret: true, what: 'PIN', value: '987' });
    // A position the value lacks: said by its position, never a character; nothing typed.
    const writes = f.sent.filter((s) => s.fill?.phase === 'write').length;
    expect((await f.fill(t.id, { itemId: bank.id, field: 'PIN', positions: [9] })).body).toEqual({ error: 'the PIN has no character at position 9: check which characters the page asks for' });
    expect(f.sent.filter((s) => s.fill?.phase === 'write')).toHaveLength(writes);
    // A field its item says is not secret goes into any field, as a user name does.
    expect((await f.fill(t.id, { itemId: bank.id, field: 'Customer number' })).body).toMatchObject({ status: 'done', field: 'text' });
    expect(f.sent.at(-1)!.fill).toMatchObject({ phase: 'write', secret: false, what: 'Customer number', value: '20481357' });
    // An unknown name is answered with the item's fields; nothing reaches the app.
    const sentBefore = f.sent.length;
    expect((await f.fill(t.id, { itemId: bank.id, field: 'Memorable word' })).body).toMatchObject({ status: 'not_in_vault' });
    expect(f.sent).toHaveLength(sentBefore);
    expect((await f.store.auditRecent(200)).filter((row: any) => row.action === 'person-screen.filled').map((row: any) => row.detail.field))
      .toEqual(expect.arrayContaining(['PIN', 'Customer number']));
    await nowhere(f, '394817', [whole.text, some.text]);
  });

  it('a login that is not the app’s: refused with the one way on (app:<name> in its sites), before the vault is asked', async () => {
    const f = await setup();
    f.screen('ada');
    const t = await f.task('ada');
    f.focus({ key: 'slack', name: 'Slack', ids: ['com.tinyspeck.slackmacgap'] });
    const before = await vaultUses(f);
    const answer = await f.fill(t.id, { itemId: f.zoom.id, field: 'password' });
    expect(answer.body).toMatchObject({ status: 'refused', code: 'wrong_app', app: 'Slack', site: 'app:slack' });
    expect(answer.body.reason).toMatch(/“Zoom” is not Slack’s login.*app:slack.*slack\.com.*its sites are zoom\.us.*Ada.*adds app:slack/);
    expect(f.sent).toHaveLength(1);
    expect(await vaultUses(f)).toBe(before);
    // An app named in the login's sites (any packaging of it: its name, bundle id or executable).
    f.focus({ key: 'com.fortinet.forticlient', name: 'FortiClient', ids: ['com.fortinet.forticlient'] });
    expect((await f.fill(t.id, { itemId: f.vpn.id, field: 'password' })).body).toMatchObject({ status: 'done', by: 'app:forticlient' });
    expect(f.sent.at(-1)!.fill).toMatchObject({ value: VPN_PASSWORD });
    // Never another app, whatever its name says it is not.
    f.focus({ key: 'gedit', name: 'Text Editor', ids: ['org.gnome.texteditor'] });
    expect((await f.fill(t.id, { itemId: f.vpn.id, field: 'password' })).body).toMatchObject({ status: 'refused', code: 'wrong_app' });
    await nowhere(f, VPN_PASSWORD, []);
  });

  it('whose screen: only an item its person may see themselves; refused before anything is sent', async () => {
    const f = await setup();
    f.screen('ada');
    const t = await f.task('ada');
    const answer = await f.fill(t.id, { itemId: f.team.id, field: 'password' });
    expect(answer.body).toMatchObject({ status: 'refused', code: 'not_theirs' });
    expect(f.sent).toEqual([]);
    // Someone who may read the organization's vault may type it on their own screen.
    f.screen('boss');
    const boss = await f.task('boss');
    expect((await f.fill(boss.id, { itemId: f.team.id, field: 'password' })).body).toMatchObject({ status: 'done', filled: true });
    expect(f.sent.map((s) => [s.userId, s.fill?.value])).toEqual([['boss', undefined], ['boss', TEAM_PASSWORD]]);
    await nowhere(f, TEAM_PASSWORD, [answer.text]);
  });

  it('an app too old to type logins: told to update through the one step, and the task waits for one whose hello says it can', async () => {
    const f = await setup();
    f.screen('ada', false);
    const t = await f.task('ada');
    const answer = await f.fill(t.id, { itemId: f.zoom.id, field: 'password' });
    expect(answer.body).toMatchObject({ status: 'refused', code: 'update_app' });
    expect(answer.body.reason).toMatch(/Ada’s tavya app \(1\.10\.0\) is too old to type a saved login: it needs version 1\.11\.0.*ask_person.*Do not ask them in a message/);
    const waits = await f.store.kvEntries(`person-device:wait:ada:screen:${t.id}`);
    expect(waits.map((w) => JSON.parse(w.value))).toEqual([expect.objectContaining({ capabilities: ['fills'] })]);
    expect(f.sent).toEqual([]);
  });

  it('the vault’s own policy, as for every fill: an item that asks parks a request after the check, and nothing is written', async () => {
    const f = await setup();
    f.screen('boss');
    const boss = await f.task('boss');
    const answer = await f.fill(boss.id, { itemId: f.asking.id, field: 'password' });
    expect(answer.body).toMatchObject({ status: 'needs_approval', itemId: f.asking.id });
    expect(f.sent.map((s) => s.fill?.phase)).toEqual(['check']);
    await f.organizationVault.resolve(answer.body.requestId, { action: 'once', by: 'user:boss' });
    expect((await f.fill(boss.id, { itemId: f.asking.id, field: 'password' })).body).toMatchObject({ status: 'done', filled: true });
    // The once is spent.
    expect((await f.fill(boss.id, { itemId: f.asking.id, field: 'password' })).body).toMatchObject({ status: 'needs_approval' });
    await nowhere(f, TEAM_PASSWORD, [answer.text]);
  });

  it('an agent’s own value, or a uid or selector beside the screen, never reaches the app', async () => {
    const f = await setup();
    f.screen('ada');
    const t = await f.task('ada');
    await f.fill(t.id, { itemId: f.zoom.id, field: 'password', value: 'from-the-agent', fill: { phase: 'write', value: 'x' }, lent: ['app:bank'] });
    expect(f.sent.map((s) => s.fill?.value)).toEqual([undefined, ZOOM_PASSWORD]);
    expect(f.sent.every((s) => !(s.lent ?? []).includes('app:bank'))).toBe(true);
    expect((await f.fill(t.id, { itemId: f.zoom.id, uid: '12' })).status).toBe(400);
    expect((await f.fill(t.id, { itemId: f.zoom.id, selector: '#pw' })).status).toBe(400);
    // The desktop tool sends it to fill_credential, never types it.
    expect(await f.gateway.personScreen.run({ taskId: t.id, args: { action: 'fill_credential', text: 'x' } }))
      .toMatchObject({ status: 'refused', code: 'bad_request', reason: expect.stringContaining('fill_credential {screen: "person"') });
    expect(f.sent).toHaveLength(2);
  });

  it('nothing before it is rolled out; the app offline is waited for', async () => {
    const off = await setup({ flag: false });
    off.screen('ada');
    expect((await off.fill((await off.task('ada')).id, { itemId: off.zoom.id })).body).toMatchObject({ status: 'refused', code: 'unavailable' });
    expect(off.sent).toEqual([]);
    const f = await setup();
    const t = await f.task('ada');
    expect((await f.fill(t.id, { itemId: f.zoom.id })).body).toMatchObject({ status: 'refused', code: 'offline' });
  });
});
