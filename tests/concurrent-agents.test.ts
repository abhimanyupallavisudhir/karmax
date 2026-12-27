import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { ApplicationFailure } from '@temporalio/common';
import { Worker, bundleWorkflowCode } from '@temporalio/worker';
import { fileURLToPath } from 'node:url';
import { bootHarness, type Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { newId } from '../src/util/id.js';
import { input, view } from './helpers/pipeline-harness.js';
import type { AgentCheckout, AgentLanded, AgentSettle, ShareGuardOverwrite } from '../src/domain/types.js';

/**
 * Concurrent agents, the workflow's side (wiki planned/concurrent-agents):
 * agents called in with @ work at the same time as the main agent, hear what
 * is addressed to them live, land their work between the main agent's turns,
 * get conflicts handed back, hold Review while they work, stop one by one,
 * and wait for memory. Real Temporal; the agents' own checkouts (part B) are
 * stand-ins here, so what is tested is when the workflow calls them and what
 * it does with their answers.
 */
describe('concurrent agents: the workflow (real Temporal, mock agents, stand-in checkouts)', () => {
  let h: Harness;
  /** What each stand-in answers next, and what it was asked. */
  // Keyed by task: a cancelled task of an earlier test may still be ending.
  type Script = { settle: AgentSettle[]; land: AgentLanded[]; freeMb?: number; prepareFails?: boolean; overwrites?: ShareGuardOverwrite[] };
  const scripts = new Map<string, Script>();
  const calls: Array<{ taskId: string; name: string; agent: string; at: number; from?: string }> = [];
  const script = (taskId: string, over: Partial<Script> = {}): Script => {
    const made = { settle: [], land: [], freeMb: 8000, ...over };
    scripts.set(taskId, made);
    return made;
  };
  const callsOf = (taskId: string) => calls.filter((call) => call.taskId === taskId);
  const of = (taskId: string): Script => scripts.get(taskId) ?? script(taskId);
  beforeAll(async () => {
    h = await bootHarness('mock', undefined, {
      agentCheckoutActivities: {
        async prepareAgentCheckout(args): Promise<AgentCheckout> {
          calls.push({ taskId: args.taskId, name: 'prepare', agent: args.agent, at: Date.now(), from: args.from });
          if (of(args.taskId).prepareFails) throw ApplicationFailure.nonRetryable('this world has no Git');
          return { agent: args.agent, repos: [{ name: 'repo', root: `/tmp/${args.agent}/repo`, branch: `t-${args.agent}`, checkoutRoot: '/tmp/checkout' }],
            workdir: `/tmp/${args.agent}/repo` };
        },
        async settleAgentCheckout(args): Promise<AgentSettle> {
          calls.push({ taskId: args.taskId, name: 'settle', agent: args.agent, at: Date.now() });
          return of(args.taskId).settle.shift() ?? { state: 'nothing', files: [] };
        },
        async landAgentCheckout(args): Promise<AgentLanded> {
          calls.push({ taskId: args.taskId, name: 'land', agent: args.agent, at: Date.now() });
          return of(args.taskId).land.shift() ?? { state: 'landed', files: ['a.txt'] };
        },
        async releaseAgentCheckout() {},
        async worldFreeMemory(args) { return { freeMb: of(args.taskId).freeMb }; },
        // The share guard (part C) as the workflow sees it: what it saw, then nothing to guard.
        async watchShareGuard(args) {
          calls.push({ taskId: args.taskId, name: 'guard', agent: '', at: Date.now() });
          const seen = of(args.taskId).overwrites?.splice(0) ?? [];
          return seen.length ? { state: 'running', offset: 1, overwrites: seen } : { state: 'none', offset: 0, overwrites: [] };
        },
        async stopShareGuard(args) { calls.push({ taskId: args.taskId, name: 'guard-stop', agent: '', at: Date.now() }); return { overwrites: [] }; },
      },
    });
  }, 60_000);
  afterAll(() => h?.stop());
  let current: any;
  // On a failure in CI too: this file flakes there (wiki ops/ci) and never locally, so its view is the only evidence.
  afterEach(async (ctx: any) => {
    if ((process.env.CA_DEBUG || process.env.CI) && ctx.task.result?.state === 'fail' && current) {
      const dv = await view(current);
      console.log('DEBUGVIEW', JSON.stringify({ stage: dv.stage, status: dv.status, waitingFor: dv.waitingFor, agentTurn: dv.agentTurn,
        participants: dv.participants, msgs: dv.messages.map((m: any) => [m.id, m.role, m.author, m.to, String(m.text).slice(0, 160)]) }, null, 1));
    }
  });

  const start = async (taskId: string, args: Record<string, unknown>) => (current = await h.client.workflow.start('softwareDev@1.30.0', {
    taskQueue: TASK_QUEUE, workflowId: taskId, args: [{ ...args, concurrentAgents: true }],
  }));
  const authored = (v: any) => v.messages.map((m: any) => (m.role === 'agent' ? (m.author ?? 'do') : m.role));
  const agent1 = (v: any) => v.participants?.find((p: any) => p.key === 'agent-1');
  const callAgent1 = async (handle: any, text: string, id = newId('m')) => {
    await handle.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock' } }] });
    await say(handle, { id, role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), text, to: ['agent:agent-1'] });
  };
  /** Say `message` in the task as the API does: journaled, then signalled.
   * A working turn asks for new messages only once one is journaled. */
  const say = async (handle: any, message: Record<string, unknown>) => {
    await h.store.appendEvent({ taskId: handle.workflowId, type: 'conversation.message', ts: Date.now(), payload: { message } });
    await handle.signal('followUp', message);
  };
  const finish = async (handle: any) => {
    await handle.signal('cancel');
    await handle.result().catch(() => undefined);
  };

  it('an agent called while the main agent works starts at once, beside it, and its reply goes to its caller', async () => {
    const repo = await h.makeRepo('together');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'Together', prompt: 'Work.\n@sleep 9000\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Look too.\n@sleep 3000\n@heard');
    // Both work at once: Agent 1 is running while the main agent still is.
    await expect.poll(async () => {
      const v = await view(handle);
      return [v.agentTurn?.state, agent1(v)?.state, agent1(v)?.turn?.state];
    }, { timeout: 15_000 }).toEqual(['running', 'running', 'running']);
    // It answered before the main agent's turn ended, and to Ann.
    // (A reply joins the conversation a moment before it is addressed.)
    await expect.poll(async () => (await view(handle)).messages.find((m: any) => m.author === 'agent-1')?.to,
      { timeout: 15_000 }).toEqual(['user:ann']);
    let v = await view(handle);
    expect(v.agentTurn?.state).toBe('running');
    // Its checkout started from HEAD: the main agent was working when it was called.
    expect(callsOf(taskId).find((c) => c.name === 'prepare')?.from).toBe('head');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    v = await view(handle);
    // The main agent's reply follows Agent 1's (it ended later) and it was not woken by it.
    expect(authored(v).filter((a: string) => a === 'do').length).toBeGreaterThanOrEqual(1);
    expect(agent1(v)).toMatchObject({ state: 'idle' });
    await finish(handle);
  }, 60_000);

  it('a message to a working agent reaches it live, with what others said before it as context', async () => {
    const repo = await h.makeRepo('live');
    const taskId = newId('task');
    // Long enough that Agent 1 starts and speaks while it is still working, also on a loaded machine.
    const handle = await start(taskId, input({ taskId, repo, title: 'Live', prompt: 'Work.\n@sleep 16000\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Long look.\n@sleep 8000');
    await expect.poll(async () => agent1(await view(handle))?.state, { timeout: 15_000 }).toBe('running');
    // Agent 1 tells the main agent something mid-turn (as notify posts it) ...
    await say(handle, { id: 'a1-note', role: 'agent', author: 'agent-1', ts: Date.now(),
      text: 'parse() now takes a stream.\n@say main heard the stream note', to: ['agent:do'] });
    // ... and Ann sends Agent 1 more, which it hears in the same turn.
    await say(handle, { id: 'ann-more', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Also check b.\n@say agent 1 heard Ann live', to: ['agent:agent-1'] });
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.author === 'agent-1' && m.id !== 'a1-note'),
      { timeout: 20_000 }).toBe(true);
    let v = await view(handle);
    const replies = v.messages.filter((m: any) => m.author === 'agent-1' && m.role === 'agent' && m.id !== 'a1-note');
    expect(replies).toHaveLength(1);
    expect(replies[0].text).toContain('agent 1 heard Ann live');
    // The main agent heard Agent 1 live, in the turn it was in.
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    v = await view(handle);
    const main = v.messages.filter((m: any) => m.role === 'agent' && !m.author);
    expect(main[0].text).toContain('main heard the stream note');
    // ... and Agent 1 never acted on what was for the main agent.
    expect(replies[0].text).not.toContain('main heard');
    await finish(handle);
  }, 60_000);

  // so-arena#6: Agent 1 ran on OpenCode, which cannot read a message mid-turn and
  // ends its turn to hand one over. The quiet notices "Agent 0 started/stopped
  // working" ended its turns with nothing said, and no turn followed.
  it('an agent that ends its turn to hand over a message (ACP) works on through the main agent starting and stopping', async () => {
    const repo = await h.makeRepo('acp-peer');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'ACP peer', prompt: 'Work.\n@sleep 2500\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Rewrite it.\n@acpsleep 12000\n@say agent 1 finished the rewrite');
    await expect.poll(async () => agent1(await view(handle))?.state, { timeout: 15_000 }).toBe('running');
    // The main agent stops while Agent 1 works; then Ann gives it more, so it starts and stops again.
    const notices = async () => (await view(handle)).messages.filter((m: any) => m.id.startsWith('prn-peer') && m.to?.includes('agent:agent-1'))
      .map((m: any) => m.text.split(' ').slice(0, 3).join(' '));
    await expect.poll(notices, { timeout: 15_000 }).toContain('Agent 0 stopped');
    await say(handle, { id: 'ann-main', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), text: 'And b.\n@sleep 300', to: ['agent:do'] });
    await expect.poll(async () => (await notices()).filter((n: string) => n === 'Agent 0 stopped').length, { timeout: 15_000 }).toBe(2);
    expect(await notices()).toContain('Agent 0 started');
    // Agent 1 was still at work through all of it, and answers Ann.
    expect(agent1(await view(handle))?.state).toBe('running');
    await expect.poll(async () => (await view(handle)).messages.find((m: any) => m.author === 'agent-1' && m.role === 'agent')?.text,
      { timeout: 30_000 }).toContain('agent 1 finished the rewrite');
    // One turn: never ended early, never restarted.
    const v = await view(handle);
    expect(v.messages.filter((m: any) => m.author === 'agent-1' && m.role === 'agent')).toHaveLength(1);
    await finish(handle);
  }, 90_000);

  // The same agent still hands a message that calls it over at once: it ends its
  // turn, and its next turn starts with that message.
  it('an agent that ends its turn to hand over a message (ACP) gets a next turn for a message that calls it', async () => {
    const repo = await h.makeRepo('acp-call');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'ACP call', prompt: 'Work.\n@sleep 20000' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Rewrite it.\n@acpsleep 20000\n@say agent 1 never got here');
    await expect.poll(async () => agent1(await view(handle))?.state, { timeout: 15_000 }).toBe('running');
    await say(handle, { id: 'ann-a1', role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(),
      text: 'Use the new brief instead.\n@say agent 1 took the new brief', to: ['agent:agent-1'] });
    await expect.poll(async () => (await view(handle)).messages.find((m: any) => m.author === 'agent-1' && m.role === 'agent')?.text,
      { timeout: 30_000 }).toContain('agent 1 took the new brief');
    // Its first turn ended with nothing said, before its work was done.
    expect((await view(handle)).messages.filter((m: any) => m.author === 'agent-1' && m.role === 'agent').map((m: any) => m.text))
      .toEqual([expect.stringContaining('agent 1 took the new brief')]);
    await finish(handle);
  }, 90_000);

  it('two agents may exchange 20 messages until a person speaks; the 21st calls no one and its sender is told', async () => {
    const repo = await h.makeRepo('cap');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'Cap', prompt: 'Work.\n@sleep 3000' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await handle.executeUpdate('updateParams', { args: [{ 'agent:agent-1': { provider: 'mock' } }] });
    for (let i = 1; i <= 21; i++) await say(handle, { id: `ping-${i}`, role: 'agent', author: 'agent-1', ts: Date.now(),
      text: `ping ${i}`, to: ['agent:do'] });
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.id === 'ping-21'), { timeout: 10_000 }).toBe(true);
    let v = await view(handle);
    expect(v.messages.find((m: any) => m.id === 'ping-20').to).toEqual(['agent:do']);
    expect(v.messages.find((m: any) => m.id === 'ping-21').to).toEqual([]);
    const told = v.messages.find((m: any) => m.role === 'system' && m.to?.includes('agent:agent-1'));
    expect(told.text).toContain('Not delivered to Agent 0: you exchanged 20 messages since a person spoke');
    // A person speaking resets it.
    await say(handle, { id: 'ann', role: 'user', author: 'user:ann', ts: Date.now(), text: 'Go on.', to: ['agent:do'] });
    await say(handle, { id: 'ping-22', role: 'agent', author: 'agent-1', ts: Date.now(), text: 'ping 22', to: ['agent:do'] });
    await expect.poll(async () => (await view(handle)).messages.find((m: any) => m.id === 'ping-22')?.to, { timeout: 10_000 }).toEqual(['agent:do']);
    v = await view(handle);
    expect(v.messages.filter((m: any) => m.role === 'system' && m.to?.includes('agent:agent-1'))).toHaveLength(1);
    await finish(handle);
  }, 60_000);

  it('work that merges cleanly lands only after the main agent\'s turn; the main agent is told live', async () => {
    const repo = await h.makeRepo('land');
    const taskId = newId('task');
    script(taskId, { settle: [{ state: 'clean', files: ['b.txt', 'c.txt'] }], land: [{ state: 'landed', files: ['b.txt', 'c.txt'] }] });
    // The main agent works until told to stop, so Agent 1's work is ready while it works, however slow the machine.
    const handle = await start(taskId, input({ taskId, repo, title: 'Land', prompt: 'Work.\n@waitfor Land it.\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Add b and c.');
    // Ready, waiting for the main agent's turn to end.
    await expect.poll(async () => agent1(await view(handle))?.landing, { timeout: 15_000 }).toEqual({ state: 'ready', files: 2, after: 'do' });
    let v = await view(handle);
    expect(v.agentTurn?.state).toBe('running');
    expect(callsOf(taskId).some((c) => c.name === 'land')).toBe(false);
    expect(v.messages.find((m: any) => m.to?.includes('agent:do') && m.role === 'system' && m.text.includes('is ready'))?.text)
      .toMatch(/^Agent 1's work is ready \(2 files, branch t-agent-1\): it lands in your checkout when your turn ends; `git merge t-agent-1` takes it now\.$/);
    await say(handle, { id: newId('m'), role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), text: 'Land it.', to: ['agent:do'] });
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.text === "Agent 1's work landed · 2 files"), { timeout: 30_000 }).toBe(true);
    v = await view(handle);
    expect(agent1(v)?.landing).toBeUndefined();
    // It landed after the main agent's turn ended, before Review.
    const landedAt = callsOf(taskId).find((c) => c.name === 'land')!.at;
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    const mainReply = (await view(handle)).messages.find((m: any) => m.role === 'agent' && !m.author);
    expect(landedAt).toBeGreaterThanOrEqual(mainReply.ts - 50);
    await finish(handle);
  }, 60_000);

  it('when the main agent\'s uncommitted edits were committed so an agent\'s work could land, its next turn is told the commit', async () => {
    const repo = await h.makeRepo('kept');
    const taskId = newId('task');
    const sha = '0123456789abcdef0123456789abcdef01234567';
    script(taskId, { settle: [{ state: 'clean', files: ['a.txt'] }],
      land: [{ state: 'landed', files: ['a.txt'], keptEdits: true, kept: [{ repo: 'repo', sha }] }] });
    const handle = await start(taskId, input({ taskId, repo, title: 'Kept', prompt: 'Work.\n@sleep 4000\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Edit a too.');
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.text === "Agent 1's work landed · 1 file"), { timeout: 30_000 }).toBe(true);
    let v = await view(handle);
    const notice = v.messages.find((m: any) => m.role === 'system' && m.text.startsWith('Your uncommitted edits'));
    expect(notice.to).toEqual(['agent:do']);
    expect(notice.text).toBe("Your uncommitted edits overlapped Agent 1's work, so they were committed for you before it landed (0123456789), "
      + "with the merge of Agent 1's work on top: `git diff` no longer shows them; `git show 0123456789` does.");
    // Quiet: it does not wake the main agent; its next turn reads it.
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await say(handle, { id: newId('m'), role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), text: 'What changed?\n@heard', to: ['agent:do'] });
    await expect.poll(async () => (await view(handle)).messages.filter((m: any) => m.role === 'agent' && !m.author).at(-1)?.text ?? '', { timeout: 30_000 })
      .toContain('committed for you before it landed (0123456789)');
    v = await view(handle);
    expect(v.messages.filter((m: any) => m.text?.startsWith('Your uncommitted edits'))).toHaveLength(1);
    await finish(handle);
  }, 90_000);

  it('the share guard runs while two turns are live; both agents hear of an overwrite, quietly', async () => {
    const repo = await h.makeRepo('guard');
    const taskId = newId('task');
    script(taskId, { overwrites: [{ kind: 'overwrite', at: Date.now(), path: '/data/fit.json', writer: 'agent-1', opener: 'do', kept: true,
      shelf: '/data/.shelf/fit.json' }] });
    const handle = await start(taskId, input({ taskId, repo, title: 'Guard', prompt: 'Work.\n@waitfor Go on.\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    // One live turn: no guard.
    expect(callsOf(taskId).some((c) => c.name === 'guard')).toBe(false);
    await callAgent1(handle, 'Fit.\n@sleep 2000');
    await expect.poll(async () => (await view(handle)).messages.find((m: any) => m.id.startsWith('prn-shared'))?.to, { timeout: 20_000 })
      .toEqual(['agent:agent-1', 'agent:do']);
    const v = await view(handle);
    expect(v.messages.find((m: any) => m.id.startsWith('prn-shared')).text)
      .toBe("Agent 0 is writing `/data/fit.json`, which Agent 1 wrote: Agent 1's version is kept at `/data/.shelf/fit.json`.");
    expect(callsOf(taskId).filter((c) => c.name === 'guard').length).toBeGreaterThanOrEqual(1);
    await say(handle, { id: newId('m'), role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), text: 'Go on.', to: ['agent:do'] });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    // Fewer than two live turns: the watch ended; it said there was nothing to guard after the overwrite, so nothing to stop.
    expect(callsOf(taskId).filter((c) => c.name === 'guard').length).toBe(2);
    await finish(handle);
  }, 90_000);

  it('a conflict goes back to the agent whose work lands, which resolves it in another turn', async () => {
    const repo = await h.makeRepo('conflict');
    const taskId = newId('task');
    script(taskId, { settle: [{ state: 'conflict', files: ['parser.ts'], conflicts: ['parser.ts'] }, { state: 'clean', files: ['parser.ts'] }] });
    const handle = await start(taskId, input({ taskId, repo, title: 'Conflict', prompt: 'Work.\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    await callAgent1(handle, 'Change the parser.\n@heardlast');
    // Its second reply goes to Ann once that turn has settled.
    await expect.poll(async () => (await view(handle)).messages.filter((m: any) => m.author === 'agent-1').map((m: any) => m.to),
      { timeout: 20_000 }).toEqual([[], ['user:ann']]);
    const v = await view(handle);
    // Its checkout started from a snapshot of the working tree: the main agent was idle when it was called.
    expect(callsOf(taskId).find((c) => c.name === 'prepare')?.from).toBe('working-tree');
    const conflict = v.messages.find((m: any) => m.role === 'system' && m.text.includes('conflicts'));
    expect(conflict).toMatchObject({ to: ['agent:agent-1'] });
    expect(conflict.text).toContain("Agent 1's work conflicts with the task's branch in `parser.ts`: back to Agent 1.");
    // Its second turn read the hand-back; only that reply went to Ann.
    const [first, second] = v.messages.filter((m: any) => m.author === 'agent-1');
    expect(second.text).toContain("heard last: Agent 1's work conflicts");
    expect(first.to).toEqual([]);
    expect(second.to).toEqual(['user:ann']);
    // In Review its work waits: the proposal does not change under the reviewer.
    expect(v.stage).toBe('review');
    expect(agent1(v)?.landing).toMatchObject({ state: 'ready', files: 1 });
    expect(callsOf(taskId).some((c) => c.name === 'land')).toBe(false);
    await finish(handle);
  }, 60_000);

  it('open_pr while an agent works: Review starts after it, and its Stop starts Review at once', async () => {
    const repo = await h.makeRepo('review-after');
    const taskId = newId('task');
    const handle = await start(taskId, input({ taskId, repo, title: 'ReviewAfter', prompt: 'Work.\n@sleep 1500\n@write a.txt :: x\n@openpr' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Long job.\n@sleep 60000');
    await expect.poll(async () => (await view(handle)).waitingFor, { timeout: 20_000 })
      .toMatchObject({ kind: 'subagent', summary: 'Review after Agent 1', participant: 'agent-1' });
    await expect.poll(async () => agent1(await view(handle))?.state, { timeout: 10_000 }).toBe('running');
    let v = await view(handle);
    expect(v.stage).toBe('do');
    await handle.signal('stopAgent', { key: 'agent-1', by: 'user:ann', byLabel: 'Ann' });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    v = await view(handle);
    expect(v.messages.some((m: any) => m.role === 'system' && m.text === 'Ann stopped Agent 1.')).toBe(true);
    expect(agent1(v)?.state).toBe('idle');
    await finish(handle);
  }, 60_000);

  it('stopping one agent ends only its turn; the main agent works on', async () => {
    const repo = await h.makeRepo('stop-one');
    const taskId = newId('task');
    // Long enough that the main agent is still working after Agent 1 is stopped, also on a loaded machine.
    const handle = await start(taskId, input({ taskId, repo, title: 'StopOne', prompt: 'Work.\n@sleep 15000\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Long job.\n@sleep 60000');
    await expect.poll(async () => agent1(await view(handle))?.state, { timeout: 15_000 }).toBe('running');
    await handle.signal('stopAgent', { key: 'agent-1', by: 'user:ann', byLabel: 'Ann' });
    await expect.poll(async () => agent1(await view(handle))?.state, { timeout: 15_000 }).toBe('idle');
    expect((await view(handle)).agentTurn?.state).toBe('running');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    const v = await view(handle);
    expect(v.messages.some((m: any) => m.role === 'agent' && !m.author && m.text.includes('wrote a.txt'))).toBe(true);
    expect(authored(v)).not.toContain('agent-1');
    await finish(handle);
  }, 60_000);

  it('a second live turn waits for memory, on its own chip, and starts when a turn ends', async () => {
    const repo = await h.makeRepo('memory');
    const taskId = newId('task');
    script(taskId, { freeMb: 600 });
    const handle = await start(taskId, input({ taskId, repo, title: 'Memory', prompt: 'Work.\n@waitfor Go on.\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Look.\n@heard');
    await expect.poll(async () => agent1(await view(handle))?.turn?.state, { timeout: 15_000 }).toBe('waiting-memory');
    let v = await view(handle);
    expect(agent1(v)).toMatchObject({ state: 'waiting', waitingFor: { summary: 'Waiting for memory' } });
    // The task itself goes on working.
    expect(v.agentTurn?.state).toBe('running');
    // The main agent's turn ends: it is alone, so it starts.
    await say(handle, { id: newId('m'), role: 'user', author: 'user:ann', authorLabel: 'Ann', ts: Date.now(), text: 'Go on.', to: ['agent:do'] });
    await expect.poll(async () => authored(await view(handle)), { timeout: 30_000 }).toContain('agent-1');
    v = await view(handle);
    expect(v.messages.findIndex((m: any) => m.author === 'agent-1')).toBeGreaterThan(v.messages.findIndex((m: any) => m.role === 'agent' && !m.author));
    await finish(handle);
  }, 60_000);

  it('an agent whose own checkout cannot be made takes turns as before', async () => {
    const repo = await h.makeRepo('serial');
    const taskId = newId('task');
    script(taskId, { prepareFails: true });
    const handle = await start(taskId, input({ taskId, repo, title: 'Serial', prompt: 'Work.\n@sleep 2500\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Look.\n@heard');
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.text?.includes('could not get its own copy of the code')),
      { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => authored(await view(handle)), { timeout: 30_000 }).toContain('agent-1');
    const v = await view(handle);
    // It ran after the main agent's turn, from the queue.
    expect(v.messages.findIndex((m: any) => m.author === 'agent-1')).toBeGreaterThan(v.messages.findIndex((m: any) => m.role === 'agent' && !m.author));
    await finish(handle);
  }, 60_000);

  it('a concurrent run replays deterministically: two agents, a landing, a hand-back, Review and Confirm', async () => {
    const repo = await h.makeRepo('replay');
    const taskId = newId('task');
    script(taskId, { settle: [{ state: 'conflict', files: ['x.ts'], conflicts: ['x.ts'] }, { state: 'clean', files: ['x.ts'] }] });
    const handle = await start(taskId, input({ taskId, repo, title: 'Replay', prompt: 'Work.\n@sleep 4000\n@write a.txt :: x' }));
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Help.\n@sleep 500');
    await say(handle, { id: 'a1-ping', role: 'agent', author: 'agent-1', ts: Date.now(), text: 'ping', to: ['agent:do'] });
    await expect.poll(async () => (await view(handle)).messages.some((m: any) => m.text === "Agent 1's work landed · 1 file"), { timeout: 40_000 }).toBe(true);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 40_000 }).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
    const workflowBundle = await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url)) });
    await Worker.runReplayHistory({ workflowBundle }, await handle.fetchHistory(), taskId);
  }, 180_000);

  it('without the flag, a called agent still waits for the running turn (runs keep their mode)', async () => {
    const repo = await h.makeRepo('serial-run');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.30.0', { taskQueue: TASK_QUEUE, workflowId: taskId,
      args: [input({ taskId, repo, title: 'Old', prompt: 'Work.\n@sleep 2500\n@write a.txt :: x' })] });
    await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 20_000 }).toBe('running');
    await callAgent1(handle, 'Look.\n@heard');
    await expect.poll(async () => agent1(await view(handle))?.state, { timeout: 10_000 }).toBe('queued');
    expect(callsOf(taskId)).toEqual([]);
    await finish(handle);
  }, 60_000);
});
