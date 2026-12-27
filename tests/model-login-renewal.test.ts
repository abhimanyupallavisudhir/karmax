import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { DatabaseVault } from '../src/autonomy/vault-database.js';
import { LocalKek } from '../src/autonomy/vault-keys.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { ModelLogins, modelLoginHandle } from '../src/autonomy/model-logins.js';
import { RefreshLeases } from '../src/autonomy/refresh-lease.js';
import { LoginManager } from '../src/autonomy/login.js';
import { McpElicitations, elicitationAnswers } from '../src/platform/mcp-elicitations.js';
import { PersonDevices } from '../src/platform/person-devices.js';
import { PersonBrowser, siteOkKey } from '../src/platform/person-browser.js';
import { createAutonomy } from '../src/platform/autonomy/index.js';
import { ModelLoginRenewals } from '../src/platform/model-login-renewal.js';
import { ModelLoginAccounts, ACCOUNTS_FILLED_MARKER } from '../src/platform/model-login-accounts.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { credentialNotices, notifyCredentialAttention } from '../src/agent/credential-health.js';
import { MODEL_LOGIN_EVENT_SOURCE, SIGN_IN_WARNING_MS, modelLoginEventKey, scrubSignInCodes, signInCodeFrom, signInPhase, signInWarningAt }
  from '../src/domain/model-login-sign-in.js';
import { capMatches } from '../src/platform/capabilities.js';
import { STORE_TASKS, RENEW_LOGIN_TEMPLATE_ID } from '../src/domain/task-store.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * "Sign back in to Claude before it expires" (task #1624; wiki features/model-logins):
 * the warning's moment is one rule, its event fires once per login and sign-in
 * whatever the number of sweeps or app processes, and a renewal in the signer's
 * browser keeps a new sign-in only for exactly the same claude.ai account —
 * without its code ever reaching the agent, a log or an event.
 */
const KEY = 'the-original-deployment-key-material-000';
const DAY = 86_400_000;
const dirs: string[] = [];
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-login-renewal-'));
  dirs.push(dir);
  return dir;
}
const credential = (access: string, refreshTokenExpiresAt: number, expiresAt = Date.now() + 8 * 3_600_000) =>
  JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: `${access}-r`, expiresAt, refreshTokenExpiresAt } });

describe('one rule for when a sign-in needs a person', () => {
  it('warns three days ahead and is signed out at its deadline, tokens or not', () => {
    const end = Date.UTC(2026, 11, 25);
    expect(signInWarningAt(end)).toBe(end - SIGN_IN_WARNING_MS);
    expect(signInPhase({ expiresAt: end }, end - SIGN_IN_WARNING_MS - 1)).toBe('ok');
    expect(signInPhase({ expiresAt: end }, end - SIGN_IN_WARNING_MS)).toBe('expiring');
    // The bug of `mats`: past its deadline a login showed "expiring" (with a date in the past) for ever.
    expect(signInPhase({ expiresAt: end }, end)).toBe('signed-out');
    expect(signInPhase({ expiresAt: end, signedOut: true }, end - 10 * DAY)).toBe('signed-out');
  });

  it('a past-deadline login is a signed-out notice, not an expiring one', () => {
    const root = scratch();
    const homes = new ConfigHomeManager(root);
    const now = Date.UTC(2026, 11, 20);
    fs.writeFileSync(path.join(homes.ensure('claude', 'mats'), '.credentials.json'), credential('a', now - 56 * DAY, now - 57 * DAY));
    expect(credentialNotices(homes, 'org_personal', now)).toEqual([expect.objectContaining({ account: 'mats', reason: 'signed-out', expiresAt: now - 56 * DAY,
      handle: modelLoginHandle('org_personal', 'claude', 'mats') })]);
  });
});

describe('the code of a sign-in', () => {
  const url = 'https://platform.claude.com/oauth/code/callback?code=SECRETCODE&state=STATE';
  it('is read from Claude’s callback address as Claude Code asks for it', () => {
    expect(signInCodeFrom(url)).toBe('SECRETCODE#STATE');
    expect(signInCodeFrom('https://example.com/oauth/code/callback?code=x')).toBeUndefined();
    expect(signInCodeFrom('https://claude.ai/oauth/authorize?code=true&state=s')).toBeUndefined();
  });
  it('is hidden wherever it appears', () => {
    const scrubbed = JSON.stringify(scrubSignInCodes({ url, pages: [{ url }], note: `went to ${url} then` }));
    expect(scrubbed).not.toMatch(/SECRETCODE|STATE/);
    expect(scrubbed).toContain('platform.claude.com/oauth/code/callback?(code hidden)');
  });
});

describe('who may renew', () => {
  it('model-login:renew is narrower than credential:write, which implies it', () => {
    expect(capMatches('credential:write', 'model-login:renew')).toBe(true);
    expect(capMatches('model-login:renew', 'credential:write')).toBe(false);
    expect(capMatches('connection:use', 'model-login:renew')).toBe(false);
  });
  it('the store entry: one organization-wide series, fired by model_login events for Claude, its agent granted only that', () => {
    const entry = STORE_TASKS.find((task) => task.id === RENEW_LOGIN_TEMPLATE_ID)!;
    expect(entry).toMatchObject({ name: 'Sign back in to Claude before it expires', organizationWide: true });
    expect(entry.task.permissionGrants).toEqual(['model-login:renew']);
    expect(entry.task.params).toMatchObject({ repeatable: true, computer: { provider: 'none' },
      triggers: [expect.objectContaining({ kind: 'event', type: 'model_login.*', where: { provider: 'claude' }, recurring: true })] });
  });
});

describe.each(storeBackends)('the model_login event ($name)', ({ name, open }) => {
  async function fixture(store?: Store) {
    const root = scratch();
    const homes = new ConfigHomeManager(root);
    store ??= await open();
    await store.claimPersonalOrganization('owner');
    const { project } = await store.ensureOrganizationCoordinatorProject('org_personal');
    const emit = async (organizationId: string, events: any[]) => {
      const ceo = (await store!.organizationCoordinatorProject(organizationId))!;
      return store!.recordProjectEventsOnce(events.map((event) => ({ organizationId, projectId: ceo.id, source: MODEL_LOGIN_EVENT_SOURCE, origin: 'external' as const,
        hops: 0, type: event.type, key: event.key, subject: event.subject, occurredAt: event.occurredAt, payload: event.payload })));
    };
    const login = (account: string, end: number) => fs.writeFileSync(path.join(homes.ensure('claude', account), '.credentials.json'), credential('a', end));
    const events = async () => (await store!.listProjectEvents(project.id, { limit: 50 })).filter((event) => event.source === MODEL_LOGIN_EVENT_SOURCE);
    return { store, homes, project, emit, login, events, root };
  }

  it('fires at the warning’s moment, once per login and sign-in, then once when it signs out', async () => {
    const f = await fixture();
    const end = Date.UTC(2026, 11, 25);
    f.login('redwood', end);
    const sweep = (at: number) => notifyCredentialAttention({ store: f.store, configHomes: f.homes, events: { emit: f.emit } }, at);
    expect(await sweep(signInWarningAt(end) - 1)).toEqual({ next: signInWarningAt(end) });
    expect(await f.events()).toEqual([]);
    expect(await sweep(signInWarningAt(end))).toEqual({ next: end });
    await sweep(signInWarningAt(end) + 3_600_000);
    await sweep(signInWarningAt(end) + 7_200_000);
    const handle = modelLoginHandle('org_personal', 'claude', 'redwood');
    expect(await f.events()).toEqual([expect.objectContaining({ type: 'model_login.expiring', subject: handle,
      key: modelLoginEventKey(handle, 'expiring', end), occurredAt: signInWarningAt(end),
      payload: expect.objectContaining({ provider: 'claude', account: 'redwood', phase: 'expiring', accountKnown: false }) })]);
    // Past the deadline, the same computation says signed out: a second event, once.
    await sweep(end);
    await sweep(end + DAY);
    expect((await f.events()).map((event) => event.type).sort()).toEqual(['model_login.expiring', 'model_login.signed_out']);
    // A new sign-in is a new deadline: it can warn again.
    f.login('redwood', end + 28 * DAY);
    await sweep(end + 25 * DAY + 1);
    expect((await f.events()).filter((event) => event.type === 'model_login.expiring')).toHaveLength(2);
  });

  it('two sweeps at once record it once', async () => {
    const f = await fixture();
    const end = Date.UTC(2026, 11, 25);
    f.login('redwood', end);
    await Promise.all(Array.from({ length: 4 }, () => notifyCredentialAttention({ store: f.store, configHomes: f.homes, events: { emit: f.emit } }, end - DAY)));
    expect(await f.events()).toHaveLength(1);
  });

  it.runIf(name === 'PostgreSQL')('two app processes on one database record it once (its unique key)', async () => {
    const url = process.env.KARMAX_TEST_POSTGRES_URL!;
    const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    closers.push(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    const at = new URL(url);
    at.searchParams.set('options', `-c search_path=${schema}`);
    const first = await Store.create(at.toString());
    const second = await Store.create(at.toString());
    closers.unshift(() => first.close(), () => second.close());
    const counts: number[] = [];
    const a = await fixture(first);
    const end = Date.UTC(2026, 11, 25);
    a.login('redwood', end);
    // The second process: the same database, its own cache of the same login.
    const b = { store: second, homes: a.homes, emit: async (organizationId: string, events: any[]) => {
      const ceo = (await second.organizationCoordinatorProject(organizationId))!;
      return second.recordProjectEventsOnce(events.map((event) => ({ organizationId, projectId: ceo.id, source: MODEL_LOGIN_EVENT_SOURCE, origin: 'external' as const,
        hops: 0, type: event.type, key: event.key, subject: event.subject, occurredAt: event.occurredAt, payload: event.payload })));
    } };
    const recorded = await Promise.all([
      notifyCredentialAttention({ store: first, configHomes: a.homes, events: { emit: async (o, e) => { const made = await a.emit(o, e); counts.push(made.length); } } }, end - DAY),
      notifyCredentialAttention({ store: second, configHomes: b.homes, events: { emit: async (o, e) => { const made = await b.emit(o, e); counts.push(made.length); } } }, end - DAY),
    ]);
    expect(recorded).toBeDefined();
    expect(counts.reduce((sum, n) => sum + n, 0)).toBe(1);
    expect(await a.events()).toHaveLength(1);
  });
});

describe.each(storeBackends)('renewing in the signer’s browser ($name)', ({ open }) => {
  /** An installation: logins in the vault, a fake `claude auth login` whose access token
   * names the code it was given, Anthropic's profile faked per token, Ada's browser. */
  async function fixture(options: { profile?: (token: string) => unknown; signer?: string | null; online?: string[]; otherSites?: 'ask' | 'allow' } = {}) {
    vi.stubEnv('KARMAX_VAULT_KEY', KEY);
    const dir = scratch();
    const store = await open();
    closers.push(() => store.close());
    store.connectUserNames(async () => [{ id: 'ada', name: 'Ada' }, { id: 'bo', name: 'Bo' }] as any);
    await setRolloutStage(store, 'person-browser', 'on');
    const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
    for (const user of ['ada', 'bo']) await store.setOrganizationMembership(org, user, 'member');
    const project = await store.createProject('Ops', {}, org);
    const vault = store.db.dialect === 'postgres'
      ? await DatabaseVault.open(store.db, { kek: { current: LocalKek.fromText(KEY), others: [] } }) : new Vault(path.join(dir, 'vault'));
    const broker = new CredentialBroker(vault);
    const root = path.join(dir, 'homes');
    const logins = new ModelLogins(root, broker, new RefreshLeases(store.db, { pollMs: 10 }));
    const homes = new ConfigHomeManager(root, logins);
    const end = Date.now() + 2 * DAY;
    fs.writeFileSync(path.join(homes.ensure('claude', 'work', org), '.credentials.json'), credential('old-token', end));
    await logins.moveIntoVault(store.db, { audit: async () => {} });
    const handle = modelLoginHandle(org, 'claude', 'work');
    await store.recordModelLoginAccount({ handle, organizationId: org, provider: 'claude', account: 'work',
      identity: { accountId: 'acc-1', organizationId: 'corg-1', email: 'ada@example.com', organizationName: 'Team' },
      ...(options.signer === null ? {} : { signedInBy: options.signer ?? 'ada' }), signedInAt: 1 });
    // `claude auth login`: prints its URL, reads the code, signs in as the account the code names.
    const command = (_provider: unknown, home: string) => ({
      cmd: 'bash',
      args: ['-c', `printf 'Visit https://claude.ai/oauth/authorize?code=true&client_id=c&state=s\\nPaste code here if prompted > '; IFS= read -r code; `
        + `printf '{"claudeAiOauth":{"accessToken":"tok-%s","refreshToken":"r","expiresAt":%s,"refreshTokenExpiresAt":%s}}' "\${code%%#*}" ${Date.now() + 8 * 3_600_000} ${Date.now() + 28 * DAY} > "$CLAUDE_CONFIG_DIR/.credentials.json"`],
      env: { ...process.env, CLAUDE_CONFIG_DIR: home } as Record<string, string>,
    });
    const login = new LoginManager(homes, command as any);
    const profile = options.profile ?? ((token: string) => token === 'tok-GOOD'
      ? { account: { uuid: 'acc-1', email: 'ada@example.com' }, organization: { uuid: 'corg-1', name: 'Team' } }
      : { account: { uuid: 'acc-2', email: 'ada.personal@example.com' }, organization: { uuid: 'corg-2', name: 'Personal' } });
    const fetched: string[] = [];
    const accounts = new ModelLoginAccounts({ store, configHomes: homes, fetch: async (_url, init) => {
      const token = init.headers.Authorization!.replace(/^Bearer /, '');
      fetched.push(token);
      const body = profile(token);
      if (body instanceof Error) throw body;
      return { ok: true, status: 200, json: async () => body };
    } });
    login.setSignInCheck(accounts.check);
    login.onStateChange(accounts.signedIn);
    const online = new Set(options.online ?? ['ada', 'bo']);
    const sent: Array<{ userId: string; name: string; args: Record<string, unknown>; approved?: unknown }> = [];
    let respond: (command: any) => any = () => ({ ok: true, data: { page_id: 1, url: 'https://claude.ai/oauth/authorize', title: 'Claude', site: 'claude.ai' } });
    // One browser per person, speaking the decide protocol and acknowledging each policy at once.
    const connections = new Map<string, any>();
    const connection = (userId: string) => connections.get(userId) ?? connections.set(userId, { userId, grantId: `g-${userId}`,
      device: { id: `d-${userId}`, browser: 'Chrome', version: '1.2.0' }, pages: new Set<string>(), attached: new Map(), learned: new Set<string>(), decides: true,
      policy: { version: 0, json: '', acked: 0, waiters: [] } }).get(userId);
    const hub = {
      online: (userId: string) => online.has(userId) ? [connection(userId)] : [],
      servingPerson: (userId: string) => online.has(userId) ? [connection(userId)] : [],
      attachedTo: (taskId: string) => [...connections.values()].filter((c) => c.attached.has(taskId)),
      pick: (userId: string) => online.has(userId) ? connection(userId) : undefined,
      holdingKind: () => undefined,
      command: async (userId: string, command: any) => { sent.push({ userId, name: command.name, args: command.args, approved: command.approved }); return respond(command); },
      commandOn: async (c: any, command: any) => { sent.push({ userId: c.userId, name: command.name, args: command.args, approved: command.approved }); return respond(command); },
      pushPolicy: (c: any, policy: any) => { const json = JSON.stringify(policy); if (json !== c.policy.json) { c.policy.version++; c.policy.json = json; } c.policy.acked = c.policy.version; return c.policy.version; },
      policyHeld: async () => true,
      broadcast: () => {}, send: () => {},
    } as any;
    let browser!: PersonBrowser;
    const elicitations = new McpElicitations({ store, broker, waitMs: 300, pollMs: 20, emit: (event) => store.appendEvent(event),
      decided: (record, action, by) => browser.decided(record, action, by) });
    browser = new PersonBrowser({ store, hub, elicitations: () => elicitations, consoleHosts: () => ['tavya.io'], autonomy: createAutonomy(store), ackWaitMs: 30,
      devices: new PersonDevices({ store, wake: async () => {} }) });
    if (options.otherSites) await browser.setOtherSites('ada', options.otherSites);
    const renewals = new ModelLoginRenewals({ store, login, browser, elicitations: () => elicitations,
      online: (userId) => online.has(userId), consoleHosts: () => ['tavya.io'] });
    browser.setRenewals(renewals);
    const task = await store.createTask({ projectId: project.id, title: 'Sign back in to Claude · work', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, createdBy: { kind: 'user', userId: 'bo' } });
    const answers: unknown[] = [];
    const renew = async () => { const answer = await renewals.renew({ taskId: task.id, role: 'do', token: 't', login: handle }); answers.push(answer); return answer as any; };
    const run = async (action: string, args: Record<string, unknown> = {}) => { const answer = await browser.run({ taskId: task.id, role: 'do', token: 't', action, args }); answers.push(answer); return answer as any; };
    const card = async () => {
      for (let i = 0; i < 100; i++) {
        const found = (await elicitations.records(task.id)).find((r) => r.status === 'open');
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('no card');
    };
    const stored = async () => JSON.parse(JSON.parse(await broker.resolve(handle, { caps: [`use-credential:${handle}`] })).files['.credentials.json']).claudeAiOauth.accessToken;
    // Authorize on the consent page asks (an account change), and its redirect to the code page is stopped there.
    const consentPage = (code: string) => (command: any) => command.name === 'new_page'
      ? { ok: true, data: { page_id: 1, url: 'https://claude.ai/oauth/authorize?code=true&state=s', title: 'Authorize', site: 'claude.ai' } }
      : command.name === 'click' && !command.approved ? { ok: false, error: 'Asks the person first', code: 'needs_approval', kind: 'account', label: 'Authorize', site: 'claude.ai' }
      : command.name === 'click' ? { ok: false, error: 'claude.com isn’t allowed yet.', code: 'needs_site', site: 'claude.com', acted: true, method: 'GET',
        url: `https://platform.claude.com/oauth/code/callback?code=${code}&state=STATE` }
      : command.name === 'list_pages' ? { ok: true, data: { pages: [{ page_id: 1, url: 'https://claude.ai/oauth/authorize' }] } }
      : { ok: true, data: { page_id: 1, closed: 1 } };
    return { store, org, handle, login, browser, renewals, elicitations, task, renew, run, card, sent, answers, stored, fetched, online,
      respondWith: (fn: typeof respond) => { respond = fn; }, consentPage };
  }

  /** Nothing an agent, a log or an event got holds the code. */
  async function noCode(f: Awaited<ReturnType<typeof fixture>>, logged: string[]) {
    const everything = JSON.stringify([f.answers, await f.store.eventsSince(f.task.id, 0), await f.browser.log('ada'), await f.browser.log('bo'), logged,
      await f.elicitations.records(f.task.id)]);
    expect(everything).not.toMatch(/SECRET|STATE/);
  }
  const captureLogs = () => {
    const logged: string[] = [];
    for (const level of ['log', 'warn', 'error', 'info'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    return logged;
  };

  it('one card, then the consent page in the signer’s browser; the same account is kept, and the code never shows', async () => {
    const logged = captureLogs();
    const f = await fixture({ otherSites: 'ask' });
    f.respondWith(f.consentPage('GOOD'));
    expect(await f.renew()).toMatchObject({ status: 'waiting' });
    const card = await f.card();
    expect(card.deciders).toEqual({ userId: 'ada' });
    expect(card.request.message).toBe('Sign back in to Claude as **ada@example.com (Team)**? Opens claude.ai in your browser.');
    // Answered in one click wherever it shows (its Status item, For you): Allow / Deny.
    expect(elicitationAnswers(card)?.map((answer) => answer.label)).toEqual(['Allow', 'Deny']);
    await f.elicitations.answer(f.task.id, card.id, 'ada', 'accept');
    const opened = await f.renew();
    expect(opened).toMatchObject({ status: 'opened', page_id: 1, account: 'ada@example.com (Team)' });
    // Ada's browser: the sign-in that fills in her email; claude.ai allowed for this renewal only.
    expect(f.sent[0]).toMatchObject({ userId: 'ada', name: 'new_page' });
    expect(String(f.sent[0]!.args.url)).toMatch(/^https:\/\/claude\.ai\/oauth\/authorize/);
    // An Allow once for this task, as a site card's; Ada's own settings stay as they were.
    expect(JSON.parse((await f.store.kvGet(siteOkKey('ada', f.task.id, 'claude.ai')))!)).toMatchObject({ by: `renewal:${f.task.id}` });
    expect((await f.browser.settings('ada')).sites['claude.ai']).toBeUndefined();
    // The agent clicks Authorize: no second card, and tavya takes the code from the stopped redirect.
    const clicked = await f.run('click', { uid: '7', page_id: 1 });
    expect(clicked).toMatchObject({ status: 'done', note: expect.stringContaining('tavya took the code itself') });
    expect((await f.elicitations.records(f.task.id)).filter((record) => record.status === 'open')).toEqual([]);
    expect(await f.renew()).toMatchObject({ status: 'renewed', account: 'ada@example.com (Team)' });
    expect(await f.stored()).toBe('tok-GOOD');
    // Recorded again, with Ada as its signer; the renewal's Allow once taken back.
    expect(await f.store.modelLoginAccount(f.handle)).toMatchObject({ accountId: 'acc-1', accountOrganizationId: 'corg-1', signedInBy: 'ada' });
    expect(await f.store.kvGet(siteOkKey('ada', f.task.id, 'claude.ai'))).toBeUndefined();
    expect(f.sent.some((command) => command.name === 'close_page')).toBe(true);
    await noCode(f, logged);
  });

  it('another claude.ai account is refused and the login is left as it was', async () => {
    const logged = captureLogs();
    const f = await fixture();
    f.respondWith(f.consentPage('OTHER'));
    await f.renew();
    await f.elicitations.answer(f.task.id, (await f.card()).id, 'ada', 'accept');
    await f.renew();
    await f.run('click', { uid: '7', page_id: 1 });
    const answer = await f.renew();
    expect(answer).toMatchObject({ status: 'refused', code: 'mismatch' });
    expect(answer.reason).toMatch(/ada\.personal@example\.com \(Personal\), not the account this login belongs to/);
    expect(await f.stored()).toBe('old-token');
    expect(await f.store.modelLoginAccount(f.handle)).toMatchObject({ accountId: 'acc-1', accountOrganizationId: 'corg-1', signedInAt: 1 });
    await noCode(f, logged);
  });

  it('the same account in another claude.ai organization is refused too', async () => {
    const f = await fixture({ profile: () => ({ account: { uuid: 'acc-1', email: 'ada@example.com' }, organization: { uuid: 'corg-2', name: 'Personal' } }) });
    f.respondWith(f.consentPage('GOOD'));
    await f.renew();
    await f.elicitations.answer(f.task.id, (await f.card()).id, 'ada', 'accept');
    await f.renew();
    await f.run('click', { uid: '7', page_id: 1 });
    expect(await f.renew()).toMatchObject({ status: 'refused', code: 'mismatch' });
    expect(await f.stored()).toBe('old-token');
  });

  it('when Anthropic cannot say which account it is, nothing is kept', async () => {
    const f = await fixture({ profile: () => new Error('offline') });
    f.respondWith(f.consentPage('GOOD'));
    await f.renew();
    await f.elicitations.answer(f.task.id, (await f.card()).id, 'ada', 'accept');
    await f.renew();
    await f.run('click', { uid: '7', page_id: 1 });
    expect(await f.renew()).toMatchObject({ status: 'refused', code: 'unverified' });
    expect(await f.stored()).toBe('old-token');
  });

  it('Deny changes nothing: no sign-in starts and nothing opens', async () => {
    const f = await fixture();
    const connect = vi.spyOn(f.login, 'connect');
    await f.renew();
    await f.elicitations.answer(f.task.id, (await f.card()).id, 'ada', 'decline');
    expect(await f.renew()).toMatchObject({ status: 'refused', code: 'declined' });
    expect(connect).not.toHaveBeenCalled();
    expect(f.sent).toEqual([]);
    expect(await f.stored()).toBe('old-token');
  });

  it('nobody recorded as the signer: the task’s person is asked, and the card says so', async () => {
    const f = await fixture({ signer: null });
    await f.renew();
    const card = await f.card();
    expect(card.deciders).toEqual({ userId: 'bo' });
    expect(card.request.message).toBe('Sign back in to Claude as **ada@example.com (Team)**, in your browser? Who signed it in isn’t recorded.');
  });

  it('a browser not connected, or an account tavya does not know, is refused before any card', async () => {
    const f = await fixture({ online: [] });
    expect(await f.renew()).toMatchObject({ status: 'refused', code: 'offline' });
    await f.store.moveModelLoginAccount(f.handle);
    expect(await f.renew()).toMatchObject({ status: 'refused', code: 'unknown_account' });
    expect(await f.elicitations.records(f.task.id)).toEqual([]);
  });

  /** A renewal Ada allowed, its consent page open as page 1 (Bo's task, Ada's browser). */
  async function opened(f: Awaited<ReturnType<typeof fixture>>, pageUrl = 'https://claude.ai/oauth/authorize') {
    const consent = f.consentPage('GOOD');
    f.respondWith((command) => command.name === 'list_pages'
      ? { ok: true, data: { pages: [{ page_id: 1, url: pageUrl }] } } : consent(command));
    await f.renew();
    await f.elicitations.answer(f.task.id, (await f.card()).id, 'ada', 'accept');
    expect(await f.renew()).toMatchObject({ status: 'opened', page_id: 1 });
    f.sent.length = 0;
  }
  const toAda = (f: Awaited<ReturnType<typeof fixture>>, name: string) => f.sent.filter((c) => c.userId === 'ada' && c.name === name);

  it('the renewal’s card lends no other page of the signer’s browser', async () => {
    const f = await fixture();
    await opened(f);
    // Another page in Ada's browser, though she allows every site: asked or refused as without a renewal.
    await f.browser.setOtherSites('ada', 'allow');
    const other = await f.run('new_page', { url: 'https://example.com/', person: 'ada' });
    expect(['waiting', 'refused']).toContain(other.status);
    expect(toAda(f, 'new_page')).toEqual([]);
    // Unnamed, a command is the task's own person's (Bo's), not the signer's.
    const unnamed = await f.run('new_page', { url: 'https://example.com/' });
    expect(unnamed.status).toBe('done');
    expect(toAda(f, 'new_page')).toEqual([]);
    expect(f.sent.filter((c) => c.name === 'new_page').map((c) => c.userId)).toEqual(['bo']);
    // The renewal's page cannot be sent to another site.
    expect(await f.run('navigate_page', { type: 'url', url: 'https://example.com/', page_id: 1 })).toMatchObject({ status: 'refused', code: 'renewal_page' });
    expect(toAda(f, 'navigate_page')).toEqual([]);
  });

  it('once the renewal’s page left claude.ai, its card covers nothing there', async () => {
    const f = await fixture();
    await opened(f, 'https://example.com/account');
    const consent = f.consentPage('GOOD');
    f.respondWith((command) => command.name === 'list_pages' ? { ok: true, data: { pages: [{ page_id: 1, url: 'https://example.com/account' }] } }
      : command.name === 'click' && !command.approved ? { ok: false, code: 'needs_approval', kind: 'account', label: 'Delete account', site: 'example.com' }
      : consent(command));
    const clicked = await f.run('click', { uid: '9', page_id: 1, person: 'ada' });
    // Not done on its say-so: the sharing card (or a refusal) first, and no approved click reaches the browser.
    expect(clicked.status).not.toBe('done');
    expect(toAda(f, 'click')).toEqual([]);
    expect(f.sent.some((c) => c.approved)).toBe(false);
  });

  it('on the renewal’s own consent page, Authorize needs no second card', async () => {
    const f = await fixture({ otherSites: 'ask' });
    await opened(f);
    expect(await f.run('click', { uid: '7', page_id: 1 })).toMatchObject({ status: 'done', note: expect.stringContaining('tavya took the code itself') });
    expect(toAda(f, 'click')).toHaveLength(2);
    expect((await f.elicitations.records(f.task.id)).filter((record) => record.status === 'open')).toEqual([]);
    expect(await f.renew()).toMatchObject({ status: 'renewed' });
  });

  it('the signer’s browser dropping mid-renewal is said as it is, the task waits for it, and it carries on without a second card', async () => {
    const f = await fixture({ otherSites: 'ask' });
    await opened(f);
    f.online.delete('ada');
    const away = await f.renew();
    expect(away).toMatchObject({ status: 'refused', code: 'offline' });
    expect(away.reason).toMatch(/Allow stands: when you are woken, call renew_model_login again \(no second card\)/);
    expect(away.reason).not.toMatch(/Waiting for Authorize/);
    // A durable waiter for Ada's browser (wiki features/person-devices): her browser's hello wakes this task.
    expect(await f.store.kvGet(`person-device:wait:ada:browser:${f.task.id}`)).toBeDefined();
    f.online.add('ada');
    expect(await f.renew()).toMatchObject({ status: 'authorize', page_id: 1 });
    expect(await f.run('click', { uid: '7', page_id: 1 })).toMatchObject({ status: 'done' });
    expect(await f.renew()).toMatchObject({ status: 'renewed' });
    expect(await f.elicitations.records(f.task.id)).toHaveLength(1);
  });

  it('a browser that drops before the page opened opens it when back, without a second card', async () => {
    const f = await fixture({ otherSites: 'ask' });
    const consent = f.consentPage('GOOD');
    let away = true;
    // Ada's browser goes away just as the page is to open: the hub answers offline for it.
    f.respondWith((command) => command.name === 'new_page' && away ? { ok: false, code: 'offline', error: 'The browser is not connected' } : consent(command));
    await f.renew();
    await f.elicitations.answer(f.task.id, (await f.card()).id, 'ada', 'accept');
    const first = await f.renew();
    expect(first).toMatchObject({ status: 'refused', code: 'offline' });
    away = false;
    expect(await f.renew()).toMatchObject({ status: 'opened', page_id: 1 });
    // Tried twice while it dropped (once more at once, as a page is harmless to open), then once when back.
    expect(f.sent.filter((c) => c.name === 'new_page')).toHaveLength(3);
    expect(await f.elicitations.records(f.task.id)).toHaveLength(1);
  });

  it('another task never sees Claude’s code page either', async () => {
    const f = await fixture();
    f.respondWith(() => ({ ok: true, data: { page_id: 3, url: 'https://platform.claude.com/oauth/code/callback?code=SECRETCODE&state=STATE', site: 'claude.com',
      snapshot: 'Paste this code: SECRETCODE#STATE' } }));
    const shown = await f.run('take_snapshot', { page_id: 3 });
    expect(shown).toMatchObject({ status: 'done' });
    expect(JSON.stringify(shown)).not.toMatch(/SECRET|STATE/);
  });
});

describe.each(storeBackends)('the one-time fill-in ($name)', ({ open }) => {
  it('fills in accounts and the sole signer, never overwrites, and counts', async () => {
    const store = await open();
    closers.push(() => store.close());
    const root = scratch();
    const homes = new ConfigHomeManager(root);
    await store.claimPersonalOrganization('ada');
    const now = Date.now();
    fs.writeFileSync(path.join(homes.ensure('claude', 'work'), '.credentials.json'), credential('tok-1', now + 20 * DAY));
    fs.writeFileSync(path.join(homes.ensure('claude', 'old'), '.credentials.json'), credential('tok-2', now + 20 * DAY, now - 1));
    await store.appendAudit({ principalId: 'user:ada', action: 'http.post.credential:write', scopeKey: 'global', detail: { path: '/api/accounts/connect/code' } });
    const accounts = new ModelLoginAccounts({ store, configHomes: homes, fetch: async () => ({ ok: true, status: 200,
      json: async () => ({ account: { uuid: 'acc-1', email: 'ada@example.com' }, organization: { uuid: 'corg-1', name: 'Team' } }) }) });
    // `old`'s access token has expired: its account is not asked for (no refresh is ever spent on it).
    expect(await accounts.fillOnce()).toEqual({ logins: 2, accounts: 1, signers: 2 });
    expect(await accounts.fillOnce()).toBeUndefined();
    expect(JSON.parse((await store.kvGet(ACCOUNTS_FILLED_MARKER))!)).toMatchObject({ logins: 2, accounts: 1, signers: 2 });
    expect(await accounts.fill()).toEqual({ logins: 2, accounts: 0, signers: 0 });
    expect(await store.modelLoginAccount(modelLoginHandle('org_personal', 'claude', 'work')))
      .toMatchObject({ accountId: 'acc-1', accountEmail: 'ada@example.com', accountOrganizationId: 'corg-1', signedInBy: 'ada' });
    // Two people signing in: which one signed which login is unknown, so none is guessed.
    await store.appendAudit({ principalId: 'user:bo', action: 'http.post.credential:write', scopeKey: 'global', detail: { path: '/api/accounts/connect/code' } });
    await store.moveModelLoginAccount(modelLoginHandle('org_personal', 'claude', 'work'));
    expect(await accounts.fill()).toEqual({ logins: 2, accounts: 1, signers: 0 });
  });
});

describe('installing it from the Task store', () => {
  it('goes to the CEO project from any project, granted model-login:renew, once per organization', async () => {
    const { stubGateway } = await import('./helpers/stub-gateway.js');
    const { TokenAuthority } = await import('../src/platform/tokens.js');
    const { KarmaxApi } = await import('../src/platform/api.js');
    const { AuthorizationService, organizationScope } = await import('../src/platform/authorization.js');
    const { WorldRegistry } = await import('../src/world/registry.js');
    const store = await Store.create(':memory:');
    const tokens = new TokenAuthority(store);
    const authorization = await AuthorizationService.create(store);
    const client = { workflow: { getHandle: () => ({ executeUpdate: async () => ({}), query: async () => undefined,
      describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }), signal: async () => undefined }),
      start: async () => ({ firstExecutionRunId: 'run' }) } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, worlds: new WorldRegistry() });
    const h = await stubGateway({ store, tokens, api, authorization, client });
    closers.push(async () => { await h.close(); await store.close(); });
    const organization = await store.createOrganization({ name: 'Firm', ownerUserId: 'ana' });
    await authorization.grant('system:test', { principalId: 'user:ana', scopeKey: organizationScope(organization.id), profileId: 'superadmin' });
    const { project: ceo } = await store.ensureOrganizationCoordinatorProject(organization.id);
    const site = await store.createProject('Site', { repos: ['/tmp'], defaultBase: 'main', defaultTarget: 'main' }, organization.id);
    const { token } = await tokens.mintPrincipal('user:ana', ['*'], undefined, 3_600_000);
    (h.gateway as any).sessions.set('session-ana', { user: 'ana', userId: 'ana', apiToken: token });
    const call = async (method: string, at: string, body?: unknown) => {
      const response = await fetch(`${h.base}${at}`, { method, headers: { authorization: 'Bearer session-ana', 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, json: await response.json() as any };
    };
    const installed = await call('POST', `/api/projects/${site.id}/task-store/${RENEW_LOGIN_TEMPLATE_ID}`, {});
    expect(installed.status, JSON.stringify(installed.json)).toBe(201);
    const series = installed.json.task ?? installed.json;
    expect(series).toMatchObject({ projectId: ceo.id, params: expect.objectContaining({ repeatable: true, template: RENEW_LOGIN_TEMPLATE_ID }) });
    const granted = await store.db.prepare(`SELECT detail FROM audit_log WHERE action='permission.granted'`).all() as Array<{ detail: string }>;
    expect(granted.map((row) => JSON.parse(row.detail))).toEqual([expect.objectContaining({ taskId: series.id, capabilities: ['model-login:renew'] })]);
    // Listed as installed wherever it is listed from; a second install opens the same one.
    const listed = (await call('GET', `/api/projects/${site.id}/task-store`)).json.tasks.find((item: any) => item.id === RENEW_LOGIN_TEMPLATE_ID);
    expect(listed).toMatchObject({ organizationWide: true, installed: [series.id] });
    const again = await call('POST', `/api/projects/${site.id}/task-store/${RENEW_LOGIN_TEMPLATE_ID}`, {});
    expect((again.json.task ?? again.json).id).toBe(series.id);
    // The renewal route is a task agent's: a person's session is turned away.
    expect((await call('POST', '/api/model-logins/renew', { login: 'model-login:x:claude:y' })).status).toBe(400);
  });
});
