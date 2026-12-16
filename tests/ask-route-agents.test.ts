import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { bootPipelineHarness, pipelineGates, stopPipelineHarness, input, view } from './helpers/pipeline-harness.js';

/**
 * #1391 (2026-12-11): a task the CEO's agent created asked its agent Responder
 * (a fork of the CEO). The Responder asked a question of its own, which went to
 * the PERSON behind "@creator" — the owner — instead of the CEO's agent above
 * it; and two answers then sent to the task's main agent woke nothing for 46 h,
 * because the Responder's own pause held the stage and listened only for
 * messages to itself.
 *
 * - A question that names no one, on a task an agent created, goes to that
 *   agent (software-dev-ask-creator-agent-v1) — the Responder's own included.
 * - A message to an agent waiting for its answer wakes it, whoever's pause
 *   holds the stage (software-dev-asker-wakes-v1): a Responder's or a Reviewer's.
 */
describe('questions go to the agent above the task, and an answer wakes the asker (real Temporal + git, mock agent)', () => {
  let h: Harness;
  const gates = pipelineGates();
  let script: string;
  beforeAll(async () => {
    h = await bootPipelineHarness(gates);
    // The Responder asks its own question when asked "Staging server?", and
    // answers once it is told "Both".
    script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ask-route-')), 'script.json');
    fs.writeFileSync(script, JSON.stringify([
      // Only until it was told: a turn's text may also carry what came before.
      { role: 'responder', match: '^(?![\\s\\S]*Both\\.)[\\s\\S]*Staging server\\?$', directives: '@pause :: input -- Which staging server should it be, CEO?' },
      { role: 'responder', match: ': Both\\.$', directives: '@say Use both.' },
      // The main agent, answered on the region by a Responder that reports what it heard, asks the next question.
      { match: 'heard last: [\\s\\S]*Which region\\?', directives: '@pause :: input -- Which size?' },
    ]));
    process.env.KARMAX_MOCK_SCRIPT = script;
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_MOCK_SCRIPT;
    await stopPipelineHarness(h, gates);
  });

  async function tasks(name: string) {
    const repo = await h.makeRepo(name);
    const project = await h.store.createProject(name, { repos: [repo], defaultBase: 'main', defaultTarget: 'main' });
    const creator = await h.store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } });
    const created = await h.store.createTask({ projectId: project.id, title: 'Staging cost', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' }, createdBy: { kind: 'task-agent', taskId: creator.id, role: 'do' } });
    return { repo, project, creator, created };
  }
  type Tasks = Awaited<ReturnType<typeof tasks>>;
  // The creator works (a co-ordinator waiting on a timer): a message reaches its agent.
  const startCreator = (t: Tasks) => h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.creator.id, args: [{
    ...input({ taskId: t.creator.id, projectId: t.project.id, repo: t.repo, title: 'CEO', prompt: 'Coordinate.\n@pause 30' }), waitMinuteMs: 60_000,
  }] });
  const startCreated = (t: Tasks, prompt: string, extra: Record<string, unknown> = {}) =>
    h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.created.id, args: [{
      ...input({ taskId: t.created.id, projectId: t.project.id, repo: t.repo, title: 'Staging cost', prompt, waitMinuteMs: 1000 }),
      confirm: { layers: [] },
      ...extra,
    }] });
  const fromTask = (v: any, taskId: string) => v.messages.filter((m: any) => m.author === `task:${taskId}`);
  const said = (v: any, key: string) => v.messages.filter((m: any) => m.role === 'agent' && (m.author ?? 'do') === key);
  const humanWaits = async (taskId: string) => (await h.store.eventsOfType(taskId, 'view.updated')).filter((e: any) => e.payload?.waitingFor === 'human');
  const mentions = async (taskId: string) => h.store.eventsOfType(taskId, 'task.mentioned');
  const agentResponder = { responder: { kind: 'agent', provider: 'mock' } };

  it("the Responder's own question goes to the agent that created the task, never the person; its answer goes back through the Responder", async () => {
    const t = await tasks('responder-asks-creator');
    const creator = await startCreator(t);
    await expect.poll(async () => (await h.store.getTask(t.creator.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const created = await startCreated(t, 'Measure.\n@pause :: input -- Staging server?', agentResponder);
    try {
      // The main agent asked its Responder; the Responder asked the CEO's agent.
      await expect.poll(async () => (await view(created)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'parent', reviewerTask: t.creator.id, participant: 'responder' });
      const ask = await expect.poll(async () => fromTask(await view(creator), t.created.id).length, { timeout: 10_000 }).toBe(1)
        .then(async () => fromTask(await view(creator), t.created.id)[0]);
      expect(ask.to).toEqual(['agent:do']);
      expect(ask.text).toContain('Which staging server should it be, CEO?');
      expect(ask.text).toContain(`message_agent (task_id: "${t.created.id}", role: "responder")`);
      expect(ask.text).toContain(`escalate with task_id: "${t.created.id}"`);
      // Nobody was asked as a person.
      expect(await humanWaits(t.created.id)).toEqual([]);
      expect((await mentions(t.created.id)).filter((e: any) => (e.payload?.recipients ?? []).includes('@creator'))).toEqual([]);

      // The CEO answers the Responder (message_agent with role "responder"): the
      // Responder answers the main agent, which carries on.
      await created.signal('followUp', { id: 'u-ceo', role: 'user', author: `task:${t.creator.id}`, authorLabel: 'Task #2', ts: Date.now(), text: 'Both.' }, 'responder');
      await expect.poll(async () => said(await view(created), 'responder').some((m: any) => m.text.includes('Use both.')), { timeout: 30_000 }).toBe(true);
      await expect.poll(async () => (await view(created)).waitingFor?.kind, { timeout: 30_000 }).not.toBe('parent');
      const v = await view(created);
      expect(said(v, 'responder').find((m: any) => m.text.includes('Use both.')).to).toEqual(['agent:do']);
      expect(await humanWaits(t.created.id)).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it("a message to the main agent while its Responder waits on its own question wakes the main agent at once (the 46 h of #1391)", async () => {
    const t = await tasks('asker-wakes');
    const creator = await startCreator(t);
    await expect.poll(async () => (await h.store.getTask(t.creator.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const created = await startCreated(t, 'Measure.\n@pause :: input -- Staging server?', agentResponder);
    try {
      await expect.poll(async () => (await view(created)).waitingFor?.participant, { timeout: 30_000 }).toBe('responder');
      const mainTurns = said(await view(created), 'do').length;
      // The CEO answers the main agent directly (message_agent without a role), as on 12-12 00:26.
      await created.signal('followUp', { id: 'u-direct', role: 'user', author: `task:${t.creator.id}`, authorLabel: 'Task #2', ts: Date.now(),
        text: 'DECISION: Both.\n@say Going with both.' });
      await expect.poll(async () => said(await view(created), 'do').length, { timeout: 30_000 }).toBeGreaterThan(mainTurns);
      const v = await view(created);
      expect(said(v, 'do').at(-1).text).toContain('Going with both.');
      // The Responder's own question is moot: it no longer asks anyone.
      const question = said(v, 'responder').find((m: any) => m.text === 'Which staging server should it be, CEO?');
      expect(question?.asks).toBeUndefined();
      expect(await humanWaits(t.created.id)).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it("the main agent's own question on an agent-created task goes to that agent, whose answer wakes it", async () => {
    const t = await tasks('main-asks-creator');
    const creator = await startCreator(t);
    await expect.poll(async () => (await h.store.getTask(t.creator.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    // No Responder configured: the default route is "the creator".
    const created = await startCreated(t, 'Measure.\n@pause :: input -- Which region?');
    try {
      await expect.poll(async () => (await view(created)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'parent', reviewerTask: t.creator.id });
      await expect.poll(async () => fromTask(await view(creator), t.created.id).length, { timeout: 10_000 }).toBe(1);
      const [ask] = fromTask(await view(creator), t.created.id);
      expect(ask.text).toContain('Which region?');
      expect(ask.text).toContain(`message_agent (task_id: "${t.created.id}")`);
      expect(ask.text).not.toContain('role: "');
      const mainTurns = said(await view(created), 'do').length;
      await created.signal('followUp', { id: 'u-region', role: 'user', author: `task:${t.creator.id}`, authorLabel: 'Task #2', ts: Date.now(),
        text: 'nbg1.\n@say Using nbg1.' });
      await expect.poll(async () => said(await view(created), 'do').length, { timeout: 30_000 }).toBeGreaterThan(mainTurns);
      expect(said(await view(created), 'do').at(-1).text).toContain('Using nbg1.');
      expect(await humanWaits(t.created.id)).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it('a creator that stops working before it answers hands the question to people', async () => {
    const t = await tasks('creator-stops');
    const creator = await startCreator(t);
    await expect.poll(async () => (await h.store.getTask(t.creator.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const created = await startCreated(t, 'Measure.\n@pause :: input -- Staging server?', { ...agentResponder, liveReviewCheckMs: 1_000 });
    try {
      await expect.poll(async () => (await view(created)).waitingFor?.reviewerTask, { timeout: 30_000 }).toBe(t.creator.id);
      await creator.signal('cancel');
      await expect.poll(async () => (await h.store.getTask(t.creator.id))?.lastView?.status, { timeout: 30_000 }).toBe('cancelled');
      await expect.poll(async () => (await view(created)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'human', audience: ['@creator'], participant: 'responder', detail: 'Which staging server should it be, CEO?' });
      const v = await view(created);
      expect(v.waitingFor.reviewerTask).toBeUndefined();
      expect(v.messages.some((m: any) => m.role === 'system' && m.text.includes('stopped working before it answered'))).toBe(true);
      // The people asked are told, as for any question put to them.
      await expect.poll(async () => (await mentions(t.created.id)).some((e: any) => e.payload?.by === 'agent:responder'), { timeout: 10_000 }).toBe(true);
    } finally {
      await created.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it('a creator that no longer works is not asked: the question goes to people, as before', async () => {
    // The creating task exists but is not running: nothing would read a message there.
    const t = await tasks('creator-gone');
    const created = await startCreated(t, 'Measure.\n@pause :: input -- Which region?');
    try {
      await expect.poll(async () => (await view(created)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'human', audience: ['@creator'] });
    } finally {
      await created.signal('cancel').catch(() => undefined);
    }
  }, 90_000);

  it("a message to the main agent while a Reviewer waits on its tests sends the work back at once, as at any Review step", async () => {
    const repo = await h.makeRepo('reviewer-sent-back');
    const taskId = `task_${Math.random().toString(36).slice(2, 12)}`;
    const handle = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: taskId, args: [{
      ...input({ taskId, repo, title: 'ReviewerSentBack', waitMinuteMs: 1000,
        prompt: 'Do.\n@write a.txt :: one\n@run git add -A && git commit -q -m work\n@say Ready.\\n@namedjob tests :: sleep 120\\n@pause 100 :: last' }),
      confirm: { layers: [{ kind: 'agent', provider: 'mock' }] },
    }] });
    try {
      await expect.poll(async () => (await view(handle)).waitingFor?.participant, { timeout: 30_000 }).toBe('confirm');
      const mainTurns = said(await view(handle), 'do').length;
      await handle.signal('followUp', { id: 'u-back', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), text: 'Also b.txt.\n@say On it.' });
      // Long before the Reviewer's two-minute test run ends.
      await expect.poll(async () => said(await view(handle), 'do').length, { timeout: 30_000 }).toBeGreaterThan(mainTurns);
      expect(said(await view(handle), 'do').at(-1).text).toContain('On it.');
      expect((await view(handle)).waitingFor?.participant).not.toBe('confirm');
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 120_000);

  it("a Responder forked from the creator's agent is told at the start of every turn whose Responder it is now", async () => {
    const t = await tasks('forked-responder-told');
    // The source looks finished: the fork, not the CEO itself, answers.
    await h.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(JSON.stringify({ stage: 'done', status: 'done' }), t.creator.id);
    const created = await startCreated(t, 'Measure.\n@pause :: input -- Which region?', {
      responder: { kind: 'agent', provider: 'mock', resumeFrom: { taskId: t.creator.id, role: 'do' }, live: true, prompt: '@heardlast' } });
    try {
      await expect.poll(async () => said(await view(created), 'responder').length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
      const [first] = said(await view(created), 'responder');
      expect(first.text).toContain(`You are task #${t.created.num}'s Responder, forked from task #${t.creator.num}'s Agent`);
      expect(first.text).toContain('Answer the question you were asked by your reply');
      expect(first.text).toContain(`Task #${t.creator.num}'s working memory and Status card are not yours to edit here`);
      expect(first.text).toContain('Which region?');
      // Its answer went back to the main agent, which asked nobody else.
      expect(first.to).toEqual(['agent:do']);
      // Asked again (the main agent's next question), its session resumed, it is told again.
      await expect.poll(async () => said(await view(created), 'responder').length, { timeout: 30_000 }).toBe(2);
      const second = said(await view(created), 'responder')[1];
      expect(second.text).toContain(`You are task #${t.created.num}'s Responder`);
      expect(second.text).toContain('Which size?');
      expect(await humanWaits(t.created.id)).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
    }
  }, 120_000);
});
