/**
 * The deploy drain's controller and its activities' signals (wiki
 * planned/deploy-drain), without Temporal: tests/deploy-drain.test.ts runs a
 * drain on a real server.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/common';
import { activityDrain, inWorkerDrain, isDrainFailure, WorkerDrain, DEPLOY_DRAIN_FAILURE } from '../src/temporal/drain-signals.js';
import { DeployDrain, type DrainHooks } from '../src/runtime/deploy-drain.js';
import { acquireFileLock } from '../src/util/file-lock.js';

describe('activity drain signals', () => {
  it('hands over restartable work at once, and drains the rest to the end', () => {
    const drain = new WorkerDrain();
    const [watch, turn, waitingTurn, other] = inWorkerDrain(drain, () =>
      [activityDrain(true), activityDrain(true), activityDrain(true), activityDrain(false)]);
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
  });

  it('belongs to one worker: another worker of the process goes on serving', () => {
    const draining = new WorkerDrain();
    const serving = new WorkerDrain();
    const old = inWorkerDrain(draining, () => activityDrain(false));
    const fresh = inWorkerDrain(serving, () => activityDrain(false));
    draining.end();
    expect(old.signal.aborted).toBe(true);
    expect(fresh.signal.aborted).toBe(false);
    // An activity that starts on a worker already ended stops at once.
    expect(inWorkerDrain(draining, () => activityDrain(false)).signal.aborted).toBe(true);
  });
});

describe('deploy drain controller', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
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

  linux('ignores a request someone other than the operator wrote', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-drain-home-'));
    dirs.push(home);
    const calls: string[] = [];
    const drain = new DeployDrain(path.join(home, 'control'), home, {
      stopBackground: async () => { calls.push('stopBackground'); }, drainWorker: async () => ({ inFlight: 0 }),
      endWorkerDrain: () => undefined, workerDone: () => new Promise(() => undefined), releaseLocks: () => undefined,
      handOff: () => undefined, exit: async () => undefined, log: () => undefined,
    }, { pollMs: 20 }); // root only
    drain.start();
    fs.writeFileSync(path.join(home, 'control', 'drain'), JSON.stringify({ minutes: 30 }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toEqual(process.getuid!() === 0 ? ['stopBackground'] : []);
    drain.stop();
  });
});
