import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { personalAvatarKey } from '../src/autonomy/personal-avatars.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { LooseningRefused } from '../src/platform/autonomy/tables.js';
import { cellAt, PRESETS_ORDER, type Preset } from '../src/domain/autonomy.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A person's vault items on decide() (wiki features/autonomy § Personal items):
 * their own task's use is Read, a reveal Security, someone else's task Lending
 * through Sharing; `reveal: never` is an invariant; Sharing's old ownTasks /
 * decides and the item's use/reveal policy are exceptions at the item now.
 */
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function fixture(open: () => Promise<Store> = () => Store.create(':memory:')) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-vault-'));
  dirs.push(home);
  const store = await open();
  stores.push(store);
  const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  for (const user of ['abhi', 'jane']) await store.setOrganizationMembership(org, user, 'member');
  const project = await store.createProject('Shop', {}, org);
  const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
  const task = (userId: string, params: Record<string, unknown> = {}) => store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '', ...params }, createdBy: { kind: 'user' as const, userId } });
  const forTask = (taskId: string) => new VaultItems(store, broker, home, org, undefined, project.id, { taskId });
  const tables = autonomyFor(store).deps.tables;
  const preset = (userId: string, value: Preset) => tables.change({ kind: 'user', id: userId }, (s) => ({ ...s, preset: value, cells: {} }), { by: `user:${userId}`, via: 'profile', mayLoosen: true });
  const authorizer = async () => {
    const avatar = await store.createTask({ projectId: project.id, title: 'Abhi’s Authorizer', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'Decide for me', avatar: { callableBy: [], roles: ['confirm'] } }, createdBy: { kind: 'user', userId: 'abhi' } });
    await store.kvSet(personalAvatarKey('abhi', org), avatar.id);
    autonomyFor(store).forgetAuthorizer();
    return avatar.id;
  };
  const abhi = VaultItems.personal(store, broker, 'abhi', home);
  const item = await abhi.save({ type: 'login', label: 'GitHub', domains: ['github.com'], secrets: { password: 'pw' } });
  return { store, org, project, task, forTask, tables, preset, authorizer, abhi, item };
}

describe('a person’s own task', () => {
  const reveal: Record<Preset, string> = { careful: 'needs_approval', balanced: 'needs_approval', delegated: 'needs_approval', full: 'granted' };
  for (const preset of PRESETS_ORDER) {
    it(`${preset}: uses (Read) without asking; a reveal (Security) as the table says`, async () => {
      const f = await fixture();
      await f.preset('abhi', preset);
      const mine = await f.task('abhi');
      expect((await f.forTask(mine.id).access([], mine.id, f.item, 'use')).status).toBe('granted');
      expect((await f.forTask(mine.id).access([], mine.id, f.item, 'reveal')).status).toBe(reveal[preset]);
    });
  }

  it('asks the person, with the one card and its “Always ▾”, or their Authorizer under Delegated', async () => {
    const f = await fixture();
    const mine = await f.task('abhi');
    const vault = f.forTask(mine.id);
    const asked = await vault.request({ taskId: mine.id, caps: [], itemId: f.item.id, mode: 'reveal', why: 'log in by hand' });
    expect(asked.status).toBe('needs_approval');
    const [request] = await vault.requests({ taskId: mine.id });
    expect(request).toMatchObject({ ownerUserId: 'abhi', decider: 'owner', autonomy: { row: 'security', kind: 'reveal', what: 'See “GitHub”', why: 'log in by hand',
      place: { kind: 'item', key: f.item.id.toLowerCase(), label: 'GitHub' } } });
    expect(request!.autonomy!.shortcuts.map((s) => s.label)).toEqual(['Always allow “GitHub”', 'Security: always allow', 'Delegated needs an Authorizer · Choose…']);
    // Delegated with an Authorizer: it decides; its card has no shortcuts.
    await f.authorizer();
    await f.preset('abhi', 'delegated');
    const again = await vault.request({ taskId: (await f.task('abhi')).id, caps: [], itemId: f.item.id, mode: 'reveal' });
    const routed = (await vault.requests({})).find((r) => r.id === again.requestId)!;
    expect(routed).toMatchObject({ decider: 'avatar', autonomy: { shortcuts: [] } });
  });

  it('never reveals an item whose policy says never, whatever the table', async () => {
    const f = await fixture();
    await f.preset('abhi', 'full');
    const never = await f.abhi.save({ id: f.item.id, policy: { reveal: 'never' } });
    const mine = await f.task('abhi');
    expect((await f.forTask(mine.id).access([], mine.id, never, 'reveal'))).toMatchObject({ status: 'denied', reason: expect.stringMatching(/never revealed/) });
    expect((await f.abhi.get(f.item.id))!.policy.reveal).toBe('never');
  });

  it('a task stricter than its person asks although the person would not', async () => {
    const f = await fixture();
    await f.preset('abhi', 'full');
    const careful = await f.task('abhi', { autonomy: 'careful' });
    expect((await f.forTask(careful.id).access([], careful.id, f.item, 'reveal')).status).toBe('needs_approval');
    const same = await f.task('abhi');
    expect((await f.forTask(same.id).access([], same.id, f.item, 'reveal')).status).toBe('granted');
  });

  it('a block at the item refuses it outright', async () => {
    const f = await fixture();
    await f.tables.change({ kind: 'user', id: 'abhi' }, (s) => ({ ...s, exceptions: [...s.exceptions,
      { id: 'ex_b', rows: '*', place: { kind: 'item', key: f.item.id.toLowerCase() }, cell: 'block', at: 1, by: 'user:abhi', via: 'profile' }] }), { by: 'user:abhi', via: 'profile', mayLoosen: true });
    const mine = await f.task('abhi');
    expect((await f.forTask(mine.id).access([], mine.id, f.item, 'use')).status).toBe('denied');
  });
});

describe('only the access itself is decided (logged, counted by the burst brake)', () => {
  it('showing the policy, a peek, a rule’s check: no row in “What agents did as you”, nothing counted; the reveal itself: one', async () => {
    const f = await fixture();
    await f.preset('abhi', 'full');
    const mine = await f.task('abhi');
    const vault = f.forTask(mine.id);
    // The credential summary shows the policy (25 times: the console polls), peeks, the Authorizer rule's check.
    for (let i = 0; i < 25; i++) expect(await vault.effectivePolicy(mine.id, f.item)).toMatchObject({ reveal: 'auto' });
    for (let i = 0; i < 5; i++) expect((await vault.access([], mine.id, f.item, 'reveal')).status).toBe('granted');
    await vault.authorizerDecides(mine.id, f.item, 'reveal');
    const actions = autonomyFor(f.store).deps.actions!;
    await actions.flush();
    expect((await actions.list('abhi')).actions).toEqual([]);
    // The reveal itself goes (the brake counted none of those), logged once.
    expect((await vault.access([], mine.id, f.item, 'reveal', { consume: true })).status).toBe('granted');
    await actions.flush();
    expect((await actions.list('abhi')).actions.map((a) => [a.surface, a.row, a.what])).toEqual([['vault', 'security', 'See “GitHub”']]);
  });
});

describe('an item put into a task’s environment at turn start', () => {
  it('is in its owner’s “What agents did as you” once per task (every turn gets it; never counted by the brake)', async () => {
    const f = await fixture();
    await f.abhi.save({ type: 'api-key', label: 'Maps key', envVar: 'MAPS_KEY', secrets: { secret: 'k' }, sharing: { people: { jane: 'use' } } });
    const mine = await f.task('abhi');
    const janes = await f.task('jane');
    for (let turn = 0; turn < 3; turn++) expect((await f.forTask(mine.id).envFor(mine.id, [], undefined, undefined, { turn: `t${turn}` })).MAPS_KEY).toBe('k');
    // Jane's task uses it too (Abhi lets her): his log says so, once.
    for (let turn = 0; turn < 2; turn++) expect((await f.forTask(janes.id).envFor(janes.id, [], undefined, undefined, { turn: `j${turn}` })).MAPS_KEY).toBe('k');
    const actions = autonomyFor(f.store).deps.actions!;
    await actions.flush();
    const logged = (await actions.list('abhi')).actions;
    expect(logged.map((a) => [a.taskId, a.surface, a.row, a.what]).sort()).toEqual([
      [janes.id, 'vault', 'lending', 'Use “Maps key” (in its environment)'], [mine.id, 'vault', 'read', 'Use “Maps key” (in its environment)']].sort());
    // Not in any task tree's window: the burst brake, re-reading it after a restart, counts none of them.
    for (const task of [mine, janes]) expect(await f.store.agentActionsWindow('abhi', task.id, 0)).toEqual([]);
  });
});

describe.each(storeBackends)('an item put into a task’s environment under “Allow for this task” ($name)', ({ open }) => {
  // The surface granted the use although the table asks: the owner sees it all the same, once per task, as approved.
  it('another person’s task (Lending: Ask me): one row in the owner’s log, however many turns', async () => {
    const f = await fixture(open);
    const item = await f.abhi.save({ type: 'api-key', label: 'Maps key', envVar: 'MAPS_KEY', secrets: { secret: 'k' } });
    const janes = await f.task('jane');
    const asked = await f.forTask(janes.id).request({ taskId: janes.id, projectId: f.project.id, caps: [], itemId: item.id, mode: 'use' });
    expect(asked.status).toBe('needs_approval');
    await f.forTask(janes.id).resolve(asked.requestId!, { action: 'task', by: 'user:abhi' });
    for (let turn = 0; turn < 2; turn++) expect((await f.forTask(janes.id).envFor(janes.id, [], undefined, undefined, { turn: `j${turn}` })).MAPS_KEY).toBe('k');
    const actions = autonomyFor(f.store).deps.actions!;
    await actions.flush();
    expect((await actions.list('abhi')).actions.map((a) => [a.taskId, a.surface, a.row, a.what, a.via])).toEqual([
      [janes.id, 'vault', 'lending', 'Use “Maps key” (in its environment)', 'approval']]);
    expect(await f.store.agentActionsWindow('abhi', janes.id, 0)).toEqual([]);
  });

  it('the person’s own task, where the item’s “use: ask” asks: logged once, as approved', async () => {
    const f = await fixture(open);
    const item = await f.abhi.save({ type: 'api-key', label: 'Maps key', envVar: 'MAPS_KEY', secrets: { secret: 'k' }, policy: { use: 'ask' } }, { by: 'user:abhi', mayLoosen: true });
    const mine = await f.task('abhi');
    const asked = await f.forTask(mine.id).request({ taskId: mine.id, projectId: f.project.id, caps: [], itemId: item.id, mode: 'use' });
    expect(asked.status).toBe('needs_approval');
    await f.forTask(mine.id).resolve(asked.requestId!, { action: 'task', by: 'user:abhi' });
    for (let turn = 0; turn < 2; turn++) expect((await f.forTask(mine.id).envFor(mine.id, [], undefined, undefined, { turn: `t${turn}` })).MAPS_KEY).toBe('k');
    const actions = autonomyFor(f.store).deps.actions!;
    await actions.flush();
    expect((await actions.list('abhi')).actions.map((a) => [a.taskId, a.row, a.via])).toEqual([[mine.id, 'read', 'approval']]);
  });

  it('its once-per-task mark goes with the task (and with the owner’s account: account-erasure.test.ts)', async () => {
    const f = await fixture(open);
    await f.abhi.save({ type: 'api-key', label: 'Maps key', envVar: 'MAPS_KEY', secrets: { secret: 'k' } });
    const mine = await f.task('abhi');
    await f.forTask(mine.id).envFor(mine.id, [], undefined, undefined, { turn: 't0' });
    expect((await f.store.kvEntries(`vault:used-logged:${mine.id}:`)).length).toBe(1);
    await f.store.deleteTask(mine.id);
    expect(await f.store.kvEntries('vault:used-logged:')).toEqual([]);
  });
});

describe('the item’s old settings are exceptions at it', () => {
  it('“use: ask” / “own tasks: ask” asks; “reveal: auto” allows; both read back as the table says', async () => {
    const f = await fixture();
    const mine = await f.task('abhi');
    await f.abhi.save({ id: f.item.id, sharing: { ownTasks: 'ask' } });
    const settings = await f.tables.get({ kind: 'user', id: 'abhi' });
    expect(cellAt(settings, 'read', { kind: 'item', key: f.item.id.toLowerCase() })).toBe('ask');
    expect(settings.exceptions.at(-1)).toMatchObject({ rows: ['read'], cell: 'ask', label: 'GitHub', by: 'user:abhi' });
    expect((await f.forTask(mine.id).access([], mine.id, f.item, 'use')).status).toBe('needs_approval');
    expect((await f.abhi.get(f.item.id))!).toMatchObject({ sharing: { ownTasks: 'ask' }, policy: { use: 'ask' } });
    // The person loosens the reveal themself (their own session): an exception, Do.
    await f.abhi.save({ id: f.item.id, policy: { reveal: 'auto' } }, { by: 'user:abhi', mayLoosen: true });
    expect((await f.forTask(mine.id).access([], mine.id, f.item, 'reveal')).status).toBe('granted');
    expect((await f.abhi.get(f.item.id))!.policy.reveal).toBe('auto');
  });

  it('an agent acting for the person tightens (logged as it), never loosens; sending back what it read changes nothing', async () => {
    const f = await fixture();
    const agent = { by: 'task:task_x', mayLoosen: false };
    await expect(f.abhi.save({ id: f.item.id, policy: { reveal: 'auto' } }, agent)).rejects.toBeInstanceOf(LooseningRefused);
    const before = (await f.tables.history({ kind: 'user', id: 'abhi' })).length;
    const read = (await f.abhi.get(f.item.id))!;
    await f.abhi.save({ id: f.item.id, sharing: read.sharing, policy: read.policy }, agent);
    expect((await f.tables.history({ kind: 'user', id: 'abhi' })).length).toBe(before);
    await f.abhi.save({ id: f.item.id, sharing: { ownTasks: 'ask' } }, agent);
    const [last] = await f.tables.history({ kind: 'user', id: 'abhi' }, 1);
    expect(last).toMatchObject({ by: 'task:task_x' });
    await expect(f.abhi.save({ id: f.item.id, sharing: { ownTasks: 'allow' } }, agent)).rejects.toBeInstanceOf(LooseningRefused);
  });

  it('“decides: Authorizer” is the item’s Lending at the Authorizer', async () => {
    const f = await fixture();
    await f.authorizer();
    await f.abhi.save({ id: f.item.id, sharing: { decides: 'avatar' } }, { by: 'user:abhi', mayLoosen: true });
    expect((await f.abhi.get(f.item.id))!.sharing).toMatchObject({ decides: 'avatar' });
    const janes = await f.task('jane');
    const vault = f.forTask(janes.id);
    const asked = await vault.request({ taskId: janes.id, caps: [], itemId: f.item.id });
    expect((await vault.requests({})).find((r) => r.id === asked.requestId)).toMatchObject({ decider: 'avatar' });
  });
});

describe('what is stored for a release that still reads the old fields (one draining beside this one, a rollback)', () => {
  it('the old fields as the table says them when written, never looser: an item that asks is stored asking', async () => {
    const f = await fixture();
    const stored = async () => JSON.parse((await f.store.kvGet('vault:personal-items:abhi'))!).find((i: { id: string }) => i.id === f.item.id);
    // Balanced: its own tasks use it (Read Do), a reveal asks.
    expect(await stored()).toMatchObject({ sharing: { ownTasks: 'allow', decides: 'me' }, policy: { use: 'auto', reveal: 'ask' } });
    await f.abhi.save({ id: f.item.id, sharing: { ownTasks: 'ask' } });
    expect(await stored()).toMatchObject({ sharing: { ownTasks: 'ask' }, policy: { use: 'ask', reveal: 'ask' } });
    // Saving it again for another reason (a new label) keeps it asking.
    await f.abhi.save({ id: f.item.id, label: 'GitHub (work)' });
    expect(await stored()).toMatchObject({ label: 'GitHub (work)', sharing: { ownTasks: 'ask' }, policy: { use: 'ask' } });
    // Its Authorizer decides: stored so.
    await f.authorizer();
    await f.abhi.save({ id: f.item.id, sharing: { decides: 'avatar' } });
    expect(await stored()).toMatchObject({ sharing: { ownTasks: 'ask', decides: 'avatar' } });
  });
});

describe('someone else’s task (Lending, through Sharing)', () => {
  it('asks the owner whatever their preset (Do never lends), unless “Always for this person”', async () => {
    const f = await fixture();
    const janes = await f.task('jane');
    for (const preset of PRESETS_ORDER) {
      await f.preset('abhi', preset);
      expect((await f.forTask(janes.id).access([], janes.id, f.item, 'use')).status).toBe('needs_approval');
    }
    await f.abhi.save({ id: f.item.id, sharing: { people: { jane: 'use' } } }, { by: 'user:abhi', mayLoosen: true });
    const now = (await f.abhi.get(f.item.id))!;
    expect((await f.forTask(janes.id).access([], janes.id, now, 'use')).status).toBe('granted');
    expect((await f.forTask(janes.id).access([], janes.id, now, 'reveal')).status).toBe('needs_approval');
    const hidden = await f.abhi.save({ id: f.item.id, sharing: { visibility: 'private' } });
    expect((await f.forTask(janes.id).access([], janes.id, hidden, 'use')).status).toBe('denied');
  });

  it('Jane’s own blocks hold for her task too', async () => {
    const f = await fixture();
    await f.abhi.save({ id: f.item.id, sharing: { people: { jane: 'reveal' } } }, { by: 'user:abhi', mayLoosen: true });
    await f.tables.change({ kind: 'user', id: 'jane' }, (s) => ({ ...s, exceptions: [...s.exceptions,
      { id: 'ex_j', rows: '*', place: { kind: 'item', key: f.item.id.toLowerCase() }, cell: 'block', at: 1, by: 'user:jane', via: 'profile' }] }), { by: 'user:jane', via: 'profile', mayLoosen: true });
    const janes = await f.task('jane');
    expect((await f.forTask(janes.id).access([], janes.id, (await f.abhi.get(f.item.id))!, 'use')).status).toBe('denied');
  });
});
