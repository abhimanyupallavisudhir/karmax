import { describe, expect, it } from 'vitest';
import { WorkflowFailedError } from '@temporalio/client';
import { TerminatedFailure } from '@temporalio/common';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { MANIFESTS } from '../src/contrib/manifests.js';
import { reconcileTasks } from '../src/platform/reconcile.js';
import { HistoryGuard, RENEW_AT, RENEW_ANYWAY_AT, RENEW_MIN_INTERVAL_MS, RENEW_RETRY_MS, TEMPORAL_HISTORY_LIMIT, endedAtHistoryLimit, historyShare }
  from '../src/platform/history-guard.js';
import { queryLiveViewBy, queryTimedOutOnServer } from '../src/platform/live-view.js';
import { CreditWaker, CLEARLY_ENOUGH_MICROS, RETRY_GAP_MS } from '../src/world/credit-waker.js';
import type { TaskView } from '../src/domain/types.js';

// #1902 (2027-01-01): the net under every task workflow's own history bounds
// (src/platform/history-guard.ts), and the credit waker that lets a wait for
// credit back off without making anyone wait longer (src/world/credit-waker.ts).

const task = { id: 'task_guarded', projectId: 'proj' };
const view = (over: Partial<TaskView> = {}): TaskView => ({ taskId: task.id, title: 'T', workflow: 'software-dev', stage: 'review',
  status: 'blocked', messages: [], actions: [], state: {}, updatedAt: 1, ...over } as TaskView);
const share = (fraction: number) => ({ runId: 'run-1', events: Math.ceil(fraction * TEMPORAL_HISTORY_LIMIT.events), bytes: 0 });

function guard(over: { renew?: () => Promise<boolean>; recover?: () => Promise<void> } = {}) {
  const kv = new Map<string, string>();
  const events: any[] = [];
  const reports: any[] = [];
  const calls: string[] = [];
  let now = 1_000_000;
  const g = new HistoryGuard({
    kvGet: async (key) => kv.get(key), kvSet: async (key, value) => void kv.set(key, value),
    appendEvent: async (event) => void events.push(event),
    renew: async (taskId, runId) => { calls.push(`renew:${taskId}:${runId}`); return over.renew ? over.renew() : true; },
    recover: async (taskId) => { calls.push(`recover:${taskId}`); await over.recover?.(); },
    report: (input) => void reports.push(input),
    now: () => now,
  });
  return { g, kv, events, reports, calls, advance: (ms: number) => { now += ms; } };
}

describe('history guard', () => {
  it('measures a run by the larger of its shares of either limit', () => {
    expect(historyShare({ events: 25_600, bytes: 0 })).toBe(0.5);
    expect(historyShare({ events: 0, bytes: 25 * 1024 * 1024 })).toBe(0.5);
    expect(historyShare({ events: 5_120, bytes: 40 * 1024 * 1024 })).toBe(0.8);
    expect(endedAtHistoryLimit('workflow terminated: Workflow history size exceeds limit.')).toBe(true);
    expect(endedAtHistoryLimit('workflow terminated: Workflow history count exceeds limit.')).toBe(true);
    expect(endedAtHistoryLimit('workflow terminated: Task moved to do')).toBe(false);
  });

  it('renews a quiet run past half of a limit, once, and says so', async () => {
    const { g, events, calls } = guard();
    expect(await g.observe(task, view(), share(RENEW_AT - 0.01))).toBe(false);
    expect(await g.observe(task, view(), share(RENEW_AT + 0.01))).toBe(true);
    expect(calls).toEqual(['renew:task_guarded:run-1']);
    expect(events).toMatchObject([{ taskId: task.id, type: 'workflow.history-renewed', payload: { runId: 'run-1', stage: 'review', status: 'blocked' } }]);
    // The next sweep sees the same run (its successor is pinned already): once is enough.
    expect(await g.observe(task, view(), share(RENEW_AT + 0.02))).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('lets an agent finish its turn unless the run is past three quarters', async () => {
    const { g, calls } = guard();
    const working = view({ status: 'active', agentTurn: { turnId: 't', role: 'do', state: 'running' } });
    expect(await g.observe(task, working, share(0.6))).toBe(false);
    const calledAgent = view({ status: 'waiting', participants: [{ key: 'agent-2', state: 'running' } as any] });
    expect(await g.observe(task, calledAgent, share(0.6))).toBe(false);
    expect(calls).toEqual([]);
    expect(await g.observe(task, working, share(RENEW_ANYWAY_AT + 0.01))).toBe(true);
    expect(calls).toEqual(['renew:task_guarded:run-1']);
  });

  it('does not renew a task again within hours: a new run that starts this large would be no smaller', async () => {
    const { g, calls, reports, advance } = guard();
    expect(await g.observe(task, view(), share(0.6))).toBe(true);
    advance(60_000);
    expect(await g.observe(task, view(), { ...share(0.6), runId: 'run-2' })).toBe(false);
    expect(calls).toHaveLength(1);
    expect(String(reports[0]?.error.message)).toMatch(/within 1 minutes of being renewed.*too large to carry/);
    advance(RENEW_MIN_INTERVAL_MS);
    expect(await g.observe(task, view(), { ...share(0.6), runId: 'run-3' })).toBe(true);
  });

  it('records nothing when the run had already moved on', async () => {
    const { g, events } = guard({ renew: async () => false });
    expect(await g.observe(task, view(), share(0.8))).toBe(false);
    expect(events).toEqual([]);
  });

  it('reports a renewal that failed, and tries again later, not every minute', async () => {
    let failing = true;
    const { g, events, reports, calls, advance } = guard({ renew: async () => { if (failing) throw new Error('the live workflow stage is unavailable'); return true; } });
    expect(await g.observe(task, view(), share(0.8))).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['workflow.history-renewal-failed']);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ kind: 'sweep', taskId: task.id, projectId: 'proj' });
    expect(String(reports[0].error.message)).toMatch(/Could not renew run run-1 at 80% of Temporal's history limit.*unavailable/);
    advance(60_000);
    expect(await g.observe(task, view(), share(0.8))).toBe(false);
    expect(calls).toHaveLength(1);
    failing = false;
    advance(RENEW_RETRY_MS);
    expect(await g.observe(task, view(), share(0.8))).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('renews in the background for the sweep, which a slow renewal does not hold up, and starts no second one meanwhile', async () => {
    // A renewal may wait minutes for a cold replay (tavya-error 22d2103d3d140e3e):
    // the reconcile sweep goes on, and leaves the run to the guard until it ends.
    let finish!: (renewed: boolean) => void;
    const { g, events, calls } = guard({ renew: () => new Promise<boolean>((resolve) => { finish = resolve; }) });
    expect(await g.observe(task, view(), share(0.8), { wait: false })).toBe(true);
    expect(calls).toHaveLength(1);
    expect(events).toEqual([]);
    expect(await g.observe(task, view(), share(0.8), { wait: false })).toBe(true);
    expect(calls).toHaveLength(1);
    finish(true);
    await g.idle();
    expect(events.map((e) => e.type)).toEqual(['workflow.history-renewed']);
    expect(await g.observe(task, view(), share(0.8), { wait: false })).toBe(false);
  });

  it('reports a background renewal that failed, as one it waited for', async () => {
    const { g, events, reports } = guard({ renew: async () => { throw new Error('operation timed out'); } });
    expect(await g.observe(task, view(), share(0.8), { wait: false })).toBe(true);
    await g.idle();
    expect(events.map((e) => e.type)).toEqual(['workflow.history-renewal-failed']);
    expect(String(reports[0]?.error.message)).toMatch(/Could not renew run run-1 .*operation timed out/);
  });

  it('recovers a run Temporal ended at the limit, or reports why it could not', async () => {
    const ok = guard();
    const failed = view({ stage: 'failed', status: 'failed', error: 'workflow terminated: Workflow history count exceeds limit.', state: { failedFrom: 'do' } });
    expect(await ok.g.terminated(task, failed, 'run-9')).toBe(true);
    expect(await ok.g.terminated(task, failed, 'run-9')).toBe(false);
    expect(ok.calls).toEqual(['recover:task_guarded']);
    expect(ok.events).toMatchObject([{ type: 'workflow.history-recovered', payload: { runId: 'run-9', stage: 'do' } }]);

    const bad = guard({ recover: async () => { throw new Error('preserved worktree no longer exists'); } });
    expect(await bad.g.terminated(task, failed, 'run-9')).toBe(false);
    expect(bad.events.map((e) => e.type)).toEqual(['workflow.history-recovery-failed']);
    expect(String(bad.reports[0].error.message)).toMatch(/ended run run-9 at its history limit.*could not start the task again: preserved worktree/);
  });

  it('is told by the reconcile sweep of every running run and of a run ended at the limit', async () => {
    const store = await Store.create(':memory:');
    const project = await store.createProject('Guarded');
    const running = await store.createTask({ projectId: project.id, title: 'Running', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } });
    const ended = await store.createTask({ projectId: project.id, title: 'Ended', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } });
    const other = await store.createTask({ projectId: project.id, title: 'Terminated otherwise', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } });
    for (const t of [running, ended, other])
      await store.saveView(t.id, { ...view(), taskId: t.id, stage: 'do', status: 'waiting' });
    const reason = new Map([[ended.id, 'Workflow history size exceeds limit.'], [other.id, 'Task moved to do']]);
    const client = { workflow: { getHandle: (id: string) => ({
      describe: async () => id === running.id
        ? { status: { name: 'RUNNING' }, runId: 'run-live', historyLength: 30_000, historySize: 1_000 }
        : { status: { name: 'TERMINATED' }, runId: `run-${id}` },
      result: async () => { throw new WorkflowFailedError('failed', new TerminatedFailure(reason.get(id)!), 'NON_RETRYABLE_FAILURE'); },
    }) } } as any;
    const seen: string[] = [];
    await reconcileTasks(store, client, {
      running: async (t, _v, run) => void seen.push(`running:${t.id}:${run.runId}:${run.events}`),
      historyLimit: async (t, v, runId) => void seen.push(`limit:${t.id}:${runId}:${v.status}`),
    });
    expect(seen.sort()).toEqual([`limit:${ended.id}:run-${ended.id}:failed`, `running:${running.id}:run-live:30000`].sort());
    expect((await store.getTask(ended.id))?.lastView).toMatchObject({ status: 'failed', error: 'workflow terminated: Workflow history size exceeds limit.' });
  });

  it('recovers a task ended in Setup before it had a computer by setting one up again', async () => {
    const store = await Store.create(':memory:');
    const tokens = new TokenAuthority();
    const project = await store.createProject('Setup recovery', { defaultBase: 'main', defaultTarget: 'main' });
    const version = MANIFESTS.find((m) => m.name === 'software-dev')!.version;
    const t = await store.createTask({ projectId: project.id, title: 'Co-ordinator', workflow: 'software-dev', workflowVersion: version,
      params: { prompt: 'Check in.', base: 'main', target: 'main' } });
    await store.saveView(t.id, { ...view(), taskId: t.id, stage: 'failed', status: 'failed', state: { failedFrom: 'setup' },
      messages: [{ id: 'm0', role: 'user', text: 'Check in.', ts: 0 }, { id: 'a1', role: 'agent', text: 'Checked in.', ts: 1 }],
      error: 'workflow terminated: Workflow history count exceeds limit.' });
    const starts: any[] = [];
    const client = { workflow: {
      start: async (...args: any[]) => { starts.push(args); return { firstExecutionRunId: 'run-new' }; },
      signalWithStart: async () => undefined,
      getHandle: () => ({ query: async () => undefined, signal: async () => undefined }),
    } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens });
    await api.recoverEndedRun(t.id);
    expect(starts).toHaveLength(1);
    const recovery = starts[0][1].args[0].recovery;
    expect(recovery.resumeStage).toBe('setup');
    expect(recovery.world).toBeUndefined();
    // Its conversation goes with it, by reference.
    expect((await store.conversationSnapshot(t.id, recovery.conversation))!.messages.map((m: any) => m.id)).toEqual(expect.arrayContaining(['m0', 'a1']));
    expect((await store.getTask(t.id))?.lastView).toMatchObject({ stage: 'setup', status: 'active' });
  });
});

describe('reading a run that first replays its history', () => {
  // The Temporal server waits 30 s for a worker to answer a query; a run not in
  // the worker's cache replays first, 36 s for 39 MB (tavya-error 22d2103d3d140e3e).
  const serverGaveUp = () => Object.assign(new Error('Failed to query Workflow'), {
    cause: Object.assign(new Error('4 DEADLINE_EXCEEDED: query timed out before a worker could process it'), { code: 4 }) });

  it('asks again while the server gives up before the worker answers, until its own deadline', async () => {
    let asked = 0;
    const handle = { query: async () => { asked++; if (asked < 3) throw serverGaveUp(); return { stage: 'review', status: 'blocked' }; } };
    expect(await queryLiveViewBy(handle, Date.now() + 60_000)).toMatchObject({ stage: 'review' });
    expect(asked).toBe(3);
  });

  it('gives up at its deadline, and at once on any other failure', async () => {
    let asked = 0;
    await expect(queryLiveViewBy({ query: async () => { asked++; throw serverGaveUp(); } }, Date.now() + 500)).rejects.toThrow('Failed to query Workflow');
    expect(asked).toBe(1);
    asked = 0;
    await expect(queryLiveViewBy({ query: async () => { asked++; throw new Error('Workflow Task in failed state'); } }, Date.now() + 60_000))
      .rejects.toThrow('failed state');
    expect(asked).toBe(1);
    await expect(queryLiveViewBy({ query: () => new Promise(() => undefined) }, Date.now() + 50)).rejects.toThrow('operation timed out');
    expect(queryTimedOutOnServer(new Error('operation timed out'))).toBe(false);
    expect(queryTimedOutOnServer(serverGaveUp())).toBe(true);
  });
});

describe('credit waker', () => {
  const waiting = view({ stage: 'do', status: 'waiting', waitingFor: { kind: 'retry', summary: 'Out of credits', detail: 'Out of credits: …' } });
  function waker(initial: number | null) {
    let micros = initial;
    let now = 0;
    const retried: string[] = [];
    const w = new CreditWaker({ credit: async () => micros, retry: async (id) => { retried.push(id); return true; }, now: () => now });
    return { w, retried, set: (value: number | null) => { micros = value; }, advance: (ms: number) => { now += ms; } };
  }

  it('asks a task waiting out of credits to try again as soon as the credit grows', async () => {
    const { w, retried, set, advance } = waker(100_000);
    expect(await w.observe(task.id, 'org', waiting)).toBe(false);
    advance(60_000);
    expect(await w.observe(task.id, 'org', waiting)).toBe(false);
    set(10_100_000); // a pack was bought
    advance(60_000);
    expect(await w.observe(task.id, 'org', waiting)).toBe(true);
    expect(retried).toEqual([task.id]);
  });

  it('wakes a wait it first sees with plenty of credit, or none limited', async () => {
    const rich = waker(CLEARLY_ENOUGH_MICROS);
    expect(await rich.w.observe(task.id, 'org', waiting)).toBe(true);
    const unlimited = waker(null);
    expect(await unlimited.w.observe(task.id, 'org', waiting)).toBe(true);
  });

  it('asks no task more often than every few minutes, and keeps growth it has not told yet', async () => {
    const { w, retried, set, advance } = waker(0);
    await w.observe(task.id, 'org', waiting);
    set(500_000); advance(31_000);
    expect(await w.observe(task.id, 'org', waiting)).toBe(true);
    set(900_000); advance(31_000);
    expect(await w.observe(task.id, 'org', waiting)).toBe(false);
    advance(RETRY_GAP_MS);
    expect(await w.observe(task.id, 'org', waiting)).toBe(true);
    expect(retried).toHaveLength(2);
  });

  it('carries on a task that asked its people after a day out of credits, once credit comes', async () => {
    const gaveUp = view({ stage: 'do', status: 'blocked', error: 'No machine for a day: Out of credits: your $5.00 free trial is used up.',
      waitingFor: { kind: 'human', reason: 'error', audience: ['@creator', '@admins'], detail: 'No machine for a day: Out of credits: your $5.00 free trial is used up.' } });
    const { w, retried, set, advance } = waker(0);
    expect(await w.observe(task.id, 'org', gaveUp)).toBe(false);
    set(20_000_000); advance(60_000);
    expect(await w.observe(task.id, 'org', gaveUp)).toBe(true);
    expect(retried).toEqual([task.id]);
    // A day without room (not credit) is not this waker's.
    const noRoom = view({ status: 'blocked', waitingFor: { kind: 'human', detail: 'No machine for a day: Hetzner refused a new server' } });
    expect(await waker(null).w.observe(task.id, 'org', noRoom)).toBe(false);
  });

  it('leaves every other wait alone', async () => {
    const { w, retried } = waker(null);
    expect(await w.observe(task.id, 'org', view({ status: 'waiting', waitingFor: { kind: 'retry', summary: 'Waiting for a machine' } }))).toBe(false);
    expect(await w.observe(task.id, 'org', view({ status: 'blocked', waitingFor: { kind: 'human', audience: ['@creator'] } }))).toBe(false);
    expect(retried).toEqual([]);
  });
});
