import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ServiceError, WorkflowNotFoundError } from '@temporalio/client';
import { coordinatorCannotAnswerYet, queryCoordinator } from '../src/activities/coordinator-query.js';
import { makeCoordinatorActivities } from '../src/activities/coordinator.js';
import { defaultWorkflowTaskTimeout } from '../src/temporal/client.js';

/** What Temporal answered the deploy's turns (tavya-error 96e3847f19e1b000). */
const grpcError = (code: number, details: string) => Object.assign(new Error(`${code} ${details}`), { code, details, metadata: {} });
const refused = () => new ServiceError('Failed to query Workflow',
  { cause: grpcError(9, 'Unable to query workflow due to Workflow Task in failed state.') });
const timedOut = () => new ServiceError('Failed to query Workflow',
  { cause: grpcError(4, 'query timed out before a worker could process it') });

describe('queryCoordinator', () => {
  it('reads a refused or timed-out query as "not yet", and nothing else', () => {
    expect(coordinatorCannotAnswerYet(refused())).toBe(true);
    expect(coordinatorCannotAnswerYet(timedOut())).toBe(true);
    expect(coordinatorCannotAnswerYet(new WorkflowNotFoundError('gone', 'account-coordinator', undefined))).toBe(false);
    expect(coordinatorCannotAnswerYet(new ServiceError('Failed', { cause: grpcError(3, 'unknown query type') }))).toBe(false);
    expect(coordinatorCannotAnswerYet(new Error('9 FAILED_PRECONDITION'))).toBe(false);
  });

  it('waits until the coordinator answers', async () => {
    let clock = 0;
    const sleep = vi.fn(async (ms: number) => { clock += ms; });
    const query = vi.fn().mockRejectedValueOnce(refused()).mockRejectedValueOnce(timedOut()).mockResolvedValue('answer');
    expect(await queryCoordinator(query, { budgetMs: 10_000, sleep, now: () => clock })).toBe('answer');
    expect(query).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 500]);
  });

  it('gives up with the coordinator\'s own error once its budget is spent', async () => {
    let clock = 0;
    const error = refused();
    const query = vi.fn().mockRejectedValue(error);
    await expect(queryCoordinator(query, { budgetMs: 5_000, sleep: async (ms) => { clock += ms; }, now: () => clock }))
      .rejects.toBe(error);
    expect(clock).toBe(5_000);
  });

  it('never waits on an answer that will not change', async () => {
    const gone = new WorkflowNotFoundError('gone', 'account-coordinator', undefined);
    const sleep = vi.fn(async () => undefined);
    await expect(queryCoordinator(() => Promise.reject(gone), { budgetMs: 10_000, sleep })).rejects.toBe(gone);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('accountPoolSize', () => {
  const activities = (query: () => Promise<unknown>) => makeCoordinatorActivities({
    taskQueue: 'karmax', client: { workflow: { getHandle: () => ({ query }) } } as never });

  it('answers once a coordinator that refused queries recovers, instead of failing the turn', async () => {
    const query = vi.fn().mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused())
      .mockResolvedValue({ accounts: [{ id: 'a' }, { id: 'b' }] });
    expect(await activities(query).accountPoolSize()).toBe(2);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('still reads a missing coordinator as no pool', async () => {
    const query = vi.fn().mockRejectedValue(new WorkflowNotFoundError('gone', 'account-coordinator', undefined));
    expect(await activities(query).accountPoolSize()).toBe(0);
  });
});

describe('the workflow-task timeout', () => {
  it('is every client start\'s default, and a start that names one keeps it', async () => {
    const interceptor = defaultWorkflowTaskTimeout();
    const next = vi.fn(async (input: unknown) => input);
    const seconds = async (options: Record<string, unknown>) =>
      Number(((await interceptor.signalWithStart!({ options } as never, next as never)) as any).options.workflowTaskTimeout.seconds);
    expect(await seconds({ workflowId: 'account-coordinator' })).toBe(60);
    expect(await seconds({ workflowId: 'x', workflowTaskTimeout: { seconds: 10 } })).toBe(10);
    const started = await interceptor.startWithDetails!({ options: { workflowId: 'task' } } as never, next as never) as any;
    expect(Number(started.options.workflowTaskTimeout.seconds)).toBe(60);
    const withUpdate = await interceptor.startUpdateWithStart!({ workflowStartOptions: { workflowId: 'q' } } as never, next as never) as any;
    expect(Number(withUpdate.workflowStartOptions.workflowTaskTimeout.seconds)).toBe(60);
  });

  // A continued run keeps the timeout its chain started with, so every
  // continue-as-new and child start in workflow code names it.
  it('is kept by every continue-as-new and child start in workflow code', () => {
    const roots = ['src/workflows', 'src/coordinators'];
    const files = roots.flatMap((root) => fs.readdirSync(root).filter((f) => f.endsWith('.ts')).map((f) => path.join(root, f)));
    const offenders: string[] = [];
    for (const file of files) {
      if (file.endsWith('continue-as-new.ts')) continue;
      const source = fs.readFileSync(file, 'utf8');
      if (/\b(continueAsNew|makeContinueAsNewFunc)\s*[<(]/.test(source)) offenders.push(`${file}: bare continueAsNew`);
      for (const match of source.matchAll(/\b(startChild|executeChild)\s*(<[^>]*>)?\s*\(/g)) {
        const call = source.slice(match.index, match.index + 600);
        if (!/workflowTaskTimeout/.test(call)) offenders.push(`${file}: ${match[1]} without workflowTaskTimeout`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
