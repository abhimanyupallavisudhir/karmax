import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@temporalio/activity';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { landingAuthorityOf, remotePolicyOf } from '../src/domain/types.js';

// "Allow several branches per task" (multiPr) had two homes until 2026-12-07:
// Task defaults and new tasks used the project's shared settings row, sub-tasks
// used a copy in the project's config, and `PATCH /api/projects/:id {config:
// {multiPr}}` changed only that copy. The CEO turned it on through the API on
// 2026-12-02; the owner, looking at Task defaults, could not see that it had
// done anything (task #1318). Now the row is its one home, whichever way it
// is written, and every task, sub-tasks included, gets what Task defaults show.

let nextPort = 49_900;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const store = (await Store.create(':memory:', { hosted: true }));
  const tokens = new TokenAuthority();
  const authorization = (await AuthorizationService.create(store));
  const org = (await store.createOrganization({ name: 'Workspace', ownerUserId: 'owner' }));
  const project = (await store.createProject('Several', {}, org.id));
  const starts: any[] = [];
  const client = { workflow: { start: async (...args: any[]) => { starts.push(args); return { workflowId: args[1]?.workflowId }; } } } as any;
  const worlds = new WorldRegistry();
  const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test' });
  const gateway = (await Gateway.create({ store, tokens, authorization, api, client, worlds,
    taskQueue: 'test', staticDir: 'web', bus: new KarmaxBus(), contributions: new ContributionRegistry(),
    overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'several branches setting test' },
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
  /** The value the project's Task defaults card shows (own, else inherited). */
  const card = async (key = 'multiPr') => {
    const defaults = (await call('GET', `/api/defaults/${project.id}/software-dev`)).body;
    return defaults.project.own[key] ?? defaults.project.inherited[key];
  };
  /** The value a new top-level task gets. */
  const newTask = async (key = 'multiPr') => {
    const token = (await tokens.mintPrincipal('user:editor', ['*'], project.id)).token;
    starts.length = 0;
    await api.createTask(token, { projectId: project.id, workflow: 'software-dev', params: { prompt: 'work', repos: [] } });
    return starts.at(-1)?.[1]?.args?.[0]?.project?.[key];
  };
  /** The value a sub-task gets (core.prepareChildTask, as software-dev's create_sub_task). */
  const subTask = async (params?: Record<string, unknown>, key = 'multiPr') => {
    const parent = await store.createTask({ projectId: project.id, title: 'Parent', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'parent' } });
    vi.spyOn(Context, 'current').mockImplementation(() => ({
      info: { attempt: 1, activityId: 'prepare', workflowExecution: { workflowId: parent.id, runId: 'run' } },
      cancellationSignal: new AbortController().signal, heartbeat: () => {},
    }) as any);
    const core = makeCoreActivities({ store, worlds, adapters: new Map(), profiles: new ProfileResolver(store, 'mock') });
    const child = await core.prepareChildTask({ parentTaskId: parent.id, projectId: project.id, title: 'Child', prompt: 'child',
      base: 'parent-branch', target: 'parent-branch', project: {}, profiles: {}, parentBranch: 'parent-branch',
      ...(params ? { params: params as any } : {}) });
    return (child.project as Record<string, unknown>)[key];
  };
  const storedConfig = async () => ((await store.getProject(project.id))!.config as Record<string, unknown>);
  return { store, org, project, call, card, newTask, subTask, storedConfig, tokens, api, starts };
}

describe('Allow several branches per task has one source of truth', () => {
  it('a project config PATCH changes what Task defaults show and what every task gets', async () => {
    const f = await setup();
    // Nothing saved anywhere: the field default, for everyone (sub-tasks were off).
    expect(await f.card()).toBe(true);
    expect(await f.newTask()).toBe(true);
    expect(await f.subTask()).toBe(true);

    const off = await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { multiPr: false } });
    expect(off.status).toBe(200);
    expect(off.body.config.multiPr).toBe(false);
    expect((await f.call('GET', `/api/projects/${f.project.id}`)).body.config.multiPr).toBe(false);
    expect((await f.call('GET', `/api/settings/project/${f.project.id}/__common__`)).body).toEqual({ multiPr: false });
    expect(await f.card()).toBe(false);
    expect(await f.newTask()).toBe(false);
    expect(await f.subTask()).toBe(false);
    expect('multiPr' in (await f.storedConfig())).toBe(false);

    // null: back to what the project inherits, as Task defaults' reset does.
    await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { multiPr: null } });
    expect((await f.call('GET', `/api/projects/${f.project.id}`)).body.config).not.toHaveProperty('multiPr');
    expect(await f.card()).toBe(true);
    expect(await f.subTask()).toBe(true);
  });

  it('a Task defaults save is what the project API reads back, keeping the row’s other fields', async () => {
    const f = await setup();
    await f.call('PUT', `/api/settings/project/${f.project.id}/__common__`, { values: { otherAttempts: 'cancel', multiPr: false } });
    expect((await f.call('GET', `/api/projects/${f.project.id}`)).body.config.multiPr).toBe(false);
    expect((await f.call('GET', '/api/projects')).body.find((p: any) => p.id === f.project.id).config.multiPr).toBe(false);
    expect((await f.call('GET', `/api/organizations/${f.org.id}/projects`)).body.find((p: any) => p.id === f.project.id).config.multiPr).toBe(false);
    expect(await f.subTask()).toBe(false);

    // The old read-modify-write of the whole config keeps the row's other fields.
    const read = (await f.call('GET', `/api/projects/${f.project.id}`)).body;
    await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { ...read.config, multiPr: true } });
    expect((await f.call('GET', `/api/settings/project/${f.project.id}/__common__`)).body).toEqual({ otherAttempts: 'cancel', multiPr: true });
    expect(await f.card()).toBe(true);
    expect(await f.newTask()).toBe(true);
  });

  it('a project inherits its organization’s Task defaults through either path, sub-tasks too', async () => {
    const f = await setup();
    await f.call('PUT', `/api/organizations/${f.org.id}/settings/__common__`, { values: { multiPr: false } });
    expect(await f.card()).toBe(false);
    expect(await f.newTask()).toBe(false);
    expect(await f.subTask()).toBe(false);
    // Inherited is not the project's own: the project API says nothing.
    expect((await f.call('GET', `/api/projects/${f.project.id}`)).body.config).not.toHaveProperty('multiPr');
    // The project's own value wins over its organization's; a sub-task's own over both.
    await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { multiPr: true } });
    expect(await f.card()).toBe(true);
    expect(await f.subTask()).toBe(true);
    expect(await f.subTask({ multiPr: false })).toBe(false);
  });

  it('the software-dev settings row and project creation write the same row, never the config', async () => {
    const f = await setup();
    await f.call('PUT', `/api/settings/project/${f.project.id}/software-dev`, { values: { multiPr: false } });
    expect('multiPr' in (await f.storedConfig())).toBe(false);
    expect((await f.call('GET', `/api/projects/${f.project.id}`)).body.config.multiPr).toBe(false);
    expect(await f.subTask()).toBe(false);

    const created = await f.call('POST', `/api/organizations/${f.org.id}/projects`, { name: 'Created off', config: { multiPr: false } });
    expect(created.status).toBe(200);
    expect(created.body.config.multiPr).toBe(false);
    expect((await f.store.getSettings(created.body.id, '__common__'))).toEqual({ multiPr: false });
    expect('multiPr' in (await f.store.getProject(created.body.id))!.config).toBe(false);
  });

  it('refuses a value that is not true, false or null, and changes nothing', async () => {
    const f = await setup();
    const refused = await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { multiPr: 'yes', copyGlobs: ['*.csv'] } });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/multiPr must be true or false/);
    expect((await f.store.getSettings(f.project.id, '__common__'))).toBeUndefined();
    expect((await f.storedConfig()).copyGlobs).toBeUndefined();
  });
});

// remote and landingAuthority had the same two homes until task #1323 (wiki
// features/project-settings-home): sub-tasks and some landing steps read the
// config copy, which `PATCH /api/projects/:id {config}` wrote and Task defaults
// never showed.
describe('Remote policy and landing authority have one source of truth', () => {
  /** What each reader gets, through each reader's own default. */
  const everyone = async (f: Awaited<ReturnType<typeof setup>>) => {
    const remote = (value: unknown) => remotePolicyOf({ remote: value as any });
    const landing = (value: unknown) => landingAuthorityOf({ landingAuthority: value as any });
    return {
      card: [remote(await f.card('remote')), landing(await f.card('landingAuthority'))],
      newTask: [remote(await f.newTask('remote')), landing(await f.newTask('landingAuthority'))],
      subTask: [remote(await f.subTask(undefined, 'remote')), landing(await f.subTask(undefined, 'landingAuthority'))],
      landing: landingAuthorityOf(await f.store.effectiveProjectConfig(f.project.id)),
    };
  };

  it('a project config PATCH changes what Task defaults show and what every task and landing step gets', async () => {
    const f = await setup();
    expect(await everyone(f)).toEqual({ card: ['none', 'auto'], newTask: ['none', 'auto'], subTask: ['none', 'auto'], landing: 'auto' });

    const patched = await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { remote: 'push', landingAuthority: 'external' } });
    expect(patched.status).toBe(200);
    expect(patched.body.config).toMatchObject({ remote: 'push', landingAuthority: 'external' });
    expect((await f.call('GET', `/api/projects/${f.project.id}`)).body.config).toMatchObject({ remote: 'push', landingAuthority: 'external' });
    expect((await f.call('GET', `/api/settings/project/${f.project.id}/__common__`)).body).toEqual({ remote: 'push', landingAuthority: 'external' });
    expect(await everyone(f)).toEqual({ card: ['push', 'external'], newTask: ['push', 'external'], subTask: ['push', 'external'], landing: 'external' });
    const stored = await f.storedConfig();
    expect('remote' in stored || 'landingAuthority' in stored).toBe(false);

    // null: back to what the project inherits, as Task defaults' reset does.
    await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { remote: null, landingAuthority: null } });
    expect((await f.call('GET', `/api/projects/${f.project.id}`)).body.config).not.toHaveProperty('landingAuthority');
    expect(await everyone(f)).toEqual({ card: ['none', 'auto'], newTask: ['none', 'auto'], subTask: ['none', 'auto'], landing: 'auto' });
  });

  it('a Task defaults save is what the project API reads back, and every task and landing step gets', async () => {
    const f = await setup();
    await f.call('PUT', `/api/settings/project/${f.project.id}/__common__`, { values: { otherAttempts: 'cancel', remote: 'pr', landingAuthority: 'karmax' } });
    expect((await f.call('GET', `/api/projects/${f.project.id}`)).body.config).toMatchObject({ remote: 'pr', landingAuthority: 'karmax' });
    expect((await f.call('GET', `/api/organizations/${f.org.id}/projects`)).body.find((p: any) => p.id === f.project.id).config)
      .toMatchObject({ remote: 'pr', landingAuthority: 'karmax' });
    expect(await everyone(f)).toEqual({ card: ['pr', 'karmax'], newTask: ['pr', 'karmax'], subTask: ['pr', 'karmax'], landing: 'karmax' });

    // The old read-modify-write of the whole config keeps the row's other fields.
    const read = (await f.call('GET', `/api/projects/${f.project.id}`)).body;
    await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { ...read.config, landingAuthority: 'auto' } });
    expect((await f.call('GET', `/api/settings/project/${f.project.id}/__common__`)).body).toEqual({ otherAttempts: 'cancel', remote: 'pr', landingAuthority: 'auto' });

    // The software-dev row's write routes there too, never into the config.
    await f.call('PUT', `/api/settings/project/${f.project.id}/software-dev`, { values: { landingAuthority: 'external' } });
    const stored = await f.storedConfig();
    expect('remote' in stored || 'landingAuthority' in stored).toBe(false);
    expect(await everyone(f)).toMatchObject({ card: ['pr', 'external'], subTask: ['pr', 'external'], landing: 'external' });
  });

  it('a project inherits its organization’s, through every reader', async () => {
    const f = await setup();
    await f.call('PUT', `/api/organizations/${f.org.id}/settings/__common__`, { values: { remote: 'push', landingAuthority: 'external' } });
    expect(await everyone(f)).toEqual({ card: ['push', 'external'], newTask: ['push', 'external'], subTask: ['push', 'external'], landing: 'external' });
    expect((await f.call('GET', `/api/projects/${f.project.id}`)).body.config).not.toHaveProperty('landingAuthority');
    await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { landingAuthority: 'auto' } });
    expect(await everyone(f)).toEqual({ card: ['push', 'auto'], newTask: ['push', 'auto'], subTask: ['push', 'auto'], landing: 'auto' });
  });

  it('refuses a value it does not know, and changes nothing', async () => {
    const f = await setup();
    const refused = await f.call('PATCH', `/api/projects/${f.project.id}`, { config: { landingAuthority: 'anyone', copyGlobs: ['*.csv'] } });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/landingAuthority must be auto, external, karmax/);
    expect((await f.store.getSettings(f.project.id, '__common__'))).toBeUndefined();
    expect((await f.storedConfig()).copyGlobs).toBeUndefined();
  });
});
