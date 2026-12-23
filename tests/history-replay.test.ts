import { it } from 'vitest';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Worker, bundleWorkflowCode } from '@temporalio/worker';
import { historyFromJson } from './helpers/stub-task-worker.js';

// Recorded from 689f1c51 with stub activities (tests/helpers/stub-task-worker.ts),
// before the history-bounding fixes (WF-3, WF-4, LT-12): an eight-turn task
// parked for input, a landing wait on a repeated terminal failure, and hosted
// admission blocked by the plan in software-dev and just-do. Each is still
// running, so replay ends inside the wait the fixes changed. The long task
// recorded at bc2ea4db (tests/history-bounds.test.ts, 68 turns) passes the
// continue-as-new threshold at its last Do turns, so replay reaches that
// check with no marker recorded and must not continue. Recorded at 689f1c51
// on older pins (tests/helpers/record-task-history.ts): a v1.20 landing that
// polls a repeated failure without backing off, and a v1.23 task past the
// threshold. Recorded at a14b89e4: a merge-queue wait polling its position.
// Recorded at dac51479: a replacement parent parked at the sub-task barrier
// with a restored child, before the barrier reread such children.
// Recorded at 8e6d93a0, before failed runs released their worlds (WF-37): a
// mergeOnly@1.7.0 merge that failed on a conflict and a justDo@1.7.0 turn
// that failed outright, each a whole closed execution.
// Recorded at fd30b490: a Do turn that failed on infrastructure, waited out the
// first backoff as `active` and ran again, before that wait became visible.
// Recorded at de85885d, before Review measured which resources changed (#1153):
// software-dev and just-do through Review with resource review, Confirm and
// settlement, when beginResourceReview returned nothing.
// Recorded at 4a1633f5, before an agent's question went to the agent that
// created its task and a message to the main agent ended a Responder's own
// pause (#1391): a Responder asking a question of its own, parked on a person,
// then a message to the main agent that woke nothing.
// Recorded at c24c6498, before landing holds went to the agent that created
// the task and GitHub errors backed off (#1230): an agent-created task held on
// a person after three GitHub errors, retried by Confirm, held on a draft pull
// request, sent back to Do by a follow-up and held again.
// Recorded at 4784f9cf, before a reply that goes on without asking reached the
// people it answered (pramana#231, software-dev-unasked-reply-news-v1): a person
// asks twice and the Agent answers, then pauses on a timer (it decided, by
// krmax#752's marker, to mention nobody); and a permanent co-ordinator answers
// twice and rests. Replay must still mention nobody in either.
// Recorded on tavya.io (task #1322, redacted: free text and sealed world
// references replaced, ids and SHAs kept): thesis #12's whole softwareDev@1.30.0
// run, begun 2026-11-30 09:56 UTC before #1119 deployed (no
// software-dev-explicit-asks-v1 marker), through Confirm, a fair-landing
// conflict repair whose turn ended without open_pr and parked in Do for 48
// minutes, a person's Open PR, landing and done. Today's code reaches both of
// #1320's decision points in it and, finding no marker, decides as it did then.
it('replays every decision of thesis #12, a run begun before explicit asks', async () => {
  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url)),
  });
  const json = JSON.parse(zlib.gunzipSync(fs.readFileSync(
    new URL('./fixtures/history-thesis-12-landing-repair.json.gz', import.meta.url))).toString('utf8'));
  await Worker.runReplayHistory({ workflowBundle }, historyFromJson(json), 'task_mx33epoj15fc85228a');
}, 120_000);

// Recorded at fc3e8552 (tests/github-pr-pipeline.test.ts and
// tests/pipeline-recovery.test.ts, their rounds shortened to 300 ms), before
// waits stopped recording the time passing (tavya-error 418ba394d9ba31f1): a
// v1.30 task waiting for its pull request in Review, republishing every round,
// and a v1.30 Do turn retried for credit 8 times, past the continue-as-new
// threshold (80 events). Each is still waiting: replay decides as it did then.
it('replays task histories recorded before history bounding', async () => {
  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url)),
  });
  for (const name of ['history-long-prechange', 'history-landing-duplicate-prechange',
    'history-admission-prechange', 'history-admission-justdo-prechange', 'history-long-past-threshold-prechange',
    'history-landing-duplicate-v1_20-prechange', 'history-long-v1_23-prechange', 'history-merge-queue-prechange',
    'history-subtask-barrier-prechange', 'history-merge-failed-prechange', 'history-turn-failed-prechange',
    'history-infra-retry-prechange', 'history-resource-review-prechange', 'history-resource-review-justdo-prechange', 'history-landing-hold-prechange',
    'history-responder-ask-prechange', 'history-reply-pause-prechange', 'history-coordinator-rest-prechange',
    'history-pull-request-wait-prechange', 'history-capacity-wait-prechange']) {
    const file = new URL(`./fixtures/${name}.json`, import.meta.url);
    const json = JSON.parse(fs.existsSync(file) ? fs.readFileSync(file, 'utf8')
      : zlib.gunzipSync(fs.readFileSync(new URL(`${file.href}.gz`))).toString('utf8'));
    await Worker.runReplayHistory({ workflowBundle }, historyFromJson(json), name);
  }
}, 120_000);
