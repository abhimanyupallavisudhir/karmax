import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { bootPipelineHarness, pipelineGates, stopPipelineHarness, input, view } from './helpers/pipeline-harness.js';
import { TaskTodos } from '../src/platform/task-todos.js';
import { writeWikiPage, wikiRoot } from '../src/wiki/wiki.js';
import { notesPageContent, notesPath } from '../src/domain/long-running.js';
import { contextBudget } from '../src/domain/context-budget.js';
import type { Message } from '../src/domain/types.js';

/**
 * #1802 (2026-12-27): #1796's Responder, a fork of the CEO's agent
 * (`resumeFrom: {taskId: <ceo>, role: 'do'}`), could not take the CEO's native
 * session (the CEO was mid-turn) and so replayed the CEO's whole conversation
 * as text: 2,199 messages. The provider refused it ("Prompt is too long") and
 * #1796 stopped for a person. A fork must never fail so:
 *
 * - a fork of a long-running agent that cannot take its session starts from
 *   what that agent keeps (its working memory, Status card, last exchanges),
 *   as the agent's own fresh sessions do — never its whole transcript;
 * - any fork whose carried context the provider refuses anyway starts once
 *   more, at once, from that briefing instead of blocking the task.
 *
 * The mock model has a context window here (KARMAX_MOCK_CONTEXT_CHARS): a turn
 * that sends more is refused exactly as Anthropic refuses it.
 */
describe('a fork of an oversized conversation never fails on its size (real Temporal + git, mock agent)', () => {
  let h: Harness;
  const gates = pipelineGates();
  const WINDOW = 60_000;
  beforeAll(async () => {
    h = await bootPipelineHarness(gates);
    process.env.KARMAX_MOCK_CONTEXT_CHARS = String(WINDOW);
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_MOCK_CONTEXT_CHARS;
    await stopPipelineHarness(h, gates);
  });

  /** A source agent's conversation of `pairs` exchanges, each message `size` characters. */
  const conversation = (pairs: number, size: number): Message[] => [
    { id: 'm0', role: 'user', text: 'You are the CEO. Coordinate every project.', ts: 1 },
    ...Array.from({ length: pairs }, (_, i) => [
      { id: `u${i}`, role: 'user' as const, author: 'user:ann', authorLabel: 'Ann', ts: 10 + 2 * i, text: `Ann asks ${i}: `.padEnd(size, 'a') },
      { id: `a${i}`, role: 'agent' as const, ts: 11 + 2 * i, text: `CEO answers ${i}: `.padEnd(size, 'b') },
    ]).flat(),
  ];

  async function tasks(name: string, source: { longRunning: boolean; messages: Message[] }) {
    const repo = await h.makeRepo(name);
    const project = await h.store.createProject(name, { repos: [repo], defaultBase: 'main', defaultTarget: 'main' });
    const ceo = await h.store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'You are the CEO. Coordinate every project.', ...(source.longRunning ? { longRunning: true } : {}) } });
    // The CEO at work elsewhere, its conversation as large as it grew.
    await h.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?')
      .run(JSON.stringify({ stage: 'do', status: 'waiting', messages: source.messages }), ceo.id);
    const created = await h.store.createTask({ projectId: project.id, title: 'Simple permissions', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' } });
    return { repo, project, ceo, created };
  }
  type Tasks = Awaited<ReturnType<typeof tasks>>;
  /** #1796: its Do agent asks, and its Responder is a fork of the CEO's agent. */
  const startCreated = (t: Tasks, prompt: string) => h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.created.id, args: [{
    ...input({ taskId: t.created.id, projectId: t.project.id, repo: t.repo, title: 'Simple permissions', prompt, waitMinuteMs: 1000 }),
    confirm: { layers: [] },
    responder: { kind: 'agent', provider: 'mock', resumeFrom: { taskId: t.ceo.id, role: 'do' }, live: true, prompt: '@heard' },
  }] });
  const said = (v: any, key: string) => v.messages.filter((m: any) => m.role === 'agent' && (m.author ?? 'do') === key);
  const forked = async (taskId: string) => (await h.store.eventsOfType(taskId, 'session.forked')).map((e: any) => e.payload);
  const failures = async (taskId: string) => (await h.store.eventsOfType(taskId, 'agent.activity'))
    .map((e: any) => e.payload).filter((p: any) => p.id === 'turn' && p.phase === 'failed');

  it("a Responder forked from a long-running CEO whose conversation is larger than the model's context answers from the CEO's memory (#1796)", async () => {
    // 150 exchanges of 800 characters: 240k characters, four times the window.
    const t = await tasks('fork-oversized-long-running', { longRunning: true, messages: conversation(150, 800) });
    writeWikiPage(wikiRoot(h.contentDir, 'project', t.project.id), notesPath(t.ceo.num!),
      notesPageContent({ task: t.ceo.num!, body: '- Ann (rule): nothing ships on a Friday.' }));
    await new TaskTodos(h.store).add(t.ceo.id, t.project.id, { actor: 'agent', principal: 'test' },
      { id: 'perms', title: 'Simple permissions model', section: 'work', status: 'working' });
    const created = await startCreated(t, 'Write the design.\n@pause :: input -- Approve the design?');
    try {
      await expect.poll(async () => said(await view(created), 'responder').length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
      const [answer] = said(await view(created), 'responder');
      // Handed the CEO's memory first, then #1796's own conversation and its question.
      expect(answer.text).toMatch(new RegExp(`^heard: user: \\(tavya: you are a fork of task #${t.ceo.num}'s Agent, and it works in long-running mode`));
      // (`@heard` lists each message's first line: the briefing's, then this task's.)
      expect(answer.text).toContain(' | user: Write the design. | user: Agent: ');
      expect(answer.text).toContain(`You are task #${t.created.num}'s Responder, forked from task #${t.ceo.num}'s Agent`);
      expect(answer.text).not.toContain('Ann asks 0:');
      expect(answer.to).toEqual(['agent:do']);
      expect(await forked(t.created.id)).toEqual([expect.objectContaining({ briefed: 'long-running', native: false, messages: 301 })]);
      const [briefing] = await forked(t.created.id);
      expect(briefing.briefingChars).toBeLessThan(WINDOW);
      // It never failed, and nobody was asked.
      expect(await failures(t.created.id)).toEqual([]);
      expect((await view(created)).error).toBeFalsy();
      expect((await h.store.eventsOfType(t.created.id, 'view.updated')).filter((e: any) => e.payload?.waitingReason === 'error')).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
    }
  }, 180_000);

  it("a fork of a long-running agent whose session it would replace itself (past 120k tokens) starts as that agent's next fresh session would", async () => {
    const t = await tasks('fork-oversized-rolled', { longRunning: true, messages: conversation(5, 200) });
    // The CEO's session as its last turn left it: 200k tokens, which its own next turn replaces.
    await h.store.kvSet(`session:${t.ceo.id}:do`, 'ceo-session-337');
    await h.store.kvSet(`session-meter:${t.ceo.id}:do`, JSON.stringify({ session: 'ceo-session-337', contextTokens: 200_000,
      turnStartedAt: Date.now() - 60_000, endedAt: Date.now() - 30_000, startedAt: Date.now() - 600_000, turns: 3, number: 337 }));
    const created = await startCreated(t, 'Write the design.\n@pause :: input -- Approve the design?');
    try {
      await expect.poll(async () => said(await view(created), 'responder').length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
      const [answer] = said(await view(created), 'responder');
      expect(answer.text).toMatch(/^heard: user: \(tavya: you are a fork of task #\d+'s Agent, and its session had grown large, so its own next turn starts a fresh one too\./);
      expect(await forked(t.created.id)).toEqual([expect.objectContaining({ briefed: 'size', native: false, sourceTokens: 200_000 })]);
      expect(await failures(t.created.id)).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
    }
  }, 180_000);

  it("a fork whose conversation is over its model's budget is briefed from its source's memory before anything is sent", async () => {
    // Not long-running; 100k characters, over the share of this 15k-token window a starting session is handed.
    const t = await tasks('fork-oversized-budget', { longRunning: false, messages: conversation(50, 1_000) });
    const created = await startCreated(t, 'Write the design.\n@pause :: input -- Approve the design?');
    try {
      await expect.poll(async () => said(await view(created), 'responder').length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
      const [answer] = said(await view(created), 'responder');
      expect(answer.text).toMatch(new RegExp(`^heard: user: \\(tavya: you are a fork of task #${t.ceo.num}'s Agent, and its whole conversation is too large to carry over`));
      expect(answer.text).not.toContain('Ann asks 0:');
      expect(await forked(t.created.id)).toEqual([expect.objectContaining({ native: false, briefed: 'too-large' })]);
      const [briefing] = await forked(t.created.id);
      expect(briefing.briefingChars).toBeLessThanOrEqual(contextBudget(WINDOW / 4).handedMax);
      expect(await failures(t.created.id)).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
    }
  }, 180_000);

  it('a fork whose replayed conversation the provider refuses starts again, at once, from its source\'s memory instead of stopping the task', async () => {
    // Not long-running, and under the replay bound of the window the model's
    // catalogue promises (1M tokens), but over the window it really has.
    process.env.KARMAX_MOCK_REPORTED_CONTEXT_CHARS = '4000000';
    const t = await tasks('fork-oversized-refused', { longRunning: false, messages: conversation(50, 1_000) });
    const created = await startCreated(t, 'Write the design.\n@pause :: input -- Approve the design?');
    try {
      await expect.poll(async () => said(await view(created), 'responder').length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
      const [answer] = said(await view(created), 'responder');
      expect(answer.text).toMatch(new RegExp(`^heard: user: \\(tavya: you are a fork of task #${t.ceo.num}'s Agent, and the model's provider refused its whole conversation as too large`));
      expect(answer.text).toContain(' | user: Write the design. | user: Agent: ');
      // Replayed whole first (it fit the bound), refused, then briefed — in the same turn.
      expect(await forked(t.created.id)).toEqual([
        expect.objectContaining({ native: false, replayed: 101 }),
        expect.objectContaining({ native: false, briefed: 'refused', retried: true, refusal: expect.stringMatching(/Prompt is too long/) }),
      ]);
      // The refused attempt shows as such, then the same turn row goes on and finishes.
      const turnRows = (await h.store.eventsOfType(t.created.id, 'agent.activity')).map((e: any) => e.payload)
        .filter((p: any) => p.participant === 'responder' && (p.id === 'turn' || p.id === 'fork-briefed'));
      expect(turnRows.map((p: any) => `${p.id}:${p.phase}`)).toEqual(['turn:started', 'turn:failed', 'fork-briefed:completed', 'turn:started', 'turn:completed']);
      expect(turnRows[1].detail).toMatch(/Prompt is too long/);
      expect((await h.store.eventsOfType(t.created.id, 'view.updated')).filter((e: any) => e.payload?.waitingReason === 'error')).toEqual([]);
    } finally {
      delete process.env.KARMAX_MOCK_REPORTED_CONTEXT_CHARS;
      await created.signal('cancel').catch(() => undefined);
    }
  }, 180_000);
});
