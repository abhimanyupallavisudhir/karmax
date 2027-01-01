import { it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { ApplicationFailure } from '@temporalio/common';
import { Context } from '@temporalio/activity';
import { Worker } from '@temporalio/worker';
import { startStubTaskWorker, historyChain } from './helpers/stub-task-worker.js';
import { applyConversationPatch, conversationPage, transcriptOf, type ViewConversation } from '../src/domain/view-publication.js';
import { CAPACITY_BACKOFF_MS } from '../src/workflows/failures.js';
import { TEMPORAL_HISTORY_LIMIT } from '../src/platform/history-guard.js';

// #1902 (2027-01-01): every task run Temporal ended at its history limit was a
// wait recording the time passing, and the runs that continued as new did so
// only at the top of Do. Here, on a real Temporal server with the bundled task
// workflow over stub activities: (1) a wait for credit in Setup, where the run
// cannot continue as new, backs off so a whole day of it is a small share of
// the limit; (2) a run driven past its event budget, and one past its byte
// budget, continue as new and lose no message, follow-ups arriving all along.

const { temporal } = createRequire(import.meta.url)('@temporalio/proto');

/** A run's events and bytes after it began: past its conversation's loading. */
function grownSinceStart(events: any[]): { events: number; bytes: number } {
  const scheduled = new Map<string, string>();
  let start = 0;
  events.forEach((event, index) => {
    const name = event.activityTaskScheduledEventAttributes?.activityType?.name;
    if (name) scheduled.set(String(event.eventId), name);
    const done = event.activityTaskCompletedEventAttributes;
    if (done && scheduled.get(String(done.scheduledEventId)) === 'readConversationPage') start = index + 1;
  });
  const rest = events.slice(start);
  return { events: rest.length, bytes: rest.reduce((sum, event) => sum + temporal.api.history.v1.HistoryEvent.encode(event).finish().length, 0) };
}

const world = { id: 'budget-fixture', kind: 'memory', root: '/fixture', branch: 'task', base: 'main' };

function stubs(overrides: Record<string, (...args: any[]) => unknown> = {}) {
  const snapshots = new Map<string, ViewConversation>();
  let pin = '';
  const runId = () => Context.current().info.workflowExecution!.runId;
  return {
    snapshots,
    setPin: (value: string) => { pin = value; },
    activities: {
      publishView: async (_taskId: string, view: any, reference: string) => {
        const { conversationPatch: patch, messages, transcripts } = view;
        snapshots.set(reference, patch ? applyConversationPatch(snapshots.get(patch.base)!, patch)
          : messages ? { messages, transcripts } : snapshots.get(reference)!);
        return 'fence';
      },
      readConversationPage: async (_taskId: string, reference: string, offset: number) =>
        conversationPage(snapshots.get(reference)!, offset, 64 * 1024),
      releaseTaskRun: async () => {
        if (!pin) return 'unpinned';
        if (pin !== runId()) return 'foreign';
        pin = '';
        return 'released';
      },
      adoptTaskRun: async () => { if (pin) return false; pin = runId(); return true; },
      parkWaitingWorld: async () => {}, recordEvent: async () => {},
      restoreChildTasks: async () => [], createWorld: async () => world,
      prepareAgentTurn: async () => ({ accountPool: 0 }), agentUsesHostCapacity: async () => false,
      pendingServiceConnections: async () => 0, pendingRelayAsk: async () => null,
      buildReview: async () => ({ summary: 'fixture', changedFiles: [] }),
      suspendWorldForRecovery: async () => {}, closePrs: async () => [], destroyWorld: async () => {},
      // Nobody created this task: its questions go to its people.
      creatorAgent: async () => undefined,
      ...overrides,
    },
  };
}

it('backs off a wait for credit in Setup, so a day of it stays a small share of the history limit', async () => {
  let tries = 0;
  const s = stubs({
    createWorld: async () => {
      tries++;
      throw ApplicationFailure.create({ type: 'world-capacity', nonRetryable: true,
        message: 'Out of credits: your $5.00 free trial is used up. Choose a plan in Plan & billing.' });
    },
  });
  const env = await startStubTaskWorker(s.activities);
  const workflowId = 'budget-setup-credit-wait';
  const handle = await env.client.workflow.start('softwareDev@1.30.0', { taskQueue: env.taskQueue, workflowId, args: [{
    taskId: workflowId, projectId: 'fixture', title: 'Co-ordinator out of credits', prompt: 'Check in.',
    project: { repos: ['/fixture'], remote: 'pr' },
  }] });
  try {
    // Each Retry ends a round at once (as the credit waker's does) and the
    // next round begins; it is sent once the round's timer is running.
    const timersOf = async () => ((await handle.fetchHistory()).events ?? [])
      .filter((event: any) => event.timerStartedEventAttributes)
      .map((event: any) => Number(event.timerStartedEventAttributes.startToFireTimeout.seconds) * 1000);
    const rounds = CAPACITY_BACKOFF_MS.length + 2;
    for (let round = 1; round <= rounds; round++) {
      await expect.poll(async () => (await timersOf()).length, { timeout: 30_000, interval: 50 }).toBe(round);
      expect(((await handle.query('view')) as any).waitingFor?.summary).toBe('Out of credits');
      await handle.signal('retry');
    }
    await expect.poll(() => tries, { timeout: 30_000, interval: 50 }).toBeGreaterThan(rounds);
    const [run] = await historyChain(env.client, workflowId);
    const timers = await timersOf();
    // The rounds back off to half an hour and stay there...
    expect(timers.slice(0, rounds)).toEqual([...CAPACITY_BACKOFF_MS, 1_800_000, 1_800_000]);
    // ...so a day of them (the wait's whole length before it asks) costs
    // about 53 rounds, each measured here, far below either limit.
    const perRound = { events: run!.events / tries, bytes: run!.bytes / tries };
    const backedOff = CAPACITY_BACKOFF_MS.reduce((sum, ms) => sum + ms, 0);
    const roundsADay = CAPACITY_BACKOFF_MS.length + Math.ceil((86_400_000 - backedOff) / CAPACITY_BACKOFF_MS.at(-1)!);
    expect(roundsADay).toBeLessThan(60);
    expect(roundsADay * perRound.events).toBeLessThan(0.1 * TEMPORAL_HISTORY_LIMIT.events);
    expect(roundsADay * perRound.bytes).toBeLessThan(0.1 * TEMPORAL_HISTORY_LIMIT.bytes);
    // Before, a round every five minutes: 288 a day.
    await Worker.runReplayHistory({ workflowBundle: env.workflowBundle }, run!.history, run!.runId);
  } finally {
    await handle.signal('cancel').catch(() => undefined);
    await env.stop();
  }
}, 180_000);

for (const budget of ['events', 'bytes'] as const) {
  it(`continues as new past its ${budget} budget and keeps every message, follow-ups arriving all along`, async () => {
    let turns = 0;
    const s = stubs({
      runAgentTurn: async (args: any) => {
        const base = args.messagesBase;
        const full = [...(base ? transcriptOf(s.snapshots.get(base.reference)!, 'do').slice(0, base.count) : []), ...args.messages];
        // Every message said so far reaches the agent, in order, whichever run it arrived in.
        const asked = full.filter((m: any) => m.role === 'user' && m.id.startsWith('f')).map((m: any) => Number(m.id.slice(1)));
        expect(asked).toEqual(asked.map((_: number, i: number) => i + 1));
        await new Promise((resolve) => setTimeout(resolve, 20));
        turns++;
        return { output: `Reply ${turns}. ${'r'.repeat(budget === 'bytes' ? 6_000 : 200)}`, providerCompleted: true, wait: { needsInput: {} } };
      },
    });
    const env = await startStubTaskWorker(s.activities);
    const workflowId = `budget-${budget}`;
    const handle = await env.client.workflow.start('softwareDev@1.30.0', { taskQueue: env.taskQueue, workflowId, args: [{
      taskId: workflowId, projectId: 'fixture', title: `Past its ${budget} budget`, prompt: 'Start.',
      project: { repos: ['/fixture'], remote: 'pr' },
      ...(budget === 'events' ? { continueAfterEvents: 150 } : { continueAfterEvents: 1_000_000, continueAfterBytes: 120_000 }),
    }] });
    s.setPin(handle.firstExecutionRunId);
    const current = () => env.client.workflow.getHandle(workflowId);
    const SENT = 60;
    try {
      // Follow-ups in pairs once the task asks: the first wakes it, and at the
      // top of Do a run past its budget continues as new, so the second
      // arrives while it hands over (or mid-turn, or between).
      const say = (i: number) => current().signal('followUp',
        { id: `f${i}`, role: 'user', text: `Follow-up ${i}. ${'u'.repeat(budget === 'bytes' ? 2_000 : 100)}`, ts: i });
      for (let i = 1; i <= SENT; i += 2) {
        const before = turns;
        await expect.poll(async () => {
          const view: any = await current().query('view');
          return turns >= before && view.status === 'waiting' && view.waitingFor?.kind === 'human';
        }, { timeout: 30_000, interval: 10 }).toBe(true);
        await say(i);
        if (i % 4 === 1) await new Promise((resolve) => setTimeout(resolve, i % 8));
        await say(i + 1);
        await expect.poll(() => turns, { timeout: 30_000, interval: 10 }).toBeGreaterThan(before);
      }
      let last = '';
      await expect.poll(async () => {
        const view: any = await current().query('view');
        const said = view.messages.filter((m: any) => m.role === 'user' && m.id.startsWith('f')).length;
        last = JSON.stringify({ said, turns, stage: view.stage, status: view.status, waitingFor: view.waitingFor, agentTurn: view.agentTurn, error: view.error });
        return said === SENT && view.status === 'waiting' && view.waitingFor?.kind === 'human' && !view.agentTurn;
      }, { timeout: 120_000, interval: 100 }).toBe(true).catch((error) => { throw new Error(`${error.message}; last view ${last}`); });
      const view: any = await current().query('view');
      expect(view.messages.filter((m: any) => m.role === 'user' && m.id.startsWith('f')).map((m: any) => m.id))
        .toEqual(Array.from({ length: SENT }, (_, i) => `f${i + 1}`));
      const runs = await historyChain(env.client, workflowId);
      expect(runs.length).toBeGreaterThanOrEqual(3);
      for (const run of runs.slice(0, -1)) {
        // Each run stopped at the first turn boundary past its budget, counted
        // from where it began (a continued run first loads its conversation
        // by reference, page by page): one turn's worth over, not more.
        const grown = grownSinceStart(run.history.events);
        if (budget === 'events') expect(grown.events).toBeLessThan(150 + 100);
        else expect(grown.bytes).toBeLessThan(120_000 + 60_000);
      }
      for (const run of runs) await Worker.runReplayHistory({ workflowBundle: env.workflowBundle }, run.history, run.runId);
      // And it keeps working: one more message, one more turn.
      const before = turns;
      await current().signal('followUp', { id: `f${SENT + 1}`, role: 'user', text: 'One more.', ts: SENT + 1 });
      await expect.poll(() => turns, { timeout: 30_000, interval: 50 }).toBeGreaterThan(before);
    } finally {
      await current().signal('cancel').catch(() => undefined);
      await env.stop();
    }
  }, 300_000);
}
