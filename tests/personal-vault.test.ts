import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems, itemHandle, kvPersonalItems } from '../src/autonomy/vault-items.js';
import { personalAvatarKey } from '../src/autonomy/personal-avatars.js';
import { inResolutionOrder, normalizeSharing, personalAskText, sharingAllows, widensSharing } from '../src/domain/personal-items.js';

/**
 * A person's own vault items (wiki features/personal-items): kept with the
 * person, used by tasks of organizations they belong to as their sharing says,
 * decided by them (or the authorized agent they chose) alone; leaving an organization
 * takes them out of it at once.
 */
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-vault-'));
  dirs.push(home);
  const store = await Store.create(':memory:');
  stores.push(store);
  const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  for (const user of ['abhi', 'jane', 'admin']) await store.setOrganizationMembership(org, user, 'member');
  const project = await store.createProject('Shop', {}, org);
  const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
  const task = (userId: string | undefined, title = 'Work') => store.createTask({ projectId: project.id, title, workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '' }, ...(userId ? { createdBy: { kind: 'user' as const, userId } } : {}) });
  const forTask = (taskId: string) => new VaultItems(store, broker, home, org, undefined, project.id, { taskId });
  return { home, store, org, project, broker, task, forTask, abhi: VaultItems.personal(store, broker, 'abhi', home) };
}

describe('sharing', () => {
  it('defaults to visible in the organization, own tasks allowed, the owner deciding', () => {
    expect(normalizeSharing(undefined)).toEqual({ visibility: 'organization', ownTasks: 'allow', decides: 'me' });
    expect(() => normalizeSharing({ visibility: 'everyone' })).toThrow(/visibility/);
    expect(normalizeSharing({ visibility: 'private' }, normalizeSharing({ decides: 'avatar' }))).toMatchObject({ visibility: 'private', decides: 'avatar' });
  });
  it('says what widens it', () => {
    const base = normalizeSharing({ visibility: 'private', ownTasks: 'ask' });
    expect(widensSharing(base, { ...base, visibility: 'organization' })).toMatch(/show/);
    expect(widensSharing(base, { ...base, ownTasks: 'allow' })).toMatch(/without asking/);
    expect(widensSharing(base, { ...base, people: { jane: 'use' } })).toMatch(/someone/);
    expect(widensSharing({ ...base, people: { jane: 'use' } }, base)).toBeUndefined();
  });
  it('lets only the owner’s own tasks and the people allowed always use it', () => {
    const sharing = normalizeSharing({ people: { jane: 'use' } });
    expect(sharingAllows(sharing, 'abhi', 'abhi', 'use')).toBe(true);
    expect(sharingAllows(sharing, 'abhi', 'jane', 'use')).toBe(true);
    expect(sharingAllows(sharing, 'abhi', 'jane', 'reveal')).toBe(false);
    expect(sharingAllows(sharing, 'abhi', 'admin', 'use')).toBe(false);
    expect(sharingAllows(sharing, 'abhi', undefined, 'use')).toBe(false);
  });
  it('words the ask with whose item it is', () => {
    expect(personalAskText({ requester: 'Jane', taskNum: 42, owner: 'Abhimanyu', label: 'GitHub', what: 'login' }))
      .toBe('Let Jane’s task #42 use Abhimanyu’s GitHub login?');
  });
  it('picks another person’s item only when nothing earlier fits, or when named', () => {
    const at = (tier: 0 | 1 | 2 | 3 | 4, item: string, named = false) => ({ item, tier, named });
    expect(inResolutionOrder([at(4, 'jane'), at(3, 'org'), at(1, 'mine'), at(2, 'project')])).toEqual(['mine', 'project', 'org']);
    expect(inResolutionOrder([at(4, 'jane'), at(4, 'ada')])).toEqual(['jane', 'ada']);
    expect(inResolutionOrder([at(4, 'jane', true), at(3, 'org')])).toEqual(['org', 'jane']);
    expect(inResolutionOrder([at(3, 'org'), at(0, 'chosen')])).toEqual(['chosen', 'org']);
  });
});

describe('a person’s vault', () => {
  it('keeps their items under their own data key, in no organization', async () => {
    const f = await fixture();
    const item = await f.abhi.save({ type: 'login', label: 'GitHub', domains: ['github.com'], username: 'abhi', secrets: { password: 'pw-abhi' } });
    expect(item).toMatchObject({ ownerUserId: 'abhi', sharing: { visibility: 'organization', ownTasks: 'allow', decides: 'me' } });
    expect(await f.store.kvGet(kvPersonalItems('abhi'))).toContain('GitHub');
    expect(await f.store.kvGet(`vault:items:${f.org}`)).toBeUndefined();
    expect(await f.broker.scopeOf(itemHandle(item.id, 'password'))).toBe('user:abhi');
    // The organization's own vault knows nothing of it.
    expect(await new VaultItems(f.store, f.broker, f.home, f.org).list()).toEqual([]);
    await expect(f.abhi.save({ type: 'note', label: 'x', ownerProjectId: f.project.id, secrets: { note: 'n' } })).rejects.toThrow(/its person/);
  });
});

describe('who reaches a person’s item', () => {
  it('their own tasks, and others’ only while it is visible and its owner a member', async () => {
    const f = await fixture();
    const shown = await f.abhi.save({ type: 'login', label: 'GitHub', domains: ['github.com'], secrets: { password: 'pw' } });
    const hidden = await f.abhi.save({ type: 'api-key', label: 'Private key', sharing: { visibility: 'private' }, secrets: { secret: 's' } });
    const mine = await f.task('abhi');
    const janes = await f.task('jane');
    const nobodys = await f.task(undefined);
    expect((await f.forTask(mine.id).list()).map((i) => i.label).sort()).toEqual(['GitHub', 'Private key']);
    expect((await f.forTask(janes.id).list()).map((i) => i.label)).toEqual(['GitHub']);
    expect(await f.forTask(nobodys.id).list()).toEqual([]);
    // A task of another organization never sees it.
    const elsewhere = (await f.store.createOrganization({ name: 'Other', ownerUserId: 'jane' })).id;
    const otherProject = await f.store.createProject('P', {}, elsewhere);
    const there = await f.store.createTask({ projectId: otherProject.id, title: 'x', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
      createdBy: { kind: 'user', userId: 'jane' } });
    expect(await new VaultItems(f.store, f.broker, f.home, elsewhere, undefined, otherProject.id, { taskId: there.id }).list()).toEqual([]);
    // Without a task's reach (people at the organization's vault), none.
    expect(await new VaultItems(f.store, f.broker, f.home, f.org).list()).toEqual([]);
    expect(hidden.sharing?.visibility).toBe('private');
    expect(shown.sharing?.visibility).toBe('organization');
  });

  it('is gone from an organization the moment its owner leaves it, approvals and all', async () => {
    const f = await fixture();
    const item = await f.abhi.save({ type: 'api-key', label: 'Deploy key', envVar: 'DEPLOY_KEY', secrets: { secret: 'k' } });
    const janes = await f.task('jane');
    const vault = f.forTask(janes.id);
    const asked = await vault.request({ taskId: janes.id, caps: [], itemId: item.id });
    await vault.resolve(asked.requestId!, { action: 'task', by: 'user:abhi' });
    expect((await vault.access([], janes.id, (await vault.get(item.id))!, 'use')).status).toBe('granted');
    expect(await vault.envFor(janes.id, [])).toEqual({ DEPLOY_KEY: 'k' });
    await f.store.removeOrganizationMembership(f.org, 'abhi');
    expect(await vault.get(item.id)).toBeUndefined();
    expect((await vault.access([], janes.id, item, 'use')).status).toBe('denied');
    expect(await vault.envFor(janes.id, [])).toEqual({});
    // Still theirs, in their own vault.
    expect((await f.abhi.list()).map((i) => i.label)).toEqual(['Deploy key']);
  });
});

describe('using a person’s item', () => {
  it('the owner’s own tasks use it as they said; organization grants never cover someone else’s', async () => {
    const f = await fixture();
    const item = await f.abhi.save({ type: 'login', label: 'GitHub', domains: ['github.com'], secrets: { password: 'pw' } });
    const mine = await f.task('abhi');
    const janes = await f.task('jane');
    expect((await f.forTask(mine.id).access([], mine.id, item, 'use')).status).toBe('granted');
    // Revealing still follows its policy (ask by default).
    expect((await f.forTask(mine.id).access([], mine.id, item, 'reveal')).status).toBe('needs_approval');
    // An Administrator's wildcard grant, or one naming the item, is not the owner's say.
    for (const caps of [['use-credential:*'], [`use-credential:item:${item.id}`], ['*']])
      expect((await f.forTask(janes.id).access(caps, janes.id, item, 'use')).status).toBe('needs_approval');
    const askFirst = await f.abhi.save({ id: item.id, sharing: { ownTasks: 'ask' } });
    expect((await f.forTask(mine.id).access([], mine.id, askFirst, 'use')).status).toBe('needs_approval');
    const never = await f.abhi.save({ id: item.id, policy: { reveal: 'never' } });
    expect((await f.forTask(mine.id).access([], mine.id, never, 'reveal')).status).toBe('denied');
  });

  it('asks its owner alone, and each answer reaches as far as it says', async () => {
    const f = await fixture();
    const item = await f.abhi.save({ type: 'login', label: 'GitHub', domains: ['github.com'], secrets: { password: 'pw' } });
    const janes = await f.task('jane');
    const vault = f.forTask(janes.id);
    const asked = await vault.request({ taskId: janes.id, caps: ['use-credential:*'], itemId: item.id, why: 'push a fix' });
    expect(asked.status).toBe('needs_approval');
    const [request] = await vault.requests({ taskId: janes.id });
    expect(request).toMatchObject({ ownerUserId: 'abhi', audience: ['user:abhi'], itemId: item.id });
    // Once: one use.
    await vault.resolve(asked.requestId!, { action: 'once', by: 'user:abhi' });
    expect((await vault.access([], janes.id, item, 'use', { consume: true })).status).toBe('granted');
    expect((await vault.access([], janes.id, item, 'use')).status).toBe('needs_approval');
    // Always for this person: Jane's other tasks too, nobody else's, and never a reveal.
    const again = await vault.request({ taskId: janes.id, caps: [], itemId: item.id });
    await vault.resolve(again.requestId!, { action: 'always', by: 'user:abhi' });
    expect((await f.abhi.get(item.id))?.sharing?.people).toEqual({ jane: 'use' });
    const janesNext = await f.task('jane', 'Next');
    const now = (await f.abhi.get(item.id))!;
    expect((await f.forTask(janesNext.id).access([], janesNext.id, now, 'use')).status).toBe('granted');
    expect((await f.forTask(janesNext.id).access([], janesNext.id, now, 'reveal')).status).toBe('needs_approval');
    const admins = await f.task('admin');
    expect((await f.forTask(admins.id).access(['*'], admins.id, now, 'use')).status).toBe('needs_approval');
  });

  it('holds an approval only while its owner, or the authorized agent they chose, could give it again', async () => {
    const f = await fixture();
    const item = await f.abhi.save({ type: 'login', label: 'GitHub', domains: ['github.com'], secrets: { password: 'pw' } });
    const janes = await f.task('jane');
    const vault = f.forTask(janes.id);
    // Someone other than the owner deciding (an admin, the organization's authorized agent) answers nothing.
    for (const by of ['user:admin', 'user:owner', 'avatar:task_orgjudge', 'task-agent:x:do']) {
      const asked = await vault.request({ taskId: janes.id, caps: [], itemId: item.id });
      await vault.resolve(asked.requestId!, { action: 'task', by });
      // The one-shot pass the resolve left is spent by the first use; nothing after it.
      expect((await vault.access([], janes.id, item, 'use', { consume: true })).status).toBe('granted');
      expect((await vault.access([], janes.id, item, 'use')).status).toBe('needs_approval');
    }
    // The authorized agent Abhi chose here answers for him.
    const avatarTask = await f.store.createTask({ projectId: f.project.id, title: 'Abhi’s authorized agent', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'Decide for me', avatar: { callableBy: [], roles: ['confirm'] } }, createdBy: { kind: 'user', userId: 'abhi' } });
    expect(await vault.ownerDecided(`avatar:${avatarTask.id}`, 'abhi')).toBe(false);
    await f.store.kvSet(personalAvatarKey('abhi', f.org), avatarTask.id);
    expect(await vault.ownerDecided(`avatar:${avatarTask.id}`, 'abhi')).toBe(true);
    const asked = await vault.request({ taskId: janes.id, caps: [], itemId: item.id });
    await vault.resolve(asked.requestId!, { action: 'task', by: `avatar:${avatarTask.id}` });
    expect((await vault.access([], janes.id, item, 'use', { consume: true })).status).toBe('granted');
    expect((await vault.access([], janes.id, item, 'use')).status).toBe('granted');
    // Its "always" on a reveal lets Jane's tasks use it, never see it: plaintext for good is Abhi's own call.
    const reveal = await vault.request({ taskId: janes.id, caps: [], itemId: item.id, mode: 'reveal' });
    await vault.resolve(reveal.requestId!, { action: 'always', by: `avatar:${avatarTask.id}` });
    expect((await f.abhi.get(item.id))?.sharing?.people).toEqual({ jane: 'use' });
    // An authorized agent no longer able to decide (no Reviewer role) ends what it allowed, as choosing another (or none) does.
    await f.store.patchTaskParams(avatarTask.id, { avatar: { callableBy: [], roles: ['responder'] } });
    expect(await vault.ownerDecided(`avatar:${avatarTask.id}`, 'abhi')).toBe(false);
    await f.store.patchTaskParams(avatarTask.id, { avatar: { callableBy: [], roles: ['confirm'] } });
    expect(await vault.ownerDecided(`avatar:${avatarTask.id}`, 'abhi')).toBe(true);
    await f.store.kvDelete(personalAvatarKey('abhi', f.org));
    expect(await vault.ownerDecided(`avatar:${avatarTask.id}`, 'abhi')).toBe(false);
  });
});

describe('which item tavya picks for a site', () => {
  it('the task’s person’s own, then the project’s, then the organization’s, then — only if none — another person’s', async () => {
    const f = await fixture();
    const org = new VaultItems(f.store, f.broker, f.home, f.org);
    const jane = VaultItems.personal(f.store, f.broker, 'jane', f.home);
    const janesLogin = await jane.save({ type: 'login', label: 'Jane GitHub', domains: ['github.com'], secrets: { password: 'j' } });
    const abhisLogin = await f.abhi.save({ type: 'login', label: 'Abhi GitHub', domains: ['github.com'], secrets: { password: 'a' } });
    const projectLogin = await org.save({ type: 'login', label: 'Shop GitHub', domains: ['github.com'], ownerProjectId: f.project.id, secrets: { password: 'p' } });
    const orgLogin = await org.save({ type: 'login', label: 'Org GitHub', domains: ['github.com'], secrets: { password: 'o' } });
    const mine = await f.task('abhi');
    const vault = f.forTask(mine.id);
    const order = async (caps: string[] = []) => (await vault.inOrderFor(await vault.findByDomain('github.com'), mine.id, caps)).map((i) => i.label);
    expect(await order()).toEqual(['Abhi GitHub', 'Shop GitHub', 'Org GitHub']);
    // Chosen on the task comes first.
    expect(await order([`use-credential:item:${orgLogin.id}`])).toEqual(['Org GitHub', 'Abhi GitHub', 'Shop GitHub']);
    // Nothing else fits: another person's visible one.
    await f.abhi.delete(abhisLogin.id);
    await org.delete(projectLogin.id);
    await org.delete(orgLogin.id);
    expect(await order()).toEqual(['Jane GitHub']);
    // A request by site asks Jane, the owner of what was picked.
    const asked = await vault.request({ taskId: mine.id, caps: [], domain: 'github.com' });
    expect(asked).toMatchObject({ status: 'needs_approval', itemId: janesLogin.id });
    expect((await vault.requests({ taskId: mine.id }))[0]).toMatchObject({ ownerUserId: 'jane', audience: ['user:jane'] });
  });
});
