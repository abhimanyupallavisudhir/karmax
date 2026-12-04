import { describe, expect, it } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { RemoteSpawnedProcess } from '../src/agent/remote-process.js';
import { AgentChannelLost } from '../src/agent/limits.js';
import type { World, WorldPtyTermination } from '../src/world/types.js';

/**
 * tavya-error a4e530f886122123, second cause (2026-12-04, a Do agent of task
 * #1221's part 3): a write into the sandbox failed once. `RemoteSpawnedProcess`
 * handed the failure to its stdin stream, which destroyed the stream for good
 * and swallowed the error, so every later byte to the agent was dropped
 * without a word. The answer to the agent's `start_job` was the first: the job
 * started, the agent never heard so, and it waited 5 h 11 min. Then its parent
 * sent it a message: the Agent SDK, unable to write it, aborted its own
 * controller, and the turn failed as the agent's own error, "Claude Code
 * process aborted by user", stopping the task for its parent.
 *
 * These run the real SDK over a stand-in harness in a fake sandbox whose input
 * fails once.
 */
function agentWhoseInputFails() {
  let out!: (chunk: string) => void;
  let exit!: (code: number | null, termination?: WorldPtyTermination) => void;
  let closed = false;
  let userFrames = 0;
  const say = (message: Record<string, unknown>) => out(`${JSON.stringify(message)}\n`);
  const world = {
    handle: { id: 'task_write_lost', root: '/workspace' },
    async openPty() {
      return {
        onData(listener: typeof out) { out = listener; queueMicrotask(() => out('\x1eKARMAX_AGENT_READY\x1e\n')); return () => {}; },
        onExit(listener: typeof exit) { exit = listener; return () => {}; },
        async write(data: string) {
          for (const line of data.split('\n').filter(Boolean)) {
            let frame: any;
            try { frame = JSON.parse(line); } catch { continue; }
            if (frame.type === 'control_request')
              say({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } });
            if (frame.type !== 'user') continue;
            userFrames++;
            // The sandbox's input fails once, as envd's did: this frame never arrives.
            if (userFrames === 2) throw new Error('[unavailable] sandbox input could not be sent');
            // The agent works on, waiting for more (a tool result, a message).
            say({ type: 'system', subtype: 'init', session_id: 'sess-write', mcp_servers: [] });
            say({ type: 'assistant', session_id: 'sess-write', message: { role: 'assistant', content: [{ type: 'text', text: 'Launching the pilot.' }] } });
          }
        },
        async resize() {},
        async close() { closed = true; queueMicrotask(() => exit(null, { signal: 'SIGHUP' })); },
      };
    },
    async exec() { return { code: 0, stdout: '', stderr: '' }; },
  } as unknown as World;
  let child: RemoteSpawnedProcess | undefined;
  const abortController = new AbortController();
  const queue: string[] = ['start the pilot'];
  let wake: (() => void) | undefined;
  async function* prompt() {
    for (;;) {
      while (queue.length) yield { type: 'user', message: { role: 'user', content: queue.shift()! }, parent_tool_use_id: null, session_id: '' };
      await new Promise<void>((resolve) => { wake = resolve; abortController.signal.addEventListener('abort', () => resolve(), { once: true }); });
      if (abortController.signal.aborted) return;
    }
  }
  const send = (text: string) => { queue.push(text); wake?.(); };
  const stream = query({ prompt: prompt() as any, options: { abortController,
    spawnClaudeCodeProcess: (spawned: { signal: AbortSignal }) => (child = new RemoteSpawnedProcess(world, 'agent', '/workspace', {}, spawned.signal)) as any } });
  const types: string[] = [];
  let endedAt = 0;
  const ended = (async () => {
    try { for await (const message of stream) types.push(message.type); return 'ended'; }
    catch (error) { return `threw: ${error instanceof Error ? error.message : String(error)}`; }
    finally { endedAt = Date.now(); }
  })();
  const outcome = Promise.race([ended, new Promise<string>((resolve) => setTimeout(() => resolve('never ended'), 5000))])
    .finally(() => abortController.abort());
  return { outcome, types, send, lost: () => child?.lost, closed: () => closed, endedAt: () => endedAt,
    sdkAborted: () => abortController.signal.aborted };
}

describe('the Agent SDK over an agent whose sandbox input fails', () => {
  it('ends the agent as a lost connection at once, so the turn resumes instead of waiting for ever', async () => {
    const run = agentWhoseInputFails();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(run.types).toEqual(['system', 'assistant']);
    // The parent's message: the write that fails.
    const failedAt = Date.now();
    run.send('status check, no change of plan');
    const outcome = await run.outcome;
    // Not "never ended" (the 5 h wait), nor the SDK's own abort ("aborted by user").
    expect(outcome).toMatch(/^threw: .*SIGHUP/);
    expect(run.endedAt() - failedAt).toBeLessThan(2000);
    // The agent cannot be spoken to any more: it is stopped, not left running.
    expect(run.closed()).toBe(true);
    // Lost, as a channel: the turn retries, resumes the session, and the agent is told.
    const lost = run.lost();
    expect(lost).toBeInstanceOf(AgentChannelLost);
    expect(lost?.message).toMatch(/^lost the connection to the agent in the sandbox/);
    expect(lost?.message).toMatch(/sandbox input could not be sent/);
    expect((lost as AgentChannelLost).summary).toMatch(/may not have reached you/);
  }, 15_000);

  it('never lets a later write make the SDK abort itself', async () => {
    const run = agentWhoseInputFails();
    await new Promise((resolve) => setTimeout(resolve, 300));
    run.send('first message: lost');
    await new Promise((resolve) => setTimeout(resolve, 50));
    run.send('second message');
    expect(await run.outcome).not.toMatch(/aborted by user/);
    expect(run.lost()).toBeInstanceOf(AgentChannelLost);
  }, 15_000);
});
