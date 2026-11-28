import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { TriggerScheduler, createTriggerFire } from '../src/platform/trigger-scheduler.js';
import { connectLiveAuthority } from '../src/platform/tokens.js';
import { AppGrants } from '../src/auth/app-grants.js';
import { SignOutEverywhere } from '../src/platform/sign-out-everywhere.js';

/**
 * task_mwhwdr1i47e5d65f20 (2026-11-15), end to end: "Run again" on a series
 * made a run whose human delegation was derived from the series'. The person
 * deleted the series while the run worked; the run's next turn failed
 * "invalid, expired, or task-mismatched human delegation" and stopped for
 * them. Its next turn here is started by no person (a system follow-up), so
 * nobody's presence renews anything: the run must simply keep acting for them.
 */
describe('a run of a deleted series', () => {
  let h: Harness;
  const previous = { floor: process.env.KARMAX_AGENT_MIN_FREE_MB, load: process.env.KARMAX_AGENT_MAX_LOAD_FACTOR };

  beforeAll(async () => {
    process.env.KARMAX_AGENT_MIN_FREE_MB = '0';
    process.env.KARMAX_AGENT_MAX_LOAD_FACTOR = '0';
    h = await bootHarness('mock');
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
    for (const [name, value] of [['KARMAX_AGENT_MIN_FREE_MB', previous.floor], ['KARMAX_AGENT_MAX_LOAD_FACTOR', previous.load]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  it('keeps acting for its person on its next turn', async () => {
    const repo = await h.makeRepo('delegation-lapse');
    const project = await h.store.createProject('Series', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const person = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, project.organizationId)).token;
    const series = await h.api.createTask(person, { projectId: project.id, title: 'Monthly', draft: true,
      params: { 'agent:do': { provider: 'mock' } }, prompt: '@incomplete' } as any);
    const delegation = (await h.tokens.delegateHuman(person, { taskId: series.id, organizationId: project.organizationId }))!;
    const stored = (await h.store.getTask(series.id))!.params;
    await h.store.updateTaskParams(series.id, { ...stored, repeatable: true, _authorization: { ...stored._authorization as object,
      principal: 'user:a', scope: 'organization', organizationId: project.organizationId, delegationId: delegation.id,
      capabilities: ['task:*', 'project:read', 'signal-completion', 'merge-into:*'] } });

    const { startedTaskId: run } = await h.api.runAgain(person, series.id);
    const minted = async (count: number) => vi.waitFor(async () => {
      const events = await h.store.eventsSince(run, 0);
      expect(events.filter((event) => event.type === 'token.minted').length).toBeGreaterThanOrEqual(count);
      expect(events.some((event) => event.type === 'turn.result' && events.indexOf(event) > events.findLastIndex((e) => e.type === 'token.minted')))
        .toBe(true);
      return events;
    }, { timeout: 90_000, interval: 250 });
    await minted(1);
    const runDelegation = ((await h.store.getTask(run))!.params._authorization as { delegationId: string }).delegationId;
    expect(runDelegation).not.toBe(delegation.id);

    await h.api.deleteTask(person, series.id);
    await h.store.purgeHumanDelegations();
    expect(await h.store.getTask(series.id)).toBeUndefined();

    const system = (await h.tokens.mintPrincipal('system:test', ['*'])).token;
    await h.api.signalTask(system, run, 'followUp', '@incomplete again');
    await minted(2);
    const view = (await h.store.getTask(run))!.lastView!;
    expect(view.status).not.toBe('blocked');
    expect(String(view.error ?? '')).not.toMatch(/delegation|permission to act/);
    // The same delegation, handed up when its series' went.
    expect(((await h.store.getTask(run))!.params._authorization as { delegationId: string }).delegationId).toBe(runDelegation);
  }, 180_000);

  // #1078/#1080 (2026-11-28), end to end, with production's live check on every
  // mint: an armed series whose delegation the sweep deleted when the old 30 days
  // ran out. An event's run, and a run already stopped on it, both work as their
  // person — the first at once, the second once boot's repair retries it.
  it('runs the events of a series whose delegation lapsed by the old clock, and resumes a run that stopped on it', async () => {
    connectLiveAuthority(h.tokens, h.authorization);
    const scheduler = new TriggerScheduler({ store: h.store, bus: h.bus, fire: createTriggerFire(h.api, h.tokens), inboxSweepMs: 0, reconcileMs: 0 });
    h.api.setTriggerArmer(scheduler);
    try {
      const repo = await h.makeRepo('series-lapse');
      const project = await h.store.createProject('Repair', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
      await h.store.setProjectMembership(project.id, { kind: 'user', userId: 'a' }, 'owner');
      const person = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, project.organizationId)).token;
      const series = await h.api.createTask(person, { projectId: project.id, title: 'Repair GitHub workflow {{workflow}}', draft: true,
        params: { 'agent:do': { provider: 'mock' } }, prompt: '@incomplete' } as any);
      const delegation = (await h.tokens.delegateHuman(person, { taskId: series.id, organizationId: project.organizationId }))!;
      const stored = (await h.store.getTask(series.id))!.params;
      const grant = { ...stored._authorization as object, principal: 'user:a', scope: 'organization', organizationId: project.organizationId,
        delegationId: delegation.id, capabilities: ['task:*', 'project:read', 'signal-completion', 'merge-into:*'] };
      await h.store.updateTaskParams(series.id, { ...stored, draft: undefined, repeatable: true, triggerState: 'armed',
        triggers: [{ kind: 'event', type: 'github.workflow.failed', recurring: true }], _authorization: grant });
      await h.store.db.prepare('DELETE FROM human_delegations WHERE id=?').run(delegation.id);
      await scheduler.start();

      const turned = (run: string) => vi.waitFor(async () => {
        const events = await h.store.eventsSince(run, 0);
        expect(events.some((e) => e.type === 'token.minted')).toBe(true);
        expect(events.some((e) => e.type === 'turn.result')).toBe(true);
      }, { timeout: 90_000, interval: 250 });

      const { event } = await h.store.recordProjectEvent({ organizationId: project.organizationId!, projectId: project.id, source: 'github',
        type: 'github.workflow.failed', key: 'run-46172427692-2', occurredAt: Date.now(), receivedAt: Date.now(), origin: 'external', hops: 0,
        payload: { workflow: 'Production check', headSha: '5b7d3421' } });
      scheduler.projectEventRecorded(event);
      await scheduler.drain();
      const [run] = await h.store.runsOf(series.id);
      expect(run?.title).toBe('Repair GitHub workflow Production check');
      await turned(run!.id);
      const view = (await h.store.getTask(run!.id))!.lastView!;
      expect(view.status).not.toBe('blocked');
      expect(String(view.error ?? '')).not.toMatch(/permission to act|delegation/);

      // A run stranded as #1078 was: stopped for its person on a lapsed delegation
      // (here, while its grant is off the record, so nothing restores it yet).
      const { startedTaskId: stranded } = await h.api.runAgain(person, series.id);
      await turned(stranded);
      const purged = (await h.tokens.delegateHuman(person, { taskId: stranded, organizationId: project.organizationId }))!;
      await h.store.db.prepare('DELETE FROM human_delegations WHERE id=?').run(purged.id);
      const recorded = (await h.store.getTask(stranded))!.params._authorization as Record<string, unknown>;
      await h.store.patchTaskParams(stranded, { _authorization: { ...recorded, delegationId: purged.id, capabilities: null } });
      const system = (await h.tokens.mintPrincipal('system:test', ['*'])).token;
      await h.api.signalTask(system, stranded, 'followUp', '@incomplete again');
      await vi.waitFor(async () => expect((await h.store.getTask(stranded))?.lastView?.status).toBe('blocked'), { timeout: 90_000, interval: 250 });
      expect((await h.store.getTask(stranded))!.lastView!.error).toMatch(/permission to act for the person who authorized it/);
      await h.store.patchTaskParams(stranded, { _authorization: { ...recorded, delegationId: purged.id } });
      const minted = (await h.store.eventsSince(stranded, 0)).filter((e) => e.type === 'token.minted').length;

      const repaired = await h.api.repairLapsedDelegations();
      expect(repaired.retried).toContain(stranded);
      await vi.waitFor(async () => expect((await h.store.eventsSince(stranded, 0)).filter((e) => e.type === 'token.minted').length)
        .toBeGreaterThan(minted), { timeout: 90_000, interval: 250 });
      await vi.waitFor(async () => expect((await h.store.getTask(stranded))?.lastView?.status).not.toBe('blocked'), { timeout: 90_000, interval: 250 });
    } finally {
      await scheduler.stop();
      h.tokens.connectPersonAuthority(async () => true);
    }
  }, 180_000);

  // Sign out everywhere (wiki features/sign-out-everywhere), end to end: a run
  // of a series at work stops at its next mint, naming who and why, asks
  // nobody of its own (its series stands for it), and carries on — retried —
  // once its person authorizes the series again.
  it('stops a working run at its next mint when its person signs out everywhere, and carries it on with its series', async () => {
    const repo = await h.makeRepo('sign-out-everywhere');
    const project = await h.store.createProject('Everywhere', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    await h.store.setProjectMembership(project.id, { kind: 'user', userId: 'a' }, 'owner');
    h.store.connectUserNames(() => [{ id: 'a', name: 'Ada' }]);
    const person = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, project.organizationId)).token;
    const series = await h.api.createTask(person, { projectId: project.id, title: 'Weekly', draft: true,
      params: { 'agent:do': { provider: 'mock' } }, prompt: '@incomplete' } as any);
    const stored = (await h.store.getTask(series.id))!.params;
    await h.store.updateTaskParams(series.id, { ...stored, draft: undefined, repeatable: true });
    await h.api.setTaskAuthorization(person, series.id, 'maintainer');
    const { startedTaskId: run } = await h.api.runAgain(person, series.id);
    const minted = (count: number) => vi.waitFor(async () => {
      const events = await h.store.eventsSince(run, 0);
      expect(events.filter((event) => event.type === 'token.minted').length).toBeGreaterThanOrEqual(count);
      expect(events.some((event) => event.type === 'turn.result' && events.indexOf(event) > events.findLastIndex((e) => e.type === 'token.minted'))).toBe(true);
    }, { timeout: 90_000, interval: 250 });
    await minted(1);

    const result = await new SignOutEverywhere({ store: h.store, api: h.api, grants: new AppGrants(h.store) }).run({ userId: 'a', by: 'user:a' });
    expect(result.stopped).toEqual(expect.arrayContaining([series.id, run]));
    const system = (await h.tokens.mintPrincipal('system:test', ['*'])).token;
    await h.api.signalTask(system, run, 'followUp', '@incomplete again');
    await vi.waitFor(async () => expect((await h.store.getTask(run))?.lastView?.status).toBe('blocked'), { timeout: 90_000, interval: 250 });
    expect((await h.store.getTask(run))!.lastView!.error).toMatch(/was revoked by Ada \(signed out everywhere\)/);
    // No ask of its own: the series is the one row in For me.
    expect((await h.store.listInbox('a', project.organizationId!)).filter((item) => item.taskId === run && item.actionable)).toEqual([]);

    const before = (await h.store.eventsSince(run, 0)).filter((e) => e.type === 'token.minted').length;
    const again = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, project.organizationId)).token;
    await h.api.setTaskAuthorization(again, series.id, 'maintainer');
    await minted(before + 1);
    const view = (await h.store.getTask(run))!.lastView!;
    expect(view.status).not.toBe('blocked');
    expect(String(view.error ?? '')).not.toMatch(/revoked/);
  }, 180_000);

  // The review of #1088: Authorize again undoes what the sign-out did. An armed
  // series is disarmed by it (an event then starts nothing) and armed again by
  // authorizing it again, in the same click: the next event starts a run.
  it('arms again a series the sign-out disarmed when it is authorized again, and its next event starts a run', async () => {
    connectLiveAuthority(h.tokens, h.authorization);
    const scheduler = new TriggerScheduler({ store: h.store, bus: h.bus, fire: createTriggerFire(h.api, h.tokens), inboxSweepMs: 0, reconcileMs: 0 });
    h.api.setTriggerArmer(scheduler);
    try {
      const repo = await h.makeRepo('sign-out-rearm');
      const project = await h.store.createProject('Rearm', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
      await h.store.setProjectMembership(project.id, { kind: 'user', userId: 'a' }, 'owner');
      h.store.connectUserNames(() => [{ id: 'a', name: 'Ada' }]);
      const person = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, project.organizationId)).token;
      const series = await h.api.createTask(person, { projectId: project.id, title: 'On deploy', draft: true,
        params: { 'agent:do': { provider: 'mock' }, repeatable: true, triggers: [{ kind: 'event', type: 'deploy.done', recurring: true }] },
        prompt: '@incomplete' } as any);
      await h.api.setTaskAuthorization(person, series.id, 'maintainer');
      await scheduler.start();
      await h.api.queueTask(person, series.id);
      expect((await h.store.getTask(series.id))!.params.triggerState).toBe('armed');
      const deploy = async (key: string) => {
        const { event } = await h.store.recordProjectEvent({ organizationId: project.organizationId!, projectId: project.id, source: 'test',
          type: 'deploy.done', key, occurredAt: Date.now(), receivedAt: Date.now(), origin: 'external', hops: 0, payload: {} });
        scheduler.projectEventRecorded(event);
        await scheduler.drain();
      };

      await new SignOutEverywhere({ store: h.store, api: h.api, grants: new AppGrants(h.store) }).run({ userId: 'a', by: 'user:a' });
      await deploy('deploy-1');
      expect(await h.store.runsOf(series.id)).toEqual([]);

      const again = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, project.organizationId)).token;
      await h.api.setTaskAuthorization(again, series.id, 'maintainer');
      expect((await h.store.getTask(series.id))!.params).toMatchObject({ triggerState: 'armed' });
      await deploy('deploy-2');
      const [run] = await h.store.runsOf(series.id);
      expect(run).toBeDefined();
      await vi.waitFor(async () => {
        const events = await h.store.eventsSince(run!.id, 0);
        expect(events.some((e) => e.type === 'token.minted')).toBe(true);
        expect(events.some((e) => e.type === 'turn.result')).toBe(true);
      }, { timeout: 90_000, interval: 250 });
      expect(String((await h.store.getTask(run!.id))!.lastView?.error ?? '')).not.toMatch(/revoked|permission to act/);
    } finally {
      await scheduler.stop();
      h.tokens.connectPersonAuthority(async () => true);
    }
  }, 180_000);
});
