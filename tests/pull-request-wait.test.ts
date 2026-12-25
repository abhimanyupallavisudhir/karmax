import { describe, expect, it } from 'vitest';
import { awaitedPullRequests, pullRequestWaitDetail, pullRequestsInReviewNote } from '../src/domain/pull-request-wait.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import { REPLY_ONCE } from '../src/agent/turn-answer.js';
import type { TaskShipment, TaskView } from '../src/domain/types.js';

/** tavya-error 299527cd1d941826: a task waiting on its own pull request's Review (SPEC §11.1). */
const shipment = (checkout: string, state: TaskShipment['state'] = 'open'): TaskShipment => ({ checkout, childTaskId: `task_${checkout}`,
  branch: `tavya/task_${checkout}`, fromBranch: 'tavya/task_parent', head: 'abc', target: 'main', state, requestId: `finish-1:${checkout}` });
const waiting = (detail: string, shipments: TaskShipment[]) =>
  ({ stage: 'do', status: 'waiting', waitingFor: { kind: 'subtask', detail }, shipments }) as Pick<TaskView, 'stage' | 'status' | 'waitingFor' | 'shipments'>;

describe('a task waiting on its own pull requests', () => {
  it('is only the workflow\'s pull-request wait, with nothing else left to do', () => {
    const open = [shipment('news'), shipment('old', 'landed')];
    expect(awaitedPullRequests(waiting('Waiting for the pull request for "news" to land', open)).map((s) => s.checkout)).toEqual(['news']);
    expect(awaitedPullRequests(waiting('Waiting for 2 pull requests to land', open))).toHaveLength(1);
    expect(awaitedPullRequests(waiting('Finishing: waiting for the pull request for "news" to land or close', open))).toHaveLength(1);
    // Its agent's wait for ordinary sub-tasks, its agent working, or in Review: not this.
    expect(awaitedPullRequests(waiting('Waiting for its sub-task', open))).toEqual([]);
    expect(awaitedPullRequests({ ...waiting('Waiting for the pull request for "news" to land', open), status: 'active' })).toEqual([]);
    expect(awaitedPullRequests({ ...waiting('Waiting for the pull request for "news" to land', open), stage: 'review' })).toEqual([]);
  });

  it('says which wait in Review and on whom', () => {
    const one = 'Waiting for the pull request for "news" to land';
    expect(pullRequestWaitDetail(one, [{ checkout: 'news', childTaskId: 'a', inReview: true, waitingOn: 'Ila' }]))
      .toBe(`${one}: it is in Review, waiting on Ila`);
    expect(pullRequestWaitDetail(one, [{ checkout: 'news', childTaskId: 'a', inReview: false }])).toBe(one);
    const two = 'Waiting for 2 pull requests to land';
    expect(pullRequestWaitDetail(two, [{ checkout: 'news', childTaskId: 'a', inReview: true, waitingOn: 'Ila' },
      { checkout: 'site', childTaskId: 'b', inReview: false }])).toBe(`${two}: "news" in Review, waiting on Ila`);
    expect(pullRequestWaitDetail(two, [{ checkout: 'news', childTaskId: 'a', inReview: true, waitingOn: 'Ila' },
      { checkout: 'site', childTaskId: 'b', inReview: true, waitingOn: 'Ila' }])).toBe(`${two}: all in Review, waiting on Ila`);
  });

  it('open_pr tells the agent its pull request is still in its own Review, and where it is confirmed', async () => {
    const view: Pick<TaskView, 'shipments' | 'subTaskSummaries'> = {
      shipments: [shipment('news'), shipment('old', 'landed')],
      subTaskSummaries: [{ id: 'task_news', title: 'news', workflow: 'software-dev', pullRequest: { checkout: 'news' },
        lastView: { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } },
        humanSignals: { confirm: { allow: false, waitingOn: 'Ila' } } }],
    };
    const note = pullRequestsInReviewNote(view);
    expect(note).toBe('Your pull request for "news" (waiting on Ila) is still in its own Review: this task waits for it to land before anything else, '
      + 'and Confirm on this task (or on its Status card\'s review) approves it. Say so in your reply: calling open_pr again changes nothing.');
    let opened = 0;
    const handlers = platformToolHandlers({} as any, { taskId: 'task_parent', openPr: () => { opened++; }, signalCompletion() {},
      platformRequest: async (_method: string, at: string) => {
        if (at === '/api/tasks/task_parent') return view;
        if (at === '/api/tasks/task_parent/status') return { items: [] };
        throw new Error(`unexpected ${at}`);
      } } as any);
    expect(await handlers.open_pr!({})).toBe(`pull request requested; ${note} finish this turn now. ${REPLY_ONCE}`);
    expect(opened).toBe(1);
    // Nothing in Review (landing, or no pull request of its own): as before.
    view.subTaskSummaries![0]!.lastView = { stage: 'merge', status: 'active' };
    expect(pullRequestsInReviewNote(view)).toBeUndefined();
    expect(await handlers.open_pr!({})).toBe(`pull request requested; finish this turn now. ${REPLY_ONCE}`);
  });
});
