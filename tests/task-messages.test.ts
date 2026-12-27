import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Harness } from './helpers/harness.js';
import { bootPipelineHarness, pipelineGates, stopPipelineHarness, view } from './helpers/pipeline-harness.js';

/**
 * The conversation API people and agents share (software-dev 1.27): a message
 * names its recipients — agents of the task are called, people are notified —
 * and an agent's `notify` and a person's follow-up are the same operation.
 * Escalating a request the task already waits on redirects it.
 */
describe('task messages, mentions, notify and escalation (real Temporal + git, mock agent)', () => {
  let h: Harness;
  const gates = pipelineGates();
  let human: string;
  let organizationId: string;
  beforeAll(async () => {
    h = await bootPipelineHarness(gates);
    human = (await h.tokens.mintPrincipal('user:a', ['*'])).token;
    organizationId = (await h.store.listOrganizations()).find((o) => o.kind === 'personal')?.id ?? 'org_personal';
    await h.store.setOrganizationMembership(organizationId, 'b', 'member');
  }, 60_000);
  afterAll(() => stopPipelineHarness(h, gates));

  const project = async (name: string) => h.store.createProject(name, {
    repos: [await h.makeRepo(name)], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false,
  });
  const inbox = async (userId: string, taskId: string) => (await h.store.listInbox(userId, organizationId))
    .filter((row) => row.taskId === taskId).map((row) => ({ kind: row.kind, actionable: row.actionable }));

  it('calls a new agent into a task at Review, which answers its caller there', async () => {
    const p = await project('messages-call');
    const task = await h.api.createTask(human, { projectId: p.id, workflow: 'software-dev', prompt: 'Do.\n@write a.txt :: x' });
    const handle = h.client.workflow.getHandle(task.id);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');

    await expect(h.api.postTaskMessage(human, task.id, { text: 'hi', to: ['agent:agent-1'] }))
      .rejects.toThrow(/not an agent on this task/);
    await expect(h.api.postTaskMessage(human, task.id, { text: 'hi', to: ['agent:agent-7'], agents: { 'agent-7': { provider: 'mock' } } }))
      .rejects.toThrow(/use agent-1/);

    const posted = await h.api.postTaskMessage(human, task.id, {
      text: 'Check this.\n@heard', to: ['agent:agent-1'], agents: { 'agent-1': { provider: 'mock' } },
    });
    expect(posted.message).toMatchObject({ author: 'user:a', to: ['agent:agent-1'] });
    expect((await h.store.getTask(task.id))?.params['agent:agent-1']).toMatchObject({ provider: 'mock' });
    await expect.poll(async () => (await view(handle)).messages.find((m: any) => m.author === 'agent-1'), { timeout: 20_000 })
      .toMatchObject({ role: 'agent', to: ['user:a'] });
    const v = await view(handle);
    expect(v.stage).toBe('review');
    // The caller is told the agent answered. They are already asked to review
    // this task, and a mention never displaces that stronger ask. The agent's
    // turn lifted the Review wait and the mention is recorded before the view
    // restoring it is published, so the inbox settles a moment after the event.
    await expect.poll(async () => (await h.store.eventsOfType(task.id, ['task.mentioned'])).map((e: any) => e.payload.recipients), { timeout: 10_000 })
      .toContainEqual(['user:a']);
    await expect.poll(() => inbox('a', task.id), { timeout: 10_000 }).toEqual([{ kind: 'review-requested', actionable: true }]);
  });

  // so-arena#6: the message box's recipient chip and the text's own mention
  // must not disagree. A person's words that start with an agent's mention are
  // for the agents they mention — the console reads them by the same rules
  // (web/recipients.js) — whatever else `to` says; otherwise `to` decides.
  it("a person's message that starts with an agent's mention goes to the agents it mentions", async () => {
    const p = await project('messages-leading-mention');
    const task = await h.api.createTask(human, { projectId: p.id, workflow: 'software-dev', prompt: 'Do.\n@write a.txt :: x' });
    const handle = h.client.workflow.getHandle(task.id);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    await h.api.postTaskMessage(human, task.id, { text: 'Look.', to: ['agent:agent-1'], agents: { 'agent-1': { provider: 'mock' } } });
    // The server names the task's agents as its saved view lists them.
    await expect.poll(async () => (await h.store.getTask(task.id))?.lastView?.participants?.some((x: any) => x.key === 'agent-1'), { timeout: 20_000 }).toBe(true);

    const to = async (text: string, sent: string[]) => (await h.api.postTaskMessage(human, task.id, { text, to: sent })).message?.to;
    expect(await to('@Agent 1 take over the rewrite', ['agent:do'])).toEqual(['agent:agent-1']);
    expect(await to('@agent 0 and @Agent 1, compare notes', ['agent:agent-1'])).toEqual(['agent:do', 'agent:agent-1']);
    expect(await to('@Agent 1 look, Bea too', ['agent:do', 'user:b'])).toEqual(['agent:agent-1', 'user:b']);
    // Not at the start: whom `to` names (the chip), mentions in the text as sent.
    expect(await to('Ask @Agent 1 about it', ['agent:do', 'agent:agent-1'])).toEqual(['agent:do', 'agent:agent-1']);
    expect(await to('Plain words', ['agent:agent-1'])).toEqual(['agent:agent-1']);
    // An agent this task does not have is no mention ("@Agent 7" is not the main agent).
    expect(await to('@Agent 7 hello', ['agent:agent-1'])).toEqual(['agent:agent-1']);
    await h.client.workflow.getHandle(task.id).signal('cancel').catch(() => undefined);
  });

  it('mentions people without waking the agent, and answering a mention discharges it', async () => {
    const p = await project('messages-mention');
    const task = await h.api.createTask(human, { projectId: p.id, workflow: 'software-dev', prompt: 'Do.\n@write a.txt :: x' });
    const handle = h.client.workflow.getHandle(task.id);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    const agentMessages = (await view(handle)).messages.filter((m: any) => m.role === 'agent').length;

    await expect(h.api.postTaskMessage(human, task.id, { text: 'hi', to: ['user:nobody'] })).rejects.toThrow(/does not resolve/);
    await h.api.postTaskMessage(human, task.id, { text: 'Bea, have a look', to: ['user:b'] });
    await expect.poll(() => inbox('b', task.id), { timeout: 10_000 }).toContainEqual({ kind: 'mentioned', actionable: true });
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.text === 'Bea, have a look'), { timeout: 10_000 }).toBe(true);
    const v = await view(handle);
    expect(v.stage).toBe('review');
    expect(v.messages.filter((m: any) => m.role === 'agent')).toHaveLength(agentMessages);

    const bea = (await h.tokens.mintPrincipal('user:b', ['*'])).token;
    await h.api.postTaskMessage(bea, task.id, { text: 'Looks fine to me.', to: ['user:a'] });
    await expect.poll(() => inbox('b', task.id), { timeout: 10_000 }).not.toContainEqual({ kind: 'mentioned', actionable: true });
  });

  it("an agent's notify tells people now and is said in the conversation", async () => {
    const p = await project('messages-notify');
    const task = await h.api.createTask(human, { projectId: p.id, workflow: 'software-dev', prompt: 'Do.\n@write a.txt :: x' });
    const handle = h.client.workflow.getHandle(task.id);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    const agent = (await h.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', participant: 'do', principal: 'user:a',
      projectId: p.id, ceiling: ['*'], grantorCaps: ['*'] })).token;
    // The agent is told who it reached and through what, not just the selectors it named (#1456).
    const told = await h.api.notify(agent, { to: ['user:b'], message: 'Deploy window starts at 3.', urgency: 'critical' });
    expect(told).toMatchObject({ notified: ['user:b'], reached: [expect.stringMatching(/: nothing can alert them \(no device of theirs has notifications on; email off\)/)],
      note: expect.stringMatching(/No device can alert them now/) });
    await expect.poll(() => inbox('b', task.id), { timeout: 10_000 }).toContainEqual({ kind: 'mentioned', actionable: true });
    await h.store.savePushSubscription('b', { endpoint: 'https://fcm.googleapis.com/fcm/send/bea', keys: { p256dh: 'k', auth: 'a' } });
    const pushed = await h.api.notify(agent, { to: ['user:b'], message: 'Starting now.', urgency: 'critical' });
    expect(pushed.reached).toEqual([expect.stringMatching(/: push to 1 device$/)]);
    expect(pushed.note).toBeUndefined();
    await expect.poll(async () => (await view(handle)).messages.find((m: any) => m.text === 'Deploy window starts at 3.'), { timeout: 10_000 })
      .toMatchObject({ role: 'agent', author: 'do', to: ['user:b'] });
  });

  it("an agent's notify calls in a new agent forked from another task's agent, which hears both conversations", async () => {
    const p = await project('messages-notify-fork');
    const source = await h.api.createTask(human, { projectId: p.id, workflow: 'software-dev', prompt: 'The codeword is heron.\n@write a.txt :: x' });
    await expect.poll(async () => (await view(h.client.workflow.getHandle(source.id))).stage, { timeout: 20_000 }).toBe('review');
    const task = await h.api.createTask(human, { projectId: p.id, workflow: 'software-dev', prompt: 'Do.\n@write b.txt :: y' });
    const handle = h.client.workflow.getHandle(task.id);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    const agent = (await h.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', participant: 'do', principal: 'user:a',
      projectId: p.id, ceiling: ['*'], grantorCaps: ['*'] })).token;
    await expect(h.api.notify(agent, { message: 'Anyone?' })).rejects.toThrow(/at least one recipient/);

    const sourceNum = (await h.store.getTask(source.id))?.num;
    const sent = await h.api.notify(agent, {
      message: `What was the codeword?\n@heard\n@instructed forked from task #${sourceNum}'s Agent`,
      agents: [{ provider: 'mock', resumeFrom: { taskId: source.id } }],
    });
    expect(sent.message).toMatchObject({ role: 'agent', author: 'do', to: ['agent:agent-1'] });
    expect((await h.store.getTask(task.id))?.params['agent:agent-1']).toMatchObject({ provider: 'mock', resumeFrom: { taskId: source.id } });
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.author === 'agent-1'), { timeout: 20_000 }).toBe(true);
    const reply = (await view(handle)).messages.find((m: any) => m.author === 'agent-1');
    // Its own past (the source agent's conversation) first, then this task's
    // conversation as it happened, the other speakers labelled.
    expect(reply.text).toMatch(/heard: user: The codeword is heron\..* \| agent: .*\| user: .*Do\..*\| user: Agent 0: What was the codeword\?/);
    expect(reply.text).toContain(`instructed: forked from task #${sourceNum}'s Agent`);
    await expect.poll(async () => (await h.store.eventsOfType(task.id, ['session.forked'])).map((e: any) => e.payload.from), { timeout: 10_000 })
      .toContainEqual({ taskId: source.id });
    // It answers its caller, which wakes the main agent.
    expect(reply).toMatchObject({ role: 'agent', to: ['agent:do'] });

    // A second call resumes its own session rather than forking the source again.
    await h.api.notify(agent, { message: 'And now?', to: ['agent:agent-1'] });
    await expect.poll(async () => (await view(handle)).messages.filter((m: any) => m.author === 'agent-1').length, { timeout: 20_000 }).toBe(2);
    expect(await h.store.eventsOfType(task.id, ['session.forked'])).toHaveLength(1);
  });

  it("a helper agent's escalate_to_human asks people in the thread instead of holding the task", async () => {
    const p = await project('messages-helper-ask');
    const task = await h.api.createTask(human, { projectId: p.id, workflow: 'software-dev', prompt: 'Do.\n@write a.txt :: x' });
    const handle = h.client.workflow.getHandle(task.id);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    const runId = (await handle.describe()).runId;
    const helper = (await h.tokens.mint({ taskId: task.id, profileId: 'agent', role: 'agent', participant: 'agent-1', principal: 'user:a',
      projectId: p.id, ceiling: ['*'], grantorCaps: ['*'] })).token;
    const asked = await h.api.escalateToHuman(helper, { audience: ['user:b'], message: 'Which region should I test?' }) as any;
    expect(asked.note).toMatch(/End your turn/);
    await expect.poll(() => inbox('b', task.id), { timeout: 10_000 }).toContainEqual({ kind: 'mentioned', actionable: true });
    await expect.poll(async () => (await view(handle)).messages.find((m: any) => m.text === 'Which region should I test?'), { timeout: 10_000 })
      .toMatchObject({ role: 'agent', author: 'agent-1', to: ['user:b'] });
    expect((await view(handle)).stage).toBe('review');
    expect((await handle.describe()).runId).toBe(runId);
  });

  it('escalating a request the task waits on redirects it, without replacing the run', async () => {
    const p = await project('messages-escalate');
    const task = await h.api.createTask(human, { projectId: p.id, workflow: 'software-dev', prompt: 'Which colour?\n@pause :: input' });
    const handle = h.client.workflow.getHandle(task.id);
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('human');
    const runId = (await handle.describe()).runId;
    await h.api.escalateToHuman(human, { taskId: task.id, audience: ['user:b'], message: 'Bea knows the brand colours.' });
    await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 10_000 })
      .toMatchObject({ kind: 'human', audience: ['user:b'], detail: 'Bea knows the brand colours.' });
    expect((await handle.describe()).runId).toBe(runId);
    await expect.poll(() => inbox('b', task.id), { timeout: 10_000 }).toContainEqual({ kind: 'escalated', actionable: true });
    // An unrelated task's agent may not redirect it.
    const other = await h.api.createTask(human, { projectId: p.id, workflow: 'software-dev', prompt: 'Other.\n@incomplete' });
    const stranger = (await h.tokens.mint({ taskId: other.id, profileId: 'do', role: 'do', principal: 'user:a',
      projectId: p.id, ceiling: ['*'], grantorCaps: ['*'] })).token;
    await expect(h.api.escalateToHuman(stranger, { taskId: task.id, audience: ['user:a'], message: 'x' }))
      .rejects.toThrow(/may only escalate its own task, a request from its sub-task, or a task waiting on its decision/);
  });
});
