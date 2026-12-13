import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { JUDGE_TEMPLATE_ID } from '../src/domain/judge.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { taskAuthorityNow } from '../src/platform/task-authority.js';
import { allows } from '../src/platform/capabilities.js';
import {
  GITHUB_CAPABILITY_MIGRATION_KEY, GITHUB_TOOL_DEFAULTS, upgradeStoredGithubGrants, upgradedGrant,
} from '../src/platform/github-capability-migration.js';

/**
 * The github tool added GitHub capabilities to the built-in levels, but a task's
 * grant is the capabilities its level had when granted. An organization
 * Authorizer from before could then no longer grant a Maintainer task, and the
 * request went to people (canary avatar-chain, Deploy run 49095669411).
 */
/** A grant as it was stored before the github tool: `github:*` was `github:actions:*`, and Developer had no write. */
const beforeGithubTool = (capabilities: string[]) => capabilities
  .map((capability) => capability === 'github:*' ? 'github:actions:*' : capability)
  .filter((capability) => !GITHUB_TOOL_DEFAULTS.includes(capability) && !['github:settings:write', 'github:admin'].includes(capability));

async function fixture() {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-caps-'));
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  const tokens = new TokenAuthority(store);
  const client = { workflow: { getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
    cancel: async () => undefined, describe: async () => ({ status: { name: 'TERMINATED' } }), result: async () => undefined,
    query: async () => (await store.getTask(id))?.lastView ?? [] }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
  const ownerCaps = await authorization.capabilities('user:owner', undefined, 'org_personal');
  const owner = (await tokens.mintPrincipal('user:owner', ownerCaps, undefined, undefined, 'org_personal')).token;
  const view = (taskId: string, status = 'active', stage = 'do') => store.saveView(taskId, { taskId, title: 'T', workflow: 'software-dev',
    stage, status, messages: [], actions: [], state: {} } as any);
  /** Rewrite a task's stored grant as it was before the github tool. */
  const asBefore = async (taskId: string) => {
    const stored = (await store.getTask(taskId))!.params._authorization as { capabilities: string[] };
    await store.patchTaskParams(taskId, { _authorization: { ...stored, capabilities: beforeGithubTool(stored.capabilities) } });
  };
  return { store, authorization, tokens, api, owner, ownerCaps, view, asBefore, cleanup: () => fs.rmSync(contentDir, { recursive: true, force: true }) };
}

describe('stored level grants from before the github tool', () => {
  it('an organization Authorizer granted before decides a held Maintainer task again (canary avatar-chain)', async () => {
    const f = await fixture();
    try {
      const { project: ceo } = await f.store.ensureOrganizationCoordinatorProject('org_personal');
      await f.store.setProjectMembership(ceo.id, { kind: 'user', userId: 'owner' }, 'owner');
      const judge = await f.api.runStoreTask(f.owner, ceo.id, JUDGE_TEMPLATE_ID, { scope: 'organization' });
      await f.asBefore(judge.id);
      const shop = await f.store.createProject('Shop');
      const item = await new VaultItems(f.store, undefined, undefined, 'org_personal')
        .save({ type: 'note', label: 'Canary shop key', domains: ['shop.example'], policy: { use: 'ask', reveal: 'never' } });
      // The CEO's agent makes A, a Developer in the shop; A's agent makes C, a Maintainer with the key.
      const ceoTask = await f.api.createTask(f.owner, { projectId: ceo.id, prompt: 'CEO', draft: true });
      await f.view(ceoTask.id);
      const ceoAgent = (await f.tokens.mint({ taskId: ceoTask.id, profileId: 'do', role: 'do', principal: `task-agent:${ceoTask.id}:do`,
        organizationId: 'org_personal', ceiling: f.ownerCaps, grantorCaps: f.ownerCaps })).token;
      const a = await f.api.createTask(ceoAgent, { projectId: shop.id, prompt: 'A', draft: true,
        authorization: { level: 'developer', scope: 'projects', projectIds: [shop.id] } });
      await f.view(a.id);
      const developer = ((await f.store.getTask(a.id))!.params._authorization as { capabilities: string[] }).capabilities;
      const aAgent = (await f.tokens.mint({ taskId: a.id, profileId: 'do', role: 'do', principal: `task-agent:${a.id}:do`, projectId: shop.id,
        organizationId: 'org_personal', ceiling: developer, grantorCaps: developer })).token;
      const makeC = (title: string) => f.api.createTask(aAgent, { projectId: shop.id, title, prompt: 'C', holdForAuthorization: true,
        authorization: { level: 'maintainer', scope: 'projects', projectIds: [shop.id] }, credentialGrants: [`use-credential:item:${item.id}`] });

      // Before: the Authorizer cannot grant Maintainer (it lacks github:issues:write …), so people are asked.
      const stuck = await makeC('C before');
      expect(stuck.authorizationRequest?.audience).not.toContain(`avatar:${judge.id}`);

      const report = await upgradeStoredGithubGrants(f.store);
      expect(report?.failures).toEqual([]);
      expect(report?.upgraded).toContainEqual({ taskId: judge.id, agent: 'main', added: ['github:*'] });
      expect(await f.store.kvGet(GITHUB_CAPABILITY_MIGRATION_KEY)).toBeTruthy();
      expect(await upgradeStoredGithubGrants(f.store)).toBeUndefined();

      // After: its Authorizer decides it, as before the github tool.
      const routed = await makeC('C after');
      expect(routed.authorizationRequest?.audience).toEqual([`avatar:${judge.id}`]);
    } finally { f.cleanup(); }
  });

  it('a running Developer task gains the three GitHub defaults, still bounded by its person; finished tasks are left alone', async () => {
    const f = await fixture();
    try {
      const project = await f.store.createProject('Site');
      const running = await f.api.createTask(f.owner, { projectId: project.id, prompt: 'work', draft: true,
        authorization: { level: 'developer', scope: 'projects', projectIds: [project.id] } });
      const finished = await f.api.createTask(f.owner, { projectId: project.id, prompt: 'old', draft: true,
        authorization: { level: 'developer', scope: 'projects', projectIds: [project.id] } });
      for (const id of [running.id, finished.id]) await f.asBefore(id);
      await f.view(running.id);
      await f.view(finished.id, 'done', 'done');
      const holds = async (id: string, capability: string) =>
        allows((await taskAuthorityNow(f.store, f.authorization, (await f.store.getTask(id))!)).capabilities, capability);
      expect(await holds(running.id, 'github:pulls:write')).toBe(false);

      const report = await upgradeStoredGithubGrants(f.store);
      expect(report?.upgraded).toEqual([{ taskId: running.id, agent: 'main', added: GITHUB_TOOL_DEFAULTS }]);
      for (const capability of GITHUB_TOOL_DEFAULTS) expect(await holds(running.id, capability), capability).toBe(true);
      expect(await holds(running.id, 'github:admin')).toBe(false);
      expect(await holds(finished.id, 'github:pulls:write')).toBe(false);
    } finally { f.cleanup(); }
  });
});

describe('upgradedGrant', () => {
  it('adds what each level gained, once', () => {
    expect(upgradedGrant({ level: 'developer', capabilities: ['task:*', 'github:actions:read'] }))
      .toEqual({ grant: { level: 'developer', capabilities: ['task:*', 'github:actions:read', ...GITHUB_TOOL_DEFAULTS] }, added: GITHUB_TOOL_DEFAULTS });
    expect(upgradedGrant({ level: 'maintainer', capabilities: ['github:actions:read', 'github:actions:write', ...GITHUB_TOOL_DEFAULTS] })).toBeUndefined();
    expect(upgradedGrant({ level: 'superadmin', capabilities: ['task:*', 'github:actions:*'] })?.added).toEqual(['github:*']);
    expect(upgradedGrant({ level: 'superadmin', capabilities: ['github:*'] })).toBeUndefined();
  });

  it('never adds an irreversible capability to a grant that holds them back', () => {
    const upgraded = upgradedGrant({ level: 'administrator', capabilities: ['github:actions:read', 'github:actions:write'], heldBack: ['task:delete'] });
    expect(upgraded?.added).toEqual([...GITHUB_TOOL_DEFAULTS, 'github:settings:write']);
    expect(upgraded?.grant.heldBack).toEqual(['task:delete', 'github:admin']);
  });

  it('leaves grants it should not touch', () => {
    // Narrowed when made: its grantor chose less than the level.
    expect(upgradedGrant({ level: 'maintainer', capabilities: ['github:actions:read'], profileAttenuated: true })).toBeUndefined();
    // No GitHub at all, a custom level, or no level.
    expect(upgradedGrant({ level: 'developer', capabilities: ['task:*'] })).toBeUndefined();
    expect(upgradedGrant({ level: 'viewer', capabilities: ['github:actions:read'] })).toBeUndefined();
    expect(upgradedGrant({ capabilities: ['github:actions:read'] })).toBeUndefined();
    expect(upgradedGrant(undefined)).toBeUndefined();
  });
});
