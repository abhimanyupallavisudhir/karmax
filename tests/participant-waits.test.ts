import { describe, it, expect, beforeAll, afterAll, onTestFinished } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { newId } from '../src/util/id.js';
import { bootPipelineHarness, pipelineGates, stopPipelineHarness, input, view } from './helpers/pipeline-harness.js';

/**
 * Every agent of a task can pause (software-dev-participant-waits-v1): an
 * agent called in with @ starts a job and pauses, asks a question, or waits
 * for its sub-tasks, and is resumed in its own session when that ends — not
 * the main agent, which keeps working or waiting on its own pause meanwhile.
 * Before, `pause` was refused to every agent but the main one, so a called-in
 * agent held its turn open for a long computation (pramana #231).
 */
describe('software-dev: called-in agents pause, wait and ask like the main agent (real Temporal + git, mock agent)', () => {
  let h: Harness;
  const gates = pipelineGates();
  beforeAll(async () => { h = await bootPipelineHarness(gates); }, 60_000);
  afterAll(() => stopPipelineHarness(h, gates));

  const start = (taskId: string, args: Record<string, unknown>) => h.client.workflow.start('softwareDev@1.27.0', {
    taskQueue: TASK_QUEUE, workflowId: taskId, args: [args],
  });
  const agent = (v: any, key: string) => v?.participants?.find((p: any) => p.key === key);
  const said = (v: any, key: string) => v.messages.filter((m: any) => m.role === 'agent' && (m.author ?? 'do') === key);
  // Agent 1 says the last thing it was handed, every turn.
  const callAgentOne = (handle: any) => handle.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock', prompt: '@heardlast' } }] });

  it('a called-in agent that starts a job and pauses is resumed in its own session when the job ends — not the main agent', async () => {
    const repo = await h.makeRepo('agent-job');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'AgentJob', prompt: 'Do.\n@write a.txt :: one', waitMinuteMs: 1000 }));
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    const mainTurns = said(await view(handle), 'do').length;
    await callAgentOne(handle);
    await handle.signal('followUp', { id: 'u-fit', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Run the fit.\n@namedjob fit :: sleep 3; echo fitted\n@pause 60 :: last', to: ['agent:agent-1'] });
    // It waits on its own job, shown on it; the task stays in Review.
    await expect.poll(async () => { const w = await view(handle); return `${w.waitingFor?.kind}/${agent(w, 'agent-1')?.waitingFor?.kind}`; },
      { timeout: 20_000 }).toBe('human/job');
    let v = await view(handle);
    expect(agent(v, 'agent-1').state).toBe('waiting');
    expect(agent(v, 'agent-1').waitingFor).toMatchObject({ kind: 'job', summary: 'fit', participant: 'agent-1' });
    expect(agent(v, 'agent-1').waitingFor.jobs).toHaveLength(1);
    expect(v.stage).toBe('review');
    expect(v.waitingFor).toMatchObject({ kind: 'human' });
    // What it said while pausing reaches nobody: it is not done yet.
    expect(said(v, 'agent-1')).toHaveLength(1);
    expect(said(v, 'agent-1')[0].to).toEqual([]);
    // The job ends: Agent 1, not the main agent, is resumed with its result,
    // and answers Ann, who called it.
    await expect.poll(async () => said(await view(handle), 'agent-1').length, { timeout: 30_000 }).toBe(2);
    v = await view(handle);
    const resumed = said(v, 'agent-1')[1];
    expect(resumed.text).toContain('heard last: (Resumed: your job has finished.)');
    expect(resumed.to).toEqual(['user:ann']);
    const note = v.messages.find((m: any) => m.role === 'user' && m.to?.[0] === 'agent:agent-1' && m.text.startsWith('(Resumed'));
    expect(note.text).toContain('fitted');
    expect(said(v, 'do')).toHaveLength(mainTurns);
    expect(agent(v, 'agent-1')).toMatchObject({ state: 'idle' });
    expect(agent(v, 'agent-1').waitingFor).toBeUndefined();
    expect(v.stage).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
  }, 90_000);

  it('the main agent and a called-in agent wait at once, each on its own job, and each is resumed by its own', async () => {
    const repo = await h.makeRepo('two-waits');
    const taskId = newId('task');
    // The main agent's own pause, as before: it starts a job and waits for it.
    // Its job ends when the test releases it, not after a fixed sleep: on a
    // slow runner Agent 1's whole turn outlasted an 8 s one (CI #4133).
    const release = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'two-waits-')), 'release');
    onTestFinished(() => fs.writeFileSync(release, ''));
    const handle = await start(taskId, input({ taskId, repo, title: 'TwoWaits', waitMinuteMs: 1000,
      prompt: `Work.\n@write a.txt :: x\n@namedjob build :: until [ -e '${release}' ]; do sleep 0.2; done\n@pause 60 :: last` }));
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('job');
    const mainTurns = said(await view(handle), 'do').length;
    await callAgentOne(handle);
    await handle.signal('followUp', { id: 'u-two', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Check it.\n@namedjob check :: sleep 2\n@pause 60 :: last', to: ['agent:agent-1'] });
    // Both wait: the task on the main agent's job, Agent 1 on its own.
    await expect.poll(async () => { const w = await view(handle); return `${w.waitingFor?.summary}/${agent(w, 'agent-1')?.waitingFor?.summary}`; },
      { timeout: 20_000 }).toBe('build/check');
    let v = await view(handle);
    expect(v.waitingFor).toMatchObject({ kind: 'job', summary: 'build' });
    expect(v.waitingFor.participant).toBeUndefined();
    expect(agent(v, 'do').state).toBe('waiting');
    expect(agent(v, 'agent-1').state).toBe('waiting');
    // Agent 1's job ends first: it alone is resumed; the main agent's pause goes on.
    await expect.poll(async () => said(await view(handle), 'agent-1').length, { timeout: 30_000 }).toBe(2);
    // Its reply shows before its turn has wrapped up (the task reads as working
    // until then), so the main agent's wait is back a moment later.
    await expect.poll(async () => (await view(handle)).waitingFor?.summary, { timeout: 10_000 }).toBe('build');
    v = await view(handle);
    expect(said(v, 'agent-1')[1].text).toContain('(Resumed: your job has finished.)');
    expect(said(v, 'do')).toHaveLength(mainTurns);
    expect(v.waitingFor).toMatchObject({ kind: 'job', summary: 'build' });
    // Then the main agent's job: it is resumed with its own result, once.
    fs.writeFileSync(release, '');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 40_000 }).toBe('review');
    v = await view(handle);
    expect(said(v, 'do').length).toBeGreaterThan(mainTurns);
    const mainNote = v.messages.find((m: any) => m.role === 'user' && !m.to && m.text.startsWith('(Resumed: your job has finished.)'));
    expect(mainNote).toBeTruthy();
    // Agent 1 was not resumed by the main agent's job.
    expect(said(v, 'agent-1')).toHaveLength(2);
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
  }, 120_000);

  it("a called-in agent's question goes to people and their answer comes back to it, not to the main agent", async () => {
    const repo = await h.makeRepo('agent-ask');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'AgentAsk', prompt: 'Do.\n@write a.txt :: one' }));
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    const mainTurns = said(await view(handle), 'do').length;
    await callAgentOne(handle);
    await handle.signal('followUp', { id: 'u-ask', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Pick a colour.\n@pause :: input -- Which colour should the chart use?', to: ['agent:agent-1'] });
    await expect.poll(async () => agent(await view(handle), 'agent-1')?.waitingFor?.kind, { timeout: 20_000 }).toBe('human');
    let v = await view(handle);
    // Its question is said as its own words, marked as an ask, to the people
    // who answer this task's questions (its creator, with no Responder).
    const question = v.messages.find((m: any) => m.author === 'agent-1' && m.text === 'Which colour should the chart use?');
    expect(question).toMatchObject({ role: 'agent', asks: true, to: ['@creator'] });
    expect(agent(v, 'agent-1').waitingFor).toMatchObject({ kind: 'human', audience: ['@creator'], participant: 'agent-1' });
    expect(v.stage).toBe('review');
    // The console replies to the agent that asked (defaultRecipientFor): the answer resumes Agent 1.
    await handle.signal('followUp', { id: 'u-blue', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Blue.', to: ['agent:agent-1'] });
    await expect.poll(async () => said(await view(handle), 'agent-1').some((m: any) => m.text.includes('heard last: Ann: Blue.')), { timeout: 20_000 }).toBe(true);
    v = await view(handle);
    expect(agent(v, 'agent-1')).toMatchObject({ state: 'idle' });
    expect(said(v, 'do')).toHaveLength(mainTurns);
    expect(v.stage).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
  }, 60_000);

  it("a called-in agent's question goes to an agent Responder, whose answer resumes it", async () => {
    const repo = await h.makeRepo('agent-ask-responder');
    const taskId = newId('task');
    const handle = await start(taskId, {
      ...input({ taskId, repo, title: 'AgentAskResponder', prompt: 'Do.\n@write a.txt :: one' }),
      responder: { kind: 'agent', provider: 'mock', prompt: '@say Use blue.' },
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    const mainTurns = said(await view(handle), 'do').length;
    await callAgentOne(handle);
    await handle.signal('followUp', { id: 'u-ask-r', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Pick a colour.\n@pause :: input -- Which colour?', to: ['agent:agent-1'] });
    await expect.poll(async () => said(await view(handle), 'agent-1').some((m: any) => m.text.includes('heard last: Responder: Use blue.')), { timeout: 30_000 }).toBe(true);
    const v = await view(handle);
    const question = v.messages.find((m: any) => m.author === 'agent-1' && m.text === 'Which colour?');
    expect(question).toMatchObject({ asks: true, to: ['agent:responder'] });
    expect(said(v, 'responder')[0].to).toEqual(['agent:agent-1']);
    expect(said(v, 'do')).toHaveLength(mainTurns);
    expect(agent(v, 'agent-1').state).toBe('idle');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
  }, 60_000);

  it('a main turn that asks nothing while a called-in agent still waits is not sent to Review: the task waits for that agent (#1260)', async () => {
    const repo = await h.makeRepo('barrier');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'Barrier', waitMinuteMs: 1000,
      prompt: 'Work.\n@sleep 2500\n@write a.txt :: x\n@incomplete' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgentOne(handle);
    await handle.signal('followUp', { id: 'u-bar', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Fit it.\n@namedjob fit :: sleep 4\n@pause 60 :: last', to: ['agent:agent-1'] });
    // The main turn ends asking nothing while Agent 1 waits on its job: the
    // task waits for it, saying whose wait it is.
    await expect.poll(async () => (await view(handle)).waitingFor?.participant, { timeout: 20_000 }).toBe('agent-1');
    let v = await view(handle);
    expect(v.stage).toBe('do');
    expect(v.status).toBe('waiting');
    expect(v.waitingFor).toMatchObject({ kind: 'job', summary: 'fit' });
    // When it is done (its answer goes to Ann), the main agent's report goes to Review.
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    v = await view(handle);
    expect(said(v, 'agent-1')).toHaveLength(2);
    expect(said(v, 'agent-1')[1].to).toEqual(['user:ann']);
    await handle.signal('cancel');
    await handle.result();
  }, 90_000);

  it('a Reviewer that starts a long test run and pauses is resumed for its verdict when it ends; Review waits for it', async () => {
    // The Reviewer decides once its tests are done (KARMAX_MOCK_SCRIPT: a competent reviewer's next step).
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reviewer-wait-')), 'script.json');
    fs.writeFileSync(script, JSON.stringify([{ role: 'confirm', match: '^\\(Resumed: your job has finished', directives: '@confirm confirm' }]));
    process.env.KARMAX_MOCK_SCRIPT = script;
    try {
      const repo = await h.makeRepo('reviewer-job');
      const taskId = newId('task');
      // What the main agent says reaches the Reviewer as its first instructions.
      const handle = await start(taskId, {
        ...input({ taskId, repo, title: 'ReviewerJob', waitMinuteMs: 1000,
          prompt: 'Do.\n@write a.txt :: one\n@run git add -A && git commit -q -m work\n@say Ready for review.\\n@namedjob tests :: sleep 3\\n@pause 60 :: last' }),
        confirm: { layers: [{ kind: 'agent', provider: 'mock' }] },
      });
      await expect.poll(async () => (await view(handle)).waitingFor?.participant, { timeout: 30_000 }).toBe('confirm');
      const v = await view(handle);
      expect(v.stage).toBe('review');
      expect(v.waitingFor).toMatchObject({ kind: 'job', summary: 'tests' });
      expect(agent(v, 'confirm').state).toBe('waiting');
      // Resumed with the result, it decides; the task lands.
      expect((await handle.result()).stage).toBe('done');
      const done = await view(handle);
      expect(said(done, 'confirm')).toHaveLength(2);
      expect(said(done, 'confirm')[1].text).toContain('confirm: confirm');
      expect(done.messages.some((m: any) => m.to?.[0] === 'agent:confirm' && m.text.startsWith('(Resumed: your job has finished.)')
        && m.text.includes('Finish your review'))).toBe(true);
    } finally {
      delete process.env.KARMAX_MOCK_SCRIPT;
    }
  }, 90_000);

  it("a called-in agent's pause goes on in the next run when the task continues as new", async () => {
    const repo = await h.makeRepo('carried-wait');
    const taskId = newId('task');
    // Each Do turn of this task starts a new run.
    const handle = await start(taskId, { ...input({ taskId, repo, title: 'Carried', prompt: 'Do.\n@write a.txt :: one', waitMinuteMs: 1000 }),
      continueAfterEvents: 40 });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    await callAgentOne(handle);
    await handle.signal('followUp', { id: 'u-carry', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Fit it.\n@namedjob fit :: sleep 8; echo fitted\n@pause 60 :: last', to: ['agent:agent-1'] });
    await expect.poll(async () => agent(await view(handle), 'agent-1')?.waitingFor?.summary, { timeout: 20_000 }).toBe('fit');
    const run = async () => (await h.client.workflow.getHandle(taskId).describe()).runId;
    const waitedIn = await run();
    // A message to the main agent: its next turn starts in a new run, while Agent 1 still waits.
    await handle.signal('followUp', { id: 'u-main', role: 'user', author: 'user:ann', ts: Date.now(), text: 'One more look.\n@heard\n@incomplete' });
    await expect.poll(run, { timeout: 30_000 }).not.toBe(waitedIn);
    // The next run took the wait over: still shown, and its job's end resumes Agent 1 there.
    await expect.poll(async () => agent(await view(handle).catch(() => undefined), 'agent-1')?.waitingFor?.summary, { timeout: 20_000 }).toBe('fit');
    await expect.poll(async () => said(await view(handle), 'agent-1').length, { timeout: 40_000 }).toBe(2);
    const v = await view(handle);
    expect(said(v, 'agent-1')[1].text).toContain('(Resumed: your job has finished.)');
    expect(said(v, 'agent-1')[1].to).toEqual(['user:ann']);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('cancel');
    await handle.result();
  }, 120_000);

  it("in a sub-task, a called-in agent's question goes to the parent, whose comment comes back to it; a parent's agent waits for a sub-task", async () => {
    const repo = await h.makeRepo('agent-parent');
    const parentId = newId('task');
    // The child's main agent pauses on its own meanwhile.
    const parent = await start(parentId, input({ taskId: parentId, repo, title: 'Parent', waitMinuteMs: 1000, prompt: '@subtask Child :: @pause 120' }));
    try {
      await expect.poll(async () => (await view(parent)).subTasks?.length, { timeout: 30_000 }).toBe(1);
      const childId = (await view(parent)).subTasks![0];
      const child = h.client.workflow.getHandle(childId);
      await expect.poll(async () => ((await child.query('view')) as any).waitingFor?.kind, { timeout: 30_000 }).toBe('timer');
      const childMainTurns = said(await child.query('view'), 'do').length;
      await child.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock', prompt: '@heardlast' } }] });
      await child.signal('followUp', { id: 'u-region', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
        text: 'Deploy it.\n@pause :: input -- Which region?', to: ['agent:agent-1'] });
      await expect.poll(async () => agent(await child.query('view'), 'agent-1')?.waitingFor?.kind, { timeout: 30_000 }).toBe('parent');
      // The parent reads whose question it is, and answers it as it answers any sub-task.
      await expect.poll(async () => (await view(parent)).messages.some((m: any) => m.text.includes('needs_info: Agent 1 asks: Which region?')), { timeout: 30_000 }).toBe(true);
      await parent.signal('followUp', { id: 'p-answer', role: 'user', ts: Date.now(), text: `@respond comment ${childId} :: eu-west` });
      await expect.poll(async () => said(await child.query('view'), 'agent-1').some((m: any) => m.text.includes('heard last: eu-west')), { timeout: 30_000 }).toBe(true);
      // The child's main agent is shown waiting again once Agent 1's turn has wrapped up.
      await expect.poll(async () => ((await child.query('view')) as any).waitingFor?.kind, { timeout: 10_000 }).toBe('timer');
      const answered: any = await child.query('view');
      expect(answered.messages.find((m: any) => m.text === 'eu-west')).toMatchObject({ role: 'user', to: ['agent:agent-1'] });
      // Not the child's main agent, still on its own pause. While Agent 1
      // works the task shows it working, and its reply streams into the view
      // before its turn ends: the pause it interrupted is restored at the end.
      expect(said(answered, 'do')).toHaveLength(childMainTurns);
      await expect.poll(async () => ((await child.query('view')) as any).waitingFor?.kind, { timeout: 30_000 }).toBe('timer');
      expect(said(await child.query('view'), 'do')).toHaveLength(childMainTurns);

      // The parent's own called-in agent waits for the sub-task, and hears when it ends.
      await parent.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock', prompt: '@heardlast' } }] });
      await parent.signal('followUp', { id: 'u-wait', role: 'user', author: 'user:ann', ts: Date.now(), text: 'Wait for it.\n@wait', to: ['agent:agent-1'] });
      await expect.poll(async () => agent(await view(parent), 'agent-1')?.waitingFor?.kind, { timeout: 30_000 }).toBe('subtask');
      await child.signal('cancel');
      await expect.poll(async () => said(await view(parent), 'agent-1').some((m: any) => m.text.includes(`heard last: (Resumed: your sub-task has finished: ${childId}.`)), { timeout: 30_000 }).toBe(true);
    } finally {
      await parent.signal('cancel');
      await parent.result();
    }
  }, 120_000);

  it('stopping a called-in agent that waits ends its pause without resuming it', async () => {
    const repo = await h.makeRepo('stop-wait');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'StopWait', prompt: 'Do.\n@write a.txt :: one', waitMinuteMs: 1000 }));
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    await callAgentOne(handle);
    await handle.signal('followUp', { id: 'u-long', role: 'user', author: 'user:ann', ts: Date.now(),
      text: 'Wait.\n@pause 30', to: ['agent:agent-1'] });
    await expect.poll(async () => agent(await view(handle), 'agent-1')?.waitingFor?.kind, { timeout: 20_000 }).toBe('timer');
    await handle.signal('stopAgent', { key: 'agent-1', by: 'user:ann', byLabel: 'Ann' });
    await expect.poll(async () => agent(await view(handle), 'agent-1')?.state, { timeout: 10_000 }).toBe('idle');
    const v = await view(handle);
    expect(v.messages.filter((m: any) => m.role === 'system').map((m: any) => m.text)).toContain('Ann stopped Agent 1.');
    expect(said(v, 'agent-1')).toHaveLength(1);
    await handle.signal('cancel');
    await handle.result();
  }, 60_000);
});
