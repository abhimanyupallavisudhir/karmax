import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { organizationScope } from '../src/platform/authorization.js';
import { VaultItems } from '../src/autonomy/vault-items.js';

/**
 * #1179, #1194: the organization's CEO (acting for its owner) created a task
 * with `credential_grants: ["use-credential:item:<the agents' SSH key>"]`. The
 * task's stored grant listed it, yet its agent's list_credentials was empty
 * and get_credential answered "this task was not granted this credential".
 * Here the same chain runs on real Temporal, activities and gateway with the
 * mock agent: an owner's organization-wide task creates a Maintainer task with
 * the key, and that task's first turn finds it and reveals it, asking no one.
 */
describe('create_task credential_grants reach the new task’s first turn (real Temporal + gateway, mock agent)', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  const previous = { url: process.env.KARMAX_GATEWAY_URL, floor: process.env.KARMAX_AGENT_MIN_FREE_MB, load: process.env.KARMAX_AGENT_MAX_LOAD_FACTOR };

  beforeAll(async () => {
    process.env.KARMAX_AGENT_MIN_FREE_MB = '0';
    process.env.KARMAX_AGENT_MAX_LOAD_FACTOR = '0';
    h = await bootHarness('mock', undefined, { apiAuthorization: true });
    gateway = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
    await h.store.setOrganizationMembership('org_personal', 'owner', 'owner');
    await h.authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  }, 120_000);

  afterAll(async () => {
    await gateway?.close();
    await h?.stop();
    for (const [name, value] of [['KARMAX_GATEWAY_URL', previous.url], ['KARMAX_AGENT_MIN_FREE_MB', previous.floor],
      ['KARMAX_AGENT_MAX_LOAD_FACTOR', previous.load]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  const activity = async (taskId: string, id: string) => {
    const event = (await h.store.eventsSince(taskId, 0)).find((candidate) => candidate.type === 'agent.activity'
      && (candidate.payload as { id?: string; phase?: string }).id === id && (candidate.payload as { phase?: string }).phase !== 'started');
    expect(event).toBeTruthy();
    return JSON.parse((event!.payload as { detail: string }).detail);
  };

  it('lists and reveals the granted SSH key in its first turn, with no request', async () => {
    const repo = await h.makeRepo('credential-grants');
    const project = await h.store.createProject('Ops', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const vault = new VaultItems(h.store, h.broker, undefined, project.organizationId);
    const key = await vault.save({ type: 'ssh-key', label: 'Production SSH — agents', domains: ['prod.example'],
      policy: { use: 'auto', reveal: 'auto' }, secrets: { privateKey: 'PRIVATE-KEY-OF-THE-AGENTS' } });
    const owner = (await h.tokens.mintPrincipal('user:owner',
      await h.authorization.capabilities('user:owner', project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
    const childPrompt = ['@tool list_credentials {}', `@reveal ${key.id}`].join('\n');
    const ceo = await h.api.createTask(owner, { projectId: project.id, title: 'CEO',
      authorization: { level: 'superadmin', scope: 'organization' },
      params: { 'agent:do': { provider: 'mock' } },
      prompt: `@tool create_task ${JSON.stringify({ project_id: project.id, title: 'Diagnose on production', prompt: childPrompt,
        params: { 'agent:do': { provider: 'mock' } },
        authorization: { level: 'maintainer', scope: 'projects', projectIds: [project.id] },
        credential_grants: [`use-credential:item:${key.id}`] })}` } as any);

    const child = await vi.waitFor(async () => {
      const found = (await h.store.listTasks(project.id)).find((task) => task.title === 'Diagnose on production');
      expect(found).toBeTruthy();
      return found!;
    }, { timeout: 90_000, interval: 250 });
    expect(child.parentTaskId).toBeFalsy();
    expect((child.params._authorization as { capabilities: string[] }).capabilities).toContain(`use-credential:item:${key.id}`);

    const listed = await vi.waitFor(() => activity(child.id, 'tool-list_credentials-0'), { timeout: 90_000, interval: 250 });
    expect(listed.map((item: { id: string }) => item.id)).toContain(key.id);
    const reveal = await vi.waitFor(() => activity(child.id, `reveal-${key.id}`), { timeout: 90_000, interval: 250 });
    expect(reveal).toMatchObject({ status: 'granted' });
    expect((await vault.requests()).filter((request) => request.status === 'pending')).toEqual([]);
    expect(ceo.id).toBeTruthy();
  }, 180_000);
});
