import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AcpAdapter, openCodeTimeouts, OPENCODE_SILENCE_MS, OPENCODE_SLOW_HEADERS_MS } from '../src/agent/acp.js';
import { ModelRequestStalled } from '../src/agent/limits.js';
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
