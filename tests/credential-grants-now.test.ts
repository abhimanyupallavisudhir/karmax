import { describe, expect, it } from 'vitest';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { taskAuthorityNow } from '../src/platform/task-authority.js';
import type { AuthorizationSelection } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A vault credential granted when a task is created (`credentialGrants`,
 * create_task's `credential_grants`) reaches the task's turns (#1179, #1194:
 * the CEO granted the agents' production SSH key, the task's grant listed it,
 * and the vault answered "this task was not granted this credential").
 *
 * Each turn bounds a person's task by what they hold now (personGrantNow), and
 * did so against the *level's* package — which never holds `use-credential:…`:
 * credential grants are layered on top of a level, not part of it. So every
 * creation-time grant of a Developer or Maintainer task was dropped before its
 * token was minted. A credential grant is bounded instead by whether its person
 * could still grant it: their own vault authority, or the item being their
 * task's project's own.
 */
describe.each(storeBackends)('credentials granted at creation reach the task ($name)', ({ open }) => {
  async function fixture() {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const project = await store.createProject('Site', {}, organization.id);
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
    for (const userId of ['admin', 'maint']) await store.setOrganizationMembership(organization.id, userId, 'member');
    await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
    await authorization.grant('system:test', { principalId: 'user:maint', scopeKey: projectScope(project.id), profileId: 'maintainer' });
    const tokens = new TokenAuthority(store);
    const client = { workflow: {
      getHandle: () => ({ executeUpdate: async () => undefined, query: async () => { throw new Error('no live query'); },
        describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }), signal: async () => undefined }),
      start: async () => ({}),
    } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
    const human = async (userId: string) => (await tokens.mintPrincipal(`user:${userId}`,
      await authorization.capabilities(`user:${userId}`, project.id, organization.id), project.id, undefined, organization.id)).token;
    const vault = new VaultItems(store, undefined, undefined, organization.id);
    const sshKey = await vault.save({ type: 'ssh-key', label: 'Production SSH — agents', domains: ['prod.example'],
      policy: { use: 'auto', reveal: 'auto' } });
    const maintainer: AuthorizationSelection = { level: 'maintainer', scope: 'projects', projectIds: [project.id] };
    const developer: AuthorizationSelection = { level: 'developer', scope: 'projects', projectIds: [project.id] };
    const covered = async (taskId: string, itemId = sshKey.id) => {
      const task = (await store.getTask(taskId))!;
      const { capabilities } = await taskAuthorityNow(store, authorization, task);
      return vault.covered(capabilities, taskId, (await vault.get(itemId))!);
    };
    return { store, organization, project, authorization, api, human, vault, sshKey, maintainer, developer, covered };
  }

  it('an organization owner grants a Maintainer task the SSH key: its turns hold it', async () => {
    const f = await fixture();
    const cap = `use-credential:item:${f.sshKey.id}`;
    const task = await f.api.createTask(await f.human('owner'), { projectId: f.project.id, workflow: 'just-do', prompt: 'diagnose',
      authorization: f.maintainer, credentialGrants: [cap] });
    expect((task.params._authorization as { capabilities: string[] }).capabilities).toContain(cap);
    expect(await f.covered(task.id)).toBe(true);
  });

  it('a Developer task granted it by an Administrator holds it too', async () => {
    const f = await fixture();
    const task = await f.api.createTask(await f.human('admin'), { projectId: f.project.id, workflow: 'just-do', prompt: 'deploy',
      authorization: f.developer, credentialGrants: [`use-credential:item:${f.sshKey.id}`] });
    expect(await f.covered(task.id)).toBe(true);
  });

  it('loses it once its person could no longer grant it', async () => {
    const f = await fixture();
    const task = await f.api.createTask(await f.human('admin'), { projectId: f.project.id, workflow: 'just-do', prompt: 'deploy',
      authorization: f.developer, credentialGrants: [`use-credential:item:${f.sshKey.id}`] });
    expect(await f.covered(task.id)).toBe(true);
    // Lowered to a project Maintainer: they still act in the project, but no
    // longer hold the organization's credentials.
    await f.authorization.revoke('system:test', 'user:admin', organizationScope(f.organization.id));
    await f.authorization.grant('system:test', { principalId: 'user:admin', scopeKey: projectScope(f.project.id), profileId: 'maintainer' });
    expect(await f.covered(task.id)).toBe(false);
  });

  it('a key it may only use says so, and the creator may let it see the value in the same step', async () => {
    const f = await fixture();
    const staging = await f.vault.save({ type: 'ssh-key', label: 'Staging SSH — agents', policy: { use: 'auto', reveal: 'ask' }, secrets: {} });
    const grant = [`use-credential:item:${staging.id}`];
    const decide = async (taskId: string) => {
      const { capabilities } = await taskAuthorityNow(f.store, f.authorization, (await f.store.getTask(taskId))!);
      return f.vault.access(capabilities, taskId, staging, 'reveal');
    };
    const useOnly = await f.api.createTask(await f.human('owner'), { projectId: f.project.id, workflow: 'just-do', prompt: 'look',
      authorization: f.maintainer, credentialGrants: grant });
    expect(await decide(useOnly.id)).toMatchObject({ status: 'needs_approval',
      reason: 'this task may use "Staging SSH — agents" without seeing it; seeing its value needs approval (its task policy: reveal ask)' });
    const seeing = await f.api.createTask(await f.human('owner'), { projectId: f.project.id, workflow: 'just-do', prompt: 'look',
      authorization: f.maintainer, credentialGrants: grant, credentialPolicies: { [staging.id]: { reveal: 'auto' } } });
    expect(await decide(seeing.id)).toEqual({ status: 'granted' });
  });

  it('keeps a grant of the project’s own credential, which its maintainer may grant', async () => {
    const f = await fixture();
    const own = await f.vault.save({ type: 'api-key', label: 'Site deploy token', ownerProjectId: f.project.id, secrets: {} });
    const stored = await f.store.createTask({ projectId: f.project.id, title: 'Use it', workflow: 'just-do', workflowVersion: '1.0.0',
      createdBy: { kind: 'user', userId: 'maint' }, params: { prompt: 'use it', _authorization: { principal: 'user:maint',
        ...f.maintainer, capabilities: ['project:read', `use-credential:item:${own.id}`, `use-credential:item:${f.sshKey.id}`] } } });
    expect(await f.covered(stored.id, own.id)).toBe(true);
    // An organization credential a maintainer cannot grant stays out.
    expect(await f.covered(stored.id)).toBe(false);
  });
});
