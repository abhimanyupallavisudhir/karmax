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
import { startedLandingAuthority } from '../src/platform/task-start.js';
import { landingAuthorityOf } from '../src/domain/types.js';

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
  const updates: Array<{ taskId: string; patch: Record<string, unknown> }> = [];
  // Temporal: each start is a run of its workflow id; a run's history answers
  // its start input, and listing an id answers its runs (newest first).
  const runsOf = (workflowId: string) => starts.map((start, index) => ({ start, runId: `run-${index}`, startTime: new Date(1_000 + index) }))
    .filter(({ start }) => start[1]?.workflowId === workflowId);
  const client = {
    options: { namespace: 'default' },
    workflow: {
      start: async (...args: any[]) => { starts.push(args); return { workflowId: args[1]?.workflowId, firstExecutionRunId: `run-${starts.length - 1}` }; },
      list: ({ query }: { query: string }) => (async function* () {
        const workflowId = /WorkflowId = '([^']+)'/.exec(query)?.[1] ?? '';
        for (const run of runsOf(workflowId).reverse()) yield { workflowId, runId: run.runId, startTime: run.startTime };
      })(),
      // In-flight edits: the workflow accepts every field it is sent.
      getHandle: (taskId: string) => ({
        executeUpdate: async (_name: string, { args: [patch] }: { args: [Record<string, unknown>] }) => {
          updates.push({ taskId, patch });
          return { applied: Object.keys(patch) };
        },
      }),
    },
    workflowService: {
      getWorkflowExecutionHistory: async ({ execution }: { execution: { workflowId: string; runId?: string } }) => {
        const runs = runsOf(execution.workflowId);
        const input = (execution.runId ? runs.find((run) => run.runId === execution.runId) : runs.at(-1))?.start[1]?.args?.[0];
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
  return { store, org, project, call, token, effective, api, starts, updates, client };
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

// Task #1351 (follow-up of #1340): a task keeps the settings it started with
// for its life. Every later run of it — an escalation, a hold, a stage move or
// a recovery all start one through buildStart — re-resolved its parameters
// from the Task defaults of the moment, so "Allow several branches", the
// landing authority or its Computer changed under a running task when someone
// edited project or organization Task defaults; and each start overwrote the
// start record, so "fixed at start" meant "latest run's start".
describe('a task keeps the settings it started with', () => {
  /** A later run of the task, started as every replacement is (startTransitionReplacement, recoverFailedTask). */
  async function replacementRun(f: Awaited<ReturnType<typeof setup>>, taskId: string) {
    const task = (await f.store.getTask(taskId))!;
    const { startType, input } = await (f.api as any).buildStart(task, true);
    await f.client.workflow.start(startType, { workflowId: taskId, args: [input] });
    return input;
  }
  const organizationDefaults = (f: Awaited<ReturnType<typeof setup>>, values: Record<string, unknown>) =>
    f.call('PUT', `/api/organizations/${f.org.id}/settings/__common__`, { values });

  it('a replacement run after a Task defaults change keeps several branches and the landing authority it started with', async () => {
    const f = await setup();
    await organizationDefaults(f, { multiPr: true, landingAuthority: 'karmax' });
    const task = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'work' } });
    expect(f.starts.at(-1)[1].args[0].project).toMatchObject({ multiPr: true, landingAuthority: 'karmax' });

    await organizationDefaults(f, { multiPr: false, landingAuthority: 'external' });
    const replaced = await replacementRun(f, task.id);
    expect(replaced.project).toMatchObject({ multiPr: true, landingAuthority: 'karmax' });
    // And the next one, and the run after a project-level change too.
    await f.call('PUT', `/api/settings/project/${f.project.id}/__common__`, { values: { multiPr: false, landingAuthority: 'auto' } });
    expect((await replacementRun(f, task.id)).project).toMatchObject({ multiPr: true, landingAuthority: 'karmax' });

    // Its Parameters still say the start's values, and what the defaults give now.
    const fields = (await f.effective(task.id)).fields;
    expect(fields.multiPr).toEqual({ value: true, source: 'start', now: { value: false, source: 'project' } });
    expect(fields.landingAuthority).toEqual({ value: 'karmax', source: 'start', now: { value: 'auto', source: 'project' } });
    // A task starting now gets the new defaults.
    const later = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'later' } });
    expect(f.starts.at(-1)[1].args[0].project).toMatchObject({ multiPr: false, landingAuthority: 'auto' });
    expect((await f.effective(later.id)).fields.multiPr).toEqual({ value: false, source: 'project' });
  });

  it('records the start once: a later run never replaces it', async () => {
    const f = await setup();
    await organizationDefaults(f, { multiPr: true });
    const task = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'work' } });
    const recorded = await f.store.taskStart(task.id);
    expect(recorded).toMatchObject({ from: 'start', values: { multiPr: true } });
    await organizationDefaults(f, { multiPr: false });
    // A run whose input differs (as a legacy re-queue could) still leaves the first start's record.
    const input = { ...f.starts.at(-1)[1].args[0], project: { ...f.starts.at(-1)[1].args[0].project, multiPr: false } };
    const manifest = (f.api as any).resolveStart('software-dev', task.workflowVersion, f.org.id).manifest;
    await (f.api as any).saveAgentSnapshot(task.id, manifest, input);
    expect(await f.store.taskStart(task.id)).toEqual(recorded);
  });

  it('the landing fallback uses the task’s own landing authority, not the Task defaults of now', async () => {
    const f = await setup();
    await organizationDefaults(f, { landingAuthority: 'karmax' });
    const task = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'work' } });
    await organizationDefaults(f, { landingAuthority: 'external' });
    expect(landingAuthorityOf(await f.store.effectiveProjectConfig(f.project.id))).toBe('external');
    expect(await startedLandingAuthority(f.store, f.client, task)).toBe('karmax');

    // A task started before start records: its first Temporal run's input,
    // even after a later run started under other defaults.
    (await f.store.kvDelete(startParamsKey(task.id)));
    await f.client.workflow.start('software-dev', { workflowId: task.id,
      args: [{ ...f.starts.at(-1)[1].args[0], project: { ...f.starts.at(-1)[1].args[0].project, landingAuthority: 'external' } }] });
    expect(await startedLandingAuthority(f.store, f.client, task)).toBe('karmax');
    // That run gone too: what the defaults give now.
    expect(await startedLandingAuthority(f.store, undefined, task)).toBe('external');
  });

  it('a task started before start records keeps its first run’s values, else is fixed at its next run', async () => {
    const f = await setup();
    await organizationDefaults(f, { multiPr: false });
    const legacy = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'work' } });
    (await f.store.kvDelete(startParamsKey(legacy.id)));
    await organizationDefaults(f, { multiPr: true });
    expect((await replacementRun(f, legacy.id)).project.multiPr).toBe(false);
    expect(await f.store.taskStart(legacy.id)).toMatchObject({ from: 'first-run', values: { multiPr: false } });

    // Its first run gone from Temporal: the defaults of its next run, kept from then on.
    const gone = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'work' } });
    (await f.store.kvDelete(startParamsKey(gone.id)));
    f.starts.splice(0, f.starts.length, ...f.starts.filter((start) => start[1]?.workflowId !== gone.id));
    await organizationDefaults(f, { multiPr: false });
    expect((await replacementRun(f, gone.id)).project.multiPr).toBe(false);
    expect(await f.store.taskStart(gone.id)).toMatchObject({ from: 'resolved', values: { multiPr: false } });
    await organizationDefaults(f, { multiPr: true });
    expect((await replacementRun(f, gone.id)).project.multiPr).toBe(false);
  });

  it('keeps the Computer it started on: a later run and every machine it gets', async () => {
    const f = await setup();
    await f.store.setProjectExecutionPolicy(f.project.id, { resources: { cpu: 4, memoryMb: 4096 } });
    const task = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev', params: { prompt: 'work' } });
    await f.store.setProjectExecutionPolicy(f.project.id, { resources: { cpu: 8, memoryMb: 16384 } });
    expect((await f.store.effectiveTaskConfig(f.project.id, task.id)).resources).toMatchObject({ cpu: 4, memoryMb: 4096 });
    expect((await replacementRun(f, task.id)).project.resources).toMatchObject({ cpu: 4, memoryMb: 4096 });
    // What it would get now, for a task that never got a machine (createWorld's first world).
    expect((await f.store.effectiveTaskConfig(f.project.id, task.id, { asStarted: false })).resources).toMatchObject({ cpu: 8 });
    const computer = (await f.effective(task.id)).fields.computer;
    expect(computer).toMatchObject({ source: 'start', value: { cpu: 4, memoryMb: 4096 }, now: { value: { cpu: 8, memoryMb: 16384 }, source: 'project' } });
    // Its own Computer still applies over the one it started on.
    (await f.store.patchTaskParams(task.id, { computer: { cpu: 2 } }));
    expect((await f.store.effectiveTaskConfig(f.project.id, task.id)).resources).toMatchObject({ cpu: 2, memoryMb: 4096 });
  });

  it('the task’s own edits still take effect in its later runs', async () => {
    const f = await setup();
    await organizationDefaults(f, { multiPr: true, responder: { kind: 'human', audience: ['@creator'] } });
    const task = await f.api.createTask(await f.token(), { projectId: f.project.id, workflow: 'software-dev',
      params: { prompt: 'work', 'agent:do': { provider: 'mock', model: 'first' } } });
    // A Parameters edit while it runs: another Responder, and a retuned agent.
    const route = { kind: 'human', audience: ['user:owner'] };
    await f.api.updateParams(await f.token(), task.id, { responder: route, 'agent:do': { model: 'retuned' } });
    expect(f.updates.map((update) => Object.keys(update.patch).sort())).toEqual([['agent:do', 'responder']]);
    await organizationDefaults(f, { multiPr: false, responder: { kind: 'human', audience: ['@creator', 'user:owner'] } });
    const replaced = await replacementRun(f, task.id);
    expect(replaced.responder).toEqual(route);
    expect(replaced.agents.do).toMatchObject({ provider: 'mock', model: 'retuned' });
    expect(replaced.project.multiPr).toBe(true);
    // An own value set on the task itself wins over what it started with.
    (await f.store.patchTaskParams(task.id, { multiPr: false }));
    expect((await replacementRun(f, task.id)).project.multiPr).toBe(false);
  });
});
