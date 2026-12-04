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
// Recorded at c24c6498, before landing holds went to the agent that created
// the task and GitHub errors backed off (#1230): an agent-created task held on
// a person after three GitHub errors, retried by Confirm, held on a draft pull
// request, sent back to Do by a follow-up and held again.
it('replays task histories recorded before history bounding', async () => {
  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url)),
  });
  for (const name of ['history-long-prechange', 'history-landing-duplicate-prechange',
    'history-admission-prechange', 'history-admission-justdo-prechange', 'history-long-past-threshold-prechange',
    'history-landing-duplicate-v1_20-prechange', 'history-long-v1_23-prechange', 'history-merge-queue-prechange',
    'history-subtask-barrier-prechange', 'history-merge-failed-prechange', 'history-turn-failed-prechange',
    'history-infra-retry-prechange', 'history-resource-review-prechange', 'history-resource-review-justdo-prechange', 'history-landing-hold-prechange']) {
    const file = new URL(`./fixtures/${name}.json`, import.meta.url);
    const json = JSON.parse(fs.existsSync(file) ? fs.readFileSync(file, 'utf8')
      : zlib.gunzipSync(fs.readFileSync(new URL(`${file.href}.gz`))).toString('utf8'));
    await Worker.runReplayHistory({ workflowBundle }, historyFromJson(json), name);
  }
}, 120_000);
