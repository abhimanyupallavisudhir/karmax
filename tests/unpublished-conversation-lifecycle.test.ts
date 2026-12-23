import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootHarness, Harness } from './helpers/harness.js';
import { queryLiveView } from '../src/platform/live-view.js';

// tavya-error afc5c00300b75c52 (2026-12-23), on real Temporal, store and API
// with the mock agent: a parent passed its sub-task's credential request on to
// a person with escalate, minutes after it had messaged that sub-task. The
// sub-task's agent was mid-turn, so the message was in the run's conversation
// and no publication held it: the run's live view named no stored
// conversation, the platform waited for one until its 3 s bound, and every
// lifecycle move of the task (escalate, escalate_to_human, request_permission,
// a stage move) failed with "the live workflow stage is unavailable (operation
// timed out)" until the turn ended, in production 13 minutes and more.

describe('a task whose conversation changed mid-turn', () => {
  let h: Harness;
  beforeAll(async () => { h = await bootHarness('mock'); }, 60_000);
  afterAll(async () => { await h?.stop(); });

  it('is escalated at once, with the message it has not published yet', async () => {
    const repo = await h.makeRepo('unpublished-conversation');
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], undefined, undefined, 'org_personal')).token;
    const project = await h.store.createProject('Unpublished conversation', { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await h.api.createTask(token, { projectId: project.id, workflow: 'software-dev',
      prompt: '@sleep 120000', params: { confirm: { layers: [] } } });
    const handle = () => h.client.workflow.getHandle(task.id);
    const live = () => queryLiveView(handle());
    await expect.poll(async () => {
      const view = await live().catch(() => undefined);
      return view?.agentTurn?.state === 'running' && !!view.conversationRef;
    }, { timeout: 60_000, interval: 100 }).toBe(true);

    // A message reaches the run while its agent works: nothing publishes it.
    const said = { id: 'mid-turn', role: 'user' as const, ts: Date.now(), text: 'The key is on its way.' };
    await handle().signal('followUp', said);
    await expect.poll(async () => (await live()).conversationRef, { timeout: 10_000, interval: 100 }).toBeUndefined();
    expect((await h.store.taskSnapshotAsync(task.id))!.messages.map((m) => m.id)).not.toContain('mid-turn');

    // A live read of the task still has its exact conversation…
    const read = (await h.api.getTaskView(token, task.id, { live: true }))!;
    expect(read.messages.at(-1)).toMatchObject({ id: 'mid-turn', text: said.text });

    // …and a lifecycle move does not wait for the turn to end.
    const question = 'May I use the R2 key?';
    const started = Date.now();
    const held = await h.api.escalateToHuman(token, { taskId: task.id, audience: ['user:a'], message: question });
    expect(Date.now() - started).toBeLessThan(60_000);
    expect(held.waitingFor).toMatchObject({ kind: 'human', audience: ['user:a'], detail: question });
    // The run that holds it for the person carries the message.
    await expect.poll(async () => {
      const view = await live().catch(() => undefined);
      return view?.waitingFor?.kind === 'human' && view.conversationRef
        ? (await h.store.conversationSnapshot(task.id, view.conversationRef))?.messages.map((m) => m.id) : undefined;
    }, { timeout: 60_000, interval: 100 }).toContain('mid-turn');
    await handle().signal('cancel').catch(() => undefined);
  }, 180_000);
});
