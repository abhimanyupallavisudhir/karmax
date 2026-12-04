import { describe, it, expect, vi } from 'vitest';
import type { PlatformToolContext, TurnInput } from '../src/agent/types.js';

/**
 * tavya-error a4e530f886122123 (2026-12-04): the Agent SDK aborts the
 * controller it was given when it cannot write the prompt stream to the
 * harness (`streamInput(…).catch((e) => abortController.abort(e))`), and then
 * reports the harness's end as "Claude Code process aborted by user". Nobody
 * stopped that turn, yet it failed as the agent's own error and stopped its
 * task for a person. The adapter must say what happened, as a lost channel
 * the turn retries and resumes from.
 */

const sdk = vi.hoisted(() => ({ query: undefined as undefined | ((args: any) => AsyncIterable<any>) }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  tool: (name: string, description: string, shape: Record<string, any>, run: any) => ({ name, description, shape, run }),
  createSdkMcpServer: (opts: { name: string; tools: any[] }) => ({ type: 'sdk', name: opts.name, tools: opts.tools }),
  query: (args: any) => sdk.query!(args),
}));

const { ClaudeAdapter } = await import('../src/agent/claude.js');
const { AgentChannelLost } = await import('../src/agent/limits.js');

const context = (): PlatformToolContext => ({
  openPr: () => {}, signalCompletion: () => {}, createReviewInfo: () => {}, createSubTask: () => {},
  addCheckout: async () => ({ name: '', root: '', branch: '' }), respondToSubTask: () => {},
  raiseToParent: () => {}, waitForSubtasks: () => {}, requestWait: () => {}, jobStarted: () => {},
  saveSkill: () => {}, resolveDecision: () => {}, confirmDecision: () => {},
  requestSpend: async () => ({ status: 'denied' as const }), emit: () => {}, emitActivity: () => {},
});
const input = (): TurnInput => ({
  profile: { id: 'do', name: 'do', provider: 'claude', role: 'do', capabilities: [] },
  world: { handle: { id: 'task_self_abort', root: process.cwd() } } as any,
  messages: [{ id: 'm1', role: 'user', ts: 0, text: 'run the pilot' }],
  role: 'do', systemPrompt: 'headless agent', resolvedAuth: { configHome: process.cwd() },
});

/** The SDK's own abort: what it does when writing the prompt stream fails. */
function sdkAbortsItself(reason: unknown) {
  sdk.query = (args: any) => (async function* () {
    const controller: AbortController = args.options.abortController;
    // The harness reads its input.
    void (async () => { const reader = args.prompt[Symbol.asyncIterator](); while (!(await reader.next()).done); })();
    yield { type: 'system', subtype: 'init', session_id: 'sess-self' };
    yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__karmax_control__start_job', input: {} }] } };
    controller.abort(reason);
    throw Object.assign(new Error('Claude Code process aborted by user'), { name: 'AbortError' });
  })();
}

describe('the Agent SDK aborting a turn nobody stopped', () => {
  it('fails as a lost channel naming the cause, not as the agent\'s "aborted by user"', async () => {
    sdkAbortsItself(new Error('ProcessTransport is not ready for writing'));
    const failure = await new ClaudeAdapter().runTurn(input(), context()).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentChannelLost);
    expect((failure as Error).message).toMatch(/ProcessTransport is not ready for writing/);
    expect((failure as Error).message).not.toMatch(/aborted by user/);
    expect((failure as InstanceType<typeof AgentChannelLost>).summary).toMatch(/may not have reached you/);
  });

  it('says so even when the SDK gives no reason', async () => {
    sdkAbortsItself(undefined);
    const failure = await new ClaudeAdapter().runTurn(input(), context()).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentChannelLost);
    expect((failure as Error).message).toMatch(/The Agent SDK stopped the agent/);
  });

  it('leaves a real cancel a cancellation', async () => {
    sdkAbortsItself(new Error('ProcessTransport is not ready for writing'));
    const cancel = new AbortController();
    cancel.abort(new Error('cancelled by a person'));
    const failure = await new ClaudeAdapter().runTurn(input(), { ...context(), signal: cancel.signal } as any)
      .then(() => undefined, (error: unknown) => error);
    expect(failure).not.toBeInstanceOf(AgentChannelLost);
  });
});
