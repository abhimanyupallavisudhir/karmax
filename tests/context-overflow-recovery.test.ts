import fs from 'node:fs';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { bootPipelineHarness, pipelineGates, stopPipelineHarness, input, view } from './helpers/pipeline-harness.js';
import { contextBudget } from '../src/domain/context-budget.js';
import { mockContextLog } from '../src/agent/mock.js';
import type { Message } from '../src/domain/types.js';

/**
 * #1899: "The conversation grew too long for the AI model. Send a shorter
 * message, or start a new task." must never reach a person over the size of a
 * conversation — on any task, any agent role, any harness.
 *
 * DharmaArtha #45 (2026-12-31): its Reviewer, a fork of the agent that made
 * the task, was handed the task's 601 messages (2.3M characters) and refused
 * twice; nothing retried a Reviewer, a Responder or an agent called in, and a
 * Do agent only once. Now the turn activity itself renews any session the
 * provider refuses, at once, handing it less each time (src/activities/core.ts
 * renewRefusedSession and the refusal loop), replaces before its next turn a
 * session its harness let reach the edge of the window, and sends no single
 * message larger than the window allows (the rest is a file in the world).
 *
 * The mock model here has a 40k-character window (10k tokens) and, unless the
 * test says otherwise, a harness that never compacts: a resumed session holds
 * everything it was ever sent (KARMAX_MOCK_SESSION_GROWS). Every conversation
 * below reaches ten times that window.
 */
const WINDOW = 40_000;
const budget = contextBudget(WINDOW / 4);

describe('a conversation never outgrows the model (real Temporal + git, mock agent with a small window)', () => {
  let h: Harness;
  const gates = pipelineGates();
  beforeAll(async () => { h = await bootPipelineHarness(gates); }, 60_000);
  beforeEach(() => {
    process.env.KARMAX_MOCK_CONTEXT_CHARS = String(WINDOW);
    process.env.KARMAX_MOCK_SESSION_GROWS = '1';
    delete process.env.KARMAX_MOCK_COMPACTS;
  });
  afterAll(async () => {
    for (const key of ['KARMAX_MOCK_CONTEXT_CHARS', 'KARMAX_MOCK_SESSION_GROWS', 'KARMAX_MOCK_COMPACTS']) delete process.env[key];
    await stopPipelineHarness(h, gates);
  });

  async function tasks(name: string, creatorMessages?: Message[]) {
    const repo = await h.makeRepo(name);
    const project = await h.store.createProject(name, { repos: [repo], defaultBase: 'main', defaultTarget: 'main' });
    const source = creatorMessages ? await h.store.createTask({ projectId: project.id, title: 'Creator', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'Coordinate the site.' } }) : undefined;
    if (source) await h.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?')
      .run(JSON.stringify({ stage: 'do', status: 'waiting', messages: creatorMessages }), source.id);
    const task = await h.store.createTask({ projectId: project.id, title: 'Long work', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' }, ...(source ? { createdBy: { kind: 'task-agent' as const, taskId: source.id, role: 'do' } } : {}) });
    return { repo, project, source, task };
  }
  type Tasks = Awaited<ReturnType<typeof tasks>>;
  const start = (t: Tasks, prompt: string, extra: Record<string, unknown> = {}) => h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE,
    workflowId: t.task.id, args: [{ ...input({ taskId: t.task.id, projectId: t.project.id, repo: t.repo, title: 'Long work', prompt }), ...extra }] });
  const ann = (id: string, text: string, to?: string[]) => ({ id, role: 'user', ts: Date.now(), author: 'user:ann', authorLabel: 'Ann', text, ...(to ? { to } : {}) });
  const said = async (handle: any, author?: string): Promise<string[]> => (await view(handle)).messages
    .filter((m: any) => m.role === 'agent' && (author ? m.author === author : !m.author || m.author === 'do')).map((m: any) => String(m.text));
  /** Ann's notes, each `size` characters, each answered before the next. */
  async function grow(handle: any, notes: number, size: number, opts: { to?: string[]; author?: string; directives?: (i: number) => string } = {}) {
    for (let i = 0; i < notes; i++) {
      if (!opts.to) await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
      const answered = (await said(handle, opts.author)).length;
      await handle.signal('followUp', ann(`u-note-${i}`, `Ann's note ${i}\n${opts.directives?.(i) ?? ''}${'n'.repeat(size)}${opts.to ? '' : '\n@pause :: input -- Next?'}`, opts.to));
      await expect.poll(async () => (await said(handle, opts.author)).length, { timeout: 30_000 }).toBeGreaterThan(answered);
    }
  }
  const events = async (taskId: string, type: string) => (await h.store.eventsOfType(taskId, type)).map((e: any) => e.payload);
  const stoppedForAPerson = async (taskId: string) => (await h.store.eventsOfType(taskId, 'view.updated')).filter((e: any) => e.payload?.waitingReason === 'error');
  const turnsOf = (taskId: string) => mockContextLog.filter((entry) => entry.task === taskId);

  it('a Do agent on a harness that never compacts goes on through a conversation 10× its window, and a forked Reviewer reviews it; every session it starts fits the budget', async () => {
    // The Reviewer is a fork of the agent that made the task, whose own conversation is larger than the window too.
    const creator: Message[] = [
      { id: 'm0', role: 'user', text: 'Coordinate the site.', ts: 1 },
      ...Array.from({ length: 12 }, (_, i): Message[] => [
        { id: `u${i}`, role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: 2 + i, text: `Ann: ${'c'.repeat(8_000)}` },
        { id: `a${i}`, role: 'agent', ts: 2 + i, text: `Done ${i}.` }]).flat(),
    ];
    const t = await tasks('overflow-do-10x', creator);
    const handle = await start(t, 'Build the site.\n@write a.txt :: one\n@pause :: input -- Next?', {
      confirm: { layers: [{ kind: 'agent', provider: 'mock', prompt: '@heard\n@confirm confirm', resumeFrom: { taskId: t.source!.id, role: 'do' }, live: true }] },
    });
    try {
      // 20 notes of 20k characters: 400k, ten times the window.
      await grow(handle, 20, 20_000);
      await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
      await handle.signal('followUp', ann('u-ship', 'Ship it.\n@write b.txt :: two'));
      expect((await handle.result()).stage).toBe('done');
      expect(await stoppedForAPerson(t.task.id)).toEqual([]);
      // Every note was answered.
      expect((await said(handle)).length).toBeGreaterThanOrEqual(21);
      // Each note was larger than one message may be inline: it went on as a file in the world.
      const spilled = (await events(t.task.id, 'session.spilled')).flatMap((p: any) => p.messages);
      expect(spilled).toEqual(expect.arrayContaining(['u-note-0', 'u-note-19']));
      // The session that never compacts was replaced, before its next request or at once when refused.
      const renewals = await events(t.task.id, 'session.renewed');
      expect(renewals.filter((p: any) => p.role === 'do').length).toBeGreaterThanOrEqual(1);
      // What each session that started was handed stayed within the budget the window allows.
      const started = turnsOf(t.task.id).filter((entry) => entry.started && !entry.refused);
      expect(started.length).toBeGreaterThanOrEqual(2);
      for (const entry of started) expect(entry.sent).toBeLessThanOrEqual(budget.handedMax + 1_000);
      for (const p of await events(t.task.id, 'session.bounded')) expect(p.handedChars).toBeLessThanOrEqual(budget.handedMax + 1_000);
      // The Reviewer read the newest part of the conversation after its source's memory.
      const reviewer = turnsOf(t.task.id).filter((entry) => entry.role === 'confirm' && !entry.refused);
      expect(reviewer.length).toBeGreaterThanOrEqual(1);
      expect((await events(t.task.id, 'session.forked'))[0]).toMatchObject({ native: false });
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 300_000);

  it('a harness that compacts on its own is left to it: no renewal, no refusal', async () => {
    process.env.KARMAX_MOCK_COMPACTS = '1';
    const t = await tasks('overflow-do-compacts');
    const handle = await start(t, 'Build the site.\n@pause :: input -- Next?', { confirm: { layers: [] } });
    try {
      await grow(handle, 20, 20_000);
      expect(await stoppedForAPerson(t.task.id)).toEqual([]);
      expect(await events(t.task.id, 'session.renewed')).toEqual([]);
      expect(turnsOf(t.task.id).filter((entry) => entry.refused)).toEqual([]);
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 300_000);

  it('a resumed Do session the provider refuses is renewed at once, inside the same turn, told why', async () => {
    const t = await tasks('overflow-do-refused');
    const handle = await start(t, 'Build the site.\n@pause :: input -- Next?', { confirm: { layers: [] } });
    try {
      await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
      await handle.signal('followUp', ann('u-1', 'Go on.\n@overflow\n@pause :: input -- Next?'));
      await expect.poll(async () => (await said(handle)).some((text) => text.includes('fresh session, told why')), { timeout: 30_000 }).toBe(true);
      expect(await events(t.task.id, 'session.renewed')).toEqual([expect.objectContaining({ role: 'do', reason: 'refused', refusal: expect.stringMatching(/too long/) })]);
      expect(await stoppedForAPerson(t.task.id)).toEqual([]);
      // One activity: the workflow never saw the refusal.
      expect((await h.store.eventsSince(t.task.id, 0)).some((e) => e.type === 'resolve.auto')).toBe(false);
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 120_000);

  it('an agent called in (Agent 1) whose session outgrows the window goes on: renewed before its turn, and at once when refused', async () => {
    const t = await tasks('overflow-agent-1');
    const handle = await start(t, 'Build the site.\n@pause :: input -- Next?', { confirm: { layers: [] }, agents: { 'agent-1': { provider: 'mock' } } });
    try {
      await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
      // 20 calls of 20k characters, one of them refused outright.
      await grow(handle, 20, 20_000, { to: ['agent:agent-1'], author: 'agent-1', directives: (i) => (i === 10 ? '@overflow\n' : '') });
      const renewals = (await events(t.task.id, 'session.renewed')).filter((p: any) => p.participant === 'agent-1');
      expect(renewals.map((p: any) => p.reason)).toContain('refused');
      expect(renewals.length).toBeGreaterThanOrEqual(2);
      expect(await stoppedForAPerson(t.task.id)).toEqual([]);
      for (const entry of turnsOf(t.task.id).filter((e) => e.started && !e.refused)) expect(entry.sent).toBeLessThanOrEqual(budget.handedMax + 1_000);
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 300_000);

  it('a Responder answers an ask on a conversation ten times the window', async () => {
    const t = await tasks('overflow-responder');
    // A question is at most 4,000 characters (pause): the task's prompt is what is ten times the window.
    const brief = `Regions to compare:${' Region-name'.repeat(35_000)}`; // ~420k characters
    const handle = await start(t, `@write paused.txt :: answered\n@pause :: input -- Which region first?\n${brief}`, {
      responder: { kind: 'agent', provider: 'mock', prompt: 'Answer: {{question}}' }, confirm: { layers: [] },
    });
    try {
      await expect.poll(async () => turnsOf(t.task.id).some((entry) => entry.role === 'responder' && !entry.refused), { timeout: 60_000 }).toBe(true);
      expect(await stoppedForAPerson(t.task.id)).toEqual([]);
      const responder = turnsOf(t.task.id).filter((entry) => entry.role === 'responder' && !entry.refused);
      for (const entry of responder) expect(entry.sent).toBeLessThanOrEqual(budget.handedMax + 1_000);
      expect(turnsOf(t.task.id).filter((entry) => entry.refused)).toEqual([]);
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 120_000);

  it("one message ten times the window goes into the world whole, and the agent is told where", async () => {
    const t = await tasks('overflow-one-message');
    const handle = await start(t, 'Build the site.\n@pause :: input -- Next?', { confirm: { layers: [] } });
    try {
      await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
      const pasted = `Here is the log.\n@heardlast\n@pause :: input -- Next?\nThe log:\n${'L'.repeat(400_000)}\nTHE END`;
      await handle.signal('followUp', ann('u-paste', pasted));
      await expect.poll(async () => (await said(handle)).some((text) => text.includes('.karmax-injection/messages/u-paste.md')), { timeout: 30_000 }).toBe(true);
      const reply = (await said(handle)).find((text) => text.includes('.karmax-injection/messages/u-paste.md'))!;
      const where = /(\/\S+\/\.karmax-injection\/messages\/u-paste\.md)/.exec(reply)![1]!;
      // Every word of it, the end included.
      const whole = fs.readFileSync(where, 'utf8');
      expect(whole.endsWith(pasted)).toBe(true);
      expect(await events(t.task.id, 'session.spilled')).toEqual([expect.objectContaining({ messages: ['u-paste'] })]);
      expect(turnsOf(t.task.id).filter((entry) => entry.refused)).toEqual([]);
      expect(await stoppedForAPerson(t.task.id)).toEqual([]);
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 120_000);
});
