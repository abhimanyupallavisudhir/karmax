import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@temporalio/activity';

// #1456 (2026-12-15): the agent's own signed-in Chrome, in a job on the port
// tavya's browser used, made the browser launcher refuse to start on every
// turn. Each turn failed as "tools didn't start", Temporal restarted it, and
// the retry went on without the browser: 7 restarts in an hour, none of which
// a retry could fix. The launcher's own check now names such a cause before
// the agent starts: the first attempt goes on without the browser and tells
// the agent why and what to do. A failure the check cannot explain keeps its
// one retry.
const browser = vi.hoisted(() => ({ outcome: 'ready' as 'ready' | 'blocked' | 'flaky' }));
vi.mock('../src/agent/remote-process.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/agent/remote-process.js')>();
  const { AgentToolBlocked } = await import('../src/agent/limits.js');
  return {
    ...original,
    isRemoteAgentWorld: () => true,
    prewarmRemoteAgentHome: () => {},
    ensureRemoteNode: async () => '/opt/node/bin',
    ensureRemoteBrowser: async (_world: unknown, kind: string) => {
      if (browser.outcome === 'blocked') throw new AgentToolBlocked(kind,
        'port 19222, which your browser tools\' browser uses, is held by your job job-18f48038 (chrome, pid 46128): stop it (stop_job) or start your own browser on another port');
      if (browser.outcome === 'flaky') throw new Error('remote Chromium readiness probe failed: timed out');
      return { 'chrome-devtools': { command: '/opt/node/bin/node', args: ['/w/.karmax-injection/agent/chrome-cdp-launcher.mjs'] } };
    },
  };
});

const { makeCoreActivities } = await import('../src/activities/core.js');
const { ProfileResolver } = await import('../src/agent/profiles.js');
const { Store } = await import('../src/store/db.js');
const { WorldRegistry } = await import('../src/world/registry.js');
const { prepareConnections } = await import('../src/mcp/connections/runtime.js');

const NOTICE = '[tavya notice] chrome-devtools is unavailable this turn: port 19222, which your browser tools\' browser uses, is held by your job '
  + 'job-18f48038 (chrome, pid 46128): stop it (stop_job) or start your own browser on another port. It starts again next turn once that is done.';

async function turnOf(outcome: typeof browser.outcome) {
  browser.outcome = outcome;
  const store = await Store.create(':memory:');
  const worlds = new WorldRegistry();
  const world = {
    handle: { kind: 'fake-remote', id: 'browser-task', root: '/w', branch: 'tavya/browser-task', base: 'main' },
    async exec() { return { code: 0, stdout: '', stderr: '' }; },
    async writeFile() {}, async readFile() { return ''; }, async listFiles() { return []; }, async destroy() {},
    async diagnose() { return undefined; },
  };
  worlds.register({ kind: 'fake-remote', capabilities: { remote: true }, async create() { throw new Error('unused'); },
    async open() { return world; }, async destroy() {} } as any);
  const seen: Array<{ optional?: boolean; tools: string[]; prompt: string }> = [];
  const adapters = new Map([['mock', { provider: 'mock', async runTurn(input: any) {
    seen.push({ optional: input.toolsOptional, tools: (input.agentMcp ?? []).map((s: any) => s.name), prompt: input.systemPrompt });
    return { termination: { kind: 'success', status: 'end_turn' }, output: 'done', session: 'session-1' };
  } }]]) as any;
  const core = makeCoreActivities({ store, worlds, adapters, profiles: new ProfileResolver(store, 'mock') });
  let attempt = 1;
  const context = vi.spyOn(Context, 'current').mockImplementation(() => ({
    cancellationSignal: new AbortController().signal, heartbeat() {},
    info: { attempt, activityId: '1', workflowExecution: { workflowId: 'browser-task', runId: 'run' }, currentAttemptScheduledTimestampMs: Date.now() },
  } as any));
  const turn = () => core.runAgentTurn({
    taskId: 'browser-task', role: 'do', agentTurnId: 'browser-task#0', worldHandle: world.handle,
    messages: [{ id: 'm0', role: 'user', text: 'pay the fee', ts: 0 }],
    task: { projectId: 'project', title: 'Browser', prompt: 'pay the fee', project: {}, workflow: 'software-dev',
      agents: { do: { provider: 'mock', mcpConnections: ['browser:chrome-devtools'] } } },
  } as any);
  /** Run attempts as Temporal would: again after a retryable failure, at most `limit`. */
  const run = async (limit = 3) => {
    const failures: any[] = [];
    for (; attempt <= limit; attempt++) {
      try { await turn(); break; } catch (error) { failures.push(error); if ((error as any).nonRetryable) break; }
    }
    return failures;
  };
  const events = async () => (await store.eventsSince('browser-task', 0)) as any[];
  const close = async () => { context.mockRestore(); await new Promise((resolve) => setTimeout(resolve, 100)); await store.close(); };
  return { run, seen, events, close };
}

afterEach(() => { browser.outcome = 'ready'; });

describe('a browser that cannot start', () => {
  it('for a reason a retry would not change: the first attempt goes on without it, and the agent is told why and what to do', async () => {
    const turn = await turnOf('blocked');
    try {
      expect(await turn.run()).toEqual([]);
      // One attempt, no restart: nothing to retry.
      expect(turn.seen).toHaveLength(1);
      expect(turn.seen[0]!.tools).not.toContain('chrome-devtools');
      expect(turn.seen[0]!.prompt).toContain(NOTICE);
      const started = (await turn.events()).filter((event) => event.type === 'agent.activity' && event.payload.id === 'tools-unavailable');
      expect(started.map((event) => [event.payload.title, event.payload.detail, event.payload.attempt])).toEqual([[
        'Started without chrome-devtools',
        'port 19222, which your browser tools\' browser uses, is held by your job job-18f48038 (chrome, pid 46128): stop it (stop_job) or start your own browser on another port.',
        1]]);
      expect((await turn.events()).filter((event) => event.type === 'turn.resumed')).toEqual([]);
    } finally { await turn.close(); }
  });

  it('for a reason its check cannot name: retried once, and the retry goes on without it, as before', async () => {
    const turn = await turnOf('flaky');
    try {
      const failures = await turn.run();
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ type: 'agent-infra', nonRetryable: false, message: "The agent's tools didn't start: chrome-devtools (failed)" });
      expect(turn.seen.map((s) => s.optional)).toEqual([true]);
      expect(turn.seen[0]!.prompt).toContain("[tavya notice] These tools didn't start this turn, so they are unavailable: chrome-devtools.");
    } finally { await turn.close(); }
  });

  it('is started as usual when nothing stands in its way', async () => {
    const turn = await turnOf('ready');
    try {
      expect(await turn.run()).toEqual([]);
      expect(turn.seen).toEqual([expect.objectContaining({ tools: ['chrome-devtools'] })]);
      // The agent knows which port and profile are its browser tools'.
      expect(turn.seen[0]!.prompt).toContain('Your browser tools drive a browser on port 19222 of this computer');
    } finally { await turn.close(); }
  });

  it('is left out of connection preparation with its reason, whether or not this is a retry', async () => {
    browser.outcome = 'blocked';
    const world = { handle: { version: 2, sealedProviderRef: 'test', root: '/w' } } as any;
    for (const toolsOptional of [false, true]) {
      const unavailable: Array<[string, string | undefined]> = [];
      const servers = await prepareConnections(undefined, world, ['browser:chrome-devtools'], 'project', 'task', () => {}, undefined,
        { toolsOptional, onUnavailable: (name, reason) => unavailable.push([name, reason]) });
      expect(servers).toEqual([]);
      expect(unavailable).toEqual([['chrome-devtools', expect.stringContaining('held by your job job-18f48038')]]);
    }
  });
});
