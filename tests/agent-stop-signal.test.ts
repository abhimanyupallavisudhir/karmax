import { spawn, type ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { Context } from '@temporalio/activity';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';

/**
 * #1079 (2026-11-28): ten minutes into a healthy Do turn, the agent's process
 * was sent SIGTERM from outside (another agent's launcher in the same world,
 * fixed in remote-process.ts) and the Agent SDK ended the turn with "Claude
 * Code process exited with code 143". That was classified as the agent's own
 * error, so the task stopped and waited for a person who could do nothing but
 * press Retry. A stop nobody asked for is infrastructure: the turn retries,
 * resumes its session and tells the agent what happened; a person's Stop or a
 * cancel stays what it is.
 *
 * These run the real Agent SDK over a stand-in for Claude Code that speaks
 * just enough of its protocol and, like Claude Code, exits 143 on SIGTERM.
 */
const STAND_IN = String.raw`
const say = (m) => process.stdout.write(JSON.stringify(m) + '\n');
process.on('SIGTERM', () => process.exit(143));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  let frame; try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === 'control_request')
    say({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } });
  if (frame.type !== 'user') return;
  say({ type: 'system', subtype: 'init', session_id: 'sess-1079', mcp_servers: [] });
  // Working: the turn goes on until something stops this process.
  say({ type: 'assistant', session_id: 'sess-1079', message: { role: 'assistant', content: [{ type: 'text', text: 'Withdrawing the firebase request.' }] } });
});`;

type Stopper = 'outside' | 'turn-abort';

/** An adapter that runs one turn of the real SDK over the stand-in. Once the
 * agent is working, `outside` SIGTERMs it as another launcher's reaper did;
 * `turn-abort` aborts the activity as a person's Stop or a cancel does. */
function standInAdapter(stopper: () => Stopper | undefined, abortActivity: () => void) {
  const prompts: string[][] = [];
  const sessions: Array<string | undefined> = [];
  const adapter = {
    provider: 'mock',
    async runTurn(input: any, ctx: any) {
      prompts.push(input.messages.map((m: any) => m.text));
      sessions.push(input.session);
      const how = stopper();
      if (!how) return { termination: { kind: 'success', status: 'end_turn' }, output: 'Withdrawn.', session: input.session };
      let child: ChildProcess | undefined;
      const abortController = new AbortController();
      ctx.signal?.addEventListener('abort', () => abortController.abort(), { once: true });
      async function* prompt() {
        yield { type: 'user', message: { role: 'user', content: input.messages.at(-1).text }, parent_tool_use_id: null, session_id: '' };
        await new Promise((resolve) => abortController.signal.addEventListener('abort', resolve, { once: true }));
      }
      const stream = query({ prompt: prompt() as any, options: { abortController,
        // The SDK forwards its abort signal; Node then ends the process with SIGTERM, as the SDK's own spawn does.
        spawnClaudeCodeProcess: (spawned: { signal: AbortSignal }) =>
          (child = spawn(process.execPath, ['-e', STAND_IN], { stdio: ['pipe', 'pipe', 'pipe'], signal: spawned.signal })) as any } });
      try {
        for await (const message of stream) {
          if (message.type === 'system' && (message as any).session_id) ctx.onSession?.((message as any).session_id);
          if (message.type !== 'assistant') continue;
          if (how === 'outside') process.kill(child!.pid!, 'SIGTERM');
          else abortActivity();
        }
      } finally { abortController.abort(); }
      throw new Error('the stand-in ended its turn without a result');
    },
  };
  return { adapter, prompts, sessions };
}

async function harness(stoppers: Array<Stopper | undefined>) {
  const store = await Store.create(':memory:');
  const worlds = new WorldRegistry();
  const world = {
    handle: { kind: 'fake-remote', id: 'task_1079', root: '/workspace', branch: 'tavya/task_1079', base: 'main' },
    async exec() { return { code: 0, stdout: '', stderr: '' }; },
    async writeFile() {}, async readFile() { return ''; }, async listFiles() { return []; }, async destroy() {},
    // A healthy sandbox: its metrics explain nothing.
    async diagnose() { return undefined; },
  };
  worlds.register({ kind: 'fake-remote', capabilities: { remote: true }, async create() { throw new Error('unused'); },
    async open() { return world; }, async destroy() {} } as any);
  let attempt = 0;
  let details: unknown;
  let cancellation = new AbortController();
  const { adapter, prompts, sessions } = standInAdapter(() => stoppers[attempt - 1],
    () => cancellation.abort(Object.assign(new Error('Activity cancelled'), { name: 'CancelledFailure' })));
  const core = makeCoreActivities({ store, worlds, adapters: new Map([['mock', adapter]]) as any,
    profiles: new ProfileResolver(store, 'mock') });
  // Temporal's activity context: each attempt reads the heartbeat details the previous one left.
  const context = vi.spyOn(Context, 'current').mockImplementation(() => ({
    cancellationSignal: cancellation.signal, heartbeat(value: unknown) { if (value !== undefined) details = value; },
    info: { attempt, heartbeatDetails: details, activityId: '1',
      workflowExecution: { workflowId: 'task_1079', runId: 'run' }, currentAttemptScheduledTimestampMs: Date.now() },
  } as any));
  const turn = () => {
    attempt++;
    cancellation = new AbortController();
    return core.runAgentTurn({
      taskId: 'task_1079', role: 'do', agentTurnId: 'task_1079#5', worldHandle: world.handle,
      messages: [{ id: 'm0', role: 'user', text: 'Withdraw the Composio firebase request.', ts: 0 }],
      task: { projectId: 'project', title: 'Store releases', prompt: 'withdraw', project: {}, workflow: 'software-dev' },
    } as any);
  };
  const close = async () => {
    context.mockRestore();
    // A failed turn publishes its activity events without awaiting them.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await store.close();
  };
  return { turn, prompts, sessions, close };
}

describe('an agent stopped by a signal mid-turn', () => {
  it('retries as infrastructure, resumes its session and tells the agent why (#1079)', async () => {
    const run = await harness(['outside', undefined]);
    try {
      const failure = await run.turn().then(() => undefined, (caught) => caught);
      // The real SDK's own words for the stop.
      expect(failure?.cause?.message ?? failure?.message).toMatch(/Claude Code process exited with code 143/);
      expect(failure).toMatchObject({ type: 'agent-infra', nonRetryable: false });
      expect(failure.message).toMatch(/^The agent's process was stopped by SIGTERM from outside its turn \(neither tavya nor a person stopped it\); its session resumes by itself\. If this keeps happening, report it\. \[Claude Code process exited with code 143/);
      // Temporal's retry: the same session, told what stopped it.
      await expect(run.turn()).resolves.toMatchObject({ output: 'Withdrawn.' });
      expect(run.sessions).toEqual([undefined, 'sess-1079']);
      expect(run.prompts[1]).toEqual([expect.stringMatching(
        /^\(This turn was interrupted mid-run: your process was stopped by SIGTERM from outside \(not by tavya or a person\); if a command of yours signals processes by name or group \(pkill, killall, kill 0\), it may have stopped you\. Commands that were running in it/)]);
    } finally { await run.close(); }
  }, 30_000);

  it("keeps a person's Stop or a cancel a cancellation, though the SDK ends the agent with the same SIGTERM", async () => {
    const run = await harness(['turn-abort']);
    try {
      const failure = await run.turn().then(() => undefined, (caught) => caught);
      expect(failure).toMatchObject({ name: 'CancelledFailure', message: 'Activity cancelled' });
      expect(failure.type).toBeUndefined();
    } finally { await run.close(); }
  }, 30_000);
});
