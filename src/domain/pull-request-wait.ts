/**
 * A task that finished with pull requests of its own still open waits in Do
 * for them to land (software-dev ≥ 1.30, SPEC §11.1: `awaitPullRequests`, or
 * `finish()` after a cancel). Each lands through its own record, whose Review
 * may wait on people. That Review is the task's only decision then, though the
 * task itself shows no Review: so Confirm sent to the task means that one, and
 * its wait says whom it waits on (tavya-error 299527cd1d941826: News Platform #6
 * waited eight days on a Review nobody reading the task could see or reach).
 */
import type { TaskShipment, TaskView } from './types.js';

type WaitView = Pick<TaskView, 'stage' | 'status' | 'waitingFor' | 'shipments'>;

/** The workflow's words for this wait (`awaitPullRequests`, `finish()`), and
 * only this one: a wait for ordinary sub-tasks is a `subtask` wait too. */
const PULL_REQUEST_WAIT = /^(?:Finishing: waiting for|Waiting for) (?:the pull request for "|\d+ pull requests)/;

/** The open pull requests of its own a task waits on to land, with nothing else
 * left of it to do; none when it is working, in Review, or waits on anything else. */
export function awaitedPullRequests(view: WaitView | undefined): TaskShipment[] {
  if (!view || view.stage !== 'do' || view.status !== 'waiting' || view.waitingFor?.kind !== 'subtask') return [];
  if (!PULL_REQUEST_WAIT.test(view.waitingFor.detail ?? '')) return [];
  return (view.shipments ?? []).filter((shipment) => shipment.state === 'open');
}

/** A pull request's record waits in its Review on people (its Confirm). */
export function reviewWaitsOnPeople(view: Pick<TaskView, 'stage' | 'status' | 'waitingFor'> | undefined): boolean {
  return view?.stage === 'review' && view.status === 'waiting' && view.waitingFor?.kind === 'human';
}

/** One awaited pull request, as its record stands. */
export interface AwaitedPullRequest { checkout: string; childTaskId: string; inReview: boolean; waitingOn?: string }

/**
 * The task's wait, saying which of its pull requests wait in Review and on
 * whom: "Waiting for the pull request for "news-platform" to land: it is in
 * Review, waiting on Ila". Unchanged when none waits in Review (landing, CI,
 * changes asked of the agent): the record's own wait says what it does.
 */
export function pullRequestWaitDetail(detail: string, awaited: AwaitedPullRequest[]): string {
  const inReview = awaited.filter((pull) => pull.inReview);
  if (!inReview.length) return detail;
  const whom = [...new Set(inReview.map((pull) => pull.waitingOn).filter((who): who is string => !!who))];
  const on = whom.length ? `, waiting on ${whom.join('; ')}` : '';
  if (awaited.length === 1) return `${detail}: it is in Review${on}`;
  const names = inReview.map((pull) => `"${pull.checkout}"`).join(', ');
  return `${detail}: ${inReview.length === awaited.length ? 'all' : names} in Review${on}`;
}

/**
 * What `open_pr` tells a main agent finishing while pull requests of its own
 * wait in Review on people: the task waits for them to land first, and they
 * are confirmed there, by the people named, not by another open_pr. Its agent
 * on News Platform #6 told people its work was "sent back to Review, so you
 * can confirm it now" after each open_pr, and nothing they could see changed.
 */
export function pullRequestsInReviewNote(view: Pick<TaskView, 'shipments' | 'subTaskSummaries'> | undefined): string | undefined {
  const records = new Map((view?.subTaskSummaries ?? []).map((child) => [child.id, child]));
  const waiting = (view?.shipments ?? []).filter((shipment) => shipment.state === 'open')
    .map((shipment) => ({ shipment, record: records.get(shipment.childTaskId) }))
    .filter(({ record }) => reviewWaitsOnPeople(record?.lastView));
  if (!waiting.length) return undefined;
  const one = waiting.length === 1;
  const said = waiting.map(({ shipment, record }) => {
    const whom = record?.humanSignals?.confirm?.waitingOn;
    return `"${shipment.checkout}"${whom ? ` (waiting on ${whom})` : ''}`;
  }).join(', ');
  return `Your pull request${one ? '' : 's'} for ${said} ${one ? 'is' : 'are'} still in ${one ? 'its' : 'their'} own Review: `
    + `this task waits for ${one ? 'it' : 'them'} to land before anything else, and Confirm on this task (or on its Status card's review) approves ${one ? 'it' : 'them'}. `
    + `Say so in your reply: calling open_pr again changes nothing.`;
}
