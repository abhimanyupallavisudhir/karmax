import { beforeEach, describe, expect, it, vi } from 'vitest';

const wf = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  activities: {} as Record<string, any>,
  wait: undefined as undefined | (() => void),
  patches: true,
  // Patch ids that answer false even when `patches` is true.
  absentPatches: new Set<string>(),
  timeout: undefined as unknown,
  // How each timed wait ended: true when its predicate came true, false at its timer.
  woke: [] as boolean[],
  childSignal: vi.fn(async () => undefined),
  startChild: undefined as undefined | ((...args: any[]) => any),
  info: { runId: 'run', historyLength: 1, historySize: 0 },
  // Signals and updates that reach a run before it registers their handlers,
  // dispatched at registration as the SDK does.
  buffered: [] as [string, unknown[]][],
  // The options of the proxy each activity was last called through.
  activityOptions: new Map<string, any>(),
}));
vi.mock('@temporalio/workflow', async (importOriginal) => ({
  ...await importOriginal<typeof import('@temporalio/workflow')>(),
  proxyActivities: (options: unknown) => new Proxy({}, { get: (_target, name: string) => {
    const activity = wf.activities[name] ?? vi.fn(async () => undefined);
    return (...args: unknown[]) => { wf.activityOptions.set(name, options); return activity(...args); };
  } }),
  defineSignal: (name: string) => name,
  defineQuery: (name: string) => name,
  defineUpdate: (name: string) => name,
  setHandler: (name: string, fn: (...args: any[]) => any, options?: { validator?: (...args: any[]) => void }) => {
    wf.handlers.set(name, fn);
    for (const [signal, args] of wf.buffered.filter(([signal]) => signal === name)) {
      wf.buffered.splice(wf.buffered.findIndex(([candidate]) => candidate === signal), 1);
      options?.validator?.(...args);
      void fn(...args);
    }
  },
  workflowInfo: () => wf.info,
  allHandlersFinished: () => true,
  continueAsNew: async (next: unknown) => { throw Object.assign(new Error('continued as new'), { next }); },
  makeContinueAsNewFunc: (options: unknown) => async (next: unknown) => {
    throw Object.assign(new Error('continued as new'), { next, options });
  },
  patched: (id: string) => wf.patches && !wf.absentPatches.has(id),
  isCancellation: () => false,
  log: { warn: vi.fn() },
  condition: async (predicate: () => boolean, timeout?: unknown) => {
    wf.timeout = timeout;
    if (!predicate()) wf.wait?.();
    if (timeout !== undefined) wf.woke.push(predicate());
    if (!predicate() && timeout !== undefined) return false;
    // A handler may wait for the main flow (a continued run's conversation load).
    // A pending wake (the barrier's hoisted one) stays pending while the flow runs on.
    for (let tick = 0; tick < 500 && !predicate(); tick++) await new Promise((resolve) => setImmediate(resolve));
    if (!predicate()) throw new Error('test: unexpected wait');
    return true;
  },
  startChild: async (...args: any[]) => wf.startChild?.(...args) ?? { result: () => new Promise(() => {}) },
  getExternalWorkflowHandle: () => ({ signal: wf.childSignal }),
  CancellationScope: class { async run(fn: () => any) { return fn(); } cancel() {} },
}));
import { justDoV1_7 } from '../src/workflows/just-do.js';
import { mergeOnlyV1_7 } from '../src/workflows/merge-only.js';
import { softwareDevV1_20, softwareDevV1_26, softwareDevV1_27, softwareDevV1_28, softwareDevV1_29, softwareDevV1_30, subtaskRaiseText,
  SILENT_TURN_NOTE, SILENT_TURN_DETAIL, REPEATED_REPAIR_NOTE } from '../src/workflows/software-dev.js';
import { ActivityFailure, ApplicationFailure, RetryState } from '@temporalio/common';
import { createAgentTurnLeaser } from '../src/workflows/agent-turn-lease.js';
import { makeTurnPreparationActivities } from '../src/activities/turn-preparation.js';
import { TASK_WORKFLOW_TASK_TIMEOUT } from '../src/workflows/names.js';

/** Recorded before #1119, a Do turn that asked nothing waited for input. */
const EXPLICIT_ASKS = 'software-dev-explicit-asks-v1';
/** A history recorded before EXPLICIT_ASKS lacks this too: it is recorded at the decision, live (#1320). */
const EXPLICIT_ASKS_LIVE = 'software-dev-explicit-asks-live-v1';
const input = { taskId: 'task', projectId: 'project', title: 'T', prompt: 'work',
  project: { repos: [] }, confirm: { layers: [] } } as any;
beforeEach(() => {
  wf.childSignal.mockClear(); wf.handlers.clear(); wf.wait = undefined; wf.patches = true; wf.startChild = undefined;
  wf.buffered = [];
  wf.activityOptions = new Map();
  wf.woke = [];
  wf.absentPatches = new Set();
  wf.info = { runId: 'run', historyLength: 1, historySize: 0 };
  wf.activities = {
    restoreChildTasks: vi.fn(async () => []),
    unsavedResourceCandidates: vi.fn(async () => []),
    settledChildTasks: vi.fn(async () => []),
    createWorld: vi.fn(async () => ({ id: 'task', kind: 'worktree', root: '/tmp/test', branch: 'b', base: 'main' })),
    publishView: vi.fn(async () => undefined),
    accountPoolSize: vi.fn(async () => 1),
    resolveProvider: vi.fn(async () => 'mock'),
    // The real preparation over the stubbed reads, so each test's pool size and
    // provider reach the workflow however it batches them.
    prepareAgentTurn: (args: any) => makeTurnPreparationActivities(wf.activities as any, wf.activities as any).prepareAgentTurn(args),
    leaseAccount: vi.fn(async (_task, turnId) => {
      wf.handlers.get('accountGranted')!({ turnId, accountId: '(denied)' });
      return { waiting: false };
    }),
    runAgentTurn: vi.fn(async () => ({})),
    commitWork: vi.fn(async () => ({ committed: true })),
  };
});

it('WF-9: denied credentials park just-do visibly and cancellation completes', async () => {
  wf.wait = () => {
    const view = wf.handlers.get('view')!();
    expect(view.status).toBe('waiting');
    expect(view.waitingFor?.detail).toContain('credential');
    wf.handlers.get('cancel')!();
  };
  expect(await justDoV1_7(input)).toEqual({ stage: 'cancelled' });
  expect(wf.activities.runAgentTurn).not.toHaveBeenCalled();
});

it('WF-10: a confirm signal cannot bypass failed workflow checks', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.runWorkflowChecks = vi.fn(async () => ({ passed: false, detail: 'failing tests' }));
  wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
    if (view.stage === 'review') wf.handlers.get('confirm')!();
  });
  wf.activities.finalizeMergeActivity = vi.fn();
  wf.wait = () => wf.handlers.get('cancel')!();
  expect(await mergeOnlyV1_7({ ...input, branch: 'proposal', workflowEdit: true })).toEqual({ stage: 'cancelled' });
  expect(wf.activities.finalizeMergeActivity).not.toHaveBeenCalled();
  expect(wf.activities.publishView.mock.calls.some((call: any[]) => call[1].stage === 'merge')).toBe(false);
});

it('LT-14: just-do status publications reuse the conversation snapshot', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  await justDoV1_7(input);
  const writes = wf.activities.publishView.mock.calls;
  expect(writes.length).toBeGreaterThan(3);
  expect(writes.filter((call: any[]) => call[1].messages)).toHaveLength(1);
  expect(writes.every((call: any[]) => typeof call[2] === 'string')).toBe(true);
});

it('WF-11: cancel during the pre-turn publication prevents invocation', async () => {
  let cancelled = false;
  const host = { taskId: 'task', projectId: 'project', task: () => input,
    world: () => undefined, status: () => 'active' as const, setStatus: vi.fn(),
    setWaitingFor: vi.fn(), setAgentTurn: vi.fn(), cancelled: () => cancelled,
    publish: async () => { cancelled = true; } };
  const leaser = createAgentTurnLeaser({} as any, { accountPoolSize: async () => 0 } as any, host);
  await leaser.init();
  const turn = vi.fn();
  await expect(leaser.run('do', turn)).rejects.toThrow();
  expect(turn).not.toHaveBeenCalled();
});

it('WF-22: a grant racing cancellation is returned without running the agent', async () => {
  let cancelled = false;
  const host = { taskId: 'task', projectId: 'project', task: () => input,
    world: () => undefined, status: () => 'active' as const, setStatus: vi.fn(),
    setWaitingFor: vi.fn(), setAgentTurn: vi.fn(), cancelled: () => cancelled,
    publish: async () => undefined };
  const coordinator = { accountPoolSize: async () => 1, returnAccount: vi.fn(async () => undefined),
    leaseAccount: async (_task: string, turnId: string) => {
      cancelled = true;
      wf.handlers.get('accountGranted')!({ turnId, accountId: 'login' });
    } };
  const leaser = createAgentTurnLeaser(wf.activities as any, coordinator as any, host);
  await leaser.init();
  const turn = vi.fn();
  await expect(leaser.run('do', turn)).rejects.toThrow();
  expect(turn).not.toHaveBeenCalled();
  expect(coordinator.returnAccount).toHaveBeenCalledWith('login', { taskId: 'task', turnId: expect.any(String) });
});

it('WF-11: software-dev rechecks cancellation after publishing admission', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
    if (view.waitingFor?.kind === 'agentSlot') wf.handlers.get('cancel')!();
  });
  expect(await softwareDevV1_26(input)).toEqual({ stage: 'cancelled' });
  expect(wf.activities.runAgentTurn).not.toHaveBeenCalled();
});

it('WF-22: software-dev returns an account granted concurrently with cancellation', async () => {
  wf.activities.leaseAccount.mockImplementation(async (_id: string, turnId: string) => {
    wf.handlers.get('accountGranted')!({ turnId, accountId: 'login' });
    wf.handlers.get('cancel')!();
  });
  wf.activities.returnAccount = vi.fn(async () => undefined);
  expect(await softwareDevV1_26(input)).toEqual({ stage: 'cancelled' });
  expect(wf.activities.runAgentTurn).not.toHaveBeenCalled();
  expect(wf.activities.returnAccount).toHaveBeenCalledWith('login', { taskId: 'task', turnId: expect.any(String) });
});

it('WF-12: a human gate after an agent layer publishes a waiting state', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.runAgentTurn.mockImplementation(async ({ role }: any) => role === 'confirm'
    ? { confirmDecision: { action: 'confirm' } } : { openPrRequested: true, completed: true });
  let humanGate = false;
  wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
    if (view.stage === 'review' && view.waitingFor?.kind === 'human') {
      humanGate = true;
      expect(view.status).toBe('waiting');
      wf.handlers.get('cancel')!();
    }
  });
  wf.wait = () => wf.handlers.get('cancel')!();
  expect(await softwareDevV1_26({ ...input, confirm: { layers: [{ kind: 'agent' }, { kind: 'human' }] } })).toEqual({ stage: 'cancelled' });
  expect(humanGate).toBe(true);
});

it.each([['just-do', justDoV1_7], ['merge-only', mergeOnlyV1_7]] as const)(
  'WF-12: %s restores waiting after agent confirmation', async (_name, workflow) => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.runAgentTurn.mockResolvedValue({ confirmDecision: { action: 'confirm' } });
    let humanGate = false;
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
      if (view.waitingFor?.kind === 'human') {
        humanGate = true;
        expect(view.status).toBe('waiting');
        wf.handlers.get('cancel')!();
      }
    });
    wf.wait = () => wf.handlers.get('cancel')!();
    await workflow({ ...input, branch: 'b', confirm: { layers: [{ kind: 'agent' }, { kind: 'human' }] } });
    expect(humanGate).toBe(true);
  });

it('WF-16: account pool lookup failures do not enable credential passthrough', async () => {
  const error = new Error('coordinator unavailable');
  const leaser = createAgentTurnLeaser({} as any, { accountPoolSize: async () => { throw error; } } as any, {} as any);
  await expect(leaser.init()).rejects.toBe(error);
});

it('WF-16: refreshes a formerly empty pool before the next turn', async () => {
  const coordinator = { accountPoolSize: vi.fn().mockResolvedValueOnce(0).mockResolvedValue(1),
    leaseAccount: vi.fn(async (_task, turnId) => {
      wf.handlers.get('accountGranted')!({ turnId, accountId: '(denied)' });
    }) };
  const host = { taskId: 'task', projectId: 'project', task: () => input,
    world: () => undefined, status: () => 'active' as const, setStatus: vi.fn(), setWaitingFor: vi.fn(),
    setAgentTurn: vi.fn(), cancelled: () => false, publish: async () => undefined };
  const leaser = createAgentTurnLeaser(wf.activities as any, coordinator as any, host);
  await leaser.init();
  const turn = vi.fn();
  await expect(leaser.run('do', turn)).rejects.toThrow('credential');
  expect(turn).not.toHaveBeenCalled();
  expect(coordinator.leaseAccount).toHaveBeenCalled();
});

it('WF-8: lifecycle replacement preserves detached children', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.prepareChildTask = vi.fn(async () => ({ ...input, taskId: 'child' }));
  wf.activities.runAgentTurn.mockResolvedValue({ subTasks: [{ title: 'child', prompt: 'work' }] });
  wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
    if (view.subTasks?.length) wf.handlers.get('prepareLifecycleReplacement')!();
  });
  await softwareDevV1_26(input);
  expect(wf.childSignal).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'cancel' }));
  expect(wf.childSignal).not.toHaveBeenCalledWith('cancel');
});

it('WF-8: a replacement parent restores its child barrier and pending questions', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.restoreChildTasks = vi.fn(async () => [{ taskId: 'child', title: 'Child',
    waiting: true, detail: 'Please review' }]);
  let restored = false;
  wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
    if (view.subTasks?.includes('child')) { restored = true; wf.handlers.get('prepareLifecycleReplacement')!(); }
  });
  await softwareDevV1_26({ ...input, recovery: { messages: [], resumeStage: 'do' } });
  expect(restored).toBe(true);
  expect(wf.handlers.has('childSettled')).toBe(true);
});

it.each([['just-do', justDoV1_7], ['software-dev', softwareDevV1_26]] as const)(
  'WF-3: %s waits for the durable connection notification without polling', async (_name, workflow) => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.pendingServiceConnections = vi.fn(async () => 1);
    let waited = false;
    wf.wait = () => {
      expect(wf.handlers.get('view')!().waitingFor.detail).toContain('Connect the requested app');
      expect(wf.timeout).toBeUndefined();
      waited = true;
      wf.handlers.get('cancel')!();
    };
    await workflow(input);
    expect(waited).toBe(true);
  });

it.each([['just-do', justDoV1_7], ['software-dev', softwareDevV1_26]] as const)(
  '#1481: %s waits on a step to turn on a person\'s browsing relay, never asking its Responder, and goes on when it is answered', async (_name, workflow) => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    let open = true;
    wf.activities.pendingRelayAsk = vi.fn(async () => open ? { detail: 'Turn on browsing through your computer: the tavya app\'s switch, or `tavya relay`.' } : null);
    let turns = 0;
    wf.activities.runAgentTurn.mockImplementation(async ({ role }: any) => {
      // A Responder asked would be the bug: it cannot turn on someone's computer.
      expect(role).not.toBe('responder');
      turns++;
      return {};
    });
    let waited = 0;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (waited++ === 0) {
        expect(view.waitingFor).toEqual({ kind: 'human', reason: 'request', detail: expect.stringContaining('Turn on browsing through your computer') });
        expect(wf.timeout).toBeUndefined();
        // Put aside (or withdrawn): the wait checks again (connectionsChanged).
        open = false;
        wf.handlers.get('connectionsChanged')!();
        return;
      }
      wf.handlers.get('cancel')!();
    };
    await workflow({ ...input, responder: { kind: 'agent' } });
    expect(waited).toBeGreaterThanOrEqual(1);
    expect(wf.activities.pendingRelayAsk).toHaveBeenCalledTimes(2);
    expect(turns).toBe(1);
  });

// tavya-error 30025cdc780b9978 (admin-docs #13): a turn that opened its pull
// request was held in Do by a device step an earlier turn had asked ("Update
// the tavya extension"), with only Cancel offered: open_pr never reached Review.
describe('a device step does not hold a task whose agent finished with open_pr', () => {
  // A task with a repository: open_pr opens a pull request.
  const task = { ...input, project: { repos: ['app'] }, confirm: { layers: [{ kind: 'human' }] } };
  const step = 'Waiting for Ada: Update the tavya extension. This task resumes by itself once their browser is back.';

  it('a turn that opened its pull request leaves the steps it waited on and goes on to Review', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    // The step stays open for as long as the task does not leave it.
    let left = false;
    wf.activities.pendingRelayAsk = vi.fn(async (_taskId: string, opts?: { leave?: boolean }) => {
      if (opts?.leave) left = true;
      return left ? null : { detail: step };
    });
    wf.activities.runAgentTurn.mockResolvedValue({ openPrRequested: true, completed: true });
    // Past Do's waits, the proposal is checked on its way to Review.
    let reviewed = false;
    wf.activities.checkProposal = vi.fn(async () => { reviewed = true; wf.handlers.get('cancel')!(); return { ready: false, note: 'stop' }; });
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      // Held in Do by the step: the bug.
      expect(view.waitingFor?.detail).not.toBe(step);
      wf.handlers.get('cancel')!();
    };
    await softwareDevV1_30(task);
    expect(reviewed).toBe(true);
    expect(left).toBe(true);
    expect(wf.activities.pendingRelayAsk).toHaveBeenCalledWith('task', { leave: true });
  });

  it('a history recorded before the fix keeps waiting on the step, Open PR still inert there', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.absentPatches = new Set(['open-pr-ends-device-wait-v1']);
    wf.activities.pendingRelayAsk = vi.fn(async () => ({ detail: step }));
    wf.activities.runAgentTurn.mockResolvedValue({ openPrRequested: true, completed: true });
    let held: any;
    wf.wait = () => {
      held = wf.handlers.get('view')!();
      wf.handlers.get('cancel')!();
    };
    await softwareDevV1_30(task);
    expect(held).toMatchObject({ stage: 'do', waitingFor: { kind: 'human', reason: 'request', detail: step } });
    expect(held.actions.map((action: any) => action.name)).not.toContain('openPr');
    expect(wf.activities.pendingRelayAsk).toHaveBeenCalledWith('task', { autoAsk: false });
  });

  it('a person\'s Open PR while the task waits on a step sends it to Review', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    let left = false;
    wf.activities.pendingRelayAsk = vi.fn(async (_taskId: string, opts?: { leave?: boolean }) => {
      if (opts?.leave) left = true;
      return left ? null : { detail: step };
    });
    // The agent ended its turn on the step (it needs the browser): no pull request yet.
    wf.activities.runAgentTurn.mockResolvedValue({ completed: true, providerCompleted: true });
    // Past Do's waits, the proposal is checked on its way to Review.
    let reviewed = false;
    wf.activities.checkProposal = vi.fn(async () => { reviewed = true; wf.handlers.get('cancel')!(); return { ready: false, note: 'stop' }; });
    let asked = 0;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage === 'do' && view.waitingFor?.detail === step && asked++ === 0) {
        expect(view.actions.map((action: any) => action.name)).toContain('openPr');
        wf.handlers.get('openPr')!();
        return;
      }
      wf.handlers.get('cancel')!();
    };
    await softwareDevV1_30(task);
    expect(asked).toBe(1);
    expect(reviewed).toBe(true);
    expect(left).toBe(true);
  });

  // admin-docs #13 itself: parked on the step under the release before (its history has no marker), then the release
  // with the fix runs its next workflow task, which the boot nudge (PersonDevices.nudgeListed) brings: it goes to Review.
  it('a wait parked before the fix moves on to Review when the release with it tells it to look again', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.absentPatches = new Set(['open-pr-ends-device-wait-v1']);
    let left = false;
    wf.activities.pendingRelayAsk = vi.fn(async (_taskId: string, opts?: { leave?: boolean }) => {
      if (opts?.leave) left = true;
      return left ? null : { detail: step };
    });
    wf.activities.runAgentTurn.mockResolvedValue({ openPrRequested: true, completed: true });
    let reviewed = false;
    wf.activities.checkProposal = vi.fn(async () => { reviewed = true; wf.handlers.get('cancel')!(); return { ready: false, note: 'stop' }; });
    let parked = 0;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage === 'do' && view.waitingFor?.detail === step && parked++ === 0) {
        // Replay has caught up: what runs from here is the new release's code, and the patch is recorded.
        wf.absentPatches = new Set();
        wf.handlers.get('connectionsChanged')!();
        return;
      }
      wf.handlers.get('cancel')!();
    };
    await softwareDevV1_30(task);
    expect(parked).toBe(1);
    expect(left).toBe(true);
    expect(reviewed).toBe(true);
  });
});

it('WF-4: recovered conversations are not copied into every agent task input', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  let taskInput: any;
  wf.activities.runAgentTurn.mockImplementation(async ({ task }: any) => {
    taskInput = task;
    wf.handlers.get('cancel')!();
    return {};
  });
  await softwareDevV1_26({ ...input, recovery: { messages: [{ id: 'history', role: 'user', text: 'large history', ts: 0 }],
    resumeStage: 'do' } });
  expect(taskInput).toBeDefined();
  expect(taskInput.recovery).toBeUndefined();
});

it('WF-14: repeated Do and Responder exchanges eventually wait for a human', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  let rounds = 0;
  wf.activities.runAgentTurn.mockImplementation(async ({ role }: any) => {
    if (role === 'responder') return { output: ++rounds <= 3 ? 'Continue working' : undefined };
    return {};
  });
  wf.wait = () => {
    expect(wf.handlers.get('view')!().waitingFor.kind).toBe('human');
    wf.handlers.get('cancel')!();
  };
  await softwareDevV1_26({ ...input, project: { repos: ['/tmp/repo'] }, responder: { kind: 'agent' } });
  expect(rounds).toBe(3);
});

it('WF-14: caps unanswered child nags and leaves a responsive human wait', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.restoreChildTasks.mockResolvedValue([{ taskId: 'child', title: 'Child', waiting: true, detail: 'Review' }]);
  wf.activities.runAgentTurn.mockResolvedValue({ waitForSubtasks: true });
  let waits = 0;
  wf.wait = () => {
    if (++waits < 4) return;
    if (wf.handlers.get('view')!().stage === 'cancelled') return;
    expect(wf.handlers.get('view')!().waitingFor.kind).toBe('human');
    expect(wf.timeout).toBeUndefined();
    wf.handlers.get('cancel')!();
  };
  await softwareDevV1_26({ ...input, recovery: { messages: [], resumeStage: 'do' } });
  expect(waits).toBeGreaterThanOrEqual(4);
});

it('WF-4: a turn records its new messages, not the whole conversation', async () => {
  // A conversation whose replies wait for the next message, as every Do turn did before #1119.
  wf.absentPatches = new Set([EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE]);
  wf.activities.accountPoolSize.mockResolvedValue(0);
  const snapshots = new Map<string, any>();
  const { applyConversationPatch, transcriptOf } = await import('../src/domain/view-publication.js');
  wf.activities.publishView.mockImplementation(async (_id: string, view: any, reference: string) => {
    snapshots.set(reference, view.conversationPatch
      ? applyConversationPatch(snapshots.get(view.conversationPatch.base), view.conversationPatch)
      : view.messages ? { messages: view.messages, transcripts: view.transcripts } : snapshots.get(reference));
  });
  const turns: any[] = [];
  wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
    const base = args.messagesBase ? transcriptOf(snapshots.get(args.messagesBase.reference), 'do')
      .slice(0, args.messagesBase.count) : [];
    turns.push({ ...args, fullMessages: [...base, ...args.messages] });
    return { output: `Reply ${turns.length} ${'r'.repeat(2_000)}`, providerCompleted: true };
  });
  wf.wait = () => {
    if (turns.length >= 4) return wf.handlers.get('cancel')!();
    wf.handlers.get('followUp')!({ id: `u${turns.length}`, role: 'user', text: `Follow-up ${turns.length}`, ts: turns.length });
  };
  await softwareDevV1_26({ ...input, project: { repos: ['/tmp/repo'] } });
  expect(turns).toHaveLength(4);
  // The last turn still receives the whole conversation, delivered by reference.
  expect(turns[3].fullMessages.map((m: any) => m.id)).toEqual(['m0', 'a1', 'u1', 'a3', 'u2', 'a5', 'u3']);
  expect(turns[3].messagesBase).toMatchObject({ role: 'do', count: 7 });
  expect(turns[3].messages).toEqual([]);
  const writes = wf.activities.publishView.mock.calls.map((call: any[]) => call[1]);
  expect(writes.filter((view: any) => view.messages)).toHaveLength(1);
  for (const view of writes.filter((view: any) => view.conversationPatch))
    expect(JSON.stringify(view.conversationPatch).length).toBeLessThan(3_000);
});

it('WF-3: plan-blocked admission waits for the queue grant, not a timer', async () => {
  const { Store } = await import('../src/store/db.js');
  const { makeCoordinatorActivities } = await import('../src/activities/coordinator.js');
  const store = (await Store.create(':memory:', { hosted: true }));
  const organization = (await store.createOrganization({ name: 'Over limit', ownerUserId: 'owner' }));
  (await store.setOrganizationPlan(organization.id, 'team'));
  (await store.setOrganizationMembership(organization.id, 'second', 'member'));
  (await store.setOrganizationPlan(organization.id, 'free'));
  const project = (await store.createProject('Product', {}, organization.id));
  const executeUpdate = vi.fn(async () => ({ granted: false, position: 1, capacity: 0 }));
  const coordinator = makeCoordinatorActivities({ store, taskQueue: 'test', client: { workflow: {
    signalWithStart: vi.fn(async () => undefined), getHandle: vi.fn(() => ({ executeUpdate, signal: vi.fn() })),
  } } as any });
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.agentUsesHostCapacity = vi.fn(async () => true);
  wf.activities.requestAgentSlot = coordinator.requestAgentSlot;
  const waits: unknown[] = [];
  wf.wait = () => {
    waits.push(wf.timeout);
    const view = wf.handlers.get('view')!();
    if (wf.activities.runAgentTurn.mock.calls.length) return wf.handlers.get('cancel')!();
    expect(view.waitingFor).toMatchObject({ kind: 'agentSlot', detail: expect.stringContaining('Free allows 1 organization user') });
    const { turnId } = (executeUpdate.mock.calls[0] as any)[1].args[0];
    wf.handlers.get('agentSlotGranted')!({ turnId });
  };
  await softwareDevV1_26({ ...input, projectId: project.id, project: { repos: ['/tmp/repo'] } });
  expect(waits[0]).toBeUndefined();
  expect(wf.activities.runAgentTurn).toHaveBeenCalledOnce();
  (await store.close());
});

/** A landing whose unchanged CI failure repeats on the same head (duplicate
 * repair fingerprint), recorded by tests/fixtures/history-landing-duplicate-prechange. */
function repeatedLandingFailure() {
  const prs = [{ slug: 'test/repo', number: 1, headSha: 'abc', url: 'https://github.com/test/repo/pull/1' }];
  const failure = { status: 'needs-revision', prs, detail: 'CI failed on the same head.',
    repair: { kind: 'ci', preserveAuthorization: true, fingerprint: 'test/repo#1:abc:ci' } };
  Object.assign(wf.activities, {
    accountPoolSize: vi.fn(async () => 0),
    checkProposal: vi.fn(async () => ({ ready: true })), openPr: vi.fn(async () => prs),
    settleResourceReview: vi.fn(async () => ({ settled: true })), stageResourceCandidates: vi.fn(async () => ({ staged: 0, failed: 0 })), closePrs: vi.fn(async () => prs),
    mergeGithubPrs: vi.fn(async () => failure),
    withdrawGithubPrs: vi.fn(async () => ({ withdrawn: [], reconciled: prs })),
    enqueueMerge: vi.fn(async () => wf.handlers.get('mergeGranted')!()),
    mergeQueuePosition: vi.fn(async () => ({ position: 0, total: 1 })),
    proposeUpstream: vi.fn(async () => ({ prs: [], pending: [] })),
  });
  return { failure, input: { ...input, project: { repos: ['/tmp/repo'], remote: 'pr' }, recovery: {
    resumeStage: 'merge', messages: [], prs, world: { id: 'task', kind: 'worktree', root: '/tmp/test', branch: 'b', base: 'main' },
    landing: { authorization: 'authorized', validation: 'pending', provider: 'admitting', authorizedHeads: { 'test/repo#1': 'abc' },
      lastRepairFingerprint: 'test/repo#1:abc:ci', repairAttempts: 1 } } } };
}

// pramana #137 (2026-12-04): its repair merged the target into another
// checkout, #273 kept conflicting, and the task waited "outside every
// admission queue" for hours with nobody asked.
describe('a landing failure unchanged after its repair', () => {
  const conflict = () => {
    const made = repeatedLandingFailure();
    const failure = { ...made.failure, detail: 'Pull request test/repo#1 (checkout "repo", branch b) conflicts with the latest target or landing candidate.',
      repair: { kind: 'conflict', preserveAuthorization: true, fingerprint: 'test/repo#1:abc:base:conflict' } };
    wf.activities.mergeGithubPrs = vi.fn(async () => failure);
    made.input.recovery.landing.lastRepairFingerprint = failure.repair.fingerprint;
    return { failure, input: made.input };
  };

  it('is a landing hold for the person, saying the repair changed nothing, not a silent GitHub wait', async () => {
    const { failure, input: landingInput } = conflict();
    wf.startChild = () => { throw new Error('no GitHub watch: someone decides'); };
    const holds: any[] = [];
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      holds.push(structuredClone(view));
      wf.handlers.get('cancel')!();
    };
    expect(await softwareDevV1_30(landingInput)).toEqual({ stage: 'cancelled' });
    const hold = holds[0];
    expect(hold).toMatchObject({ stage: 'merge', status: 'waiting', waitingFor: { kind: 'human', summary: 'The repair left the pull request unchanged' } });
    expect(hold.waitingFor.audience).toContain('@creator');
    expect(hold.waitingFor.detail).toContain(failure.detail);
    expect(hold.waitingFor.detail).toMatch(/last repair did not change what fails/);
    expect(hold.waitingFor.detail).toMatch(/Authorize GitHub merge sends it back to the agent/);
    expect(hold.landing.detail).toBe(hold.waitingFor.detail);
    expect(hold.actions.map((action: any) => action.name)).toEqual(expect.arrayContaining(['confirm', 'cancel']));
    // Not charged: it was the same observation.
    expect(hold.landing.repairAttempts).toBe(1);
  });

  it('Confirm sends it back to the agent, told its repair did not reach the pull request', async () => {
    const { failure, input: landingInput } = conflict();
    let held = false;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (!held && view.stage === 'merge') { held = true; wf.handlers.get('confirm')!(); return; }
      wf.handlers.get('cancel')!();
    };
    wf.activities.runAgentTurn.mockImplementation(async () => ({ output: 'Looking.', providerCompleted: true, wait: { needsInput: {} } }));
    wf.activities.accountPoolSize.mockResolvedValue(0);
    expect(await softwareDevV1_30(landingInput)).toEqual({ stage: 'cancelled' });
    const told = wf.activities.runAgentTurn.mock.calls[0]?.[0];
    expect(told).toBeDefined();
    const view = wf.handlers.get('view')!();
    const texts = view.messages.map((m: any) => m.text as string);
    expect(texts.some((text: string) => text.startsWith('A human authorized another automated integration-repair attempt'))).toBe(true);
    const revise = texts.find((text: string) => text.startsWith(REPEATED_REPAIR_NOTE))!;
    expect(revise).toContain(failure.detail);
    expect(view.landing.lastRepairFingerprint).toBeUndefined();
  });

  it('a CI failure the repair left unchanged is a CI hold: Retry CI or Send to the agent', async () => {
    const { input: landingInput } = repeatedLandingFailure();
    const holds: any[] = [];
    wf.wait = () => {
      holds.push(structuredClone(wf.handlers.get('view')!()));
      wf.handlers.get('cancel')!();
    };
    expect(await softwareDevV1_30(landingInput)).toEqual({ stage: 'cancelled' });
    expect(holds[0]?.waitingFor).toMatchObject({ kind: 'human', reason: 'ci', summary: 'The repair left the pull request unchanged' });
    expect(holds[0].waitingFor.detail).toMatch(/Retry CI runs the failed jobs again/);
  });

  // #1861's sweep: a held sub-task's pull request merged on GitHub (a rerun
  // passed), and the hold sat with its person for 16 days. Asked to recheck,
  // landing looks at GitHub again instead of asking anyone.
  it('a recheck looks at GitHub again instead of waiting for a person', async () => {
    const { input: landingInput } = repeatedLandingFailure();
    const holds: any[] = [];
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage === 'merge' && view.waitingFor?.kind === 'human' && !holds.length) {
        holds.push(structuredClone(view));
        wf.activities.mergeGithubPrs = vi.fn(async () => ({ status: 'needs-human', prs: view.prs, detail: 'Merged meanwhile, say.' }));
        wf.handlers.get('recheckLanding')!();
        return;
      }
      wf.handlers.get('cancel')!();
    };
    expect(await softwareDevV1_30(landingInput)).toEqual({ stage: 'cancelled' });
    expect(holds).toHaveLength(1);
    // GitHub was read again, and no message went to the agent.
    expect(wf.activities.mergeGithubPrs).toHaveBeenCalled();
    expect(wf.activities.runAgentTurn).not.toHaveBeenCalled();
  });
});

it('LT-12: an unchanged landing failure waits in the watcher, not a parent poll (recorded before the hold)', async () => {
  wf.absentPatches = new Set(['software-dev-repeated-landing-failure-hold-v1']);
  const { failure, input: landingInput } = repeatedLandingFailure();
  const watches: any[] = [];
  wf.startChild = (_type: unknown, options: any) => {
    watches.push(options.args[0]);
    return { signal: vi.fn(), result: async () => { wf.handlers.get('cancel')!(); return failure; } };
  };
  wf.wait = () => { throw new Error('the parent must not poll'); };
  expect(await softwareDevV1_26(landingInput)).toEqual({ stage: 'cancelled' });
  expect(watches).toHaveLength(1);
  expect(watches[0]).toMatchObject({ previous: { status: 'needs-revision', repair: failure.repair } });
  // One read-only preflight observed the failure; the watcher owns every later poll.
  expect(wf.activities.mergeGithubPrs).toHaveBeenCalledOnce();
});

it('LT-12: historical landing polls back off while GitHub is unchanged', async () => {
  wf.absentPatches = new Set(['software-dev-repeated-landing-failure-hold-v1']);
  const { input: landingInput } = repeatedLandingFailure();
  const polls: unknown[] = [];
  wf.wait = () => {
    polls.push(wf.timeout);
    if (polls.length === 8) wf.handlers.get('cancel')!();
  };
  expect(await softwareDevV1_20(landingInput)).toEqual({ stage: 'cancelled' });
  expect(polls).toEqual(['30s', 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000]);
});

it('WF-3/WF-4: a long run continues as new with its in-flight state', async () => {
  const { applyConversationPatch, conversationPage, transcriptOf } = await import('../src/domain/view-publication.js');
  const snapshots = new Map<string, any>();
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.publishView.mockImplementation(async (_id: string, view: any, reference: string) => {
    snapshots.set(reference, view.conversationPatch ? applyConversationPatch(snapshots.get(view.conversationPatch.base), view.conversationPatch)
      : view.messages ? { messages: view.messages, transcripts: view.transcripts } : snapshots.get(reference));
  });
  wf.activities.readConversationPage = vi.fn(async (_id: string, reference: string, offset: number) =>
    conversationPage(snapshots.get(reference), offset, 200));
  wf.activities.releaseTaskRun = vi.fn(async () => 'unpinned');
  wf.activities.adoptTaskRun = vi.fn();
  wf.activities.prepareChildTask = vi.fn(async () => ({ taskId: 'child-1' }));
  const turns: any[] = [];
  wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
    const base = args.messagesBase;
    if (turns.length >= 2) throw new Error('the long run did not continue as new');
    turns.push([...(base ? transcriptOf(snapshots.get(base.reference), 'do').slice(0, base.count) : []), ...args.messages]);
    return turns.length === 1
      ? { output: 'Delegating', providerCompleted: true, subTasks: [{ title: 'Child', prompt: 'Part' }] }
      : { output: `Reply ${turns.length}`, providerCompleted: true, completed: true };
  });
  // Run 1 parks on its child; the child asks a question while a collaboration
  // is pending and a person edits the target and switches to Goal.
  wf.wait = () => {
    wf.handlers.get('collaborationRequested')!('request-1');
    wf.handlers.get('setTarget')!('release');
    void wf.handlers.get('changeWorkflow')!('goal');
    wf.handlers.get('raiseFromChild')!({ childTaskId: 'child-1', childTitle: 'Child', type: 'needs_info', detail: 'Which API?' });
    wf.info = { ...wf.info, historyLength: 5_000 };
  };
  const first = await softwareDevV1_26({ ...input, project: { repos: ['/tmp/repo'] }, paramWindows: { target: 'untilUsed' } })
    .catch((error) => error);
  const next = first.next;
  // pramana#111: the next run gets the longer workflow-task timeout.
  expect(first.options).toEqual({ workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT });
  expect(next?.recovery).toMatchObject({ resumeStage: 'do', messages: [], target: 'release', seen: 2,
    continued: { runPinned: false, goalMode: true, subTasks: { ids: ['child-1'], outstanding: ['child-1'], awaitingResponse: ['child-1'] },
      collaborations: { pending: ['request-1'] } } });
  expect(JSON.stringify(next).length).toBeLessThan(5_000);
  expect(turns).toHaveLength(1);

  // Run 2 loads the conversation in pages and resumes exactly there.
  wf.handlers.clear();
  wf.info = { runId: 'run-2', historyLength: 1, historySize: 0 };
  wf.activities.restoreChildTasks.mockClear();
  wf.wait = () => {
    const view = wf.handlers.get('view')!();
    expect(view).toMatchObject({ workflow: 'goal', targetBranch: 'release', subTasks: ['child-1'] });
    expect(view.updatedAt).toBeGreaterThan(5_000);
    wf.handlers.get('cancel')!();
  };
  expect(await softwareDevV1_26(next)).toEqual({ stage: 'cancelled' });
  expect(wf.activities.readConversationPage.mock.calls.length).toBeGreaterThan(1);
  expect(wf.activities.restoreChildTasks).not.toHaveBeenCalled();
  expect(wf.activities.adoptTaskRun).not.toHaveBeenCalled();
  expect(turns).toHaveLength(2);
  expect(turns[1].map((m: any) => m.id)).toEqual(turns[0].map((m: any) => m.id).concat(
    [expect.any(String), 'mode-2', expect.stringMatching(/^st-/)]));
  expect(turns[1].at(-1).text).toContain('Which API?');
});

/** Run 1 delegates to a child, which asks a question while a collaboration is
 * pending, and continues as new: returns the next run's input. */
async function continuedRun(taskInput = input) {
  const { applyConversationPatch, conversationPage, transcriptOf } = await import('../src/domain/view-publication.js');
  const snapshots = new Map<string, any>();
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.publishView.mockImplementation(async (_id: string, view: any, reference: string) => {
    snapshots.set(reference, view.conversationPatch ? applyConversationPatch(snapshots.get(view.conversationPatch.base), view.conversationPatch)
      : view.messages ? { messages: view.messages, transcripts: view.transcripts } : snapshots.get(reference));
  });
  wf.activities.readConversationPage = vi.fn(async (_id: string, reference: string, offset: number) =>
    conversationPage(snapshots.get(reference), offset, 200));
  wf.activities.releaseTaskRun = vi.fn(async () => 'unpinned');
  wf.activities.adoptTaskRun = vi.fn();
  wf.activities.prepareChildTask = vi.fn(async () => ({ taskId: 'child-1' }));
  const turns: any[][] = [];
  const full = (args: any) => [...(args.messagesBase ? transcriptOf(snapshots.get(args.messagesBase.reference), 'do')
    .slice(0, args.messagesBase.count) : []), ...args.messages];
  wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
    turns.push(full(args));
    return { output: 'Delegating', providerCompleted: true, subTasks: [{ title: 'Child', prompt: 'Part' }] };
  });
  wf.wait = () => {
    wf.handlers.get('collaborationRequested')!('request-1');
    wf.handlers.get('raiseFromChild')!({ childTaskId: 'child-1', childTitle: 'Child', type: 'needs_info', detail: 'Which API?' });
    wf.info = { ...wf.info, historyLength: 5_000 };
  };
  const first = await softwareDevV1_26({ ...taskInput, project: { repos: ['/tmp/repo'] } }).catch((error) => error);
  expect(first.next?.recovery?.continued).toBeDefined();
  wf.handlers.clear();
  wf.info = { runId: 'run-2', historyLength: 1, historySize: 0 };
  return { next: first.next, turns, full };
}

it('WF-3/WF-4: signals that reach a continued run before it loads keep their effect', async () => {
  // A conversation whose replies wait for the next message, as every Do turn did before #1119.
  wf.absentPatches = new Set([EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE]);
  const { next, turns, full } = await continuedRun();
  // The child failed while run 1 continued; the collaboration settles and a
  // person writes before run 2 has loaded the conversation.
  wf.activities.restoreChildTasks.mockResolvedValue([]);
  wf.activities.settledChildTasks = vi.fn(async () => [{ taskId: 'child-1', stage: 'failed' }]);
  wf.buffered = [['collaborationSettled', ['request-1', { id: 'collab-1', role: 'user', text: 'Collaboration result', ts: 0 }]],
    ['followUp', [{ id: 'u-late', role: 'user', text: 'Also check the docs', ts: 0 }]]];
  const loading: unknown[] = [];
  const pages = wf.activities.readConversationPage.getMockImplementation()!;
  wf.activities.readConversationPage.mockImplementation(async (...args: any[]) => {
    loading.push(wf.activities.publishView.mock.calls.length);
    expect(() => wf.handlers.get('view')!()).toThrow('loading');
    return pages(...args);
  });
  const published = wf.activities.publishView.mock.calls.length;
  wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
    turns.push(full(args));
    return { output: 'Done', providerCompleted: true };
  });
  let parked: any;
  wf.wait = () => { parked = wf.handlers.get('view')!(); wf.handlers.get('cancel')!(); };
  expect(await softwareDevV1_26(next)).toEqual({ stage: 'cancelled' });
  // Nothing was published before the conversation was loaded.
  expect(loading.every((count) => count === published)).toBe(true);
  // Neither the settled collaboration nor the failed child holds the task.
  expect(parked).toMatchObject({ stage: 'do', waitingFor: { kind: 'human', detail: 'Done' } });
  const delivered = turns[1]!.map((m: any) => m.text);
  expect(delivered).toEqual(expect.arrayContaining(['Collaboration result', 'Also check the docs',
    expect.stringContaining('Sub-task child-1 finished: failed')]));
});

it('WF-3/WF-4: a mode switch that reaches a continued run first is kept and published once loaded', async () => {
  const { next, turns, full } = await continuedRun();
  wf.wait = undefined;
  wf.buffered = [['changeWorkflow', ['goal']]];
  wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
    turns.push(full(args));
    wf.handlers.get('cancel')!();
    return {};
  });
  await softwareDevV1_26(next);
  expect(wf.handlers.get('view')!()).toMatchObject({ workflow: 'goal' });
  const run2 = wf.activities.publishView.mock.calls.filter((call: any[]) => call[2]?.startsWith('run-2:'));
  // Every publication of run 2 carries the whole conversation, never just the mode message.
  expect(run2.every((call: any[]) => !call[1].messages || call[1].messages.length > 1)).toBe(true);
  const ids = turns[1]!.map((m: any) => m.id);
  expect(ids.slice(0, turns[0]!.length + 1)).toEqual([...turns[0]!.map((m: any) => m.id), expect.any(String)]);
  expect(ids).toContainEqual(expect.stringMatching(/^mode-/));
  expect(new Set(ids).size).toBe(ids.length);
});

it('WF-3/WF-4: a refused continuation is retried once the run has grown further', async () => {
  // A conversation whose replies wait for the next message, as every Do turn did before #1119.
  wf.absentPatches = new Set([EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE]);
  const { applyConversationPatch } = await import('../src/domain/view-publication.js');
  const snapshots = new Map<string, any>();
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.publishView.mockImplementation(async (_id: string, view: any, reference: string) => {
    snapshots.set(reference, view.conversationPatch ? applyConversationPatch(snapshots.get(view.conversationPatch.base), view.conversationPatch)
      : view.messages ? { messages: view.messages, transcripts: view.transcripts } : snapshots.get(reference));
  });
  // A replacement briefly held the pin, then released it.
  wf.activities.releaseTaskRun = vi.fn().mockResolvedValueOnce('foreign').mockResolvedValue('unpinned');
  let turns = 0;
  wf.activities.runAgentTurn.mockImplementation(async () => {
    if (++turns > 4) throw new Error('the run never continued as new');
    wf.info = { ...wf.info, historyLength: wf.info.historyLength + 3_000 };
    return { output: `Reply ${turns}`, providerCompleted: true };
  });
  wf.wait = () => wf.handlers.get('followUp')!({ id: `u${turns}`, role: 'user', text: 'More', ts: turns });
  const result = await softwareDevV1_26({ ...input, project: { repos: ['/tmp/repo'] },
    confirm: { layers: [{ kind: 'human' }] } }).catch((error) => error);
  expect(result.next?.recovery?.continued).toBeDefined();
  expect(wf.activities.releaseTaskRun).toHaveBeenCalledTimes(2);
});

it('WF-3/WF-4: a run does not continue when its carried input would exceed the payload budget in bytes', async () => {
  // A conversation whose replies wait for the next message, as every Do turn did before #1119.
  wf.absentPatches = new Set([EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE]);
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.releaseTaskRun = vi.fn(async () => 'unpinned');
  let turns = 0;
  wf.activities.runAgentTurn.mockImplementation(async () => {
    if (++turns === 2) wf.handlers.get('cancel')!();
    wf.info = { ...wf.info, historyLength: wf.info.historyLength + 5_000 };
    return { output: `Reply ${turns}`, providerCompleted: true };
  });
  wf.wait = () => wf.handlers.get('followUp')!({ id: `u${turns}`, role: 'user', text: 'More', ts: turns });
  // 400,000 characters, but 1.2 MB once encoded.
  expect(await softwareDevV1_26({ ...input, prompt: '€'.repeat(400_000), project: { repos: ['/tmp/repo'] } }))
    .toEqual({ stage: 'cancelled' });
  expect(wf.activities.releaseTaskRun).not.toHaveBeenCalled();
});

it('WF-3: a merge-queue wait watches the position in a child, not a parent poll', async () => {
  const world = { id: 'task', kind: 'worktree', root: '/tmp/test', branch: 'b', base: 'main', repos: [{ path: '/tmp/repo' }] };
  Object.assign(wf.activities, {
    accountPoolSize: vi.fn(async () => 0), checkProposal: vi.fn(async () => ({ ready: true })),
    enqueueMerge: vi.fn(async () => undefined),
    mergeQueuePosition: vi.fn(async () => ({ position: 2, total: 3 })),
  });
  const watches: any[] = [];
  wf.startChild = (_type: unknown, options: any) => {
    watches.push(options.args[0]);
    return { signal: vi.fn(), result: () => new Promise(() => {}) };
  };
  wf.wait = () => {
    expect(wf.timeout).toBeUndefined();
    expect(wf.handlers.get('view')!()).toMatchObject({ mergeQueue: { position: 2, total: 3 } });
    wf.handlers.get('cancel')!();
  };
  expect(await softwareDevV1_26({ ...input, project: { repos: ['/tmp/repo'] },
    recovery: { resumeStage: 'merge', messages: [], world } })).toEqual({ stage: 'cancelled' });
  expect(watches).toEqual([expect.objectContaining({ taskId: 'task', previous: { position: 2, total: 3 } })]);
  expect(wf.activities.mergeQueuePosition).toHaveBeenCalledOnce();
});

it('WF-3/WF-4: a continued parent at the sub-task barrier notices a child whose settlement signal was lost', async () => {
  const { next, full } = await continuedRun();
  next.recovery.continued.subTasks = { ...next.recovery.continued.subTasks, awaitingResponse: [], raises: [] };
  // The child fails after run 2 has started, and the platform's signal is lost.
  wf.activities.settledChildTasks = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
    .mockResolvedValue([{ taskId: 'child-1', stage: 'failed' }]);
  const turns: any[][] = [];
  wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
    turns.push(full(args));
    if (turns.length === 2) wf.handlers.get('cancel')!();
    return { output: 'Waiting for the child', providerCompleted: true, waitForSubtasks: true };
  });
  const waits: unknown[] = [];
  // The read races an untimed wake condition, which the harness also reports.
  wf.wait = () => { if (wf.timeout !== undefined) waits.push(wf.timeout); };
  expect(await softwareDevV1_26(next)).toEqual({ stage: 'cancelled' });
  // Rereads back off from an hour, doubling up to a day.
  expect(waits).toEqual([3_600_000, 7_200_000, 14_400_000]);
  expect(wf.activities.settledChildTasks).toHaveBeenLastCalledWith('task', ['child-1']);
  expect(turns[1]!.at(-1).text).toContain('Sub-task child-1 finished: failed');
});

it('WF-3/WF-4: a follow-up wakes the sub-task barrier while it rereads its children', async () => {
  const { next, full } = await continuedRun();
  next.recovery.continued.subTasks = { ...next.recovery.continued.subTasks, awaitingResponse: [], raises: [] };
  wf.activities.settledChildTasks = vi.fn().mockResolvedValueOnce([]).mockImplementation(() => {
    wf.handlers.get('followUp')!({ id: 'u-during-read', role: 'user', text: 'Stop waiting', ts: 0 });
    return new Promise(() => {});
  });
  const turns: any[][] = [];
  wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
    turns.push(full(args));
    if (turns.length === 2) wf.handlers.get('cancel')!();
    return { output: 'Waiting for the child', providerCompleted: true, waitForSubtasks: true };
  });
  wf.wait = () => undefined;
  expect(await softwareDevV1_26(next)).toEqual({ stage: 'cancelled' });
  expect(turns[1]!.at(-1).text).toBe('Stop waiting');
});

it('WF-3/WF-4: a child replaced under its parent is reread like a restored one', async () => {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.prepareChildTask = vi.fn(async () => ({ ...input, taskId: 'child-1' }));
  // The child's run is replaced: its handle's result is not its settlement.
  wf.startChild = () => ({ signal: vi.fn(), result: async () => ({ stage: 'cancelled', lifecycleReplacement: true }) });
  let turns = 0;
  wf.activities.runAgentTurn.mockImplementation(async () => {
    if (++turns === 1) return { output: 'Delegating', providerCompleted: true, subTasks: [{ title: 'Child', prompt: 'Part' }] };
    return { output: 'Waiting', providerCompleted: true, waitForSubtasks: true };
  });
  const waits: unknown[] = [];
  // The barrier's untimed wake condition is reported too; the reread is timed.
  wf.wait = () => { if (wf.timeout === undefined) return; waits.push(wf.timeout); wf.handlers.get('cancel')!(); };
  expect(await softwareDevV1_26({ ...input, project: { repos: ['/tmp/repo'] } })).toEqual({ stage: 'cancelled' });
  expect(waits[0]).toBe(3_600_000);
});

/** Run 1 spawns a child and parks at the sub-task barrier, holding its handle. */
async function parkedOnSpawnedChild(childResult: Promise<unknown>) {
  wf.activities.accountPoolSize.mockResolvedValue(0);
  wf.activities.prepareChildTask = vi.fn(async () => ({ ...input, taskId: 'child-1' }));
  wf.startChild = () => ({ signal: vi.fn(), result: () => childResult });
  wf.activities.runAgentTurn.mockImplementation(async () =>
    ({ output: 'Delegating', providerCompleted: true, subTasks: [{ title: 'Child', prompt: 'Part' }] }));
}

it('WF-3/WF-4: a child replaced while its parent waits at the barrier is reread', async () => {
  let replace!: () => void;
  await parkedOnSpawnedChild(new Promise((resolve) => { replace = () => resolve({ stage: 'cancelled', lifecycleReplacement: true }); }));
  const waits: unknown[] = [];
  wf.wait = () => {
    waits.push(wf.timeout);
    // A person marks the child done while the parent holds its handle.
    if (waits.length === 1) replace();
    if (wf.timeout === 3_600_000) wf.handlers.get('cancel')!();
  };
  expect(await softwareDevV1_26({ ...input, project: { repos: ['/tmp/repo'] } })).toEqual({ stage: 'cancelled' });
  expect(waits[0]).toBeUndefined();
  expect(waits).toContain(3_600_000);
  // It chose the reread without leaving the barrier for another turn.
  expect(wf.activities.runAgentTurn).toHaveBeenCalledOnce();
});

it('WF-3/WF-4: without the forget patch a replaced child keeps its handle and the untimed wait', async () => {
  wf.absentPatches = new Set(['software-dev-forget-replaced-child-handle-v1']);
  await parkedOnSpawnedChild(Promise.resolve({ stage: 'cancelled', lifecycleReplacement: true }));
  const waits: unknown[] = [];
  wf.wait = () => { waits.push(wf.timeout); wf.handlers.get('cancel')!(); };
  expect(await softwareDevV1_26({ ...input, project: { repos: ['/tmp/repo'] } })).toEqual({ stage: 'cancelled' });
  expect(waits[0]).toBeUndefined();
});

it('WF-3/WF-4: without the reread patch a restored child takes the untimed wait', async () => {
  wf.absentPatches = new Set(['software-dev-child-settlement-recheck-v1']);
  const { next } = await continuedRun();
  next.recovery.continued.subTasks = { ...next.recovery.continued.subTasks, awaitingResponse: [], raises: [] };
  wf.activities.runAgentTurn.mockImplementation(async () => ({ output: 'Waiting', providerCompleted: true, waitForSubtasks: true }));
  const waits: unknown[] = [];
  wf.wait = () => { waits.push(wf.timeout); wf.handlers.get('cancel')!(); };
  expect(await softwareDevV1_26(next)).toEqual({ stage: 'cancelled' });
  expect(waits[0]).toBeUndefined();
});

describe('WF-37: a failed merge-only or just-do run releases its world', () => {
  const remote = { id: 'task', kind: 'e2b', root: '/sandbox', branch: 'b', base: 'main' };
  beforeEach(() => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.destroyWorld = vi.fn(async () => undefined);
    wf.activities.enqueueMerge = vi.fn(async () => wf.handlers.get('mergeGranted')!());
    wf.activities.releaseMerge = vi.fn(async () => undefined);
  });

  it('merge-only: a failed merge publishes the failure, then destroys the world', async () => {
    wf.activities.finalizeMergeActivity = vi.fn(async () => ({ merged: false, conflict: 'CONFLICT in index.js' }));
    expect(await mergeOnlyV1_7({ ...input, branch: 'b' })).toEqual({ stage: 'failed' });
    expect(wf.activities.destroyWorld).toHaveBeenCalledWith(expect.objectContaining({ id: 'task', kind: 'worktree' }));
    const failed = wf.activities.publishView.mock.invocationCallOrder[
      wf.activities.publishView.mock.calls.findIndex((call: any[]) => call[1].status === 'failed')];
    expect(failed).toBeLessThan(wf.activities.destroyWorld.mock.invocationCallOrder[0]);
  });

  it('merge-only: a remote world is dropped from the view once released', async () => {
    wf.activities.createWorld.mockResolvedValue(remote);
    wf.activities.finalizeMergeActivity = vi.fn(async () => { throw new Error('merge activity failed'); });
    await expect(mergeOnlyV1_7({ ...input, branch: 'b', project: { repos: [], worldProvider: 'e2b' } }))
      .rejects.toThrow('merge activity failed');
    expect(wf.activities.releaseMerge).toHaveBeenCalled();
    expect(wf.activities.destroyWorld).toHaveBeenCalledWith(expect.objectContaining({ kind: 'e2b' }));
    expect(wf.activities.publishView.mock.calls.at(-1)[1].world).toBeUndefined();
  });

  it('merge-only: a failure before the Review gate releases the world too', async () => {
    wf.activities.accountPoolSize.mockRejectedValue(new Error('coordinator unavailable'));
    await expect(mergeOnlyV1_7({ ...input, branch: 'b' })).rejects.toThrow('coordinator unavailable');
    expect(wf.activities.destroyWorld).toHaveBeenCalledOnce();
  });

  it('just-do: a failed turn destroys its remote world and drops it from the view', async () => {
    wf.activities.createWorld.mockResolvedValue(remote);
    wf.activities.runAgentTurn.mockRejectedValue(new Error('agent refused the task'));
    await expect(justDoV1_7({ ...input, project: { repos: [], worldProvider: 'e2b' } })).rejects.toThrow('agent refused the task');
    expect(wf.activities.destroyWorld).toHaveBeenCalledWith(expect.objectContaining({ kind: 'e2b' }));
    expect(wf.activities.publishView.mock.calls.at(-1)[1].world).toBeUndefined();
  });

  it('just-do: a failed turn keeps a local worktree for inspection, as a finished one does', async () => {
    wf.activities.runAgentTurn.mockRejectedValue(new Error('agent refused the task'));
    await expect(justDoV1_7(input)).rejects.toThrow('agent refused the task');
    expect(wf.activities.destroyWorld).not.toHaveBeenCalled();
  });

  it('just-do: an approved run whose work cannot be saved still retains its world', async () => {
    wf.activities.createWorld.mockResolvedValue(remote);
    wf.activities.checkpointResourceOnlyWork = vi.fn(async () => false);
    wf.activities.commitWork.mockResolvedValue({ committed: false });
    await expect(justDoV1_7({ ...input, project: { repos: ['/repo'], worldProvider: 'e2b' } }))
      .rejects.toThrow('retaining the world for recovery');
    expect(wf.activities.destroyWorld).not.toHaveBeenCalled();
  });

  it('just-do: a failure while applying approved resources retains the world', async () => {
    wf.activities.createWorld.mockResolvedValue(remote);
    wf.activities.settleResourceReview = vi.fn(async () => { throw new Error('resource store unavailable'); });
    await expect(justDoV1_7({ ...input, project: { repos: [], worldProvider: 'e2b' } })).rejects.toThrow('resource store unavailable');
    expect(wf.activities.destroyWorld).not.toHaveBeenCalled();
  });

  it('keeps histories recorded without the patch releasing nothing', async () => {
    wf.absentPatches = new Set(['merge-only-failure-releases-world-v1', 'just-do-failure-releases-world-v1']);
    wf.activities.finalizeMergeActivity = vi.fn(async () => ({ merged: false, conflict: 'CONFLICT in index.js' }));
    expect(await mergeOnlyV1_7({ ...input, branch: 'b' })).toEqual({ stage: 'failed' });
    wf.activities.createWorld.mockResolvedValue(remote);
    wf.activities.runAgentTurn.mockRejectedValue(new Error('agent refused the task'));
    await expect(justDoV1_7({ ...input, project: { repos: [], worldProvider: 'e2b' } })).rejects.toThrow();
    expect(wf.activities.destroyWorld).not.toHaveBeenCalled();
  });
});

// pramana#3: a sub-task whose resource publication was refused failed its
// workflow outright, leaving its output in a kept world and its parent with
// only "finished: failed".
describe('resource publication by sub-tasks', () => {
  const child = { ...input, taskId: 'child', parentTaskId: 'parent' };
  const conflict = 'raw_data: a file was changed both by this task and in a newer published version (index.txt).';

  function reviewAndConfirm() {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.runAgentTurn.mockResolvedValue({ openPrRequested: true, completed: true });
    wf.activities.pendingResourceCandidates = vi.fn(async () => 0);
    const views: any[] = [];
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
      views.push(view);
      if (view.stage === 'review' && view.waitingFor?.kind === 'parent') wf.handlers.get('parentResponse')!({ action: 'confirm' });
    });
    return views;
  }

  it('escalates a refused publication to the parent, and Retry publishes again', async () => {
    const views = reviewAndConfirm();
    wf.activities.settleResourceReview = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Activity task failed'), { cause: new Error(conflict) }))
      .mockResolvedValue(undefined);
    let escalated: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage !== 'escalated' || escalated) return;
      escalated = view;
      wf.handlers.get('parentResponse')!({ action: 'retry' });
    };
    const result = await softwareDevV1_27(child);
    expect(escalated).toMatchObject({ status: 'blocked', waitingFor: { kind: 'parent' },
      error: `Could not publish resources: ${conflict} Nothing was lost; Retry publishes again.` });
    expect(wf.childSignal).toHaveBeenCalledWith('raiseFromChild', expect.objectContaining({ type: 'blocked', detail: escalated.error }));
    expect(wf.activities.settleResourceReview).toHaveBeenCalledTimes(2);
    expect(result.stage).toBe('done');
    expect(views.at(-1).error).toBeUndefined();
  });

  // pramana#276 (2026-12-16): publishing a Confirm's data ran under 45 minutes;
  // a large save was cut short there and began again, three times, then again
  // at every Retry, for days. It now has as long as staging does.
  it('publishes the data under staging\'s limits, with older histories as they were', async () => {
    reviewAndConfirm();
    wf.activities.settleResourceReview = vi.fn(async () => undefined);
    expect((await softwareDevV1_27(child)).stage).toBe('done');
    expect(wf.activityOptions.get('settleResourceReview')).toMatchObject({ startToCloseTimeout: '12 hours', heartbeatTimeout: '30 seconds',
      retry: { maximumAttempts: 5 } });
    wf.handlers.clear(); wf.activityOptions.clear();
    wf.absentPatches = new Set(['resource-settle-as-staging-v1']);
    reviewAndConfirm();
    expect((await softwareDevV1_27(child)).stage).toBe('done');
    expect(wf.activityOptions.get('settleResourceReview')).toMatchObject({ startToCloseTimeout: '45 minutes', heartbeatTimeout: '2 minutes' });
  });

  // pramana#79 (2026-10-17): publishing woke the parked Hetzner world, the
  // project's IP limit was full, and the publication escalated at once to the
  // parent, showing Hetzner's raw JSON.
  const ipLimitFull = () => new ActivityFailure('Activity task failed', 'settleResourceReview', '9', RetryState.MAXIMUM_ATTEMPTS_REACHED, 'w',
    ApplicationFailure.create({ type: 'world-infra', nonRetryable: false,
      message: "Hetzner refused a new server: this Hetzner project's limit on public IP addresses is full, with 5 servers using them.",
      cause: ApplicationFailure.create({ type: 'HetznerError', message: 'Hetzner POST /servers failed (403): {"error":{"code":"resource_limit_exceeded"}}' }) }));

  it('waits for a machine instead of escalating when the provider cannot start the world', async () => {
    const views = reviewAndConfirm();
    wf.activities.settleResourceReview = vi.fn()
      .mockRejectedValueOnce(ipLimitFull()).mockRejectedValueOnce(ipLimitFull()).mockResolvedValue(undefined);
    wf.wait = () => { if (wf.handlers.get('view')!().stage === 'escalated') wf.handlers.get('cancel')!(); };
    const result = await softwareDevV1_27(child);
    expect(views.some((view) => view.stage === 'escalated')).toBe(false);
    const waiting = views.find((view) => view.waitingFor?.kind === 'retry');
    expect(waiting).toMatchObject({ status: 'waiting' });
    expect(waiting.waitingFor.detail).toBe("Hetzner refused a new server: this Hetzner project's limit on public IP addresses is full, with 5 servers using them.");
    expect(wf.activities.settleResourceReview).toHaveBeenCalledTimes(3);
    expect(result.stage).toBe('done');
  });

  it('escalates in the provider\'s own words once the wait is long over', async () => {
    reviewAndConfirm();
    wf.activities.settleResourceReview = vi.fn(async () => { throw ipLimitFull(); });
    let escalated: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage === 'escalated' && !escalated) { escalated = view; wf.handlers.get('cancel')!(); }
    };
    await softwareDevV1_27(child);
    expect(escalated.error).toBe("Could not publish resources: Hetzner refused a new server: this Hetzner project's limit on public IP addresses is full, "
      + 'with 5 servers using them. Nothing was lost; Retry publishes again.');
    // Three hours of waits, the last ones ten minutes apart.
    expect(wf.activities.settleResourceReview.mock.calls.length).toBeGreaterThan(15);
  });

  // pramana#276 (2026-12-16): each attempt ran 45 minutes before it timed out,
  // and only the pauses between attempts counted toward the three hours: the
  // task retried for days without asking anyone.
  it('escalates three hours after the first failure, counting the attempts\' own time', async () => {
    const attemptsUntilEscalated = async (absent: string[]) => {
      wf.handlers.clear(); wf.absentPatches = new Set(absent);
      reviewAndConfirm();
      let now = Date.parse('2026-12-16T12:00:00Z');
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      wf.activities.settleResourceReview = vi.fn(async () => { now += 45 * 60_000; throw ipLimitFull(); });
      let escalated: any;
      wf.wait = () => {
        const view = wf.handlers.get('view')!();
        if (view.stage === 'escalated' && !escalated) { escalated = view; wf.handlers.get('cancel')!(); }
      };
      try { await softwareDevV1_27(child); } finally { clock.mockRestore(); }
      expect(escalated.error).toMatch(/^Could not publish resources: Hetzner refused a new server/);
      return wf.activities.settleResourceReview.mock.calls.length;
    };
    // Failures at 0:45, 1:30, 2:15, 3:00 and 3:45: three hours after the first.
    expect(await attemptsUntilEscalated([])).toBe(5);
    expect(await attemptsUntilEscalated(['resources-wait-for-world-wall-clock-v1'])).toBeGreaterThan(15);
  });

  // pramana#276 (2026-12-16): a person cancelled while the task published its
  // data; the cancel was dropped (the API answered ok) and the task went on.
  describe('a cancel while a landing step runs', () => {
    /** Conditions are looked at while the workflow waits, as Temporal does: a publication yields once. */
    const yieldingPublications = () => {
      const publishing = wf.activities.publishView.getMockImplementation();
      wf.activities.publishView.mockImplementation(async (...args: any[]) => {
        await new Promise((resolve) => setImmediate(resolve));
        return publishing?.(...args);
      });
    };

    it('is kept, shown, and honoured when a failing step ends: no further attempt', async () => {
      const views = reviewAndConfirm();
      yieldingPublications();
      let during: any;
      wf.activities.settleResourceReview = vi.fn(async () => {
        wf.handlers.get('cancel')!();
        during = wf.handlers.get('view')!();
        throw ipLimitFull();
      });
      const result = await softwareDevV1_27(child);
      expect(during.state).toMatchObject({ lifecycleTransitionBlocked: true, cancelPending: true });
      expect(wf.activities.settleResourceReview).toHaveBeenCalledTimes(1);
      expect(result.stage).toBe('cancelled');
      expect(views.at(-1).state).toMatchObject({ cancelled: true });
      expect(views.at(-1).state.cancelPending).toBeUndefined();
    });

    it('lets a step that published the data finish the task: its cancel came too late', async () => {
      const views = reviewAndConfirm();
      yieldingPublications();
      wf.activities.settleResourceReview = vi.fn(async () => { wf.handlers.get('cancel')!(); });
      expect((await softwareDevV1_27(child)).stage).toBe('done');
      expect(wf.activities.settleResourceReview).toHaveBeenCalledTimes(1);
      expect(views.at(-1).state.cancelPending).toBeUndefined();
    });

    it('is dropped as before in histories recorded without it', async () => {
      wf.absentPatches = new Set(['software-dev-cancel-after-landing-step-v1']);
      reviewAndConfirm();
      yieldingPublications();
      wf.activities.settleResourceReview = vi.fn(async () => { wf.handlers.get('cancel')!(); });
      expect((await softwareDevV1_27(child)).stage).toBe('done');
    });
  });

  // pramana#3 (2026-10-09): 7,854 pages both sides had added differently; the
  // escalation's only way forward was removing the task's copy.
  it('offers to keep this task\'s version of conflicting files, and publishes with it', async () => {
    const views = reviewAndConfirm();
    const refused = Object.assign(new Error('Activity task failed'), { cause: Object.assign(new Error(conflict), { type: 'resource-conflict' }) });
    wf.activities.settleResourceReview = vi.fn()
      .mockRejectedValueOnce(refused)
      .mockResolvedValue(undefined);
    let escalated: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage !== 'escalated' || escalated) return;
      escalated = view;
      wf.handlers.get('keepOwnResources')!();
    };
    const result = await softwareDevV1_27(child);
    // Publishing again would be refused the same way: no Retry.
    expect(escalated.actions.map((a: any) => a.name)).toContain('keepOwnResources');
    expect(escalated.actions.map((a: any) => a.name)).not.toContain('retry');
    expect(escalated.actions.find((a: any) => a.name === 'keepOwnResources').label).toBe('Keep this task’s version');
    expect(escalated.error).toBe(`Could not publish resources: ${conflict} Nothing was lost: keep this task’s version of those files, or send a follow-up.`);
    expect(wf.activities.settleResourceReview.mock.calls).toEqual([['child'], ['child', { keepOwn: true }]]);
    expect(result.stage).toBe('done');
    expect(views.at(-1).actions.map((a: any) => a.name)).not.toContain('keepOwnResources');
  });

  // A sub-task's escalation goes to its parent, whose agent answers with
  // respond_to_sub_task: it must have the same choice a person has.
  it('offers its parent the version choice, and keeps its version when the parent says so', async () => {
    reviewAndConfirm();
    const refused = Object.assign(new Error('Activity task failed'), { cause: Object.assign(new Error(conflict), { type: 'resource-conflict' }) });
    wf.activities.settleResourceReview = vi.fn()
      .mockRejectedValueOnce(refused)
      .mockResolvedValue(undefined);
    let answered = false;
    wf.wait = () => {
      if (answered || wf.handlers.get('view')!().stage !== 'escalated') return;
      answered = true;
      wf.handlers.get('parentResponse')!({ action: 'keep_own' });
    };
    expect((await softwareDevV1_27(child)).stage).toBe('done');
    expect(wf.childSignal).toHaveBeenCalledWith('raiseFromChild', expect.objectContaining({ type: 'blocked', choices: ['keep_own'] }));
    expect(wf.activities.settleResourceReview.mock.calls).toEqual([['child'], ['child', { keepOwn: true }]]);
  });

  // pramana#56: the conflict reached a person, whose Retry re-saved 13 GB
  // to be refused the same way. Like a git conflict at landing, it now goes
  // to the agent first, with what it needs to combine the files.
  const guide = 'raw_data: 1 file this task changed was also changed by a newer published version, and could not be combined automatically:\n- index.txt (both edited it; the line merge conflicts)';
  const combinable = () => Object.assign(new Error('Activity task failed'),
    { cause: Object.assign(new Error(conflict), { type: 'resource-conflict', details: [{ guide }] }) });

  it('gives the agent a turn to combine conflicting files, then publishes', async () => {
    const views = reviewAndConfirm();
    wf.activities.settleResourceReview = vi.fn().mockRejectedValueOnce(combinable()).mockResolvedValue(undefined);
    const turns: any[] = [];
    wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
      turns.push({ args, view: wf.handlers.get('view')!() });
      return { openPrRequested: true, completed: true };
    });
    const result = await softwareDevV1_27(child);
    expect(result.stage).toBe('done');
    expect(wf.activities.settleResourceReview).toHaveBeenCalledTimes(2);
    const merge = turns.at(-1)!;
    expect(merge.args.role).toBe('do');
    expect(merge.view).toMatchObject({ stage: 'review', state: { mergingResources: true } });
    expect(merge.view.messages.at(-1).text)
      .toBe(`This task's Review is finished, but publishing its resources needs you first.\n${guide}\nDo only that, then end your turn: publishing resumes after it.`);
    expect(merge.view.actions).toEqual([]);
    expect(views.some((view) => view.stage === 'escalated')).toBe(false);
    expect(wf.childSignal).not.toHaveBeenCalledWith('raiseFromChild', expect.objectContaining({ type: 'blocked' }));
  });

  it('asks a person only after the agent\'s rounds, offering no Retry', async () => {
    reviewAndConfirm();
    wf.activities.settleResourceReview = vi.fn().mockRejectedValueOnce(combinable()).mockRejectedValueOnce(combinable())
      .mockRejectedValueOnce(combinable()).mockRejectedValueOnce(combinable()).mockResolvedValue(undefined);
    let escalated: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage !== 'escalated' || escalated) return;
      escalated = view;
      wf.handlers.get('parentResponse')!({ action: 'keep_own' });
    };
    expect((await softwareDevV1_27(child)).stage).toBe('done');
    expect(escalated.error).toBe(`Could not publish resources: ${conflict} The agent did not combine them. Nothing was lost: keep this task’s version of those files, or send a follow-up.`);
    expect(escalated.actions.map((a: any) => a.name)).not.toContain('retry');
    expect(wf.childSignal).toHaveBeenCalledWith('raiseFromChild', expect.objectContaining({ type: 'blocked', choices: ['keep_own'] }));
    // Three rounds for the agent, then the parent's choice.
    expect(wf.activities.settleResourceReview.mock.calls).toEqual([['child'], ['child'], ['child'], ['child'], ['child', { keepOwn: true }]]);
  });

  // pramana#59: several sub-tasks' deliveries conflicted in turn, and three
  // rounds in all ran out while the agent was resolving them one by one.
  it('gives each conflict that comes up in turn its own rounds, within an overall bound', async () => {
    reviewAndConfirm();
    const another = Object.assign(new Error('Activity task failed'), { cause: Object.assign(new Error(conflict),
      { type: 'resource-conflict', details: [{ guide: guide.replace('index.txt', 'figures.jsonl.gz') }] }) });
    wf.activities.settleResourceReview = vi.fn().mockRejectedValueOnce(combinable()).mockRejectedValueOnce(combinable())
      .mockRejectedValueOnce(another).mockRejectedValueOnce(another).mockRejectedValueOnce(another).mockResolvedValue(undefined);
    wf.activities.runAgentTurn.mockImplementation(async () => ({ openPrRequested: true, completed: true }));
    expect((await softwareDevV1_27(child)).stage).toBe('done');
    expect(wf.activities.settleResourceReview).toHaveBeenCalledTimes(6);
    expect(wf.childSignal).not.toHaveBeenCalledWith('raiseFromChild', expect.objectContaining({ type: 'blocked' }));
  });

  it('keeps histories recorded before the agent rounds escalating at once', async () => {
    reviewAndConfirm();
    wf.absentPatches = new Set(['resource-conflict-agent-v1']);
    wf.activities.settleResourceReview = vi.fn().mockRejectedValueOnce(combinable()).mockResolvedValue(undefined);
    wf.wait = () => {
      if (wf.handlers.get('view')!().stage === 'escalated') wf.handlers.get('parentResponse')!({ action: 'keep_own' });
    };
    expect((await softwareDevV1_27(child)).stage).toBe('done');
    expect(wf.activities.settleResourceReview.mock.calls).toEqual([['child'], ['child', { keepOwn: true }]]);
  });

  it('merges newer published data in before Review, and sends a conflict back to the agent first', async () => {
    reviewAndConfirm();
    wf.activities.settleResourceReview = vi.fn(async () => undefined);
    wf.activities.integratePublishedResources = vi.fn()
      .mockResolvedValueOnce([{ attachmentId: 'r1', name: 'raw_data', path: 'resources/raw_data', revisionId: 'rev', added: 0, modified: 0, deleted: 0,
        conflicts: ['index.txt'], guide }])
      .mockResolvedValue([{ attachmentId: 'r1', name: 'raw_data', path: 'resources/raw_data', revisionId: 'rev', added: 3, modified: 0, deleted: 0 }]);
    const heard: string[] = [];
    wf.activities.runAgentTurn.mockImplementation(async () => {
      heard.push(wf.handlers.get('view')!().messages.at(-1)?.text ?? '');
      return { openPrRequested: true, completed: true };
    });
    expect((await softwareDevV1_27(child)).stage).toBe('done');
    expect(wf.activities.integratePublishedResources).toHaveBeenCalledTimes(2);
    expect(heard).toHaveLength(2);
    expect(heard[1]).toBe(`Before Review, newer published versions of this task's resources were merged into your world, except:\n${guide}\nThen finish as you were going to.`);
  });

  it('goes to Review after the conflict has gone back to the agent twice', async () => {
    reviewAndConfirm();
    wf.activities.settleResourceReview = vi.fn(async () => undefined);
    wf.activities.integratePublishedResources = vi.fn(async () => [{ attachmentId: 'r1', name: 'raw_data', path: 'resources/raw_data',
      revisionId: 'rev', added: 0, modified: 0, deleted: 0, conflicts: ['index.txt'], guide }]);
    expect((await softwareDevV1_27(child)).stage).toBe('done');
    expect(wf.activities.integratePublishedResources).toHaveBeenCalledTimes(3);
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(3);
  });

  it('names the extra answers a raise accepts', () => {
    const raise = { childTaskId: 'c', childTitle: 'OCR', type: 'blocked' as const, detail: 'Could not publish resources' };
    // The answers come first; then how to pass a question only a person can answer on (#533/#454).
    expect(subtaskRaiseText(raise)).toMatch(/\(confirm \| comment \| retry \| cancel\)\. If only a person can answer, .*task_id: "c"/);
    expect(subtaskRaiseText({ ...raise, choices: ['keep_own'] }))
      .toMatch(/\(confirm \| comment \| retry \| cancel \| keep_own: publish again keeping its version of the conflicting files\)\. If only a person/);
  });

  it('offers no version choice when publishing failed for another reason', async () => {
    reviewAndConfirm();
    wf.activities.settleResourceReview = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Activity task failed'), { cause: new Error('resource store unavailable') }))
      .mockResolvedValue(undefined);
    let escalated: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage !== 'escalated' || escalated) return;
      escalated = view;
      wf.handlers.get('keepOwnResources')!(); // ignored: there is nothing to choose
      wf.handlers.get('parentResponse')!({ action: 'retry' });
    };
    await softwareDevV1_27(child);
    expect(escalated.actions.map((a: any) => a.name)).not.toContain('keepOwnResources');
    expect(wf.activities.settleResourceReview.mock.calls).toEqual([['child'], ['child']]);
  });

  it('keeps histories recorded before the escalation failing the task', async () => {
    reviewAndConfirm();
    wf.absentPatches = new Set(['resource-publish-escalates-v1']);
    wf.activities.settleResourceReview = vi.fn(async () => { throw new Error(conflict); });
    await expect(softwareDevV1_27(child)).rejects.toThrow(conflict);
  });

  it('brings a landed sub-task\'s data into the parent\'s world before its next turn', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.prepareChildTask = vi.fn(async () => ({ ...input, taskId: 'child' }));
    let finish!: (value: { stage: string }) => void;
    wf.startChild = async () => ({ result: () => new Promise((resolve) => { finish = resolve; }) });
    wf.activities.refreshResourceForks = vi.fn(async () => [
      { attachmentId: 'r1', name: 'raw_data', path: 'resources/raw_data', revisionId: 'rev', added: 12, modified: 1, deleted: 0 },
      { attachmentId: 'r2', name: 'index', path: 'resources/index', revisionId: 'rev2', added: 0, modified: 0, deleted: 0, conflicts: ['a.txt'] },
      { attachmentId: 'r3', name: 'corpus', path: 'resources/corpus', revisionId: 'rev3', added: 2, modified: 0, deleted: 0, unheldParts: 3 },
    ]);
    const prompts: string[] = [];
    wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
      prompts.push(JSON.stringify(args.messages ?? args));
      if (prompts.length === 1) return { subTasks: [{ title: 'child', prompt: 'work' }] };
      if (prompts.length === 2) { finish({ stage: 'done' }); return { waitForSubtasks: true }; }
      wf.handlers.get('cancel')!();
      return {};
    });
    wf.wait = () => { if (prompts.length >= 3) wf.handlers.get('cancel')!(); };
    await softwareDevV1_27(input);
    expect(wf.activities.refreshResourceForks).toHaveBeenCalledOnce();
    expect(wf.activities.refreshResourceForks).toHaveBeenCalledWith('task');
    // The agent reads them at the top of the turn after the sub-task landed.
    const texts = wf.handlers.get('view')!().messages.map((m: any) => m.text);
    const landed = texts.findIndex((text: string) => text.startsWith('Sub-task child finished: done'));
    expect(texts.slice(landed + 1, landed + 4)).toEqual([
      'resources/raw_data now includes a sub-task\'s data: 12 new, 1 changed, 0 removed files.',
      'resources/index was not updated with a sub-task\'s data: a file you changed differs from the sub-task\'s (a.txt). Keep one version (rename or remove yours); it comes in when the next sub-task finishes, and your publication fails until it does.',
      'resources/corpus now includes a sub-task\'s data: 2 new, 0 changed, 0 removed files, and newer versions of 3 parts this world does not hold (`tavya-data get` fetches them).',
    ]);
    expect(prompts).toHaveLength(3);
  });

  // pramana#3: W2's 7.7 GB took hours to come in, while the task still read
  // "Waiting 90 min" from the pause it had left, and a follow-up seemed ignored.
  it('shows that it is bringing a sub-task\'s data in while it does', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.prepareChildTask = vi.fn(async () => ({ ...input, taskId: 'child' }));
    let finish!: (value: { stage: string }) => void;
    wf.startChild = async () => ({ result: () => new Promise((resolve) => { finish = resolve; }) });
    const views: any[] = [];
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => { views.push(view); });
    let during: any;
    wf.activities.refreshResourceForks = vi.fn(async () => { during = views.at(-1); return []; });
    let turns = 0;
    wf.activities.runAgentTurn.mockImplementation(async () => {
      turns++;
      if (turns === 1) return { subTasks: [{ title: 'child', prompt: 'work' }] };
      if (turns === 2) { finish({ stage: 'done' }); return { waitForSubtasks: true }; }
      wf.handlers.get('cancel')!();
      return {};
    });
    wf.wait = () => { if (turns >= 3) wf.handlers.get('cancel')!(); };
    await softwareDevV1_27(input);
    expect(during).toMatchObject({ stage: 'do', status: 'active', state: { refreshingResources: true } });
    expect(during.waitingFor).toBeUndefined();
    expect(views.at(-1).state.refreshingResources).toBeUndefined();
  });

  // pramana#3: a deploy restarted the worker during W2's delivery once per
  // attempt until none were left; the delivery then waited for Confirm, and
  // the parent never had W2's OCR to build on.
  it('tries a failed delivery again before the next turn, once', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.prepareChildTask = vi.fn(async () => ({ ...input, taskId: 'child' }));
    let finish!: (value: { stage: string }) => void;
    wf.startChild = async () => ({ result: () => new Promise((resolve) => { finish = resolve; }) });
    const heartbeat = Object.assign(new Error('Activity task failed'), { cause: new Error('activity Heartbeat timeout') });
    wf.activities.refreshResourceForks = vi.fn()
      .mockRejectedValueOnce(heartbeat)
      .mockResolvedValueOnce([{ attachmentId: 'r1', name: 'raw_data', path: 'raw_data', revisionId: 'rev', added: 706_916, modified: 0, deleted: 0 }]);
    let turns = 0;
    wf.activities.runAgentTurn.mockImplementation(async () => {
      turns++;
      if (turns === 1) return { subTasks: [{ title: 'child', prompt: 'work' }] };
      if (turns === 2) { finish({ stage: 'done' }); return { waitForSubtasks: true }; }
      if (turns === 4) wf.handlers.get('cancel')!();
      return {};
    });
    // The user's follow-up after the turn the failure was reported in.
    wf.wait = () => turns >= 4 ? wf.handlers.get('cancel')!()
      : wf.handlers.get('followUp')!({ id: `u${turns}`, role: 'user', text: 'Would an R2 bucket help?', ts: turns });
    await softwareDevV1_27(input);
    expect(wf.activities.refreshResourceForks).toHaveBeenCalledTimes(2);
    const texts = wf.handlers.get('view')!().messages.map((m: any) => m.text);
    expect(texts).toContain('Could not bring sub-tasks\' saved data into your world: activity Heartbeat timeout It is kept, and is tried again before your next turn.');
    expect(texts).toContain('raw_data now includes a sub-task\'s data: 706916 new, 0 changed, 0 removed files.');
  });

  it('keeps histories recorded before the retry waiting for the next sub-task or Confirm', async () => {
    wf.absentPatches = new Set(['subtask-resource-refresh-retry-v1']);
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.prepareChildTask = vi.fn(async () => ({ ...input, taskId: 'child' }));
    let finish!: (value: { stage: string }) => void;
    wf.startChild = async () => ({ result: () => new Promise((resolve) => { finish = resolve; }) });
    wf.activities.refreshResourceForks = vi.fn(async () => { throw new Error('restic exited 1'); });
    let turns = 0;
    wf.activities.runAgentTurn.mockImplementation(async () => {
      turns++;
      if (turns === 1) return { subTasks: [{ title: 'child', prompt: 'work' }] };
      if (turns === 2) { finish({ stage: 'done' }); return { waitForSubtasks: true }; }
      if (turns === 4) wf.handlers.get('cancel')!();
      return {};
    });
    // The user's follow-up after the turn the failure was reported in.
    wf.wait = () => turns >= 4 ? wf.handlers.get('cancel')!()
      : wf.handlers.get('followUp')!({ id: `u${turns}`, role: 'user', text: 'Would an R2 bucket help?', ts: turns });
    await softwareDevV1_27(input);
    expect(wf.activities.refreshResourceForks).toHaveBeenCalledOnce();
  });
});

// compute-disk item 5: a full disk is the computer's problem, not the code's —
// no Resolve turn, no blind retry; the task says "Out of disk" until it is fixed.
describe('out of disk', () => {
  it('stops as Out of disk without a Resolve turn, and a retry clears it', async () => {
    const { ActivityFailure, ApplicationFailure } = await import('@temporalio/workflow');
    const child = { ...input, taskId: 'child', parentTaskId: 'parent' };
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.pendingResourceCandidates = vi.fn(async () => 0);
    const message = 'Out of disk: this task\'s computer filled its 22 GB disk, so its agent stopped. Bigger disk (up to 29 GB) fixes it (POST /api/tasks/child/bigger-disk).';
    wf.activities.runAgentTurn = vi.fn()
      .mockRejectedValueOnce(new ActivityFailure('activity failed', 'runAgentTurn', '1', 'NON_RETRYABLE_FAILURE' as any, 'worker',
        ApplicationFailure.nonRetryable(message, 'world-disk-full')))
      .mockResolvedValue({ openPrRequested: true, completed: true });
    wf.activities.autoResolve = vi.fn(async () => ({ resolved: false }));
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
      if (view.stage === 'review' && view.waitingFor?.kind === 'parent') wf.handlers.get('parentResponse')!({ action: 'confirm' });
    });
    let stopped: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (!view.outOfDisk || stopped) return;
      stopped = view;
      wf.handlers.get('parentResponse')!({ action: 'retry' });
    };
    const result = await softwareDevV1_27(child);
    expect(stopped).toMatchObject({ status: 'blocked', outOfDisk: true, waitingFor: { kind: 'parent' } });
    expect(stopped.error).toContain(message);
    expect(wf.activities.autoResolve).not.toHaveBeenCalled();
    expect(wf.childSignal).toHaveBeenCalledWith('raiseFromChild', expect.objectContaining({ type: 'blocked' }));
    expect(result.stage).toBe('done');
    expect(wf.handlers.get('view')!().outOfDisk).toBeUndefined();
  });
});

// pramana#231: a full disk that tavya gave a bigger computer (the activity's
// outgrewDisk) waits, quietly, while the world moves there, then the stage runs
// again on it: no person, no Resolve turn. Only a world that never moves asks.
describe('out of disk, moved to a bigger computer', () => {
  const outgrown = async () => {
    const { ActivityFailure, ApplicationFailure } = await import('@temporalio/workflow');
    return new ActivityFailure('activity failed', 'runAgentTurn', '1', 'NON_RETRYABLE_FAILURE' as any, 'worker',
      ApplicationFailure.nonRetryable('Moving to a bigger computer: needed ~50 GB, up from 22 GB', 'world-disk-outgrown'));
  };
  const child = { ...input, taskId: 'child', parentTaskId: 'parent' };
  beforeEach(() => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.pendingResourceCandidates = vi.fn(async () => 0);
    wf.activities.autoResolve = vi.fn(async () => ({ resolved: false }));
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
      if (view.stage === 'review' && view.waitingFor?.kind === 'parent') wf.handlers.get('parentResponse')!({ action: 'confirm' });
    });
  });

  it('waits while it moves, then carries on by itself', async () => {
    wf.activities.runAgentTurn = vi.fn().mockRejectedValueOnce(await outgrown())
      .mockResolvedValue({ openPrRequested: true, completed: true });
    const waits: any[] = [];
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.waitingFor?.summary === 'Moving to a bigger computer') { waits.push(view); queueMicrotask(() => waits.push(wf.timeout)); }
    };
    const result = await softwareDevV1_27(child);
    expect(result.stage).toBe('done');
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(2);
    expect(wf.activities.autoResolve).not.toHaveBeenCalled();
    expect(waits[0]).toMatchObject({ status: 'waiting', waitingFor: { kind: 'retry', summary: 'Moving to a bigger computer',
      detail: 'Moving to a bigger computer: needed ~50 GB, up from 22 GB' } });
    expect(waits[0].outOfDisk).toBeUndefined();
    expect(waits[0].error).toBeUndefined();
    expect(waits[1]).toBe(180_000);
    expect(wf.childSignal).not.toHaveBeenCalledWith('raiseFromChild', expect.objectContaining({ type: 'blocked' }));
  });

  it('asks a person, once, when the world has not moved after three waits', async () => {
    wf.activities.runAgentTurn = vi.fn()
      .mockRejectedValueOnce(await outgrown()).mockRejectedValueOnce(await outgrown())
      .mockRejectedValueOnce(await outgrown()).mockRejectedValueOnce(await outgrown())
      .mockResolvedValue({ openPrRequested: true, completed: true });
    let stopped: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.status !== 'blocked' || stopped) return;
      stopped = view;
      wf.handlers.get('parentResponse')!({ action: 'retry' });
    };
    const result = await softwareDevV1_27(child);
    expect(stopped).toMatchObject({ status: 'blocked', outOfDisk: true });
    expect(stopped.error).toContain('Out of disk: Moving to a bigger computer: needed ~50 GB, up from 22 GB, but its computer has not moved after 3 tries.');
    expect(wf.activities.autoResolve).not.toHaveBeenCalled();
    expect(result.stage).toBe('done');
  });
});

// Task #1250: the model provider unavailable (nonvf#6: an OpenRouter 502 after
// 98 minutes of work sat 21 h for a person). The task waits 1, 5, 15 and 30
// minutes (±20%), quietly, each time continuing the session; a person's message
// or Retry ends a wait at once; after the last it asks, in one plain line.
describe('a model provider outage', () => {
  const outage = async (reason = '502 Network connection lost.') => {
    const { ActivityFailure, ApplicationFailure } = await import('@temporalio/workflow');
    return new ActivityFailure('activity failed', 'runAgentTurn', '1', 'NON_RETRYABLE_FAILURE' as any, 'worker',
      ApplicationFailure.create({ type: 'agent-infra', nonRetryable: true, details: [{ outage: 'provider', reason }],
        message: `opencode ACP turn failed: Internal error: {"code":502,"message":"Network connection lost."}` }));
  };
  const child = { ...input, taskId: 'child', parentTaskId: 'parent' };
  /** Each wait the task published, with the timer it set. */
  let waits: { view: any; timeout: unknown }[];
  beforeEach(() => {
    waits = [];
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.pendingResourceCandidates = vi.fn(async () => 0);
    wf.activities.autoResolve = vi.fn(async () => ({ resolved: false }));
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
      if (view.stage === 'review' && view.waitingFor?.kind === 'parent') wf.handlers.get('parentResponse')!({ action: 'confirm' });
    });
  });
  const noteWait = () => {
    const view = wf.handlers.get('view')!();
    if (view.waitingFor?.summary === 'Provider unavailable') waits.push({ view, timeout: undefined });
    return view;
  };

  it('waits quietly with backoff and jitter, then continues on the retry that works', async () => {
    wf.activities.runAgentTurn = vi.fn()
      .mockRejectedValueOnce(await outage())
      .mockRejectedValueOnce(await outage())
      .mockResolvedValue({ openPrRequested: true, completed: true });
    const timers: unknown[] = [];
    wf.wait = () => { if (noteWait().waitingFor?.summary === 'Provider unavailable') queueMicrotask(() => timers.push(wf.timeout)); };
    const result = await softwareDevV1_27(child);
    expect(result.stage).toBe('done');
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(3);
    expect(wf.activities.autoResolve).not.toHaveBeenCalled();
    expect(waits).toHaveLength(2);
    for (const { view } of waits) {
      // Quiet: waiting, not blocked, nobody asked, no error box.
      expect(view).toMatchObject({ status: 'waiting', waitingFor: { kind: 'retry', summary: 'Provider unavailable' } });
      expect(view.error).toBeUndefined();
      expect(view.waitingFor.until).toBeGreaterThan(Date.now() - 1000);
    }
    expect(waits[0]!.view.waitingFor.detail).toBe('502 Network connection lost. (retry 1 of 4)');
    expect(waits[1]!.view.waitingFor.detail).toBe('502 Network connection lost. (retry 2 of 4)');
    // 1 minute, then 5, each within ±20%.
    expect(timers[0]).toBeGreaterThanOrEqual(48_000); expect(timers[0]).toBeLessThanOrEqual(72_000);
    expect(timers[1]).toBeGreaterThanOrEqual(240_000); expect(timers[1]).toBeLessThanOrEqual(360_000);
    expect(wf.handlers.get('view')!().waitingFor).toBeUndefined();
  });

  it('asks a person in one plain line once the four waits are spent, and Retry continues', async () => {
    wf.activities.runAgentTurn = vi.fn()
      .mockRejectedValueOnce(await outage()).mockRejectedValueOnce(await outage())
      .mockRejectedValueOnce(await outage()).mockRejectedValueOnce(await outage())
      .mockRejectedValueOnce(await outage())
      .mockResolvedValue({ openPrRequested: true, completed: true });
    let stopped: any;
    wf.wait = () => {
      const view = noteWait();
      if (view.status !== 'blocked' || stopped) return;
      stopped = view;
      wf.handlers.get('parentResponse')!({ action: 'retry' });
    };
    const result = await softwareDevV1_27(child);
    expect(waits.map(({ view }) => view.waitingFor.detail.match(/retry (\d) of 4/)?.[1])).toEqual(['1', '2', '3', '4']);
    expect(stopped).toMatchObject({ status: 'blocked', waitingFor: { kind: 'parent' } });
    expect(stopped.error).toMatch(/^Model provider unavailable \(502 Network connection lost\): still failing after 4 retries over \d+ minutes?\. Retry continues where the agent left off, or choose another model\.$/);
    expect(wf.activities.autoResolve).not.toHaveBeenCalled();
    expect(wf.childSignal).toHaveBeenCalledWith('raiseFromChild', expect.objectContaining({ type: 'blocked' }));
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(6);
    expect(result.stage).toBe('done');
  });

  it('runs at once when a person writes during the wait, with their message', async () => {
    wf.activities.runAgentTurn = vi.fn()
      .mockRejectedValueOnce(await outage())
      .mockResolvedValue({ openPrRequested: true, completed: true });
    let interrupted = false;
    let wokeAt = -1;
    wf.wait = () => {
      const view = noteWait();
      if (view.waitingFor?.summary !== 'Provider unavailable' || interrupted) return;
      interrupted = true;
      wokeAt = wf.woke.length;
      wf.handlers.get('followUp')!({ id: 'u-wait', role: 'user', text: 'Is it back?', ts: Date.now() });
    };
    const result = await softwareDevV1_27(child);
    expect(interrupted).toBe(true);
    expect(waits).toHaveLength(1);
    // Its message ended the minute's wait: not its timer.
    expect(wf.woke[wokeAt]).toBe(true);
    // The wait ended by the message, not its timer: the second turn ran with it.
    // (The conversation goes by reference: its published prefix, then what follows.)
    const handed = (call: any) => (call.messagesBase?.count ?? 0) + call.messages.length;
    const [first, second] = wf.activities.runAgentTurn.mock.calls.map((call: any[]) => call[0]);
    expect(handed(second)).toBe(handed(first) + 1);
    expect(wf.handlers.get('view')!().messages.map((m: any) => m.text)).toContain('Is it back?');
    expect(result.stage).toBe('done');
  });

  it('starts the schedule again once a retry worked a while (the provider came back)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let calls = 0;
      wf.activities.runAgentTurn = vi.fn(async () => {
        calls++;
        // The third attempt works 20 minutes before the provider fails again.
        if (calls === 3) vi.setSystemTime(Date.now() + 20 * 60_000);
        if (calls <= 4) throw await outage();
        return { openPrRequested: true, completed: true };
      });
      wf.wait = () => { noteWait(); };
      const result = await softwareDevV1_27(child);
      expect(result.stage).toBe('done');
      expect(waits.map(({ view }) => view.waitingFor.detail.match(/retry (\d) of 4/)?.[1])).toEqual(['1', '2', '1', '2']);
    } finally { vi.useRealTimers(); }
  });

  it('waits and continues in a just-do task too', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.runAgentTurn = vi.fn()
      .mockRejectedValueOnce(await outage('529 overloaded_error'))
      .mockResolvedValue({ output: 'done', providerCompleted: true, completed: true });
    wf.wait = () => { noteWait(); };
    await justDoV1_7(input);
    expect(waits).toHaveLength(1);
    expect(waits[0]!.view.waitingFor).toMatchObject({ kind: 'retry', summary: 'Provider unavailable', detail: '529 overloaded_error (retry 1 of 4)' });
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(2);
  });
});

// Task #1243: a model provider that sent nothing through a request and its
// retry, as recorded before task #1250 (a stall is now a provider outage,
// above). Such a history still stops for a person; Retry continues the session.
describe('a stalled model request', () => {
  it('stops the task with the plain message, without a Resolve turn, and a retry continues it', async () => {
    const { ActivityFailure, ApplicationFailure } = await import('@temporalio/workflow');
    const child = { ...input, taskId: 'child', parentTaskId: 'parent' };
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.pendingResourceCandidates = vi.fn(async () => 0);
    const message = 'OpenRouter sent nothing for 5 minutes on a model request, and again when it was retried, so the agent stopped waiting. '
      + 'Retry continues where it left off; if this happens again, OpenRouter may be down: try later or choose another model.';
    wf.activities.runAgentTurn = vi.fn()
      .mockRejectedValueOnce(new ActivityFailure('activity failed', 'runAgentTurn', '1', 'NON_RETRYABLE_FAILURE' as any, 'worker',
        ApplicationFailure.nonRetryable(message, 'agent-stalled')))
      .mockResolvedValue({ openPrRequested: true, completed: true });
    wf.activities.autoResolve = vi.fn(async () => ({ resolved: false }));
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
      if (view.stage === 'review' && view.waitingFor?.kind === 'parent') wf.handlers.get('parentResponse')!({ action: 'confirm' });
    });
    let stopped: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.status !== 'blocked' || stopped) return;
      stopped = view;
      wf.handlers.get('parentResponse')!({ action: 'retry' });
    };
    const result = await softwareDevV1_27(child);
    expect(stopped).toMatchObject({ status: 'blocked', waitingFor: { kind: 'parent' } });
    expect(stopped.error).toContain(message);
    expect(wf.activities.autoResolve).not.toHaveBeenCalled();
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(2);
    expect(result.stage).toBe('done');
  });
});

// Task #1337: a turn stopped because its model kept answering without doing
// anything (agent/no-progress.ts) is the same `agent-stalled` failure. A task
// of a person's own waits for that person, saying why (it shows in their For
// me), and their Retry continues it; just-do waits too instead of failing.
describe('a turn stopped for making no progress', () => {
  const noProgress = async () => {
    const { ActivityFailure, ApplicationFailure } = await import('@temporalio/workflow');
    return new ActivityFailure('activity failed', 'runAgentTurn', '1', 'NON_RETRYABLE_FAILURE' as any, 'worker',
      ApplicationFailure.nonRetryable('The agent made no progress for 34 minutes: 23 model responses in a row finished no tool call '
        + 'and said nothing, so tavya stopped its turn. Retry continues where it left off; if it happens again, choose another model.', 'agent-stalled'));
  };

  it('waits for its person, saying why, without a Resolve turn, and Retry continues it', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.pendingResourceCandidates = vi.fn(async () => 0);
    wf.activities.runAgentTurn = vi.fn()
      .mockRejectedValueOnce(await noProgress())
      .mockResolvedValue({ openPrRequested: true, completed: true });
    wf.activities.autoResolve = vi.fn(async () => ({ resolved: false }));
    let stopped: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage === 'review') { wf.handlers.get('cancel')!(); return; }
      if (view.status !== 'blocked' || stopped) return;
      stopped = view;
      wf.handlers.get('retry')!();
    };
    await softwareDevV1_27(input);
    expect(stopped).toMatchObject({ status: 'blocked', waitingFor: { kind: 'human' } });
    expect(stopped.error).toMatch(/The agent made no progress for 34 minutes/);
    expect(wf.activities.autoResolve).not.toHaveBeenCalled();
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(2);
  });

  it('waits for the creator in a just-do task, and Retry continues it', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.runAgentTurn = vi.fn()
      .mockRejectedValueOnce(await noProgress())
      .mockResolvedValue({ output: 'done', providerCompleted: true, completed: true });
    let stopped: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.waitingFor?.kind !== 'human' || stopped) return;
      stopped = view;
      wf.handlers.get('retry')!();
    };
    await justDoV1_7(input);
    expect(stopped).toMatchObject({ status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } });
    expect(stopped.waitingFor.detail).toMatch(/^The agent made no progress for 34 minutes/);
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(2);
  });
});

// pramana#22: preparing a sub-task saves the parent's writable data first. A
// process writing into it made that save fail every attempt, and the failed
// activity failed the parent's whole workflow ("workflow failed").
describe('a sub-task that cannot be prepared', () => {
  const keptChanging = () => Object.assign(new Error('Activity task failed'), { cause: Object.assign(
    new Error('raw_data kept changing while it was being saved: 1 file changed between saves (server.log). Something is still writing into it, usually a server or job: stop it, then try again.'),
    { type: 'resource-kept-changing' }) });
  const withRepo = { ...input, project: { repos: ['/tmp/repo'] } };

  it('comes back to the agent as a failed create_sub_task, and the parent goes on', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    let during: any;
    wf.activities.prepareChildTask = vi.fn().mockImplementationOnce(async () => {
      during = structuredClone(wf.handlers.get('view')!().state);
      throw keptChanging();
    }).mockResolvedValue({ ...input, taskId: 'child' });
    let heard: any[] = [];
    wf.activities.runAgentTurn.mockImplementation(async () => {
      if (wf.activities.runAgentTurn.mock.calls.length === 1)
        return { output: 'Delegating', providerCompleted: true, subTasks: [{ title: 'OCR', prompt: 'p' }, { title: 'Index', prompt: 'q' }] };
      heard = [...wf.handlers.get('view')!().messages];
      return { output: 'Stopped the server; trying again', providerCompleted: true, subTasks: [{ title: 'OCR', prompt: 'p' }] };
    });
    wf.wait = () => wf.handlers.get('cancel')!();
    expect(await softwareDevV1_28(withRepo)).toEqual({ stage: 'cancelled' });
    const note = heard.at(-1);
    expect(note.role).toBe('user');
    expect(note.text).toMatch(/^create_sub_task "OCR" failed: no sub-task was created\. This task's project data could not be saved for it to start from: raw_data kept changing .*\(server\.log\)/);
    // The rest of that turn's requests wait for the agent too, rather than each saving again.
    expect(note.text).toMatch(/"Index" was not created either/);
    expect(note.text).toMatch(/call create_sub_task again/);
    // The second attempt, with the writer stopped, starts the child.
    expect(wf.activities.prepareChildTask).toHaveBeenCalledTimes(2);
    expect(wf.handlers.get('view')!().subTasks).toEqual(['child']);
    // The task said what it was doing meanwhile.
    expect(during.preparingSubTask).toBe(true);
    expect(wf.handlers.get('view')!().state.preparingSubTask).toBeUndefined();
  });

  it('comes back to the agent after any other failure too', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.prepareChildTask = vi.fn().mockRejectedValue(Object.assign(new Error('Activity task failed'),
      { cause: Object.assign(new Error('activity Heartbeat timeout'), { type: undefined }) }));
    let heard: any[] = [];
    wf.activities.runAgentTurn.mockImplementation(async () => {
      if (wf.activities.runAgentTurn.mock.calls.length === 1) return { output: 'Delegating', providerCompleted: true, subTasks: [{ title: 'OCR', prompt: 'p' }] };
      heard = [...wf.handlers.get('view')!().messages];
      wf.handlers.get('cancel')!();
      return { output: 'Doing it myself', providerCompleted: true };
    });
    expect(await softwareDevV1_28(withRepo)).toEqual({ stage: 'cancelled' });
    expect(heard.at(-1).text).toMatch(/^create_sub_task "OCR" failed: no sub-task was created\. activity Heartbeat timeout/);
  });

  it('escalates with Retry when no turn of the agent that asked follows (a Reviewer at Review)', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.prepareChildTask = vi.fn().mockRejectedValueOnce(keptChanging()).mockResolvedValue({ ...input, taskId: 'child' });
    wf.activities.checkProposal = vi.fn(async () => ({ ready: true }));
    wf.activities.runAgentTurn.mockImplementation(async (args: any) => args.role === 'confirm'
      ? { output: 'Splitting the evaluation off', providerCompleted: true, subTasks: [{ title: 'Evaluate', prompt: 'p' }],
        confirmDecision: { action: 'confirm' } }
      : { output: 'Done', providerCompleted: true, completed: true, openPrRequested: true });
    let escalated: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage === 'escalated' && !escalated) {
        escalated = structuredClone(view);
        wf.handlers.get('retry')!();
        return;
      }
      wf.handlers.get('cancel')!();
    };
    await softwareDevV1_28({ ...withRepo, confirm: { layers: [{ kind: 'agent' }] } });
    expect(escalated.status).toBe('blocked');
    expect(escalated.error).toMatch(/^create_sub_task "Evaluate" failed: no sub-task was created\..*server\.log.* Retry creates it again\.$/);
    expect(escalated.actions.map((a: any) => a.name)).toContain('retry');
    // Retry prepared it again, and the child started.
    expect(wf.activities.prepareChildTask).toHaveBeenCalledTimes(2);
    expect(wf.handlers.get('view')!().subTasks).toEqual(['child']);
  });

  // pramana#39/#43: "could not seed the parent branch for the child task: …:
  // the SSH connection to the VM was lost" reached the agent as its own failure.
  const unreachable = () => new ActivityFailure('Activity task failed', 'prepareChildTask', '9', RetryState.MAXIMUM_ATTEMPTS_REACHED, 'worker',
    ApplicationFailure.create({ type: 'world-infra', nonRetryable: false,
      message: 'could not seed the parent branch for the child task: pramana-wiki: the SSH connection to the VM was lost' }));
  const delegate = () => wf.activities.runAgentTurn.mockImplementation(async () => {
    if (wf.activities.runAgentTurn.mock.calls.length === 1)
      return { output: 'Delegating', providerCompleted: true, subTasks: [{ title: 'OCR', prompt: 'p' }] };
    wf.handlers.get('cancel')!();
    return { output: 'Waiting for it', providerCompleted: true };
  });
  beforeEach(() => { wf.activities.recordEvent = vi.fn(async () => undefined); });
  const failureNotes = () => (wf.handlers.get('view')!().messages as any[]).filter((m) => /create_sub_task "OCR" failed/.test(m.text));

  it('waits out a parent world that cannot be reached, visibly, and then creates the child', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.prepareChildTask = vi.fn().mockRejectedValueOnce(unreachable()).mockRejectedValueOnce(unreachable())
      .mockResolvedValue({ ...input, taskId: 'child' });
    delegate();
    const waits: any[] = [];
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.waitingFor?.kind === 'retry') waits.push({ waitingFor: view.waitingFor, error: view.error, timeout: wf.timeout });
      else wf.handlers.get('cancel')!();
    };
    await softwareDevV1_28(withRepo);
    expect(wf.activities.prepareChildTask).toHaveBeenCalledTimes(3);
    expect(waits.map((w) => [w.waitingFor.detail, w.timeout])).toEqual([['Retry 1 of 5', 30_000], ['Retry 2 of 5', 60_000]]);
    expect(waits[0].error).toMatch(/^infrastructure: .*the SSH connection to the VM was lost — preparing sub-task "OCR" again in 30s$/);
    expect(wf.handlers.get('view')!().subTasks).toEqual(['child']);
    expect(failureNotes()).toEqual([]);
    expect(wf.activities.recordEvent).not.toHaveBeenCalledWith('task', 'subtask.failed', expect.anything());
  });

  it('asks a person when the world stays unreachable, and Retry creates the child; the agent is not told it failed', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    const prepare = vi.fn();
    for (let i = 0; i < 6; i++) prepare.mockRejectedValueOnce(unreachable());
    wf.activities.prepareChildTask = prepare.mockResolvedValue({ ...input, taskId: 'child' });
    delegate();
    let escalated: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage === 'escalated' && !escalated) { escalated = structuredClone(view); wf.handlers.get('retry')!(); }
      else if (view.waitingFor?.kind !== 'retry') wf.handlers.get('cancel')!();
    };
    await softwareDevV1_28(withRepo);
    expect(escalated.status).toBe('blocked');
    expect(escalated.error).toMatch(/^create_sub_task "OCR" failed: no sub-task was created\. could not seed the parent branch .*the SSH connection to the VM was lost\. Nothing was lost; Retry creates it again\.$/);
    expect(prepare).toHaveBeenCalledTimes(7);
    expect(wf.handlers.get('view')!().subTasks).toEqual(['child']);
    expect(failureNotes()).toEqual([]);
  });

  it('keeps histories recorded before the wait telling the agent at once', async () => {
    wf.absentPatches = new Set(['software-dev-subtask-prepare-waits-for-world-v1']);
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.prepareChildTask = vi.fn().mockRejectedValue(unreachable());
    delegate();
    await softwareDevV1_28(withRepo);
    expect(wf.activities.prepareChildTask).toHaveBeenCalledOnce();
    expect(failureNotes()).toHaveLength(1);
  });

  // pramana#137 (2026-11-04): the save before a sub-task woke the parked world,
  // Hetzner's CPUs were full, and the failed save failed the whole task.
  const cpusFull = () => new ActivityFailure('Activity task failed', 'commitWork', '74', RetryState.NON_RETRYABLE_FAILURE, 'worker',
    ApplicationFailure.create({ type: 'world-capacity', nonRetryable: true,
      message: "tavya's Hetzner Cloud computers are using 8 of their 10 CPUs; waiting for room." }));

  it('waits for room to save the work before a sub-task, visibly, and then creates it', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.commitWork = vi.fn().mockRejectedValueOnce(cpusFull()).mockRejectedValueOnce(cpusFull())
      .mockResolvedValue({ committed: true });
    wf.activities.prepareChildTask = vi.fn(async () => ({ ...input, taskId: 'child' }));
    delegate();
    const waits: any[] = [];
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.waitingFor?.kind === 'retry') waits.push({ view: structuredClone(view), timeout: wf.timeout });
      else wf.handlers.get('cancel')!();
    };
    expect(await softwareDevV1_30(withRepo)).toEqual({ stage: 'cancelled' });
    expect(waits.map((w) => w.timeout)).toEqual([30_000, 60_000]);
    expect(waits[0].view).toMatchObject({ status: 'waiting',
      waitingFor: { detail: "tavya's Hetzner Cloud computers are using 8 of their 10 CPUs; waiting for room." } });
    expect(wf.activities.commitWork).toHaveBeenCalledTimes(3);
    expect(wf.handlers.get('view')!().subTasks).toEqual(['child']);
    expect(failureNotes()).toEqual([]);
  });

  it('asks a person once the room never comes, and Retry saves and creates the sub-task', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    let full = true;
    wf.activities.commitWork = vi.fn(async () => { if (full) throw cpusFull(); return { committed: true }; });
    wf.activities.prepareChildTask = vi.fn(async () => ({ ...input, taskId: 'child' }));
    delegate();
    let escalated: any;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.stage === 'escalated' && !escalated) { escalated = structuredClone(view); full = false; wf.handlers.get('retry')!(); }
      else if (view.waitingFor?.kind !== 'retry') wf.handlers.get('cancel')!();
    };
    expect(await softwareDevV1_30(withRepo)).toEqual({ stage: 'cancelled' });
    expect(escalated).toMatchObject({ status: 'blocked' });
    expect(escalated.error).toBe('create_sub_task "OCR" failed: no sub-task was created. '
      + "tavya's Hetzner Cloud computers are using 8 of their 10 CPUs; waiting for room. Nothing was lost; Retry creates it again.");
    expect(escalated.actions.map((a: any) => a.name)).toContain('retry');
    expect(wf.handlers.get('view')!().subTasks).toEqual(['child']);
  });

  // The same wake for a pull request: its task's agent opened it again, and
  // moving its worktree to that head needs the world.
  it('waits for room to move a pull request to its new head', async () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.movePullRequest = vi.fn().mockRejectedValueOnce(cpusFull()).mockResolvedValue(undefined);
    wf.buffered = [['pullRequestUpdated', [{ head: 'abcdef1234' }]]];
    // Moved, it goes on to its proposal; the test ends there.
    wf.activities.checkProposal = vi.fn(async () => { wf.handlers.get('cancel')!(); return { ready: false, note: 'stop' }; });
    const waits: any[] = [];
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      if (view.waitingFor?.kind === 'retry') waits.push(view.waitingFor.detail);
      else wf.handlers.get('cancel')!();
    };
    const world = { id: 'parent', kind: 'worktree', root: '/tmp/test', branch: 'b', base: 'main' };
    await softwareDevV1_30({ ...withRepo, shippedFrom: { taskId: 'parent', checkout: 'app', world } });
    expect(waits).toEqual(["tavya's Hetzner Cloud computers are using 8 of their 10 CPUs; waiting for room."]);
    expect(wf.activities.movePullRequest).toHaveBeenCalledTimes(2);
    expect(wf.activities.movePullRequest).toHaveBeenLastCalledWith(expect.anything(), 'abcdef1234');
  });

  it('keeps histories recorded before the wait failing on a full provider', async () => {
    // Such a history predates the snapshot going to the agent too (pramana#137).
    wf.absentPatches = new Set(['software-dev-world-reopens-wait-v1', 'software-dev-subtask-snapshot-to-agent-v1']);
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.commitWork = vi.fn().mockRejectedValue(cpusFull());
    delegate();
    await expect(softwareDevV1_30(withRepo)).rejects.toThrow('Activity task failed');
    expect(wf.activities.commitWork).toHaveBeenCalledOnce();
  });

  it('keeps histories recorded before it failing the task', async () => {
    wf.absentPatches = new Set(['subtask-prepare-failure-to-agent-v1']);
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.prepareChildTask = vi.fn().mockRejectedValue(keptChanging());
    wf.activities.runAgentTurn.mockResolvedValue({ output: 'Delegating', providerCompleted: true, subTasks: [{ title: 'OCR', prompt: 'p' }] });
    wf.wait = () => wf.handlers.get('cancel')!();
    await expect(softwareDevV1_28(withRepo)).rejects.toThrow('Activity task failed');
    expect(wf.activities.runAgentTurn).toHaveBeenCalledOnce();
  });
});

// pramana#56: "Return to Review & Confirm" on a task whose parked Hetzner world
// could not start (the project's CPU limit was full). Nothing changed on the
// page for the 17 s the wake took, a second click queued another, and then the
// task failed outright: checkProposal's world-infra failure escaped the workflow.
describe('Return to Review while the world cannot wake (pramana#56)', () => {
  const withRepo = { ...input, project: { repos: ['/tmp/repo'] } };
  const wakeFailure = () => new ActivityFailure('Activity task failed', 'checkProposal', '7', RetryState.MAXIMUM_ATTEMPTS_REACHED, 'worker',
    ApplicationFailure.create({ type: 'world-infra', nonRetryable: false,
      message: "Hetzner refused a 16-CPU server: this Hetzner project's limit on shared CPUs is full, with 14 in use by 4 other servers." }));

  const drive = (checkProposal: ReturnType<typeof vi.fn>) => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.checkProposal = checkProposal;
    wf.activities.openPr = vi.fn(async () => []);
    wf.activities.buildReview = vi.fn(async () => ({ summary: 'Put the file back', changedFiles: ['a.py'] }));
    // The agent finished its turn without open_pr: it waits for a person in Do.
    wf.activities.runAgentTurn.mockResolvedValue({ output: 'I put the file back.', providerCompleted: true });
    const views: any[] = [];
    let asked = false;
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      views.push(structuredClone(view));
      if (view.stage === 'do' && view.waitingFor?.kind === 'human' && !asked) { asked = true; wf.handlers.get('openPr')!(); return; }
      if (['review', 'merge'].includes(view.stage) || view.status === 'blocked') wf.handlers.get('cancel')!();
    };
    return views;
  };

  it('shows the transition at once and waits the outage out instead of failing the task', async () => {
    const stagesAtCheck: string[] = [];
    const checkProposal = vi.fn(async () => {
      stagesAtCheck.push(wf.handlers.get('view')!().stage);
      if (checkProposal.mock.calls.length <= 2) throw wakeFailure();
      return { ready: true };
    });
    const views = drive(checkProposal);
    expect(await softwareDevV1_29(withRepo)).toEqual({ stage: 'cancelled' });
    // The click is visible before the world is even reached.
    expect(stagesAtCheck[0]).toBe('pr');
    // The outage is a visible wait, then the proposal goes on to Review.
    const waiting = views.find((view) => view.waitingFor?.kind === 'retry');
    expect(waiting).toMatchObject({ stage: 'pr', status: 'waiting' });
    expect(waiting.error).toContain('shared CPUs is full');
    expect(checkProposal).toHaveBeenCalledTimes(3);
    expect(views.some((view) => ['review', 'merge'].includes(view.stage))).toBe(true);
  });

  it('escalates with Retry, the world intact, when the outage outlasts the waits', async () => {
    const views = drive(vi.fn(async () => { throw wakeFailure(); }));
    expect(await softwareDevV1_29(withRepo)).toEqual({ stage: 'cancelled' });
    const escalated = views.find((view) => view.status === 'blocked');
    // A failure is not a stage (v1.27): it asks a person, the stage kept.
    expect(escalated).toMatchObject({ stage: 'pr', waitingFor: { kind: 'human', reason: 'error' } });
    expect(escalated.error).toContain('shared CPUs is full');
    expect(escalated.actions.map((a: any) => a.name)).toContain('retry');
  });

  it('keeps histories recorded before it as they were', async () => {
    wf.absentPatches = new Set(['software-dev-open-pr-waits-for-world-v1']);
    drive(vi.fn(async () => { throw wakeFailure(); }));
    await expect(softwareDevV1_29(withRepo)).rejects.toThrow('Activity task failed');
  });
});

// #1114 (nonvf #2, attempt 3): an OpenCode model reasoned up to its output cap
// and its turn ended with no reply, which OpenCode reports as an ordinary
// end_turn. The person saw only "The agent finished its turn".
describe('a turn that ends without a reply (#1114)', () => {
  const GENERIC = 'The agent finished its turn';
  const withRepo = { ...input, project: { repos: ['/tmp/repo'] } };
  // Runs the turns given in order, then waits in Do; `atWait` decides each
  // wait (default: cancel). Returns every view a wait saw.
  const drive = (turns: any[], atWait?: (view: any, waits: number) => void) => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.buildReview = vi.fn(async () => ({ summary: '', changedFiles: [] }));
    wf.activities.checkProposal = vi.fn(async () => ({ ready: true }));
    wf.activities.openPr = vi.fn(async () => []);
    let next = 0;
    wf.activities.runAgentTurn.mockImplementation(async () => turns[Math.min(next++, turns.length - 1)]);
    const views: any[] = [];
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      views.push(structuredClone(view));
      if (atWait && view.stage === 'do') atWait(view, views.length);
      else wf.handlers.get('cancel')!();
    };
    return views;
  };
  // The conversation as the last wait published it.
  const said = (views: any[]) => views.at(-1).messages.map((m: any) => m.text);

  it('resumes the agent once, telling it so, and sends its reply to Review', async () => {
    const views = drive([{ output: '', providerCompleted: true }, { output: 'The proof of Theorem 3 is wrong.', providerCompleted: true }]);
    await softwareDevV1_30(withRepo);
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(2);
    // tavya's note is in the conversation, just ahead of the answer it asked for.
    expect(said(views).slice(-2)).toEqual([SILENT_TURN_NOTE, 'The proof of Theorem 3 is wrong.']);
    // The reply asked nothing, so it is the report: Review, not Needs input (#1119).
    expect(views.some((view) => view.stage === 'do' && view.waitingFor?.kind === 'human')).toBe(false);
    expect(wf.activities.checkProposal).toHaveBeenCalled();
  });

  it('does not resume a turn that ended with open_pr', async () => {
    const views = drive([{ output: '', providerCompleted: true, openPrRequested: true }]);
    await softwareDevV1_30(withRepo);
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(1);
    expect(said(views)).not.toContain(SILENT_TURN_NOTE);
    expect(views.some((view) => view.stage !== 'do')).toBe(true);
  });

  it('does not resume a turn that ended in a pause, a raise or signal_completion', async () => {
    for (const handedOver of [
      { wait: { minutes: 5 } },
      { raise: { type: 'needs_info', detail: 'Which dataset?' } },
      { completed: true },
    ]) {
      wf.activities.runAgentTurn.mockReset();
      const views = drive([{ output: '', providerCompleted: true, ...handedOver }, { output: 'Carrying on.', providerCompleted: true }]);
      await softwareDevV1_30(withRepo).catch(() => undefined);
      expect(views.length).toBeGreaterThan(0);
      expect(views.flatMap((view) => view.messages?.map((m: any) => m.text) ?? [])).not.toContain(SILENT_TURN_NOTE);
    }
  });

  it('sends a second silence to Review too: only an explicit ask waits (#1119)', async () => {
    const views = drive([{ output: '', providerCompleted: true }, { output: '', providerCompleted: true }]);
    await softwareDevV1_30(withRepo);
    // Exactly one automatic retry, then the turn is reviewed like any other.
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(2);
    expect(said(views).filter((text: string) => text === SILENT_TURN_NOTE)).toHaveLength(1);
    expect(views.some((view) => view.stage === 'do' && view.waitingFor?.kind === 'human')).toBe(false);
    expect(wf.activities.checkProposal).toHaveBeenCalled();
  });

  it('keeps histories recorded before #1119: a second silence says so plainly, with Retry, which resumes it', async () => {
    wf.absentPatches = new Set([EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE]);
    let retried = false;
    const views = drive([{ output: '', providerCompleted: true }, { output: '', providerCompleted: true }, { output: 'Here it is.', providerCompleted: true }],
      (view) => {
        if (view.waitingFor?.kind === 'human' && !retried) { retried = true; wf.handlers.get('retry')!(); return; }
        wf.handlers.get('cancel')!();
      });
    expect(await softwareDevV1_30(withRepo)).toEqual({ stage: 'cancelled' });
    const silent = views.find((view) => view.waitingFor?.kind === 'human');
    expect(silent.waitingFor.detail).toBe(SILENT_TURN_DETAIL);
    expect(silent.waitingFor.detail).not.toContain(GENERIC);
    expect(silent.actions.map((a: any) => a.name)).toContain('retry');
    // Exactly one automatic retry; the third turn is the person's Retry.
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(3);
    expect(said(views).filter((text: string) => text === SILENT_TURN_NOTE)).toHaveLength(2);
    expect(views.at(-1).waitingFor.detail).toBe('Here it is.');
    expect(views.at(-1).actions.map((a: any) => a.name)).not.toContain('retry');
  });

  it('keeps histories recorded before it as they were', async () => {
    wf.absentPatches = new Set(['software-dev-silent-turn-retry-v1', EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE]);
    const views = drive([{ output: '', providerCompleted: true }]);
    await softwareDevV1_30(withRepo);
    expect(wf.activities.runAgentTurn).toHaveBeenCalledTimes(1);
    expect(views.find((view) => view.waitingFor?.kind === 'human').waitingFor.detail).toContain(GENERIC);
  });
});

// #1119 (2026-11-30): tasks reviewed by an agent or auto-confirmed, often with
// nothing to propose ("Process submissions"), reached their person as Needs
// input whenever the Do turn ended without open_pr. A Do turn now waits only
// on an explicit ask; any other turn is its report, reviewed like a PR.
describe('a Do turn that asks nothing goes to Review (#1119)', () => {
  const REPORT = 'Processed 3 submissions; nothing to change.';
  const withRepo = (confirm: any, extra: any = {}) => ({ ...input, project: { repos: ['/tmp/repo'] }, confirm, ...extra });
  const AUTO = { layers: [] };
  const HUMAN = { layers: [{ kind: 'human', audience: ['@creator'] }] };
  const AGENT = { layers: [{ kind: 'agent' }] };
  // Runs the Do turns given in order (other roles get `reviewer`); `atWait`
  // decides each wait (default: cancel). Returns every view a wait saw.
  const drive = (turns: any[], options: { atWait?: (view: any) => void; reviewer?: any; openRequests?: number } = {}) => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.buildReview = vi.fn(async () => ({ summary: 'No changes', changedFiles: [], changedFileCount: 0 }));
    wf.activities.checkProposal = vi.fn(async () => ({ ready: true }));
    wf.activities.openPr = vi.fn(async () => []);
    wf.activities.openRequests = vi.fn(async () => options.openRequests ?? 0);
    let next = 0;
    wf.activities.runAgentTurn.mockImplementation(async (args: any) => args.role === 'do'
      ? turns[Math.min(next++, turns.length - 1)]
      : options.reviewer ?? { output: '', providerCompleted: true });
    const views: any[] = [];
    wf.wait = () => {
      const view = wf.handlers.get('view')!();
      views.push(structuredClone(view));
      if (options.atWait) options.atWait(view);
      else wf.handlers.get('cancel')!();
    };
    return views;
  };
  const neededInput = (views: any[]) => views.some((view) => view.stage === 'do' && ['human', 'responder'].includes(view.waitingFor?.kind));
  const doTurns = () => wf.activities.runAgentTurn.mock.calls.filter(([args]: any[]) => args.role === 'do').length;

  it('auto-confirm completes it: no Needs input, no person asked', async () => {
    const views = drive([{ output: REPORT, providerCompleted: true }]);
    const published: any[] = [];
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => { published.push(structuredClone(view)); });
    await softwareDevV1_30(withRepo(AUTO));
    expect(doTurns()).toBe(1);
    expect(neededInput(views)).toBe(false);
    // Through Review, with nobody to ask there, and on to landing its (empty) proposal.
    expect(published.some((view) => view.stage === 'review')).toBe(true);
    expect(published.some((view) => view.stage === 'review' && view.waitingFor?.kind === 'human')).toBe(false);
    expect(published.some((view) => ['merge', 'done'].includes(view.stage))).toBe(true);
  });

  it('a Reviewer agent reviews the report, told never to approve an unanswered question', async () => {
    const views = drive([{ output: REPORT, providerCompleted: true }], { reviewer: { output: 'Fine.', providerCompleted: true, confirmDecision: { action: 'confirm' } } });
    const published: any[] = [];
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => { published.push(structuredClone(view)); });
    await softwareDevV1_30(withRepo(AGENT));
    expect(neededInput(views)).toBe(false);
    const reviews = wf.activities.runAgentTurn.mock.calls.filter(([args]: any[]) => args.role !== 'do');
    expect(reviews.length).toBe(1);
    expect(published.some((view) => view.stage === 'review' && view.waitingFor?.kind === 'confirm')).toBe(true);
    expect(published.some((view) => ['merge', 'done'].includes(view.stage))).toBe(true);
  });

  it('a person reviewing sees it in Review, never as Needs input, with Finish that ends the task (no PR to merge)', async () => {
    const views = drive([{ output: REPORT, providerCompleted: true }]);
    await softwareDevV1_30(withRepo(HUMAN));
    expect(neededInput(views)).toBe(false);
    const review = views.find((view) => view.stage === 'review' && view.waitingFor?.kind === 'human');
    expect(review).toBeDefined();
    expect(review.actions.find((action: any) => action.name === 'confirm')).toMatchObject({ label: 'Finish', tip: 'End the task' });
    expect(review.messages.at(-1).text).toBe(REPORT);
  });

  it('a sub-task\'s report goes to its parent\'s review, with the report', async () => {
    const views = drive([{ output: REPORT, providerCompleted: true }]);
    await softwareDevV1_30(withRepo(HUMAN, { parentTaskId: 'parent' }));
    expect(views.some((view) => view.stage === 'review' && view.waitingFor?.kind === 'parent')).toBe(true);
    expect(views.some((view) => view.stage === 'do' && view.waitingFor)).toBe(false);
    const raise = (wf.childSignal.mock.calls as any[]).map((call) => call[1]).find((raised: any) => raised?.type === 'needs_confirmation');
    expect(raise.detail).toContain('without a question');
    expect(raise.detail).toContain(REPORT);
  });

  it('an explicit ask waits until answered: pause with needs_input and no minutes', async () => {
    let answered = false;
    const views = drive([{ output: 'Which dataset should I use?', providerCompleted: true, wait: { needsInput: {} } }, { output: REPORT, providerCompleted: true }], {
      atWait: (view) => {
        if (!answered && view.stage === 'do') { answered = true; wf.handlers.get('followUp')!({ id: 'u1', role: 'user', text: 'The 2025 one.', ts: 2 }); return; }
        wf.handlers.get('cancel')!();
      },
    });
    await softwareDevV1_30(withRepo(HUMAN));
    const asked = views[0];
    expect(asked).toMatchObject({ stage: 'do', status: 'waiting', waitingFor: { kind: 'human', detail: 'Which dataset should I use?' } });
    // No deadline: nothing but the answer ends it.
    expect(asked.waitingFor.until).toBeUndefined();
    // The answer resumed the agent, whose report then went to Review.
    expect(doTurns()).toBe(2);
    expect(views.at(-1)).toMatchObject({ stage: 'review', waitingFor: { kind: 'human' } });
  });

  it('a question form in the final message is an ask', async () => {
    const asking = 'Which database?\n```form\n{"label": "Which database?", "options": ["Postgres", "SQLite"]}\n```';
    const views = drive([{ output: asking, providerCompleted: true }]);
    await softwareDevV1_30(withRepo(AUTO));
    expect(views[0]).toMatchObject({ stage: 'do', waitingFor: { kind: 'human', detail: asking } });
  });

  it('a request someone must still approve (permission, credential, payment) is an ask', async () => {
    const views = drive([{ output: 'Requested access to the billing project.', providerCompleted: true }], { openRequests: 1 });
    await softwareDevV1_30(withRepo(AUTO));
    expect(views[0]).toMatchObject({ stage: 'do', waitingFor: { kind: 'human' } });
    expect(wf.activities.openRequests).toHaveBeenCalledWith('task');
  });

  it('a timed pause and a raise to the parent still wait', async () => {
    const paused = drive([{ output: 'Waiting for CI.', providerCompleted: true, wait: { minutes: 5 } }]);
    await softwareDevV1_30(withRepo(AUTO));
    expect(paused[0]).toMatchObject({ stage: 'do', waitingFor: { kind: 'timer' } });
    wf.activities.runAgentTurn.mockReset();
    const raised = drive([{ output: 'Which API?', providerCompleted: true, raise: { type: 'needs_info', detail: 'Which API?' } }]);
    await softwareDevV1_30(withRepo(AUTO, { parentTaskId: 'parent' }));
    expect(raised[0]).toMatchObject({ stage: 'do', waitingFor: { kind: 'parent' } });
  });

  it('a message the agent has not read yet goes to it before Review', async () => {
    let sent = false;
    wf.activities.runAgentTurn.mockReset();
    drive([]);
    wf.activities.runAgentTurn.mockImplementation(async () => {
      if (!sent) { sent = true; wf.handlers.get('followUp')!({ id: 'u1', role: 'user', text: 'Also check the spam folder.', ts: 2 }); }
      return { output: REPORT, providerCompleted: true };
    });
    await softwareDevV1_30(withRepo(HUMAN));
    expect(doTurns()).toBe(2);
  });

  it('a report whose proposal is refused goes back to the agent, twice at most, then waits for a person', async () => {
    const views = drive([{ output: REPORT, providerCompleted: true }]);
    wf.activities.checkProposal = vi.fn(async () => ({ ready: false, note: 'uncommitted changes', dirty: 'scratch.txt' }));
    await softwareDevV1_30(withRepo(AUTO));
    // The report, then two answers to the refusal; the third report waits.
    expect(doTurns()).toBe(3);
    const told = views[0].messages.filter((m: any) => /without a question, so it went to Review, but the proposal is not ready/.test(m.text));
    expect(told).toHaveLength(2);
    expect(views[0]).toMatchObject({ stage: 'do', waitingFor: { kind: 'human', detail: REPORT } });
  });

  // pramana #137 (2026-12-04): "Next, I'll …" with 16 of its own work items
  // open went to Review as the task's final proposal; Confirm would land it all.
  describe('while its own work on the Status card is still open', () => {
    const PROGRESS = 'F6b is merged and checks out. Next, I\'ll rebuild each source as a test.';
    const OPEN = ['Rebuild each source as a test', 'Finish the coin work'];
    const notes = (views: any[]) => (views.at(-1)?.messages ?? []).map((m: any) => m.text as string)
      .filter((text: string) => text.startsWith('Your turn ended without open_pr, a pause or a question'));

    it('is resumed once and told so, then waits for a person in Do, never Review', async () => {
      const views = drive([{ output: PROGRESS, providerCompleted: true }]);
      wf.activities.unfinishedWork = vi.fn(async () => OPEN);
      await softwareDevV1_30(withRepo(HUMAN));
      expect(doTurns()).toBe(2);
      expect(wf.activities.unfinishedWork).toHaveBeenCalledWith('task');
      expect(views.some((view) => view.stage === 'review')).toBe(false);
      expect(wf.activities.openPr).not.toHaveBeenCalled();
      // The note the second turn read: what is open, and what each way out does.
      const note = notes(views)[0];
      expect(notes(views)).toHaveLength(1);
      expect(note).toContain('"Rebuild each source as a test", "Finish the coin work"');
      expect(note).toMatch(/Finish lands it and ends the task/);
      expect(note).toMatch(/pause with needs_input/);
      expect(note).not.toMatch(/open_pr with that branch/);
      // Its second report waits for the person, with Open PR still theirs to press.
      expect(views[0]).toMatchObject({ stage: 'do', status: 'waiting', waitingFor: { kind: 'human', detail: PROGRESS } });
      expect(views[0].actions.map((action: any) => action.name)).toContain('openPr');
    });

    it('a person\'s answer earns a fresh note; once the work is done, the report goes to Review', async () => {
      let answered = false;
      const views = drive([{ output: PROGRESS, providerCompleted: true }], {
        atWait: (view) => {
          if (!answered && view.stage === 'do') { answered = true; wf.handlers.get('followUp')!({ id: 'u1', role: 'user', text: 'Go on.', ts: 2 }); return; }
          wf.handlers.get('cancel')!();
        },
      });
      let open = OPEN;
      wf.activities.unfinishedWork = vi.fn(async () => open);
      wf.activities.runAgentTurn.mockImplementation(async (args: any) => {
        const turns = wf.activities.runAgentTurn.mock.calls.filter(([call]: any[]) => call.role === 'do').length;
        // The fourth turn (after the answer and a second note) finishes the work.
        if (turns >= 4) open = [];
        return args.role === 'do' ? { output: turns >= 4 ? 'All done.' : PROGRESS, providerCompleted: true } : { output: '', providerCompleted: true };
      });
      await softwareDevV1_30(withRepo(HUMAN));
      expect(doTurns()).toBe(4);
      expect(notes(views)).toHaveLength(2);
      expect(views.at(-1)).toMatchObject({ stage: 'review', waitingFor: { kind: 'human' } });
    });

    it('with several branches, the note offers a branch\'s pull request', async () => {
      const views = drive([{ output: PROGRESS, providerCompleted: true }]);
      wf.activities.unfinishedWork = vi.fn(async () => OPEN.slice(0, 1));
      await softwareDevV1_30(withRepo(HUMAN, { project: { repos: ['/tmp/repo'], multiPr: true } }));
      const note = notes(views)[0];
      expect(note).toContain('1 item of your work');
      expect(note).toMatch(/open_pr with that branch, and keep working/);
    });

    it('keeps runs started before it going to Review as their report', async () => {
      wf.absentPatches = new Set(['software-dev-unfinished-work-not-report-v1']);
      const views = drive([{ output: PROGRESS, providerCompleted: true }]);
      wf.activities.unfinishedWork = vi.fn(async () => OPEN);
      await softwareDevV1_30(withRepo(HUMAN));
      expect(doTurns()).toBe(1);
      expect(wf.activities.unfinishedWork).not.toHaveBeenCalled();
      expect(views.at(-1)).toMatchObject({ stage: 'review', waitingFor: { kind: 'human' } });
    });
  });

  it('replays the waits of runs started before it as they were', async () => {
    wf.absentPatches = new Set([EXPLICIT_ASKS, EXPLICIT_ASKS_LIVE]);
    const views = drive([{ output: REPORT, providerCompleted: true }]);
    await softwareDevV1_30(withRepo(AUTO));
    expect(views[0]).toMatchObject({ stage: 'do', waitingFor: { kind: 'human', detail: REPORT } });
    expect(wf.activities.openRequests).not.toHaveBeenCalled();
  });

  // thesis #12 (#1320): a run begun before it read it once, at its start, and
  // so parked every report as Needs input for the rest of its life.
  it('gives a run started before it the rule at its next turn\'s end', async () => {
    wf.absentPatches = new Set([EXPLICIT_ASKS]);
    const views = drive([{ output: REPORT, providerCompleted: true }]);
    await softwareDevV1_30(withRepo(AUTO));
    expect(views.find((view) => view.stage === 'do' && view.waitingFor?.kind === 'human')).toBeUndefined();
    expect(wf.activities.openRequests).toHaveBeenCalled();
  });
});

// legibench3 #20 (2026-10-22): a message sent while Review was still setting
// up showed "Waiting for you" and started nothing until the world had parked;
// the same message sent again started the agent at once.
describe('a message sent while Review sets up', () => {
  const reviewed = { ...input, confirm: { layers: [{ kind: 'human', audience: ['@creator'] }] } };
  const message = { id: 'u-setup', role: 'user', text: 'Which dataset was it?', ts: 1, to: ['agent:do'] };

  const drive = () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.pendingResourceCandidates = vi.fn(async () => 0);
    // Publications, and the parks they ask for, in order.
    const log: [string, any][] = [];
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => { log.push(['publish', view]); return 'fence'; });
    wf.activities.parkWaitingWorld = vi.fn(async (_id: string, view: any) => { log.push(['park', view]); });
    let turns = 0;
    wf.activities.runAgentTurn.mockImplementation(async () => {
      turns++;
      return turns === 1 ? { openPrRequested: true, completed: true, output: 'Done.' } : { output: 'It was three.', providerCompleted: true };
    });
    // The message arrives during Review's setup, while it merges published data in.
    let sent = false;
    wf.activities.integratePublishedResources = vi.fn(async () => {
      if (!sent) { sent = true; wf.handlers.get('followUp')!(message); }
      return [];
    });
    // Once the agent has answered, whatever it waits on next ends the test.
    wf.wait = () => { if (turns === 2) wf.handlers.get('cancel')!(); };
    return { log, turns: () => turns };
  };

  it('goes straight back to the agent, without waiting for a person or parking first', async () => {
    const { log, turns } = drive();
    expect(await softwareDevV1_30(reviewed)).toEqual({ stage: 'cancelled' });
    expect(turns()).toBe(2);
    // The first Review, up to the agent being called back for the message.
    const from = log.findIndex(([, view]) => view.stage === 'review');
    const to = log.findIndex(([, view], i) => i > from && view.stage === 'do');
    const review = log.slice(from, to);
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    // Setup works in the world, so it is not a wait that parks it.
    expect(review.every(([kind, view]) => kind === 'publish' && view.status === 'active')).toBe(true);
    expect(review.some(([, view]) => view.waitingFor?.kind === 'human')).toBe(false);
  });

  it('keeps histories recorded before it as they were', async () => {
    wf.absentPatches = new Set(['software-dev-review-setup-follow-up-v1']);
    const { log, turns } = drive();
    expect(await softwareDevV1_30(reviewed)).toEqual({ stage: 'cancelled' });
    expect(turns()).toBe(2);
    expect(log.some(([kind, view]) => kind === 'park' && view.stage === 'review' && view.waitingFor?.kind === 'human')).toBe(true);
  });
});

// pramana#231 (2026-12-22): its person pressed Confirm at 01:59 while Review
// was still merging newer published data in (until 02:55). Review then showed
// "Waiting for you", which parked the world, and the next step woke it again:
// the Confirm waited for the save and then for a park and a wake.
describe('a Confirm sent while Review sets up', () => {
  const reviewed = { ...input, confirm: { layers: [{ kind: 'human', audience: ['@creator'] }] } };

  const drive = () => {
    wf.activities.accountPoolSize.mockResolvedValue(0);
    wf.activities.pendingResourceCandidates = vi.fn(async () => 0);
    const log: [string, any][] = [];
    wf.activities.publishView.mockImplementation(async (_id: string, view: any) => {
      log.push(['publish', view]);
      // Past Review: the Confirm was acted on; the test ends there.
      if (view.stage !== 'review' && log.some(([, earlier]) => earlier.stage === 'review')) wf.handlers.get('cancel')!();
      return 'fence';
    });
    wf.activities.parkWaitingWorld = vi.fn(async (_id: string, view: any) => { log.push(['park', view]); });
    wf.activities.runAgentTurn.mockImplementation(async () => ({ openPrRequested: true, completed: true, output: 'Done.' }));
    // The person confirms while published data is still being merged in.
    wf.activities.integratePublishedResources = vi.fn(async () => {
      log.push(['integrating', {}]);
      wf.handlers.get('confirm')!({ by: 'user:person' });
      return [];
    });
    wf.wait = () => wf.handlers.get('cancel')!();
    return log;
  };
  const review = (log: [string, any][]) => {
    const from = log.findIndex(([kind]) => kind === 'integrating');
    const to = log.findIndex(([kind, view], i) => i > from && kind === 'publish' && view.stage !== 'review');
    return { from, to, steps: log.slice(from, to === -1 ? undefined : to) };
  };

  it('goes on the moment setup ends, without showing a wait or parking the world', async () => {
    const log = drive();
    await softwareDevV1_30(reviewed);
    const { from, to, steps } = review(log);
    expect(from).toBeGreaterThan(-1);
    // Review was left for the next stage: the Confirm was honoured.
    expect(to).toBeGreaterThan(from);
    expect(steps.some(([kind]) => kind === 'park')).toBe(false);
    expect(steps.some(([, view]) => view.waitingFor?.kind === 'human' || view.status === 'waiting')).toBe(false);
    expect(wf.activities.integratePublishedResources).toHaveBeenCalledTimes(1);
  });

  it('keeps histories recorded before it as they were', async () => {
    wf.absentPatches = new Set(['software-dev-review-early-confirm-v1']);
    const log = drive();
    await softwareDevV1_30(reviewed);
    const { to, steps } = review(log);
    expect(to).toBeGreaterThan(-1);
    expect(steps.some(([kind, view]) => kind === 'park' && view.waitingFor?.kind === 'human')).toBe(true);
  });
});
