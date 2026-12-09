import { afterEach, describe, expect, it } from 'vitest';
import { defaultPayloadConverter } from '@temporalio/common';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { startParamsKey } from '../src/platform/effective-params.js';

// GET /api/tasks/:id/params → `effective` (wiki features/task-parameters): what
// each field is in a task's run and where it comes from. The owner could not
// tell whether task #1337 could open several pull requests: it stored no
// multiPr of its own and inherited its organization's Task defaults, and its
// Parameters page said nothing of it.

let nextPort = 51_300;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup() {
  const store = (await Store.create(':memory:', { hosted: true }));
  const tokens = new TokenAuthority();
  const authorization = (await AuthorizationService.create(store));
  const org = (await store.createOrganization({ name: 'Workspace', ownerUserId: 'owner' }));
  const project = (await store.createProject('Params', {}, org.id));
  const starts: any[] = [];
  // Temporal: starts are recorded; a run's history answers its start input.
  const client = {
    options: { namespace: 'default' },
    workflow: { start: async (...args: any[]) => { starts.push(args); return { workflowId: args[1]?.workflowId }; } },
    workflowService: {
      getWorkflowExecutionHistory: async ({ execution }: { execution: { workflowId: string } }) => {
        const input = starts.find((start) => start[1]?.workflowId === execution.workflowId)?.[1]?.args?.[0];
        if (!input) throw new Error('workflow not found');
        return { history: { events: [{ workflowExecutionStartedEventAttributes: { input: { payloads: [defaultPayloadConverter.toPayload(input)] } } }] } };
      },
    },
  } as any;
  const worlds = new WorldRegistry();
  const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test' });
  const gateway = (await Gateway.create({ store, tokens, authorization, api, client, worlds,
    taskQueue: 'test', staticDir: 'web', bus: new KarmaxBus(), contributions: new ContributionRegistry(),
    overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'effective params test' },
    paidLaunchSettings: { publicLaunchInfo: () => ({ paidLaunch: false }) },
    identity: {
      sessionActive: async (id: string, userId: string) => id === 'editor-session' && userId === 'editor',
      connectOrganizationNames: () => {}, listUsers: () => [],
      session: async (headers: Headers) => headers.get('cookie') === 'test-session=editor'
        ? { user: { id: 'editor', name: 'Editor', email: 'editor@example.com' }, session: { id: 'editor-session' } }
        : undefined,
    },
  } as any));
  const server = await gateway.listen(nextPort += 10);
  cleanups.push(async () => { await server.close(); (await store.close()); });
  (await authorization.grant('system:test', { principalId: 'user:editor', scopeKey: `organization:${org.id}`, profileId: 'administrator' }));
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}${path}`, { method, headers: { 'content-type': 'application/json', cookie: 'test-session=editor' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as any };
  };
  const token = async () => (await tokens.mintPrincipal('user:editor', ['*'], project.id)).token;
  const effective = async (taskId: string) => {
    const read = await call('GET', `/api/tasks/${taskId}/params`);
    expect(read.status).toBe(200);
    return read.body.effective as { basis: string; fields: Record<string, any> };
  };
  return { store, org, project, call, token, effective, api, starts };
}

describe('a task’s effective parameters', () => {
  it('says what the run uses and where each value comes from: the task, its project, its organization, a default', async () => {
    const f = await setup();
    // The organization saves several branches on (#1337's case); the project
    // hands a failing command to the agent; the task runs its own command.
    await f.call('PUT', `/api/organizations/${f.org.id}/settings/__common__`, { values: { multiPr: true } });
    await f.call('PUT', `/api/settings/project/${f.project.id}/__common__`, { values: { onCommandFailure: 'agent' } });
    const task = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev',
      params: { prompt: 'work', command: 'npm test' } });
    const run = f.starts.at(-1)[1].args[0];
    expect(run.project.multiPr).toBe(true);

    const { basis, fields } = await f.effective(task.id);
    expect(basis).toBe('start');
    expect(fields.multiPr).toEqual({ value: true, source: 'organization' });
    expect(fields.onCommandFailure).toEqual({ value: 'agent', source: 'project' });
    expect(fields.command).toEqual({ value: 'npm test', source: 'task' });
    expect(fields.responder).toEqual({ value: { kind: 'human', audience: ['@creator'] }, source: 'default' });
    expect(fields.prompt).toEqual({ value: 'work', source: 'task' });
    // Not set in Task defaults: what the run started with, a default.
    expect(fields.remote).toEqual({ value: run.project.remote, source: 'default' });
    expect(fields.landingAuthority).toEqual({ value: 'auto', source: 'default' });
    // Every field the workflow declares is answered.
    const declared = f.api.workflowSchemas(f.org.id).find((schema) => schema.name === 'software-dev')!.params as Array<{ name: string }>;
    expect(Object.keys(fields).sort()).toEqual(declared.map((field) => field.name).sort());
  });

  it('keeps the run’s value when the defaults change after it started, and says what they give now', async () => {
    const f = await setup();
    await f.call('PUT', `/api/organizations/${f.org.id}/settings/__common__`, { values: { multiPr: true } });
    const task = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'work' } });
    await f.call('PUT', `/api/organizations/${f.org.id}/settings/__common__`, { values: { multiPr: false } });
    expect((await f.effective(task.id)).fields.multiPr).toEqual({ value: true, source: 'start', now: { value: false, source: 'organization' } });
    // A task that starts now gets the new value.
    const later = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'work' } });
    expect((await f.effective(later.id)).fields.multiPr).toEqual({ value: false, source: 'organization' });
  });

  it('reads a run started before start snapshots from its Temporal history', async () => {
    const f = await setup();
    await f.call('PUT', `/api/organizations/${f.org.id}/settings/__common__`, { values: { multiPr: false } });
    const task = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'work' } });
    (await f.store.kvDelete(startParamsKey(task.id)));
    await f.call('PUT', `/api/organizations/${f.org.id}/settings/__common__`, { values: { multiPr: true } });
    const { basis, fields } = await f.effective(task.id);
    expect(basis).toBe('start');
    expect(fields.multiPr).toEqual({ value: false, source: 'start', now: { value: true, source: 'organization' } });
  });

  it('answers a draft with what it would get now', async () => {
    const f = await setup();
    await f.call('PUT', `/api/settings/project/${f.project.id}/__common__`, { values: { multiPr: false } });
    const draft = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', draft: true, params: { prompt: 'later' } });
    const { basis, fields } = await f.effective(draft.id);
    expect(basis).toBe('now');
    expect(fields.multiPr).toEqual({ value: false, source: 'project' });
  });

  it('a fork takes the defaults of when it starts, not its source’s own values', async () => {
    const f = await setup();
    // The source turned several branches off for itself; the organization has it on.
    await f.call('PUT', `/api/organizations/${f.org.id}/settings/__common__`, { values: { multiPr: true } });
    const source = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev',
      params: { prompt: 'work', multiPr: false, onCommandFailure: 'agent' } });
    expect((await f.effective(source.id)).fields.multiPr).toEqual({ value: false, source: 'task' });
    (await f.store.kvSet(`session:${source.id}:do`, 'session'));
    const fork = await f.api.forkTaskAgent(await f.token(), { taskId: source.id, message: 'go on' });
    const fields = (await f.effective(fork.id)).fields;
    expect(fields.multiPr).toEqual({ value: true, source: 'organization' });
    expect(fields.onCommandFailure).toEqual({ value: 'fail', source: 'default' });
    expect(f.starts.at(-1)[1].args[0].project.multiPr).toBe(true);
  });
});
