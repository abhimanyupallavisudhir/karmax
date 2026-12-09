import { describe, expect, it, vi } from 'vitest';
import { makeCoordinatorActivities } from '../src/activities/coordinator.js';

/**
 * What a lease request tells its turn (leaseAccount). A "needs a credential"
 * answer becomes the task's "Needs an … account" and parks its computer, so it
 * is said only when a second look agrees (pramana#231: a passing state of the
 * coordinator flashed it before turns that then ran normally).
 */
function activities(answers: unknown[]) {
  const query = vi.fn(async () => answers.length > 1 ? answers.shift() : answers[0]);
  const client = { workflow: { signalWithStart: vi.fn(async () => undefined), getHandle: () => ({ query }) } };
  return { query, coord: makeCoordinatorActivities({ client: client as any, taskQueue: 'q', loginConfirmMs: 1 }) };
}
const missing = { waiting: true, reason: 'login', detail: 'No opencode credential — add one, or stop this agent' };

describe('leaseAccount acknowledgement', () => {
  it('does not report a missing credential the coordinator resolves on a second look', async () => {
    const { coord, query } = activities([missing, { waiting: false }]);
    await expect(coord.leaseAccount('task', 'turn', 'opencode', [])).resolves.toEqual({ waiting: false });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('reports a missing credential that is still missing on the second look', async () => {
    const { coord, query } = activities([missing, missing]);
    await expect(coord.leaseAccount('task', 'turn', 'opencode', ['missing:org_1:opencode'])).resolves.toEqual(missing);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('answers any other wait at once', async () => {
    const quota = { waiting: true, reason: 'quota', detail: 'Out of quota until a login resets', earliestResetAt: 5 };
    const { coord, query } = activities([quota]);
    await expect(coord.leaseAccount('task', 'turn', 'claude', ['a'])).resolves.toEqual(quota);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
