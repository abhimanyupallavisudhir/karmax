/**
 * "Allow for this task" answers every later ask of that credential by that
 * task (indike-org #36): whichever run, turn, restart, agent or machine asks,
 * and a sub-task acting for it, for as long as the task lives and the person
 * who allowed it may still approve it. What is asked again on purpose says why.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { memoryTransaction } from './helpers/memory-transaction.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems, type VaultItemStore } from '../src/autonomy/vault-items.js';
import { connectApprovalBound } from '../src/platform/approvals.js';
import { approverHoldsNow } from '../src/platform/task-authority.js';
import { DELEGATED_PROFILE } from '../src/platform/delegation.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { storeBackends } from './helpers/store-backends.js';

type Task = { id: string; parentTaskId?: string; params?: Record<string, unknown> };

function world(tasks: Task[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-vault-approval-'));
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const kv = new Map<string, string>();
  const audit: unknown[] = [];
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const store: VaultItemStore & { getTask(id: string): Promise<Task | undefined> } = {
    transaction: memoryTransaction(kv, audit),
    kvGet: (k) => kv.get(k),
    kvSet: (k, v) => void kv.set(k, v),
    kvDelete: (k) => void kv.delete(k),
    appendAudit: (e) => audit.push(e),
    getTask: async (id) => byId.get(id),
    userDisplayName: async (id: string) => ({ alice: 'Alice Ng' } as Record<string, string>)[id],
  } as VaultItemStore & { getTask(id: string): Promise<Task | undefined> };
  // Every call builds its vault anew, as each gateway request and turn does.
  const vault = (participant?: string) => new VaultItems(store, broker, path.join(dir, 'state'), 'org_x', participant);
  return { vault, store };
}

const token = { type: 'api-key' as const, label: 'Cloudflare token', domains: ['cloudflare.com'], secrets: { secret: 'cf-secret' } };



describe('a credential allowed for the whole task (indike-org #36)', () => {
  it('reveals it again later without a second request', async () => {
    const { vault } = world();
    const item = await vault().save(token); // reveal: ask, the default
    const first = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal', why: 'add the TXT record' });
    expect(first.status).toBe('needs_approval');
    await vault().resolve(first.requestId!, { action: 'task', by: 'user:alice' });

    // The first reveal after approval (it spends the one-shot pass).
    expect((await vault().access([], 't36', item, 'reveal', { consume: true })).status).toBe('granted');
    // A later turn, a restart, another machine: a new vault, the same task.
    expect((await vault().access([], 't36', item, 'reveal', { consume: true })).status).toBe('granted');
    const again = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    expect(again.status).toBe('granted');
    expect(again.requestId).toBeUndefined();
    expect((await vault().requests({ taskId: 't36' })).map((r) => r.status)).toEqual(['granted']);
    // Using it without seeing it is less than seeing it: covered too.
    expect((await vault().access([], 't36', item, 'use', { consume: true })).status).toBe('granted');
    // Other tasks still ask.
    expect((await vault().access([], 't37', item, 'reveal')).status).toBe('needs_approval');
  });

  it('covers a use the item asks for every time, also ambient injection each turn', async () => {
    const { vault } = world();
    const item = await vault().save({ ...token, envVar: 'CLOUDFLARE_API_TOKEN', policy: { use: 'ask' } });
    const asked = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'use' });
    await vault().resolve(asked.requestId!, { action: 'task', by: 'user:alice' });
    for (let turn = 0; turn < 3; turn++)
      expect(await vault().envFor('t36', [], fs.mkdtempSync(path.join(os.tmpdir(), 'keys-')))).toEqual({ CLOUDFLARE_API_TOKEN: 'cf-secret' });
    expect((await vault().access([], 't36', item, 'use', { consume: true })).status).toBe('granted');
    expect((await vault().access([], 't36', item, 'use', { consume: true })).status).toBe('granted');
  });

  it('covers the Reviewer and other agents of the task, also one with its own authority', async () => {
    const { vault } = world([{ id: 't36', params: { _agentAuthorization: { confirm: { capabilities: ['task:read'] } } } }]);
    const item = await vault().save(token);
    const asked = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    await vault().resolve(asked.requestId!, { action: 'task', by: 'user:alice' });
    expect((await vault('do').access([], 't36', item, 'reveal', { consume: true })).status).toBe('granted');
    expect((await vault('confirm').access([], 't36', item, 'reveal', { consume: true })).status).toBe('granted');
    expect((await vault('responder').access([], 't36', item, 'reveal', { consume: true })).status).toBe('granted');
  });

  it('covers a sub-task acting for the task, never one with its own authority', async () => {
    const { vault } = world([
      { id: 't36' },
      { id: 'child', parentTaskId: 't36', params: { _authorization: { profileId: DELEGATED_PROFILE } } },
      { id: 'own', parentTaskId: 't36', params: { _authorization: { level: 'maintainer' } } },
    ]);
    const item = await vault().save(token);
    const asked = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    await vault().resolve(asked.requestId!, { action: 'task', by: 'user:alice' });
    // The sub-task holds its parent's grant through its token (task-authority.ts).
    const parentGrant = [`use-credential:item:${item.id}`];
    expect((await vault().access(parentGrant, 'child', item, 'reveal', { consume: true })).status).toBe('granted');
    expect((await vault().access(parentGrant, 'own', item, 'reveal', { consume: true })).status).toBe('needs_approval');
  });

  it('holds only while the person who allowed it may still approve it, and then says why it asks', async () => {
    const { vault, store } = world();
    const item = await vault().save(token);
    const asked = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    await vault().resolve(asked.requestId!, { action: 'task', by: 'user:alice' });
    expect((await vault().access([], 't36', item, 'reveal', { consume: true })).status).toBe('granted');
    let aliceMayApprove = true;
    connectApprovalBound(store, async ({ by }) => by !== 'user:alice' || aliceMayApprove);
    expect((await vault().access([], 't36', item, 'reveal')).status).toBe('granted');
    aliceMayApprove = false;
    expect((await vault().access([], 't36', item, 'reveal')).status).toBe('needs_approval');
    const again = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    expect(again.status).toBe('needs_approval');
    const parked = (await vault().requests({ status: 'pending' })).find((r) => r.id === again.requestId)!;
    expect(parked.asksAgain).toBe('Alice Ng allowed it for this task, but can no longer approve it.');
    expect(again.reason).toContain(parked.asksAgain);
  });
});

describe('what is asked again on purpose says why', () => {
  it('a reveal after an approval to use it without seeing it', async () => {
    const { vault } = world();
    const item = await vault().save({ ...token, policy: { use: 'ask' } });
    const used = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'use' });
    await vault().resolve(used.requestId!, { action: 'task', by: 'user:alice' });
    const reveal = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    expect(reveal.status).toBe('needs_approval');
    const parked = (await vault().requests({ status: 'pending' }))[0]!;
    expect(parked.asksAgain).toBe('The earlier approval let the agent use it without seeing it; this asks to show it the value.');
  });

  it('another use after "Allow once"', async () => {
    const { vault } = world();
    const item = await vault().save(token);
    const first = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    await vault().resolve(first.requestId!, { action: 'once', by: 'user:alice' });
    expect((await vault().access([], 't36', item, 'reveal', { consume: true })).status).toBe('granted');
    await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    const parked = (await vault().requests({ status: 'pending' }))[0]!;
    expect(parked.asksAgain).toBe('Alice Ng allowed it once, and that use is spent.');
  });

  it('a first request says nothing of the kind', async () => {
    const { vault } = world();
    const item = await vault().save(token);
    await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    expect((await vault().requests({ status: 'pending' }))[0]!.asksAgain).toBeUndefined();
  });
});

describe('no duplicate pending prompts', () => {
  it('a use joins a pending reveal of the same item: allowing that covers it', async () => {
    const { vault } = world();
    const item = await vault().save({ ...token, policy: { use: 'ask' } });
    const reveal = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    const use = await vault().request({ taskId: 't36', caps: [], itemId: item.id, mode: 'use' });
    expect(use.requestId).toBe(reveal.requestId);
    expect(await vault().requests({ status: 'pending' })).toHaveLength(1);
  });

  it('agents of one task asking at once share one request', async () => {
    const { vault } = world([{ id: 't36' }]);
    const item = await vault().save(token);
    const a = await vault('do').request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    const b = await vault('confirm').request({ taskId: 't36', caps: [], itemId: item.id, mode: 'reveal' });
    expect(b.requestId).toBe(a.requestId);
  });
});

describe.each(storeBackends)('who may still approve a credential, as production checks it ($name)', ({ open }) => {
  it('an owner or super-administrator, or a project maintainer for what the project owns; no one after losing it', async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Indike', ownerUserId: 'owner' });
    const project = await store.createProject('indike-org', {}, organization.id);
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
    for (const userId of ['superadmin', 'admin', 'maintainer', 'member']) await store.setOrganizationMembership(organization.id, userId, 'member');
    await authorization.grant('system:test', { principalId: 'user:superadmin', scopeKey: organizationScope(organization.id), profileId: 'superadmin' });
    await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
    await authorization.grant('system:test', { principalId: 'user:maintainer', scopeKey: projectScope(project.id), profileId: 'maintainer' });
    const task = await store.createTask({ projectId: project.id, title: 'Uses a credential', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'fixture' } as never });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-vault-approver-'));
    const items = new VaultItems(store, new CredentialBroker(new Vault(path.join(dir, 'vault'))), path.join(dir, 'state'), organization.id);
    const organizationItem = await items.save(token);
    const projectItem = await items.save({ ...token, label: 'Project token', ownerProjectId: project.id });
    // What resolving the item's request takes, held now, where the task acts (approvals.ts).
    const mayApprove = (userId: string, item: { id: string }) => approverHoldsNow(store, authorization,
      { capability: `use-credential:item:${item.id}`, by: `user:${userId}`, kind: 'credential' }, { taskId: task.id, organizationId: organization.id });

    expect(await mayApprove('owner', organizationItem)).toBe(true);
    expect(await mayApprove('superadmin', organizationItem)).toBe(true);
    // Reading the vault is a super-administrator's: an administrator never approves.
    expect(await mayApprove('admin', organizationItem)).toBe(false);
    expect(await mayApprove('maintainer', organizationItem)).toBe(false);
    expect(await mayApprove('maintainer', projectItem)).toBe(true);
    expect(await mayApprove('member', organizationItem)).toBe(false);
    // Losing the authority ends what the person allowed (#1081's model).
    await authorization.revoke('system:test', 'user:superadmin', organizationScope(organization.id));
    expect(await mayApprove('superadmin', organizationItem)).toBe(false);
  });
});
