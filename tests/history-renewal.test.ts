import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootHarness, Harness } from './helpers/harness.js';
import { queryLiveView } from '../src/platform/live-view.js';
import { reconcileTasks } from '../src/platform/reconcile.js';
import { HistoryGuard, TEMPORAL_HISTORY_LIMIT, lastRenewalKey } from '../src/platform/history-guard.js';

// #1902 (2027-01-01), on real Temporal, store and API with the mock agent: a
// run near Temporal's history limit is started again from its stored state by
// the history guard (src/platform/history-guard.ts), and one Temporal ended at
// the limit is recovered by the reconcile sweep, without a person. What the
// guard decides from is a run's size; here it is told one near the limit.

describe('a run near or at its history limit', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  const reports: any[] = [];
  let guard: HistoryGuard;
  /** Called while a renewal holds the task's messages for its new run. */
  let duringRenewal: ((taskId: string) => Promise<void>) | undefined;
  beforeAll(async () => {
    h = await bootHarness('mock');
    gateway = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
    guard = new HistoryGuard({
      kvGet: (key) => h.store.kvGet(key), kvSet: async (key, value) => { await h.store.kvSet(key, value); },
      appendEvent: (event) => h.store.appendEvent(event),
      renew: async (taskId, runId) => {
        const renewing = h.api.renewTaskRun(taskId, runId);
        if (duringRenewal) {
          await expect.poll(() => h.api.renewing(taskId), { timeout: 10_000, interval: 5 }).toBe(true);
          await duringRenewal(taskId);
        }
        return renewing;
      },
      recover: (taskId) => h.api.recoverEndedRun(taskId),
      report: (input) => void reports.push(input),
    });
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    await gateway?.close();
    await h?.stop();
  });

  /** Longer than an interactive move waits for a run's live view (QUERY_TIMEOUT_MS, 3 s). */
  const COLD_REPLAY_MS = 4_500;
  const near = (runId: string) => ({ runId, events: Math.ceil(0.8 * TEMPORAL_HISTORY_LIMIT.events), bytes: 1_000 });

  it('starts it again from its stored state, keeping its question, and a message said meanwhile reaches the new run', async () => {
    const repo = await h.makeRepo('history-renewal');
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, 'org_personal')).token;
    const project = await h.store.createProject('History renewal', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await h.api.createTask(token, { projectId: project.id, workflow: 'software-dev',
      prompt: '@say Started.\n@pause :: input -- Shall I go on?', params: { confirm: { layers: [] } } });
    const handle = () => h.client.workflow.getHandle(task.id);
    const live = () => queryLiveView(handle());
    // Asked, live and as the store (which the sweep reads) holds it.
    const asked = (question: string) => expect.poll(async () => {
      const views = [await live().catch(() => undefined), (await h.store.getTask(task.id))?.lastView];
      return views.every((view) => view?.stage === 'do' && view.waitingFor?.kind === 'human' && view.waitingFor.detail === question && !view.agentTurn);
    }, { timeout: 60_000, interval: 100 }).toBe(true);
    await asked('Shall I go on?');
    const before = (await h.store.taskSnapshotAsync(task.id))!.messages.map((m) => m.id);
    const { runId } = await handle().describe();
    const stored = (await h.store.getTask(task.id))!;

    // A person's message arrives while the run is being renewed: it is kept, not sent to the stopping run.
    let kept: any;
    duringRenewal = async (id) => {
      kept = await h.api.signalTask(token, id, 'followUp', '@say Heard you.\n@pause :: input -- Anything else?');
    };
    try {
      expect(await guard.observe(stored, (await h.store.getTask(task.id))!.lastView!, near(runId))).toBe(true);
    } finally { duringRenewal = undefined; }
    expect(kept).toMatchObject({ queued: true });

    // A new run of the same task…
    const renewed = (await handle().describe()).runId;
    expect(renewed).not.toBe(runId);
    expect((await h.client.workflow.getHandle(task.id, runId).describe()).status.name).not.toBe('RUNNING');
    // …took the kept message and its agent answered it, with the whole conversation before it.
    await expect.poll(async () => (await h.store.taskSnapshotAsync(task.id))?.messages.some((m) => m.role === 'agent' && m.text === 'Heard you.'),
      { timeout: 60_000, interval: 100 }).toBe(true);
    await asked('Anything else?');
    const after = (await h.store.taskSnapshotAsync(task.id))!.messages.map((m) => m.id);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(h.api.renewing(task.id)).toBe(false);
    const renewedEvent = (await h.store.eventsSince(task.id, 0)).find((e) => e.type === 'workflow.history-renewed');
    expect(renewedEvent?.payload).toMatchObject({ runId, stage: 'do', status: 'waiting' });
    expect(reports).toEqual([]);

    // A run waiting for a person and renewed then keeps asking the same question.
    // (Hours later: a task renewed minutes ago is not renewed again.)
    await h.store.kvDelete(lastRenewalKey(task.id));
    const { runId: asking } = await handle().describe();
    expect(await guard.observe(stored, (await h.store.getTask(task.id))!.lastView!, near(asking))).toBe(true);
    await expect.poll(async () => (await handle().describe()).runId, { timeout: 30_000, interval: 100 }).not.toBe(asking);
    await asked('Anything else?');
    await h.api.signalTask(token, task.id, 'followUp', '@say Still here.\n@pause :: input -- Done?');
    await asked('Done?');
    await expect.poll(async () => (await h.store.taskSnapshotAsync(task.id))?.messages.some((m) => m.role === 'agent' && m.text === 'Still here.'),
      { timeout: 30_000, interval: 100 }).toBe(true);
    await handle().signal('cancel').catch(() => undefined);
  }, 240_000);

  it('renews a run that must first replay its whole history to answer, as every large run must after a deploy', async () => {
    // tavya-error 22d2103d3d140e3e (2027-01-01): a run of 21,023 events / 39 MB
    // not in the worker's cache replayed for 25-36 s before it could answer a
    // query; the renewal read it within an interactive move's 3 s and failed,
    // after the deploy and every 15 minutes after. Here the run's first query
    // takes longer than that bound and then ends as the server ends one it
    // waited 30 s for while the worker replays; the next one is answered.
    const repo = await h.makeRepo('history-renewal-cold');
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, 'org_personal')).token;
    const project = await h.store.createProject('History renewal cold', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await h.api.createTask(token, { projectId: project.id, workflow: 'software-dev',
      prompt: '@say Waiting.\n@pause :: input -- Go on?', params: { confirm: { layers: [] } } });
    const handle = () => h.client.workflow.getHandle(task.id);
    await expect.poll(async () => {
      const views = [await queryLiveView(handle()).catch(() => undefined), (await h.store.getTask(task.id))?.lastView];
      return views.every((v) => v?.waitingFor?.kind === 'human' && v.waitingFor.detail === 'Go on?' && !v.agentTurn);
    }, { timeout: 60_000, interval: 100 }).toBe(true);
    const { runId } = await handle().describe();
    const reported = reports.length;
    const workflows = h.client.workflow as any;
    const getHandle = workflows.getHandle;
    let cold = true;
    workflows.getHandle = (...args: any[]) => {
      const real = getHandle.apply(workflows, args);
      if (args[0] !== task.id) return real;
      const slow = Object.create(real);
      slow.query = async (name: string, ...rest: any[]) => {
        if (name === 'view' && cold) {
          // What the server answers a query the worker was too slow for
          // (measured: after 30 s, the worker still replaying).
          await new Promise((resolve) => setTimeout(resolve, COLD_REPLAY_MS));
          cold = false;
          throw Object.assign(new Error('Failed to query Workflow'), { cause: Object.assign(
            new Error('4 DEADLINE_EXCEEDED: query timed out before a worker could process it'), { code: 4 }) });
        }
        return real.query(name, ...rest);
      };
      return slow;
    };
    try {
      expect(await guard.observe((await h.store.getTask(task.id))!, (await h.store.getTask(task.id))!.lastView!, near(runId))).toBe(true);
    } finally { workflows.getHandle = getHandle; }
    expect(reports.slice(reported)).toEqual([]);
    expect((await handle().describe()).runId).not.toBe(runId);
    await expect.poll(async () => (await queryLiveView(handle()).catch(() => undefined))?.waitingFor?.detail,
      { timeout: 60_000, interval: 100 }).toBe('Go on?');
    await handle().signal('cancel').catch(() => undefined);
  }, 180_000);

  it('recovers a run Temporal ended at its history limit, at the next reconcile sweep', async () => {
    const repo = await h.makeRepo('history-recovery');
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, 'org_personal')).token;
    const project = await h.store.createProject('History recovery', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await h.api.createTask(token, { projectId: project.id, workflow: 'software-dev',
      prompt: '@say Working.\n@pause :: input -- Ready?', params: { confirm: { layers: [] } } });
    const handle = () => h.client.workflow.getHandle(task.id);
    await expect.poll(async () => (await queryLiveView(handle()).catch(() => undefined))?.waitingFor?.kind,
      { timeout: 60_000, interval: 100 }).toBe('human');
    // Stored, as a run that waited a while has (what a terminated run had not yet published is gone with it).
    await expect.poll(async () => (await h.store.taskSnapshotAsync(task.id))?.messages.some((m) => m.role === 'agent' && m.text === 'Working.'),
      { timeout: 30_000, interval: 100 }).toBe(true);
    const { runId } = await handle().describe();
    // What Temporal does at 51,200 events or 50 MB: terminate, running nothing in the workflow.
    await h.client.workflow.getHandle(task.id, runId).terminate('Workflow history size exceeds limit.');
    await reconcileTasks(h.store, h.client, {
      running: async () => undefined,
      historyLimit: async (t, view, ended) => { await guard.terminated(t, view, ended); },
    });
    const recovered = await handle().describe();
    expect(recovered.runId).not.toBe(runId);
    expect(recovered.status.name).toBe('RUNNING');
    const events = await h.store.eventsSince(task.id, 0);
    expect(events.find((e) => e.type === 'workflow.history-recovered')?.payload).toMatchObject({ runId });
    // It goes on in Do from its conversation and world, told why…
    const texts = async () => (await h.store.taskSnapshotAsync(task.id))?.messages.map((m) => `${m.role}: ${m.text}`) ?? [];
    await expect.poll(texts, { timeout: 60_000, interval: 100 }).toEqual(expect.arrayContaining([
      'agent: Working.', expect.stringMatching(/^user: .*recovered this task .*history size exceeds limit/)]));
    expect((await h.store.getTask(task.id))?.lastView?.status).not.toBe('failed');
    // …and keeps working: a message is answered.
    await expect.poll(async () => (await queryLiveView(handle()).catch(() => undefined))?.actions?.some((a) => a.name === 'followUp'),
      { timeout: 60_000, interval: 100 }).toBe(true);
    await h.api.signalTask(token, task.id, 'followUp', '@say Back at it.\n@pause :: input -- Next?');
    await expect.poll(texts, { timeout: 60_000, interval: 100 }).toContain('agent: Back at it.');
    await handle().signal('cancel').catch(() => undefined);
  }, 180_000);
});
