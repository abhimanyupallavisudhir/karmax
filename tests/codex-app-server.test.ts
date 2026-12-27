import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAdapter, codexDynamicTools, isRecoverableRemoteCodexCredentialFailure } from '../src/agent/codex.js';
import { providerFailure } from '../src/agent/limits.js';
import { SDK_CONTROL_TOOL_NAMES } from '../src/agent/tools.js';
import { REPLY_ONCE } from '../src/agent/turn-answer.js';

const STUB = `#!/usr/bin/env node
const fs = require('fs');
const readline = require('readline');
const out = process.env.STUB_REQUESTS_OUT;
if (out) fs.appendFileSync(out, JSON.stringify({ kind: 'harness-env', openai: process.env.OPENAI_API_KEY, codex: process.env.CODEX_API_KEY, database: process.env.DATABASE_URL, gatewayKey: process.env.TAVYA_MODEL_KEY, argv: process.argv.slice(2) }) + '\\n');
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id != null && out) fs.appendFileSync(out, JSON.stringify(msg) + '\\n');
  if (msg.method === 'initialize') send({ id: msg.id, result: { codexHome: process.env.CODEX_HOME } });
  else if (msg.method === 'account/rateLimits/read') send({ id: msg.id, result: {
    rateLimits: { primary: { usedPercent: 28, windowDurationMins: 10080, resetsAt: 1999999999 } },
  } });
  else if (msg.method === 'model/list') {
    // The login's catalog; without one, answer like an app-server too old to have it.
    if (process.env.STUB_MODELS) send({ id: msg.id, result: { data: JSON.parse(process.env.STUB_MODELS), nextCursor: null } });
    else send({ id: msg.id, error: { code: -32601, message: 'method not found' } });
  }
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: process.env.STUB_REPLAY ? 'thread-main' : 'thread-new' } } });
  else if (process.env.STUB_REPLAY && (msg.method === 'turn/steer' || msg.method === 'turn/interrupt')) send({ id: msg.id, result: {} });
  else if (process.env.STUB_REPLAY && msg.method === 'turn/start') {
    // Codex's own notifications, recorded from the real binary, paced so the
    // adapter acts on each before the next arrives.
    send({ id: msg.id, result: { turn: { id: 'turn-main-1' } } });
    const events = JSON.parse(fs.readFileSync(process.env.STUB_REPLAY, 'utf8')).events;
    if (process.env.STUB_MODE === 'replay-sub-fails') {
      // The same run, but the sub-agent's model fails: its terminal error and failed turn.
      const at = events.findIndex((e) => e.method === 'turn/completed' && e.params.threadId !== 'thread-main');
      events.splice(at, 1,
        { method: 'error', params: { threadId: events[at].params.threadId, turnId: events[at].params.turn.id, willRetry: false, error: { message: 'sub-agent model failed' } } },
        { method: 'turn/completed', params: { ...events[at].params, turn: { ...events[at].params.turn, status: 'failed', error: { message: 'sub-agent model failed' } } } });
    }
    const next = (i) => { if (i < events.length) { send(events[i]); setTimeout(() => next(i + 1), 40); } };
    next(0);
  }
  else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
  else if (msg.method === 'thread/fork') send({ id: msg.id, result: { thread: { id: 'thread-forked' } } });
  else if (msg.id === 5000) {
    // Karmax answered our dynamic-tool call; now finish the turn.
    send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  }
  else if (msg.method === 'turn/steer') {
    send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    setTimeout(() => send({ id: msg.id, result: {} }), 100);
  }
  else if (msg.method === 'turn/start') {
    // Codes from the pinned Codex protocol (0.180.0 has no usageLimitReached; audit R-10).
    if (process.env.STUB_MODE === 'rpc-gateway-spend-limit') { send({ id: msg.id, error: { code: -32000, message: 'Ask in #ai-access.', data: { codexErrorInfo: 'gatewaySpendLimitExceeded' } } }); return; }
    if (process.env.STUB_MODE === 'rpc-spend-limit') { send({ id: msg.id, error: { code: -32000, message: 'Your API project has reached its spend limit.', data: { codexErrorInfo: 'projectSpendLimitExceeded' } } }); return; }
    if (process.env.STUB_MODE?.startsWith('rpc-limit')) { send({ id: msg.id, error: { code: -32000, message: 'try again in 20s', data: { codexErrorInfo: process.env.STUB_MODE === 'rpc-limit-rate' ? 'rateLimitExceeded' : 'usageLimitExceeded' } } }); return; }
    if (process.env.STUB_MODE?.startsWith('rpc-local-')) { send({ id: msg.id, error: { code: -32603, message: process.env.STUB_MODE === 'rpc-local-disk' ? 'Disk quota exceeded' : 'npm registry HTTP 401 unauthorized' } }); return; }
    send({ id: msg.id, result: { turn: { id: 'turn-1' } } });
    if (process.env.STUB_MODE === 'stream') {
      send({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'msg-1', text: '' } } });
      for (const delta of ['d', 'o', 'ne']) send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-new', turnId: 'turn-1', itemId: 'msg-1', delta } });
    }
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'msg-1', text: 'done' } } });
    if (process.env.STUB_MODE === 'subagent') {
      send({ method: 'item/started', params: { threadId: 'thread-child', turnId: 'turn-c', item: { type: 'commandExecution', id: 'child-cmd', command: 'npm test' } } });
      send({ method: 'item/completed', params: { threadId: 'thread-child', turnId: 'turn-c', item: { type: 'agentMessage', id: 'child-msg', text: 'sub-agent finished' } } });
    }
    const mode = process.env.STUB_MODE || 'completed';
    if (mode === 'steer-race') { send({ method: 'turn/started', params: { turn: { id: 'turn-1' } } }); return; }
    if (mode === 'tool') {
      // A server→client request: the model called a karmax dynamic tool.
      send({ id: 5000, method: 'item/tool/call', params: { callId: 'c1', tool: 'confirm_decision', arguments: { action: 'confirm' } } });
      return;
    }
    if (mode === 'stderr-limit') { process.stderr.write('npm registry 429 rate limit exceeded'); process.exit(1); }
    if (mode === 'exit') process.exit(0);
    else if (mode === 'expired-app-token') {
      const detail = 'Provided authentication token is expired. Please try signing in again.';
      send({ method: 'mcpServer/startupStatus/updated', params: {
        name: 'codex_apps', status: 'failed', error: { message: detail, code: 'token_expired', status: 401 },
      } });
      send({ method: 'error', params: {
        // The real app-server's top-level error drops the MCP server identity;
        // correlation must use the preceding startup failure plus positive proof
        // that the main Codex account endpoint authenticated successfully.
        error: { message: detail, code: 'token_expired', status: 401 },
        willRetry: false,
      } });
      send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    }
    else if (mode === 'policy-block') {
      send({ method: 'error', params: {
        error: { message: 'This request was blocked by our safety systems. Reason: Potentially unintended activity.',
          codexErrorInfo: 'misalignmentPolicyViolation', status: 401 },
        willRetry: false,
      } });
    }
    else if (mode === 'cyber-block' || mode === 'bio-block') {
      // Codex's own wording for these blocks (0.180.0 binary): neither says "safety systems".
      send({ method: 'error', params: {
        error: mode === 'cyber-block'
          ? { message: 'This request has been flagged for possible cybersecurity risk.', codexErrorInfo: 'cyberPolicy' }
          : { message: 'This content was flagged for possible biological risk.', codexErrorInfo: 'bioPolicy' },
        willRetry: false,
      } });
    }
    else if (mode === 'spend-limit') {
      // Codex 0.172.0+ (#62329): a customer-set API spend limit, by scope; before it,
      // "Quota exceeded. Check your plan and billing details." (usageLimitExceeded).
      send({ method: 'error', params: {
        error: { message: 'Your API key has reached its spend limit.', codexErrorInfo: 'apiKeySpendLimitExceeded' },
        willRetry: false,
      } });
      send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'failed',
        error: { message: 'Your API key has reached its spend limit.', codexErrorInfo: 'apiKeySpendLimitExceeded' } } } });
    }
    else if (mode === 'gateway-spend-limit') {
      // Codex 0.180.0+ (#66999): a model gateway's spend limit, with the
      // gateway's own guidance as the message (here a made-up one).
      send({ method: 'error', params: {
        error: { message: 'Ask in #ai-access.', codexErrorInfo: 'gatewaySpendLimitExceeded' },
        willRetry: false,
      } });
      send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'failed',
        error: { message: 'Ask in #ai-access.', codexErrorInfo: 'gatewaySpendLimitExceeded' } } } });
    }
    else if (mode === 'expired-model-token') {
      send({ method: 'error', params: {
        error: {
          message: 'The access token expired while starting the model turn.',
          code: 'token_expired', status: 401, request_id: 'req_model_auth',
          authorization: 'Bearer must-never-be-archived',
        },
        willRetry: false,
      } });
    }
    else if (mode === 'reconnect-then-completed') {
      // Current Codex emits this while its Responses stream is retrying. The
      // enum is credential-looking, but willRetry=true makes the notification
      // explicitly non-terminal; karmax must wait for the eventual turn result.
      send({ method: 'error', params: {
        error: { message: 'Reconnecting... 2/5', codexErrorInfo: 'unauthorized', httpStatusCode: 401 },
        willRetry: true,
      } });
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'recovered' } } });
      send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    }
    else if (mode === 'usage') {
      // Real app-server order (verified against the pinned CLI): resuming replays
      // the previous turn's reading under its old id, then one update per model
      // request — last is that request, total the whole thread.
      const b = (input, cached, output) => ({ totalTokens: input + output, inputTokens: input, cachedInputTokens: cached,
        cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 1 });
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 't', turnId: 'turn-0',
        tokenUsage: { total: b(5000, 4000, 50), last: b(5000, 4000, 50), modelContextWindow: 258400 } } });
      send({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 't', turnId: 'turn-1',
        tokenUsage: { total: b(6000, 4800, 70), last: b(1000, 800, 20), modelContextWindow: 258400 } } });
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 't', turnId: 'turn-1',
        tokenUsage: { total: b(6000, 4800, 70), last: b(1000, 800, 20), modelContextWindow: 258400 } } }); // re-emitted, not a new request
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 't', turnId: 'turn-1',
        tokenUsage: { total: b(8000, 6400, 100), last: b(2000, 1600, 30), modelContextWindow: 258400 } } });
      send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    }
    else if (mode === 'interrupted') send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted', reason: 'server restart' } } });
    else if (mode === 'unsupported-model') {
      // Production 2026-10-12: Codex logs in colour even to a pipe.
      process.stderr.write('\\x1b[2m2026-10-12T00:00:00Z\\x1b[0m \\x1b[31mERROR\\x1b[0m \\x1b[2mcodex_app_server\\x1b[0m\\x1b[2m:\\x1b[0m Codex could not find bubblewrap on PATH.\\n');
      process.stderr.write('\\x1b[2m2026-10-12T00:00:01Z\\x1b[0m \\x1b[33mWARN\\x1b[0m \\x1b[2mcodex_core\\x1b[0m\\x1b[2m:\\x1b[0m Model metadata for gpt-6.1-sol not found.\\n');
      send({ method: 'error', params: { error: { message: '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \\'gpt-6.1-sol\\' model is not supported when using Codex with a ChatGPT account."}}' }, willRetry: false } });
    }
    else if (mode === 'failed') send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'failed', error: { message: 'model execution failed' } } } });
    else send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  }
});
`;

describe('CodexAdapter app-server security policy', () => {
  let dir: string | undefined;

  afterEach(() => {
    delete process.env.KARMAX_CODEX_EXEC_CMD;
    delete process.env.KARMAX_CODEX_USE_EXEC;
    delete process.env.STUB_REQUESTS_OUT;
    delete process.env.STUB_MODE;
    delete process.env.STUB_MODELS;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  let lastResult: any;
  let auth: Record<string, unknown> | undefined;
  let profileModel: string | undefined = 'gpt-5.5';
  async function run(session?: string, mode?: string, fork = false, ctx: any = {}, secretEnv?: Record<string, string>): Promise<any[]> {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-codex-app-server-'));
    const stub = path.join(dir, 'codex-stub.cjs');
    const requests = path.join(dir, 'requests.jsonl');
    fs.writeFileSync(stub, STUB);
    fs.chmodSync(stub, 0o755);
    process.env.KARMAX_CODEX_EXEC_CMD = stub;
    process.env.STUB_REQUESTS_OUT = requests;
    if (mode) process.env.STUB_MODE = mode;

    if (session) {
      const sessions = path.join(dir, 'sessions', 'forked');
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, `rollout-2026-09-09T00-00-00-${session}.jsonl`), JSON.stringify({
        ordinal: 0, type: 'session_meta', payload: { id: session, timestamp: '2026-09-09T00:00:00Z',
          history_mode: 'paginated', dynamic_tools: codexDynamicTools(false) },
      }) + '\n');
    }

    lastResult = await new CodexAdapter().runTurn(
      {
        profile: { id: 'p', name: 'codex', provider: 'codex', ...(profileModel ? { model: profileModel } : {}), role: 'merge', capabilities: [] },
        world: { handle: { id: 'w', root: dir, branch: 'task', base: 'main' } },
        messages: [{ id: 'm', role: 'user', text: 'prepare the branch', ts: 0 }],
        systemPrompt: 'Prepare the branch for merge.',
        role: 'merge',
        resolvedAuth: { configHome: dir, ...auth }, secretEnv,
        ...(session ? { session } : {}), ...(fork ? { fork: true } : {}),
      } as any,
      { emit() {}, emitActivity() {}, ...ctx } as any,
    );
    return fs.readFileSync(requests, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  }

  /** Subscription (app-server) turns used to report no usage at all, so every
   * GPT turn showed 0 tokens in Insights while its turns and time counted. */
  it.each(['fresh', 'resume', 'fork'])('keeps work secrets out of the harness and restores them only to shell tools (%s)', async (mode) => {
    const secretEnv = { OPENAI_API_KEY: 'project-openai', CODEX_API_KEY: 'project-codex', DATABASE_URL: 'project-db', NODE_OPTIONS: '--invalid-project-option' };
    const session = mode === 'fresh' ? undefined : '11111111-1111-4111-8111-111111111111';
    const records = await run(session, undefined, mode === 'fork', {}, secretEnv);
    expect(records.find(r => r.kind === 'harness-env').database).toBeUndefined();
    expect(records.find(r => r.kind === 'harness-env').openai).toBeFalsy();
    expect(records.find(r => r.kind === 'harness-env').codex).toBeFalsy();
    const method = mode === 'fresh' ? 'thread/start' : mode === 'fork' ? 'thread/fork' : 'thread/resume';
    expect(records.find(r => r.method === method).params.config['shell_environment_policy.set']).toEqual(secretEnv);
  });

  // A sub-agent's thread reports its turns on the main agent's connection
  // (#1103): recorded from Codex 0.180.0 by scripts/record-codex-subagent-events.mjs.
  const SUBAGENT_EVENTS = path.join(import.meta.dirname, 'fixtures', 'codex-subagent-events.json');
  const replay = (mode = 'replay', ctx: any = {}) => {
    process.env.STUB_REPLAY = SUBAGENT_EVENTS;
    return run(undefined, mode, false, ctx).finally(() => { delete process.env.STUB_REPLAY; });
  };

  it("Codex reports a sub-agent's turns on the main connection, under the sub-agent's thread (recorded)", () => {
    // What the adapter's scoping relies on. If a Codex upgrade changes it, re-record
    // and revisit the turn lifecycle in runAppServer.
    const { events, mainThread, codexVersion } = JSON.parse(fs.readFileSync(SUBAGENT_EVENTS, 'utf8'));
    const pinned = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).dependencies['@openai/codex'];
    // Upgrading Codex? node scripts/record-codex-subagent-events.mjs tests/fixtures/codex-subagent-events.json
    expect(codexVersion).toBe(pinned);
    const lifecycle = events.filter((e: any) => e.method === 'turn/started' || e.method === 'turn/completed')
      .map((e: any) => [e.method, e.params.threadId, e.params.turn.id, e.params.turn.rootTurnId]);
    expect(lifecycle).toEqual([
      ['turn/started', mainThread, 'turn-main-1', 'turn-main-1'],
      ['turn/started', 'thread-sub-1', 'turn-sub-1', 'turn-main-1'],
      ['turn/completed', 'thread-sub-1', 'turn-sub-1', 'turn-main-1'],
      ['turn/completed', mainThread, 'turn-main-1', 'turn-main-1'],
    ]);
    const subDone = events.findIndex((e: any) => e.method === 'turn/completed' && e.params.threadId !== mainThread);
    const mainAnswer = events.findIndex((e: any) => e.method === 'item/completed' && e.params.item.text === 'parent done');
    expect(subDone).toBeLessThan(mainAnswer);
  });

  it("waits for the main agent's turn to end, not a sub-agent's, and counts both agents' tokens", async () => {
    const activities: any[] = [];
    await replay('replay', { emitActivity: (activity: any) => { activities.push(activity); } });
    expect(lastResult.output).toBe('parent done');
    // Main: 100+10, then 300+30 twice; sub-agent: 200+20.
    expect(lastResult.usage).toMatchObject({ inputTokens: 900, outputTokens: 90 });
    expect(activities.filter((a) => a.bySubagent).map((a) => a.id)).toContain('m-c1');
  });

  it("stops the main agent's turn, not the sub-agent's", async () => {
    const controller = new AbortController();
    const records = await replay('replay', { signal: controller.signal, emitActivity: (activity: any) => {
      if (activity.bySubagent && activity.id === 'm-c1') controller.abort();
    } }).catch(() => fs.readFileSync(path.join(dir!, 'requests.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)));
    expect(records.filter((r) => r.method === 'turn/interrupt').map((r) => r.params))
      .toEqual([{ threadId: 'thread-main', turnId: 'turn-main-1' }]);
  });

  it("a sub-agent's failed turn does not fail the main agent's", async () => {
    const activities: any[] = [];
    await replay('replay-sub-fails', { emitActivity: (activity: any) => { activities.push(activity); } });
    expect(lastResult.output).toBe('parent done');
    expect(activities.find((a) => a.bySubagent && a.kind === 'error')?.detail).toMatch(/sub-agent model failed/);
  });

  // Model gateways (wiki features/model-gateways): Codex itself, with a model provider for the gateway.
  it("keeps a sub-agent thread's work and words out of the agent's answer (#1099)", async () => {
    const activities: any[] = [];
    await run(undefined, 'subagent', false, { emitActivity: (activity: any) => { activities.push(activity); } });
    expect(lastResult.output).toBe('done');
    expect(activities.filter((a) => a.bySubagent).map((a) => a.id)).toEqual(['child-cmd', 'child-msg']);
    expect(activities.find((a) => a.id === 'msg-1')).not.toHaveProperty('bySubagent');
  });

  it('runs Codex through a model gateway as a Responses provider, its key in the environment only', async () => {
    auth = { gateway: { baseUrl: 'https://openrouter.example/api/v1', apiKey: 'sk-or-org', model: 'openai/gpt-6.1-sol' } };
    try {
      const records = await run();
      const harness = records.find((r) => r.kind === 'harness-env');
      expect(harness.gatewayKey).toBe('sk-or-org');
      expect(harness.openai).toBeFalsy();
      expect(harness.argv.join(' ')).not.toContain('sk-or-org');
      const flags = harness.argv.filter((_: string, index: number) => harness.argv[index - 1] === '-c');
      expect(flags).toEqual(expect.arrayContaining(['model_provider="tavya"', 'model_providers.tavya.base_url="https://openrouter.example/api/v1"',
        'model_providers.tavya.env_key="TAVYA_MODEL_KEY"', 'model_providers.tavya.wire_api="responses"']));
      expect(records.find((r) => r.method === 'thread/start')?.params).toMatchObject({ model: 'openai/gpt-6.1-sol' });
    } finally { auth = undefined; }
  });

  // OpenAI refuses a ChatGPT login any model its catalog does not list: tavya's
  // old Codex default gpt-5.5 stopped task #1123 on 2026-11-30 (tavya-error
  // 3cf7e3b3d723746a), and a model someone chose can be retired the same way.
  describe("runs on a model the login lists", () => {
    const LOGIN_MODELS = [
      { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
      { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    ];
    const modelOf = (records: any[], method: string) => records.find((r) => r.method === method)?.params?.model;
    afterEach(() => { profileModel = 'gpt-5.5'; });

    it("runs a model the login no longer lists on the nearest one it lists, and says so", async () => {
      process.env.STUB_MODELS = JSON.stringify(LOGIN_MODELS);
      const activities: any[] = [];
      const records = await run(undefined, undefined, false, { emitActivity: (activity: any) => { activities.push(activity); } });
      expect(records.find((r) => r.method === 'model/list')?.params).toMatchObject({ includeHidden: true });
      expect(modelOf(records, 'thread/start')).toBe('gpt-6.2-sol');
      expect(modelOf(records, 'turn/start')).toBe('gpt-6.2-sol');
      expect(activities.find((a) => a.id === 'model-replaced')?.title).toBe("Ran on gpt-6.2-sol: gpt-5.5 isn't offered for this login");
    });

    it('keeps a model the login lists', async () => {
      process.env.STUB_MODELS = JSON.stringify(LOGIN_MODELS);
      profileModel = 'gpt-6.1-sol';
      const activities: any[] = [];
      const records = await run(undefined, undefined, false, { emitActivity: (activity: any) => { activities.push(activity); } });
      expect(modelOf(records, 'thread/start')).toBe('gpt-6.1-sol');
      expect(modelOf(records, 'turn/start')).toBe('gpt-6.1-sol');
      expect(activities.some((a) => a.id === 'model-replaced')).toBe(false);
    });

    it("names the login's default for a profile without a model, so a resumed thread leaves its old one", async () => {
      process.env.STUB_MODELS = JSON.stringify(LOGIN_MODELS);
      profileModel = undefined;
      const activities: any[] = [];
      const records = await run('11111111-1111-4111-8111-111111111111', undefined, false, { emitActivity: (activity: any) => { activities.push(activity); } });
      expect(modelOf(records, 'thread/resume')).toBe('gpt-6.2-sol');
      expect(modelOf(records, 'turn/start')).toBe('gpt-6.2-sol');
      expect(activities.some((a) => a.id === 'model-replaced')).toBe(false);
    });

    it("keeps the asked model when the login's list can't be read", async () => {
      const records = await run();
      expect(modelOf(records, 'thread/start')).toBe('gpt-5.5');
      expect(modelOf(records, 'turn/start')).toBe('gpt-5.5');
    });
  });

  it('reports provider token usage for the requests this turn made', async () => {
    await run('11111111-1111-4111-8111-111111111111', 'usage');
    expect(lastResult.usage).toEqual({ inputTokens: 3000, outputTokens: 50, cacheReadTokens: 2400,
      inputTokensIncludeCacheRead: true, totalTokens: 3050 });
  });

  it('waits for in-flight steering before draining the idle boundary', async () => {
    const offsets: number[] = [];
    const records = await run(undefined, 'steer-race', false, { pullFollowUps: async (offset: number) => {
      offsets.push(offset);
      return offsets.length === 1 ? [{ role: 'user', text: 'follow-up' }] : [];
    } });
    expect(offsets).toEqual([1, 2]);
    expect(lastResult.delivered).toBe(2);
    expect(records.filter(r => r.method === 'turn/steer')).toHaveLength(1);
  });

  it('streams agent-message deltas as the growing text and records the message once (LT-5)', async () => {
    const emitted: string[] = [];
    const messages: string[] = [];
    await run(undefined, 'stream', false, {
      emit: (text: string, source?: string) => { if (source === 'assistant') emitted.push(text); },
      emitActivity: (activity: any) => { if (activity.kind === 'message') messages.push(activity.title); },
    });
    expect(emitted).toEqual(['d', 'do', 'done']);
    expect(messages).toEqual(['done']);
    expect(lastResult.output).toBe('done');
  });

  it('reports no usage when the app-server sent none', async () => {
    await run();
    expect(lastResult.usage).toBeUndefined();
  });

  it('starts fresh threads and turns with unrestricted, non-interactive execution', async () => {
    const requests = await run();
    expect(requests.find((r) => r.method === 'thread/start')?.params).toMatchObject({
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    });
    expect(requests.find((r) => r.method === 'turn/start')?.params).toMatchObject({
      sandboxPolicy: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
    });
  });

  /**
   * The turn-local controls (confirm/resolve/review-info/…) mutate the running
   * activity's result, so they are registered as app-server `dynamicTools` and
   * executed here over `item/tool/call`. This used to happen only in a remote
   * world, which left a plain Codex-subscription agent with no way to record a
   * Review verdict at all.
   */
  it('registers the turn-local control tools on a LOCAL subscription thread', async () => {
    const requests = await run();
    const dynamic = requests.find((r) => r.method === 'thread/start')?.params?.dynamicTools ?? [];
    expect(dynamic.map((t: any) => t.name).sort()).toEqual([...SDK_CONTROL_TOOL_NAMES].sort());
    // Durable platform tools stay on the config home's gateway-backed `karmax` MCP.
    expect(dynamic.map((t: any) => t.name)).not.toContain('platform_request');
  });

  it('executes a control tool call from a LOCAL thread into this turn’s result', async () => {
    let decision: any;
    const requests = await run(undefined, 'tool', false, { confirmDecision: (d: any) => { decision = d; } });
    // The handler ran in this activity and produced the Review verdict…
    expect(decision).toEqual({ action: 'confirm', text: undefined });
    // …and the app-server got a successful tool result back.
    expect(requests.find((r) => r.id === 5000)?.result).toMatchObject({
      success: true,
      contentItems: [{ type: 'inputText', text: `confirm decision recorded: confirm. ${REPLY_ONCE}` }],
    });
  });

  it('reapplies unrestricted, non-interactive execution when resuming a thread', async () => {
    const requests = await run('11111111-1111-4111-8111-111111111111');
    expect(requests.find((r) => r.method === 'thread/resume')?.params).toMatchObject({
      threadId: '11111111-1111-4111-8111-111111111111',
      excludeTurns: true,
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    });
    expect(requests.find((r) => r.method === 'turn/start')?.params).toMatchObject({
      sandboxPolicy: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
    });
  });

  it('forks into a new Codex thread instead of appending to the source', async () => {
    const requests = await run('11111111-1111-4111-8111-111111111111', undefined, true);
    expect(requests.find((r) => r.method === 'thread/fork')?.params).toMatchObject({
      threadId: '11111111-1111-4111-8111-111111111111', sandbox: 'danger-full-access', approvalPolicy: 'never',
      excludeTurns: true,
    });
    expect(requests.some((r) => r.method === 'thread/resume')).toBe(false);
    expect(requests.find((r) => r.method === 'turn/start')?.params.threadId).toBe('thread-forked');
  });

  it.each(['disk', 'npm'])('keeps non-provider RPC errors task-local (%s)', async (kind) => {
    const failure = await run(undefined, `rpc-local-${kind}`).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.name).not.toBe('ProviderFailure');
  });

  it.each(['rpc-limit', 'rpc-limit-rate'])('preserves an account failure received as a provider RPC rejection (%s)', async (mode) => {
    await expect(run(undefined, mode)).rejects.toMatchObject({ name: 'ProviderFailure',
      metadata: { kind: 'quota', permanence: 'transient' } });
  });

  // Codex 0.172.0 (#62329): an API key's, project's or organization's spend limit,
  // which only a person raising it ends (like insufficient_quota), not a reset.
  // Codex 0.180.0 (#66999): a model gateway's spend limit, likewise ended only by
  // a person (the gateway's administrator).
  it.each(['spend-limit', 'rpc-spend-limit', 'gateway-spend-limit', 'rpc-gateway-spend-limit'])('classifies a Codex API spend limit as a hard quota (%s)', async (mode) => {
    await expect(run(undefined, mode)).rejects.toMatchObject({ name: 'ProviderFailure',
      metadata: { kind: 'quota', permanence: 'hard' } });
  });

  it('does not classify subprocess stderr as a provider limit', async () => {
    const error = await run(undefined, 'stderr-limit').catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).not.toBe('ProviderFailure');
  });

  it('rejects an interrupted terminal status even when partial assistant text exists', async () => {
    await expect(run(undefined, 'interrupted')).rejects.toThrow(/interrupted before completion/i);
  });

  it('rejects a failed terminal status even when partial assistant text exists', async () => {
    await expect(run(undefined, 'failed')).rejects.toThrow(/model execution failed/i);
  });

  it('reports a provider refusal as readable text, without terminal colour codes', async () => {
    const failure = await run(undefined, 'unsupported-model').then(() => undefined, (error: Error) => error);
    expect(failure?.message).toContain("The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.");
    // Codex's bubblewrap warning is harmless and not part of the failure.
    expect(failure?.message).not.toContain('bubblewrap');
    expect(failure?.message).toContain('WARN codex_core: Model metadata for gpt-6.1-sol not found.');
    expect(failure?.message).not.toMatch(/\x1b/);
  });

  it('does not quarantine the Codex login when the optional Apps MCP token expires', async () => {
    await expect(run(undefined, 'expired-app-token')).resolves.toEqual(expect.any(Array));
  });

  it('reports a safety block without rejecting the shared credential', async () => {
    await expect(run(undefined, 'policy-block')).rejects.toMatchObject({
      name: 'ProviderPolicyFailure',
      message: expect.stringMatching(/Codex safety rejection.*misalignmentPolicyViolation.*Potentially unintended activity/),
      diagnostic: { code: 'misalignmentPolicyViolation', model: 'gpt-5.5' },
    });
  });

  it.each([
    ['cyber-block', 'cyberPolicy', /cybersecurity risk/],
    ['bio-block', 'bioPolicy', /biological risk/],
  ])('reports a %s as a safety rejection, not a failure to retry', async (mode, code, text) => {
    await expect(run(undefined, mode)).rejects.toMatchObject({
      name: 'ProviderPolicyFailure',
      message: expect.stringMatching(new RegExp(`Codex safety rejection.*${code}.*${text.source}`)),
      diagnostic: { code, model: 'gpt-5.5' },
    });
  });

  it('preserves safe native diagnostics for a model credential rejection', async () => {
    await expect(run(undefined, 'expired-model-token')).rejects.toMatchObject({
      message: expect.stringMatching(/Codex credential rejected.*token_expired.*HTTP 401.*req_model_auth/i),
      metadata: {
        kind: 'credential', permanence: 'hard', provider: 'codex', source: 'structured',
        diagnostic: {
          message: 'The access token expired while starting the model turn.',
          code: 'token_expired', status: 401, requestId: 'req_model_auth',
          model: 'gpt-5.5', operation: 'app-server notification',
        },
      },
    });
  });

  it('does not fail or quarantine a turn for an intermediate reconnect notification', async () => {
    await expect(run(undefined, 'reconnect-then-completed')).resolves.toEqual(expect.any(Array));
  });

  it('retries only an expired remote access token through the central refresh authority', () => {
    expect(isRecoverableRemoteCodexCredentialFailure(providerFailure('expired', {
      kind: 'credential', permanence: 'hard', provider: 'codex',
      diagnostic: { code: 'token_expired', status: 401 },
    }))).toBe(true);
    expect(isRecoverableRemoteCodexCredentialFailure(providerFailure('bad key', {
      kind: 'credential', permanence: 'hard', provider: 'codex',
      diagnostic: { code: 'invalid_api_key', status: 401 },
    }))).toBe(false);
    expect(isRecoverableRemoteCodexCredentialFailure(providerFailure('terminal reconnect', {
      kind: 'credential', permanence: 'hard', provider: 'codex',
      diagnostic: { message: 'Reconnecting... 5/5', code: 'unauthorized', status: 401 },
    }))).toBe(true);
    expect(isRecoverableRemoteCodexCredentialFailure(providerFailure('missing projected auth', {
      kind: 'credential', permanence: 'hard', provider: 'codex',
      diagnostic: {
        message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
        code: 'other', status: 401,
      },
    }))).toBe(true);
    expect(isRecoverableRemoteCodexCredentialFailure(providerFailure('unrelated 401', {
      kind: 'credential', permanence: 'hard', provider: 'codex',
      diagnostic: { message: 'organization access was denied', code: 'other', status: 401 },
    }))).toBe(false);
    expect(isRecoverableRemoteCodexCredentialFailure(providerFailure('remote sentinel cannot rotate', {
      kind: 'credential', permanence: 'hard', provider: 'codex',
      diagnostic: { message: 'OAuth refresh failed: invalid grant', code: 'invalid_grant', status: 401 },
    }))).toBe(true);
  });

  it('rejects a process/transport end without a completed terminal event', async () => {
    await expect(run(undefined, 'exit')).rejects.toThrow(/connection closed unexpectedly/i);
  });
});
