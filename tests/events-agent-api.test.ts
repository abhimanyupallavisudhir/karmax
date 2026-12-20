import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import { turnPlatformRequest } from '../src/agent/platform-request.js';
import { DEFAULT_AUTHORIZATION_PROFILES } from '../src/platform/authorization.js';
import { STORE_TASKS } from '../src/domain/task-store.js';
import { hasTemplate, type TriggerContext } from '../src/domain/project-events.js';
import { normalizeTriggers, runTitleOf, type TaskTrigger } from '../src/domain/triggers.js';

/**
 * Everything the console does with events, an agent does with its task token
 * through the same API (project principle 2): webhooks, events, and triggers.
 */
describe('events through an agent\'s task token', () => {
  let dir: string, store: Store, tokens: TokenAuthority, api: KarmaxApi, base: string, close: () => Promise<void>, projectId: string;
  const caps = (level: string) => DEFAULT_AUTHORIZATION_PROFILES.find((profile) => profile.id === level)!.capabilities;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'events-agent-'));
    store = await Store.create(':memory:');
    tokens = new TokenAuthority(store);
    const worlds = new WorldRegistry();
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const client = { workflow: { getHandle: () => ({ query: async () => [] }), start: async () => ({}) } } as any;
    api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir, broker });
    projectId = (await store.createProject('Agents')).id;
    const gateway = await Gateway.create({ store, tokens, worlds, client, api, broker, bus: new KarmaxBus(),
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: dir,
      agentInfo: { provider: 'mock', reason: 'agent api test' } });
    const running = await gateway.listen(await findFreePortFrom(49080));
    base = running.url;
    close = running.close;
  });
  afterAll(async () => { await close?.(); await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  /** An agent's tools, signed in as a task of `level` authority scoped to the project. */
  const agent = async (level: string) => {
    const task = await store.createTask({ projectId, title: 'Agent', workflow: 'software-dev', workflowVersion: '1.28.0', params: { prompt: 'p' } });
    const { token } = await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId,
      ceiling: caps(level), grantorCaps: caps(level) });
    const previous = process.env.KARMAX_GATEWAY_URL;
    process.env.KARMAX_GATEWAY_URL = base;
    // The same client a turn's tools use, signed in with the task's token.
    const tools = platformToolHandlers({} as any, { platformRequest: (method: string, p: string, body?: unknown) =>
      turnPlatformRequest({ token, method, path: p, body }) } as any);
    const call = (name: string, args: Record<string, unknown>) => (tools as any)[name](args) as Promise<string>;
    return { task, token, call, request: (method: string, p: string, body?: unknown) => call('platform_request', { method, path: p, ...(body ? { body } : {}) }),
      restore: () => { process.env.KARMAX_GATEWAY_URL = previous; } };
  };
  const json = (text: string) => JSON.parse(text);

  // wiki features/events-and-automations § Keys: whoever understands the cause corrects the grouping.
  it('lets a run of a series correct which task holds a key, and nobody else without task:edit on the series', async () => {
    const run = await agent('developer');
    const outsider = await agent('developer');
    try {
      const series = await store.createTask({ projectId, title: 'Fix: {{summary}}', workflow: 'software-dev', workflowVersion: '1.28.0',
        params: { prompt: 'p', repeatable: true, triggers: [{ kind: 'event', type: 'app.error', recurring: true, concurrency: { key: '{{$key}}', mode: 'continue' } }] } as any });
      await store.updateTaskParams(run.task.id, { ...run.task.params, runOf: series.id } as any);
      const other = await store.createTask({ projectId, title: 'Fix: the other symptom', workflow: 'software-dev', workflowVersion: '1.28.0', params: { prompt: 'p', runOf: series.id } as any });
      await store.saveKeyedRun({ seriesId: series.id, key: 'ssh-handshake', projectId, organizationId: 'org_personal', taskId: other.id, state: 'run', seen: 3 });
      const keys = `/api/tasks/${series.id}/keys`;
      expect(json(await run.request('GET', keys)).keys).toMatchObject([{ key: 'ssh-handshake', taskId: other.id, seen: 3, task: { title: 'Fix: the other symptom', status: 'active' } }]);
      // Merge: the same cause as its own, so it takes the key; later events of it reach this run.
      expect(json(await run.request('PUT', keys, { key: 'ssh-handshake', taskId: run.task.id })).key)
        .toMatchObject({ key: 'ssh-handshake', taskId: run.task.id, seen: 3, reason: `moved from ${other.id}` });
      expect(await store.keyedRunsOfTask(run.task.id)).toHaveLength(1);
      // Split: free it again, so its next event starts a task of its own.
      expect(json(await run.request('DELETE', `${keys}?key=ssh-handshake`))).toEqual({ released: true });
      expect(await store.listKeyedRuns(series.id)).toEqual([]);
      // An agent of the project that is no run of the series may look, not change.
      expect(json(await outsider.request('GET', keys)).keys).toEqual([]);
      const refused = await outsider.request('PUT', keys, { key: 'ssh-handshake', taskId: outsider.task.id }).catch((error: Error) => error.message);
      expect(String(refused)).toMatch(/missing capability|denied|not allowed/);
      expect(await store.listKeyedRuns(series.id)).toEqual([]);
      // A key cannot go to a task of another project.
      const elsewhere = await store.createTask({ projectId: (await store.createProject('Elsewhere')).id, title: 'x', workflow: 'software-dev', workflowVersion: '1.28.0', params: { prompt: 'p' } });
      expect(String(await run.request('PUT', keys, { key: 'k', taskId: elsewhere.id }).catch((error: Error) => error.message))).toMatch(/no task/);
    } finally { run.restore(); outsider.restore(); }
  });

  it('a maintainer agent manages webhooks, reads what events did, and arms an event trigger', async () => {
    const a = await agent('maintainer');
    try {
      const created = json(await a.request('POST', `/api/projects/${projectId}/webhooks`, { name: 'Sentry', type: 'sentry.alert' }));
      expect(created).toMatchObject({ hook: { name: 'Sentry', type: 'sentry.alert' }, secret: expect.stringMatching(/^tvh_/) });
      const hookId = created.hook.id;
      expect(json(await a.request('PATCH', `/api/webhooks/${hookId}`, { name: 'Sentry prod' }))).toMatchObject({ name: 'Sentry prod' });
      const rotated = json(await a.request('POST', `/api/webhooks/${hookId}/rotate`));
      expect(rotated.secret).not.toBe(created.secret);
      const delivered = await fetch(`${base}/api/hooks/${hookId}`, { method: 'POST', headers: { authorization: `Bearer ${rotated.secret}` }, body: '{"level":"error"}' });
      expect(delivered.status).toBe(202);

      const emitted = json(await a.call('emit_event', { project_id: projectId, type: 'orders.created', key: 'o-1', payload: { id: 1 } }));
      expect(emitted.event).toMatchObject({ source: `task:${a.task.id}`, origin: 'task' });
      const events = json(await a.request('GET', `/api/projects/${projectId}/events`));
      expect(events.map((e: any) => e.type).sort()).toEqual(['orders.created', 'sentry.alert']);
      expect(json(await a.request('GET', `/api/project-events/${events[0].id}`))).toMatchObject({ id: events[0].id, claims: [] });

      const series = json(await a.call('create_task', { project_id: projectId, title: 'Fix {{title}}', prompt: 'Investigate.', draft: true,
        params: { repeatable: true, triggers: [{ kind: 'event', type: 'sentry.alert', where: { level: 'error' }, recurring: true }] } }));
      expect((await store.getTask(series.id))!.params.triggers).toMatchObject([{ type: 'sentry.alert', where: { level: 'error' } }]);
      // A draft may be unfinished; arming it is where a bad trigger is refused.
      const bad = await a.call('create_task', { project_id: projectId, title: 'Bad', prompt: 'x',
        params: { triggers: [{ kind: 'event', type: 'not a type' }] } }).catch((error: Error) => error.message);
      expect(String(bad)).toMatch(/invalid event type/);

      expect(json(await a.request('DELETE', `/api/webhooks/${hookId}`))).toEqual({ deleted: true });
      expect(json(await a.request('GET', `/api/projects/${projectId}/webhooks`)).webhooks).toEqual([]);
    } finally { a.restore(); }
  });

  it('a developer agent emits and reads events but cannot change the project\'s webhooks', async () => {
    const a = await agent('developer');
    try {
      expect(json(await a.call('emit_event', { project_id: projectId, type: 'feed.item', key: 'i-1' }))).toMatchObject({ duplicate: false });
      expect(json(await a.request('GET', `/api/projects/${projectId}/events?type=feed.*`))).toHaveLength(1);
      const refused = await a.request('POST', `/api/projects/${projectId}/webhooks`, { name: 'Nope' }).catch((error: Error) => error.message);
      expect(String(refused)).toMatch(/project:settings:write/);
    } finally { a.restore(); }
  });

  it('an agent runs and installs tasks from the task store, and deletes a series to offer it again', async () => {
    const dev = await agent('developer');
    const maintainer = await agent('maintainer');
    const storeOf = async () => json(await dev.request('GET', `/api/projects/${projectId}/task-store`)).tasks;
    try {
      const listed = await storeOf();
      expect(listed.map((t: any) => t.id)).toEqual(['ceo', 'project-wiki', 'repair-github-workflow', 'build-planned-issues', 'triage-issues',
        'update-dependencies', 'tag-tasks', 'fix-errors', 'chat-requests', 'renew-claude-login', 'avatar']);
      // Every one but the project's CEO (started on install: tests/project-ceo-store.test.ts) and its
      // Authorizer (saved, never run: tests/judge.test.ts) is an automation.
      expect(listed.filter((t: any) => !t.repeatable).map((t: any) => t.id)).toEqual(['ceo', 'avatar']);
      // Nothing from the store waits for a person at Review: what may change
      // code gets an agent Reviewer, the rest confirms itself.
      const reviewer = { layers: [{ kind: 'agent', maxRevisions: 3 }] }, auto = { layers: [] };
      expect(Object.fromEntries(listed.map((t: any) => [t.id, t.task.params.confirm]))).toEqual({ ceo: undefined, 'project-wiki': auto,
        'repair-github-workflow': reviewer, 'build-planned-issues': reviewer, 'triage-issues': auto, 'update-dependencies': reviewer,
        'tag-tasks': auto, 'fix-errors': reviewer, 'chat-requests': reviewer, 'renew-claude-login': auto, avatar: undefined });
      expect(Object.fromEntries(listed.map((t: any) => [t.id, t.missing]))).toEqual({ ceo: [], 'project-wiki': [], 'repair-github-workflow': ['github'],
        'build-planned-issues': ['github'], 'triage-issues': ['github'], 'update-dependencies': ['repository'], 'tag-tasks': [], 'fix-errors': ['repository'], 'chat-requests': ['chat'], 'renew-claude-login': [], avatar: [] });
      expect(listed.find((t: any) => t.id === 'project-wiki')).toMatchObject({ name: 'Maintain the project’s Memory', runOnInstall: true });

      // The wiki keeps itself current: installing it writes the wiki now, then weekly.
      const runsOf = async (seriesId: string) => (await store.listTasks(projectId)).filter((task) => task.params?.runOf === seriesId);
      const wiki = json(await dev.request('POST', `/api/projects/${projectId}/task-store/project-wiki`));
      const wikiSeries = (await store.getTask(wiki.id))!;
      expect(wikiSeries).toMatchObject({ title: 'Maintain the project’s Memory', workflow: 'software-dev', params: { template: 'project-wiki', repeatable: true,
        triggerState: 'armed', triggers: [{ kind: 'schedule', cron: '0 6 * * 1', recurring: true }] } });
      const [first, ...more] = await runsOf(wiki.id);
      expect(more).toEqual([]);
      expect(first).toMatchObject({ title: 'Maintain the project’s Memory', params: { template: 'project-wiki', runOf: wiki.id } });
      expect(String(first!.params.prompt)).toContain('Migrate AGENTS.md, CLAUDE.md');
      expect(String(first!.params.prompt)).toMatch(/Otherwise keep it current/);
      expect(String(first!.params.prompt)).toContain('"default" label');
      expect(String(first!.params.prompt)).not.toContain('Queue');
      // Installed is the series, not its runs; saving it again starts nothing.
      expect((await storeOf()).find((t: any) => t.id === 'project-wiki').installed).toEqual([wiki.id]);
      json(await dev.request('PATCH', `/api/tasks/${wiki.id}/params`, { replace: true, keepArmed: true,
        params: { ...wikiSeries.params, prompt: 'Keep the API pages current.' } }));
      expect(await runsOf(wiki.id)).toHaveLength(1);
      for (const run of await runsOf(wiki.id)) await store.deleteTask(run.id);
      expect(json(await dev.request('DELETE', `/api/tasks/${wiki.id}`))).toEqual({ ok: true });

      // A repeatable one installs as often as asked; deleting its series takes it back.
      const installed = json(await dev.request('POST', `/api/projects/${projectId}/task-store/build-planned-issues`));
      const series = (await store.getTask(installed.id))!;
      expect(series).toMatchObject({ title: 'Build planned issues', params: { repeatable: true, template: 'build-planned-issues',
        triggerState: 'armed', triggers: [{ kind: 'event', type: 'github.issues.labeled', where: { 'label.name': 'planned' }, title: '#{{issue.number}} {{issue.title}}' }] } });
      expect(String(series.params.prompt)).toMatch(/comments on it reach you as messages/);
      const twice = json(await dev.request('POST', `/api/projects/${projectId}/task-store/build-planned-issues`));
      expect((await storeOf()).find((t: any) => t.id === 'build-planned-issues').installed.sort()).toEqual([installed.id, twice.id].sort());
      expect(json(await dev.request('DELETE', `/api/tasks/${twice.id}`))).toEqual({ ok: true });
      expect(json(await dev.request('DELETE', `/api/tasks/${installed.id}`))).toEqual({ ok: true });
      expect(await store.getTask(installed.id)).toBeFalsy();
      expect((await storeOf()).find((t: any) => t.id === 'build-planned-issues').installed).toEqual([]);
      const reinstalled = json(await dev.request('POST', `/api/projects/${projectId}/task-store/build-planned-issues`));

      expect((await storeOf()).find((t: any) => t.id === 'build-planned-issues').installed).toEqual([reinstalled.id]);
      // The store holds the platform's tasks only: nobody publishes into everyone's store.
      const published = await maintainer.request('POST', '/api/organizations/org_personal/task-store', { taskId: reinstalled.id, name: 'Ours' })
        .catch((error: Error) => error.message);
      expect(String(published)).toMatch(/not found|missing capability/);
      expect(await storeOf()).toHaveLength(11);
    } finally { dev.restore(); maintainer.restore(); }
  });

  it('an agent installs the project’s Authorizer only with the authority it grants, and once', async () => {
    for (const level of ['developer', 'maintainer']) {
      const a = await agent(level);
      try {
        const refused = await a.request('POST', `/api/projects/${projectId}/task-store/avatar`).catch((error: Error) => error.message);
        expect(String(refused)).toMatch(/more authorization than you have/);
      } finally { a.restore(); }
    }
    expect(await store.listAvatars(projectId)).toEqual([]);
    const admin = await agent('superadmin');
    try {
      // Where it decides is the body's `scope` (organization | project), as the console sends it.
      expect(String(await admin.request('POST', `/api/projects/${projectId}/task-store/avatar`, { scope: 'everywhere' }).catch((error: Error) => error.message)))
        .toMatch(/scope must be organization or project/);
      const installed = json(await admin.request('POST', `/api/projects/${projectId}/task-store/avatar`, { scope: 'project' }));
      expect(installed.projectId).toBe(projectId);
      expect(installed.params).toMatchObject({ template: 'avatar', draft: true, judge: { approves: true } });
      expect(json(await admin.request('POST', `/api/projects/${projectId}/task-store/avatar`)).id).toBe(installed.id);
      expect(json(await admin.request('GET', `/api/projects/${projectId}/task-store`)).tasks.find((t: any) => t.id === 'avatar').installed).toEqual([installed.id]);
      // Installing names it the Authorizer in its scope's Task defaults (features/task-authorizer); deleting it takes it out again.
      expect((await store.getSettings(projectId, '__common__'))?.authorizer).toEqual([`avatar:${installed.id}`]);
      expect(json(await admin.request('DELETE', `/api/tasks/${installed.id}`))).toEqual({ ok: true });
      expect((await store.getSettings(projectId, '__common__'))?.authorizer).toBeUndefined();
    } finally { admin.restore(); }
  });

  it('updates dependencies weekly once the project has a repository, and tags tasks daily', async () => {
    const dev = await agent('developer');
    const maintainer = await agent('maintainer');
    const storeOf = async () => json(await dev.request('GET', `/api/projects/${projectId}/task-store`)).tasks;
    const entry = async (id: string) => (await storeOf()).find((t: any) => t.id === id);
    const created: string[] = [];
    try {
      // Any repository will do (tavya hosts some): it is what gets updated.
      expect((await entry('update-dependencies')).missing).toEqual(['repository']);
      const organizationId = (await store.getProject(projectId))!.organizationId ?? 'org_personal';
      const repository = await store.upsertRepository({ id: 'repo_deps1', organizationId, provider: 'tavya', owner: organizationId, name: 'app',
        sshUrl: 'tavya:repo_deps1/app.git', defaultBranch: 'main', private: true });
      await store.attachProjectRepository({ projectId, repositoryId: repository.id });
      expect((await entry('update-dependencies')).missing).toEqual([]);
      expect((await entry('build-planned-issues')).missing).toEqual(['github']);

      const deps = json(await dev.request('POST', `/api/projects/${projectId}/task-store/update-dependencies`));
      created.push(deps.id);
      const depsSeries = (await store.getTask(deps.id))!;
      expect(depsSeries).toMatchObject({ title: 'Update dependencies', params: { template: 'update-dependencies', repeatable: true,
        triggerState: 'armed', triggers: [{ kind: 'schedule', cron: '0 5 * * 2', recurring: true }] } });
      const depsPrompt = String(depsSeries.params.prompt);
      // One run at a time: a run whose pull request is still open goes first.
      expect(depsPrompt).toContain('store:update-dependencies is:run is:open');
      expect(depsPrompt).toMatch(/Security first/);
      expect(depsPrompt).toMatch(/upgraded elsewhere/);
      // A change to the code is reviewed, by an agent: nobody waits on it weekly.
      expect(depsSeries.params.confirm).toEqual({ layers: [{ kind: 'agent', maxRevisions: 3 }] });

      // It asks for a maintainer's authority (tagging other people's tasks is
      // task:edit), checked in authorization-summon.test.ts; its runs change
      // no repository, so nothing waits at Review.
      expect(await entry('tag-tasks')).toMatchObject({ missing: [], task: { authorization: { level: 'maintainer' } } });
      const tags = json(await maintainer.request('POST', `/api/projects/${projectId}/task-store/tag-tasks`));
      created.push(tags.id);
      const tagSeries = (await store.getTask(tags.id))!;
      expect(tagSeries).toMatchObject({ title: 'Tag tasks', params: { template: 'tag-tasks', repeatable: true, triggerState: 'armed',
        confirm: { layers: [] }, triggers: [{ kind: 'schedule', cron: '0 7 * * *', recurring: true }] } });
      expect(String(tagSeries.params.prompt)).toContain('is:untagged -is:draft');
      expect(String(tagSeries.params.prompt)).toMatch(/never remove one/);
      expect((await entry('tag-tasks')).installed).toEqual([tags.id]);
    } finally {
      for (const id of created) await store.deleteTask(id);
      dev.restore(); maintainer.restore();
    }
  });

  it('takes a store task as changed, by its endpoint or as an ordinary task, a series per install', async () => {
    const dev = await agent('developer');
    const storeOf = async () => json(await dev.request('GET', `/api/projects/${projectId}/task-store`)).tasks;
    const installedOf = async (id: string) => (await storeOf()).find((t: any) => t.id === id).installed;
    const created: string[] = [];
    for (const id of await installedOf('build-planned-issues')) await store.deleteTask(id);
    try {
      // The endpoint takes createTask's fields; params override the store's field by field.
      const triage = json(await dev.request('POST', `/api/projects/${projectId}/task-store/triage-issues`, {
        params: { prompt: 'Triage only bug reports.', triggers: [{ kind: 'schedule', cron: '0 6 * * 1', recurring: true }] } }));
      created.push(triage.id);
      expect((await store.getTask(triage.id))!).toMatchObject({ title: 'Triage GitHub issues', params: { template: 'triage-issues', repeatable: true,
        prompt: 'Triage only bug reports.', triggerState: 'armed', triggers: [{ kind: 'schedule', cron: '0 6 * * 1' }] } });
      const runsOf = async (seriesId: string) => (await store.listTasks(projectId)).filter((task) => task.params?.runOf === seriesId);
      expect(await runsOf(triage.id)).toEqual([]);

      // The wiki from the task form, kept as a draft first: running the draft
      // installs it, and installing it starts its first run.
      const wikiDraft = json(await dev.request('POST', `/api/projects/${projectId}/tasks`, { title: 'Maintain the project’s Memory', draft: true,
        params: { prompt: 'Keep it short.', repeatable: true, template: 'project-wiki', triggers: [{ kind: 'schedule', cron: '0 6 * * 1', recurring: true }] } }));
      created.push(wikiDraft.id);
      expect(await runsOf(wikiDraft.id)).toEqual([]);
      json(await dev.request('POST', `/api/tasks/${wikiDraft.id}/queue`, {}));
      const wikiRuns = await runsOf(wikiDraft.id);
      created.push(...wikiRuns.map((run) => run.id));
      expect(wikiRuns.map((run) => run.params.prompt)).toEqual(['Keep it short.']);
      expect(await installedOf('project-wiki')).toEqual([wikiDraft.id]);

      // The task form creates it as an ordinary task naming its store entry: a draft
      // is not taken yet; running it installs it; another (say, for another label)
      // is a series of its own.
      const form = (draft: boolean) => dev.request('POST', `/api/projects/${projectId}/tasks`, { title: '#{{issue.number}} {{issue.title}}', draft,
        params: { prompt: 'Build it small.', repeatable: true, template: 'build-planned-issues',
          triggers: [{ kind: 'event', type: 'github.issues.labeled', where: { 'label.name': 'ready' }, recurring: true }] } });
      const draft = json(await form(true));
      created.push(draft.id);
      expect(await installedOf('build-planned-issues')).toEqual([]);
      // Editing the draft keeps its store entry and its run title (the form sends its trigger back whole).
      const ready = { kind: 'event', type: 'github.issues.labeled', where: { 'label.name': 'ready' }, recurring: true, title: '#{{issue.number}} {{issue.title}}' };
      json(await dev.request('PATCH', `/api/tasks/${draft.id}/params`, { replace: true,
        params: { prompt: 'Build it smaller.', repeatable: true, triggers: [ready] } }));
      expect((await store.getTask(draft.id))!).toMatchObject({ title: 'Build planned issues',
        params: { template: 'build-planned-issues', prompt: 'Build it smaller.', triggers: [{ title: '#{{issue.number}} {{issue.title}}' }] } });
      const other = json(await form(true));
      created.push(other.id);
      json(await dev.request('POST', `/api/tasks/${draft.id}/queue`, {}));
      expect(await installedOf('build-planned-issues')).toEqual([draft.id]);
      json(await dev.request('POST', `/api/tasks/${other.id}/queue`, {}));
      const third = json(await form(false));
      created.push(third.id);
      expect((await installedOf('build-planned-issues')).sort()).toEqual([draft.id, other.id, third.id].sort());
      // The installed series edits like any other, still the store's.
      json(await dev.request('PATCH', `/api/tasks/${draft.id}/params`, { replace: true,
        params: { prompt: 'Build it.', repeatable: true, triggers: [ready] } }));
      expect((await store.getTask(draft.id))!).toMatchObject({ title: 'Build planned issues',
        params: { template: 'build-planned-issues', triggerState: 'armed', triggers: [{ title: '#{{issue.number}} {{issue.title}}' }] } });
      expect(await installedOf('build-planned-issues')).toContain(draft.id);
      // A title derived from the prompt still follows it.
      const plain = json(await dev.request('POST', `/api/projects/${projectId}/tasks`, { draft: true, params: { prompt: 'First words' } }));
      created.push(plain.id);
      json(await dev.request('PATCH', `/api/tasks/${plain.id}/params`, { replace: true, params: { prompt: 'Second words' } }));
      expect((await store.getTask(plain.id))!.title).toBe('Second words');
    } finally {
      for (const id of created) await store.deleteTask(id);
      dev.restore();
    }
  });

  // A title with `{{…}}` is how an event trigger titles each run it starts;
  // the series itself is listed by its name (task #1397: the list showed
  // `Fix: {{summary ?? "an error"}}`).
  it('lists a series installed from the store by its name, and titles each run from its event', async () => {
    const dev = await agent('developer');
    const created: string[] = [];
    const listed = async (q: string) => json(await dev.request('GET', `/api/projects/${projectId}/search?q=${encodeURIComponent(q)}`)).tasks as any[];
    const event = (payload: Record<string, unknown>): TriggerContext => ({ eventId: 'pev_1', source: 'test', type: 'x.y', key: 'k1',
      receivedAt: Date.now(), hops: 0, payload });
    const eventTrigger = (task: { params: Record<string, unknown> }) => (task.params.triggers as TaskTrigger[]).find((trigger) => trigger.kind === 'event')!;
    // Every store item whose runs are titled from their event, and what one event makes of it.
    const filled: Record<string, [Record<string, unknown>, string]> = {
      'repair-github-workflow': [{ workflow: 'CI' }, 'Repair GitHub workflow CI'],
      'build-planned-issues': [{ issue: { number: 7, title: 'Dark mode' } }, '#7 Dark mode'],
      'fix-errors': [{ summary: 'TypeError in checkout' }, 'Fix: TypeError in checkout'],
      'chat-requests': [{ text: 'Summarize the week' }, 'Summarize the week'],
      'renew-claude-login': [{ account: 'mats' }, 'Sign back in to Claude · mats'],
    };
    // No store item is titled by a template; those are their triggers' run titles.
    expect(STORE_TASKS.filter((entry) => hasTemplate(entry.task.title))).toEqual([]);
    const templated = STORE_TASKS.filter((entry) => normalizeTriggers(entry.task.params).some((trigger) => hasTemplate(runTitleOf(trigger))));
    expect(templated.map((entry) => entry.id).sort()).toEqual(Object.keys(filled).sort());
    // An organization-wide item is installed in the organization's CEO project.
    const organizationId = (await store.getProject(projectId))!.organizationId ?? 'org_personal';
    const { project: ceo } = await store.ensureOrganizationCoordinatorProject(organizationId);
    // Someone of the whole organization installs it there (an agent of one project may not), and lists it there.
    const { token: owner } = await tokens.mintPrincipal('user:test', ['*']);
    const asOwner = async (method: string, at: string) => { process.env.KARMAX_GATEWAY_URL = base; return await turnPlatformRequest({ token: owner, method, path: at }) as any; };
    try {
      for (const entry of templated) {
        const wide = entry.organizationWide === true;
        const at = `/api/projects/${projectId}/task-store/${entry.id}`;
        const installed = wide ? await asOwner('POST', at) : json(await dev.request('POST', at));
        created.push(installed.id);
        expect(installed.projectId).toBe(wide ? ceo.id : projectId);
        // The list reads the series by its store item's name, never a template.
        const query = `store:${entry.id} is:series`;
        const rows = wide ? (await asOwner('GET', `/api/projects/${ceo.id}/search?q=${encodeURIComponent(query)}`)).tasks as any[] : await listed(query);
        const row = rows.find((task) => task.id === installed.id);
        expect(row?.title).toBe(entry.name);
        expect(row?.title).not.toContain('{{');
        const series = (await store.getTask(installed.id))!;
        const [payload, title] = filled[entry.id]!;
        // Fired by its trigger, a run is titled from its event…
        const runner = wide ? owner : dev.token;
        const run = await api.spawnRun(runner, installed.id, event(payload), eventTrigger(series));
        created.push(run.id);
        expect(run.title).toBe(title);
        expect(run.params.triggers).toBeUndefined();
        // …and run by hand, with no event to fill it, as its series.
        const byHand = await api.spawnRun(runner, installed.id);
        created.push(byHand.id);
        expect(byHand.title).toBe(entry.name);
      }

      // The task form saves a series whole, its trigger with its run title.
      const [repair] = created;
      const saved = (await store.getTask(repair!))!;
      json(await dev.request('PATCH', `/api/tasks/${repair}/params`, { replace: true, keepArmed: true, params: { ...saved.params, prompt: 'Fix it.' } }));
      expect(eventTrigger((await store.getTask(repair!))!).title).toBe('Repair GitHub workflow {{workflow}}');
      // A title with placeholders, given through the API, is how its runs are titled from now on.
      json(await dev.request('PATCH', `/api/tasks/${repair}/title`, { title: 'Repair {{workflow}} on {{branch ?? "main"}}' }));
      let after = (await store.getTask(repair!))!;
      expect(after).toMatchObject({ title: 'Repair failed deploys', params: { prompt: 'Fix it.' } });
      expect(eventTrigger(after).title).toBe('Repair {{workflow}} on {{branch ?? "main"}}');
      // A plain one renames the series, not its runs.
      json(await dev.request('PATCH', `/api/tasks/${repair}/title`, { title: 'Repair deploys' }));
      after = (await store.getTask(repair!))!;
      expect(after).toMatchObject({ title: 'Repair deploys', titleManual: true });
      expect(eventTrigger(after).title).toBe('Repair {{workflow}} on {{branch ?? "main"}}');

      // A series of someone's own, given a template title, is named by its prompt.
      const own = json(await dev.request('POST', `/api/projects/${projectId}/tasks`, { title: 'Deploy {{ref}}',
        params: { prompt: 'Deploy the pushed commit', repeatable: true, triggers: [{ kind: 'event', type: 'git.pushed', recurring: true }] } }));
      created.push(own.id);
      const ownSeries = (await store.getTask(own.id))!;
      expect(ownSeries).toMatchObject({ title: 'Deploy the pushed commit', titleManual: false });
      expect(eventTrigger(ownSeries).title).toBe('Deploy {{ref}}');
      // A draft typed with one before it had an event trigger moves it there once it has one.
      const typed = json(await dev.request('POST', `/api/projects/${projectId}/tasks`, { title: 'Triage {{issue.title}}', draft: true,
        params: { prompt: 'Triage the issue' } }));
      created.push(typed.id);
      expect((await store.getTask(typed.id))!.title).toBe('Triage {{issue.title}}');
      json(await dev.request('PATCH', `/api/tasks/${typed.id}/params`, { replace: true, params: { prompt: 'Triage the issue', repeatable: true,
        triggers: [{ kind: 'event', type: 'github.issues.opened', recurring: true }] } }));
      const moved = (await store.getTask(typed.id))!;
      expect(moved).toMatchObject({ title: 'Triage the issue', titleManual: false });
      expect(eventTrigger(moved).title).toBe('Triage {{issue.title}}');
      // An ordinary task's braces are its words.
      const words = json(await dev.request('POST', `/api/projects/${projectId}/tasks`, { title: 'Support {{var}} in templates', draft: true, params: { prompt: 'p' } }));
      created.push(words.id);
      expect((await store.getTask(words.id))!.title).toBe('Support {{var}} in templates');
    } finally {
      for (const id of created) await store.deleteTask(id);
      dev.restore();
    }
  });

  it('a draft\'s title is the first words of its prompt as it is now, through every edit', async () => {
    const dev = await agent('developer');
    const created: string[] = [];
    const draft = async (body: Record<string, unknown>) => {
      const task = json(await dev.request('POST', `/api/projects/${projectId}/tasks`, { draft: true, ...body }));
      created.push(task.id);
      return task.id as string;
    };
    const edit = async (id: string, prompt: string) =>
      json(await dev.request('PATCH', `/api/tasks/${id}/params`, { replace: true, params: { prompt } }));
    const title = async (id: string) => (await store.getTask(id))!.title;
    try {
      // Typed, backspaced to nothing, then retyped: the title follows the new words.
      const typed = await draft({ params: { prompt: 'Fix the login' } });
      await edit(typed, 'Fix');
      expect(await title(typed)).toBe('Fix');
      await edit(typed, '');
      await edit(typed, 'Add dark mode');
      expect(await title(typed)).toBe('Add dark mode');
      await edit(typed, '   ');
      await edit(typed, 'Ship it');
      expect(await title(typed)).toBe('Ship it');

      // The first words, not a blank first line or its indentation.
      const spaced = await draft({ params: { prompt: '\n\n   Tidy   the list  \nthen more' } });
      expect(await title(spaced)).toBe('Tidy the list');
      await edit(spaced, '\nRename it');
      expect(await title(spaced)).toBe('Rename it');
      // A long first line ends at a word, not in the middle of one.
      await edit(spaced, 'Task titles in the task list etc. should reflect the first words of the current task contents');
      expect(await title(spaced)).toBe('Task titles in the task list etc. should reflect the first words of the current…');

      // A title given at creation is the task's own and stays through the same edits.
      const named = await draft({ title: 'Weekly report', params: { prompt: 'Summarize the week' } });
      await edit(named, '');
      await edit(named, 'Summarize the month');
      expect(await title(named)).toBe('Weekly report');

      // A draft titled by the earlier rule (its raw first line) still follows its prompt.
      const legacy = await draft({ params: { prompt: '  Old style\nbody' } });
      await store.setTaskTitle(legacy, '  Old style');
      await edit(legacy, 'New style');
      expect(await title(legacy)).toBe('New style');
    } finally {
      for (const id of created) await store.deleteTask(id);
      dev.restore();
    }
  });

  it('deletes what never started a workflow of its own, and nothing that did', async () => {
    const a = await agent('developer');
    try {
      const armed = json(await a.call('create_task', { project_id: projectId, title: 'On alert', prompt: 'Look.',
        params: { triggers: [{ kind: 'event', type: 'pager.alert' }] } }));
      expect((await store.getTask(armed.id))!.params.triggerState).toBe('armed');
      expect(json(await a.request('DELETE', `/api/tasks/${armed.id}`))).toEqual({ ok: true });
      expect(await store.getTask(armed.id)).toBeFalsy();

      const started = json(await a.call('create_task', { project_id: projectId, title: 'Now', prompt: 'Go.' }));
      const refused = await a.request('DELETE', `/api/tasks/${started.id}`).catch((error: Error) => error.message);
      expect(String(refused)).toMatch(/cancel/);
      expect(await store.getTask(started.id)).toBeTruthy();
    } finally { a.restore(); }
  });

  it('an agent sets follow-up triggers on its own task, and removes them', async () => {
    const a = await agent('developer');
    try {
      const trigger = json(await a.call('add_follow_up_trigger', { task_id: a.task.id, trigger: { kind: 'event', type: 'deploy.*', where: { env: 'prod' } } }));
      expect(trigger).toMatchObject({ kind: 'event', type: 'deploy.*', where: { env: 'prod' }, id: expect.stringMatching(/^fol_/) });
      const bad = await a.call('add_follow_up_trigger', { task_id: a.task.id, trigger: {} }).catch((error: Error) => error.message);
      expect(String(bad)).toMatch(/needs a `kind`/);
      json(await a.call('add_follow_up_trigger', { task_id: a.task.id, trigger: { kind: 'schedule', cron: '0 9 * * *' } }));
      expect(json(await a.request('GET', `/api/tasks/${a.task.id}/follow-up-triggers`)).triggers).toHaveLength(2);
      expect(json(await a.call('remove_follow_up_trigger', { task_id: a.task.id, trigger_id: trigger.id }))).toEqual({ removed: trigger.id });
      expect((await store.getTask(a.task.id))!.params.followUpTriggers).toMatchObject([{ kind: 'schedule', cron: '0 9 * * *' }]);
      // Another project's task is out of this token's reach.
      const elsewhere = await store.createTask({ projectId: (await store.createProject('Other')).id, title: 'X', workflow: 'software-dev',
        workflowVersion: '1.28.0', params: { prompt: 'p' } });
      const refused = await a.call('add_follow_up_trigger', { task_id: elsewhere.id, trigger: { kind: 'event', type: 'x.y' } }).catch((error: Error) => error.message);
      expect(String(refused)).toMatch(/403|not allowed|missing|forbidden|scope/i);
    } finally { a.restore(); }
  });
});
