import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems, itemHandle } from '../src/autonomy/vault-items.js';
import { TaskSecrets, secretScope } from '../src/autonomy/task-secrets.js';
import { Connectors, type CredentialConnector } from '../src/autonomy/connectors.js';
import { settleTaskRequests } from '../src/platform/settled-requests.js';
import { connectReferenceCopies } from '../src/autonomy/vault-items.js';
import { browseManager, cachedManagerClients, deleteOwnerManagers, getManager, linkManager, listManagers, managerTokenHandle, parseOpRef,
  readReference, setManagerSdks, setManagerTimeouts, unlinkManager, type PasswordManagerLink } from '../src/autonomy/password-managers.js';
import { storeBackends } from './helpers/store-backends.js';
import { BITWARDEN_ORG, BITWARDEN_SECRET_ID, BITWARDEN_TOKEN, ONE_PASSWORD_TOKEN, fakeManagers, generated } from './helpers/fake-password-managers.js';

/**
 * 1Password and Bitwarden as live references (wiki features/vault-connectors §
 * References, features/personal-items § Password managers): a vault item that
 * points into a linked manager holds no secret; its value is fetched at the
 * moment of use, through the same access decision as any item's, and nothing
 * of it is kept: not in the vault, the store (any table), events, the audit
 * log or logs. The scrubber still redacts it, by fetching it again in memory.
 */
let fake: ReturnType<typeof fakeManagers>;
beforeEach(() => { fake = fakeManagers(); setManagerSdks(fake.sdks); });
afterEach(() => { setManagerSdks(undefined); connectReferenceCopies(undefined); });

/** Every row of every table, as text: where a value would be if anything kept it. */
async function everything(store: Store): Promise<string> {
  const tables = store.db.dialect === 'postgres'
    ? (await store.db.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()").all()) as Array<{ name: string }>
    : (await store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) as Array<{ name: string }>;
  const out: string[] = [];
  for (const { name } of tables) out.push(JSON.stringify(await store.db.prepare(`SELECT * FROM "${name}"`).all()));
  return out.join('\n');
}

describe.each(storeBackends)('password manager references ($name)', ({ open }) => {
  const dirs: string[] = [];
  let store: Store;
  afterEach(async () => {
    await store?.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function fixture() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-refs-'));
    dirs.push(home);
    store = await open();
    const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
    for (const user of ['abhi', 'jane', 'admin']) await store.setOrganizationMembership(org, user, 'member');
    const project = await store.createProject('Shop', {}, org);
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    const task = (userId: string | undefined, title = 'Work') => store.createTask({ projectId: project.id, title, workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, ...(userId ? { createdBy: { kind: 'user' as const, userId } } : {}) });
    const forTask = (taskId: string) => new VaultItems(store, broker, home, org, undefined, project.id, { taskId });
    const link = (kind: '1password' | 'bitwarden', owner: Parameters<typeof linkManager>[2]['owner'] = { userId: 'abhi' }) => linkManager(store, broker, {
      kind, token: kind === '1password' ? ONE_PASSWORD_TOKEN : BITWARDEN_TOKEN, principal: 'user:abhi', owner,
      ...(kind === 'bitwarden' ? { bitwarden: { organizationId: BITWARDEN_ORG } } : {}) });
    return { home, org, project, broker, task, forTask, link, abhi: VaultItems.personal(store, broker, 'abhi', home) };
  }

  it('links a manager by checking its token, and keeps only the token, in the vault under its owner’s key', async () => {
    const f = await fixture();
    await expect(linkManager(store, f.broker, { kind: '1password', token: 'ops_wrong', principal: 'user:abhi', owner: { userId: 'abhi' } }))
      .rejects.toThrow('1Password did not accept that token: use a service account token that is still active (1Password → Developer → Service accounts).');
    await expect(linkManager(store, f.broker, { kind: 'bitwarden', token: BITWARDEN_TOKEN, principal: 'user:abhi', owner: { userId: 'abhi' } }))
      .rejects.toThrow(/organization ID is required/);
    // A working token with another organization's ID (Bitwarden answers 404): the ID is wrong, not an item.
    await expect(linkManager(store, f.broker, { kind: 'bitwarden', token: BITWARDEN_TOKEN, principal: 'user:abhi', owner: { userId: 'abhi' },
      bitwarden: { organizationId: '11111111-1111-1111-1111-111111111111' } }))
      .rejects.toMatchObject({ status: 400, message: 'That access token is not for a Bitwarden organization with that ID: copy the ID from the Secrets Manager address (…/sm/<organization ID>).' });
    const one = await f.link('1password');
    const bw = await f.link('bitwarden');
    expect(one).toMatchObject({ kind: '1password', label: '1Password', ownerUserId: 'abhi' });
    expect(bw).toMatchObject({ kind: 'bitwarden', bitwarden: { organizationId: BITWARDEN_ORG, region: 'us' } });
    expect((await listManagers(store, { userId: 'abhi' })).map((link) => link.id)).toEqual([one.id, bw.id]);
    expect(await f.broker.scopeOf(managerTokenHandle(one.id))).toBe('user:abhi');
    const org = await f.link('bitwarden', { organizationId: f.org });
    expect(await f.broker.scopeOf(managerTokenHandle(org.id))).toBe(`organization:${f.org}`);
    // The token is nowhere in the database.
    const all = await everything(store);
    expect(all).not.toContain(ONE_PASSWORD_TOKEN);
    expect(all).not.toContain(BITWARDEN_TOKEN);
  });

  it('browses titles, sites and vault names, never a value', async () => {
    const f = await fixture();
    const one = await f.link('1password');
    const listed = await browseManager(f.broker, one, '');
    expect(listed).toEqual([
      { ref: 'op://vault-shared/item-github', title: 'GitHub', type: 'login', vault: 'Shared with tavya', websites: ['github.com'] },
      { ref: 'op://vault-shared/item-stripe', title: 'Stripe live key', type: 'api-key', vault: 'Shared with tavya' },
    ]);
    expect((await browseManager(f.broker, one, 'git')).map((item) => item.title)).toEqual(['GitHub']);
    const bw = await browseManager(f.broker, await f.link('bitwarden'), 'openai');
    expect(bw).toEqual([{ ref: BITWARDEN_SECRET_ID, title: 'OPENAI_API_KEY', type: 'api-key', vault: 'Secrets Manager' }]);
    const shown = JSON.stringify([listed, bw]);
    for (const value of Object.values(fake.values)) expect(shown).not.toContain(value);
    expect(fake.reads).toEqual([]); // browsing read no value at all
  });

  it('fetches a reference at each use, for the task that may use it, and keeps nothing of it anywhere', async () => {
    const f = await fixture();
    const one = await f.link('1password');
    const bw = await f.link('bitwarden');
    const login = await f.abhi.save({ reference: { managerId: one.id, ref: 'op://Shared with tavya/GitHub' } });
    // Its type, name, sites and username come from 1Password; the ref is canonical (ids), its fields what 1Password holds.
    expect(login).toMatchObject({ type: 'login', label: 'GitHub', domains: ['github.com'], username: 'abhi',
      reference: { managerId: one.id, ref: 'op://vault-shared/item-github' }, fields: ['password', 'totp'], ownerUserId: 'abhi' });
    const key = await f.abhi.save({ reference: { managerId: bw.id, ref: BITWARDEN_SECRET_ID } });
    expect(key).toMatchObject({ type: 'api-key', label: 'OPENAI_API_KEY', envVar: 'OPENAI_API_KEY', fields: ['secret'] });
    const field = await f.abhi.save({ type: 'api-key', label: 'Stripe', envVar: 'STRIPE_KEY', reference: { managerId: one.id, ref: 'op://vault-shared/item-stripe/credential' } });
    expect(field.fields).toEqual(['secret']);
    // No secret was stored for them.
    for (const item of [login, key, field]) for (const name of item.fields) expect(await f.broker.hasHandle(itemHandle(item.id, name))).toBe(false);
    fake.reads.length = 0;

    const mine = await f.task('abhi');
    const vault = f.forTask(mine.id);
    const first = fake.values.githubPassword;
    const rotated = generated('pw-rotated-');
    const logs: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args.map(String).join(' ')); }));
    try {
      expect(await vault.envFor(mine.id, [])).toEqual({ OPENAI_API_KEY: fake.values.openaiKey, STRIPE_KEY: fake.values.stripeKey });
      const item = (await vault.get(login.id))!;
      expect((await vault.access([], mine.id, item, 'use')).status).toBe('granted');
      expect(await vault.resolveField(item, 'password', { taskId: mine.id, mode: 'use' })).toBe(fake.values.githubPassword);
      expect(await vault.totp(item, { taskId: mine.id })).toMatch(/^\d{6}$/);
      // Live: a value changed in the manager is what the next use gets.
      fake.values.githubPassword = rotated;
      expect(await vault.resolveField(item, 'password', { taskId: mine.id, mode: 'use' })).toBe(rotated);
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect(fake.reads.length).toBe(5); // each use read the manager (env ×2, password ×2, totp)

    // Nothing of any value is kept: no table (kv, events, audit…), no vault handle, no log line.
    const all = await everything(store);
    const handles = await f.broker.listHandles();
    for (const value of [...Object.values(fake.values), first]) {
      expect(all).not.toContain(value);
      expect(logs.join('\n')).not.toContain(value);
    }
    // The only copies are the task's own, encrypted under Abhi's key, until it ends.
    const copies = handles.filter((handle) => [login.id, key.id, field.id].some((id) => handle.includes(id)));
    expect(copies.every((handle) => handle.startsWith(`reference-use:${mine.id}:`))).toBe(true);
    for (const handle of copies) expect(await f.broker.scopeOf(handle)).toBe('user:abhi');
    connectReferenceCopies(f.broker);
    await settleTaskRequests(store, f.org, mine.id, 'done');
    expect((await f.broker.listHandles()).filter((handle) => [login.id, key.id, field.id].some((id) => handle.includes(id)))).toEqual([]);
    // The uses are audited, by item and field.
    expect(all).toContain('"vault.used"');
  });

  it('keeps a value a task used encrypted until the task ends, so scrubbing never depends on the manager', async () => {
    const f = await fixture();
    connectReferenceCopies(f.broker);
    const one = await f.link('1password');
    const login = await f.abhi.save({ reference: { managerId: one.id, ref: 'op://vault-shared/item-github' } });
    const mine = await f.task('abhi');
    const vault = f.forTask(mine.id);
    const first = await vault.resolveField((await vault.get(login.id))!, 'password', { taskId: mine.id, mode: 'reveal' });
    // Rotated in 1Password, used again: both values are the task's to hide.
    fake.values.githubPassword = generated('pw-rotated-');
    const second = await vault.resolveField((await vault.get(login.id))!, 'password', { taskId: mine.id, mode: 'reveal' });
    const copies = (await f.broker.listHandles()).filter((handle) => handle.startsWith(`reference-use:${mine.id}:`));
    expect(copies.length).toBe(2);
    for (const handle of copies) expect(await f.broker.scopeOf(handle)).toBe('user:abhi');
    // The manager is gone (revoked, rate-limited, unlinked): the scrubber still hides both.
    fake.revoke(ONE_PASSWORD_TOKEN);
    await unlinkManager(store, f.broker, one, 'user:abhi');
    const scrubber = await new TaskSecrets({ store, broker: f.broker }, await secretScope(store, mine.id)).refresh();
    expect(scrubber.scrub(`was ${first}, now ${second}.`)).toBe('was [redacted], now [redacted].');
    expect(await everything(store)).not.toContain(first);
    // When the task ends, the copies go.
    await settleTaskRequests(store, f.org, mine.id, 'done');
    expect((await f.broker.listHandles()).filter((handle) => handle.startsWith('reference-use:'))).toEqual([]);
    expect(await store.kvEntries(`secretref:${mine.id}:handle:reference-use:`)).toEqual([]);
  });

  it('never lets a reference leave through connector write-back, or be read unaudited', async () => {
    const f = await fixture();
    const orgs = await f.link('1password', { organizationId: f.org });
    const org = new VaultItems(store, f.broker, f.home, f.org);
    const item = await org.save({ reference: { managerId: orgs.id, ref: 'op://vault-shared/item-stripe' } });
    const written: string[] = [];
    const connector: CredentialConnector = {
      name: 'fake-store',
      describe: async () => ({ name: 'fake-store', label: 'Fake', available: true, canPush: true, canUpdate: true, detail: 'fake' }),
      list: async () => [],
      pull: async () => ({ items: [], failures: [] }),
      push: async (pushed) => { written.push(JSON.stringify(pushed)); return { externalId: 'x1' }; },
      updateSecret: async (_id, _field, value) => { written.push(value); },
    };
    const connectors = new Connectors(store, org, f.broker, f.org);
    connectors.register(connector);
    await connectors.setConfig('fake-store', { writeBack: true });
    await expect(connectors.writeBack('fake-store', item.id)).rejects.toThrow(/read live from its password manager/);
    expect(await connectors.writeBackCreated(item.id)).toEqual([{ connector: 'fake-store', error: expect.stringMatching(/read live/) }]);
    await org.setExternalId(item.id, 'fake-store', 'x1');
    expect(await connectors.propagate(item.id, ['secret'])).toBeUndefined();
    expect(written).toEqual([]);
    await expect(org.readSecret(item, 'secret')).rejects.toThrow(/read live from its password manager/);
    expect(fake.reads.filter((read) => read.includes('stripe'))).toEqual(['1password:item-stripe']); // only creating read it
  });

  it('says plainly when the token was revoked or the manager cannot be reached', async () => {
    const f = await fixture();
    const one = await f.link('1password');
    const bw = await f.link('bitwarden');
    const login = await f.abhi.save({ reference: { managerId: one.id, ref: 'op://vault-shared/item-github' } });
    const key = await f.abhi.save({ reference: { managerId: bw.id, ref: BITWARDEN_SECRET_ID } });
    // A reference to something not (or no longer) in the manager.
    await expect(f.abhi.save({ reference: { managerId: bw.id, ref: 'a1b2c3d4-0000-4000-8000-0000000000ff' } }))
      .rejects.toThrow('“a1b2c3d4-0000-4000-8000-0000000000ff” is no longer in Bitwarden, or “Bitwarden” can no longer see it.');
    const mine = await f.task('abhi');
    const vault = f.forTask(mine.id);
    fake.setUnreachable(true);
    await expect(vault.resolveField((await vault.get(login.id))!, 'password', { taskId: mine.id, mode: 'use' }))
      .rejects.toThrow('1Password could not be reached just now; try again in a moment.');
    fake.setUnreachable(false);
    fake.revoke(ONE_PASSWORD_TOKEN);
    fake.revoke(BITWARDEN_TOKEN);
    await expect(vault.resolveField((await vault.get(login.id))!, 'password', { taskId: mine.id, mode: 'use' }))
      .rejects.toThrow('1Password refused tavya’s access to “1Password”: its token was revoked or has expired. Its owner can link 1Password again.');
    const skipped: Array<{ source: string; reason: string }> = [];
    expect(await vault.envFor(mine.id, [], undefined, skipped)).toEqual({});
    expect(skipped).toEqual([{ source: `vault item "${key.label}"`, reason: expect.stringMatching(/^Bitwarden refused tavya’s access .*revoked/) }]);
  });

  it('points only at a manager of the item’s own owner, never changes, and goes when its manager is unlinked', async () => {
    const f = await fixture();
    const mine = await f.link('1password');
    const janes = await linkManager(store, f.broker, { kind: '1password', token: ONE_PASSWORD_TOKEN, principal: 'user:jane', owner: { userId: 'jane' } });
    const orgs = await f.link('1password', { organizationId: f.org });
    const projects = await f.link('1password', { organizationId: f.org, projectId: f.project.id });
    const org = new VaultItems(store, f.broker, f.home, f.org);
    // A person's item: their own manager only.
    await expect(f.abhi.save({ reference: { managerId: janes.id, ref: 'op://vault-shared/item-github' } })).rejects.toThrow(/no password manager .* of yours/);
    await expect(f.abhi.save({ reference: { managerId: orgs.id, ref: 'op://vault-shared/item-github' } })).rejects.toThrow(/of yours/);
    // The organization's item: the organization's manager; a project's: that project's.
    await expect(org.save({ reference: { managerId: mine.id, ref: 'op://vault-shared/item-github' } })).rejects.toThrow(/of this organization/);
    await expect(org.save({ reference: { managerId: projects.id, ref: 'op://vault-shared/item-github' } })).rejects.toThrow(/of this organization/);
    await expect(org.save({ ownerProjectId: f.project.id, reference: { managerId: orgs.id, ref: 'op://vault-shared/item-github' } })).rejects.toThrow(/of this project/);
    const shared = await org.save({ reference: { managerId: orgs.id, ref: 'op://vault-shared/item-stripe' } });
    expect(shared).toMatchObject({ type: 'api-key', label: 'Stripe live key', reference: { managerId: orgs.id } });
    const own = await org.save({ ownerProjectId: f.project.id, reference: { managerId: projects.id, ref: 'op://vault-shared/item-stripe' } });
    expect(own.ownerProjectId).toBe(f.project.id);
    // It holds no secret and its reference is fixed.
    await expect(org.save({ id: shared.id, secrets: { secret: 'typed-in-value-123456789' } })).rejects.toThrow(/read live .* change it there/);
    await expect(org.save({ id: shared.id, reference: { managerId: orgs.id, ref: 'op://vault-shared/item-github' } })).rejects.toThrow(/cannot change/);
    expect((await org.save({ id: shared.id, label: 'Stripe' })).label).toBe('Stripe');
    // A reference of the wrong shape, or a type 1Password does not hold.
    await expect(f.abhi.save({ reference: { managerId: mine.id, ref: 'github' } })).rejects.toThrow(/op:\/\/<vault>\/<item>/);
    await expect(f.abhi.save({ type: 'ssh-key', reference: { managerId: mine.id, ref: 'op://vault-shared/item-github' } }))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/is a login in 1Password/) });
    // Unlinking takes its references with it (the caller deletes them), and the token.
    expect(await org.deleteReferencesTo(orgs.id)).toBe(1);
    await unlinkManager(store, f.broker, (await getManager(store, orgs.id)) as PasswordManagerLink, 'user:owner');
    expect(await getManager(store, orgs.id)).toBeUndefined();
    expect(await f.broker.hasHandle(managerTokenHandle(orgs.id))).toBe(false);
    expect((await org.list()).map((item) => item.id)).toEqual([own.id]);
    // A project's deletion takes its links; the organization's keep.
    await deleteOwnerManagers(store, f.broker, { organizationId: f.org, projectId: f.project.id });
    expect(await listManagers(store, { organizationId: f.org })).toEqual([]);
    expect((await listManagers(store, { userId: 'abhi' })).length).toBe(1);
  });

  it('goes with its organization or project, token and all', async () => {
    const f = await fixture();
    const orgs = await f.link('1password', { organizationId: f.org });
    const projects = await f.link('bitwarden', { organizationId: f.org, projectId: f.project.id });
    await new VaultItems(store, f.broker, f.home, f.org).save({ ownerProjectId: f.project.id, reference: { managerId: projects.id, ref: BITWARDEN_SECRET_ID } });
    const { deleteOrganizationAutonomy, deleteProjectCredentials } = await import('../src/autonomy/cleanup.js');
    await deleteProjectCredentials(store, f.broker, f.org, f.project.id, { home: f.home });
    expect((await listManagers(store, { organizationId: f.org })).map((link) => link.id)).toEqual([orgs.id]);
    expect(await f.broker.hasHandle(managerTokenHandle(projects.id))).toBe(false);
    expect(await new VaultItems(store, f.broker, f.home, f.org).list()).toEqual([]);
    await deleteOrganizationAutonomy(store, f.broker, f.org, f.home);
    expect(await listManagers(store, { organizationId: f.org })).toEqual([]);
    expect(await getManager(store, orgs.id)).toBeUndefined();
    expect(await f.broker.hasHandle(managerTokenHandle(orgs.id))).toBe(false);
  });

  it('reaches tasks exactly as a personal item does: others ask the owner, and an unlinked manager stops it', async () => {
    const f = await fixture();
    const one = await f.link('1password');
    const login = await f.abhi.save({ reference: { managerId: one.id, ref: 'op://vault-shared/item-github' } });
    const hidden = await f.abhi.save({ sharing: { visibility: 'private' }, reference: { managerId: one.id, ref: 'op://vault-shared/item-stripe' } });
    const janes = await f.task('jane');
    const vault = f.forTask(janes.id);
    expect((await vault.list()).map((item) => item.id)).toEqual([login.id]);
    const item = (await vault.get(login.id))!;
    expect((await vault.access(['use-credential:*'], janes.id, item, 'use')).status).toBe('needs_approval');
    const asked = await vault.request({ taskId: janes.id, caps: ['use-credential:*'], itemId: login.id });
    expect(asked).toMatchObject({ status: 'needs_approval' });
    expect((await vault.requests())[0]).toMatchObject({ ownerUserId: 'abhi', audience: ['user:abhi'] });
    // An administrator's grant does not cover it; only Abhi's decision does.
    expect(await vault.envFor(janes.id, ['use-credential:*'])).toEqual({});
    await vault.resolve(asked.requestId!, { action: 'once', by: 'user:abhi' });
    expect((await vault.access([], janes.id, item, 'use', { consume: true })).status).toBe('granted');
    expect(await vault.resolveField(item, 'password', { taskId: janes.id, mode: 'use' })).toBe(fake.values.githubPassword);
    expect(hidden.sharing?.visibility).toBe('private');
    // Unlinked (its items stay only if nobody deleted them): a plain error, no value.
    await unlinkManager(store, f.broker, one, 'user:abhi');
    await expect(vault.resolveField(item, 'password', { taskId: janes.id, mode: 'use' })).rejects.toThrow(/password manager is no longer linked/);
  });
});

describe('password manager clients', () => {
  const dirs: string[] = [];
  afterEach(() => { setManagerTimeouts(undefined); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
  const broker = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-clients-')); dirs.push(dir); return new CredentialBroker(new Vault(path.join(dir, 'vault'))); };
  const memory = () => { const kv = new Map<string, string>(); return { kvGet: (k: string) => kv.get(k), kvSet: (k: string, v: string) => { kv.set(k, v); }, kvDelete: (k: string) => { kv.delete(k); } }; };

  it('caches a client only once it signed in, and forgets expired ones', async () => {
    setManagerTimeouts({ callMs: 50, clientMs: 10_000 });
    const b = broker();
    const store = memory();
    const link = await linkManager(store, b, { kind: '1password', token: ONE_PASSWORD_TOKEN, principal: 'user:abhi', owner: { userId: 'abhi' } });
    const ref = { managerId: link.id, ref: 'op://vault-shared/item-stripe' };
    // Revoked: the signed-in client is dropped. A new sign-in that hangs times out…
    fake.revoke(ONE_PASSWORD_TOKEN);
    await expect(readReference(b, link, ref, 'secret', 'api-key')).rejects.toMatchObject({ reason: 'revoked' });
    fake.restore(ONE_PASSWORD_TOKEN);
    fake.setHang(true);
    await expect(readReference(b, link, ref, 'secret', 'api-key')).rejects.toThrow('could not be reached');
    // …and does not stand in for the next one.
    fake.setHang(false);
    expect(await readReference(b, link, ref, 'secret', 'api-key')).toBe(fake.values.stripeKey);
    // Expired clients are evicted, not kept beside the new ones.
    setManagerTimeouts({ callMs: 50, clientMs: 0 });
    for (let i = 0; i < 3; i++) await readReference(b, link, ref, 'secret', 'api-key');
    expect(cachedManagerClients()).toBeLessThanOrEqual(1);
  });

  it('never repeats an SDK’s own message, which may hold a value', async () => {
    const b = broker();
    const link = await linkManager(memory(), b, { kind: '1password', token: ONE_PASSWORD_TOKEN, principal: 'user:abhi', owner: { userId: 'abhi' } });
    fake.failOddly('invalidValue: "hunter2-very-secret-9q8w7e" is not accepted');
    const failed = await readReference(b, link, { managerId: link.id, ref: 'op://vault-shared/item-stripe' }, 'secret', 'api-key').catch((error: Error) => error);
    expect(failed).toMatchObject({ reason: 'unreachable', status: 502 });
    expect((failed as Error).message).toBe('1Password could not read “op://vault-shared/item-stripe” (Error).');
    expect((failed as Error).message).not.toContain('hunter2');
    fake.failOddly(undefined);
  });

  it('runs the official SDKs, which refuse a token that is not one', async () => {
    setManagerSdks(undefined);
    const b = broker();
    for (const [kind, token] of [['1password', ['ops', 'not-a-token'].join('_')], ['bitwarden', ['0', 'not', 'a-token'].join('.')]] as const) {
      const refused = await linkManager(memory(), b, { kind, token, principal: 'user:abhi', owner: { userId: 'abhi' },
        bitwarden: { organizationId: BITWARDEN_ORG } }).catch((error: Error) => error);
      expect(refused, kind).toMatchObject({ reason: 'revoked', status: 400, message: expect.stringMatching(/did not accept that/) });
    }
  }, 60_000);
});

describe('1Password secret references', () => {
  it('reads op://vault/item and op://vault/item/field', () => {
    expect(parseOpRef('op://Shared/GitHub')).toEqual({ vault: 'Shared', item: 'GitHub' });
    expect(parseOpRef('op://Shared/GitHub/section/password?attribute=otp')).toEqual({ vault: 'Shared', item: 'GitHub', field: 'section/password' });
    expect(parseOpRef('op://Shared%20vault/Git%20Hub')).toEqual({ vault: 'Shared vault', item: 'Git Hub' });
    expect(parseOpRef('https://example.com')).toBeUndefined();
    expect(parseOpRef('op://only-vault')).toBeUndefined();
  });
});
