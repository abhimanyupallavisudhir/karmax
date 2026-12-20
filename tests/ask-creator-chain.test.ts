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
