import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { KarmaxApi, CapabilityError, NotFoundError, ValidationError } from '../src/platform/api.js';
import { ConflictError } from '../src/platform/errors.js';
import { SIG_PRIORITIZE, SIG_REORDER } from '../src/coordinators/names.js';
import { WorkflowNotFoundError } from '@temporalio/client';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';

/**
 * Service-layer authorization scope, exercised directly against KarmaxApi (no
 * Temporal, no gateway).
 *
 * The class of bug covered here: a `require(token, tool)` call that omits the
 * `{ projectId, taskId }` scope. `TokenAuthority.check` can only enforce a
 * token's project/organization scope when it is GIVEN one to compare against —
 * with no scope the tenant guard is inert and a capability the caller legitimately
 * holds inside its own project silently applies to every project of every
 * organization on the installation.
 */
describe('KarmaxApi cross-project / cross-tenant scope', () => {
  let store: Store;
  let tokens: TokenAuthority;
  let api: KarmaxApi;
  let contentDir: string;
  /** Two projects in two different organizations. */
  let mine: string;
  let theirs: string;
  /** A token scoped to `mine` carrying the full task capability set. */
  let token: string;

  beforeEach(async () => {
    store = (await Store.create(':memory:'));
    tokens = new TokenAuthority();
    contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-authz-'));
    const acme = (await store.createOrganization({ name: 'Acme', ownerUserId: 'a' }));
    const other = (await store.createOrganization({ name: 'Other', ownerUserId: 'b' }));
    mine = (await store.createProject('Mine', {}, acme.id)).id;
    theirs = (await store.createProject('Theirs', {}, other.id)).id;
    api = new KarmaxApi({ store, client: {} as any, taskQueue: 'karmax', tokens, contentDir, worlds: new WorldRegistry() });
    // `task:*` is exactly what the built-in `developer` profile carries.
    token = (await tokens.mintPrincipal('user:a', ['task:*', 'queue:read'], mine, 60_000, acme.id)).token;
  });
  afterEach(() => { fs.rmSync(contentDir, { recursive: true, force: true }); });

  const denied = async (fn: () => Promise<unknown>) => {
    await expect(fn()).rejects.toBeInstanceOf(CapabilityError);
  };

  /** The mechanism every case below depends on: an omitted scope is not a
   *  partial check, it is NO check. Pinning it here so the reason these
   *  `require` calls must pass `{ projectId }` cannot be lost. */
  it('passes a scoped token unconditionally when the check is given no scope', async () => {
    expect((await tokens.check(token, 'task:edit')).ok).toBe(true);
    expect((await tokens.check(token, 'task:edit', { projectId: theirs })).ok).toBe(false);
  });

  /**
   * `/api/tags/:id` and `/api/views/:id` carry no project in the path, so
   * `updateTag`/`deleteTag`/`updateView`/`reorderView`/`deleteView` used to call
   * `require` with NO scope at all — any `task:edit` token could rename or delete
   * another tenant's tag or saved view, and `describe_platform` advertises the
   * routes.
   */
  it('refuses to mutate another project’s tag through its bare id', async () => {
    const foreign = (await store.createTag({ projectId: theirs, name: 'security' }));
    const own = (await store.createTag({ projectId: mine, name: 'bug' }));

    await denied(() => api.updateTag(token, foreign.id, { name: 'pwned' }));
    await denied(() => api.deleteTag(token, foreign.id));
    await denied(() => api.createTag(token, { projectId: theirs, name: 'smuggled' }));

    expect((await store.getTag(foreign.id))?.name).toBe('security');
    expect((await store.listTags(theirs))).toHaveLength(1);
    // The same capability still works inside the token's own project.
    await expect(api.updateTag(token, own.id, { name: 'defect' })).resolves.toMatchObject({ name: 'defect' });
  });

  it('refuses to mutate another project’s saved view through its bare id', async () => {
    const foreign = (await store.createView({ projectId: theirs, name: 'Theirs', query: {} as any }));
    const own = (await store.createView({ projectId: mine, name: 'Mine', query: {} as any }));

    await denied(() => api.updateView(token, foreign.id, { name: 'pwned' }));
    await denied(() => api.reorderView(token, foreign.id, 0));
    await denied(() => api.deleteView(token, foreign.id));
    await denied(() => api.createView(token, { projectId: theirs, name: 'smuggled', query: {} as any }));
    await denied(() => api.listViews(token, theirs));

    expect((await store.getView(foreign.id))?.name).toBe('Theirs');
    await expect(api.updateView(token, own.id, { name: 'Renamed' })).resolves.toMatchObject({ name: 'Renamed' });
  });

  it('scopes the organization home’s views to the organization', async () => {
    const acme = (await store.getProject(mine))!.organizationId!;
    const other = (await store.getProject(theirs))!.organizationId!;
    const foreign = (await store.createView({ organizationId: other, name: 'Theirs', query: {} as any }));

    await denied(() => api.listOrganizationViews(token, other));
    await denied(() => api.createOrganizationView(token, { organizationId: other, name: 'smuggled', query: {} as any }));
    await denied(() => api.updateView(token, foreign.id, { name: 'pwned' }));
    await denied(() => api.deleteView(token, foreign.id));
    expect((await store.getView(foreign.id))?.name).toBe('Theirs');

    const own = await api.createOrganizationView(token, { organizationId: acme, name: 'Mine', query: {} as any });
    expect((await api.listOrganizationViews(token, acme)).map((v) => v.id)).toEqual([own.id]);
    await expect(api.updateView(token, own.id, { name: 'Renamed' })).resolves.toMatchObject({ name: 'Renamed' });
    await api.deleteView(token, own.id);
    expect((await store.getView(own.id))).toBeUndefined();
  });

  /** The task-shaped siblings that also omitted their scope. */
  it('refuses task lifecycle operations against another project’s task', async () => {
    const foreign = (await store.createTask({ projectId: theirs, title: 'Theirs', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x', triggers: [{ kind: 'schedule', cron: '0 3 * * *' }], triggerState: 'armed' } as any }));

    await denied(() => api.setTaskTags(token, foreign.id, []));
    await denied(() => api.cancelTrigger(token, foreign.id));
    await denied(() => api.updateArmedParams(token, foreign.id, { prompt: 'pwned' }));
    await denied(() => api.spawnRun(token, foreign.id));
    await denied(() => api.addAttempt(token, foreign.id));
    await denied(() => api.fireTriggeredTask(token, foreign.id, 'self'));

    // Nothing was mutated on the way to the refusal.
    expect((await store.getTask(foreign.id))?.params.prompt).toBe('x');
    expect((await store.getTask(foreign.id))?.params.triggerState).toBe('armed');
  });

  /**
   * `resumeFrom.taskId` makes the activity runtime load ANOTHER task's provider
   * session and splice its transcript into the new agent's messages. `createTask`
   * only ever checked `create_task` on the *new* task's project, so a token with
   * `task:create` in its own project could replay any conversation from any other
   * project or organization into an agent it controls.
   */
  it('authorizes agent resumeFrom against the SOURCE task’s project', async () => {
    const foreign = (await store.createTask({ projectId: theirs, title: 'Secret work', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'confidential' } as any }));
    const own = (await store.createTask({ projectId: mine, title: 'Mine', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x', draft: true } as any }));

    await denied(() => api.createTask(token, { projectId: mine, title: 'Exfiltrate', prompt: 'go',
      params: { 'agent:do': { resumeFrom: { taskId: foreign.id, role: 'do' } } } }));
    await denied(() => api.updateArmedParams(token, own.id,
      { prompt: 'go', 'agent:do': { resumeFrom: { taskId: foreign.id, role: 'do' } } }));

    // Nothing was created before the refusal.
    expect((await store.listTasks(mine)).map((t) => t.title)).toEqual(['Mine']);
    // A resume pointer at an unknown task is a 404, not a silent pass-through.
    await expect(api.createTask(token, { projectId: mine, title: 'Ghost', prompt: 'go',
      params: { 'agent:do': { resumeFrom: { taskId: 'task_missing' } } } })).rejects.toBeInstanceOf(NotFoundError);
  });

  /**
   * PL-2: `_`-prefixed params are platform metadata — the task's authorization,
   * its pinned GitHub account, its Temporal run, one-shot start flags. createTask
   * mints them itself; editing a draft or armed task must not let the caller
   * write them either, or a task:edit token could widen a task's grant or
   * substitute the account its PRs are opened as.
   */
  it('never takes platform metadata from an armed/draft params edit', async () => {
    const draft = (await store.createTask({ projectId: mine, title: 'Draft', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x', draft: true, _githubAccountId: 'owner-account' } as any }));
    const injected = { _authorization: { capabilities: ['*'], principal: 'user:root' }, _githubAccountId: 'attacker',
      _workflowRunId: 'run-elsewhere', _discardProgress: true };
    for (const replace of [false, true]) {
      (await api.updateArmedParams(token, draft.id, { prompt: 'edited', ...injected }, { replace, keepArmed: false }));
      const params = (await store.getTask(draft.id))!.params as Record<string, unknown>;
      expect(params.prompt).toBe('edited');
      expect(params._authorization).toBeUndefined();
      expect(params._workflowRunId).toBeUndefined();
      expect(params._discardProgress).toBeUndefined();
      // …and a full-form replace keeps the account the task was pinned to.
      expect(params._githubAccountId).toBe('owner-account');
    }
  });

  /**
   * RT-28: a task names its role profiles by id, and profile ids are scoped by
   * prefix — `organization:<org>::…`, `<project>::…`, or installation-wide.
   * Another tenant's profile (its prompt template, model, tool connections)
   * must be neither accepted by the API nor loaded by the resolver.
   */
  it('keeps task role profiles inside the task’s project and organization', async () => {
    const { ProfileResolver, organizationProfileId, projectProfileId } = await import('../src/agent/profiles.js');
    const acme = (await store.getProject(mine))!.organizationId!;
    const other = (await store.getProject(theirs))!.organizationId!;
    const profile = (id: string, promptTemplate: string) => store.upsertProfile({ id, name: 'Agent', role: 'do', provider: 'mock', promptTemplate });
    (await profile('do-default', 'installation default'));
    (await profile(organizationProfileId(other, 'do'), 'their confidential instructions'));
    (await profile(projectProfileId(theirs, 'do'), 'their project instructions'));
    (await profile(organizationProfileId(acme, 'do'), 'our instructions'));
    for (const foreign of [organizationProfileId(other, 'do'), projectProfileId(theirs, 'do')]) {
      await expect(api.createTask(token, { projectId: mine, title: 'Borrow', prompt: 'go', draft: true,
        profiles: { do: foreign } })).rejects.toThrow(/profile/i);
      const resolved = await new ProfileResolver(store, 'mock').resolve('do', { do: foreign }, undefined, mine);
      expect(resolved.promptTemplate).toBe('our instructions');
    }
    const draft = await api.createTask(token, { projectId: mine, title: 'Own', prompt: 'go', draft: true,
      profiles: { do: organizationProfileId(acme, 'do') } });
    await expect(api.updateArmedParams(token, draft.id, { profiles: { do: organizationProfileId(other, 'do') } }))
      .rejects.toThrow(/profile/i);
    expect((await new ProfileResolver(store, 'mock').resolve('do', { do: 'do-default' }, undefined, mine)).promptTemplate)
      .toBe('installation default');
  });

  /**
   * The host agent queue is a queue surface. It asked for `get_task` while the
   * gateway route (after the fix) asks for `queue:read`/`queue:write`, and
   * `setAgentCapacity` took no token and performed no check at all.
   */
  it('binds the agent queue to the queue capabilities and checks capacity writes', async () => {
    const queueless = (await tokens.mintPrincipal('user:c', ['task:*'], mine, 60_000)).token;
    await denied(() => api.agentQueueView(queueless));
    // `queue:read` alone is enough — it does not need task capabilities.
    const reader = (await tokens.mintPrincipal('user:d', ['queue:read'], mine, 60_000)).token;
    await expect(api.agentQueueView(reader)).resolves.toMatchObject({ capacity: 3 });

    await denied(() => api.setAgentCapacity(reader, 4));
  });

  it('uses the caller organization queue and entitlement capacity on hosted deployments', async () => {
    const hostedStore = (await Store.create(':memory:', { hosted: true }));
    const hostedTokens = new TokenAuthority();
    const ownOrg = (await hostedStore.createOrganization({ name: 'Hosted mine', ownerUserId: 'owner' }));
    const otherOrg = (await hostedStore.createOrganization({ name: 'Hosted other', ownerUserId: 'other' }));
    (await hostedStore.setOrganizationPlan(ownOrg.id, 'team'));
    const project = (await hostedStore.createProject('Hosted project', {}, ownOrg.id));
    const handles: string[] = [];
    const signals: string[] = [];
    const hostedApi = new KarmaxApi({
      store: hostedStore, tokens: hostedTokens, taskQueue: 'karmax', contentDir, worlds: new WorldRegistry(),
      client: { workflow: { getHandle: (workflowId: string) => {
        handles.push(workflowId);
        return {
          query: async () => ({ capacity: 10, queue: [], current: [] }),
          signal: async () => { signals.push(workflowId); },
        };
      } } } as any,
    });
    const hostedToken = (await hostedTokens.mintPrincipal('user:owner', ['queue:read', 'queue:write'],
      project.id, 60_000, ownOrg.id)).token;

    await expect(hostedApi.agentQueueView(hostedToken)).resolves.toMatchObject({ capacity: 10 });
    expect(handles).toEqual([`agent-queue:${ownOrg.id}`]);
    await expect(hostedApi.agentQueueView(hostedToken, otherOrg.id)).rejects.toBeInstanceOf(CapabilityError);
    await hostedApi.moveAgentQueueItem(hostedToken, 'turn-1');
    expect(signals).toEqual([`agent-queue:${ownOrg.id}`]);
  });

  /** Switched off is not denied: no grant changes it, so it is 409 feature_off,
   * never a 403 an agent answers by asking for a grant, nor a 500. */
  it('refuses installing a workflow where installation is off as feature_off', async () => {
    const admin = (await tokens.mintPrincipal('user:a', ['*'])).token;
    const off = { status: 409, code: 'feature_off' };
    await expect(api.installWorkflow(admin, { url: 'https://example.com/w.git' })).rejects.toMatchObject(off);
    const hostedApi = new KarmaxApi({ store, client: {} as any, taskQueue: 'karmax', tokens, contentDir, worlds: new WorldRegistry(), hosted: true });
    await expect(hostedApi.installWorkflow(admin, { url: 'https://example.com/w.git' })).rejects.toMatchObject(off);
  });

  /** A merge-queue domain spans projects; an unscoped read leaked their ids. */
  it('filters the merge queue to the token’s project when none is named', async () => {
    const ours = (await store.createTask({ projectId: mine, title: 'Ours', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } as any }));
    const foreign = (await store.createTask({ projectId: theirs, title: 'Theirs', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } as any }));
    const scoped = new KarmaxApi({
      store, tokens, taskQueue: 'karmax', contentDir, worlds: new WorldRegistry(),
      client: { workflow: { getHandle: () => ({ query: async () => ({ queue: [ours.id, foreign.id], current: foreign.id }) }) } } as any,
    });
    // No projectId argument: the token's own project is the default.
    await expect(scoped.queueView(token, 'domain')).resolves.toEqual({ queue: [ours.id] });
  });

  /** PL-3: a token scoped to several projects, or to a whole organization, has
   *  no single `projectId`; it used to receive the unfiltered queue. */
  it('filters the merge queue to what a multi-project or organization token may read', async () => {
    const acme = (await store.getProject(mine))!.organizationId!;
    const sibling = (await store.createProject('Sibling', {}, acme)).id;
    const excluded = (await store.createProject('Excluded', {}, acme)).id;
    const task = async (projectId: string) => (await store.createTask({ projectId, title: 'T', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x' } as any })).id;
    const [ours, siblings, excludedTask, foreign] = [await task(mine), await task(sibling), await task(excluded), await task(theirs)];
    const scoped = new KarmaxApi({
      store, tokens, taskQueue: 'karmax', contentDir, worlds: new WorldRegistry(),
      client: { workflow: { getHandle: () => ({ query: async () => ({
        queue: [ours, siblings, excludedTask, foreign, 'task_deleted'], current: foreign }) }) } } as any,
    });
    const multi = (await tokens.mint({ taskId: '*', profileId: 'user', principal: 'user:a', projectIds: [mine, sibling],
      organizationId: acme, ceiling: ['queue:read'], grantorCaps: ['queue:read'] })).token;
    await expect(scoped.queueView(multi, 'domain')).resolves.toEqual({ queue: [ours, siblings] });
    const organization = (await tokens.mintPrincipal('user:a', ['queue:read'], undefined, 60_000, acme)).token;
    await expect(scoped.queueView(organization, 'domain')).resolves.toEqual({ queue: [ours, siblings, excludedTask] });
    // Naming a project still narrows to it, and never widens past the token.
    await expect(scoped.queueView(multi, 'domain', sibling)).resolves.toEqual({ queue: [siblings] });
    await expect(scoped.queueView(multi, 'domain', excluded)).rejects.toBeInstanceOf(CapabilityError);
  });

  /**
   * Who is in a merge queue is the coordinator's fact, not the task view's.
   * The guard used to read only the view: first `state.mergeDomain` (just the
   * FIRST of a multi-repo task's slots), then `state.mergeDomains` — which a
   * GitHub fallback landing (software-dev >= 1.21) fills only with the slots it
   * already HOLDS. So every task WAITING behind the holder published `[]`, and
   * "Move to top" on it — from the console's queue panel or an agent's
   * reorder_queue — answered a 500 "task is not in that merge queue domain"
   * (tavya-error 74182cbb9ce13d59, 2026-12-15: DharmaArtha's #45 prioritizing
   * #148 at position 2 of 3 in `github:dharmaarthamaxxer-damx/secy:main`).
   * A wrong domain is the caller's mistake (409, naming where the task waits),
   * the domain can be left out, and a domain no coordinator answers for is
   * never started (PL-5: any task could otherwise create a coordinator for any
   * string).
   */
  describe('merge queue reorders follow the coordinator', () => {
    const domain = 'github:acme/app:main';
    function queuedApi(queues: Record<string, { queue: string[]; current?: string }>) {
      const signals: Array<{ domain: string; signal: string; arg: unknown }> = [];
      const started: string[] = [];
      const api = new KarmaxApi({
        store, tokens, taskQueue: 'karmax', contentDir, worlds: new WorldRegistry(),
        client: { workflow: {
          getHandle: (id: string) => ({
            query: async () => {
              const queue = queues[id.replace(/^merge-queue:/, '')];
              if (!queue) throw new WorkflowNotFoundError('no coordinator', id, undefined);
              return { domain: id.replace(/^merge-queue:/, ''), ...queue };
            },
            signal: async (signal: string, arg: unknown) => { signals.push({ domain: id.replace(/^merge-queue:/, ''), signal, arg }); },
          }),
          signalWithStart: async (_wf: unknown, o: any) => { started.push(o.args[0].domain); },
        } } as any,
      });
      return { api, signals, started };
    }
    const mergeTask = async (title: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const task = await store.createTask({ projectId: mine, title, workflow: 'software-dev', workflowVersion: '1.21.0', params: { prompt: 'x' } as any });
      await store.saveView(task.id, {
        taskId: task.id, title, workflow: 'software-dev', stage: 'merge', status: 'waiting',
        messages: [], transcripts: [], actions: [], updatedAt: 1, targetBranch: 'main', state, ...extra,
      } as any);
      return task.id;
    };
    const githubWorld = { id: 'w', kind: 'e2b', root: '/w', branch: 'b', base: 'main', target: 'main',
      repo: 'git@github.com:acme/app.git', repos: [{ name: 'app', repo: 'git@github.com:acme/app.git', root: '/w', branch: 'b', base: 'main', target: 'main', targetPinned: true }] };
    const participants = { 'acme/app#7': { key: 'acme/app#7', repo: 'app', slug: 'acme/app', number: 7, target: 'main', domain, owner: 'karmax', state: 'ready' } };

    it('prioritizes a task waiting behind a GitHub fallback holder, whose view lists no domain', async () => {
      const token = (await tokens.mintPrincipal('user:e', ['task:*', 'queue:write'], mine, 60_000)).token;
      const holder = await mergeTask('Holder', { mergeDomains: [domain] });
      const waiter = await mergeTask('Waiter', { mergeDomains: [] }, { world: githubWorld, landing: { participants } });
      const { api, signals, started } = queuedApi({ [domain]: { queue: ['task_other', waiter], current: holder } });

      await api.reorderQueue(token, domain, waiter);
      await api.moveQueueItem(token, domain, waiter);
      expect(signals).toEqual([
        { domain, signal: SIG_PRIORITIZE, arg: { taskId: waiter } },
        { domain, signal: SIG_REORDER, arg: { taskId: waiter, beforeTaskId: undefined } },
      ]);
      // Left out, the domain is the one queue the task waits in.
      await api.reorderQueue(token, undefined, waiter);
      expect(signals.at(-1)).toEqual({ domain, signal: SIG_PRIORITIZE, arg: { taskId: waiter } });
      // The holder already merges: nothing to move, and nothing wrong.
      await api.reorderQueue(token, domain, holder);
      expect(signals).toHaveLength(3);
      expect(started).toEqual([]);
      // An anchor in another project is a refusal (403), not a server fault.
      const foreign = (await store.createTask({ projectId: theirs, title: 'Foreign', workflow: 'software-dev', workflowVersion: '1.21.0', params: { prompt: 'x' } as any })).id;
      await expect(api.moveQueueItem(token, domain, waiter, foreign)).rejects.toBeInstanceOf(CapabilityError);
      expect(signals).toHaveLength(3);
    });

    it('answers a domain the task does not wait in with a 409 naming the one it does', async () => {
      const token = (await tokens.mintPrincipal('user:e', ['task:*', 'queue:write'], mine, 60_000)).token;
      const waiter = await mergeTask('Waiter', { mergeDomains: [] }, { world: githubWorld, landing: { participants } });
      const { api, signals, started } = queuedApi({ [domain]: { queue: [waiter] }, 'other:main': { queue: [] } });

      // The agent's guess on 2026-12-15: the slug without the provider prefix.
      const guessed = await api.reorderQueue(token, 'acme/app:main', waiter).catch((e) => e);
      expect(guessed).toBeInstanceOf(ConflictError);
      expect(guessed.status).toBe(409);
      expect(guessed.message).toContain(`"${domain}"`);
      await expect(api.moveQueueItem(token, 'other:main', waiter)).rejects.toBeInstanceOf(ConflictError);

      const never = await mergeTask('Never queued', {});
      const refused = await api.reorderQueue(token, domain, never).catch((e) => e);
      expect(refused).toBeInstanceOf(ConflictError);
      expect(refused.message).toMatch(/not waiting in any merge queue/);
      await expect(api.reorderQueue(token, undefined, never)).rejects.toBeInstanceOf(ConflictError);
      expect(signals).toEqual([]);
      expect(started).toEqual([]); // PL-5: no coordinator is ever created by a reorder
    });

    it('reorders a multi-repo task in each queue it waits in, and asks which when the domain is left out', async () => {
      const token = (await tokens.mintPrincipal('user:e', ['task:*', 'queue:write'], mine, 60_000)).token;
      const legacy = await mergeTask('Two repos', { mergeDomain: 'app:main' }, {
        world: { id: 'w', kind: 'worktree', root: '/w', branch: 'b', base: 'main', repos: [
          { name: 'app', repo: 'app', localPath: 'app' }, { name: 'wiki', repo: 'wiki', localPath: 'wiki' }] },
      });
      const { api, signals } = queuedApi({ 'app:main': { queue: [legacy] }, 'wiki:main': { queue: ['x', legacy] } });
      await api.reorderQueue(token, 'app:main', legacy);
      await api.reorderQueue(token, 'wiki:main', legacy); // the second repo
      expect(signals.map((s) => s.domain)).toEqual(['app:main', 'wiki:main']);
      const ambiguous = await api.reorderQueue(token, undefined, legacy).catch((e) => e);
      expect(ambiguous).toBeInstanceOf(ValidationError);
      expect(ambiguous.message).toContain('"app:main"');
      expect(ambiguous.message).toContain('"wiki:main"');
    });
  });

  /**
   * `create_task` with tags/priority applied them as follow-up `setTaskPriority`
   * / `tagTask` calls, both of which need `task:edit`. The bundled Do role holds
   * `task:read` and NOT `task:edit` (`src/contrib/manifests.ts`), so the routine
   * case — an agent creating a tagged sub-task — created the task and *then*
   * threw a permission error, leaving a half-built task with its metadata
   * silently missing. Creating a task with its metadata is one act of creation.
   */
  it('creates a tagged, prioritised task with only task:create (no task:edit)', async () => {
    // Exactly the Do role's task capabilities: read and create, no edit.
    const organizationId = (await store.getProject(mine))!.organizationId;
    const doToken = (await tokens.mintPrincipal('task:t1', ['task:read', 'task:create'], mine, 60_000, organizationId)).token;
    const task = await api.createTask(doToken, {
      projectId: mine, title: 'Tagged', prompt: 'x', draft: true,
      priority: 3, tags: ['bug', 'search'],
    });

    expect((await store.getTask(task.id))!.params.priority).toBe(3);
    const byId = new Map((await store.listTags(mine)).map((t) => [t.id, t]));
    expect((await store.tagsFor(task.id)).map((id) => byId.get(id)!.name).sort()).toEqual(['bug', 'search']);
  });

  it('pins the active personal GitHub account when a human creates a task', async () => {
    let active = '42';
    const accountApi = new KarmaxApi({ store, client: {} as any, taskQueue: 'karmax', tokens, contentDir,
      worlds: new WorldRegistry(), githubApp: { activeUserAccountId: () => active } as any });
    const first = await accountApi.createTask(token, { projectId: mine, prompt: 'first', draft: true });
    active = '99';
    const second = await accountApi.createTask(token, { projectId: mine, prompt: 'second', draft: true });
    expect((await store.getTask(first.id))?.params._githubAccountId).toBe('42');
    expect((await store.getTask(second.id))?.params._githubAccountId).toBe('99');
  });

  // An agent acting for a person (the organization's CEO, which runs for weeks)
  // used to hand every task it created the account pinned on itself when it
  // started, so switching back in Profile → GitHub never reached them (#1070).
  it('pins the person’s active GitHub account, not its creator agent’s, on a task an agent creates', async () => {
    let active = '42';
    const organizationId = (await store.getProject(mine))!.organizationId!;
    const accountApi = new KarmaxApi({ store, client: {} as any, taskQueue: 'karmax', tokens, contentDir,
      worlds: new WorldRegistry(), githubApp: { activeUserAccountId: async () => active } as any });
    const ceo = await accountApi.createTask(token, { projectId: mine, prompt: 'coordinate', draft: true });
    expect((await store.getTask(ceo.id))?.params._githubAccountId).toBe('42');
    const ceoAgent = (await tokens.mint({ taskId: ceo.id, profileId: 'do', role: 'do', principal: 'user:a',
      projectId: mine, organizationId, ceiling: ['task:*'], grantorCaps: ['task:*'],
      delegationId: ((await store.getTask(ceo.id))!.params._authorization as any).delegationId }));
    expect(ceoAgent.record.externalIdentities).toEqual({ githubAccountId: '42' });

    active = '99';
    const created = await accountApi.createTask(ceoAgent.token, { projectId: mine, prompt: 'fix it', draft: true });
    const stored = (await store.getTask(created.id))!;
    expect(stored.params._githubAccountId).toBe('99');
    // Its agents act as that account too, still for the same person.
    const worker = (await tokens.mint({ taskId: created.id, profileId: 'do', role: 'do', principal: 'user:a',
      projectId: mine, organizationId, ceiling: ['task:*'], grantorCaps: ['task:*'],
      delegationId: (stored.params._authorization as any).delegationId }));
    expect(worker.record).toMatchObject({ externalIdentities: { githubAccountId: '99' },
      humanSubject: { userId: 'a', externalIdentities: { githubAccountId: '99' } } });
    // The creator keeps its own: a switch never moves work already under way.
    expect((await store.getTask(ceo.id))?.params._githubAccountId).toBe('42');
  });

  it('backfills verified delegation when a human elevates an existing task and never does so for automation', async () => {
    const organizationId = (await store.getProject(mine))!.organizationId!;
    let active = '99';
    const liveUpdates: any[] = [];
    const authorization = (await AuthorizationService.create(store));
    (await authorization.grant('root', { principalId: 'user:a', scopeKey: projectScope(mine), profileId: 'maintainer' }));
    const delegatedApi = new KarmaxApi({ store,
      client: { workflow: { getHandle: () => ({ executeUpdate: async (name: string, input: unknown) => {
        liveUpdates.push({ name, input }); return { applied: true };
      } }) } } as any,
      taskQueue: 'karmax', tokens, contentDir,
      worlds: new WorldRegistry(), authorization,
      githubApp: { activeUserAccountId: () => active } as any });
    const human = (await tokens.mintPrincipal('user:a', ['*'], mine, 60_000, organizationId));
    const legacy = (await store.createTask({
      projectId: mine, title: 'Existing user task', workflow: 'software-dev', workflowVersion: '1.0.0',
      createdBy: { kind: 'user', userId: 'a' },
      params: { prompt: 'create a repository', _githubAccountId: '42',
        _authorization: { profileId: 'developer', capabilities: ['task:*'], principal: 'user:a' } } as any,
    }));

    const elevated = await delegatedApi.setTaskAuthorization(human.token, legacy.id, 'maintainer');
    const elevatedAuthorization = elevated.params._authorization as any;
    expect(liveUpdates).toEqual([expect.objectContaining({ name: 'updateAuthorization',
      input: { args: [expect.objectContaining({ grant: expect.arrayContaining(['repository:write']) })] } })]);
    expect(elevatedAuthorization.capabilities).toContain('repository:write');
    expect(elevatedAuthorization.delegationId).toMatch(/^dlg_/);
    // The user has since selected account 99, but this task remains bound to the
    // authority-owned account 42 that was pinned when its intent was created.
    expect(elevated.params._githubAccountId).toBe('42');
    const resumed = (await tokens.mint({
      taskId: legacy.id, profileId: 'do', role: 'do', principal: 'user:a',
      projectId: mine, organizationId,
      ceiling: ['repository:write'], grantorCaps: elevatedAuthorization.capabilities,
      delegationId: elevatedAuthorization.delegationId,
    }));
    // repository:write covers repository:create, so the attenuated token holds both.
    expect([...resumed.record.caps].sort()).toEqual(['repository:create', 'repository:write']);
    expect(resumed.record).toMatchObject({
      humanSubject: { kind: 'user', userId: 'a', presence: 'delegated',
        externalIdentities: { githubAccountId: '42' } },
      externalIdentities: { githubAccountId: '42' },
    });

    active = '100';
    const autonomousTask = (await store.createTask({
      projectId: mine, title: 'Autonomous task', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'create a repository', draft: true,
        _authorization: { profileId: 'developer', capabilities: ['task:*'], principal: 'system:scheduler' } } as any,
    }));
    const autonomous = (await tokens.mintPrincipal('system:scheduler', ['*'], mine, 60_000, organizationId));
    const autonomousUpdate = await delegatedApi.setTaskAuthorization(autonomous.token, autonomousTask.id, 'maintainer');
    const autonomousAuthorization = autonomousUpdate.params._authorization as any;
    expect(autonomousAuthorization.capabilities).toContain('repository:write');
    expect(autonomousAuthorization.delegationId).toBeUndefined();
    expect(autonomousUpdate.params._githubAccountId).toBeUndefined();
    const autonomousRetry = (await tokens.mint({
      taskId: autonomousTask.id, profileId: 'do', role: 'do', principal: 'system:scheduler',
      projectId: mine, organizationId,
      ceiling: ['repository:write'], grantorCaps: autonomousAuthorization.capabilities,
    }));
    expect([...autonomousRetry.record.caps].sort()).toEqual(['repository:create', 'repository:write']);
    expect(autonomousRetry.record.humanSubject).toBeUndefined();
  });

  it('uses durable Administrator scope beyond a project-bound browser token', async () => {
    const organizationId = (await store.getProject(mine))!.organizationId!;
    const authorization = (await AuthorizationService.create(store));
    (await authorization.grant('root', {
      principalId: 'user:a', scopeKey: organizationScope(organizationId), profileId: 'administrator',
    }));
    const delegatedApi = new KarmaxApi({
      store, client: {} as any, taskQueue: 'karmax', tokens, contentDir,
      worlds: new WorldRegistry(), authorization,
    });
    // Browser requests are deliberately pinned to the project in the current
    // route even when the signed-in human has a durable organization grant.
    const human = (await tokens.mintPrincipal('user:a', ['*'], mine, 60_000, organizationId));
    const draft = await delegatedApi.createTask(human.token, {
      projectId: mine, title: 'Cross-project investigation', prompt: 'inspect a sibling project', draft: true,
      authorization: { level: 'developer', scope: 'projects', projectIds: [mine] },
    });
    const projectAuthorization = draft.params._authorization as any;

    const elevated = await delegatedApi.setTaskAuthorization(human.token, draft.id, {
      level: 'administrator', scope: 'organization',
    });
    const administratorAuthorization = elevated.params._authorization as any;

    expect(administratorAuthorization).toMatchObject({
      level: 'administrator', scope: 'organization', organizationId,
    });
    expect(administratorAuthorization.delegationId).toMatch(/^dlg_/);
    expect(administratorAuthorization.delegationId).not.toBe(projectAuthorization.delegationId);
    await (async () => (await tokens.mint({
      taskId: draft.id, profileId: 'do', role: 'do', principal: 'user:a', organizationId,
      ceiling: ['task:read'], grantorCaps: administratorAuthorization.capabilities,
      delegationId: administratorAuthorization.delegationId,
    })))();

    const direct = await delegatedApi.createTask(human.token, {
      projectId: mine, title: 'Direct Administrator task', prompt: 'inspect a sibling project', draft: true,
      authorization: { level: 'administrator', scope: 'organization' },
    });
    const directAuthorization = direct.params._authorization as any;
    expect(directAuthorization.delegationId).toMatch(/^dlg_/);
    await (async () => (await tokens.mint({
      taskId: direct.id, profileId: 'do', role: 'do', principal: 'user:a', organizationId,
      ceiling: ['task:read'], grantorCaps: directAuthorization.capabilities,
      delegationId: directAuthorization.delegationId,
    })))();
  });

  it('stores explicit multi-project and organization authorization on tasks and refuses over-granting', async () => {
    const organization = (await store.getProject(mine))!.organizationId!;
    const sibling = (await store.createProject('Sibling', {}, organization)).id;
    const authorization = (await AuthorizationService.create(store));
    (await authorization.grant('root', { principalId: 'user:a', scopeKey: 'global', profileId: 'god' }));
    const globalToken = (await tokens.mintPrincipal('user:a', ['*'])).token;
    const scopedApi = new KarmaxApi({
      store, tokens, authorization, contentDir, worlds: new WorldRegistry(), client: {} as any, taskQueue: 'karmax',
    });

    const projects = await scopedApi.createTask(globalToken, {
      projectId: mine, title: 'Across two projects', prompt: 'x', draft: true,
      authorization: { level: 'developer', scope: 'projects', projectIds: [mine, sibling] },
    });
    expect(projects.params._authorization).toMatchObject({
      level: 'developer', scope: 'projects', projectIds: [mine, sibling], attenuated: false,
    });

    const admin = await scopedApi.createTask(globalToken, {
      projectId: mine, title: 'Organization administrator', prompt: 'x', draft: true,
      authorization: { level: 'administrator', scope: 'organization' },
    });
    expect(admin.params._authorization).toMatchObject({
      level: 'administrator', scope: 'organization', organizationId: organization, attenuated: false,
    });

    (await authorization.revoke('root', 'user:a', 'global'));
    (await authorization.grant('root', { principalId: 'user:a', scopeKey: projectScope(mine), profileId: 'developer' }));
    await expect(scopedApi.createTask(token, {
      projectId: mine, title: 'Over-grant', prompt: 'x', draft: true,
      authorization: { level: 'developer', scope: 'organization' },
    })).rejects.toThrow(/cannot grant/i);
  });

  /** An omitted scope is NO scope (see the first test): a missing task must be
   *  refused outright, not silently no-op through an inert tenant guard. */
  it('refuses a priority write against a task that does not exist', async () => {
    await expect(api.setTaskPriority(token, 'task_missing', 2)).rejects.toBeInstanceOf(NotFoundError);
  });

  /** `/api/tasks/:id/signal` used to forward any signal name to any workflow id
   *  in the shared namespace: a coordinator singleton has no project to check
   *  against, and its handlers crash on a missing payload — wedging every
   *  tenant's admission, merges or account leases. */
  it('signals only tasks, and only what a task offers', async () => {
    const signals: Array<{ id: string; name: string }> = [];
    const client = { workflow: { getHandle: (id: string) => ({
      signal: async (name: string) => { signals.push({ id, name }); },
      describe: async () => ({ status: { name: 'RUNNING' } }),
    }) } };
    const signalling = new KarmaxApi({ store, client: client as any, taskQueue: 'karmax', tokens, contentDir, worlds: new WorldRegistry() });
    await expect(signalling.signalTask(token, 'account-coordinator', 'registerAccounts')).rejects.toBeInstanceOf(NotFoundError);
    await expect(signalling.signalTask(token, 'agent-queue:org_other', 'setAgentCapacity')).rejects.toBeInstanceOf(NotFoundError);
    const task = await store.createTask({ projectId: mine, title: 'Mine', workflow: 'software-dev', workflowVersion: '1.26.0', params: { prompt: 'x' } });
    await store.saveView(task.id, { taskId: task.id, title: 'Mine', workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [], actions: [{ name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true }], state: {}, updatedAt: Date.now() });
    for (const internal of ['mergeGranted', 'accountGranted', 'parentResponse', 'raiseFromChild', 'collaborationRequested', 'providerChanged'])
      await expect(signalling.signalTask(token, task.id, internal)).rejects.toThrow(/cannot be sent/);
    await signalling.signalTask(token, task.id, 'cancel');
    expect(signals).toEqual([{ id: task.id, name: 'cancel' }]);
  });

  /** An empty follow-up used to be delivered: the agent resumed on a blank
   *  message (the console guards its own box, but the API and message_agent
   *  did not). */
  it('refuses a follow-up with neither text nor attachments', async () => {
    const signals: string[] = [];
    const client = { workflow: { getHandle: () => ({
      signal: async (name: string) => { signals.push(name); },
      describe: async () => ({ status: { name: 'RUNNING' } }),
    }) } };
    const signalling = new KarmaxApi({ store, client: client as any, taskQueue: 'karmax', tokens, contentDir, worlds: new WorldRegistry() });
    const task = await store.createTask({ projectId: mine, title: 'Mine', workflow: 'software-dev', workflowVersion: '1.26.0', params: { prompt: 'x' } });
    for (const text of [undefined, '', '  \n '])
      await expect(signalling.signalTask(token, task.id, 'followUp', text)).rejects.toBeInstanceOf(ValidationError);
    expect(signals).toEqual([]);
  });
});
