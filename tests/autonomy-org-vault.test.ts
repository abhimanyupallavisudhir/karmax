import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { autonomyFor, createAutonomy, useAutonomy } from '../src/platform/autonomy/index.js';
import { keptCard } from '../src/platform/autonomy/cards.js';
import { ORG_PRESETS, PRESETS_ORDER, type Preset } from '../src/domain/autonomy.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Organization and project vault items on decide() (wiki features/autonomy § Organizations and projects): a use is
 * Read, a reveal Security, of the organization's table and the task's project's; the item's own policy is its
 * exception, so with no table set everything is as before phase 4; the task's field applies, a person's table never.
 * SQLite and PostgreSQL.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe.each(storeBackends)('organization and project vault items on decide() ($name)', ({ open }) => {
  async function fixture({ judge }: { judge?: string } = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-org-vault-'));
    dirs.push(home);
    const store = await open();
    const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
    await store.setOrganizationMembership(org, 'abhi', 'member');
    const project = await store.createProject('Shop', {}, org);
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    useAutonomy(store, createAutonomy(store, { judgeOf: async () => judge }));
    const tables = autonomyFor(store).deps.tables;
    const task = (params: Record<string, unknown> = {}) => store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '', ...params }, createdBy: { kind: 'user' as const, userId: 'abhi' } });
    const vault = (taskId?: string) => new VaultItems(store, broker, home, org, undefined, project.id, taskId ? { taskId } : undefined);
    const item = await vault().save({ type: 'login', label: 'Shop admin', domains: ['shop.example'], secrets: { password: 'pw' } });
    const set = (kind: 'organization' | 'project' | 'user', id: string, preset: Preset) =>
      tables.change({ kind, id }, (s) => ({ ...s, preset, cells: {} }), { by: 'user:owner', via: 'profile', mayLoosen: true });
    const caps = [`use-credential:item:${item.id}`];
    return { store, org, project, tables, task, vault, item, set, caps };
  }
  const status = async (f: Awaited<ReturnType<typeof fixture>>, taskId: string, mode: 'use' | 'reveal', policy?: { use?: 'auto' | 'ask'; reveal?: 'auto' | 'ask' }) => {
    const item = policy ? { ...f.item, policy: { ...f.item.policy, ...policy } } : f.item;
    return (await f.vault(taskId).access(f.caps, taskId, item, mode)).status;
  };

  it('a task’s person and project are looked up once, not on every access (review #1460)', async () => {
    const f = await fixture();
    const t = await f.task();
    await f.set('organization', f.org, 'balanced');
    const person = vi.spyOn(f.store, 'taskPersonUserId'), tasks = vi.spyOn(f.store, 'getTask');
    const orgWide = new VaultItems(f.store, (f.vault() as any).broker, (f.vault() as any).home, f.org, undefined, undefined, { taskId: t.id });
    for (let i = 0; i < 5; i++) expect((await orgWide.access(f.caps, t.id, f.item, 'use')).status).toBe('granted');
    const judged = (spy: typeof person | typeof tasks) => spy.mock.calls.filter(([id]) => id === t.id).length;
    expect(judged(person)).toBe(1);
    // The item's own policy reads the task each access (as before phase 4); the organization's side adds one read, not one each.
    expect(judged(tasks)).toBe(5 + 1);
    person.mockRestore(); tasks.mockRestore();
  });

  it('no table set: exactly as before phase 4 — use auto, reveal by the item’s policy', async () => {
    const f = await fixture();
    const t = await f.task();
    expect(await status(f, t.id, 'use')).toBe('granted');
    expect(await status(f, t.id, 'reveal')).toBe('needs_approval');
    expect(await status(f, t.id, 'reveal', { reveal: 'auto' })).toBe('granted');
    expect(await status(f, t.id, 'use', { use: 'ask' })).toBe('needs_approval');
    // Without a grant, no table makes it usable.
    expect((await f.vault(t.id).access([], t.id, f.item, 'use')).status).toBe('needs_approval');
  });

  for (const preset of PRESETS_ORDER) {
    it(`organization ${preset}: a use is Read, a reveal Security`, async () => {
      const f = await fixture();
      await f.set('organization', f.org, preset);
      const t = await f.task();
      const want = (row: 'read' | 'security') => ORG_PRESETS[preset][row] === 'do' ? 'granted' : 'needs_approval';
      expect([preset, await status(f, t.id, 'use')]).toEqual([preset, want('read')]);
      expect([preset, await status(f, t.id, 'reveal')]).toEqual([preset, want('security')]);
    });
  }

  it('a project’s table caps its tasks’ use of the organization’s items; a person’s table never applies; the task’s field does', async () => {
    const f = await fixture();
    await f.set('project', f.project.id, 'careful');
    const t = await f.task();
    // Careful: Read is Do; an item the policy reveals automatically is Security there: Ask.
    expect(await status(f, t.id, 'reveal', { reveal: 'auto' })).toBe('needs_approval');
    await f.set('project', f.project.id, 'full');
    for (const preset of PRESETS_ORDER) {
      await f.set('user', 'abhi', preset);
      expect([preset, await status(f, t.id, 'reveal', { reveal: 'auto' })]).toEqual([preset, 'granted']);
    }
    const careful = await f.task({ autonomy: 'careful' });
    expect(await status(f, careful.id, 'reveal', { reveal: 'auto' })).toBe('needs_approval');
  });

  it('an ask keeps its card: the judge may decide it under Authorizer; under Ask people only', async () => {
    const f = await fixture({ judge: 'judge_1' });
    const t = await f.task();
    const asked = await f.vault(t.id).request({ taskId: t.id, caps: f.caps, itemId: f.item.id, mode: 'reveal', why: 'log in by hand' });
    expect(asked.status).toBe('needs_approval');
    expect(await keptCard(f.store, 'credential', asked.requestId!)).toMatchObject({ row: 'security', decider: 'organization', owner: f.org, byJudge: true });
    await f.set('organization', f.org, 'balanced');
    const u = await f.task();
    const people = await f.vault(u.id).request({ taskId: u.id, caps: f.caps, itemId: f.item.id, mode: 'reveal', why: 'again' });
    const card = await keptCard(f.store, 'credential', people.requestId!);
    expect(card).toMatchObject({ decider: 'organization', scope: { kind: 'organization', id: f.org } });
    expect(card!.byJudge).toBeUndefined();
    expect(card!.shortcuts.map((s) => s.kind)).toEqual(['kind', 'preset']);
  });
});
