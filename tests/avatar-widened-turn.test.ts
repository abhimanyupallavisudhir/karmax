import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import * as connectionRuntime from '../src/mcp/connections/runtime.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority, connectLiveAuthority } from '../src/platform/tokens.js';
import { taskAuthorityNow } from '../src/platform/task-authority.js';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import type { TaskInput, TaskView } from '../src/domain/types.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/**
 * tavya-error 4d13b46f42765a30 (#1269, 2026-12-07): an authorized agent approved a
 * person's task working in two more projects. Its decision fork holds no
 * person, so the task's authorization was re-made without a human delegation
 * (`setTaskAuthorization`, principal `avatar:…`). The next turn still minted
 * from the delegation frozen in its workflow input at start, scoped to the
 * first project only, and every turn failed with "delegation is scoped to
 * selected projects …". The stored authorization is the task's authority:
 * its delegation, or its having none, is the one a turn mints with — and,
 * since task #1307, an authorized agent's approval keeps it its person's: their
 * delegation, widened to the approved project.
 */
describe('a turn after an authorized agent widened its task to more projects', () => {
  it('mints with the stored authorization, never the delegation its workflow started with', async () => {
    vi.spyOn(connectionRuntime, 'prepareConnections').mockResolvedValue([]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-avatar-widened-'));
    vi.stubEnv('KARMAX_HOME', dir);
    vi.stubEnv('KARMAX_AGENT_MIN_FREE_MB', '0');
    vi.stubEnv('KARMAX_AGENT_MAX_LOAD_FACTOR', '0');
    const store = await Store.create(':memory:');
    try {
      const authorization = await AuthorizationService.create(store);
      const tokens = new TokenAuthority(store);
      connectLiveAuthority(tokens, authorization);
      const client = { workflow: {
        getHandle: (id: string) => ({ executeUpdate: async () => undefined, signal: async () => undefined, terminate: async () => undefined,
          describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
          query: async () => (await store.getTask(id))?.lastView }),
        start: async () => ({}),
      } } as any;
      const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
      const org = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
      await authorization.bootstrapOrganizationOwner('system:test', 'owner', org.id);
      const site = await store.createProject('Site', {}, org.id);
      const docs = await store.createProject('Docs', {}, org.id);
      const session = async (projectId?: string) => (await tokens.mintPrincipal('user:owner',
        await authorization.capabilities('user:owner', projectId, org.id), projectId, undefined, org.id)).token;

      // The person's task, Developer in Site only, and the workflow input it started with.
      const task = await api.createTask(await session(site.id), { projectId: site.id, workflow: 'software-dev', draft: true,
        title: 'Portray tavya', prompt: 'How should tavya be presented?',
        authorization: { level: 'developer', scope: 'projects', projectIds: [site.id] } });
      // Started: no longer a draft, working in Do.
      await store.patchTaskParams(task.id, { draft: false });
      await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'active',
        messages: [], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
      const started = (await store.getTask(task.id))!.params._authorization as { delegationId: string; capabilities: string[] };
      expect(started.delegationId).toBeTruthy();
      const input = { projectId: site.id, title: task.title, prompt: '', project: {}, workflow: 'software-dev',
        grant: started.capabilities, grantPrincipal: 'user:owner', delegationId: started.delegationId } as unknown as TaskInput;

      // The person's authorized agent, which approves for them across the organization.
      const avatar = await api.createTask(await session(), { projectId: site.id, workflow: 'just-do', draft: true, title: 'Approver',
        prompt: 'You approve.', authorization: { level: 'maintainer', scope: 'organization' }, params: { avatar: { callableBy: ['@project'] } } });

      // The task's agent asks for Docs too; the authorized agent's decision fork approves.
      const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: 'user:owner', organizationId: org.id,
        projectIds: [site.id], ceiling: [...started.capabilities, 'task:escalate'], grantorCaps: [...started.capabilities, 'task:escalate'],
        delegationId: started.delegationId })).token;
      const asked = await api.requestPermission(agent, { capabilities: [], projectIds: [docs.id], audience: [`avatar:${avatar.id}`],
        reason: 'Read the showcase papers.' });
      const fork = await store.createTask({ projectId: site.id, title: 'Decide', workflow: 'just-do', workflowVersion: '1', params: {
        prompt: 'decide', 'agent:do': { resumeFrom: { taskId: avatar.id, role: 'do' } }, _avatarRole: 'decide',
        _authorization: { ...(await store.getTask(avatar.id))!.params._authorization as object, principal: `avatar:${avatar.id}`,
          calledFor: 'owner' } } });
      const held = await taskAuthorityNow(store, authorization, (await store.getTask(fork.id))!);
      const decider = (await tokens.mint({ taskId: fork.id, profileId: 'do', role: 'do', principal: `avatar:${avatar.id}`,
        organizationId: org.id, ceiling: held.capabilities, grantorCaps: held.capabilities })).token;
      expect((await api.resolvePermissionRequest(decider, { organizationId: org.id, requestId: asked.requestId!, action: 'approve' })).status)
        .toBe('granted');
      const widened = (await store.getTask(task.id))!.params._authorization as { principal: string; projectIds: string[]; delegationId?: string };
      // Still the owner's task (task #1307): its own selection, Docs approved beside it, and the
      // owner's delegation widened to Docs (an authorized agent's fork acts for no person to delegate from).
      expect(widened).toMatchObject({ principal: 'user:owner', projectIds: [site.id], approvedProjectIds: [docs.id] });
      expect(widened.delegationId).not.toBe(started.delegationId);
      expect(await store.getHumanDelegation(widened.delegationId!)).toMatchObject({ humanUserId: 'owner', projectIds: [site.id, docs.id],
        widenedFrom: started.delegationId });

      // Its next turn mints a token for both projects, and works in Docs with it.
      const mint = vi.spyOn(tokens, 'mint');
      const minted = async () => {
        const index = mint.mock.calls.findIndex(([args]) => args.taskId === task.id);
        return { args: mint.mock.calls[index]![0], ...(await mint.mock.results[index]!.value as Awaited<ReturnType<TokenAuthority['mint']>>) };
      };
      let readsDocs: boolean | undefined;
      const core = makeCoreActivities({ store, worlds: new WorldRegistry(), tokens, authorization,
        profiles: new ProfileResolver(store, 'mock'),
        adapters: new Map([['mock', { provider: 'mock', runTurn: async () => {
          readsDocs = (await api.engine.check((await minted()).token, 'project:read', { projectId: docs.id })).ok;
          return { termination: { kind: 'success', status: 'mock.completed' }, output: 'ok' };
        } }]]) } as any);
      const handle = await core.createWorld({ taskId: task.id, projectId: site.id, kind: 'memory', base: 'main' });
      await core.runAgentTurn({ taskId: task.id, role: 'do', worldHandle: handle, messages: [], task: input });
      const { args } = await minted();
      expect(args).toMatchObject({ projectIds: [site.id, docs.id], delegationId: widened.delegationId, beyondPersonProjects: [docs.id] });
      expect((await minted()).record.humanSubject?.userId).toBe('owner');
      expect(readsDocs).toBe(true);
    } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
