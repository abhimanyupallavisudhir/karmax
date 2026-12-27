import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Harness } from './helpers/harness.js';
import type { TaskRecord } from '../src/domain/types.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { bootPipelineHarness, pipelineGates, stopPipelineHarness, input, view } from './helpers/pipeline-harness.js';

/**
 * #1610 (2026-12-19): the CEO's agent created #1600, whose agent created
 * #1607, whose agent created #1610. #1610's question ("Raise the 32-mirror
 * limit?") named no one; "the creator" looked one task up, found #1607 ended,
 * and asked the owner — who saw it 8 h later — while the CEO's agent worked.
 *
 * Since software-dev-ask-creator-chain-v1 a question on the default route goes
 * to the nearest agent still working up the chain of tasks that created the
 * task; if that agent stops before it answers, to the next one above that
 * works; people only when none does.
 */
describe('questions go up the creator chain to the nearest working agent (real Temporal + git, mock agent)', () => {
  let h: Harness;
  const gates = pipelineGates();
  beforeAll(async () => { h = await bootPipelineHarness(gates); }, 60_000);
  afterAll(async () => { await stopPipelineHarness(h, gates); });

  /** A → B → C: A a person's task (the CEO), B the task A's agent made, C the task B's agent made. */
  async function chain(name: string) {
    const repo = await h.makeRepo(name);
    const project = await h.store.createProject(name, { repos: [repo], defaultBase: 'main', defaultTarget: 'main' });
    const make = (title: string, createdBy?: TaskRecord['createdBy']) => h.store.createTask({ projectId: project.id, title,
      workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' }, ...(createdBy ? { createdBy } : {}) });
    // A person's task (as the installation's own user here).
    const a = await make('CEO');
    const b = await make('Mirror cache', { kind: 'task-agent', taskId: a.id, role: 'do' });
    const c = await make('Measure the cache', { kind: 'task-agent', taskId: b.id, role: 'do' });
    return { repo, project, a, b, c };
  }
  type Chain = Awaited<ReturnType<typeof chain>>;
  // A working agent: a task waiting on its own timer, so a message reaches it.
  const startWorking = async (t: Chain, task: TaskRecord) => {
    const handle = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: task.id, args: [{
      ...input({ taskId: task.id, projectId: t.project.id, repo: t.repo, title: task.title, prompt: 'Coordinate.\n@pause 30' }), waitMinuteMs: 60_000,
    }] });
    await expect.poll(async () => (await h.store.getTask(task.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    return handle;
  };
  const startAsking = (t: Chain) => h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.c.id, args: [{
    ...input({ taskId: t.c.id, projectId: t.project.id, repo: t.repo, title: t.c.title, prompt: 'Measure.\n@pause :: input -- Raise the 32-mirror limit?', waitMinuteMs: 1000 }),
    confirm: { layers: [] }, liveReviewCheckMs: 1_000,
  }] });
  const fromC = (v: any, t: Chain) => v.messages.filter((m: any) => m.author === `task:${t.c.id}`);
  const humanWaits = async (taskId: string) => (await h.store.eventsOfType(taskId, 'view.updated')).filter((e: any) => e.payload?.waitingFor === 'human');
  const said = (v: any) => v.messages.filter((m: any) => m.role === 'agent' && (m.author ?? 'do') === 'do');

  it('B ended, A working: A is asked, told which ended task lies between, and its answer wakes C; no person is', async () => {
    const t = await chain('chain-b-ended');
    const a = await startWorking(t, t.a);
    const c = await startAsking(t);
    try {
      await expect.poll(async () => (await view(c)).waitingFor, { timeout: 30_000 }).toMatchObject({ kind: 'parent', reviewerTask: t.a.id });
      await expect.poll(async () => fromC(await view(a), t).length, { timeout: 10_000 }).toBe(1);
      const [ask] = fromC(await view(a), t);
      expect(ask.to).toEqual(['agent:do']);
      expect(ask.text).toContain('Raise the 32-mirror limit?');
      expect(ask.text).toContain(`made by Task #${t.b.num}, which you made`);
      expect(ask.text).toContain('nearest agent above it still working');
      expect(ask.text).toContain(`message_agent (task_id: "${t.c.id}")`);
      const turns = said(await view(c)).length;
      await c.signal('followUp', { id: 'u-ceo', role: 'user', author: `task:${t.a.id}`, authorLabel: `Task #${t.a.num}`, ts: Date.now(),
        text: 'Yes, 64.\n@say Raising it to 64.' });
      await expect.poll(async () => said(await view(c)).length, { timeout: 30_000 }).toBeGreaterThan(turns);
      expect(said(await view(c)).at(-1).text).toContain('Raising it to 64.');
      expect(await humanWaits(t.c.id)).toEqual([]);
    } finally {
      await c.signal('cancel').catch(() => undefined);
      await a.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it('B and A ended: nobody above works, so people are asked', async () => {
    const t = await chain('chain-all-ended');
    const c = await startAsking(t);
    try {
      await expect.poll(async () => (await view(c)).waitingFor, { timeout: 30_000 }).toMatchObject({ kind: 'human', audience: ['@creator'] });
    } finally {
      await c.signal('cancel').catch(() => undefined);
    }
  }, 90_000);

  it('the agent asked stops before it answers: the next one above that works, then people — only upward', async () => {
    const t = await chain('chain-moves-up');
    const a = await startWorking(t, t.a);
    const b = await startWorking(t, t.b);
    const c = await startAsking(t);
    try {
      // B, the nearest, is asked — not A.
      await expect.poll(async () => (await view(c)).waitingFor?.reviewerTask, { timeout: 30_000 }).toBe(t.b.id);
      await expect.poll(async () => fromC(await view(b), t).length, { timeout: 10_000 }).toBe(1);
      expect(fromC(await view(a), t)).toEqual([]);
      // B stops before answering: A is asked instead.
      await b.signal('cancel');
      await expect.poll(async () => (await view(c)).waitingFor, { timeout: 30_000 }).toMatchObject({ kind: 'parent', reviewerTask: t.a.id });
      await expect.poll(async () => fromC(await view(a), t).length, { timeout: 10_000 }).toBe(1);
      expect(fromC(await view(a), t)[0].text).toContain('the agent asked before you stopped before it answered');
      let v = await view(c);
      expect(v.messages.some((m: any) => m.role === 'system' && m.text.includes('the nearest agent above still working'))).toBe(true);
      expect(await humanWaits(t.c.id)).toEqual([]);
      // A stops too: people.
      await a.signal('cancel');
      await expect.poll(async () => (await view(c)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'human', audience: ['@creator'], detail: 'Raise the 32-mirror limit?' });
      v = await view(c);
      expect(v.waitingFor.reviewerTask).toBeUndefined();
      expect(v.messages.some((m: any) => m.role === 'system' && m.text.includes('stopped working before it answered'))).toBe(true);
      // Asked once each, and never again: two moves for a chain of two.
      expect(v.messages.filter((m: any) => m.role === 'system' && m.id.startsWith('ask-moved-'))).toHaveLength(2);
      expect(fromC(await view(a), t)).toHaveLength(1);
    } finally {
      await c.signal('cancel').catch(() => undefined);
      await a.signal('cancel').catch(() => undefined);
      await b.signal('cancel').catch(() => undefined);
    }
  }, 200_000);
});

/**
 * #1531 (2026-12-16): a question put to the agent above whose timed wait ended
 * before that agent answered, and that agent then stopped (went to Review):
 * nothing watched it any more, and nobody's For you listed it. The question
 * names the task it went to (software-dev-ask-route-recorded-v1), so when that
 * task's agent stops it reaches the person (wiki features/task-status § Every
 * open ask reaches someone).
 */
describe('a timed question to the agent above reaches people once that agent stops (real Temporal + git, mock agent)', () => {
  let h: Harness;
  const gates = pipelineGates();
  let script: string;
  beforeAll(async () => {
    h = await bootPipelineHarness(gates);
    script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ask-unreached-')), 'script.json');
    fs.writeFileSync(script, JSON.stringify([
      // The creator reads the question and keeps working without answering it.
      { match: 'asks you:', directives: '@pause 30' },
      // The asker, told nobody has answered in time, works on and waits on a timer (as #1531 did).
      { match: 'nobody has answered yet', directives: '@pause 30' },
    ]));
    process.env.KARMAX_MOCK_SCRIPT = script;
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_MOCK_SCRIPT;
    await stopPipelineHarness(h, gates);
  });

  it('asked of a working creator for a minute; the creator goes to Review without answering: the person has it', async () => {
    const repo = await h.makeRepo('ask-unreached');
    const project = await h.store.createProject('ask-unreached', { repos: [repo], defaultBase: 'main', defaultTarget: 'main' });
    const chat = await h.store.createTask({ projectId: project.id, title: 'Chat', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } });
    const demo = await h.store.createTask({ projectId: project.id, title: 'Showcase', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' }, createdBy: { kind: 'task-agent', taskId: chat.id, role: 'do' } });
    const creator = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: chat.id, args: [{
      ...input({ taskId: chat.id, projectId: project.id, repo, title: 'Chat', prompt: 'Coordinate.\n@pause 30' }), waitMinuteMs: 60_000 }] });
    await expect.poll(async () => (await h.store.getTask(chat.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const asker = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: demo.id, args: [{
      ...input({ taskId: demo.id, projectId: project.id, repo, title: 'Showcase', prompt: 'Build it.\n@pause 1 :: input -- Which funding?', waitMinuteMs: 1000 }),
      confirm: { layers: [] }, liveReviewCheckMs: 1_000 }] });
    const rows = async () => (await h.store.db.prepare("SELECT kind FROM inbox WHERE taskId=? AND actionable=1").all(demo.id)) as Array<{ kind: string }>;
    try {
      await expect.poll(async () => (await view(asker)).waitingFor, { timeout: 30_000 }).toMatchObject({ kind: 'parent', reviewerTask: chat.id });
      // The question names the task it went to.
      const asked = (await view(asker)).messages.find((m: any) => m.role === 'agent' && m.text === 'Which funding?');
      expect(asked).toMatchObject({ asks: true, to: [`task:${chat.id}`] });
      // Its minute passes: told the agent it asked still has it; it waits on a timer, in nobody's For you.
      await expect.poll(async () => (await view(asker)).waitingFor?.kind, { timeout: 30_000 }).toBe('timer');
      const told = (await view(asker)).messages.find((m: any) => m.role === 'user' && /nobody has answered yet/.test(m.text));
      expect(told?.text).toContain('the agent you asked still has it');
      expect(await rows()).toEqual([]);
      // The creator goes to Review without answering.
      await creator.signal('followUp', { id: 'u-done', role: 'user', text: '@say Done.', ts: Date.now() });
      await expect.poll(async () => (await h.store.getTask(chat.id))?.lastView?.stage, { timeout: 30_000 }).toBe('review');
      // The question is the person's now: listed in For you, and its agent will be told.
      await expect.poll(rows, { timeout: 10_000 }).toEqual([{ kind: 'escalated' }]);
      expect((await h.store.eventsOfType(demo.id, 'ask.unreached')).map((e: any) => e.payload)).toEqual([expect.objectContaining({
        audience: ['@creator'], item: `question:${asked.id}`, wentTo: chat.id })]);
    } finally {
      await asker.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it('asked of a working creator that reads it and never answers: after the bound the person has it, as loudly as it was asked (#1800)', async () => {
    const repo = await h.makeRepo('ask-patience');
    const project = await h.store.createProject('ask-patience', { repos: [repo], defaultBase: 'main', defaultTarget: 'main' });
    const chat = await h.store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } });
    const design = await h.store.createTask({ projectId: project.id, title: 'Design', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' }, createdBy: { kind: 'task-agent', taskId: chat.id, role: 'do' } });
    const creator = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: chat.id, args: [{
      ...input({ taskId: chat.id, projectId: project.id, repo, title: 'CEO', prompt: 'Coordinate.\n@pause 30' }), waitMinuteMs: 60_000 }] });
    await expect.poll(async () => (await h.store.getTask(chat.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    // Asked until answered (no minutes), as #1687 asked: before the bound nothing would ever move it.
    const asker = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: design.id, args: [{
      ...input({ taskId: design.id, projectId: project.id, repo, title: 'Design', prompt: 'Design it.\n@pause :: input high -- Approve the design?', waitMinuteMs: 1000 }),
      confirm: { layers: [] }, liveReviewCheckMs: 500, creatorAskPatienceMs: 4_000 }] });
    const rows = async () => (await h.store.db.prepare("SELECT kind FROM inbox WHERE taskId=? AND actionable=1").all(design.id)) as Array<{ kind: string }>;
    try {
      await expect.poll(async () => (await view(asker)).waitingFor, { timeout: 30_000 }).toMatchObject({ kind: 'parent', reviewerTask: chat.id });
      // The CEO's agent read it (and went back to its timer, as scripted) …
      await expect.poll(async () => (await h.store.getTask(chat.id))?.lastView?.messages?.some((m: any) => m.role === 'user' && /asks you:/.test(m.text)), { timeout: 20_000 }).toBe(true);
      expect(await rows()).toEqual([]);
      // … and never answered: once the bound passes the person has it, at the urgency it was asked with.
      await expect.poll(async () => (await view(asker)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'human', audience: ['@creator'], urgency: 'high' });
      expect((await view(asker)).messages.some((m: any) => m.role === 'system' && /did not answer within 4 seconds/.test(m.text))).toBe(true);
      await expect.poll(async () => (await rows()).length, { timeout: 10_000 }).toBeGreaterThan(0);
    } finally {
      await asker.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);
});
