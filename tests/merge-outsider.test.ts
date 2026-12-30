import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { storeBackends } from './helpers/store-backends.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { makeCoreActivities } from '../src/activities/core.js';

/**
 * indike-org #77: someone outside the organization (tavya's operator) started a
 * new attempt of a member's task, so the attempt recorded no creator (an
 * outsider is never recorded as one), and every task its agents made after it
 * was for nobody. Its agent's approval then waited at Merge with "This task is
 * for nobody who can merge these pull requests", which did not say why. The
 * gate stays (an outsider's work never merges as a member without a member's
 * consent); the wait now names who started the work and that they are no member.
 */
const SLUG = 'acme/widgets';
let dirs: string[] = [];
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-outsider-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); dirs = []; });

describe.each(storeBackends)('a Merge wait for work an outsider started ($name)', ({ open }) => {
  it('names the outsider, asks the members who can merge, and merges nothing', async () => {
    const store = await open();
    // Olga owns Acme and can merge; Abe is no member (an operator, a former guest).
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'olga' });
    const site = await store.createProject('Site', {}, organization.id);
    await store.setProjectMembership(site.id, { kind: 'user', userId: 'olga' }, 'owner');
    store.connectUserNames(() => [{ id: 'olga', name: 'Olga Owner' }, { id: 'abe', name: 'Abe Outsider' }]);

    const app = {
      activeUserAccountId: async (userId: string) => `${userId}-account`,
      repositoryPermission: async (userId: string) => ({ slug: SLUG, permission: userId === 'olga' ? 'admin' : 'read', canMerge: userId === 'olga' }),
      userAccessToken: async (userId: string) => `${userId}-token`,
    };
    const dir = tmp();
    const worlds = new WorldRegistry();
    worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
    const core = makeCoreActivities({ store, worlds, adapters: new Map(), profiles: new ProfileResolver(store, 'mock'),
      broker: new CredentialBroker(new Vault(path.join(dir, 'vault'))), contentDir: path.join(dir, 'content'), githubApp: app as any });
    const land = (taskId: string) => core.mergeGithubPrs({ id: taskId, kind: 'worktree', branch: 'tavya/x', base: 'main',
      repo: dir, root: dir } as any, [{ repo: 'widgets', slug: SLUG, number: 5, url: `https://github.test/${SLUG}/pull/5`,
      state: 'open', headSha: 'reviewed-head' }]);

    // The attempt Abe started: no creator, run with Abe's delegation.
    await store.putHumanDelegation('dlg_abe', { id: 'dlg_abe', humanUserId: 'abe', projectIds: [site.id],
      organizationId: organization.id }, Number.MAX_SAFE_INTEGER);
    const attempt = await store.createTask({ projectId: site.id, title: 'Fix the timeline', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', _authorization: { delegationId: 'dlg_abe' } } });
    // A task its agent made, reviewed by that agent (no person voted).
    const child = await store.createTask({ projectId: site.id, title: 'Verify it live', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'y' }, createdBy: { kind: 'task-agent', taskId: attempt.id, role: 'do' } });

    const waiting = await land(child.id);
    expect(waiting).toMatchObject({ status: 'needs-authorizer', eligibleUserIds: ['olga'] });
    expect(waiting.detail).toBe('Abe Outsider, who started this work, is not a member of this organization, so this task is for nobody here.'
      + ' Ask a listed project member with GitHub merge access to authorize the merge.');
    const [required] = await store.eventsOfTypes(child.id, ['github.merge.authorization-required']);
    expect(required?.payload).toMatchObject({ eligibleUserIds: ['olga'], repositories: [SLUG], outsider: 'abe' });
    expect(required?.payload).not.toHaveProperty('taskFor');

    // Had a member started it, it would be theirs: no outsider is named.
    const own = await store.createTask({ projectId: site.id, title: 'Olga\'s', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'z' } });
    const nobody = await land(own.id);
    expect(nobody.detail).toMatch(/^This task is for nobody who can merge these pull requests\./);
    const [plain] = await store.eventsOfTypes(own.id, ['github.merge.authorization-required']);
    expect(plain?.payload).not.toHaveProperty('outsider');
  });
});
