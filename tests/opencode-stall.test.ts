import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AcpAdapter, openCodeTimeouts, OPENCODE_SILENCE_MS, OPENCODE_SLOW_HEADERS_MS } from '../src/agent/acp.js';
import { ModelRequestStalled } from '../src/agent/limits.js';
import { AgentMadeNoProgress, noProgressGuard, ProviderKeepsFailing, providerTraceOf, withProviderTrace } from '../src/agent/no-progress.js';
import { localProviderCli } from '../src/agent/provider-cli.js';
import stallGuard from '../src/agent/opencode-stall-guard.mjs';

/**
 * A model request the provider never answers (task #1243). OpenCode 1.18.35
 * drops a request whose provider sends nothing at all for its header or
 * stream timeout and retries it five times, so a silent provider held a turn
 * half an hour before it failed in OpenCode's words; and harness-eval, whose
 * OpenCode ran without tavya's dependency mark, saw such requests never return.
 *
 * tavya's stall guard ends the turn after the request and its one retry, with
 * a plain message. Waiting counts bytes, not time: a provider that keeps its
 * stream alive past the timeout (OpenRouter's keep-alive comments, a long
 * thought) is waited on for as long as it takes.
 *
 * The real pinned OpenCode runs each turn through tavya's adapter, against a
 * vendor on this machine. The silence limit is shortened to SILENCE_MS
 * (KARMAX_OPENCODE_SILENCE_MS) so a turn takes seconds, not minutes.
 */
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'models-dev-effort.json');
const MODEL = 'openrouter/google/gemini-4-neon';
const SILENCE_MS = 3_000;
const opencode = localProviderCli('opencode');
const haveOpenCode = path.isAbsolute(opencode) && fs.existsSync(opencode);

type Mode = 'silent' | 'headers-only' | 'alive-then-answer';

describe('the stall guard\'s rule', () => {
  const status = (sessionID: string, type: string, message?: string) =>
    ({ type: 'session.status', properties: { sessionID, status: { type, ...(message ? { attempt: 1, message } : {}) } } });
  const headers = 'Provider response headers timed out after 300000ms';

  it('stops a request only when it and its retry both got nothing', () => {
    const seen = new Map();
    expect(stallGuard.stallRecord(seen, status('s', 'retry', headers))).toBeUndefined();
    expect(stallGuard.stallRecord(seen, status('s', 'retry', 'SSE read timed out'), 7))
      .toEqual({ sessionID: 's', attempts: 2, message: 'SSE read timed out', at: 7 });
  });

  it('starts the count again on anything the provider answered, another failure or an idle session', () => {
    const seen = new Map();
    const reset = [
      { type: 'message.part.delta', properties: { sessionID: 's', field: 'text', delta: 'hi' } },
      { type: 'message.part.updated', properties: { part: { sessionID: 's', type: 'reasoning' } } },
      status('s', 'retry', 'Provider is overloaded'),
      status('s', 'idle'),
    ];
    for (const event of reset) {
      expect(stallGuard.stallRecord(seen, status('s', 'retry', headers))).toBeUndefined();
      expect(stallGuard.stallRecord(seen, event)).toBeUndefined();
    }
    // A step's start is not an answer: a stream that sends headers, then nothing, makes one.
    stallGuard.stallRecord(seen, status('s', 'retry', headers));
    stallGuard.stallRecord(seen, { type: 'message.part.updated', properties: { part: { sessionID: 's', type: 'step-start' } } });
    expect(stallGuard.stallRecord(seen, status('s', 'retry', headers))).toMatchObject({ sessionID: 's', attempts: 2 });
  });

  it('counts each session on its own', () => {
    const seen = new Map();
    expect(stallGuard.stallRecord(seen, status('a', 'retry', headers))).toBeUndefined();
    expect(stallGuard.stallRecord(seen, status('b', 'retry', headers))).toBeUndefined();
    expect(stallGuard.stallRecord(seen, status('a', 'retry', headers))).toMatchObject({ sessionID: 'a' });
  });
});

describe('the provider trace (so-arena#6)', () => {
  const retry = (sessionID: string, message: string) =>
    ({ type: 'session.status', properties: { sessionID, status: { type: 'retry', attempt: 1, message } } });
  const step = (sessionID: string, id: string, input: number, cached: number) =>
    ({ type: 'message.part.updated', properties: { part: { sessionID, id, type: 'step-finish', tokens: { input, cache: { read: cached } } } } });

  it('counts a provider failure (a dropped stream, a 5xx, a 429), not anything else', () => {
    const traces = new Map();
    for (const message of ['Provider is overloaded', 'Network connection lost.', '{"code":502}', 'Too Many Requests', 'SSE read timed out'])
      expect(stallGuard.providerTrace(traces, retry('s', message), 5)).toMatchObject({ sessionID: 's' });
    expect(traces.get('s')).toMatchObject({ drops: 5, dropsSinceStep: 5, finished: 0, error: 'SSE read timed out', at: 5 });
    // A request the model got wrong is not the provider's failure.
    expect(stallGuard.providerTrace(traces, retry('s', 'Invalid tool arguments'))).toBeUndefined();
    expect(stallGuard.providerTrace(traces, { type: 'session.status', properties: { sessionID: 's', status: { type: 'idle' } } })).toBeUndefined();
  });

  it('takes the size from each finished step, once per step, and starts the drops since one again', () => {
    const traces = new Map();
    stallGuard.providerTrace(traces, retry('s', 'Provider is overloaded'));
    expect(stallGuard.providerTrace(traces, step('s', 'p1', 2_379, 596_964))).toMatchObject({ finished: 1, drops: 1, dropsSinceStep: 0, context: 599_343 });
    expect(stallGuard.providerTrace(traces, step('s', 'p1', 2_379, 596_964))).toBeUndefined();
  });

  it('stops only at a failure at the size already failed, with nothing finished since', () => {
    const traces = new Map();
    const trace = stallGuard.providerTrace(traces, retry('s', 'Provider is overloaded'))!;
    trace.context = 602_000;
    expect(stallGuard.stuckRecord(trace, 610_000, 9)).toEqual({ sessionID: 's', kind: 'stuck', drops: 1, context: 602_000, error: 'Provider is overloaded', at: 9 });
    // ±10%: a conversation that shrank (compacted) or grew past it is another size.
    expect(stallGuard.stuckRecord(trace, 500_000)).toBeUndefined();
    expect(stallGuard.stuckRecord(trace, 0)).toBeUndefined();
    // A step finished since: it moves, so it is not stuck.
    stallGuard.providerTrace(traces, step('s', 'p2', 1_000, 601_000));
    stallGuard.providerTrace(traces, retry('s', 'Provider is overloaded'));
    expect(stallGuard.stuckRecord(traces.get('s'), 602_000)).toBeUndefined();
  });

  it('reads the size of a continued conversation from its newest finished response', () => {
    expect(stallGuard.messagesContext([
      { info: { role: 'assistant', finish: 'tool-calls', tokens: { input: 2_379, cache: { read: 596_964 } } } },
      { info: { role: 'assistant', error: {}, tokens: { input: 0, cache: { read: 0 } } } },
      { info: { role: 'user' } },
    ])).toBe(599_343);
  });

  it('keeps keys and tokens out of the provider error it records', () => {
    expect(stallGuard.scrub('401 from https://x?key=abcdef123456 Bearer eyJhbGciOiJIUzI1NiJ9xyz sk-or-v1-0123456789abcdef'))
      .toBe('401 from https://x?key=[redacted] Bearer [redacted] [redacted]');
    expect(stallGuard.scrub('x'.repeat(500)).length).toBeLessThanOrEqual(200);
  });
});

describe('how long OpenCode waits on a silent provider', () => {
  it('is five minutes of nothing at all, and ten for Gemini\'s and DeepSeek\'s first bytes', () => {
    expect(openCodeTimeouts('anthropic/claude-opus-5-5', {})).toEqual({ headerTimeout: OPENCODE_SILENCE_MS, chunkTimeout: OPENCODE_SILENCE_MS });
    expect(openCodeTimeouts('openrouter/google/gemini-4-neon', {})).toEqual({ headerTimeout: OPENCODE_SLOW_HEADERS_MS, chunkTimeout: OPENCODE_SILENCE_MS });
    expect(openCodeTimeouts('deepseek/deepseek-v4-pro', {})).toEqual({ headerTimeout: OPENCODE_SLOW_HEADERS_MS, chunkTimeout: OPENCODE_SILENCE_MS });
    expect(OPENCODE_SILENCE_MS).toBe(300_000);
    expect(openCodeTimeouts('anthropic/claude-opus-5-5', { KARMAX_OPENCODE_SILENCE_MS: '3000' })).toEqual({ headerTimeout: 3000, chunkTimeout: 3000 });
  });
});

describe.skipIf(!haveOpenCode)('an OpenCode turn whose model request the provider never answers', () => {
  let registry: http.Server;
  let vendor: http.Server;
  let mode: Mode = 'silent';
  /** The turn's own requests (with tools), not its title's. */
  let requests = 0;
  let base = '';
  let dir = '';
  const saved = { ...process.env };
  const ENV = ['KARMAX_OPENCODE_CMD', 'OPENCODE_MODELS_PATH', 'OPENCODE_DISABLE_MODELS_FETCH', 'KARMAX_HOME', 'npm_config_registry',
    'KARMAX_OPENCODE_SILENCE_MS'];

  const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, number>) =>
    `data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'google/gemini-4-neon',
      choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;

  beforeAll(async () => {
    registry = http.createServer(() => { /* never answers: nothing may be installed */ });
    vendor = http.createServer((req, res) => {
      let body = '';
      req.on('data', (part) => { body += part; });
      req.on('end', () => {
        const turnRequest = /"tools"\s*:\s*\[/.test(body);
        if (turnRequest) requests++;
        if (mode === 'silent' && turnRequest) return; // accepted, never answered
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.flushHeaders();
        if (mode === 'headers-only' && turnRequest) return;
        const answer = () => {
          res.write(chunk({ role: 'assistant', content: 'hello there' }));
          res.write(chunk({}, 'stop', { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }));
          res.end('data: [DONE]\n\n');
        };
        if (mode !== 'alive-then-answer' || !turnRequest) return answer();
        // OpenRouter's keep-alive while the model thinks: comments, no content,
        // for well over the silence limit.
        let beats = 0;
        const beat = setInterval(() => {
          if (++beats * 1000 < SILENCE_MS * 3) { res.write(': OPENROUTER PROCESSING\n\n'); return; }
          clearInterval(beat);
          answer();
        }, 1000);
        res.on('close', () => clearInterval(beat));
      });
    });
    await Promise.all([registry, vendor].map((server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))));
    base = `http://127.0.0.1:${(vendor.address() as any).port}/v1`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-opencode-stall-'));
    Object.assign(process.env, {
      KARMAX_OPENCODE_CMD: opencode,
      OPENCODE_MODELS_PATH: FIXTURE,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      KARMAX_HOME: path.join(dir, 'karmax-home'),
      npm_config_registry: `http://127.0.0.1:${(registry.address() as any).port}/`,
      KARMAX_OPENCODE_SILENCE_MS: String(SILENCE_MS),
    });
  });
  afterAll(() => {
    for (const server of [registry, vendor]) { server?.closeAllConnections(); server?.close(); }
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => { requests = 0; });

  /** A turn as tavya runs it, from a fresh home whose vendor is the one here. */
  function turn(): { result: Promise<{ output?: string }>; stop: () => void } {
    const home = path.join(dir, `home-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(path.join(home, 'config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config', 'opencode', 'opencode.json'),
      JSON.stringify({ provider: { openrouter: { options: { baseURL: base } } } }));
    const world = path.join(dir, 'world');
    fs.mkdirSync(world, { recursive: true });
    const abort = new AbortController();
    const result = new AcpAdapter('opencode').runTurn({
      profile: { id: 'p', name: 'Agent', provider: 'opencode', modelProvider: 'openrouter', model: MODEL, role: 'do' },
      world: { handle: { id: 'w', root: world, branch: 'task', base: 'main' } },
      messages: [{ id: 'm', role: 'user', text: 'say hi', ts: 0 }],
      systemPrompt: 'Be brief.',
      role: 'do',
      resolvedAuth: { apiKey: 'test-key', configHome: home },
    } as any, { emit() {}, emitActivity() {}, onSession() {}, signal: abort.signal } as any) as Promise<{ output?: string }>;
    return { result, stop: () => abort.abort() };
  }

  /** How the turn ended, within `limitMs`: its result, its failure, or 'still waiting'. */
  async function settle(limitMs: number): Promise<{ ms: number; output?: string; error?: unknown; waiting?: true }> {
    const began = Date.now();
    const { result, stop } = turn();
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      result.then((value) => ({ output: value.output }), (error) => ({ error })),
      new Promise<{ waiting: true }>((resolve) => { timer = setTimeout(() => resolve({ waiting: true }), limitMs); }),
    ]);
    clearTimeout(timer);
    const ms = Date.now() - began;
    if ('waiting' in outcome) { stop(); await result.catch(() => undefined); }
    return { ms, ...outcome };
  }

  for (const silent of ['silent', 'headers-only'] as const) {
    it(`ends after the request and one retry, with a plain message (${silent === 'silent' ? 'no answer at all' : 'headers, then nothing'})`, async () => {
      mode = silent;
      const ended = await settle(60_000);
      expect(ended.waiting, `the turn was still waiting after ${ended.ms} ms`).toBeUndefined();
      expect(ended.error).toBeInstanceOf(ModelRequestStalled);
      expect((ended.error as Error).message).toMatch(
        /^OpenRouter sent nothing for 3 seconds on a model request, and again when it was retried\./);
      // The request and its one retry; OpenCode alone would have sent six.
      expect(requests).toBe(2);
    }, 90_000);
  }

  it('waits as long as a provider keeps its stream alive, and gets the answer', async () => {
    mode = 'alive-then-answer';
    const ended = await settle(60_000);
    expect(ended.error).toBeUndefined();
    expect(ended.output).toBe('hello there');
    // Longer than the silence limit, in one request: kept alive, never cut off.
    expect(ended.ms).toBeGreaterThan(SILENCE_MS * 3);
    expect(requests).toBe(1);
  }, 90_000);
});

// Since task #1250 a stalled request is a provider outage like a 502: the
// activity does not retry it at once (the stall guard already did), the
// workflow waits it out (tests/provider-outage.test.ts), and the next turn
// continues the stopped session rather than starting the turn over.
describe('a turn whose model request stalled', () => {
  it('fails as a provider outage, waited out by the workflow, and the next turn continues its session', async () => {
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    const { Store } = await import('../src/store/db.js');
    const { WorldRegistry } = await import('../src/world/registry.js');
    const store = await Store.create(':memory:');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-stalled-turn-'));
    const handle = { version: 2, kind: 'worktree', id: 'stalled-task', root, branch: 'tavya/stalled-task', base: 'main' };
    const world = {
      handle, async exec() { return { code: 0, stdout: '', stderr: '' }; },
      async writeFile() {}, async readFile() { return ''; }, async listFiles() { return []; }, async destroy() {},
    };
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'worktree', async create() { throw new Error('unused'); }, async open() { return world; }, async destroy() {} } as any);
    const stalled = new ModelRequestStalled('OpenRouter', 300_000, 'Provider response headers timed out after 300000ms');
    const heard: { session?: string; texts: string[] }[] = [];
    let fail = true;
    const adapters = new Map([['mock', { provider: 'mock', runTurn: async (input: any, ctx: any) => {
      heard.push({ session: input.session, texts: input.messages.slice(input.deliveredMessages ?? 0).map((m: any) => m.text) });
      if (fail) { await ctx.onSession?.('sess-stalled'); throw stalled; }
      return { termination: { kind: 'success' }, session: input.session ?? 'sess-new', output: 'done' };
    } }]]) as any;
    const core = makeCoreActivities({ store, worlds, adapters, profiles: new ProfileResolver(store, 'mock') });
    const task = { taskId: 'stalled-task', projectId: 'project', title: 'Fix', prompt: 'fix it', project: {}, workflow: 'software-dev' };
    const asked = { id: 'm0', role: 'user', text: 'fix it', ts: 0 };
    try {
      const error = await core.runAgentTurn({ taskId: 'stalled-task', role: 'do', worldHandle: handle, messages: [asked], task } as any)
        .then(() => undefined, (caught) => caught);
      expect(error).toMatchObject({ type: 'agent-infra', nonRetryable: true, details: [{ outage: 'provider', reason: 'no answer for 5 minutes' }] });
      expect(error.message).toBe(stalled.message);
      expect(error.message).toMatch(/^OpenRouter sent nothing for 5 minutes on a model request, and again when it was retried\./);

      // The workflow's retry after its wait: the same agent, from the session it
      // started from (none: the first turn), with a person's message that ended
      // the wait. It continues the stalled session with a notice and that message,
      // not the turn's input again.
      fail = false;
      const said = { id: 'm1', role: 'user', text: 'any news?', ts: 1 };
      const result = await core.runAgentTurn({ taskId: 'stalled-task', role: 'do', worldHandle: handle, messages: [asked, said], task } as any);
      expect(heard[1]!.session).toBe('sess-stalled');
      expect(heard[1]!.texts).toHaveLength(2);
      expect(heard[1]!.texts[0]).toMatch(/^\(This turn was interrupted mid-run because the model provider was unavailable \(no answer for 5 minutes\); tavya waited and is continuing it\./);
      expect(heard[1]!.texts[1]).toBe('any news?');
      // Both messages count as read: neither is handed to the next turn again.
      expect(result.delivered).toBe(2);
      // Continued once: a later turn starts as usual.
      const later = await core.runAgentTurn({ taskId: 'stalled-task', role: 'do', worldHandle: handle, messages: [asked, said],
        session: 'sess-stalled', deliveredMessages: 2, task } as any);
      expect(later.output).toBe('done');
      expect(heard[2]!.texts).toEqual([]);
      expect(await store.eventsOfType('stalled-task', 'turn.resumed')).toHaveLength(1);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// so-arena#6: a provider that keeps failing a conversation at its size. The
// first failure is waited out and continued at that size, with one line for
// the agent; failing again there with nothing finished stops the turn for a
// person (agent-stalled) instead of another round of retries; a person's
// Retry continues at that size again, without the line a second time. Each
// failure is one turn.model-failure event (metrics).
describe('a provider that keeps failing a conversation at its size', () => {
  it('stops the continuation at its first failure there, tells the agent once, and records each failure', async () => {
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    const { Store } = await import('../src/store/db.js');
    const { WorldRegistry } = await import('../src/world/registry.js');
    const { ProviderStreamError } = await import('../src/agent/limits.js');
    const { MOCK_PROVIDER_DOWN } = await import('../src/agent/mock.js');
    const store = await Store.create(':memory:');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-stuck-turn-'));
    const handle = { version: 2, kind: 'worktree', id: 'stuck-task', root, branch: 'tavya/stuck-task', base: 'main' };
    const world = {
      handle, async exec() { return { code: 0, stdout: '', stderr: '' }; },
      async writeFile() {}, async readFile() { return ''; }, async listFiles() { return []; }, async destroy() {},
    };
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'worktree', async create() { throw new Error('unused'); }, async open() { return world; }, async destroy() {} } as any);
    const trace = { drops: 6, dropsSinceStep: 6, finished: 0, context: 602_000, error: 'Provider is overloaded' };
    const heard: { session?: string; stuck?: number; texts: string[] }[] = [];
    const outcomes: Array<'drop' | 'stuck' | 'ok'> = ['drop', 'stuck', 'ok'];
    const adapters = new Map([['mock', { provider: 'mock', runTurn: async (input: any, ctx: any) => {
      heard.push({ session: input.session, stuck: input.stuckContext, texts: input.messages.slice(input.deliveredMessages ?? 0).map((m: any) => m.text) });
      const next = outcomes.shift();
      if (next !== 'ok') await ctx.onSession?.('sess-stuck');
      if (next === 'drop') throw withProviderTrace(new ProviderStreamError(MOCK_PROVIDER_DOWN), trace);
      if (next === 'stuck') throw new ProviderKeepsFailing('OpenRouter', { ...trace, drops: 1, dropsSinceStep: 1 });
      return { termination: { kind: 'success' }, session: input.session ?? 'sess-new', output: 'done' };
    } }]]) as any;
    const core = makeCoreActivities({ store, worlds, adapters, profiles: new ProfileResolver(store, 'mock') });
    const task = { taskId: 'stuck-task', projectId: 'project', title: 'Paper', prompt: 'write it', project: {}, workflow: 'software-dev' };
    const asked = { id: 'm0', role: 'user', text: 'write it', ts: 0 };
    const sizeLine = "Your last requests failed at this conversation's size (~602K tokens): do the next step in smaller pieces";
    try {
      // 1. The provider fails the turn: an outage the workflow waits out, with what the provider did.
      const dropped = await core.runAgentTurn({ taskId: 'stuck-task', role: 'do', worldHandle: handle, messages: [asked], task } as any)
        .then(() => undefined, (caught) => caught);
      expect(dropped).toMatchObject({ type: 'agent-infra', details: [{ outage: 'provider', trace }] });

      // 2. Continued after the wait: at the size it failed, told once what to do differently.
      const stuck = await core.runAgentTurn({ taskId: 'stuck-task', role: 'do', worldHandle: handle, messages: [asked], task } as any)
        .then(() => undefined, (caught) => caught);
      expect(heard[1]).toMatchObject({ session: 'sess-stuck', stuck: 602_000 });
      expect(heard[1]!.texts[0]).toContain(sizeLine);
      // Failing there again stops the turn for a person, leading with another model.
      expect(stuck).toMatchObject({ type: 'agent-stalled', nonRetryable: true });
      expect(stuck.message).toBe("The model provider keeps failing at this conversation's size. Choose another model, or start a new attempt. "
        + '(OpenRouter: Provider is overloaded · 1 request dropped · ~602K tokens)');

      // 3. A person's Retry continues there, stopping early again if it fails; the line is not said twice.
      const retried = await core.runAgentTurn({ taskId: 'stuck-task', role: 'do', worldHandle: handle, messages: [asked], task } as any);
      expect(retried.output).toBe('done');
      expect(heard[2]).toMatchObject({ session: 'sess-stuck', stuck: 602_000 });
      expect(heard[2]!.texts[0]).toMatch(/^\(tavya stopped this turn: the model provider kept failing at this conversation's size\. A person chose to continue it\./);
      expect(heard[2]!.texts[0]).not.toContain(sizeLine);

      // Each failure is one event for the metrics.
      const failures = (await store.eventsOfType('stuck-task', 'turn.model-failure')).map((event: any) => event.payload);
      expect(failures).toEqual([
        expect.objectContaining({ role: 'do', harness: 'mock', kind: 'provider-drop', drops: 6, context: 602_000, error: 'Provider is overloaded' }),
        expect.objectContaining({ role: 'do', harness: 'mock', kind: 'provider-stuck', drops: 1, context: 602_000 }),
      ]);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Responses lost before anything ran (task #1337). The vendor here answers as
 * OpenRouter answered #1337's Gemini 4 Neon 741 times (recorded 2026-12-09):
 * a thought, then `finish_reason: "error"`, `native_finish_reason:
 * "MALFORMED_FUNCTION_CALL"`, zero usage and no error object. OpenCode 1.18.35
 * records that as finish `unknown` and asks the model again with nothing new;
 * tavya's plugin now tells the model what happened before the next request, and
 * stops the session after LOST_RESPONSES_LIMIT in a row. A response cut off at
 * the output limit (`length`) ends OpenCode's turn silently: the next request
 * says so, naming the limit.
 */
describe.skipIf(!haveOpenCode)('an OpenCode turn whose model responses are lost before anything ran', () => {
  let registry: http.Server;
  let vendor: http.Server;
  /** What each turn request (with tools) gets: 'malformed', 'length', a tool call reading the brief, or text. */
  let script: Array<'malformed' | 'length' | 'read' | 'text' | 'drop'> = [];
  let bodies: string[] = [];
  let base = '';
  let dir = '';
  let world = '';
  const saved = { ...process.env };
  const ENV = ['KARMAX_OPENCODE_CMD', 'OPENCODE_MODELS_PATH', 'OPENCODE_DISABLE_MODELS_FETCH', 'KARMAX_HOME', 'npm_config_registry'];

  const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({ id: 'gen-1337', object: 'chat.completion.chunk', created: 1, model: 'google/gemini-4-neon', provider: 'Google',
      choices: [{ index: 0, delta, finish_reason: finish, native_finish_reason: extra.native ?? null }],
      ...(extra.usage ? { usage: extra.usage } : {}) })}\n\n`;
  const thinking = (text: string) => chunk({ role: 'assistant', content: '', reasoning: text,
    reasoning_details: [{ type: 'reasoning.text', text, format: 'google-gemini-v1', index: 0 }] });
  const zero = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 };

  beforeAll(async () => {
    registry = http.createServer(() => { /* never answers: nothing may be installed */ });
    vendor = http.createServer((req, res) => {
      let body = '';
      req.on('data', (part) => { body += part; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const turnRequest = /"tools"\s*:\s*\[/.test(body);
        const next = turnRequest ? (bodies.push(body), script.shift() ?? 'text') : 'text';
        if (next === 'drop') {
          // OpenRouter's answer to a Gemini request it lost mid-thought (so-arena#6).
          res.write(thinking('Writing the whole paper in one go now.'));
          res.write(`data: ${JSON.stringify({ error: { code: 502, message: 'Network connection lost.', metadata: { error_type: 'provider_unavailable' } } })}\n\n`);
          res.end();
          return;
        }
        if (next === 'malformed') {
          res.write(thinking('I am now calling karmax_control_create_sub_task with the full brief.'));
          res.write(chunk({ content: '', role: 'assistant', reasoning: null }, 'error', { native: 'MALFORMED_FUNCTION_CALL' }));
          res.write(chunk({ content: '', role: 'assistant' }, 'error', { native: 'MALFORMED_FUNCTION_CALL', usage: zero }));
        } else if (next === 'length') {
          res.write(thinking('Thinking about every beat of the video at length.'));
          res.write(chunk({ content: '', role: 'assistant' }, 'length', { native: 'MAX_TOKENS',
            usage: { prompt_tokens: 1000, completion_tokens: 64000, total_tokens: 65000, completion_tokens_details: { reasoning_tokens: 64000 } } }));
        } else if (next === 'read') {
          res.write(thinking('The brief is in a file now; I will read it back.'));
          res.write(chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_short', type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ filePath: path.join(world, 'BRIEF.md') }) } }] }));
          res.write(chunk({}, 'tool_calls', { native: 'STOP', usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } }));
        } else {
          res.write(chunk({ role: 'assistant', content: 'Created the sub-task.' }));
          res.write(chunk({}, 'stop', { native: 'STOP', usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }));
        }
        res.end('data: [DONE]\n\n');
      });
    });
    await Promise.all([registry, vendor].map((server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))));
    base = `http://127.0.0.1:${(vendor.address() as any).port}/v1`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-opencode-lost-'));
    world = path.join(dir, 'world');
    fs.mkdirSync(world, { recursive: true });
    fs.writeFileSync(path.join(world, 'BRIEF.md'), '# Launch video brief\n');
    Object.assign(process.env, {
      KARMAX_OPENCODE_CMD: opencode,
      OPENCODE_MODELS_PATH: FIXTURE,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      KARMAX_HOME: path.join(dir, 'karmax-home'),
      npm_config_registry: `http://127.0.0.1:${(registry.address() as any).port}/`,
    });
  });
  afterAll(() => {
    for (const server of [registry, vendor]) { server?.closeAllConnections(); server?.close(); }
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => { bodies = []; });

  /** A home whose vendor is the one here. */
  function home(): string {
    const at = path.join(dir, `home-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(path.join(at, 'config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(at, 'config', 'opencode', 'opencode.json'),
      JSON.stringify({ provider: { openrouter: { options: { baseURL: base } } } }));
    return at;
  }
  /** A turn as tavya runs it, in `configHome`, continuing `session` if given. */
  function turn(configHome: string, session?: string, extra: Record<string, unknown> = {}, activities: any[] = []) {
    return new AcpAdapter('opencode').runTurn({
      profile: { id: 'p', name: 'Agent', provider: 'opencode', modelProvider: 'openrouter', model: MODEL, role: 'do' },
      world: { handle: { id: 'w', root: world, branch: 'task', base: 'main' } },
      messages: [{ id: 'm', role: 'user', text: 'Create the launch-video sub-task.', ts: 0 }],
      ...(session ? { session, deliveredMessages: 1 } : {}),
      systemPrompt: 'Be brief.',
      role: 'do',
      resolvedAuth: { apiKey: 'test-key', configHome },
      ...extra,
    } as any, { emit() {}, emitActivity(activity: any) { activities.push(activity); }, onSession() {} } as any);
  }
  /** The text the model was sent last in a request body. */
  const lastUserText = (body: string) => {
    const messages = JSON.parse(body).messages as Array<{ role: string; content: unknown }>;
    const last = messages.filter((m) => m.role === 'user').at(-1)!;
    return typeof last.content === 'string' ? last.content : (last.content as Array<{ text?: string }>).map((p) => p.text ?? '').join('');
  };

  it('tells the model its response was lost, and its next, shorter call runs', async () => {
    script = ['malformed', 'read', 'text'];
    const result = await turn(home());
    expect(result.output).toBe('Created the sub-task.');
    expect(bodies).toHaveLength(3);
    // The first request carried no note; the second told the model what happened and what to do.
    expect(lastUserText(bodies[0]!)).not.toMatch(/tavya:/);
    expect(lastUserText(bodies[1]!)).toMatch(/^\(tavya: your last response ended before any of it ran: the model provider rejected what you were writing, with no error you could see \(finish reason "unknown"\)\./);
    // Its shorter call ran: the file it read came back to it.
    expect(bodies[2]).toContain('Launch video brief');
  }, 120_000);

  it('stops the turn when responses keep being lost even after the note', async () => {
    script = Array(8).fill('malformed');
    const error = await turn(home()).then(() => undefined, (caught) => caught);
    expect(error).toBeInstanceOf(AgentMadeNoProgress);
    expect(error.message).toMatch(/^The model's last 4 responses were lost: its provider rejected each before any of it ran \(finish reason "unknown"/);
    // OpenCode alone asks again for ever (#1337: 741 times).
    expect(bodies.length).toBeGreaterThanOrEqual(4);
    expect(bodies.length).toBeLessThanOrEqual(5);
  }, 120_000);

  it('names the output limit to the model after a response cut off at it', async () => {
    script = ['length'];
    const configHome = home();
    const first = await turn(configHome);
    // OpenCode ends its turn on a cut-off response, saying nothing.
    expect(first.output ?? '').toBe('');
    script = ['text'];
    const second = await turn(configHome, first.session);
    expect(second.output).toBe('Created the sub-task.');
    expect(bodies[1]).toMatch(/tavya: your last response was cut off at 64,000 output tokens, the most one response may write here \(thinking included\)/);
  }, 120_000);

  it('shows a request its provider dropped as dropped, not as an empty response, and the retry runs (so-arena#6)', async () => {
    script = ['drop', 'read', 'text'];
    const activities: any[] = [];
    const result = await turn(home(), undefined, {}, activities);
    expect(result.output).toBe('Created the sub-task.');
    expect(bodies).toHaveLength(3);
    const thoughts = activities.filter((a) => a.kind === 'reasoning').map((a) => [a.phase, a.title]);
    expect(thoughts).toEqual([['failed', 'Dropped by the provider'], ['completed', 'Reasoning']]);
    // The no-progress guard counts none of a dropped request's thinking.
    const guard = noProgressGuard(undefined, 0, { responses: 1, ms: 0 });
    const dropped = activities.find((a) => a.kind === 'reasoning' && a.phase === 'failed');
    expect(guard.observe(dropped, 1).fired).toBeUndefined();
    expect(guard.state()).toBeUndefined();
  }, 120_000);

  it('stops at the first drop when the conversation is still at the size its provider already failed (so-arena#6)', async () => {
    script = ['text'];
    const configHome = home();
    const first = await turn(configHome);
    bodies = [];
    script = ['drop', 'text'];
    // tavya continues a session the provider failed at 10 tokens (OpenCode's count for the reply above), nothing finished since.
    const error = await turn(configHome, first.session, { stuckContext: 10 }).then(() => undefined, (caught) => caught);
    expect(error).toBeInstanceOf(ProviderKeepsFailing);
    // OpenCode's own words for the retry (its final error says "Network connection lost").
    expect(error.message).toBe("The model provider keeps failing at this conversation's size. Choose another model, or start a new attempt. "
      + '(OpenRouter: Provider is overloaded · 1 request dropped · ~0K tokens)');
    expect(error.trace).toMatchObject({ drops: 1, finished: 0, context: 10 });
    // No retry was sent.
    expect(bodies).toHaveLength(1);
  }, 120_000);

  it('carries what the provider did to the turn on the error OpenCode gives up with', async () => {
    script = Array(8).fill('drop');
    const error = await turn(home()).then(() => undefined, (caught) => caught);
    expect(error.message).toMatch(/Network connection lost/);
    expect(providerTraceOf(error)).toMatchObject({ finished: 0, error: 'Provider is overloaded' });
    expect(providerTraceOf(error)!.drops).toBeGreaterThanOrEqual(5);
  }, 180_000);
});
