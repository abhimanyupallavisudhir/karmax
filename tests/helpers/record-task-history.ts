/**
 * Records a task workflow history for replay fixtures (tests/history-replay.test.ts):
 * a real Temporal server and worker over stub activities drive one scenario,
 * and the still-running execution's history is written as JSON.
 *
 *   npx tsx tests/helpers/record-task-history.ts <scenario> <workflowType> <out.json>
 *
 * To record what a change must keep replaying, run it from a checkout of the
 * commit before the change (copy this file and stub-task-worker.ts there if
 * they are newer). Scenarios: landing-duplicate, merge-queue-wait, long,
 * subtask-barrier, merge-failed (mergeOnly), turn-failed (justDo); the last two
 * record the whole closed execution. infra-retry: a Do turn fails on
 * infrastructure, waits out the first backoff and runs again (~70 s).
 * resource-review (softwareDev or justDo): a Do turn opens its proposal, Review
 * begins (with resource review) and a person confirms; recorded once
 * settlement has run.
 * landing-hold: an agent-created task (a live creator Review step) whose
 * landing fails on GitHub three times, is held on a person, retried by
 * Confirm, held again on a draft pull request, sent back to Do by a
 * follow-up, and held there again.
 * responder-ask: a task with an agent Responder; the main agent asks
 * (pause needs_input), the Responder asks a question of its own and waits on a
 * person (#1391), then a message to the main agent arrives, which (before
 * software-dev-asker-wakes-v1) woke nothing.
 * reply-pause: a person asks the main agent twice; each time it answers and
 * pauses on a timer (before software-dev-unasked-reply-news-v1 the answer
 * mentioned nobody). coordinator-rest: the same for a permanent co-ordinator,
 * whose answers end its turn and it rests until its check-in.
 */
import fs from 'node:fs';
import { ApplicationFailure } from '@temporalio/common';
import { startStubTaskWorker, historyChain, type StubActivities } from './stub-task-worker.js';

const [scenario, workflowType, out] = process.argv.slice(2);
if (!scenario || !workflowType || !out) throw new Error('usage: record-task-history <scenario> <workflowType> <out.json>');

// just-do releases only remote worlds, so its failure runs in a (stub) sandbox.
const world = { id: `${scenario}-fixture`, kind: scenario === 'turn-failed' ? 'e2b' : 'memory', root: '/fixture', branch: 'task', base: 'main' };
const prs = [{ slug: 'test/repo', number: 1, headSha: 'abc', url: 'https://github.com/test/repo/pull/1' }];
const calls = new Map<string, number>();
const count = (name: string) => calls.get(name) ?? 0;
const common: StubActivities = {
  // A replacement parent restores a child it holds no handle for.
  restoreChildTasks: async () => scenario === 'subtask-barrier' ? [{ taskId: 'child-1', title: 'Child', waiting: false }] : [],
  publishView: async () => 'fence', parkWaitingWorld: async () => {},
  recordEvent: async () => {}, createWorld: async () => world, prepareAgentTurn: async () => ({ accountPool: 0 }),
  accountPoolSize: async () => 0,
  agentUsesHostCapacity: async () => false, pendingServiceConnections: async () => 0, pendingRelayAsk: async () => null,
  buildReview: async () => ({ summary: 'fixture', changedFiles: [] }), checkProposal: async () => ({ ready: true }),
  suspendWorldForRecovery: async () => {}, closePrs: async () => prs, destroyWorld: async () => {},
  // Before #1153 it returned nothing; a history recorded then holds no count.
  beginResourceReview: async () => undefined,
  settleResourceReview: async () => ({ settled: true }), stageResourceCandidates: async () => ({ staged: 0, failed: 0 }), pendingResourceCandidates: async () => 0, unsavedResourceCandidates: async () => [], openPr: async () => prs,
  withdrawGithubPrs: async () => ({ withdrawn: [], reconciled: prs }),
  // Landing takes the Karmax slot at once; the merge-queue wait never gets it.
  enqueueMerge: async (_domain: string, taskId: string) => {
    if (scenario !== 'merge-queue-wait') await env.client.workflow.getHandle(taskId).signal('mergeGranted');
  }, releaseMerge: async () => {}, cancelMerge: async () => {},
  mergeQueuePosition: async () => ({ position: 2, total: 3 }),
  finalizeMergeActivity: async () => ({ merged: false, conflict: 'CONFLICT (content): Merge conflict in index.js' }),
  mergeGithubPrs: async () => scenario === 'landing-hold'
    ? count('mergeGithubPrs') <= 3
      ? { status: 'retryable-error', prs, detail: 'GitHub could not be inspected or updated: GitHub Actions API request failed (502): Server Error' }
      : { status: 'needs-human', prs, detail: 'Pull request test/repo#1 is a draft. Mark it ready for review on GitHub and retry, send it back to Do, or cancel it.' }
    : { status: 'needs-revision', prs, detail: 'CI failed on the same head.',
      repair: { kind: 'ci', preserveAuthorization: true, fingerprint: 'test/repo#1:abc:ci' } },
};
let turns = 0;
const replies = (i: number) => `Reply ${i}. ${'r'.repeat(200)}`;
// What a Review and its settlement call besides the activities above.
const review: StubActivities = scenario !== 'resource-review' ? {} : {
  cleanCheckoutHeads: async () => undefined,
  integratePublishedResources: async () => [],
};
// A landing that resumes past Review: its pull request is already proposed.
const landingHold: StubActivities = scenario !== 'landing-hold' ? {} : {
  proposeUpstream: async () => ({ prs, pending: [] }),
};
const counted = Object.fromEntries(Object.entries({
  ...common, ...review, ...landingHold,
  runAgentTurn: async (args: unknown) => {
    if (scenario === 'responder-ask') {
      const role = (args as { role?: string }).role;
      return { output: role === 'responder' ? 'Which option, CEO?' : 'Staging server?', providerCompleted: true,
        wait: { needsInput: { message: role === 'responder' ? 'Which option, CEO?' : 'Staging server?' } } };
    }
    if (scenario === 'reply-pause' || scenario === 'coordinator-rest')
      return { output: replies(turns++), providerCompleted: true, ...(scenario === 'reply-pause' ? { wait: { minutes: 30 } } : {}) };
    if (scenario === 'turn-failed') throw ApplicationFailure.nonRetryable('agent refused the task', 'agent-error');
    if (scenario === 'infra-retry') throw ApplicationFailure.retryable('fetch failed', 'agent-infra');
    if (scenario === 'resource-review') return { output: 'Done.', providerCompleted: true, completed: true, openPrRequested: true };
    return { output: replies(turns++), providerCompleted: true,
      ...(scenario === 'subtask-barrier' ? { waitForSubtasks: true } : {}) };
  },
}).map(([name, fn]) => [name, async (...args: unknown[]) => {
  calls.set(name, count(name) + 1);
  return (fn as (...values: unknown[]) => unknown)(...args);
}]));

const workflowId = `${scenario}-fixture`;
const inputs: Record<string, unknown> = {
  'landing-duplicate': { taskId: workflowId, projectId: 'fixture', title: 'Landing fixture', prompt: '',
    project: { repos: ['/fixture'], remote: 'pr' }, githubPollMs: 5000, recovery: { resumeStage: 'merge', messages: [], prs, world,
      landing: { authorization: 'authorized', validation: 'pending', provider: 'admitting', authorizedHeads: { 'test/repo#1': 'abc' },
        lastRepairFingerprint: 'test/repo#1:abc:ci', repairAttempts: 1 } } },
  'merge-queue-wait': { taskId: workflowId, projectId: 'fixture', title: 'Merge queue fixture', prompt: '',
    project: { repos: ['/fixture'] }, recovery: { resumeStage: 'merge', messages: [], world } },
  'subtask-barrier': { taskId: workflowId, projectId: 'fixture', title: 'Barrier fixture', prompt: '',
    project: { repos: ['/fixture'] }, recovery: { resumeStage: 'do', messages: [{ id: 'm0', role: 'user', text: 'Delegate', ts: 0 }], world } },
  'merge-failed': { taskId: workflowId, projectId: 'fixture', title: 'Failed merge fixture', prompt: '',
    branch: 'task', project: { repos: ['/fixture'] }, confirm: { layers: [] } },
  'turn-failed': { taskId: workflowId, projectId: 'fixture', title: 'Failed turn fixture', prompt: 'Work',
    project: { repos: ['/fixture'], worldProvider: 'e2b' } },
  'infra-retry': { taskId: workflowId, projectId: 'fixture', title: 'Infrastructure retry fixture', prompt: 'Work',
    project: { repos: ['/fixture'] }, resolveAgentEnabled: false },
  'resource-review': { taskId: workflowId, projectId: 'fixture', title: 'Resource review fixture', prompt: 'Work',
    project: { repos: ['/fixture'] }, resourceCandidateReview: true },
  'landing-hold': { taskId: workflowId, projectId: 'fixture', title: 'Landing hold fixture', prompt: '',
    project: { repos: ['/fixture'], remote: 'pr' }, githubPollMs: 200,
    confirm: { layers: [{ kind: 'agent', provider: 'mock', resumeFrom: { taskId: 'creator-fixture', role: 'do' }, live: true }] },
    recovery: { resumeStage: 'merge', messages: [], prs, world,
      landing: { authorization: 'authorized', validation: 'pending', provider: 'admitting', authorizedHeads: { 'test/repo#1': 'abc' } } } },
  'responder-ask': { taskId: workflowId, projectId: 'fixture', title: 'Responder ask fixture', prompt: 'Measure staging',
    project: { repos: ['/fixture'] }, responder: { kind: 'agent', provider: 'mock' } },
  'reply-pause': { taskId: workflowId, projectId: 'fixture', title: 'Reply then pause fixture', prompt: 'Start',
    project: { repos: ['/fixture'] } },
  'coordinator-rest': { taskId: workflowId, projectId: 'fixture', title: 'Co-ordinator rest fixture', prompt: 'Co-ordinate',
    project: { repos: ['/fixture'] }, coordinator: { wakeHours: 24 } },
  long: { taskId: workflowId, projectId: 'fixture', title: 'Long task', prompt: `Start. ${'p'.repeat(500)}`,
    project: { repos: ['/fixture'], remote: 'pr' } },
};
const until: Record<string, () => boolean> = {
  'landing-duplicate': () => count('mergeGithubPrs') >= 5,
  'merge-queue-wait': () => count('mergeQueuePosition') >= 2,
  'subtask-barrier': () => count('runAgentTurn') >= 1,
  // Three activity attempts, the 30 s backoff, then the stage's next run.
  'infra-retry': () => count('runAgentTurn') >= 4,
};

const env = await startStubTaskWorker(counted);
try {
  const handle = await env.client.workflow.start(workflowType, { taskQueue: env.taskQueue, workflowId, args: [inputs[scenario]] });
  const wait = async (done: () => Promise<boolean> | boolean) => {
    for (const started = Date.now(); !(await done());) {
      const missing = ((await handle.describe()).raw.pendingActivities ?? [])
        .find((a: any) => /is not registered/.test(a.lastFailure?.message ?? ''));
      if (missing) throw new Error(`${scenario}: no stub for ${missing.activityType?.name}`);
      if (Date.now() - started > 300_000) {
        const pending = (await handle.describe()).raw.pendingActivities ?? [];
        const view: any = await handle.query('view').catch(() => undefined);
        throw new Error(`${scenario}: timed out; pending ${JSON.stringify(pending.map((a: any) => [a.activityType?.name, a.lastFailure?.message]))}`
          + `; at ${view?.stage}/${view?.status} waiting ${JSON.stringify(view?.waitingFor)}; calls ${JSON.stringify([...calls])}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  if (scenario === 'long') {
    // Until the run passes the 4,000-event continue-as-new threshold at a Do turn.
    const target = Number(process.env.KARMAX_RECORD_EVENTS ?? 4_200);
    for (let i = 1; ; i++) {
      await wait(async () => {
        const view: any = await handle.query('view');
        return turns >= i && view.status === 'waiting' && view.waitingFor?.kind === 'human';
      });
      if ((await handle.describe()).historyLength >= target) break;
      await handle.signal('followUp', { id: `u${i}`, role: 'user', text: `Follow-up ${i}. ${'u'.repeat(100)}`, ts: i });
    }
  } else if (scenario === 'merge-failed' || scenario === 'turn-failed') {
    await handle.result().catch(() => undefined);
  } else if (scenario === 'resource-review') {
    await wait(async () => { const view: any = await handle.query('view');
      return view.stage === 'review' && view.status === 'waiting'; });
    await handle.signal('confirm');
    await wait(() => count('settleResourceReview') >= 1);
  } else if (scenario === 'landing-hold') {
    const held = async () => { const view: any = await handle.query('view');
      return view.stage === 'merge' && view.waitingFor?.kind === 'human'; };
    await wait(held);
    await handle.signal('confirm');
    await wait(() => count('mergeGithubPrs') >= 4);
    await wait(held);
    // The follow-up returns it to Do, which (recovered past its turn) lands again.
    await handle.signal('followUp', { id: 'u1', role: 'user', text: 'Mark it ready and open it again', ts: 1 });
    await wait(() => count('mergeGithubPrs') >= 5);
    await wait(held);
  } else if (scenario === 'responder-ask') {
    // The Responder's own question parks the task on a person; the main agent's answer then arrives.
    await wait(async () => { const view: any = await handle.query('view');
      return view.status === 'waiting' && view.waitingFor?.participant === 'responder'; });
    await handle.signal('followUp', { id: 'u1', role: 'user', author: 'task:ceo-fixture', authorLabel: 'Task #2', text: 'DECISION: Both.', ts: 1 });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  } else if (scenario === 'reply-pause' || scenario === 'coordinator-rest') {
    // Each answer then waits without asking: a timer (pause), or a co-ordinator's check-in.
    const resting = async (n: number) => { const view: any = await handle.query('view');
      return turns >= n && view.status === 'waiting' && view.waitingFor?.kind === 'timer'; };
    await wait(() => resting(1));
    for (const [i, text] of ['Why is pigeon missing?', 'And the sparrow?'].entries()) {
      await handle.signal('followUp', { id: `u${i + 1}`, role: 'user', author: 'user:bea', authorLabel: 'Bea', to: ['agent:do'], text, ts: i + 1 });
      await wait(() => resting(i + 2));
    }
  } else await wait(until[scenario]!);
  if (scenario === 'subtask-barrier') {
    // A follow-up wakes the barrier, so the parked wait is followed by events
    // a changed wait would contradict on replay.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await handle.signal('followUp', { id: 'u1', role: 'user', text: 'Carry on', ts: 1 });
    await wait(() => count('runAgentTurn') >= 2);
  }
  // Let the workflow task that reacts to the last activity complete.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const [run] = await historyChain(env.client, workflowId);
  fs.writeFileSync(out, JSON.stringify(run!.history.toJSON()));
  process.stderr.write(`${scenario} ${workflowType}: ${run!.events} events, ${run!.bytes} bytes\n`);
  await handle.terminate('recorded').catch(() => undefined);
} finally { await env.stop(); }
