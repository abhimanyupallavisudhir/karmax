import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { pushAnswers } from '../src/collaboration/push-delivery.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * A request to add a site to a login (wiki features/login-sites § Adding a site), with #1566's shape: a NatWest
 * login synced from a pass store lists digidocs.natwest.com, and the sign-in page is on www.onlinebanking.natwest.com.
 * The fill is refused and tavya itself asks "Let agents use “NATWEST 9352” on onlinebanking.natwest.com?", decided as
 * a reveal of the item is, answered in one tap from the Status card, the list row or a notification; a yes adds the site
 * for good (and a sync of the store keeps it), and the fill then goes through. The real gateway, KarmaxApi and vault;
 * a stand-in for the person's tavya extension.
 */
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let api: KarmaxApi;
let broker: CredentialBroker;
let org: string;
let shop: { id: string; name: string };
let vault: VaultItems;
let port = 49_960;

const CRN = '1234567890';
type Command = { name: string; args: Record<string, unknown> };
type Reply = { ok: true; data: Record<string, unknown> } | ({ ok: false; error: string; code?: string } & Record<string, unknown>);
let sent: Command[];
let respond: (command: Command) => Reply;

/** The extension finding the field on `origin` (the tab on `page`): refused unless the item lists its site. */
function onPage(origin: string, page = `${origin}/login`, opts: { oldExtension?: boolean } = {}) {
  return (command: Command): Reply => {
    if (command.name === 'list_pages') return { ok: true, data: { pages: [{ page_id: 1, url: page, selected: true }] } };
    if (command.name !== 'fill_credential') return { ok: true, data: { page_id: 1, url: page } };
    const host = new URL(origin).hostname;
    const domains = (command.args.domains as string[]) ?? [];
    if (!domains.some((domain) => host === domain || host.endsWith(`.${domain}`)))
      return { ok: false, error: `Refused: the field is on ${origin}, which is not one of the credential's sites (${domains.join(', ')}).`,
        code: 'origin_mismatch', origin, ...(opts.oldExtension ? {} : { page }) };
    return { ok: true, data: { page_id: 1, url: page, ...(typeof command.args.value === 'string' ? { filled: true } : { checked: true }), origin } };
  };
}

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-site-request-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  store.connectUserNames(async () => [{ id: 'owner', name: 'Owner' }, { id: 'developer', name: 'Dev' }] as any);
  await setRolloutStage(store, 'person-browser', 'on');
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:developer', scopeKey: projectScope(shop.id), profileId: 'developer' });
  await store.setOrganizationMembership(org, 'developer', 'member');
  broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  vault = new VaultItems(store, broker, directory, org);
  const worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, taskQueue: 'test',
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'site request' } });
  server = await gateway.listen(await findFreePortFrom(port += 10));
  // The owner's tavya extension, standing in (as tests/person-browser-fill.test.ts).
  sent = [];
  respond = onPage('https://www.onlinebanking.natwest.com');
  const connection = { id: 'c-owner', kind: 'extension', userId: 'owner', grantId: 'g-owner', device: { id: 'd-owner', browser: 'Chrome', version: '1.8.1' },
    pages: new Set<string>(), attached: new Map(), learned: new Set<string>(), decides: true, credentials: true, characters: true, focused: true, pending: new Map(), alive: true,
    lastHeard: Date.now(), connectedAt: Date.now(), policy: { version: 0, json: '', acked: 0, waiters: [] }, ws: { readyState: 1 } };
  Object.assign((gateway as any).browserHub, {
    pick: () => connection, online: () => [connection], whenOnline: async () => false, policyHeld: async () => true,
    pushPolicy: (c: any, policy: unknown) => { c.policy.json = JSON.stringify(policy); c.policy.version++; c.policy.acked = c.policy.version; return c.policy.version; },
    commandOn: async (_c: unknown, command: Command) => { sent.push({ name: command.name, args: { ...command.args } }); return respond(command); },
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  await store?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function person(userId: string, projectId?: string) {
  const caps = await authorization.capabilities(`user:${userId}`, projectId, org);
  return (await tokens.mintPrincipal(`user:${userId}`, caps, projectId, undefined, org)).token;
}
async function agent(taskId: string) {
  const caps = await authorization.capabilities('user:owner', shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:owner', projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as any };
}
const task = () => store.createTask({ projectId: shop.id, title: 'Send £100 from NatWest', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
  createdBy: { kind: 'user', userId: 'owner' } });
const q = () => `?organizationId=${org}`;
/** #1566's login, as the pass-git connector mirrored it: one site, a customer number among its named fields. */
const natwest = (domains = ['digidocs.natwest.com']) => vault.save({ type: 'login', label: 'finances/banks/NATWEST 9352', domains,
  secrets: { password: 'pw-natwest' }, named: [{ name: 'CRN', value: CRN }], policy: { use: 'auto', reveal: 'ask' },
  provenance: { source: 'connector:pass-git', externalId: 'finances/banks/NATWEST 9352', syncedAt: Date.now(), passNotesVersion: 4 } });

describe('a fill on a site the login does not list asks to add it', () => {
  it('#1566: asks once, in one tap from the row and a notification; a yes adds the site for good and the fill goes through', async () => {
    const item = await natwest();
    const work = await task();
    const asker = await agent(work.id);
    const fill = () => call(asker, 'POST', '/api/vault/fill', { itemId: item.id, field: 'CRN', uid: '12' });

    const refused = await fill();
    expect(refused.body).toMatchObject({ status: 'needs_approval', code: 'site_not_listed', itemId: item.id, site: 'onlinebanking.natwest.com' });
    expect(refused.body.reason).toMatch(/is saved for digidocs\.natwest\.com, not onlinebanking\.natwest\.com.*asked whoever decides it.*resumed.*fill_credential again.*Do not ask for it in a message/);
    // Checked only: the customer number never left the server.
    expect(sent.filter((command) => command.name === 'fill_credential').map((command) => command.args.value)).toEqual([undefined]);
    // Asked again before an answer: the same request, not a second one.
    expect((await fill()).body.requestId).toBe(refused.body.requestId);
    expect(await vault.requests({ taskId: work.id })).toHaveLength(1);

    // Its Status item for the owner: the login by name (never its id), the site, its sites now and that they share natwest.com.
    const owner = await person('owner');
    const status = (await call(owner, 'GET', `/api/tasks/${work.id}/status${q()}&answers=1`)).body;
    const ask = status.items.find((candidate: any) => candidate.id === `credential:${refused.body.requestId}`);
    expect(ask).toMatchObject({ kind: 'credential', title: 'Let agents use “NATWEST 9352” on onlinebanking.natwest.com?',
      line: 'Same domain (natwest.com) as its sites: digidocs.natwest.com', mayDecide: true,
      alertTitle: 'Add onlinebanking.natwest.com to the natwest.com login?' });
    expect(JSON.stringify(ask)).not.toMatch(/vi_[a-z0-9]+/);
    expect(ask.actions.map((action: any) => action.label)).toEqual(['Allow', 'Deny']);
    expect(ask.inlineAnswers.map((answer: any) => answer.label)).toEqual(['Allow', 'Deny']);
    // Its notification: the label has digits a notification never shows, so it says the login by its domain, with Allow and Deny.
    const seq = (await store.eventsSince(work.id, 0)).find((event) => event.type === 'credential.approval-requested')!.seq;
    const offered = await api.inboxAnswers({ id: 'i1', organizationId: org, userId: 'owner', eventSeq: seq, taskId: work.id, kind: 'approval-requested',
      urgency: 'high', unread: true, actionable: true, createdAt: Date.now() });
    const push = pushAnswers(offered!.answers, offered!.item, offered!.title);
    expect(push).toMatchObject({ said: 'Add onlinebanking.natwest.com to the natwest.com login?', unlock: true });
    expect(push.answers!.map((answer) => answer.label)).toEqual(['Allow', 'Deny']);
    // The conversation's card says the same.
    const card = (await call(owner, 'GET', `/api/vault/requests${q()}&taskId=${work.id}`)).body[0];
    expect(card).toMatchObject({ kind: 'site', addSite: 'onlinebanking.natwest.com', ask: 'Let agents use “NATWEST 9352” on onlinebanking.natwest.com?',
      line: 'Same domain (natwest.com) as its sites: digidocs.natwest.com', mayApprove: true });

    // Allow, from the row (the very call a notification's Allow makes).
    const resumed = vi.spyOn(KarmaxApi.prototype, 'resumeAfterCredentialDecision');
    const allowed = await call(owner, 'POST', `/api/tasks/${work.id}/asks/${encodeURIComponent(ask.id)}/answer${q()}`, { answer: 'allow' });
    expect(allowed.status).toBe(200);
    expect(await vault.get(item.id)).toMatchObject({ domains: ['digidocs.natwest.com', 'onlinebanking.natwest.com'], addedDomains: ['onlinebanking.natwest.com'] });
    expect(String(resumed.mock.calls[0]![1])).toMatch(/onlinebanking\.natwest\.com was added to the sites of "finances\/banks\/NATWEST 9352".*fill_credential again/);
    expect((await store.auditSince(0, 5000)).some((row: any) => row.action === 'vault.site.added')).toBe(true);

    // The fill goes through, the customer number typed only on the host just checked; and so for every later task.
    sent.length = 0;
    expect((await fill()).body).toMatchObject({ status: 'done', filled: true });
    expect(sent.filter((command) => command.name === 'fill_credential').map((command) => [command.args.domains, command.args.value]))
      .toEqual([[['digidocs.natwest.com', 'onlinebanking.natwest.com'], undefined], [['www.onlinebanking.natwest.com'], CRN]]);
    const later = await task();
    expect((await call(await agent(later.id), 'POST', '/api/vault/fill', { itemId: item.id, field: 'CRN', uid: '12' })).body).toMatchObject({ status: 'done' });
    expect(await vault.requests({ taskId: later.id })).toEqual([]);
  });

  it('a yes grants no use by itself: an item that asks before use still asks', async () => {
    const item = await vault.save({ type: 'login', label: 'Bank', domains: ['bank.example.com'], secrets: { password: 'pw' }, policy: { use: 'ask', reveal: 'ask' } });
    const work = await task();
    const site = await vault.request({ taskId: work.id, projectId: shop.id, caps: [], itemId: item.id, kind: 'site', addSite: 'secure.bankgroup.example' });
    await vault.resolve(site.requestId!, { action: 'always', by: 'user:owner' });
    expect((await vault.get(item.id))!.domains).toEqual(['bank.example.com', 'secure.bankgroup.example']);
    expect((await vault.access([], work.id, (await vault.get(item.id))!, 'use')).status).toBe('needs_approval');
  });

  it('another domain is the riskier case: said first, and flagged', async () => {
    await natwest();
    const item = (await vault.list())[0]!;
    respond = onPage('https://secure.rbs.co.uk');
    const work = await task();
    const asked = await call(await agent(work.id), 'POST', '/api/vault/fill', { itemId: item.id, field: 'CRN', uid: '12' });
    expect(asked.body).toMatchObject({ status: 'needs_approval', site: 'secure.rbs.co.uk' });
    const ask = (await call(await person('owner'), 'GET', `/api/tasks/${work.id}/status${q()}`)).body.items.find((candidate: any) => candidate.kind === 'credential');
    expect(ask).toMatchObject({ title: 'Let agents use “NATWEST 9352” on secure.rbs.co.uk?', line: '⚠ Another domain than its sites: digidocs.natwest.com',
      alertTitle: '⚠ Add secure.rbs.co.uk to the natwest.com login?' });
    // Its notification says so too.
    const seq = (await store.eventsSince(work.id, 0)).find((event) => event.type === 'credential.approval-requested')!.seq;
    const offered = await api.inboxAnswers({ id: 'i2', organizationId: org, userId: 'owner', eventSeq: seq, taskId: work.id, kind: 'approval-requested',
      urgency: 'high', unread: true, actionable: true, createdAt: Date.now() });
    expect(pushAnswers(offered!.answers, offered!.item, offered!.title)).toMatchObject({ said: '⚠ Add secure.rbs.co.uk to the natwest.com login?' });
  });

  it('asks nothing for a page that is not https, an address, a frame of another site or a shared domain: the refusal says why', async () => {
    const item = await natwest();
    const work = await task();
    const asker = await agent(work.id);
    const cases: Array<[ReturnType<typeof onPage>, RegExp]> = [
      [onPage('http://onlinebanking.natwest.com'), /tavya does not ask to add it to the login's sites: http:\/\/onlinebanking\.natwest\.com is not https/],
      [onPage('https://10.0.0.7'), /10\.0\.0\.7 is an address, not a site/],
      [onPage('https://pay.evil.example', 'https://www.onlinebanking.natwest.com/login'), /a frame from pay\.evil\.example, another site than its page \(www\.onlinebanking\.natwest\.com\)/],
      [onPage('https://github.io'), /github\.io is shared by many people’s sites/],
    ];
    for (const [page, why] of cases) {
      respond = page;
      const answer = await call(asker, 'POST', '/api/vault/fill', { itemId: item.id, field: 'CRN', uid: '12' });
      expect(answer.body).toMatchObject({ status: 'refused', code: 'origin_mismatch' });
      expect(answer.body.reason).toMatch(why);
    }
    expect(await vault.requests({ taskId: work.id })).toEqual([]);
  });

  it('an extension before 1.8.1 sends no tab address: it is read from its pages, and a frame of another site still asks nothing', async () => {
    const item = await natwest();
    const work = await task();
    respond = onPage('https://www.onlinebanking.natwest.com', undefined, { oldExtension: true });
    const asked = await call(await agent(work.id), 'POST', '/api/vault/fill', { itemId: item.id, field: 'CRN', uid: '12' });
    expect(asked.body).toMatchObject({ status: 'needs_approval', site: 'onlinebanking.natwest.com' });
    expect(sent.map((command) => command.name)).toContain('list_pages');
    const other = await task();
    respond = onPage('https://pay.evil.example', 'https://www.onlinebanking.natwest.com/login', { oldExtension: true });
    expect((await call(await agent(other.id), 'POST', '/api/vault/fill', { itemId: item.id, field: 'CRN', uid: '12' })).body)
      .toMatchObject({ status: 'refused', code: 'origin_mismatch' });
  });

  it('a login with no sites asks to add the field’s site too', async () => {
    const item = await vault.save({ type: 'login', label: 'finances/banks/NATWEST 9352', secrets: { password: 'pw' }, policy: { use: 'auto', reveal: 'ask' } });
    const work = await task();
    const asked = await call(await agent(work.id), 'POST', '/api/vault/fill', { itemId: item.id, field: 'password', uid: '12' });
    expect(asked.body).toMatchObject({ status: 'needs_approval', code: 'site_not_listed', site: 'onlinebanking.natwest.com' });
    expect(asked.body.reason).toMatch(/has no sites saved/);
    const ask = (await call(await person('owner'), 'GET', `/api/tasks/${work.id}/status${q()}`)).body.items.find((candidate: any) => candidate.kind === 'credential');
    expect(ask).toMatchObject({ line: '⚠ It has no sites yet' });
  });

  it('decided as a reveal of the item is: not by whoever may only use it; a no is final for the task', async () => {
    const item = await natwest();
    const work = await task();
    const asker = await agent(work.id);
    const asked = await call(asker, 'POST', '/api/vault/fill', { itemId: item.id, field: 'CRN', uid: '12' });
    const target = `/api/vault/requests/${asked.body.requestId}/resolve?projectId=${shop.id}`;
    const developer = await person('developer', shop.id);
    const theirs = (await call(developer, 'GET', `/api/tasks/${work.id}/status?projectId=${shop.id}`)).body.items.find((candidate: any) => candidate.kind === 'credential');
    expect(theirs).toMatchObject({ mayDecide: false });
    expect((await call(developer, 'POST', target, { action: 'always' })).status).toBe(403);
    expect((await vault.get(item.id))!.domains).toEqual(['digidocs.natwest.com']);

    vi.spyOn(KarmaxApi.prototype, 'resumeAfterCredentialDecision').mockResolvedValue({ resumed: true } as any);
    expect((await call(await person('owner'), 'POST', `/api/vault/requests/${asked.body.requestId}/resolve${q()}`, { action: 'deny' })).status).toBe(200);
    const again = await call(asker, 'POST', '/api/vault/fill', { itemId: item.id, field: 'CRN', uid: '12' });
    expect(again.body).toMatchObject({ status: 'denied', code: 'site_denied', site: 'onlinebanking.natwest.com' });
    expect(again.body.reason).toMatch(/said no to using .*on onlinebanking\.natwest\.com in this task.*Do not ask again/);
    expect(await vault.requests({ taskId: work.id })).toHaveLength(1);
    expect((await vault.get(item.id))!.domains).toEqual(['digidocs.natwest.com']);
  });
});
