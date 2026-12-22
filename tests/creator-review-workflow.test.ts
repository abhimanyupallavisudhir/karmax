import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { bootPipelineHarness, pipelineGates, stopPipelineHarness, input, view } from './helpers/pipeline-harness.js';
import { REVIEWER_UNDECIDED, REVIEWER_UNDECIDED_NOTE } from '../src/workflows/software-dev.js';

/**
 * A task an agent created is reviewed by that agent (ConfirmLayer.live): by the
 * agent itself while its task still works — asked in its conversation, deciding
 * with respond_to_sub_task, as a parent reviews its sub-task — and by a fork of
 * it once its task no longer works. Never by the person the agent works for.
 */
describe('Review by the agent that created the task (real Temporal + git, mock agent)', () => {
  let h: Harness;
  const gates = pipelineGates();
  beforeAll(async () => { h = await bootPipelineHarness(gates); }, 60_000);
  afterAll(() => stopPipelineHarness(h, gates));

  async function tasks(name: string) {
    const repo = await h.makeRepo(name);
    const project = await h.store.createProject(name, { repos: [repo], defaultBase: 'main', defaultTarget: 'main' });
    const creator = await h.store.createTask({ projectId: project.id, title: 'Creator', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } });
    const created = await h.store.createTask({ projectId: project.id, title: 'Created', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' },
      createdBy: { kind: 'task-agent', taskId: creator.id, role: 'do' } });
    return { repo, project, creator, created };
  }
  const startCreated = (t: Awaited<ReturnType<typeof tasks>>, extra: Record<string, unknown> = {}) =>
    h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.created.id, args: [{
      ...input({ taskId: t.created.id, projectId: t.project.id, repo: t.repo, title: 'Created', prompt: 'Build it.\n@write a.txt :: one' }),
      confirm: { layers: [{ kind: 'agent', provider: 'mock', resumeFrom: { taskId: t.creator.id, role: 'do' }, live: true, prompt: '@confirm confirm' }] },
      ...extra,
    }] });
  const startCreator = (t: Awaited<ReturnType<typeof tasks>>) =>
    h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.creator.id, args: [{
      ...input({ taskId: t.creator.id, projectId: t.project.id, repo: t.repo, title: 'Creator', prompt: 'Coordinate.\n@pause 30' }), waitMinuteMs: 60_000,
    }] });
  const asks = (v: any, taskId: string) => v.messages.filter((m: any) => m.author === `task:${taskId}`);

  it('asks the working creator, takes its requested changes, then its approval; the person is never asked', async () => {
    const t = await tasks('creator-live');
    const creator = await startCreator(t);
    await expect.poll(async () => (await h.store.getTask(t.creator.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const created = await startCreated(t);
    try {
      await expect.poll(async () => (await view(created)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'confirm', reviewerTask: t.creator.id });
      const waiting = await view(created);
      expect(waiting.stage).toBe('review');
      expect(waiting.waitingFor.detail).toMatch(/^Task #\d+ reviews it$/);
      // The creator's agent was asked in its own conversation, by the created task.
      await expect.poll(async () => asks(await view(creator), t.created.id).length, { timeout: 10_000 }).toBe(1);
      const [ask] = asks(await view(creator), t.created.id);
      expect(ask.to).toEqual(['agent:do']);
      expect(ask.text).toContain('"Created", which you created, is ready for your review');
      // How to check its work: its files, and its branch to build (wiki features/task-files).
      expect(ask.text).toMatch(/read_task_file, list_task_files and search_task_files with task: "[^"]+" read its files, and import_task_branch\("[^"]+"\) copies its branch/);
      expect(ask.text).toContain(`respond_to_sub_task (child_task_id: "${t.created.id}")`);

      // It asks for a change (and works on): the created task's agent gets it from the creator, and asks again.
      await creator.signal('followUp', { id: 'c1', role: 'user', ts: Date.now(), text: `@respond comment ${t.created.id} :: Also write b.txt\n@pause 30` });
      await expect.poll(async () => asks(await view(creator), t.created.id).length, { timeout: 30_000 }).toBe(2);
      const revised = await view(created);
      const request = revised.messages.find((m: any) => m.author === `task:${t.creator.id}`);
      expect(request).toMatchObject({ role: 'user', text: 'Also write b.txt' });
      expect(request.authorLabel).toMatch(/^Task #\d+$/);

      await expect.poll(async () => (await view(created)).waitingFor?.reviewerTask, { timeout: 30_000 }).toBe(t.creator.id);
      await creator.signal('followUp', { id: 'c2', role: 'user', ts: Date.now(), text: `@respond confirm ${t.created.id}` });
      expect((await created.result()).stage).toBe('done');
      const done = await view(created);
      expect(done.messages.some((m: any) => m.role === 'system' && /^Task #\d+ approved it\.$/.test(m.text))).toBe(true);
      // No Reviewer ran here, and nobody was waited on as a person.
      expect(done.messages.some((m: any) => m.author === 'confirm')).toBe(false);
      const humanWaits = (await h.store.eventsOfType(t.created.id, 'view.updated')).filter((e: any) => e.payload?.waitingFor === 'human');
      expect(humanWaits).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it('a fork of the creator reviews when its task has finished, or stops working while asked', async () => {
    // Finished before the Review: the fork reviews at once.
    const finished = await tasks('creator-finished');
    await h.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(JSON.stringify({ stage: 'done', status: 'done' }), finished.creator.id);
    const first = await startCreated(finished);
    expect((await first.result()).stage).toBe('done');
    const v = await view(first);
    expect(v.participants.find((p: any) => p.key === 'confirm')?.spec).toMatchObject({ resumeFrom: { taskId: finished.creator.id } });
    expect(v.messages.some((m: any) => m.author === 'confirm')).toBe(true);

    // Stops working while asked: the next check hands the Review to a fork.
    const stopped = await tasks('creator-stops');
    const creator = await startCreator(stopped);
    await expect.poll(async () => (await h.store.getTask(stopped.creator.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const second = await startCreated(stopped, { liveReviewCheckMs: 1_000 });
    try {
      await expect.poll(async () => (await view(second)).waitingFor?.reviewerTask, { timeout: 30_000 }).toBe(stopped.creator.id);
      await creator.signal('cancel');
      expect((await second.result()).stage).toBe('done');
      const after = await view(second);
      // Said to the fork, in words a model reads (system notes never reach one).
      expect(after.messages.some((m: any) => m.role === 'user' && m.to?.includes('agent:confirm')
        && /stopped working before it answered, so you review Task #\d+ "Created" in its place\. .*you are the REVIEWER of Task #\d+/.test(m.text))).toBe(true);
      expect(after.messages.some((m: any) => m.author === 'confirm')).toBe(true);
    } finally {
      await second.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  // #1098, #1104 (2026-11-30): the request for a second Review repeated the
  // first one's id after the task continued as new, and the creator's agent
  // dropped it as one it already held. Nothing noticed for 7 hours.
  it('a later Review reaches the working creator after the task continued as new', async () => {
    const t = await tasks('creator-continued');
    const creator = await startCreator(t);
    await expect.poll(async () => (await h.store.getTask(t.creator.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    // Each Do turn of the created task starts a new run.
    await startCreated(t, { continueAfterEvents: 60 });
    try {
      const run = async () => (await h.client.workflow.getHandle(t.created.id).describe()).runId;
      await expect.poll(async () => asks(await view(creator), t.created.id).length, { timeout: 30_000 }).toBe(1);
      const askedIn = await run();
      await creator.signal('followUp', { id: 'c1', role: 'user', ts: Date.now(), text: `@respond comment ${t.created.id} :: Also write b.txt\n@pause 30` });
      await expect.poll(async () => asks(await view(creator), t.created.id).length, { timeout: 45_000 }).toBe(2);
      // It was asked again from a later run.
      expect(await run()).not.toBe(askedIn);
      await creator.signal('followUp', { id: 'c2', role: 'user', ts: Date.now(), text: `@respond confirm ${t.created.id}` });
      expect((await h.client.workflow.getHandle(t.created.id).result()).stage).toBe('done');
    } finally {
      await h.client.workflow.getHandle(t.created.id).signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it('a fork reviews within a check when the working creator never got the request', async () => {
    const t = await tasks('creator-deaf');
    // The creator's task looks at work (parked in Do), but its workflow drops every message.
    await h.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?')
      .run(JSON.stringify({ taskId: t.creator.id, stage: 'do', status: 'waiting', waitingFor: { kind: 'timer' }, messages: [] }), t.creator.id);
    const deaf = await h.client.workflow.start('pingWorkflow', { taskQueue: TASK_QUEUE, workflowId: t.creator.id, args: ['deaf'] });
    const created = await startCreated(t, { liveReviewCheckMs: 1_000 });
    try {
      expect((await created.result()).stage).toBe('done');
      const v = await view(created);
      expect(v.messages.some((m: any) => m.role === 'user' && m.to?.includes('agent:confirm')
        && /didn't get the request, so you review Task #\d+ "Created" in its place/.test(m.text))).toBe(true);
      expect(v.messages.some((m: any) => m.author === 'confirm')).toBe(true);
    } finally {
      await created.signal('cancel').catch(() => undefined);
      await deaf.signal('finish').catch(() => undefined);
    }
  }, 120_000);

  it("a forked Reviewer is told it reviews, and its respond_to_sub_task on this task is its decision", async () => {
    const t = await tasks('creator-fork-responds');
    await h.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(JSON.stringify({ stage: 'done', status: 'done' }), t.creator.id);
    // The fork keeps the creator's habit: it answers with the creator's tool.
    const created = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.created.id, args: [{
      ...input({ taskId: t.created.id, projectId: t.project.id, repo: t.repo, title: 'Created', prompt: 'Build it.\n@write a.txt :: one' }),
      confirm: { layers: [{ kind: 'agent', provider: 'mock', resumeFrom: { taskId: t.creator.id, role: 'do' }, live: true,
        prompt: `@instructed you are the REVIEWER of task #\n@tool respond_to_sub_task {"action":"confirm","child_task_id":"${t.created.id}"}` }] },
    }] });
    try {
      expect((await created.result()).stage).toBe('done');
      const v = await view(created);
      const said = v.messages.filter((m: any) => m.author === 'confirm').map((m: any) => m.text).join('\n');
      expect(said).toContain('instructed: you are the REVIEWER of task #');
      expect(said).toContain("respond_to_sub_task: You are this task's reviewer, so this is your decision on its Review: confirm_decision confirm.");
      const humanWaits = (await h.store.eventsOfType(t.created.id, 'view.updated')).filter((e: any) => e.payload?.waitingFor === 'human');
      expect(humanWaits).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
    }
  }, 120_000);

  it('the creator may still decide while its fork reviews: the first decision wins and the fork stops', async () => {
    const t = await tasks('creator-first-wins');
    const creator = await startCreator(t);
    await expect.poll(async () => (await h.store.getTask(t.creator.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    // It looks finished to the Review (its agent can still answer), so a fork
    // reviews, and takes its time.
    await h.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(JSON.stringify({ stage: 'done', status: 'done' }), t.creator.id);
    const created = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.created.id, args: [{
      ...input({ taskId: t.created.id, projectId: t.project.id, repo: t.repo, title: 'Created', prompt: 'Build it.\n@write a.txt :: one' }),
      confirm: { layers: [{ kind: 'agent', provider: 'mock', resumeFrom: { taskId: t.creator.id, role: 'do' }, live: true, prompt: '@sleep 120000' }] },
    }] });
    try {
      await expect.poll(async () => { const v = await view(created); return `${v.agentTurn?.role}/${v.agentTurn?.state}`; }, { timeout: 30_000 }).toBe('confirm/running');
      const reviewing = await view(created);
      expect(reviewing.reviewerTask).toBe(t.creator.id);
      // Its fork is this task's own Reviewer, deciding now: a person's Confirm would pass it unseen.
      expect(reviewing.waitingFor?.reviewerTask).toBeUndefined();
      expect(reviewing.actions.map((a: any) => a.name)).not.toContain('confirm');
      await creator.signal('followUp', { id: 'c1', role: 'user', ts: Date.now(), text: `@respond confirm ${t.created.id}` });
      expect((await created.result()).stage).toBe('done');
      const v = await view(created);
      expect(v.messages.some((m: any) => m.role === 'system' && /^Task #\d+ approved it\.$/.test(m.text))).toBe(true);
      expect(v.messages.some((m: any) => m.author === 'confirm' && /confirm_decision/.test(m.text))).toBe(false);
    } finally {
      await created.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it("a Reviewer that does not decide is asked once more, then the person is told it didn't decide", async () => {
    const t = await tasks('reviewer-undecided');
    const created = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.created.id, args: [{
      ...input({ taskId: t.created.id, projectId: t.project.id, repo: t.repo, title: 'Created', prompt: 'Build it.\n@write a.txt :: one' }),
      confirm: { layers: [{ kind: 'agent', provider: 'mock', prompt: '@say It looks right to me, but approval may sit with someone else.' }] },
    }] });
    try {
      await expect.poll(async () => (await view(created)).waitingFor?.kind, { timeout: 45_000 }).toBe('human');
      const v = await view(created);
      expect(v.stage).toBe('review');
      expect(v.waitingFor).toMatchObject({ summary: REVIEWER_UNDECIDED, detail: 'It looks right to me, but approval may sit with someone else.' });
      // Asked again exactly once, and it answered both times.
      expect(v.messages.filter((m: any) => m.text === REVIEWER_UNDECIDED_NOTE && m.to?.includes('agent:confirm'))).toHaveLength(1);
      expect(v.messages.filter((m: any) => m.author === 'confirm')).toHaveLength(2);
      expect((v.actions ?? []).some((a: any) => a.name === 'confirm' && a.enabled)).toBe(true);
      await created.signal('confirm');
      expect((await created.result()).stage).toBe('done');
    } finally {
      await created.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  // #1120 (2026-11-30 21:37): the CEO's turn had failed and it waited for its
  // retry (blocked in Do) when the Review began, so a fork of it reviewed at
  // once, took itself for the CEO receiving a report, ended without a
  // decision, and the Review fell to the owner without saying why.
  const startBlockedCreator = (t: Awaited<ReturnType<typeof tasks>>, prompt: string) =>
    h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.creator.id, args: [{
      ...input({ taskId: t.creator.id, projectId: t.project.id, repo: t.repo, title: 'Creator', prompt, resolveAgentEnabled: false }),
      // A permanent co-ordinator: a failed turn is retried after a backoff (here 90 s).
      coordinator: { wakeHours: 24 }, waitMinuteMs: 60_000,
    }] });
  const FORK_REPORT = 'The to-do v2 work is finished and its PR is open for review, so I have nothing left to do here.';
  const startReviewedByBlocked = (t: Awaited<ReturnType<typeof tasks>>, extra: Record<string, unknown> = {}) =>
    h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: t.created.id, args: [{
      ...input({ taskId: t.created.id, projectId: t.project.id, repo: t.repo, title: 'Created', prompt: 'Build it.\n@write a.txt :: one' }),
      // A fork that takes itself for the co-ordinator, as #1120's did.
      confirm: { layers: [{ kind: 'agent', provider: 'mock', resumeFrom: { taskId: t.creator.id, role: 'do' }, live: true, prompt: `@say ${FORK_REPORT}` }] },
      ...extra,
    }] });

  it('a creator stopped on a failed turn still gets the request, and decides once it is retried', async () => {
    const t = await tasks('creator-blocked-recovers');
    const creator = await startBlockedCreator(t, '@failonce agent_steps_pkey');
    await expect.poll(async () => { const v = (await h.store.getTask(t.creator.id))?.lastView; return `${v?.stage}/${v?.status}`; },
      { timeout: 30_000 }).toBe('do/blocked');
    const created = await startReviewedByBlocked(t);
    try {
      // Queued in its own conversation for its next turn: no fork reviews.
      await expect.poll(async () => asks(await view(creator), t.created.id).length, { timeout: 30_000 }).toBe(1);
      expect((await view(created)).waitingFor).toMatchObject({ kind: 'confirm', reviewerTask: t.creator.id });
      await creator.signal('followUp', { id: 'c1', role: 'user', ts: Date.now(), text: `@respond confirm ${t.created.id}` });
      expect((await created.result()).stage).toBe('done');
      const v = await view(created);
      expect(v.messages.some((m: any) => m.role === 'system' && /^Task #\d+ approved it\.$/.test(m.text))).toBe(true);
      expect(v.messages.some((m: any) => m.author === 'confirm')).toBe(false);
      const humanWaits = (await h.store.eventsOfType(t.created.id, 'view.updated')).filter((e: any) => e.payload?.waitingFor === 'human');
      expect(humanWaits).toEqual([]);
    } finally {
      await created.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  it("a creator that stays stopped is replaced by a fork told it is the REVIEWER; undecided twice, the person is told so", async () => {
    const t = await tasks('creator-blocked-stays');
    const creator = await startBlockedCreator(t, '@failworld agent_steps_pkey');
    await expect.poll(async () => { const v = (await h.store.getTask(t.creator.id))?.lastView; return `${v?.stage}/${v?.status}`; },
      { timeout: 30_000 }).toBe('do/blocked');
    const created = await startReviewedByBlocked(t, { liveReviewCheckMs: 1_000 });
    try {
      await expect.poll(async () => (await view(created)).waitingFor?.kind, { timeout: 60_000 }).toBe('human');
      const v = await view(created);
      // Asked first, in its own conversation.
      expect(asks(await view(creator), t.created.id)).toHaveLength(1);
      // Its fork was told whose role it has, then asked once more to decide.
      const toFork = v.messages.filter((m: any) => m.role === 'user' && m.to?.includes('agent:confirm')).map((m: any) => m.text);
      expect(toFork[0]).toMatch(/^Task #\d+ is stuck on a failed turn, so you review Task #\d+ "Created" in its place\. .*you are the REVIEWER of Task #\d+.*end by calling confirm_decision/);
      expect(toFork.slice(1)).toEqual([REVIEWER_UNDECIDED_NOTE]);
      expect(v.messages.filter((m: any) => m.author === 'confirm').map((m: any) => m.text)).toEqual([FORK_REPORT, FORK_REPORT]);
      // The person is told why it came to them, with the fork's report, and may Confirm.
      expect(v.waitingFor).toMatchObject({ kind: 'human', summary: REVIEWER_UNDECIDED, detail: FORK_REPORT, audience: ['@creator'] });
      expect((v.actions ?? []).some((a: any) => a.name === 'confirm' && a.enabled)).toBe(true);
    } finally {
      await created.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 150_000);

  // #1629 (2026-12-21): the CEO task held a Review for a day and its owner had
  // no Confirm to step in with.
  it('a person may still approve while the creator is asked: Confirm is offered, named, and the creator told', async () => {
    const t = await tasks('creator-person');
    const creator = await startCreator(t);
    await expect.poll(async () => (await h.store.getTask(t.creator.id))?.lastView?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const created = await startCreated(t);
    try {
      await expect.poll(async () => (await view(created)).waitingFor?.reviewerTask, { timeout: 30_000 }).toBe(t.creator.id);
      // Offered while the creator holds it, beside who holds it.
      const held = await view(created);
      expect(held.waitingFor.detail).toMatch(/^Task #\d+ reviews it$/);
      expect(held.actions.find((a: any) => a.name === 'confirm')).toMatchObject({ enabled: true });
      await expect.poll(async () => asks(await view(creator), t.created.id).length, { timeout: 10_000 }).toBe(1);
      await created.signal('confirm', { by: 'Ada Lovelace' });
      expect((await created.result()).stage).toBe('done');
      const done = await view(created);
      // No Reviewer ran: the person's approval passed the step, and says whose it was.
      expect(done.messages.some((m: any) => m.author === 'confirm')).toBe(false);
      expect(done.messages.filter((m: any) => m.role === 'system' && /confirmed it\.$|approved it\.$/.test(m.text)).map((m: any) => m.text))
        .toEqual(['Ada Lovelace confirmed it.']);
      // Its request is withdrawn in the creator's conversation.
      await expect.poll(async () => asks(await view(creator), t.created.id).length, { timeout: 20_000 }).toBe(2);
      const withdrawn = asks(await view(creator), t.created.id)[1];
      expect(withdrawn.to).toEqual(['agent:do']);
      expect(withdrawn.text).toMatch(/^Ada Lovelace confirmed Task #\d+ "Created" themselves: it no longer needs your review, and needs no answer\.$/);
      // Its late answer is dropped, neither failing nor acting a second time.
      await creator.signal('followUp', { id: 'late', role: 'user', ts: Date.now(), text: `@respond confirm ${t.created.id}\n@pause 30` });
      await expect.poll(async () => (await h.store.eventsOfType(t.creator.id, 'subtask.response_refused')).length, { timeout: 30_000 }).toBe(1);
      const after = await view(created);
      expect(after.stage).toBe('done');
      expect(after.messages.length).toBe(done.messages.length);
      expect((await view(creator)).status).not.toBe('failed');
    } finally {
      await created.signal('cancel').catch(() => undefined);
      await creator.signal('cancel').catch(() => undefined);
    }
  }, 120_000);
});
