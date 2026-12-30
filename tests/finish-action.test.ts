import { describe, expect, it } from 'vitest';
import { FINISH_LABEL, finishTip } from '../src/domain/finish-action.js';

/** Finish (formerly Confirm) ends a task's Review: its tip says what the click does. */
describe('Finish', () => {
  it('is called Finish', () => {
    expect(FINISH_LABEL).toBe('Finish');
  });

  it('approves and merges the pull request, or the pull requests when there are several', () => {
    expect(finishTip({ nothingToLand: false, pullRequests: true, openPrs: 1 })).toBe('Approve and merge the PR');
    expect(finishTip({ nothingToLand: false, pullRequests: true, openPrs: 3 })).toBe('Approve and merge the PRs');
    // Before the pull request is open (or once it is merged), still the one.
    expect(finishTip({ nothingToLand: false, pullRequests: true, openPrs: 0 })).toBe('Approve and merge the PR');
  });

  it('ends the task when nothing lands (a report with no changes)', () => {
    expect(finishTip({ nothingToLand: true, pullRequests: true, openPrs: 0 })).toBe('End the task');
    expect(finishTip({ nothingToLand: true, pullRequests: false, openPrs: 0 })).toBe('End the task');
  });

  it('merges the changes where work lands without a pull request', () => {
    expect(finishTip({ nothingToLand: false, pullRequests: false, openPrs: 0 })).toBe('Approve and merge the changes');
  });
});
