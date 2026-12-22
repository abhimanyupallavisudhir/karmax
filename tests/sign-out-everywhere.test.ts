import { beforeEach, describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority, connectLiveAuthority } from '../src/platform/tokens.js';
import { AppGrants } from '../src/auth/app-grants.js';
import { SignOutEverywhere } from '../src/platform/sign-out-everywhere.js';
import { EventRunRefused } from '../src/domain/project-events.js';
import type { TaskRecord, TaskView } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * "Sign out everywhere" (SPEC §8.2, wiki features/sign-out-everywhere): since
 * a person's delegation no longer expires (#1081), someone who had their
 * signed-in session could set up automations that act for them indefinitely.
 * One action ends every session and token of theirs and revokes every
 * delegation they issued, through #1081's revocation, naming who and why.
 * The gateway's routes, sessions and CLI tokens: tests/sign-out-everywhere-gateway.test.ts.
 */
describe.each(storeBackends)('signing out everywhere ($name)', ({ open }) => {
  let store: Store;
  let tokens: TokenAuthority;
  let api: KarmaxApi;
  let grants: AppGrants;
  let organizationId: string;
  let projectId: string;
  let otherOrganizationId: string;
  let otherProjectId: string;
  let sessions: Map<string, string>;
  let updates: Array<{ taskId: string; name: string }>;
  let signals: Array<{ taskId: string; name: string }>;
  let signOut: SignOutEverywhere;

  beforeEach(async () => {
    store = await open();
    tokens = new TokenAuthority(store);
    const authorization = await AuthorizationService.create(store);
    connectLiveAuthority(tokens, authorization);
    organizationId = (await store.createOrganization({ name: 'Acme', ownerUserId: 'alice' })).id;
    projectId = (await store.createProject('Site', {}, organizationId)).id;
    otherOrganizationId = (await store.createOrganization({ name: 'Elsewhere', ownerUserId: 'alice' })).id;
    otherProjectId = (await store.createProject('Side', {}, otherOrganizationId)).id;
    for (const [project, org] of [[projectId, organizationId], [otherProjectId, otherOrganizationId]] as const) {
      await store.setProjectMembership(project, { kind: 'user', userId: 'alice' }, 'owner');
      await store.setOrganizationMembership(org, 'bob', 'admin');
      await store.setProjectMembership(project, { kind: 'user', userId: 'bob' }, 'admin');
    }
    store.connectUserNames(() => [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }]);
    updates = []; signals = [];
    const client = { workflow: {
      getHandle: (id: string) => ({
        describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
        query: async () => (await store.getTask(id))?.lastView,
        signal: async (name: string) => { signals.push({ taskId: id, name }); },
        executeUpdate: async (name: string) => { updates.push({ taskId: id, name }); },
      }),
      start: async () => ({}),
    } } as any;
    api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
    grants = new AppGrants(store);
    sessions = new Map([['session-laptop', 'alice'], ['session-phone', 'alice'], ['session-bob', 'bob']]);
    tokens.connectIdentitySessions(async (id, userId) => sessions.get(id) === userId);
    signOut = new SignOutEverywhere({ store, api, grants, identity: {
      userSessionCount: async (userId) => [...sessions.values()].filter((owner) => owner === userId).length,
      revokeUserSessions: async (userId) => { for (const [id, owner] of sessions) if (owner === userId) sessions.delete(id); },
    } });
  });

  const person = async (userId: string, caps = ['task:read', 'task:create', 'task:signal', 'task:edit'], project = projectId, org = organizationId) =>
    (await tokens.mintPrincipal(`user:${userId}`, caps, project, 60_000, org)).token;
  const task = (title: string, params: Record<string, unknown> = {}, where = { projectId: projectId }) => store.createTask({ projectId: where.projectId, title,
    workflow: 'software-dev', workflowVersion: '1.30.0', createdBy: { kind: 'user', userId: 'alice' }, params: { prompt: title, ...params } });
  /** As a task records a person's grant when they authorize it. */
  const authorized = async (record: TaskRecord, userId = 'alice', project = projectId, org = organizationId) => {
    const delegation = (await tokens.delegateHuman(await person(userId, undefined, project, org), { taskId: record.id, projectId: project, organizationId: org }))!;
    await store.updateTaskParams(record.id, { ...record.params, _authorization: { level: 'developer', scope: 'projects', projectIds: [project],
      organizationId: org, principal: `user:${userId}`, capabilities: ['task:read'], delegationId: delegation.id } });
    return delegation;
  };
  /** A run of `series` acting through the series' permission, as spawnRun makes it. */
  const runOf = async (series: TaskRecord) => {
    const run = await task(`${series.title} run`, { runOf: series.id });
    const seriesDelegation = ((await store.getTask(series.id))!.params._authorization as { delegationId: string }).delegationId;
    const derived = await tokens.deriveHumanDelegation(seriesDelegation, { taskId: run.id, projectId, organizationId });
    await store.updateTaskParams(run.id, { ...run.params, _authorization: { ...((await store.getTask(series.id))!.params._authorization as object),
      delegationId: derived.id } });
    return run;
  };
  const working = (taskId: string) => store.saveView(taskId, { taskId, title: 'x', workflow: 'software-dev', stage: 'do', status: 'active',
    messages: [], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
  const blocked = (taskId: string, error: string) => store.saveView(taskId, { taskId, title: 'x', workflow: 'software-dev', stage: 'do',
    status: 'blocked', error, waitingFor: { kind: 'human', audience: ['@creator'] }, messages: [],
    actions: [{ kind: 'signal', name: 'retry', label: 'Retry' }], state: {}, updatedAt: 2 } as unknown as TaskView);
  const delegationOf = async (taskId: string) => ((await store.getTask(taskId))!.params._authorization as { delegationId: string }).delegationId;
  const turn = async (taskId: string, userId = 'alice', project = projectId, org = organizationId) => tokens.mint({ taskId, profileId: 'do', role: 'do',
    principal: `user:${userId}`, projectId: project, organizationId: org, ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId: await delegationOf(taskId) });
  const mintError = async (taskId: string) => (await turn(taskId).then(() => undefined, (error: Error) => error))?.message;

  /** A person's automations: an armed series with a run under way, an armed
   * trigger, a task under way, a draft and a finished task; and Bob's task. */
  async function automations() {
    const series = await task('Nightly report', { repeatable: true, triggerState: 'armed', triggers: [{ kind: 'schedule', cron: '0 3 * * *' }] });
    await authorized(series);
    const run = await runOf(series);
    await working(run.id);
    const trigger = await task('When CI fails', { triggerState: 'armed', triggers: [{ kind: 'event', type: 'github.workflow.failed' }] });
    await authorized(trigger);
    const underWay = await task('Refactor');
    await authorized(underWay);
    await working(underWay.id);
    const draft = await task('Someday', { draft: true });
    await authorized(draft);
    const finished = await task('Shipped');
    await authorized(finished);
    await store.saveView(finished.id, { taskId: finished.id, title: 'x', workflow: 'software-dev', stage: 'done', status: 'done',
      messages: [], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
    const bobs = await task('Bob\'s');
    await authorized(bobs, 'bob');
    await working(bobs.id);
    const elsewhere = await task('Side project', {}, { projectId: otherProjectId });
    await authorized(elsewhere, 'alice', otherProjectId, otherOrganizationId);
    await working(elsewhere.id);
    return { series, run, trigger, underWay, draft, finished, bobs, elsewhere };
  }

  it('says first what stops: series with their runs, triggers and tasks under way, once each', async () => {
    const { series, trigger, underWay, elsewhere } = await automations();
    await grants.create({ userId: 'alice', kind: 'cli', clientId: 'tavya-cli', name: 'laptop' });
    const preview = await signOut.preview({ userId: 'alice', by: 'user:alice' });
    expect(preview).toMatchObject({ sessions: 2, apps: 1, total: 5 });
    expect(preview.stopping.map((item) => [item.id, item.kind, item.inside ?? 0])).toEqual(expect.arrayContaining([
      [series.id, 'series', 1], [trigger.id, 'trigger', 0], [underWay.id, 'task', 0], [elsewhere.id, 'task', 0]]));
    // Drafts and finished tasks have nothing running to stop; Bob's is not hers.
    expect(preview.stopping).toHaveLength(4);
    // An administrator of Acme sees only what stops there.
    const admin = await signOut.preview({ userId: 'alice', by: 'user:bob', organizationId });
    expect(admin.stopping.map((item) => item.id)).not.toContain(elsewhere.id);
    expect(admin.total).toBe(4);
  });

  it('ends every session and token, and every task acting for them stops at its next mint, saying who and why', async () => {
    const { series, run, trigger, underWay, draft, finished, bobs, elsewhere } = await automations();
    const browser = (await tokens.mintPrincipal('user:alice', ['task:read'], undefined, 60_000, undefined, 'session-laptop')).token;
    const cli = await grants.issue(await grants.create({ userId: 'alice', kind: 'cli', clientId: 'tavya-cli', name: 'laptop' }));
    const pat = await grants.personalToken(await grants.create({ userId: 'alice', kind: 'token', clientId: 'personal-token', name: 'CI', expiresAt: Date.now() + 86_400_000 }));
    const live = await turn(underWay.id);
    const bobsTurn = await turn(bobs.id, 'bob');
    await store.savePushSubscription('alice', { endpoint: 'https://push.example/alice', keys: { p256dh: 'k', auth: 'a' } } as any);

    const result = await signOut.run({ userId: 'alice', by: 'user:alice' });
    expect(result).toMatchObject({ sessions: 2, apps: 2, devices: 1 });
    expect(result.stopped).toEqual(expect.arrayContaining([series.id, run.id, trigger.id, underWay.id, elsewhere.id]));
    expect(result.stopped).not.toContain(bobs.id);
    expect(result.disarmed.sort()).toEqual([series.id, trigger.id].sort());

    // Sessions and every token of hers are refused: the browser's, the CLI's
    // access and refresh tokens, a personal token, and a task's turn token.
    expect([...sessions.values()]).toEqual(['bob']);
    expect(await tokens.verify(browser)).toBeUndefined();
    expect(await grants.authenticate(cli.accessToken)).toBeUndefined();
    await expect(grants.refresh(cli.refreshToken, 'tavya-cli')).rejects.toThrow(/invalid|revoked/i);
    expect(await grants.authenticate(pat)).toBeUndefined();
    expect(await tokens.verify(live.token)).toBeUndefined();
    expect(await store.listPushSubscriptions('alice')).toEqual([]);

    // Each task's next mint fails, naming who revoked it and why.
    for (const id of [underWay.id, run.id, series.id, trigger.id, draft.id, finished.id])
      expect(await mintError(id), id).toMatch(/was revoked by Alice \(signed out everywhere\)\./);
    // Armed triggers and series start no runs: they are drafts again.
    for (const id of [series.id, trigger.id]) {
      const after = (await store.getTask(id))!;
      expect(after.params).toMatchObject({ draft: true, _authorization: { revokedBy: { principal: 'user:alice', signedOut: 'user:alice' } } });
      expect(after.params.triggerState).toBeUndefined();
    }
    const dispatcher = (await tokens.mintPrincipal('system:triggers', ['*'])).token;
    await expect(api.fireTriggeredTask(dispatcher, series.id, 'clone')).rejects.toThrow(EventRunRefused);
    expect((await store.runsOf(series.id)).map((t) => t.id)).toEqual([run.id]);
    // The run is marked as stopped with its series.
    expect((await store.getTask(run.id))!.params._authorization).toMatchObject({ revokedBy: { series: series.id } });

    // A different person's delegations are untouched.
    expect(await tokens.verify(bobsTurn.token)).toBeDefined();
    await expect(turn(bobs.id, 'bob')).resolves.toBeDefined();
    expect((await store.humanDelegationRow(await delegationOf(bobs.id)))?.revokedAt).toBeUndefined();

    // Audited: the action, and each task's revocation.
    const [summary] = await store.auditRecentByActionPrefix('user.signed-out-everywhere');
    expect(summary).toMatchObject({ principalId: 'user:alice', detail: { userId: 'alice', sessions: 2, apps: 2, stopped: 5, disarmed: 2 } });
    const revoked = await store.auditRecentByActionPrefix('task.delegation.revoked');
    expect(revoked.find((entry) => entry.detail.taskId === series.id))
      .toMatchObject({ principalId: 'user:alice', detail: { by: 'user:alice', signedOut: 'user:alice', disarmed: true } });
    expect(revoked.some((entry) => entry.detail.taskId === bobs.id)).toBe(false);
  });

  it('ends a personal token that never expires as it ends any other', async () => {
    const forever = await grants.personalToken(await grants.create({ userId: 'alice', kind: 'token', clientId: 'personal-token', name: 'CI', expiresAt: null }));
    expect(await grants.authenticate(forever)).toBeDefined();
    const result = await signOut.run({ userId: 'alice', by: 'user:alice' });
    expect(result.apps).toBe(1);
    expect(await grants.authenticate(forever)).toBeUndefined();
    expect(await grants.list('alice')).toEqual([]);
  });

  it('lists each stopped thing once in For me — a series, not each of its runs — and carries the runs on when the series is authorized again', async () => {
    const { series, run, underWay } = await automations();
    // Bob created a series Alice authorized: it is hers to authorize again.
    const bobsSeries = await store.createTask({ projectId, title: 'Weekly digest', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'bob' }, params: { prompt: 'x', repeatable: true, triggerState: 'armed', triggers: [{ kind: 'schedule', cron: '0 9 * * 1' }] } });
    await authorized(bobsSeries);
    await signOut.run({ userId: 'alice', by: 'user:alice' });
    // Each running task stops at its next mint, as the workflow then shows it.
    const message = (await mintError(run.id))!;
    await blocked(run.id, message);
    await blocked(underWay.id, (await mintError(underWay.id))!);

    const inbox = (await store.listInbox('alice', organizationId)).filter((item) => item.actionable);
    expect(inbox.map((item) => item.taskId)).toContain(underWay.id);
    expect(inbox.map((item) => item.taskId)).not.toContain(run.id);
    const forMe = (await api.searchTasks(await person('alice'), projectId, 'for:me')).tasks.map((t) => t.id);
    expect(forMe).toEqual(expect.arrayContaining([series.id, bobsSeries.id, underWay.id]));
    expect(forMe).not.toContain(run.id);
    expect(forMe.filter((id) => id === series.id)).toHaveLength(1);

    // Authorize again, on the series: the series is authorized, and so is its run, which is retried.
    await api.setTaskAuthorization(await person('alice', ['*']), series.id, 'developer');
    const after = (await store.getTask(series.id))!.params._authorization as Record<string, unknown>;
    expect(after.revokedBy).toBeUndefined();
    await expect(turn(series.id)).resolves.toBeDefined();
    const carried = (await store.getTask(run.id))!.params._authorization as Record<string, unknown>;
    expect(carried.revokedBy).toBeUndefined();
    await expect(turn(run.id)).resolves.toBeDefined();
    expect(updates).toContainEqual({ taskId: run.id, name: 'updateAuthorization' });
    expect(signals).toContainEqual({ taskId: run.id, name: 'retry' });
  });

  it('as an organization\'s administrator: stops only what is that organization\'s, and leaves their sessions', async () => {
    const { underWay, elsewhere, bobs } = await automations();
    const scopedHere = await grants.create({ userId: 'alice', kind: 'token', clientId: 'personal-token', name: 'Acme CI', expiresAt: Date.now() + 86_400_000,
      ceiling: { organizationId } });
    const scopedElsewhere = await grants.create({ userId: 'alice', kind: 'token', clientId: 'personal-token', name: 'side CI', expiresAt: Date.now() + 86_400_000,
      ceiling: { organizationId: otherOrganizationId } });
    const cli = await grants.create({ userId: 'alice', kind: 'cli', clientId: 'tavya-cli', name: 'laptop' });
    const browser = (await tokens.mintPrincipal('user:alice', ['task:read'], undefined, 60_000, undefined, 'session-laptop')).token;
    const acmeToken = (await tokens.mintPrincipal('user:alice', ['task:read'], projectId, 60_000, organizationId)).token;
    await store.savePushSubscription('alice', { endpoint: 'https://push.example/alice', keys: { p256dh: 'k', auth: 'a' } } as any);

    expect(await signOut.preview({ userId: 'alice', by: 'user:bob', organizationId })).toMatchObject({ sessions: 0, apps: 1 });
    const result = await signOut.run({ userId: 'alice', by: 'user:bob', organizationId });
    expect(result).toMatchObject({ sessions: 0, apps: 1, devices: 0 });
    // Her sessions, unscoped sign-ins, devices and other organizations' tokens are hers, not Acme's.
    expect([...sessions.values()].filter((owner) => owner === 'alice')).toHaveLength(2);
    expect(await tokens.verify(browser)).toBeDefined();
    expect(await grants.get(cli.id)).toBeDefined();
    expect(await grants.get(scopedElsewhere.id)).toBeDefined();
    expect(await store.listPushSubscriptions('alice')).toHaveLength(1);
    // What is Acme's ends.
    expect(await grants.get(scopedHere.id)).toBeUndefined();
    expect(await tokens.verify(acmeToken)).toBeUndefined();
    expect(await mintError(underWay.id)).toMatch(/was revoked by Bob \(stopped Alice's tasks in Acme\)\./);
    await expect(turn(elsewhere.id, 'alice', otherProjectId, otherOrganizationId)).resolves.toBeDefined();
    await expect(turn(bobs.id, 'bob')).resolves.toBeDefined();
    const [summary] = await store.auditRecentByActionPrefix('user.signed-out-everywhere');
    expect(summary).toMatchObject({ principalId: 'user:bob', scopeKey: `organization:${organizationId}`, detail: { userId: 'alice', organizationId, sessions: 0 } });
    expect((await store.auditRecentByActionPrefix('task.delegation.revoked')).find((entry) => entry.detail.taskId === underWay.id))
      .toMatchObject({ principalId: 'user:bob', detail: { signedOut: 'user:alice', organizationId } });
  });

  it('as an installation\'s administrator: everything, everywhere', async () => {
    const { underWay, elsewhere } = await automations();
    const cli = await grants.create({ userId: 'alice', kind: 'cli', clientId: 'tavya-cli', name: 'laptop' });
    const result = await signOut.run({ userId: 'alice', by: 'user:bob' });
    expect(result.sessions).toBe(2);
    expect([...sessions.values()]).toEqual(['bob']);
    expect(await grants.get(cli.id)).toBeUndefined();
    expect(await mintError(underWay.id)).toMatch(/was revoked by Bob \(signed Alice out everywhere\)\./);
    expect(await turn(elsewhere.id, 'alice', otherProjectId, otherOrganizationId).then(() => '', (error: Error) => error.message))
      .toMatch(/signed Alice out everywhere/);
  });

  it('authorizing again arms again what the revocation disarmed, and leaves what its person disarmed', async () => {
    const { series, trigger, draft } = await automations();
    const pausedByHand = await task('Paused', { draft: true, triggers: [{ kind: 'event', type: 'deploy.done' }] });
    await authorized(pausedByHand);
    await signOut.run({ userId: 'alice', by: 'user:alice' });
    expect((await store.getTask(series.id))!.params).toMatchObject({ draft: true, _authorization: { armedWhenWithdrawn: true } });
    expect((await store.getTask(pausedByHand.id))!.params._authorization).not.toHaveProperty('armedWhenWithdrawn');

    const alice = await person('alice', ['*']);
    for (const id of [series.id, trigger.id, draft.id, pausedByHand.id]) await api.setTaskAuthorization(alice, id, 'developer');
    for (const id of [series.id, trigger.id]) {
      const after = (await store.getTask(id))!.params;
      expect(after.triggerState, id).toBe('armed');
      expect(after.draft).toBeFalsy();
      expect(after._authorization).not.toHaveProperty('armedWhenWithdrawn');
      expect(after._authorization).not.toHaveProperty('revokedBy');
    }
    // Drafts before stay drafts.
    for (const id of [draft.id, pausedByHand.id]) expect((await store.getTask(id))!.params, id).toMatchObject({ draft: true });
    expect((await store.getTask(pausedByHand.id))!.params.triggerState).toBeUndefined();

    // The next trigger starts a run again, acting for her.
    const dispatcher = (await tokens.mintPrincipal('system:triggers', ['*'])).token;
    const fired = await api.fireTriggeredTask(dispatcher, series.id, 'clone');
    const runId = fired.startedTaskId;
    expect((await store.runsOf(series.id)).map((t) => t.id)).toContain(runId);
    await expect(turn(runId)).resolves.toBeDefined();
  });

  it('a revocation by hand, too: Authorize again arms it again; disarming it meanwhile keeps it disarmed', async () => {
    const one = await task('Hourly', { repeatable: true, triggerState: 'armed', triggers: [{ kind: 'schedule', cron: '0 * * * *' }] });
    await authorized(one);
    const two = await task('On deploy', { triggerState: 'armed', triggers: [{ kind: 'event', type: 'deploy.done' }] });
    await authorized(two);
    const alice = await person('alice', ['*']);
    for (const id of [one.id, two.id]) expect(await api.revokeTaskDelegation(alice, id)).toMatchObject({ disarmed: true });
    // She returns the second to a draft herself before authorizing it again.
    await api.cancelTrigger(alice, two.id);
    for (const id of [one.id, two.id]) await api.setTaskAuthorization(alice, id, 'developer');
    expect((await store.getTask(one.id))!.params.triggerState).toBe('armed');
    expect((await store.getTask(two.id))!.params).toMatchObject({ draft: true });
    expect((await store.getTask(two.id))!.params.triggerState).toBeUndefined();
  });

  it('stops only the agent that acts for them when a task\'s main agent acts for someone else', async () => {
    const shared = await task('Shared');
    await authorized(shared, 'bob');
    const aliceForAgent = (await tokens.delegateHuman(await person('alice'), { taskId: shared.id, projectId, organizationId }))!;
    const record = (await store.getTask(shared.id))!;
    await store.updateTaskParams(shared.id, { ...record.params, _agentAuthorization: { 'agent-1': { principal: 'user:alice', delegationId: aliceForAgent.id } } });
    await signOut.run({ userId: 'alice', by: 'user:alice' });
    const after = (await store.getTask(shared.id))!.params;
    expect((after._authorization as Record<string, unknown>).revokedBy).toBeUndefined();
    expect((after._agentAuthorization as Record<string, Record<string, unknown>>)['agent-1']!.revokedBy).toMatchObject({ signedOut: 'user:alice' });
    await expect(turn(shared.id, 'bob')).resolves.toBeDefined();
    expect((await store.humanDelegationRow(aliceForAgent.id))?.revokedAt).toBeDefined();
  });
});
