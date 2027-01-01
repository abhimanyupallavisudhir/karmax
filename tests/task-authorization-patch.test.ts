import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { CapabilityError, ValidationError } from '../src/platform/errors.js';
import { onlyPermissionGrants, taskAuthorizationPatch } from '../src/gateway/task-authorization-body.js';
import type { AuthorizationSelection } from '../src/domain/types.js';

/**
 * PATCH /api/tasks/:id/authorization is a PATCH (tavya-error 7863c25594cf3582):
 * `permissionGrants` — what GET returns beside the level and vault grants — is
 * applied, a field it leaves out keeps its value (the level, the vault grants),
 * and a field it does not know is refused instead of answered 200 and dropped.
 */
async function fixture() {
  const store = await Store.create(':memory:');
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  const project = await store.createProject('Site', {}, organization.id);
  const authorization = await AuthorizationService.create(store);
  await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
  for (const userId of ['admin', 'dev']) await store.setOrganizationMembership(organization.id, userId, 'member');
  await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  const updates: unknown[] = [];
  const client = { workflow: {
    getHandle: () => ({ executeUpdate: async (_name: string, options: { args: unknown[] }) => { updates.push(options.args[0]); },
      query: async () => { throw new Error('no live query'); },
      describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }), signal: async () => undefined }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const human = async (userId: string, extra: string[] = []) => (await tokens.mintPrincipal(`user:${userId}`,
    [...await authorization.capabilities(`user:${userId}`, project.id, organization.id), ...extra],
    project.id, undefined, organization.id)).token;
  const vault = new VaultItems(store, undefined, undefined, organization.id);
  const login = await vault.save({ type: 'login', label: 'Cloudflare purge', domains: ['cloudflare.com'] });
  const cap = `use-credential:item:${login.id}`;
  const developer: AuthorizationSelection = { level: 'developer', scope: 'projects', projectIds: [project.id] };
  const maintainer: AuthorizationSelection = { level: 'maintainer', scope: 'projects', projectIds: [project.id] };
  return { store, project, api, human, cap, developer, maintainer, updates };
}

const stored = (task: { params: Record<string, unknown> }) => task.params._authorization as { level: string; capabilities: string[] };
const credentials = (task: { params: Record<string, unknown> }) => stored(task).capabilities.filter((c) => c.startsWith('use-credential:'));
const WRITE = ['repository:write:srajma/xatra', 'repository:write:srajma/indike-home'];

describe('PATCH /api/tasks/:id/authorization body', () => {
  it('refuses a field it does not know instead of dropping it', () => {
    const refusal = (() => { try { taskAuthorizationPatch({ permissionGrant: WRITE }); } catch (error) { return error; } })();
    expect(refusal).toBeInstanceOf(ValidationError);
    expect((refusal as ValidationError).status).toBe(400);
    expect((refusal as Error).message).toMatch(/unknown field "permissionGrant".*permissionGrants/);
  });

  it('reads permissionGrants, and leaves out what it was not given', () => {
    const patch = taskAuthorizationPatch({ permissionGrants: WRITE });
    expect(patch).toEqual({ permissionGrants: WRITE, allowAttenuation: false, acceptAttenuation: false });
    expect(onlyPermissionGrants(patch)).toBe(true);
    const full = taskAuthorizationPatch({ authorization: { level: 'developer', scope: 'organization' }, credentialGrants: [], permissionGrants: WRITE, acceptAttenuation: true });
    expect(full).toMatchObject({ authorization: { level: 'developer', scope: 'organization' }, credentialGrants: [], acceptAttenuation: true });
    expect(onlyPermissionGrants(full)).toBe(false);
    expect(taskAuthorizationPatch({ acceptAttenuation: true }).authorization).toBeUndefined();
  });

  it('refuses malformed values', () => {
    expect(() => taskAuthorizationPatch({ permissionGrants: 'repository:write:a/b' })).toThrow(/permissionGrants must be an array/);
    expect(() => taskAuthorizationPatch({ authorization: 'developer' })).toThrow(/authorization must be/);
    expect(() => taskAuthorizationPatch({ acceptAttenuation: 'yes' })).toThrow(/true or false/);
    expect(() => taskAuthorizationPatch([])).toThrow(/JSON object/);
  });
});

describe('a task’s authorization, patched', () => {
  it('gives its main agent the permissionGrants the caller holds, as GET then shows', async () => {
    const f = await fixture();
    const granter = await f.human('dev', WRITE);
    const task = await f.api.createTask(granter, { projectId: f.project.id, workflow: 'just-do', prompt: 'push', authorization: f.developer });
    expect((await f.api.taskEndedGrants(granter, task.id)).permissionGrants).toEqual([]);
    const level = stored(task).level;
    const updated = await f.api.grantTaskPermissions(granter, task.id, WRITE);
    expect((await f.api.taskEndedGrants(granter, task.id)).permissionGrants.sort()).toEqual([...WRITE].sort());
    // Nothing else about its authorization changed.
    expect(stored(updated).level).toBe(level);
    expect(updated.params._authorization).toEqual(task.params._authorization);
  });

  it('applies permissionGrants beside a level change too', async () => {
    const f = await fixture();
    const granter = await f.human('admin', WRITE);
    const task = await f.api.createTask(granter, { projectId: f.project.id, workflow: 'just-do', prompt: 'push', authorization: f.developer });
    await f.api.setTaskAuthorization(granter, task.id, f.maintainer, undefined, undefined, { permissionGrants: WRITE });
    expect((await f.api.taskEndedGrants(granter, task.id)).permissionGrants.sort()).toEqual([...WRITE].sort());
  });

  it('refuses permissionGrants the caller does not hold, and changes nothing', async () => {
    const f = await fixture();
    const dev = await f.human('dev');
    const task = await f.api.createTask(dev, { projectId: f.project.id, workflow: 'just-do', prompt: 'push', authorization: f.developer });
    await expect(f.api.grantTaskPermissions(dev, task.id, WRITE)).rejects.toBeInstanceOf(CapabilityError);
    const before = f.updates.length;
    await expect(f.api.setTaskAuthorization(dev, task.id, f.developer, undefined, undefined, { permissionGrants: WRITE }))
      .rejects.toBeInstanceOf(CapabilityError);
    expect(f.updates.length).toBe(before);
    expect((await f.api.taskEndedGrants(dev, task.id)).permissionGrants).toEqual([]);
  });

  it('keeps its vault grants when credentialGrants is left out', async () => {
    const f = await fixture();
    const dev = await f.human('dev', [f.cap]);
    const task = await f.api.createTask(dev, { projectId: f.project.id, workflow: 'just-do', prompt: 'purge',
      authorization: f.developer, credentialGrants: [f.cap] });
    expect(credentials(task)).toEqual([f.cap]);
    const kept = await f.api.setTaskAuthorization(dev, task.id, f.developer);
    expect(credentials(kept)).toEqual([f.cap]);
    // Named as none, they are removed.
    const cleared = await f.api.setTaskAuthorization(dev, task.id, f.developer, []);
    expect(credentials(cleared)).toEqual([]);
  });

  it('keeps its level when the authorization is left out', async () => {
    const f = await fixture();
    const admin = await f.human('admin');
    const task = await f.api.createTask(admin, { projectId: f.project.id, workflow: 'just-do', prompt: 'x', authorization: f.maintainer });
    expect(stored(task).level).toBe('maintainer');
    const updated = await f.api.setTaskAuthorization(admin, task.id, undefined, []);
    expect(stored(updated).level).toBe('maintainer');
  });

  it('does not keep a wildcard only its old level gave when lowered', async () => {
    const f = await fixture();
    const admin = await f.human('admin');
    const task = await f.api.createTask(admin, { projectId: f.project.id, workflow: 'just-do', prompt: 'x',
      authorization: { level: 'administrator', scope: 'organization' } });
    expect(credentials(task)).toContain('use-credential:*');
    const lowered = await f.api.setTaskAuthorization(admin, task.id, f.developer);
    expect(credentials(lowered)).not.toContain('use-credential:*');
  });
});
