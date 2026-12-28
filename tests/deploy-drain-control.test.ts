/**
 * The deploy drain's controller and its activities' signals (wiki
 * planned/deploy-drain), without Temporal: tests/deploy-drain.test.ts runs a
 * drain on a real server.
 */
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApplicationFailure } from '@temporalio/common';
import { activityDrain, inWorkerDrain, isDrainFailure, WorkerDrain, DEPLOY_DRAIN_FAILURE } from '../src/temporal/drain-signals.js';
import { DeployDrain, END_WAIT_MS, SHUTDOWN_BACKSTOP_MS, START_BUDGET_MS, type DrainHooks } from '../src/runtime/deploy-drain.js';
import { DRAIN_END_WAIT_MS, STOP_DEADLINE_MS } from '../src/temporal/worker-process-server.js';
import { acquireFileLock } from '../src/util/file-lock.js';
import { refuseWhileDraining } from '../src/temporal/worker.js';
import { attemptRestart } from '../src/activities/attempt-process.js';
import { Store } from '../src/store/db.js';

/** Start an activity of `drain` that makes `make()` and runs until `end()`. */
function running<T>(drain: WorkerDrain, make: () => T): { value: T; end: () => Promise<void> } {
  let value!: T;
  let finish!: () => void;
  const done = inWorkerDrain(drain, async () => { value = make(); await new Promise<void>((resolve) => { finish = resolve; }); });
  return { value, end: async () => { finish(); await done; } };
}
const listeners = (drain: WorkerDrain) => [getEventListeners(drain.handover.signal, 'abort').length, getEventListeners(drain.ended.signal, 'abort').length];

describe('activity drain signals', () => {
  it('hands over restartable work at once, and drains the rest to the end', async () => {
    const drain = new WorkerDrain();
    const activity = running(drain, () => [activityDrain(true), activityDrain(true), activityDrain(true), activityDrain(false)] as const);
    const [watch, turn, waitingTurn, other] = activity.value;
    turn.draining(); // its harness started
    drain.begin();
    expect([watch, turn, waitingTurn, other].map((d) => d.signal.aborted)).toEqual([true, false, true, false]);
    const reason = watch.signal.reason as ApplicationFailure;
    expect(reason).toBeInstanceOf(ApplicationFailure);
    expect(reason.type).toBe(DEPLOY_DRAIN_FAILURE);
    expect(reason.nonRetryable).toBe(false);
    expect(reason.nextRetryDelay).toBe('1 second');
    drain.end();
    expect([turn, other].map((d) => d.signal.aborted)).toEqual([true, true]);
    expect(isDrainFailure(new Error('wrapped', { cause: turn.signal.reason }))).toBe(true);
    await activity.end();
  });

  it('belongs to one worker: another worker of the process goes on serving', async () => {
    const draining = new WorkerDrain();
    const serving = new WorkerDrain();
    const old = running(draining, () => activityDrain(false));
    const fresh = running(serving, () => activityDrain(false));
    draining.end();
    expect(old.value.signal.aborted).toBe(true);
    expect(fresh.value.signal.aborted).toBe(false);
    // An activity that starts on a worker already ended stops at once.
    const late = running(draining, () => activityDrain(false));
    expect(late.value.signal.aborted).toBe(true);
    await Promise.all([old.end(), fresh.end(), late.end()]);
  });

  it('leaves no listener on a worker that never drains once its activities end', async () => {
    // With the switch off a worker never drains: whatever an activity attached
    // to its long-lived drain signals must go with the activity, or each one
    // leaks two listeners and adding the next gets slower (EventTarget is O(n)).
    const drain = new WorkerDrain();
    const activities = Array.from({ length: 500 }, (_, i) => running(drain, () => {
      const own = activityDrain(false); // the interceptor's
      const turn = activityDrain(true); // a turn's or a watch's, disposed by its code or not
      if (i % 2) { turn.draining(); turn.dispose(); }
      return [own, turn];
    }));
    expect(listeners(drain)).toEqual([500 + 250, 500 + 250]);
    await Promise.all(activities.map((a) => a.end()));
    expect(listeners(drain)).toEqual([0, 0]);
    // Outside any worker (direct calls), dispose() is what detaches.
    const outside = activityDrain(true);
    outside.dispose();
    outside.dispose();
    expect(outside.signal.aborted).toBe(false);
  });

  it('detaches an activity that stopped for the drain', async () => {
    const drain = new WorkerDrain();
    const activity = running(drain, () => activityDrain(true));
    drain.begin();
    expect(activity.value.signal.aborted).toBe(true);
    expect(listeners(drain)).toEqual([0, 0]);
    await activity.end();
  });
});

describe('an activity a draining worker refuses at its start', () => {
  // #1825: the refusal ran before runAgentTurn recorded its process, so the attempt on the new worker found no
  // record and its restart had no cause ("unknown") instead of `deploy`.
  it('serves while the worker serves; once it drains, refuses, and a refused turn counts as the deploy\'s on the new worker', async () => {
    const store = await Store.create(':memory:');
    const drain = new WorkerDrain();
    const oldRelease = { id: 'old-app', revision: '77177729' }, newRelease = { id: 'new-app', revision: '5b30d277' };
    const info = { activityType: 'runAgentTurn', activityId: '116', workflowExecution: { runId: 'run-1' } };
    const args = [{ agentTurnId: 'task_x:run-1#8' }];
    try {
      await expect(refuseWhileDraining(drain, store, info, args, oldRelease)).resolves.toBeUndefined();
      expect(await store.kvGet('turnsession:task_x:run-1#8:process')).toBeUndefined();
      drain.begin();
      const refusal = await refuseWhileDraining(drain, store, info, args, oldRelease).catch((error: unknown) => error);
      expect(isDrainFailure(refusal)).toBe(true);
      expect((refusal as ApplicationFailure).nextRetryDelay).toBe('1 second');
      expect(await attemptRestart(store, 'task_x:run-1#8', 2, newRelease)).toEqual({ cause: 'deploy' });
    } finally { await store.close(); }
  });
});

describe('deploy drain controller', () => {
  const dirs: string[] = [];
  const drains: DeployDrain[] = [];
  // A drain holds drain.lock until its process exits (end() → hooks.exit); here
  // exit is a stub, so each test's drains let go as that exit would, before
  // their home is removed.
  afterEach(() => {
    for (const drain of drains.splice(0)) { drain.stop(); (drain as unknown as { lock?: () => void }).lock?.(); }
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  function setup(overrides: Partial<DrainHooks> = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-drain-home-'));
    const control = path.join(home, 'control');
    dirs.push(home);
    const calls: string[] = [];
    let finish!: () => void;
    const workerDone = new Promise<void>((resolve) => { finish = resolve; });
    const hooks: DrainHooks = {
      stopBackground: async () => { calls.push('stopBackground'); },
      drainWorker: async () => { calls.push('drainWorker'); return { inFlight: 3 }; },
      endWorkerDrain: () => { calls.push('endWorkerDrain'); finish(); },
      workerDone: () => workerDone,
      releaseLocks: () => { calls.push('releaseLocks'); },
      handOff: () => { calls.push('handOff'); },
      exit: async (reason) => { calls.push(`exit:${reason}`); },
      log: () => undefined,
      ...overrides,
    };
    const drain = new DeployDrain(control, home, hooks, { pollMs: 20, requestOwners: [process.getuid!()] });
    drains.push(drain);
    drain.start();
    const state = () => JSON.parse(fs.readFileSync(path.join(control, 'state.json'), 'utf8'));
    return { home, control, calls, drain, state, finish };
  }
  const linux = process.platform === 'linux' ? it : it.skip;

  linux('drains on request, says so, hands off, and exits when its worker is done', async () => {
    const { control, calls, drain, state, finish } = setup();
    expect(state().phase).toBe('serving');
    fs.writeFileSync(path.join(control, 'drain'), JSON.stringify({ minutes: 30 }));
    await expect.poll(() => state().phase).toBe('draining');
    // Background first, then polling; the locks only once polling has stopped.
    expect(calls).toEqual(['stopBackground', 'drainWorker', 'releaseLocks']);
    expect(state()).toMatchObject({ inFlight: 3 });
    expect(state().deadlineAt - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(drain.draining()).toBe(true);
    fs.writeFileSync(path.join(control, 'handoff'), '');
    await expect.poll(() => state().phase).toBe('handed-off');
    finish();
    await expect.poll(() => calls.at(-1)).toBe('exit:drain-done');
    drain.stop();
  });

  linux('keeps serving people after its last turn ends, until the new release takes them', async () => {
    const { control, calls, drain, state, finish } = setup();
    fs.writeFileSync(path.join(control, 'drain'), JSON.stringify({ minutes: 30 }));
    await expect.poll(() => state().phase).toBe('draining');
    finish();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls.some((call) => call.startsWith('exit'))).toBe(false);
    drain.handOff();
    await expect.poll(() => calls.at(-1)).toBe('exit:drain-done');
  });

  linux('ends at its deadline: what still runs stops, then it exits', async () => {
    const { control, calls, drain, state } = setup();
    fs.writeFileSync(path.join(control, 'drain'), JSON.stringify({ minutes: 30 }));
    await expect.poll(() => state().phase).toBe('draining');
    await drain.end('deadline');
    expect(calls.slice(-2)).toEqual(['endWorkerDrain', 'exit:drain-deadline']);
  });

  linux('refuses while another app of the data home drains, and keeps serving', async () => {
    const { home, control, calls, drain, state } = setup();
    fs.mkdirSync(path.join(home, 'state', 'instances'), { recursive: true });
    const other = await acquireFileLock(path.join(home, 'state', 'instances', 'drain.lock'), { waitMs: 0 });
    try {
      fs.writeFileSync(path.join(control, 'drain'), JSON.stringify({ minutes: 30 }));
      await expect.poll(() => state().phase).toBe('refused');
      // Final: the request is consumed, so later polls do not try again.
      expect(fs.existsSync(path.join(control, 'drain'))).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(state().phase).toBe('refused');
      expect(calls).toEqual([]);
      expect(drain.draining()).toBe(false);
    } finally { other?.(); drain.stop(); }
  });

  linux('a drain that fails ends like a stop', async () => {
    const { control, calls, state } = setup({ drainWorker: async () => { throw new Error('worker gone'); } });
    fs.writeFileSync(path.join(control, 'drain'), JSON.stringify({ minutes: 30 }));
    await expect.poll(() => calls.at(-1)).toBe('exit:drain-failed');
    expect(state().phase).toBe('ending');
  });

  describe('its every step is bounded, so a stop always exits inside the container\'s grace', () => {
    afterEach(() => { vi.useRealTimers(); });
    const hangs = () => new Promise<never>(() => undefined);

    linux('a start that hangs fails within its budget, before deploy/karmax stops waiting', async () => {
      const { calls, drain, state } = setup({ stopBackground: async () => { calls.push('stopBackground'); return hangs(); } });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      void drain.drain(30);
      // Its lock is real I/O (setImmediate is not faked).
      while (!calls.length) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(START_BUDGET_MS - 1);
      expect(calls.some((call) => call.startsWith('exit'))).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toEqual(['stopBackground', 'exit:drain-failed']);
      expect(state().phase).toBe('ending');
      drain.stop();
    });

    linux('a stop while it starts exits at once: no wait for a worker that never drained', async () => {
      const { calls, drain } = setup({ stopBackground: async () => { calls.push('stopBackground'); return hangs(); } });
      void drain.drain(30);
      await expect.poll(() => calls).toEqual(['stopBackground']);
      const stopped = Date.now();
      await drain.end('SIGTERM');
      expect(Date.now() - stopped).toBeLessThan(1_000);
      expect(calls).toEqual(['stopBackground', 'exit:drain-SIGTERM']);
    });

    linux('a stop while it drains waits for its worker at most END_WAIT_MS', async () => {
      const { calls, drain } = setup({ endWorkerDrain: () => { calls.push('endWorkerDrain'); } });
      await drain.drain(30);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      void drain.end('SIGTERM');
      await vi.advanceTimersByTimeAsync(END_WAIT_MS - 1);
      expect(calls.at(-1)).toBe('endWorkerDrain');
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.at(-1)).toBe('exit:drain-SIGTERM');
      drain.stop();
    });

    it('adds up to less than the stop grace period, and to a start inside the script\'s wait', () => {
      for (const file of ['deploy/compose.hosted.yml', 'deploy/compose.turnkey.yml']) {
        const app = fs.readFileSync(file, 'utf8').split(/^  (?=\S)/m).find((service) => service.startsWith('app:'))!;
        const grace = Number(/stop_grace_period: (\d+)s/.exec(app)?.[1]) * 1_000;
        // The drain's end, then shutdown's backstop, with 10 s to spare.
        expect(END_WAIT_MS + SHUTDOWN_BACKSTOP_MS + 10_000, file).toBeLessThanOrEqual(grace);
      }
      // The worker process is dead before the gateway stops waiting for it.
      expect(DRAIN_END_WAIT_MS + STOP_DEADLINE_MS).toBeLessThan(END_WAIT_MS);
      // deploy/karmax waits 30 s for the drain's answer.
      const wait = Number(/\[ "\$waited" -gt (\d+) \]/.exec(fs.readFileSync('deploy/karmax', 'utf8'))?.[1]) * 1_000;
      expect(START_BUDGET_MS + 2_000).toBeLessThan(wait);
    });
  });

  linux('ignores a request someone other than the operator wrote', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-drain-home-'));
    dirs.push(home);
    const calls: string[] = [];
    const drain = new DeployDrain(path.join(home, 'control'), home, {
      stopBackground: async () => { calls.push('stopBackground'); }, drainWorker: async () => ({ inFlight: 0 }),
      endWorkerDrain: () => undefined, workerDone: () => new Promise(() => undefined), releaseLocks: () => undefined,
      handOff: () => undefined, exit: async () => undefined, log: () => undefined,
    }, { pollMs: 20 }); // root only
    drains.push(drain);
    drain.start();
    fs.writeFileSync(path.join(home, 'control', 'drain'), JSON.stringify({ minutes: 30 }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toEqual(process.getuid!() === 0 ? ['stopBackground'] : []);
    drain.stop();
  });
});
