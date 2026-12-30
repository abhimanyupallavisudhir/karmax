import { describe, expect, it } from 'vitest';
import { WorkflowNotFoundError } from '@temporalio/client';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { continuesInNewTask } from '../src/domain/forks.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import type { AuthorizationSelection } from '../src/domain/types.js';

/**
 * Once a person confirmed a task's proposal it lands exactly as approved, and
 * talking to its agent carries the work on in a new task that forks the agent
 * (wiki features/continue-after-confirm) instead of pulling the proposal back
 * to Do or being dropped when it lands.
 */
async function fixture(options: { closed?: boolean } = {}) {
  const store = (await Store.create(':memory:'));
  (await store.claimPersonalOrganization('owner'));
  const project = (await store.createProject('Continue'));
  const authorization = (await AuthorizationService.create(store));
  (await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' }));
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string, extra = ['use-credential:item:cred_safe']) => (await tokens.mintPrincipal(
    principal, [...(await authorization.capabilities('user:owner', project.id, 'org_personal')), ...extra],
    project.id, undefined, 'org_personal',
  )).token;
  const signals: unknown[][] = [];
  const started: string[] = [];
  // A closed run answers every signal and update as Temporal does.
  const gone = (id: string) => { throw new WorkflowNotFoundError('workflow execution already completed', id, 'run-1'); };
  const client = { workflow: {
    getHandle: (id: string) => ({
      signal: async (...args: unknown[]) => { signals.push(args); if (options.closed) gone(id); },
      executeUpdate: async () => { if (options.closed) gone(id); } }),
    start: async (_type: string, options: { workflowId: string }) => { started.push(options.workflowId); return {}; },
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const maintainer: AuthorizationSelection = { level: 'maintainer', scope: 'projects', projectIds: [project.id] };
  const grant = await authorization.taskGrant('user:owner', project.id, maintainer);
  const source = (await store.createTask({
    projectId: project.id, title: 'Source', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' },
    params: { prompt: 'first piece', target: 'release', computer: { cpu: 4, memoryMb: 8192 },
      'agent:do': { provider: 'mock', model: 'm1' }, 'agent:agent-1': { provider: 'mock' },
      confirm: { layers: [{ kind: 'human', audience: ['@creator'] }] },
      _authorization: { ...grant, capabilities: [...grant.capabilities, 'use-credential:item:cred_safe'], principal: 'user:owner' } },
  }));
  (await store.kvSet(`session:${source.id}:do`, 'source-session'));
  const landed = { taskId: source.id, title: 'Source', workflow: 'software-dev', stage: 'done', status: 'done',
    branch: `tavya/${source.id}`, targetBranch: 'release', messages: [{ id: 'm0', role: 'user', text: 'first piece', ts: 1 }],
    actions: [], state: {}, updatedAt: 2,
    participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 },
      { key: 'agent-1', label: 'Agent 1', role: 'agent', state: 'idle', messages: 0 }] } as any;
  return { store, project, api, tokens, tokenFor, source, signals, started, landed };
}

describe('continue after Confirm', () => {
  it('applies to a confirmed proposal landing on its own, or landed', () => {
    const task = { workflow: 'software-dev' };
    const merge = (over: Record<string, unknown> = {}) => ({ stage: 'merge', status: 'waiting', ...over });
    expect(continuesInNewTask(task, merge({ waitingFor: { kind: 'github' } }))).toBe(true);
    expect(continuesInNewTask(task, merge({ status: 'active' }))).toBe(true);
    expect(continuesInNewTask(task, { stage: 'done', status: 'done' })).toBe(true);
    // Landing waits on people: a message is about this proposal (a repair).
    expect(continuesInNewTask(task, merge({ waitingFor: { kind: 'human' } }))).toBe(false);
    expect(continuesInNewTask(task, merge({ status: 'blocked' }))).toBe(false);
    expect(continuesInNewTask(task, merge({ status: 'failed' }))).toBe(false);
    // Not confirmed yet, or not finished on its own.
    for (const stage of ['do', 'pr', 'review', 'escalated']) expect(continuesInNewTask(task, { stage, status: 'waiting' })).toBe(false);
    expect(continuesInNewTask(task, { stage: 'done', status: 'done', state: { manuallyDoneFrom: 'review' } })).toBe(false);
    expect(continuesInNewTask(task, { stage: 'cancelled', status: 'cancelled' })).toBe(false);
    // A sub-task's work belongs to its parent; a command task has no agent; other workflows have no fork.
    expect(continuesInNewTask({ ...task, parentTaskId: 'task_parent' }, { stage: 'done', status: 'done' })).toBe(false);
    expect(continuesInNewTask({ ...task, params: { command: 'make' } }, { stage: 'done', status: 'done' })).toBe(false);
    expect(continuesInNewTask({ workflow: 'merge-only' }, { stage: 'done', status: 'done' })).toBe(false);
    expect(continuesInNewTask(task, undefined)).toBe(false);
  });

  it('a person’s message to a landed task’s agent starts a task that forks it, with the same settings and grants', async () => {
    const f = await fixture();
    await f.store.saveView(f.source.id, f.landed);
    const owner = await f.tokenFor('user:owner');
    // The page offers it.
    const view = await f.api.getTaskView(owner, f.source.id);
    expect(view?.actions).toContainEqual(expect.objectContaining({ name: 'followUp', label: 'Continue' }));

    const posted = await f.api.postTaskMessage(owner, f.source.id, { text: 'Now the next piece', to: ['agent:do'] });
    expect(posted.message).toBeUndefined();
    const next = (await f.store.getTask(posted.continuedIn!.id))!;
    expect(posted.continuedIn).toEqual({ id: next.id, num: next.num, title: 'Now the next piece' });
    expect(f.started).toEqual([next.id]);
    expect(f.signals).toEqual([]);
    expect(next.params).toMatchObject({
      prompt: 'Now the next piece', target: 'release', base: 'release', computer: { cpu: 4, memoryMb: 8192 },
      'agent:do': { provider: 'mock', model: 'm1', resumeFrom: { taskId: f.source.id, role: 'do' } },
      confirm: { layers: [{ kind: 'human', audience: ['@creator'] }] },
    });
    // Agents called in with @ were the source's; the continuation starts with its own agent.
    expect(next.params['agent:agent-1']).toBeUndefined();
    expect(next.params._authorization).toMatchObject({ level: 'maintainer' });
    expect((next.params._authorization as { capabilities: string[] }).capabilities).toContain('use-credential:item:cred_safe');
    // It is listed among the source's forks.
    expect((await f.api.getTaskView(owner, f.source.id))?.forkSummaries?.map((fork) => fork.id)).toEqual([next.id]);
    // The legacy single-agent route continues too.
    const legacy = await f.api.messageAgent(owner, f.source.id, 'And one more', 'do');
    expect(legacy.message).toBeUndefined();
    expect(legacy.continuedIn?.title).toBe('And one more');
    // Someone who cannot grant what the agent had is refused, not given less.
    await expect(f.api.postTaskMessage(await f.tokenFor('user:owner', []), f.source.id, { text: 'More' }))
      .rejects.toThrow(/cannot grant/);
    expect(f.started).toHaveLength(2);
    await f.store.close();
  });

  // auto-rubric#3 (2026-11-21): the source's agent had been approved, while it
  // ran, for the Fly token "for this task", and had stored the site's keys
  // itself. Neither is on its record, so its continuation asked for both again.
  it('a continuation keeps what its agent was granted while it ran', async () => {
    const f = await fixture();
    await f.store.saveView(f.source.id, f.landed);
    await f.store.kvSet(`vault:grant:${f.source.id}`, JSON.stringify([
      { cap: 'use-credential:item:cred_fly', grantedBy: 'user:owner', at: 1 }]));
    await f.store.kvSet('vault:items:org_personal', JSON.stringify([{ id: 'cred_site', type: 'env', label: 'Site keys',
      fields: ['env'], policy: { use: 'auto', reveal: 'ask' }, provenance: { source: 'agent', taskId: f.source.id, at: 1 },
      createdAt: 1, updatedAt: 1, frecencyUpdatedAt: 1 }]));
    await f.store.kvSet(`permission:grant:${f.source.id}`, JSON.stringify({ do: ['payment:write'], 'agent-1': ['github:actions:write'] }));
    const credentials = ['use-credential:item:cred_safe', 'use-credential:item:cred_fly', 'use-credential:item:cred_site'];
    const ended = await f.api.taskEndedGrants(await f.tokenFor('user:owner'), f.source.id);
    expect(ended).toMatchObject({ authorization: { level: 'maintainer' }, permissionGrants: ['payment:write'] });
    expect(ended.credentialGrants.sort()).toEqual([...credentials].sort());

    // Someone who cannot grant what the agent was approved for is refused, not given less.
    await expect(f.api.postTaskMessage(await f.tokenFor('user:owner', credentials), f.source.id, { text: 'More' }))
      .rejects.toThrow(/cannot grant payment:write/);
    await expect(f.api.postTaskMessage(await f.tokenFor('user:owner', ['payment:write']), f.source.id, { text: 'More' }))
      .rejects.toThrow(/cannot grant/);
    expect(f.started).toEqual([]);

    const posted = await f.api.postTaskMessage(await f.tokenFor('user:owner', [...credentials, 'payment:write']), f.source.id,
      { text: 'Now the next piece' });
    const next = (await f.store.getTask(posted.continuedIn!.id))!;
    expect((next.params._authorization as { capabilities: string[] }).capabilities).toEqual(expect.arrayContaining(credentials));
    // The main agent's approvals carry on; another agent's stay with the source.
    expect(await new PermissionRequests(f.store, 'org_personal').extensionCaps(next.id)).toEqual(['payment:write']);
    await f.store.close();
  });

  // 2026-11-23: the error fixer (#891) was switched to agent review, but each
  // bug's task carries on in a continuation of its own run, and every run made
  // before the switch had been reviewed by a person. A done task cannot be
  // edited, so the series' routes never reached a bug that came back.
  it('a run that holds a key of its series carries on reviewed and answered as the series says now', async () => {
    const f = await fixture();
    const agentReview = { layers: [{ kind: 'agent', maxRevisions: 3 }] };
    const series = await f.store.createTask({ projectId: f.project.id, title: 'Fix: {{summary}}', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'fix it', repeatable: true, triggerState: 'armed', confirm: agentReview, responder: { kind: 'agent' },
        triggers: [{ kind: 'event', type: 'app.error', recurring: true, concurrency: { key: '{{$key}}', mode: 'continue' } }] } as never });
    await f.store.updateTaskParams(f.source.id, { ...f.source.params, runOf: series.id } as never);
    await f.store.saveView(f.source.id, f.landed);
    await f.store.saveKeyedRun({ seriesId: series.id, key: 'checkout', projectId: f.project.id, organizationId: 'org_personal',
      state: 'run', seen: 1, taskId: f.source.id });
    const owner = await f.tokenFor('user:owner');

    const next = await f.api.continueTask(owner, f.source.id, { text: 'It came back' }, { followUpTriggers: [] });
    expect(next.params).toMatchObject({ runOf: series.id, confirm: agentReview, responder: { kind: 'agent' },
      computer: { cpu: 4, memoryMb: 8192 }, 'agent:do': { provider: 'mock', model: 'm1', resumeFrom: { taskId: f.source.id, role: 'do' } } });
    expect(await f.store.keyedRun(series.id, 'checkout')).toMatchObject({ taskId: next.id });

    // A route the series leaves to the project's defaults is left to them here too.
    const { confirm: _confirm, responder: _responder, ...unrouted } = (await f.store.getTask(series.id))!.params;
    await f.store.updateTaskParams(series.id, unrouted as never);
    await f.store.saveView(next.id, { ...f.landed, taskId: next.id });
    const after = await f.api.continueTask(owner, next.id, { text: 'Again' }, { followUpTriggers: [] });
    expect(after.params.confirm).toBeUndefined();
    expect(after.params.responder).toBeUndefined();

    // A task that holds no key is not the series' to route: it keeps its own.
    const loose = await f.store.createTask({ projectId: f.project.id, title: 'Loose run', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { ...f.source.params, runOf: series.id } as never });
    await f.store.saveView(loose.id, { ...f.landed, taskId: loose.id });
    const kept = await f.api.continueTask(owner, loose.id, { text: 'More' }, { followUpTriggers: [] });
    expect(kept.params.confirm).toEqual({ layers: [{ kind: 'human', audience: ['@creator'] }] });
    await f.store.close();
  });

  // andhbhakt.com#5 (2026-10-17): the source was archived when it finished, its
  // continuation copied `archived` and started out archived, and so never
  // showed in its creator's default list while it waited on them.
  it('a continuation starts out unarchived, though its finished source was archived', async () => {
    const f = await fixture();
    await f.store.saveView(f.source.id, f.landed);
    expect((await f.store.getTask(f.source.id))?.params.archived).toBe(true);
    const owner = await f.tokenFor('user:owner');
    const posted = await f.api.postTaskMessage(owner, f.source.id, { text: 'Now the next piece' });
    const next = (await f.store.getTask(posted.continuedIn!.id))!;
    expect(next.params.archived).toBeUndefined();
    // Nor can any caller create a task that starts out archived.
    const created = await f.api.createTask(owner, { projectId: f.project.id, workflow: 'software-dev',
      params: { prompt: 'x', archived: true } });
    expect((await f.store.getTask(created.id))?.params.archived).toBeUndefined();
    await f.store.close();
  });

  // A task keeps the payment defaults it started with. Once the defaults
  // move (a card added, a budget edited), the copied policy is an override,
  // and Continue asked an Administrator, who cannot move money, for
  // payment:write (the same refusal as funding-analysis#1, whose cause was
  // key order: tests/payment-policy-currency.test.ts).
  it('a continuation spends under the project’s current payment defaults, unless a payments manager continues it', async () => {
    const f = await fixture();
    await f.store.updateTaskParams(f.source.id, { ...f.source.params, paymentPolicy: { cardIds: [], budget: 0, currency: 'usd' } });
    await f.store.saveView(f.source.id, f.landed);
    await f.store.createCard({ id: 'card-1', provider: 'test', scope: 'organization', scopeId: 'org_personal',
      label: 'Card', cap: 10_000, available: 10_000, currency: 'usd', createdAt: Date.now() });
    const defaults = { cardIds: ['card-1'], budget: 0, currency: 'usd' };

    const member = await f.tokenFor('user:owner');
    const continued = await f.api.postTaskMessage(member, f.source.id, { text: 'Now the next piece' });
    expect((await f.store.getTask(continued.continuedIn!.id))?.params.paymentPolicy).toEqual(defaults);

    // Someone who may set budgets keeps the one the source ran under.
    const manager = await f.tokenFor('user:owner', ['use-credential:item:cred_safe', 'payment:write']);
    const kept = await f.api.postTaskMessage(manager, f.source.id, { text: 'And the one after' });
    expect((await f.store.getTask(kept.continuedIn!.id))?.params.paymentPolicy).toEqual({ cardIds: [], budget: 0, currency: 'usd' });
    await f.store.close();
  });

  it('while the approved proposal lands, the continuation starts from its unlanded branch', async () => {
    const f = await fixture();
    await f.store.saveView(f.source.id, { ...f.landed, stage: 'merge', status: 'waiting', waitingFor: { kind: 'github', detail: 'CI' } });
    const posted = await f.api.postTaskMessage(await f.tokenFor('user:owner'), f.source.id, { text: 'Meanwhile, the next piece' });
    const next = (await f.store.getTask(posted.continuedIn!.id))!;
    expect(next.params.base).toBe(`tavya/${f.source.id}`);
    expect(next.params._forkWorld).toMatchObject({ taskId: f.source.id, unpublished: true });
    expect(f.signals).toEqual([]);
    await f.store.close();
  });

  it('leaves everything else as it was: other agents, people waits, and events the platform delivers', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    // Landing waits on a person: the message goes to the agent, as that wait says.
    await f.store.saveView(f.source.id, { ...f.landed, stage: 'merge', status: 'waiting',
      waitingFor: { kind: 'human', audience: ['@creator'], detail: 'Send guidance to the Do agent.' }, actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }] });
    expect((await f.api.getTaskView(owner, f.source.id))?.actions.some((action) => action.label === 'Continue')).toBe(false);
    expect((await f.api.postTaskMessage(owner, f.source.id, { text: 'Fix the lockfile' })).continuedIn).toBeUndefined();
    expect(f.signals).toHaveLength(1);
    // While it lands: a message only for another agent, and a platform event, are not continuations.
    await f.store.saveView(f.source.id, { ...f.landed, stage: 'merge', status: 'waiting', waitingFor: { kind: 'github' } });
    expect((await f.api.postTaskMessage(owner, f.source.id, { text: 'Look', to: ['agent:agent-1'] })).continuedIn).toBeUndefined();
    const system = await f.tokenFor('system:triggers');
    expect((await f.api.postTaskMessage(system, f.source.id, { text: 'An event' })).continuedIn).toBeUndefined();
    expect(f.started).toEqual([]);
    await expect(f.api.continueTask(owner, f.source.id, { text: '   ' })).rejects.toThrow(/needs text/);
    await f.store.saveView(f.source.id, { ...f.landed, stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } });
    await expect(f.api.continueTask(owner, f.source.id, { text: 'go' })).rejects.toThrow(/whose Review was finished/);
    await f.store.close();
  });

  // nonvf#3 (2026-12-07): the owner had been talking with "Agent 1" in a
  // confirmed task's shared conversation. Once it was done, the console sent
  // their reply to agent:agent-1, which was not a continuation, so it went to
  // the closed run and came back as Temporal's "workflow execution already
  // completed".
  it('a message to another agent of a done task carries that agent on in a new task', async () => {
    const f = await fixture({ closed: true });
    await f.store.saveView(f.source.id, { ...f.landed, participants: [f.landed.participants[0],
      { ...f.landed.participants[1], spec: { provider: 'mock', model: 'helper-model', effort: 'high' } }] });
    await f.store.kvSet(`permission:grant:${f.source.id}`, JSON.stringify({ do: ['payment:write'], 'agent-1': ['github:actions:write'] }));
    const owner = await f.tokenFor('user:owner', ['use-credential:item:cred_safe', 'github:actions:write', 'payment:write']);

    const posted = await f.api.postTaskMessage(owner, f.source.id, { text: 'Agent 1, and the next lemma?', to: ['agent:agent-1'] });
    expect(posted.message).toBeUndefined();
    const next = (await f.store.getTask(posted.continuedIn!.id))!;
    expect(next.title).toBe('Agent 1, and the next lemma?');
    // That agent is the new task's own: its harness, model and session, with the task's settings.
    expect(next.params['agent:do']).toEqual({ provider: 'mock', model: 'helper-model', effort: 'high',
      resumeFrom: { taskId: f.source.id, role: 'agent-1' } });
    expect(next.params).toMatchObject({ target: 'release', computer: { cpu: 4, memoryMb: 8192 } });
    expect(next.params['agent:agent-1']).toBeUndefined();
    expect((next.params._authorization as { capabilities: string[] }).capabilities).toContain('use-credential:item:cred_safe');
    // What that agent was approved for carries on; the main agent's stays with the source.
    expect(await new PermissionRequests(f.store, 'org_personal').extensionCaps(next.id)).toEqual(['github:actions:write']);
    expect(f.signals).toEqual([]);

    // A reply that starts with "@Agent 1" and mentions a person too: the same.
    const mentioned = await f.api.postTaskMessage(owner, f.source.id, { text: '@Agent 1 one more', to: ['agent:agent-1', 'user:owner'] });
    expect((await f.store.getTask(mentioned.continuedIn!.id))!.params['agent:do']).toMatchObject({ resumeFrom: { role: 'agent-1' } });
    // message_agent, and the conversation route of older tasks, alike.
    const legacy = await f.api.messageAgent(owner, f.source.id, 'From the API', 'agent-1');
    expect((await f.store.getTask(legacy.continuedIn!.id))!.params['agent:do']).toMatchObject({ resumeFrom: { role: 'agent-1' } });
    const signalled = await f.api.signalFollowUp(owner, f.source.id, { text: 'From the signal route', role: 'agent-1' });
    expect((await f.store.getTask(signalled.continuedIn!.id))!.params['agent:do']).toMatchObject({ resumeFrom: { role: 'agent-1' } });
    const main = await f.api.signalFollowUp(owner, f.source.id, { text: 'The main agent' });
    expect((await f.store.getTask(main.continuedIn!.id))!.params['agent:do']).toMatchObject({ model: 'm1', resumeFrom: { role: 'do' } });
    expect(f.started).toHaveLength(5);
    expect(f.signals).toEqual([]);
    await expect(f.api.messageAgent(owner, f.source.id, 'Hello', 'agent-7')).rejects.toThrow(/Agent 7 is not an agent of this task/);
    await f.store.close();
  });

  it('a helper with an authority of its own carries that on, not the task’s', async () => {
    const f = await fixture({ closed: true });
    await f.store.updateTaskParams(f.source.id, { ...f.source.params, _agentAuthorization: { 'agent-1': {
      level: 'developer', scope: 'projects', projectIds: [f.project.id], capabilities: ['task:read', 'use-credential:item:cred_helper'],
      credentialPolicies: { cred_helper: { reveal: 'never' } }, requested: {} } } } as never);
    await f.store.saveView(f.source.id, f.landed);
    const source = (await f.store.getTask(f.source.id))!;
    const { endedTaskGrants } = await import('../src/platform/task-authority.js');
    expect(await endedTaskGrants(f.store, undefined, source, 'agent-1')).toEqual({
      authorization: { level: 'developer', scope: 'projects', projectIds: [f.project.id] },
      credentialGrants: ['use-credential:item:cred_helper'], credentialPolicies: { cred_helper: { reveal: 'never' } }, permissionGrants: [] });
    await f.store.close();
  });

  it('a finished task says plainly what it cannot take, and what to do instead', async () => {
    const f = await fixture({ closed: true });
    await f.store.saveView(f.source.id, f.landed);
    const owner = await f.tokenFor('user:owner');
    const refused = async (work: Promise<unknown>, words: RegExp, status = 409) => {
      const error = await work.then(() => undefined, (e: unknown) => e as { message: string; status?: number });
      expect(error?.message).toMatch(words);
      expect(error?.message).not.toMatch(/already completed|workflow execution/i);
      expect(error?.status).toBe(status);
    };
    // Addressed to no agent, to several, or calling a new one in.
    await refused(f.api.postTaskMessage(owner, f.source.id, { text: 'FYI', to: ['user:owner'] }),
      /^This task is finished: message one of its agents to carry on in a new task\.$/);
    await refused(f.api.postTaskMessage(owner, f.source.id, { text: 'Both', to: ['agent:do', 'agent:agent-1'] }), /message just one of its agents/, 400);
    await refused(f.api.postTaskMessage(owner, f.source.id, { text: 'Join', to: ['agent:agent-2'], agents: { 'agent-2': { provider: 'mock' } } }),
      /message one of its agents/);
    // What does not continue (the platform's events, the task's own agents) reaches no closed run either.
    await refused(f.api.postTaskMessage(await f.tokenFor('system:triggers'), f.source.id, { text: 'An event' }), /This task is finished/);
    const own = (await f.tokens.mint({ taskId: f.source.id, profileId: 'test', role: 'do', principal: 'user:owner',
      ceiling: ['*'], grantorCaps: ['*'], projectId: f.project.id })).token;
    await refused(f.api.messageAgent(own, f.source.id, 'Note to self', 'agent-1'), /This task is finished/);
    // Decisions, Retry and settings on the closed run.
    await refused(f.api.signalTask(owner, f.source.id, 'retry'), /^This task is finished: there is nothing to retry\.$/);
    await refused(f.api.signalTask(owner, f.source.id, 'confirm'), /^This task is finished: it can no longer act on this\.$/);
    await refused(f.api.setTaskAuthorization(owner, f.source.id, 'maintainer'), /This task is finished/);
    // Cancel stays what it was: idempotent, and the result is kept.
    await f.api.signalTask(owner, f.source.id, 'cancel');
    expect((await f.store.getTask(f.source.id))?.lastView?.status).toBe('done');
    expect(f.started).toEqual([]);

    // A task finished by hand, or cancelled, has no Continue: Fork from here.
    await f.store.saveView(f.source.id, { ...f.landed, state: { manuallyDoneFrom: 'review' } });
    await refused(f.api.postTaskMessage(owner, f.source.id, { text: 'More', to: ['agent:agent-1'] }),
      /^This task is finished: to carry on, use Fork from here on one of its messages\.$/);
    await f.store.saveView(f.source.id, { ...f.landed, stage: 'cancelled', status: 'cancelled' });
    await refused(f.api.postTaskMessage(owner, f.source.id, { text: 'More' }), /^This task was cancelled: to carry on, use Fork from here/);
    await refused(f.api.signalFollowUp(owner, f.source.id, { text: 'More', role: 'do' }), /^This task was cancelled/);

    // A task that should still be running and whose run is not found is a
    // routing bug (a stale _workflowRunId): said plainly, and reported (500).
    await f.store.saveView(f.source.id, { ...f.landed, stage: 'do', status: 'waiting', waitingFor: { kind: 'human' },
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }] });
    await refused(f.api.postTaskMessage(owner, f.source.id, { text: 'Hello' }), /could not reach this task/, 500);
    await f.store.close();
  });
});
