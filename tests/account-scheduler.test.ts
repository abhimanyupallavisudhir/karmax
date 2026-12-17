import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>(),
  signal: vi.fn(async (...args: any[]) => args.length ? undefined : undefined), rotate: vi.fn(), condition: vi.fn(), patches: new Set<string>(),
  plan: vi.fn(), info: { historyLength: 1, continueAsNewSuggested: false } }));
vi.mock('@temporalio/workflow', async (original) => ({
  ...await original<typeof import('@temporalio/workflow')>(),
  defineSignal: (name: string) => name, defineQuery: (name: string) => name, defineUpdate: (name: string) => name,
  setHandler: (name: string, handler: (...args: any[]) => any) => state.handlers.set(name, handler),
  proxyActivities: () => ({ isTaskAlive: async () => true, planAccountGrants: (...args: any[]) => state.plan(...args) }),
  getExternalWorkflowHandle: (taskId: string) => ({ signal: (...args: any[]) => state.signal(taskId, ...args) }),
  continueAsNew: (...args: any[]) => state.rotate(...args),
  makeContinueAsNewFunc: (options: { workflowTaskTimeout?: string }) => (...args: any[]) => {
    // Every rotation gives the next run the workflow-task timeout (tavya-error 96e3847f19e1b000).
    if (options.workflowTaskTimeout !== '60s') throw new Error('continued without the workflow-task timeout');
    return state.rotate(...args);
  },
  sleep: () => new Promise(() => {}),
  condition: (...args: any[]) => state.condition(...args),
  patched: (id: string) => state.patches.has(id),
  allHandlersFinished: () => true,
  log: { warn: vi.fn() },
  workflowInfo: () => state.info,
}));
import { accountCoordinator } from '../src/coordinators/account.js';

/**
 * The account coordinator under the quota scheduler (wiki features/quota-scheduling):
 * it asks the planner which queued turns get which login, keeps the others back
 * until something changes or the plan's recheck time, and serves in arrival
 * order if the planner fails.
 */
const stop = new Error('stop');
const MARKERS = ['account-coordinator-return-identity-v1', 'account-coordinator-credential-wait-v1', 'account-coordinator-lease-sweep-v1',
  'account-quota-scheduler-v1', 'account-coordinator-passthrough-apart-v1'];
const login = (id: string) => ({ id, provider: 'claude', kind: 'login', configHome: `/home/${id}`, status: 'available', inUse: 0, maxConcurrent: 10 });
const run = (queue: any[], accounts = [login('a'), login('b')]) =>
  accountCoordinator({ state: { accounts, queue, processed: 0, historyPolicyVersion: 2 } } as any);
const grants = () => state.signal.mock.calls.map(([taskId, , payload]) => [taskId, (payload as any).accountId]);

beforeEach(() => {
  state.handlers.clear(); state.signal.mockClear(); state.plan.mockReset();
  state.patches = new Set(MARKERS);
  state.rotate.mockReset().mockImplementation(async () => { throw stop; });
  state.condition.mockReset();
});

it('grants what the plan says, holds the rest until the plan\'s recheck time', async () => {
  state.plan.mockResolvedValue({ grants: [{ taskId: 'urgent', turnId: 't2', accountId: 'b' }],
    holds: [{ taskId: 'low', turnId: 't1', status: 'held', until: 123 }], recheckMs: 90_000 });
  const parks: (number | undefined)[] = [];
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout === undefined) { if (!predicate()) throw stop; return true; }
    parks.push(timeout);
    // The query explains the held turn while it waits.
    expect(state.handlers.get('accountLease')!({ taskId: 'low', turnId: 't1' }))
      .toEqual({ waiting: true, reason: 'held', detail: 'Held for higher-priority work', heldUntil: 123 });
    throw stop;
  });
  await expect(run([{ taskId: 'low', turnId: 't1', provider: 'claude', allowed: ['a', 'b'] },
    { taskId: 'urgent', turnId: 't2', provider: 'claude', allowed: ['a', 'b'] }])).rejects.toBe(stop);
  expect(grants()).toEqual([['urgent', 'b']]);
  expect(parks).toEqual([90_000]);
  expect(state.plan).toHaveBeenCalledWith(expect.objectContaining({
    queue: [expect.objectContaining({ taskId: 'low' }), expect.objectContaining({ taskId: 'urgent' })],
    accounts: expect.arrayContaining([expect.objectContaining({ id: 'a', kind: 'login', inUse: 0 })]) }));
});

// A login the provider still serves, but whose windows the scheduler reads as
// used up, used to explain itself as "Waiting for a free slot" ("Waiting for
// credential" in the console) while the login looked free.
it('says a turn waits for quota, or for a slot, as the plan says — never for a credential', async () => {
  state.plan.mockResolvedValue({ grants: [], holds: [
    { taskId: 'spent', turnId: 't1', status: 'quota', until: 456 },
    { taskId: 'full', turnId: 't2', status: 'next' },
  ], recheckMs: 60_000 });
  const answers: unknown[] = [];
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout === undefined) { if (!predicate()) throw stop; return true; }
    answers.push(state.handlers.get('accountLease')!({ taskId: 'spent', turnId: 't1' }),
      state.handlers.get('accountLease')!({ taskId: 'full', turnId: 't2' }));
    throw stop;
  });
  await expect(run([{ taskId: 'spent', turnId: 't1', provider: 'claude', allowed: ['a'] },
    { taskId: 'full', turnId: 't2', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(answers).toEqual([
    { waiting: true, reason: 'quota', detail: 'Out of quota until a login resets', earliestResetAt: 456 },
    { waiting: true, reason: 'slot', detail: 'Every allowed login is running all it may' },
  ]);
});

it('plans again as soon as something changes under a held turn', async () => {
  state.plan
    .mockResolvedValueOnce({ grants: [], holds: [{ taskId: 'low', turnId: 't1', status: 'held' }], recheckMs: 600_000 })
    .mockResolvedValueOnce({ grants: [{ taskId: 'low', turnId: 't1', accountId: 'a' }], holds: [], recheckMs: 600_000 });
  let parks = 0;
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout === undefined) { if (!predicate()) throw stop; return true; }
    if (++parks > 1) throw stop;
    // Someone dragged it: the API's replan signal wakes the park.
    state.handlers.get('replanAccounts')!();
    return predicate();
  });
  await expect(run([{ taskId: 'low', turnId: 't1', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(state.plan).toHaveBeenCalledTimes(2);
  expect(grants()).toEqual([['low', 'a']]);
});

it('ignores a planned grant the coordinator can no longer honour', async () => {
  state.plan.mockResolvedValue({ grants: [{ taskId: 't', turnId: 'x', accountId: 'b' }], holds: [], recheckMs: 60_000 });
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout === undefined) { if (!predicate()) throw stop; return true; }
    throw stop;
  });
  // The plan names a login the request may not use.
  await expect(run([{ taskId: 't', turnId: 'x', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(grants()).toEqual([]);
});

it('serves in arrival order when the planner fails', async () => {
  state.plan.mockRejectedValue(new Error('planner down'));
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout !== undefined) throw stop;
    if (!predicate()) throw stop;
    return true;
  });
  await expect(run([{ taskId: 'first', turnId: '1', provider: 'claude', allowed: ['a'] },
    { taskId: 'second', turnId: '2', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(grants()).toEqual([['first', 'a'], ['second', 'a']]);
});

it('grants a passthrough (no login to spend) without planning', async () => {
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout !== undefined || !predicate()) throw stop;
    return true;
  });
  await expect(run([{ taskId: 'key', turnId: '1', provider: 'claude', allowed: [] }])).rejects.toBe(stop);
  expect(state.plan).not.toHaveBeenCalled();
  expect(grants()).toEqual([['key', '(passthrough)']]);
});

// tavya.io, 2026-12-10 01:03:43 (#1378): pramana#231's credit-paid OpenCode turn
// (an empty allow-list) arrived while the planner held ten Claude turns. Planning
// ran only when every queued request needed a login, so the loop fell back to
// arrival order and gave all ten to redwood, out of its 5-hour window, in 0.6 s.
// Over the 7 days before, 275 held turns were let through this way.
const heldWhileAPassthroughArrives = async () => {
  state.plan.mockResolvedValue({ grants: [], holds: [{ taskId: 'low', turnId: '1', status: 'held', until: 9 }], recheckMs: 600_000 });
  let parks = 0;
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout === undefined) { if (!predicate()) throw stop; return true; }
    if (++parks > 1) throw stop;
    state.handlers.get('leaseAccount')!({ taskId: 'credit', turnId: '2', provider: 'opencode', allowed: [] });
    return true;
  });
  await expect(run([{ taskId: 'low', turnId: '1', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
};

it('grants a passthrough that arrives while a turn is held, and keeps holding the held turn', async () => {
  await heldWhileAPassthroughArrives();
  expect(grants()).toEqual([['credit', '(passthrough)']]);
  expect(state.plan).toHaveBeenCalledTimes(2);
  expect(state.handlers.get('accountLease')!({ taskId: 'low', turnId: '1' }))
    .toEqual({ waiting: true, reason: 'held', detail: 'Held for higher-priority work', heldUntil: 9 });
});

it('replays a history from before that change the way it ran (arrival order)', async () => {
  state.patches.delete('account-coordinator-passthrough-apart-v1');
  await heldWhileAPassthroughArrives();
  expect(grants()).toEqual([['low', 'a'], ['credit', '(passthrough)']]);
});

it('keeps the arrival-order path for a coordinator whose history predates the scheduler', async () => {
  state.patches.delete('account-quota-scheduler-v1');
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout !== undefined || !predicate()) throw stop;
    return true;
  });
  await expect(run([{ taskId: 'first', turnId: '1', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(state.plan).not.toHaveBeenCalled();
  expect(grants()).toEqual([['first', 'a']]);
});

it('lists queued, granted and held turns for the Queues page', async () => {
  state.plan.mockResolvedValue({ grants: [{ taskId: 'b', turnId: '2', accountId: 'a' }],
    holds: [{ taskId: 'c', turnId: '3', status: 'held', until: 9 }], recheckMs: 60_000 });
  let view: any;
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout === undefined) { if (!predicate()) throw stop; return true; }
    view = state.handlers.get('accountQueue')!();
    throw stop;
  });
  await expect(run([{ taskId: 'b', turnId: '2', provider: 'claude', allowed: ['a'] },
    { taskId: 'c', turnId: '3', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(view).toEqual({ queue: [{ taskId: 'c', turnId: '3', provider: 'claude' }],
    granted: [expect.objectContaining({ taskId: 'b', turnId: '2', accountId: 'a' })],
    holds: [{ taskId: 'c', turnId: '3', status: 'held', until: 9 }] });
});

it('tells a lease request a decision is coming while a credential has room, so an immediate grant is acknowledged as one', async () => {
  let answer: any;
  state.plan.mockImplementation(async () => {
    // Asked while the plan is in flight.
    answer = state.handlers.get('accountLease')!({ taskId: 't', turnId: 'x' });
    return { grants: [{ taskId: 't', turnId: 'x', accountId: 'a' }], holds: [], recheckMs: 60_000 };
  });
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout !== undefined || !predicate()) throw stop;
    return true;
  });
  await expect(run([{ taskId: 't', turnId: 'x', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(answer).toEqual({ waiting: true, planning: true, reason: 'planning' });
  expect(state.handlers.get('accountLease')!({ taskId: 't', turnId: 'x' })).toEqual({ waiting: false });
});

// pramana#231: a turn whose model the credit pays for asks with an empty
// allow-list (nothing to spend, a passthrough). Asked while the coordinator was
// still sending grants to other tasks, the query read it as "No opencode
// credential": the task showed "Needs an OpenCode account" and parked its
// computer, then got its grant a moment later and ran.
it('answers a passthrough queued behind other grants as not waiting, never as a missing credential', async () => {
  state.plan.mockResolvedValue({ grants: [{ taskId: 'other', turnId: '1', accountId: 'a' }], holds: [], recheckMs: 60_000 });
  let answer: unknown;
  state.signal.mockImplementationOnce(async () => {
    // The grant to `other` is on its way when the credit-paid turn asks.
    state.handlers.get('leaseAccount')!({ taskId: 'credit', turnId: '2', provider: 'opencode', allowed: [] });
    answer = state.handlers.get('accountLease')!({ taskId: 'credit', turnId: '2' });
  });
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout !== undefined || !predicate()) throw stop;
    return true;
  });
  await expect(run([{ taskId: 'other', turnId: '1', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(answer).toEqual({ waiting: false });
  expect(grants()).toEqual([['other', 'a'], ['credit', '(passthrough)']]);
});

// #1378: held where a login has quota, but a login out of quota resets sooner.
it('says a held turn waits for a login to reset when the plan says that comes first', async () => {
  state.plan.mockResolvedValue({ grants: [], holds: [{ taskId: 'repair', turnId: '1', status: 'held', until: 77, untilReset: true }], recheckMs: 60_000 });
  let answer: unknown;
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout === undefined) { if (!predicate()) throw stop; return true; }
    answer = state.handlers.get('accountLease')!({ taskId: 'repair', turnId: '1' });
    throw stop;
  });
  await expect(run([{ taskId: 'repair', turnId: '1', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(answer).toEqual({ waiting: true, reason: 'held', detail: 'Held until a login resets', heldUntil: 77, untilReset: true });
});

// Without the scheduler (a coordinator whose history predates it) a request a
// login has room for is served at the loop's next pass: a moment away, not
// "every login is running all it may".
it('answers a servable request the loop has not reached yet as a decision coming', async () => {
  state.patches.delete('account-quota-scheduler-v1');
  let answer: unknown;
  state.signal.mockImplementationOnce(async () => {
    state.handlers.get('leaseAccount')!({ taskId: 'next', turnId: '2', provider: 'claude', allowed: ['b'] });
    answer = state.handlers.get('accountLease')!({ taskId: 'next', turnId: '2' });
  });
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout !== undefined || !predicate()) throw stop;
    return true;
  });
  await expect(run([{ taskId: 'first', turnId: '1', provider: 'claude', allowed: ['a'] }])).rejects.toBe(stop);
  expect(answer).toEqual({ waiting: true, planning: true, reason: 'planning' });
  expect(grants()).toEqual([['first', 'a'], ['next', 'b']]);
});

// A credential that really is missing still says so, once the loop has parked it.
it('still names a missing vendor once the loop has parked the request', async () => {
  let answer: unknown;
  state.condition.mockImplementation(async (predicate: () => boolean, timeout?: number) => {
    if (timeout === undefined) { if (!predicate()) throw stop; return true; }
    answer = state.handlers.get('accountLease')!({ taskId: 'vendorless', turnId: '1' });
    throw stop;
  });
  await expect(run([{ taskId: 'vendorless', turnId: '1', provider: 'opencode', allowed: ['missing:org_1:openrouter'] }]))
    .rejects.toBe(stop);
  expect(answer).toEqual({ waiting: true, reason: 'login', need: { provider: 'openrouter' },
    detail: 'No openrouter credential — add one, or stop this agent' });
  expect(grants()).toEqual([]);
});
