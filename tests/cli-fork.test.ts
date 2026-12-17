import { afterEach, expect, it } from 'vitest';
import { cliFixture } from './helpers/cli-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// `tavya fork`: a new task whose agent remembers another's conversation, whole
// or as it was at one message.
it('forks a task at a message into a draft, and says what it leaves out', async () => {
  const f = await cliFixture(cleanups);
  const task = await f.store.createTask({ projectId: f.project.id, title: 'Source', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
  await f.store.numberTask(task.id);
  const ref = `${f.project.id}#${(await f.store.getTask(task.id))?.num}`;
  const T = Date.now() - 60_000;
  await f.store.saveView(task.id, { taskId: task.id, title: 'Source', workflow: 'software-dev', stage: 'do', status: 'waiting',
    actions: [], state: {}, messages: [
      { id: 'm0', role: 'user', text: 'Start.', ts: T }, { id: 'a1', role: 'agent', text: 'Started.', ts: T + 1 },
      { id: 'u2', role: 'user', text: 'One.', ts: T + 2 }, { id: 'u3', role: 'user', text: 'Two.', ts: T + 3 },
      { id: 'a4', role: 'agent', text: 'Both.', ts: T + 4 }] } as any);
  const forked = await f.tavya(f.laptop, ['fork', ref, '--at', 'u3', '--draft']);
  expect(forked.code, forked.stderr).toBe(0);
  expect(forked.stdout).toMatch(/^Saved draft .*\(task_\S+\)\nIt starts after message a1: u2 left out, read in the same turn\.\n/);
  const id = forked.stdout.match(/\((task_\S+)\)/)![1]!;
  expect((await f.store.getTask(id))!.params).toMatchObject({ prompt: 'Two.', draft: true,
    'agent:do': { resumeFrom: { taskId: task.id, role: 'do', at: 'u3' } } });
  const json = JSON.parse((await f.tavya(f.laptop, ['fork', ref, '--at', 'a1', '--draft', '--prompt', 'Go on.', '--json'])).stdout);
  expect(json).toMatchObject({ params: { prompt: 'Go on.' }, fork: { after: 'a1' } });

  // --attempt: another attempt of the task instead, starting from that message.
  const attempt = await f.tavya(f.laptop, ['fork', ref, '--at', 'a1', '--attempt', '--draft']);
  expect(attempt.code, attempt.stderr).toBe(0);
  expect(attempt.stdout).toMatch(/^Saved draft #\d+ attempt 2 \(task_\S+\)/);
  const second = (await f.store.getTask(attempt.stdout.match(/\((task_\S+)\)/)![1]!))!;
  expect(second).toMatchObject({ intentId: task.intentId, attemptNumber: 2, title: 'Source',
    params: { draft: true, prompt: '', 'agent:do': { resumeFrom: { taskId: task.id, role: 'do', at: 'a1' } } } });

  // A whole fork names no agent: it runs on the one it forks (#1339).
  await f.store.kvSet(`session:${task.id}:do`, 'ses_source');
  await f.store.kvSet(`sessionmeta:${task.id}:do`, JSON.stringify({ provider: 'opencode', model: 'openrouter/google/gemini-4-neon', effort: 'xhigh' }));
  const whole = await f.tavya(f.laptop, ['fork', ref, '--draft']);
  expect(whole.code, whole.stderr).toBe(0);
  expect((await f.store.getTask(whole.stdout.match(/\((task_\S+)\)/)![1]!))!.params['agent:do']).toEqual({
    provider: 'opencode', model: 'openrouter/google/gemini-4-neon', effort: 'xhigh', resumeFrom: { taskId: task.id, role: 'do' } });

  // Nothing to say and not a draft: it starts no agent.
  const bare = await f.tavya(f.laptop, ['fork', ref]);
  expect(bare.code).not.toBe(0);
  expect(bare.stderr).toContain('--prompt');
  expect((await f.tavya(f.laptop, ['fork', ref, '--at', 'gone', '--draft'])).stderr).toContain('no message gone');
});
