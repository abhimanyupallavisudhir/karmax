import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { newId } from '../src/util/id.js';
import { bootPipelineHarness, pipelineGates, stopPipelineHarness, input, view } from './helpers/pipeline-harness.js';

/**
 * software-dev 1.27: one conversation with several agents. The Responder, the
 * Reviewers and agents called in with @ all speak in the task's one thread, each
 * reading it as it happened (the other speakers labelled) — never a templated
 * digest — and only one works at a time.
 */
describe('software-dev 1.27: one conversation, several agents (real Temporal + git, mock agent)', () => {
  let h: Harness;
  const gates = pipelineGates();
  beforeAll(async () => { h = await bootPipelineHarness(gates); }, 60_000);
  afterAll(() => stopPipelineHarness(h, gates));

  const start = (taskId: string, args: Record<string, unknown>) => h.client.workflow.start('softwareDev@1.27.0', {
    taskQueue: TASK_QUEUE, workflowId: taskId, args: [args],
  });
  const authored = (v: any) => v.messages.map((m: any) => (m.role === 'agent' ? (m.author ?? 'do') : m.role));

  it('the Agent asks, the Responder answers in the thread, the Reviewer reads both and confirms', async () => {
    const repo = await h.makeRepo('conversation');
    const taskId = newId('task');
    const handle = await start(taskId, {
      ...input({ taskId, repo, title: 'Conversation', prompt: 'Start.\n@write a.txt :: one\n@pause :: input' }),
      responder: { kind: 'agent', provider: 'mock', prompt: '@heard' },
      confirm: { layers: [{ kind: 'agent', provider: 'mock', prompt: '@heard\n@confirm confirm' }] },
    });
    expect((await handle.result()).stage).toBe('done');
    const v = await view(handle);
    // One thread: the request, the Agent, the Responder's answer, the Agent again
    // (the mock also commits after its first Open PR is refused), the Reviewer.
    const speakers = authored(v);
    expect(speakers.slice(0, 4)).toEqual(['user', 'do', 'responder', 'do']);
    expect(speakers.at(-1)).toBe('confirm');
    const answer = v.messages.find((m: any) => m.author === 'responder');
    const review = v.messages.find((m: any) => m.author === 'confirm');
    expect(answer.to).toEqual(['agent:do']);
    // Each agent read the others as labelled input, not a template.
    // ... with a digest of what the Agent did on the way.
    expect(answer.text).toContain('heard: user: Start. | user: Agent: (Wrote a.txt)');
    expect(review.text).toContain('user: Responder: heard:');
    expect(review.text).not.toContain('Recap: the task');
    expect(v.participants.map((p: any) => [p.key, p.label, p.messages])).toEqual([
      ['do', 'Agent', speakers.filter((a: string) => a === 'do').length], ['responder', 'Responder', 1], ['confirm', 'Reviewer', 1],
    ]);
    // No separate transcripts for the Responder or Reviewer any more.
    expect(v.transcripts.map((t: any) => t.role)).toEqual(['do']);
  });

  it('an agent called in at Review answers whoever called it and leaves the task in Review', async () => {
    const repo = await h.makeRepo('called-in');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'CalledIn', prompt: 'Do.\n@write a.txt :: one' }));
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    const mainTurns = authored(await view(handle)).filter((a: string) => a === 'do').length;
    await handle.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock' } }] });
    await handle.signal('followUp', { id: 'u-call', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Please look.\n@heard', to: ['agent:agent-1'] });
    await expect.poll(async () => authored(await view(handle)), { timeout: 20_000 }).toContain('agent-1');
    // Its reply lands before the Review wait is restored and republished.
    await expect.poll(async () => (await view(handle)).status, { timeout: 10_000 }).toBe('waiting');
    const v = await view(handle);
    expect(v.stage).toBe('review');
    expect(v.waitingFor).toMatchObject({ kind: 'human' });
    const reply = v.messages.find((m: any) => m.author === 'agent-1');
    expect(reply.text).toContain('user: Ann: Please look.');
    expect(reply.to).toEqual(['user:ann']);
    // The main agent was not woken.
    expect(authored(v).filter((a: string) => a === 'do')).toHaveLength(mainTurns);
    expect(v.participants.find((p: any) => p.key === 'agent-1')).toMatchObject({ label: 'Agent 1', role: 'agent', state: 'idle' });
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
  });

  it('an agent called while the Agent works waits for its turn to end, and does not wake the Agent', async () => {
    const repo = await h.makeRepo('queued');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'Queued', prompt: 'Work.\n@sleep 2500\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await handle.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock' } }] });
    await handle.signal('followUp', { id: 'u-queue', role: 'user', ts: Date.now(), text: 'Have a look.\n@heard', to: ['agent:agent-1'] });
    await expect.poll(async () => (await view(handle)).participants?.find((p: any) => p.key === 'agent-1')?.state, { timeout: 10_000 })
      .toBe('queued');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await expect.poll(async () => authored(await view(handle)), { timeout: 20_000 }).toContain('agent-1');
    const v = await view(handle);
    // The Agent's reply answers only what it was given; the message for Agent 1
    // follows it, then Agent 1's answer, before anything else happens. The
    // message for Agent 1 never woke the Agent (the rest is its Open PR repair).
    expect(authored(v).slice(0, 4)).toEqual(['user', 'do', 'user', 'agent-1']);
    expect(v.messages[1].text).toContain('wrote a.txt');
    expect(v.messages[1].text).not.toContain('Have a look');
    expect(v.messages.slice(4).every((m: any) => m.author !== 'agent-1' && !m.text.includes('Have a look'))).toBe(true);
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
  });

  it('stopping a queued agent and the working Agent, like Ctrl+C, leaves the task waiting for the next message', async () => {
    const repo = await h.makeRepo('stopped');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'Stopped', prompt: 'Work.\n@sleep 4000\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).participants?.find((p: any) => p.key === 'do')?.state, { timeout: 20_000 }).toBe('running');
    await handle.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock' } }] });
    await handle.signal('followUp', { id: 'u-stop', role: 'user', ts: Date.now(), text: 'Have a look.\n@heard', to: ['agent:agent-1'] });
    await expect.poll(async () => (await view(handle)).participants?.find((p: any) => p.key === 'agent-1')?.state, { timeout: 10_000 })
      .toBe('queued');
    // A queued agent does not run.
    await handle.signal('stopAgent', { key: 'agent-1', by: 'user:ann', byLabel: 'Ann' });
    await expect.poll(async () => (await view(handle)).participants?.find((p: any) => p.key === 'agent-1')?.state, { timeout: 10_000 })
      .toBe('idle');
    // The working Agent's turn ends now, and it waits for whoever stopped it.
    await handle.signal('stopAgent', { key: 'do', by: 'user:ann', byLabel: 'Ann' });
    await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 10_000 })
      .toMatchObject({ kind: 'human', audience: ['user:ann'], detail: 'Stopped. Send a message to continue.' });
    let v = await view(handle);
    expect(v.stage).toBe('do');
    expect(v.participants.map((p: any) => p.state)).toEqual(['idle', 'idle']);
    expect(v.messages.filter((m: any) => m.role === 'system').map((m: any) => m.text)).toEqual(['Ann stopped Agent 1.', 'Ann stopped Agent 0.']);
    expect(authored(v)).not.toContain('do');
    // Nothing runs until someone writes to it; then it carries on.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect((await view(handle)).waitingFor?.kind).toBe('human');
    await handle.signal('followUp', { id: 'u-go', role: 'user', ts: Date.now(), text: 'Carry on.\n@heard' });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    v = await view(handle);
    expect(authored(v)).not.toContain('agent-1');
    // It reads what it was working on, that it was stopped, and the new message.
    expect(v.messages.find((m: any) => m.author === undefined && m.role === 'agent')?.text)
      .toContain('heard: user: Work. | user: Have a look. | system: Ann stopped Agent 1. | system: Ann stopped Agent 0. | user: Carry on.');
    await handle.signal('cancel');
    await handle.result();
  }, 60_000);

  it('Open PR after stopping the Agent returns the proposal to Review at once, without another turn (#659)', async () => {
    const repo = await h.makeRepo('stopped-open-pr');
    const taskId = newId('task');
    const handle = h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: taskId,
      args: [input({ taskId, repo, title: 'StoppedOpenPr', prompt: 'Do.\n@write a.txt :: one' })] });
    const started = await handle;
    await expect.poll(async () => (await view(started)).stage, { timeout: 20_000 }).toBe('review');
    // A message in Review returns it to Do; the person thinks better of it and stops the Agent.
    await started.signal('followUp', { id: 'u-more', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Also start on the next thing.\n@sleep 4000\n@write b.txt :: two' });
    await expect.poll(async () => (await view(started)).participants?.find((p: any) => p.key === 'do')?.state, { timeout: 20_000 })
      .toBe('running');
    await started.signal('stopAgent', { key: 'do', by: 'user:ann', byLabel: 'Ann' });
    await expect.poll(async () => (await view(started)).waitingFor?.detail, { timeout: 10_000 })
      .toBe('Stopped. Send a message to continue.');
    const turns = authored(await view(started)).filter((a: string) => a === 'do').length;
    // "Return to Review & Confirm": the proposal as it stands, no turn first.
    await started.signal('openPr', { userId: 'ann' });
    await expect.poll(async () => (await view(started)).stage, { timeout: 20_000 }).toBe('review');
    let v = await view(started);
    expect(v.agentTurn?.state).not.toBe('running');
    expect(authored(v).filter((a: string) => a === 'do')).toHaveLength(turns);
    // The message it never answered still reaches it next time it runs.
    await started.signal('followUp', { id: 'u-after', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), text: 'What did I ask?\n@heard' });
    await expect.poll(async () => authored(await view(started)).filter((a: string) => a === 'do').length, { timeout: 30_000 })
      .toBeGreaterThan(turns);
    v = await view(started);
    expect(v.messages.filter((m: any) => m.role === 'agent' && !m.author).at(-1)?.text)
      .toContain('Also start on the next thing.');
    await started.signal('cancel');
    await started.result();
  }, 90_000);

  it('a Confirm sent while the Reviewer works approves neither its step nor the human one after it', async () => {
    const repo = await h.makeRepo('reviewer-then-human');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: taskId, args: [{
      ...input({ taskId, repo, title: 'TwoSteps', prompt: 'Do.\n@write a.txt :: one' }),
      confirm: { layers: [{ kind: 'agent', provider: 'mock', prompt: '@sleep 3000\n@confirm confirm' }, { kind: 'human', audience: ['@creator'] }] },
    }] });
    await expect.poll(async () => (await view(handle)).participants?.find((p: any) => p.key === 'confirm')?.state, { timeout: 30_000 })
      .toBe('running');
    // Not offered while the Reviewer decides; one sent anyway is not the human step's.
    expect((await view(handle)).actions.map((a: any) => a.name)).not.toContain('confirm');
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('human');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const v = await view(handle);
    expect(v.stage).toBe('review');
    expect(v.actions.map((a: any) => a.name)).toContain('confirm');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
  }, 90_000);

  it('a failure automatic recovery cannot fix keeps its stage and asks the task’s people, not an Escalated stage', async () => {
    const repo = await h.makeRepo('failing');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'Failing', prompt: '@failworld the compiler exploded', resolveAgentEnabled: false }));
    await expect.poll(async () => (await view(handle)).status, { timeout: 30_000 }).toBe('blocked');
    const v = await view(handle);
    expect(v.stage).toBe('do');
    expect(v.waitingFor).toMatchObject({ kind: 'human', reason: 'error', audience: ['@creator'] });
    expect(v.error).toContain('the compiler exploded');
    expect(v.actions.map((a: any) => a.name)).toContain('retry');
    await handle.signal('cancel');
    await handle.result();
  });

  it("a Reviewer's revise limit hands the Review to people after that many rounds in a row", async () => {
    const repo = await h.makeRepo('revise-loop');
    const taskId = newId('task');
    const handle = await start(taskId, {
      ...input({ taskId, repo, title: 'ReviseLoop', prompt: 'Do.\n@write a.txt :: x\n@run git add -A && git commit -qm x' }),
      confirm: { layers: [{ kind: 'agent', provider: 'mock', prompt: '@confirm revise :: not yet', maxRevisions: 3 }] },
    });
    await expect.poll(async () => (await view(handle)).waitingFor?.detail, { timeout: 90_000 })
      .toMatch(/Reviewer asked for changes 3 times/);
    const v = await view(handle);
    expect(v.stage).toBe('review');
    expect(v.waitingFor).toMatchObject({ kind: 'human', audience: ['@creator'] });
    expect(v.messages.filter((m: any) => m.author === 'confirm')).toHaveLength(3);
    await handle.signal('cancel');
    await handle.result();
  }, 120_000);

  it('an agent called while the Agent is paused runs at once, and the pause goes on', async () => {
    const repo = await h.makeRepo('paused');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'Paused', prompt: 'Wait for it.\n@pause 6', waitMinuteMs: 2_000 }));
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const until = (await view(handle)).waitingFor.until;
    await handle.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock' } }] });
    await handle.signal('followUp', { id: 'u-paused', role: 'user', ts: Date.now(), text: 'Quick check.\n@heard', to: ['agent:agent-1'] });
    await expect.poll(async () => authored(await view(handle)), { timeout: 10_000 }).toContain('agent-1');
    // Still the same pause: the Agent was not resumed early.
    await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 10_000 }).toMatchObject({ kind: 'timer', until });
    expect(authored(await view(handle)).filter((a: string) => a === 'do')).toHaveLength(1);
    // When it ends, the Agent resumes as it would have.
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => /6-minute pause is over/.test(m.text)), { timeout: 30_000 }).toBe(true);
    await handle.signal('cancel');
    await handle.result();
  }, 60_000);

  /** #533: a person answered a sub-task's question, and its answer went only to
   * its parent, which relayed it back. A reply goes to who spoke to the agent. */
  it("a sub-task's reply to a person goes to that person, and its parent is told it did", async () => {
    const repo = await h.makeRepo('subtask-reply');
    const taskId = newId('task');
    const handle = await start(taskId, { ...input({ taskId, repo, title: 'SubReply', prompt: 'Set it up.\n@incomplete' }),
      parentTaskId: newId('task') });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('parent');
    const first = (await view(handle)).messages.find((m: any) => m.role === 'agent');
    expect(first.to).toBeUndefined();
    await handle.signal('followUp', { id: 'u-bea', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(),
      text: 'A. Give me exact steps.\n@incomplete' });
    await expect.poll(async () => (await view(handle)).messages.at(-1), { timeout: 20_000 })
      .toMatchObject({ role: 'agent', to: ['user:bea'] });
    // It waits for an answer, so Bea is asked, not just told.
    await expect.poll(async () => (await h.store.eventsOfType(taskId, ['task.mentioned'])).map((e: any) => e.payload), { timeout: 10_000 })
      .toEqual([expect.not.objectContaining({ ask: false })]);
    expect((await h.store.eventsOfType(taskId, ['task.mentioned']))[0]?.payload.recipients).toEqual(['user:bea']);
    // Still the parent's to manage: the sub-task waits on it, as before.
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 10_000 }).toBe('parent');
    await handle.signal('cancel');
    await handle.result();
  });

  /** pramana#91: a sub-task answered its owner, then paused on its own job;
   * the reply was an ask, so the task stayed in their For me after they read it. */
  it("a sub-task's reply to a person is news, not an ask, when it then pauses", async () => {
    const repo = await h.makeRepo('subtask-pause-reply');
    const taskId = newId('task');
    const handle = await start(taskId, { ...input({ taskId, repo, title: 'SubPauseReply', prompt: 'Set it up.\n@incomplete' }),
      parentTaskId: newId('task'), waitMinuteMs: 60_000 });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('parent');
    await handle.signal('followUp', { id: 'u-bea', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(),
      text: 'Was it uploaded?\n@pause 30' });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    expect((await view(handle)).messages.at(-1)).toMatchObject({ role: 'agent', to: ['user:bea'] });
    expect((await h.store.eventsOfType(taskId, ['task.mentioned'])).map((e: any) => e.payload))
      .toEqual([expect.objectContaining({ recipients: ['user:bea'], ask: false })]);
    await handle.signal('cancel');
    await handle.result();
  });

  it("a sub-task's reply to a person who interrupted its pause is news, and the pause goes on", async () => {
    const repo = await h.makeRepo('subtask-interrupt-reply');
    const taskId = newId('task');
    // The current version: a pause goes on after the turn that answers a message.
    const handle = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: taskId,
      args: [{ ...input({ taskId, repo, title: 'SubInterruptReply', prompt: 'Build.\n@pause 30' }),
        parentTaskId: newId('task'), waitMinuteMs: 60_000 }] });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const until = (await view(handle)).waitingFor.until;
    await handle.signal('followUp', { id: 'u-bea', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(),
      text: 'How is it going?\n@incomplete' });
    await expect.poll(async () => (await view(handle)).messages.at(-1), { timeout: 20_000 })
      .toMatchObject({ role: 'agent', to: ['user:bea'] });
    await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 10_000 }).toMatchObject({ kind: 'timer', until });
    expect((await h.store.eventsOfType(taskId, ['task.mentioned'])).map((e: any) => e.payload))
      .toEqual([expect.objectContaining({ recipients: ['user:bea'], ask: false })]);
    await handle.signal('cancel');
    await handle.result();
  });

  it('a question answering a person is asked of them too, not only of the task’s usual audience', async () => {
    const repo = await h.makeRepo('ask-speaker');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'AskSpeaker', prompt: 'Which colour?\n@pause :: input' }));
    await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 20_000 }).toMatchObject({ kind: 'human', audience: ['@creator'] });
    await handle.signal('followUp', { id: 'u-bea', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(),
      text: 'Blue, if it is for the launch?\n@pause :: input' });
    await expect.poll(async () => (await view(handle)).waitingFor?.audience, { timeout: 20_000 }).toEqual(['@creator', 'user:bea']);
    // Bea is asked by the wait itself; no separate mention.
    expect(await h.store.eventsOfType(taskId, ['task.mentioned'])).toEqual([]);
    await handle.signal('cancel');
    await handle.result();
  });

  /** krmax#752: the Agent said "waiting on the tests, then I'll open the PR"
   * and paused on its job; tavya put that in its owner's For me as "Mentioned",
   * so such replies came to mention nobody, the agent to notify. Agents didn't:
   * on pramana#231 answers to the owner's questions reached nobody (0 of 143
   * such replies in a week were notified). A reply the task goes on from
   * without asking is news to the people it answers: listed until read,
   * ringing nothing, replaced by a later ask. */
  it('a reply to a person reaches them as news when the Agent then pauses', async () => {
    const repo = await h.makeRepo('pause-reply');
    const taskId = newId('task');
    const handle = await start(taskId, { ...input({ taskId, repo, title: 'PauseReply', prompt: 'Start.\n@incomplete' }), waitMinuteMs: 60_000 });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('human');
    await handle.signal('followUp', { id: 'u-bea', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(),
      text: 'Why is pigeon missing?\n@pause 30' });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const reply = (await view(handle)).messages.at(-1);
    expect(reply).toMatchObject({ role: 'agent', text: expect.stringContaining('Pausing for 30 min'), to: ['user:bea'] });
    expect((await h.store.eventsOfType(taskId, ['task.mentioned'])).map((e: any) => e.payload))
      .toEqual([expect.objectContaining({ recipients: ['user:bea'], by: 'agent:do', messageId: reply.id, ask: false })]);
    await handle.signal('cancel');
    await handle.result();
  });

  it('a reply to a person who interrupted the Agent’s pause is news, and the pause goes on', async () => {
    const repo = await h.makeRepo('interrupt-reply');
    const taskId = newId('task');
    // The current version: a pause goes on after the turn that answers a message.
    const handle = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: taskId,
      args: [{ ...input({ taskId, repo, title: 'InterruptReply', prompt: 'Build.\n@pause 30' }), waitMinuteMs: 60_000 }] });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    const until = (await view(handle)).waitingFor.until;
    expect(await h.store.eventsOfType(taskId, ['task.mentioned'])).toEqual([]);
    await handle.signal('followUp', { id: 'u-bea', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(),
      text: 'How is it going?\n@incomplete' });
    await expect.poll(async () => (await view(handle)).messages.at(-1), { timeout: 20_000 })
      .toMatchObject({ role: 'agent', to: ['user:bea'] });
    // The same pause, to its deadline (re-derived from the minutes left, so within a few ms).
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 10_000 }).toBe('timer');
    expect(Math.abs((await view(handle)).waitingFor.until - until)).toBeLessThan(1_000);
    expect((await h.store.eventsOfType(taskId, ['task.mentioned'])).map((e: any) => e.payload))
      .toEqual([expect.objectContaining({ recipients: ['user:bea'], ask: false })]);
    await handle.signal('cancel');
    await handle.result();
  });

  it('a reply to a person reaches them as news when the Agent then waits on its sub-tasks', async () => {
    const repo = await h.makeRepo('subtasks-reply');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'SubtasksReply', prompt: 'Start.\n@incomplete' }));
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('human');
    await handle.signal('followUp', { id: 'u-bea', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(),
      text: 'Split it up.\n@subtask Child :: Work.\\n@sleep 60000\n@wait' });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('subtask');
    expect((await view(handle)).messages.findLast((m: any) => m.role === 'agent').to).toEqual(['user:bea']);
    expect((await h.store.eventsOfType(taskId, ['task.mentioned'])).map((e: any) => e.payload))
      .toEqual([expect.objectContaining({ recipients: ['user:bea'], ask: false })]);
    await handle.signal('cancel');
    await handle.result();
  }, 60_000);

  it('a reply whose turn goes to Review is news to whoever Review does not ask', async () => {
    const repo = await h.makeRepo('review-reply');
    const taskId = newId('task');
    // Since 1.30 a turn that asks nothing is its report: Review, which asks the creator.
    const handle = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: taskId,
      args: [input({ taskId, repo, title: 'ReviewReply', prompt: 'Start.\n@incomplete' })] });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    expect(await h.store.eventsOfType(taskId, ['task.mentioned'])).toEqual([]);
    await handle.signal('followUp', { id: 'u-bea', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(),
      text: 'Which one is it?\n@say The second.\n@incomplete' });
    await expect.poll(async () => (await view(handle)).messages.at(-1), { timeout: 20_000 })
      .toMatchObject({ role: 'agent', text: 'The second.', to: ['user:bea'] });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    expect((await h.store.eventsOfType(taskId, ['task.mentioned'])).map((e: any) => e.payload))
      .toEqual([expect.objectContaining({ recipients: ['user:bea'], ask: false })]);
    await handle.signal('cancel');
    await handle.result();
  });

  it('a needs_input pause answering a person asks them too', async () => {
    const repo = await h.makeRepo('pause-ask');
    const taskId = newId('task');
    const handle = await start(taskId, { ...input({ taskId, repo, title: 'PauseAsk', prompt: 'Start.\n@incomplete' }), waitMinuteMs: 60_000 });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('human');
    await handle.signal('followUp', { id: 'u-bea', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(),
      text: 'Go ahead.\n@pause 30 :: input -- Which URL style?' });
    await expect.poll(async () => (await view(handle)).waitingFor?.audience, { timeout: 20_000 }).toEqual(['@creator', 'user:bea']);
    // Bea is asked by the wait itself; no separate mention.
    expect(await h.store.eventsOfType(taskId, ['task.mentioned'])).toEqual([]);
    // #1060: the question is said in the conversation, once, as the Agent's, and
    // stays there after Bea's answer ends the wait.
    expect((await view(handle)).messages.filter((m: any) => m.text === 'Which URL style?')).toEqual([
      expect.objectContaining({ role: 'agent' })]);
    await handle.signal('followUp', { id: 'u-bea-2', role: 'user', author: 'user:bea', authorLabel: 'Bea', ts: Date.now(), text: 'Slugs.\n@incomplete' });
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.id === 'u-bea-2'), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await view(handle)).waitingFor?.detail, { timeout: 20_000 }).not.toBe('Which URL style?');
    expect((await view(handle)).messages.filter((m: any) => m.text === 'Which URL style?')).toHaveLength(1);
    await handle.signal('cancel');
    await handle.result();
  });

  it('shows a bad form in a final message as refused, and tells the agent at its next turn', async () => {
    const repo = await h.makeRepo('refused-form');
    const taskId = newId('task');
    const bad = '{"fields":[{"name":"who"}],"save":{"path":"/api/organizations/o/members"}}';
    const handle = await start(taskId, input({ taskId, repo, title: 'Refused form',
      prompt: `Start.\n@say Who should own it?\\n\\n\`\`\`form\\n${bad}\\n\`\`\`\n@incomplete` }));
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('human');
    const asked = (await view(handle)).messages.filter((m: any) => m.role === 'agent').at(-1);
    expect(asked.text).toBe(`Who should own it?\n\n\`\`\`form-refused\nForm not shown: save POST /api/organizations/o/members isn't an allowed settings route.\n${bad}\n\`\`\``);
    await handle.signal('followUp', { id: 'u-1', role: 'user', author: 'user:ann', ts: Date.now(), text: 'Me.\n@heardlast\n@incomplete' });
    await expect.poll(async () => (await view(handle)).messages.filter((m: any) => m.role === 'agent').length, { timeout: 20_000 }).toBe(2);
    expect((await view(handle)).messages.at(-1).text).toContain("(Your last message's form was not shown to anyone (the form: save POST /api/organizations/o/members isn't an allowed settings route; allowed: POST /api/projects/:project/secrets,");
    // Told once.
    await handle.signal('followUp', { id: 'u-2', role: 'user', author: 'user:ann', ts: Date.now(), text: 'And?\n@heardlast\n@incomplete' });
    await expect.poll(async () => (await view(handle)).messages.filter((m: any) => m.role === 'agent').length, { timeout: 20_000 }).toBe(3);
    expect((await view(handle)).messages.at(-1).text).not.toContain('form was not shown');
    await handle.signal('cancel');
    await handle.result();
  });

  it('escalating a pending request redirects it to other people without interrupting the task', async () => {
    const repo = await h.makeRepo('redirect');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'Redirect', prompt: 'Which colour?\n@incomplete' }));
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('human');
    const agentTurns = authored(await view(handle)).filter((a: string) => a === 'do').length;
    // The asking agent's new wording is said in the conversation, once, waking nobody.
    const reworded = { id: 'ask-reworded', role: 'agent', author: 'do', to: ['user:bea'], text: 'Bea knows the brand colours.', ts: Date.now() };
    await handle.signal('reroute', { audience: ['user:bea'], detail: 'Bea knows the brand colours.', message: reworded });
    await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 10_000 })
      .toMatchObject({ kind: 'human', audience: ['user:bea'], detail: 'Bea knows the brand colours.' });
    await handle.signal('reroute', { audience: ['user:bea'], detail: 'Bea knows the brand colours.', message: { ...reworded, id: 'ask-again' } });
    await handle.signal('reroute', { audience: ['user:bea'], detail: 'Bea knows the brand colours.', message: reworded });
    await expect.poll(async () => (await view(handle)).messages.filter((m: any) => m.text === reworded.text), { timeout: 10_000 })
      .toEqual([expect.objectContaining({ id: 'ask-reworded', role: 'agent', author: 'do', to: ['user:bea'] })]);
    const said = await view(handle);
    expect(said.status).toBe('waiting');
    expect(authored(said).filter((a: string) => a === 'do')).toHaveLength(agentTurns + 1);
    expect(said.agentTurn?.state).not.toBe('running');
    await handle.signal('followUp', { id: 'u-answer', role: 'user', author: 'user:bea', ts: Date.now(), text: 'Blue.' });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    await handle.signal('cancel');
    await handle.result();
  });
});
