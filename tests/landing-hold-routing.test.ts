import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Worker } from '@temporalio/worker';
import { Context } from '@temporalio/activity';
import { startStubTaskWorker, historyChain } from './helpers/stub-task-worker.js';
import { LANDING_HOLD_UNDECIDED } from '../src/workflows/software-dev.js';
import { GitHubUnreachableError } from '../src/integrations/github-merge-rights.js';

/**
 * #1230 (2026-12-04): three tasks the CEO created (#1202, #1210, #1214) were
 * held in landing on the owner — a draft pull request, and CI failures whose
 * GitHub inspection failed three times — while the agent that created them was
 * never asked. A landing hold now goes first to the agent the task answers to
 * (the agent that created it, or a sub-task's parent), as a Review does; people
 * only when that agent cannot decide. GitHub errors back off instead of
 * holding anyone after three.
 *
 * Real Temporal and the bundled workflows; activities are stubs, so each test
 * says exactly what landing reports.
 */
const world = { id: 'hold-world', kind: 'memory', root: '/fixture', branch: 'task', base: 'main' };
const prs = [{ slug: 'acme/app', number: 1088, headSha: 'abc', url: 'https://github.com/acme/app/pull/1088' }];
const DRAFT = 'Pull request acme/app#1088 is a draft and tavya could not mark it ready: GitHub answered "Resource not accessible by integration". Mark it ready for review on GitHub and retry, send it back to Do, or cancel it.';

type Landing = { status: string; detail?: string; ci?: unknown };
let script: Landing[] = [];
let landings = 0;
let reviewerLive = true;
let reviewerTurns: any[] = [];
let reviewerVerdicts: Array<{ action: string; text?: string } | undefined> = [];
const doTurns: any[] = [];
const views = new Map<string, any[]>();

describe('landing holds go to the agent the task answers to (real Temporal, stub activities)', () => {
  let env: Awaited<ReturnType<typeof startStubTaskWorker>>;
  beforeAll(async () => {
    env = await startStubTaskWorker({
      publishView: async (taskId: string, view: any) => { views.set(taskId, [...views.get(taskId) ?? [], view]); return 'fence'; },
      recordEvent: async () => {}, parkWaitingWorld: async () => {},
      restoreChildTasks: async () => [], createWorld: async () => world,
      prepareAgentTurn: async () => ({ accountPool: 0 }), accountPoolSize: async () => 0, agentUsesHostCapacity: async () => false,
      releaseTaskRun: async () => 'unpinned', adoptTaskRun: async () => true, pendingServiceConnections: async () => 0, pendingRelayAsk: async () => null,
      buildReview: async () => ({ summary: 'fixture', changedFiles: [] }), checkProposal: async () => ({ ready: true }),
      suspendWorldForRecovery: async () => {}, closePrs: async () => prs, destroyWorld: async () => {},
      openPr: async () => prs, proposeUpstream: async () => ({ prs, pending: [] }),
      withdrawGithubPrs: async () => ({ withdrawn: [], reconciled: prs }),
      pendingResourceCandidates: async () => 0, settleResourceReview: async () => ({ settled: true }),
      enqueueMerge: async () => {}, releaseMerge: async () => {}, cancelMerge: async () => {},
      mergeQueuePosition: async () => ({ position: 0, total: 1 }),
      finalizePrs: async () => prs, pushTarget: async () => ({ pushed: [] }),
      // The creator is a stand-in workflow that buffers what it is sent.
      now: async () => Date.now(), echo: async (value: string) => value,
      liveReviewer: async () => ({ live: reviewerLive, reviewer: 'Task #2', task: 'Task #1202' }),
      mergeGithubPrs: async () => {
        // A held landing's GitHub watcher sees GitHub as it was: here only a
        // decision changes what landing finds next.
        const watching = Context.current().info.workflowType === 'githubLandingWatch';
        const next = script[Math.max(0, Math.min(watching ? landings - 1 : landings, script.length - 1))]!;
        if (!watching) landings++;
        return { ...next, prs: next.status === 'merged' ? prs.map((pr) => ({ ...pr, merged: true, state: 'closed' })) : prs };
      },
      runAgentTurn: async (args: any) => {
        if (args.role === 'confirm') {
          reviewerTurns.push(args);
          const verdict = reviewerVerdicts.shift();
          return { output: verdict ? `Decided: ${verdict.action}` : 'Only a person can do this: approve the App permission.',
            providerCompleted: true, ...(verdict ? { confirmDecision: verdict } : {}) };
        }
        doTurns.push(args);
        return { output: 'Repaired.', providerCompleted: true };
      },
    });
  }, 120_000);
  afterAll(async () => { await env?.stop(); });

  const reset = (landing: Landing[]) => {
    script = landing; landings = 0; reviewerLive = true; reviewerTurns = []; reviewerVerdicts = []; doTurns.length = 0;
  };
  const start = async (id: string, extra: Record<string, unknown> = {}) => env.client.workflow.start('softwareDev@1.30.0', {
    taskQueue: env.taskQueue, workflowId: id, args: [{
      taskId: id, projectId: 'fixture', title: 'Mark PR ready', prompt: '', githubPollMs: 20, liveReviewCheckMs: 500,
      project: { repos: ['/fixture'], remote: 'pr' },
      confirm: { layers: [{ kind: 'agent', provider: 'mock', resumeFrom: { taskId: `${id}-creator`, role: 'do' }, live: true }] },
      recovery: { resumeStage: 'merge', messages: [], prs, world,
        landing: { authorization: 'authorized', validation: 'pending', provider: 'admitting', authorizedHeads: { 'acme/app#1088': 'abc' } } },
      ...extra,
    }] });
  const creator = (id: string) => env.client.workflow.start('pingWorkflow', { taskQueue: env.taskQueue, workflowId: `${id}-creator`, args: ['creator'] });
  const view = async (handle: { query: (name: string) => Promise<any> }) => handle.query('view');
  const peopleAsked = (id: string) => (views.get(id) ?? []).filter((v) => v.waitingFor?.kind === 'human');
  /** What the stand-in creator was sent (signals it buffered). */
  const sentTo = async (workflowId: string) => (await historyChain(env.client, workflowId))
    .flatMap((run) => run.history.events ?? [])
    .filter((event: any) => event.workflowExecutionSignaledEventAttributes?.signalName === 'followUp')
    .map((event: any) => JSON.parse(Buffer.from(event.workflowExecutionSignaledEventAttributes.input.payloads[0].data).toString()));
  const replays = async (workflowId: string) => {
    for (const run of await historyChain(env.client, workflowId))
      await Worker.runReplayHistory({ workflowBundle: env.workflowBundle }, run.history, workflowId);
  };

  it('asks the working creator, not a person, and lands again on its confirm', async () => {
    reset([{ status: 'needs-human', detail: DRAFT }, { status: 'merged' }]);
    const id = 'hold-creator-confirm';
    const owner = await creator(id);
    const handle = await start(id);
    try {
      await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'parent', reviewerTask: `${id}-creator`, detail: DRAFT });
      const held = await view(handle);
      expect(held.stage).toBe('merge');
      expect(held.reviewerTask).toBe(`${id}-creator`);
      // Asked in the creator's own conversation, with what failed and how to answer.
      await expect.poll(async () => (await sentTo(`${id}-creator`)).length, { timeout: 10_000 }).toBe(1);
      const [ask] = await sentTo(`${id}-creator`);
      expect(ask).toMatchObject({ role: 'user', author: `task:${id}`, to: ['agent:do'] });
      expect(ask.id).toMatch(new RegExp(`^u-hold-${id}-[^-]+.*-1$`));
      expect(ask.text).toContain('"Mark PR ready", which you created, can\'t land by itself');
      expect(ask.text).toContain('Resource not accessible by integration');
      expect(ask.text).toContain(`respond_to_sub_task (child_task_id: "${id}"): "confirm" to try landing it again`);
      expect(ask.text).toContain(`escalate with task_id: "${id}"`);

      await handle.signal('parentResponse', { action: 'confirm', childTaskId: id });
      expect((await handle.result()).stage).toBe('done');
      expect(landings).toBe(2);
      expect(peopleAsked(id)).toEqual([]);
      await replays(id);
    } finally {
      await handle.terminate().catch(() => undefined);
      await owner.terminate().catch(() => undefined);
    }
  }, 90_000);

  it("sends the creator's guidance to the task's agent, back in Do", async () => {
    reset([{ status: 'needs-human', detail: DRAFT }]);
    const id = 'hold-creator-comment';
    const owner = await creator(id);
    const handle = await start(id);
    try {
      await expect.poll(async () => (await view(handle)).waitingFor?.reviewerTask, { timeout: 30_000 }).toBe(`${id}-creator`);
      await handle.signal('parentResponse', { action: 'comment', childTaskId: id, text: 'Open it as a ready pull request.' });
      await expect.poll(() => doTurns.length, { timeout: 30_000 }).toBeGreaterThan(0);
      const v = await view(handle);
      expect(v.messages.find((m: any) => m.author === `task:${id}-creator`)).toMatchObject({
        role: 'user', authorLabel: 'Task #2', to: ['agent:do'], text: 'Open it as a ready pull request.' });
      expect(peopleAsked(id)).toEqual([]);
    } finally {
      await handle.terminate().catch(() => undefined);
      await owner.terminate().catch(() => undefined);
    }
  }, 90_000);

  it('has a fork of the creator decide when the creator no longer works', async () => {
    reset([{ status: 'needs-human', detail: DRAFT }, { status: 'merged' }]);
    reviewerLive = false;
    reviewerVerdicts = [{ action: 'confirm' }];
    const id = 'hold-fork-confirm';
    const handle = await start(id);
    try {
      expect((await handle.result()).stage).toBe('done');
      const v = await view(handle);
      expect(v.messages.some((m: any) => m.role === 'user' && m.to?.includes('agent:confirm')
        && m.text.startsWith('Task #2 is not working now, so you decide in its place why Task #1202 "Mark PR ready", which it created, can\'t land.')
        && m.text.includes('Resource not accessible by integration') && m.text.includes('confirm_decision'))).toBe(true);
      expect(reviewerTurns).toHaveLength(1);
      expect(peopleAsked(id)).toEqual([]);
      await replays(id);
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 90_000);

  it('asks people, saying so, only when the agent does not decide', async () => {
    reset([{ status: 'needs-human', detail: DRAFT }]);
    reviewerLive = false;
    const id = 'hold-fork-undecided';
    const handle = await start(id);
    try {
      await expect.poll(() => peopleAsked(id).length, { timeout: 30_000 }).toBeGreaterThan(0);
      const held = peopleAsked(id)[0];
      expect(held.waitingFor.summary).toBe(LANDING_HOLD_UNDECIDED);
      expect(held.waitingFor.detail).toContain(DRAFT);
      expect(held.waitingFor.detail).toContain('Only a person can do this: approve the App permission.');
      // Asked once more before people: two turns, never both at once.
      expect(reviewerTurns).toHaveLength(2);
      const firstHuman = (views.get(id) ?? []).findIndex((v) => v.waitingFor?.kind === 'human');
      expect((views.get(id) ?? []).slice(firstHuman).every((v) => !v.reviewerTask)).toBe(true);
      // A person's Confirm still lands it again.
      script = [{ status: 'merged' }];
      await handle.signal('confirm');
      expect((await handle.result()).stage).toBe('done');
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 90_000);

  it("asks a sub-task's parent, whose retry lands it", async () => {
    reset([{ status: 'needs-human', detail: DRAFT }, { status: 'merged' }]);
    const id = 'hold-subtask';
    const parent = await env.client.workflow.start('pingWorkflow', { taskQueue: env.taskQueue, workflowId: `${id}-parent`, args: ['parent'] });
    const handle = await start(id, { parentTaskId: `${id}-parent`, confirm: { layers: [] } });
    try {
      const raises = async () => (await historyChain(env.client, `${id}-parent`)).flatMap((run) => run.history.events ?? [])
        .filter((event: any) => event.workflowExecutionSignaledEventAttributes?.signalName === 'raiseFromChild')
        .map((event: any) => JSON.parse(Buffer.from(event.workflowExecutionSignaledEventAttributes.input.payloads[0].data).toString()));
      await expect.poll(async () => (await raises()).length, { timeout: 30_000 }).toBe(1);
      const raised = await raises();
      expect(raised).toMatchObject([{ childTaskId: id, type: 'blocked' }]);
      expect((await view(handle)).waitingFor).toMatchObject({ kind: 'parent', detail: DRAFT });
      expect(raised[0].detail).toContain(DRAFT);
      expect(raised[0].detail).toContain('"retry" to try landing it again');
      await handle.signal('parentResponse', { action: 'retry', childTaskId: id });
      expect((await handle.result()).stage).toBe('done');
      expect(peopleAsked(id)).toEqual([]);
    } finally {
      await handle.terminate().catch(() => undefined);
      await parent.terminate().catch(() => undefined);
    }
  }, 90_000);

  it('keeps a person-created task\'s hold with people', async () => {
    reset([{ status: 'needs-human', detail: DRAFT }]);
    const id = 'hold-person';
    const handle = await start(id, { confirm: { layers: [{ kind: 'human', audience: ['@creator'] }] } });
    try {
      await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'human', detail: DRAFT });
      expect((views.get(id) ?? []).some((v) => v.waitingFor?.kind === 'parent')).toBe(false);
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 60_000);

  // #1210, #1214: "GitHub failed 3 consecutive times" put both on the owner.
  it('backs off on GitHub errors instead of holding anyone after three', async () => {
    const error = { status: 'retryable-error', detail: 'GitHub could not be inspected or updated: GitHub Actions API request failed (502): Server Error' };
    reset([error, error, error, error, error, error, { status: 'merged' }]);
    const id = 'hold-github-errors';
    const owner = await creator(id);
    const handle = await start(id);
    try {
      expect((await handle.result()).stage).toBe('done');
      expect(landings).toBe(7);
      const waits = (views.get(id) ?? []).filter((v) => v.waitingFor?.kind === 'github').map((v) => v.waitingFor.detail);
      expect(waits.at(-1)).toMatch(/Trying again in \d+ s \(attempt 7\)\.$/);
      expect(peopleAsked(id)).toEqual([]);
      expect((views.get(id) ?? []).some((v) => v.waitingFor?.kind === 'parent')).toBe(false);
      await replays(id);
    } finally {
      await handle.terminate().catch(() => undefined);
      await owner.terminate().catch(() => undefined);
    }
  }, 90_000);

  // #1006: a permission check GitHub did not answer is retried; once the retry
  // budget is spent, the person asked hears that GitHub could not be reached,
  // never that someone cannot merge.
  it('says GitHub could not be reached when permission checks fail past the retry budget', async () => {
    const unreachable = { status: 'retryable-error',
      detail: new GitHubUnreachableError('acme/app', 'GitHub API 502: Bad Gateway').message };
    reset([unreachable]);
    const id = 'hold-permission-unreachable';
    const handle = await start(id, { githubPollMs: 1, confirm: { layers: [{ kind: 'human', audience: ['@creator'] }] } });
    try {
      await expect.poll(() => peopleAsked(id).length, { timeout: 75_000, interval: 250 }).toBeGreaterThan(0);
      expect(landings).toBe(16);
      const { detail } = peopleAsked(id)[0].waitingFor;
      expect(detail).toBe('GitHub could not be reached to check merge access for acme/app (GitHub API 502: Bad Gateway).'
        + ' GitHub failed 16 consecutive times; retry after fixing the connection, or send a follow-up to return this task to Do.');
      expect(detail).not.toMatch(/cannot merge|merge access must confirm/i);
      // A person's Confirm lands it once GitHub answers again.
      script = [{ status: 'merged' }];
      await handle.signal('confirm');
      expect((await handle.result()).stage).toBe('done');
      await replays(id);
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});
