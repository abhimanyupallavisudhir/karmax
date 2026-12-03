import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems, itemHandle } from '../src/autonomy/vault-items.js';
import { TaskSecrets, secretScope } from '../src/autonomy/task-secrets.js';
import { browseManager, deleteOwnerManagers, getManager, linkManager, listManagers, managerTokenHandle, parseOpRef,
  setManagerSdks, unlinkManager, type PasswordManagerLink } from '../src/autonomy/password-managers.js';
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
afterEach(() => setManagerSdks(undefined));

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
    expect(handles.filter((handle) => [login.id, key.id, field.id].some((id) => handle.includes(id)))).toEqual([]);
    // The uses are audited, by item and field.
    expect(all).toContain('"vault.used"');
  });

  it('scrubs a reference’s value from what the task shows, by fetching it again in memory', async () => {
    const f = await fixture();
    const one = await f.link('1password');
    const login = await f.abhi.save({ reference: { managerId: one.id, ref: 'op://vault-shared/item-github' } });
    const mine = await f.task('abhi');
    const vault = f.forTask(mine.id);
    const value = await vault.resolveField((await vault.get(login.id))!, 'password', { taskId: mine.id, mode: 'reveal' });
    const secrets = new TaskSecrets({ store, broker: f.broker }, await secretScope(store, mine.id));
    const scrubber = await secrets.refresh();
    expect(scrubber.scrub(`the password is ${value}.`)).toBe('the password is [redacted].');
    expect(await everything(store)).not.toContain(value);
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
    await expect(f.abhi.save({ type: 'ssh-key', reference: { managerId: mine.id, ref: 'op://vault-shared/item-github' } })).rejects.toThrow(/is a login in 1Password/);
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

describe('1Password secret references', () => {
  it('reads op://vault/item and op://vault/item/field', () => {
    expect(parseOpRef('op://Shared/GitHub')).toEqual({ vault: 'Shared', item: 'GitHub' });
    expect(parseOpRef('op://Shared/GitHub/section/password?attribute=otp')).toEqual({ vault: 'Shared', item: 'GitHub', field: 'section/password' });
    expect(parseOpRef('op://Shared%20vault/Git%20Hub')).toEqual({ vault: 'Shared vault', item: 'Git Hub' });
    expect(parseOpRef('https://example.com')).toBeUndefined();
    expect(parseOpRef('op://only-vault')).toBeUndefined();
  });
});
