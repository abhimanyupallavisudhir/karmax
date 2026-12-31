import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { bootPipelineHarness, pipelineGates, stopPipelineHarness, input, view } from './helpers/pipeline-harness.js';
import { contextBudget } from '../src/domain/context-budget.js';
import type { Message } from '../src/domain/types.js';

/**
 * tavya-error b5ad914ef9411687 (2026-12-31): a task that had worked for weeks
 * (601 messages, 2.3M characters) reached Review. Its Reviewer — a fork of
 * the agent that created it — was rightly briefed from that agent's memory
 * (#1802), and then handed **all of its own task's conversation** after the
 * briefing. Each Review starts a fresh session, so nothing had ever bounded
 * it: "Claude provider invalid_request: Prompt is too long", and the task
 * stopped for a person, twice.
 *
 * Every session that starts this turn (a Reviewer's, a Responder's, an agent
 * called in, a main agent's after a lost session; a fork's own messages) is
 * handed a bounded conversation: past the bound, the task's prompt, Status
 * card and last exchanges, then its newest messages word for word. And a
 * fresh session the provider refuses anyway starts once more, at once, from a
 * tighter cut instead of stopping the task.
 *
 * The mock model has a context window here (KARMAX_MOCK_CONTEXT_CHARS), and
 * the bound follows it (`contextBudget`): 350k characters (87.5k tokens) hand
 * a starting session at most 140k, and send no message over 28k inline.
 */
describe('a session that starts on a long conversation is handed a bounded one (real Temporal + git, mock agent)', () => {
  let h: Harness;
  const gates = pipelineGates();
  beforeAll(async () => { h = await bootPipelineHarness(gates); }, 60_000);
  const WINDOW = 350_000;
  const budget = contextBudget(WINDOW / 4);
  afterAll(async () => {
    delete process.env.KARMAX_MOCK_CONTEXT_CHARS;
    delete process.env.KARMAX_MOCK_REPORTED_CONTEXT_CHARS;
    await stopPipelineHarness(h, gates);
  });

  async function tasks(name: string, creator?: { longRunning: boolean; messages: Message[] }) {
    const repo = await h.makeRepo(name);
    const project = await h.store.createProject(name, { repos: [repo], defaultBase: 'main', defaultTarget: 'main' });
    const source = creator ? await h.store.createTask({ projectId: project.id, title: 'Creator', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'Coordinate the site.', ...(creator.longRunning ? { longRunning: true } : {}) } }) : undefined;
    if (source) await h.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?')
      .run(JSON.stringify({ stage: 'do', status: 'waiting', messages: creator!.messages }), source.id);
    const task = await h.store.createTask({ projectId: project.id, title: 'Long work', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' }, ...(source ? { createdBy: { kind: 'task-agent' as const, taskId: source.id, role: 'do' } } : {}) });
    return { repo, project, source, task };
  }
  type Tasks = Awaited<ReturnType<typeof tasks>>;
  const start = (t: Tasks, reviewer: Record<string, unknown>) => h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.task.id, args: [{
    ...input({ taskId: t.task.id, projectId: t.project.id, repo: t.repo, title: 'Long work', prompt: 'Build the site.\n@write a.txt :: one\n@pause :: input -- Next?' }),
    confirm: { layers: [{ kind: 'agent', provider: 'mock', prompt: '@heard\n@confirm confirm', ...reviewer }] },
  }] });
  /** Weeks of work: Ann's notes, each `size` characters, each answered by the agent (resuming its session). */
  async function grow(handle: any, notes: number, size: number) {
    for (let i = 0; i < notes; i++) {
      await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
      const answered = (await view(handle)).messages.filter((m: any) => m.role === 'agent').length;
      await handle.signal('followUp', { id: `u-note-${i}`, role: 'user', ts: Date.now(), author: 'user:ann', authorLabel: 'Ann',
        text: `Ann's note ${i}\n${'n'.repeat(size)}\n@pause :: input -- Next?` });
      await expect.poll(async () => (await view(handle)).messages.filter((m: any) => m.role === 'agent').length, { timeout: 30_000 }).toBeGreaterThan(answered);
    }
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
    await handle.signal('followUp', { id: 'u-ship', role: 'user', ts: Date.now(), author: 'user:ann', authorLabel: 'Ann', text: 'Ship it.\n@write b.txt :: two' });
  }
  const reviewerSaid = async (handle: any) => (await view(handle)).messages.filter((m: any) => m.role === 'agent' && m.author === 'confirm').map((m: any) => String(m.text));
  const failures = async (taskId: string) => (await h.store.eventsOfType(taskId, 'agent.activity'))
    .map((e: any) => e.payload).filter((p: any) => p.id === 'turn' && p.phase === 'failed');
  const bounded = async (taskId: string) => (await h.store.eventsOfType(taskId, 'session.bounded')).map((e: any) => e.payload);
  const stoppedForAPerson = async (taskId: string) => (await h.store.eventsOfType(taskId, 'view.updated')).filter((e: any) => e.payload?.waitingReason === 'error');

  it("a Reviewer of a conversation larger than the bound reads its newest part and the task's memory, and never fails on its size", async () => {
    // A resumed agent reads each note (under the inline cap); the whole conversation (8 × 25k) is over the bound.
    process.env.KARMAX_MOCK_CONTEXT_CHARS = String(WINDOW);
    const t = await tasks('fresh-bound-reviewer');
    const handle = await start(t, {});
    try {
      await grow(handle, 8, 25_000);
      await expect.poll(async () => (await reviewerSaid(handle)).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
      const [heard] = await reviewerSaid(handle);
      expect(heard).toMatch(/^heard: user: \(tavya: this conversation is too large to hand you whole \(\d+ messages, about \d+k characters\)/);
      expect(heard).toContain("Ann: Ann's note 7");
      expect(heard).not.toContain("Ann's note 0");
      expect(heard).toContain('Ann: Ship it.');
      expect(await bounded(t.task.id)).toEqual([expect.objectContaining({ role: 'confirm', reason: 'too-large' })]);
      const [cut] = await bounded(t.task.id);
      expect(cut.chars).toBeGreaterThan(budget.handedMax);
      expect(cut.kept).toBeLessThan(cut.messages);
      expect(await failures(t.task.id)).toEqual([]);
      expect(await stoppedForAPerson(t.task.id)).toEqual([]);
      expect((await handle.result()).stage).toBe('done');
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 240_000);

  it('a Reviewer forked from a long-running creator (#45): the creator is briefed, and the task\'s own long conversation is bounded too', async () => {
    process.env.KARMAX_MOCK_CONTEXT_CHARS = String(WINDOW);
    const creator: Message[] = [
      { id: 'm0', role: 'user', text: 'Coordinate the site.', ts: 1 },
      { id: 'u0', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: 2, text: 'Ann: make the map bigger.' },
      { id: 'a0', role: 'agent', ts: 3, text: 'Created a task for it.' },
    ];
    const t = await tasks('fresh-bound-forked-reviewer', { longRunning: true, messages: creator });
    const handle = await start(t, { resumeFrom: { taskId: t.source!.id, role: 'do' }, live: true });
    try {
      await grow(handle, 8, 25_000);
      await expect.poll(async () => (await reviewerSaid(handle)).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
      const [heard] = await reviewerSaid(handle);
      // One first message: the creator's memory, then what is left out of this task's own conversation.
      expect(heard).toMatch(new RegExp(`^heard: user: \\(tavya: you are a fork of task #${t.source!.num}'s Agent, and it works in long-running mode`));
      expect(heard).toContain("Ann: Ann's note 7");
      expect(heard).not.toContain("Ann's note 0");
      expect((await h.store.eventsOfType(t.task.id, 'session.forked')).map((e: any) => e.payload))
        .toEqual([expect.objectContaining({ briefed: 'long-running', native: false })]);
      expect(await bounded(t.task.id)).toEqual([expect.objectContaining({ role: 'confirm', reason: 'too-large' })]);
      expect(await failures(t.task.id)).toEqual([]);
      expect(await stoppedForAPerson(t.task.id)).toEqual([]);
      expect((await handle.result()).stage).toBe('done');
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 240_000);

  it('a fresh session the provider refuses (under the bound, over its window) starts again at once from a tighter cut', async () => {
    // 5 × 30k: under the bound of the window the catalogue promises (1M
    // tokens), over the window the model really has (25k tokens).
    process.env.KARMAX_MOCK_CONTEXT_CHARS = '100000';
    process.env.KARMAX_MOCK_REPORTED_CONTEXT_CHARS = '4000000';
    const t = await tasks('fresh-bound-refused');
    const handle = await start(t, {});
    try {
      await grow(handle, 5, 30_000);
      await expect.poll(async () => (await reviewerSaid(handle)).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
      const [heard] = await reviewerSaid(handle);
      expect(heard).toMatch(/^heard: user: \(tavya: the model's provider refused this conversation as too large \(\d+ messages, about \d+k characters\)/);
      expect(heard).toContain('Ann: Ship it.');
      expect(heard).not.toContain("Ann's note 0");
      expect(await bounded(t.task.id)).toEqual([expect.objectContaining({ role: 'confirm', reason: 'refused', refusal: expect.stringMatching(/Prompt is too long/) })]);
      // The refused attempt shows as such, then the same turn goes on and finishes.
      const rows = (await h.store.eventsOfType(t.task.id, 'agent.activity')).map((e: any) => e.payload)
        .filter((p: any) => p.role === 'confirm' && (p.id === 'turn' || p.id === 'session-bounded'));
      expect(rows.map((p: any) => `${p.id}:${p.phase}`)).toEqual(['turn:started', 'turn:failed', 'session-bounded:completed', 'turn:started', 'turn:completed']);
      expect(await stoppedForAPerson(t.task.id)).toEqual([]);
      expect((await handle.result()).stage).toBe('done');
    } finally {
      delete process.env.KARMAX_MOCK_REPORTED_CONTEXT_CHARS;
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 240_000);
});
