import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootHarness, Harness } from './helpers/harness.js';
import { git } from '../src/world/git.js';
import type { TaskRecord } from '../src/domain/types.js';

// A decision about an attempt applies to THAT attempt (SPEC §13.1). xatra #17
// (2026-12-23): removing the Reviewer on attempt 2's Parameters, so that it would
// land by itself, landed attempt 1 instead — the Review route was shared by every
// attempt, so attempt 1, parked in Review, auto-confirmed. These run each way a
// Review is decided on a task with two attempts, through the real workflow.

describe('attempts: each decision lands the attempt it is about (SPEC §13.1)', () => {
  let h: Harness;
  let base: string;
  let token: string;
  let script: string;
  const auth = () => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
  const view = (id: string) => h.client.workflow.getHandle(id).query('view') as Promise<any>;
  const place = async (id: string) => {
    const current = await view(id);
    return `${current.stage}/${current.waitingFor?.audience?.join(',') ?? current.status}`;
  };
  const stage = async (id: string) => (await view(id)).stage;

  beforeAll(async () => {
    // Each attempt's agent Reviewer is told which attempt it reviews; attempt 1's rejects, attempt 2's confirms.
    script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'attempt-decisions-')), 'script.json');
    fs.writeFileSync(script, JSON.stringify([
      { role: 'confirm', match: 'reviewing attempt 1 \\(', directives: '@confirm reject :: not this one' },
      { role: 'confirm', match: 'reviewing attempt 2 \\(', directives: '@confirm confirm' },
    ]));
    process.env.KARMAX_MOCK_SCRIPT = script;
    h = await bootHarness('mock');
    base = (await h.startGateway()).url;
    token = ((await (await fetch(`${base}/api/session`)).json()) as { token: string }).token;
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_MOCK_SCRIPT;
    await h?.stop();
  });

  /** A software-dev task with two attempts, both run to Review. */
  async function twoAttempts(name: string, params: Record<string, unknown> = {}) {
    const repo = await h.makeRepo(name);
    const project = (await h.store.createProject(name, { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false }));
    const created = await fetch(`${base}/api/projects/${project.id}/tasks`, { method: 'POST', headers: auth(), body: JSON.stringify({
      workflow: 'software-dev', prompt: `@write ${name}.txt :: hi\n@review ok`, attempts: 2, params,
    }) });
    expect(created.status).toBe(200);
    const task = (await created.json()) as TaskRecord;
    const attempts = (await h.store.attemptGroup(task.id))!.attempts
      .slice().sort((a, b) => (a.attemptNumber ?? 1) - (b.attemptNumber ?? 1)) as TaskRecord[];
    expect(attempts.map((attempt) => attempt.attemptNumber ?? 1)).toEqual([1, 2]);
    return { repo, project, task, first: attempts[0]!, second: attempts[1]! };
  }

  it('removing the Reviewer on attempt 2 lands attempt 2, and attempt 1 keeps waiting on its own route', async () => {
    const { repo, project, task, first, second } = await twoAttempts('route');
    for (const attempt of [first, second])
      await expect.poll(() => place(attempt.id), { timeout: 30_000 }).toBe('review/@creator');

    // The owner's edit, as Parameters sends it from /tasks/N/parameters?attempt=2: by number and attempt.
    const edited = await fetch(`${base}/api/tasks/${task.num}/params?projectId=${project.id}&attempt=2`, {
      method: 'PATCH', headers: auth(), body: JSON.stringify({ params: { confirm: { layers: [] } } }),
    });
    expect(edited.status).toBe(200);

    await expect.poll(() => stage(second.id), { timeout: 30_000 }).toBe('done');
    expect((await git(repo, ['show', 'main:route.txt'])).stdout).toContain('hi');
    const group = (await h.store.attemptGroup(task.id))!;
    expect(group.committedAttemptId).toBe(second.id);
    // Attempt 1 was not touched: still in Review, waiting on its person, with its own route.
    expect(await place(first.id)).toBe('review/@creator');
    expect((await h.store.attemptConfirmer(first.id, 'confirm'))).not.toEqual({ layers: [] });
    expect((await h.store.attemptConfirmer(second.id, 'confirm'))).toEqual({ layers: [] });
    await h.client.workflow.getHandle(first.id).signal('cancel');
  });

  it('a Confirm naming the task by number does not guess between attempts in Review', async () => {
    const { project, task, first, second } = await twoAttempts('number');
    for (const attempt of [first, second])
      await expect.poll(() => place(attempt.id), { timeout: 30_000 }).toBe('review/@creator');
    const confirm = (query: string) => fetch(`${base}/api/tasks/${task.num}/signal?projectId=${project.id}${query}`, {
      method: 'POST', headers: auth(), body: JSON.stringify({ signal: 'confirm', otherAttempts: 'keep' }),
    });

    // Two attempts in Review: nothing is sent, and both are named.
    const unnamed = await confirm('');
    expect(unnamed.status).toBe(409);
    const refusal = ((await unnamed.json()) as { error: string }).error;
    expect(refusal).toContain(first.id);
    expect(refusal).toContain(second.id);
    // An agent's signal_task by reference (read in its own task's project) is refused the same way.
    const agent = (await h.tokens.mint({
      taskId: first.id, profileId: 'do', principal: `user:${(task.createdBy as { userId?: string } | undefined)?.userId ?? 'local'}`,
      ceiling: ['read-task', 'signal-task', 'review:approve'], grantorCaps: ['read-task', 'signal-task', 'review:approve'],
    })).token;
    await expect(h.api.signalTask(agent, `${task.num}`, 'confirm')).rejects.toThrow(/2 attempts in Review/);
    expect(await place(first.id)).toBe('review/@creator');
    expect(await place(second.id)).toBe('review/@creator');

    // The attempt named lands, and only it.
    expect((await confirm('&attempt=2')).status).toBe(200);
    await expect.poll(() => stage(second.id), { timeout: 30_000 }).toBe('done');
    expect(await place(first.id)).toBe('review/@creator');
    expect((await h.store.attemptGroup(task.id))!.committedAttemptId).toBe(second.id);

    // With one attempt left in Review, the number means that one, though attempt 2 is now principal.
    expect((await h.store.attemptGroup(task.id))!.principalAttemptId).toBe(second.id);
    expect((await confirm('')).status).toBe(200);
    await expect.poll(() => stage(first.id), { timeout: 30_000 }).not.toBe('review');
  });

  it('each agent Reviewer decides only the attempt it reviewed', async () => {
    const { repo, task, first, second } = await twoAttempts('reviewer', { confirm: { layers: [{ kind: 'agent', provider: 'mock' }] } });
    // Attempt 1's Reviewer rejects it; attempt 2's confirms it. Neither verdict reaches the other attempt.
    await expect.poll(() => stage(first.id), { timeout: 60_000 }).toBe('cancelled');
    await expect.poll(() => stage(second.id), { timeout: 60_000 }).toBe('done');
    expect((await git(repo, ['show', 'main:reviewer.txt'])).stdout).toContain('hi');
    expect((await h.store.attemptGroup(task.id))!.committedAttemptId).toBe(second.id);
  });
});
