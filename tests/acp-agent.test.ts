import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpAdapter } from '../src/agent/acp.js';
import { AttachmentStore } from '../src/store/attachments.js';
import { ProviderStreamError, classifyProviderTurnError } from '../src/agent/limits.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

const STUB = `#!/usr/bin/env node
const fs = require('fs');
const readline = require('readline');
const out = process.env.STUB_REQUESTS_OUT;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const record = (value) => out && fs.appendFileSync(out, JSON.stringify(value) + '\\n');
record({ env: {
  KIMI_API_KEY: process.env.KIMI_API_KEY,
  DATABASE_URL: process.env.DATABASE_URL,
  KIMI_MODEL_API_KEY: process.env.KIMI_MODEL_API_KEY,
  KIMI_MODEL_NAME: process.env.KIMI_MODEL_NAME,
  KIMI_MODEL_BASE_URL: process.env.KIMI_MODEL_BASE_URL,
  KIMI_WEB_SEARCH_BASE_URL: process.env.KIMI_WEB_SEARCH_BASE_URL,
  KIMI_WEB_SEARCH_API_KEY: process.env.KIMI_WEB_SEARCH_API_KEY,
  OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT,
  OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: process.env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX,
  OPENCODE_ENABLE_EXA: process.env.OPENCODE_ENABLE_EXA,
  KARMAX_OPENCODE_STALL_FILE: process.env.KARMAX_OPENCODE_STALL_FILE,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  XAI_API_KEY: process.env.XAI_API_KEY,
  GROK_HOME: process.env.GROK_HOME,
  KARMAX_CUSTODY_CHAIN: process.env.KARMAX_CUSTODY_CHAIN,
} });
let pendingPrompt;
let terminalId;
const update = (value) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-new', update: value } });
const text = (sessionUpdate, value, messageId) => update({ sessionUpdate, content: { type: 'text', text: value }, ...(messageId ? { messageId } : {}) });
const finish = () => {
  send({ jsonrpc: '2.0', method: 'session/update', params: {
    sessionId: 'session-new',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' },
  } });
  if (process.env.STUB_MESSAGES) {
    text('agent_thought_chunk', 'Reading ', 'thought-1');
    text('agent_thought_chunk', 'the ', 'thought-1');
    text('agent_thought_chunk', 'parser.', 'thought-1');
    text('agent_message_chunk', 'Found ', 'msg-1');
    text('agent_message_chunk', 'the bug.', 'msg-1');
    update({ sessionUpdate: 'tool_call', toolCallId: 'tool-2', title: 'Run tests', kind: 'execute', status: 'in_progress' });
    text('agent_message_chunk', 'Tests pass.');
    text('agent_thought_chunk', 'Summarize.');
    text('agent_message_chunk', 'All ', 'msg-3');
    text('agent_message_chunk', 'done.', 'msg-3');
    send({ jsonrpc: '2.0', id: pendingPrompt, result: { stopReason: 'end_turn' } });
    return;
  }
  send({ jsonrpc: '2.0', method: 'session/update', params: {
    sessionId: 'session-new',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'do' } },
  } });
  send({ jsonrpc: '2.0', method: 'session/update', params: {
    sessionId: 'session-new',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ne' } },
  } });
  send({ jsonrpc: '2.0', id: pendingPrompt, result: { stopReason: process.env.STUB_STOP_REASON || 'end_turn' } });
};
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  record(msg);
  if (msg.method === 'initialize' && process.env.OPENCODE_CONFIG_CONTENT) {
    const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
    record({ plugins: config.plugin || [], enableExa: process.env.OPENCODE_ENABLE_EXA });
    // What OpenCode's Npm.install reads before it installs @opencode-ai/plugin
    // into its config directory (and a turn with plugins waits for it).
    const configDir = process.env.OPENCODE_CONFIG_DIR || '';
    const lockFile = configDir + '/package-lock.json';
    const lock = configDir && fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, 'utf8')) : {};
    record({ configDir, pluginInstalled: !!configDir && fs.existsSync(configDir + '/node_modules')
      && !!(((lock.packages || {})[''] || {}).dependencies || {})['@opencode-ai/plugin'] });
    for (const url of config.plugin || []) {
      const plugin = await (await import(url)).default();
      if (!plugin['shell.env']) continue;
      const output = { env: {} };
      await plugin['shell.env']({}, output);
      record({ nativeShellEnv: output.env });
    }
  }
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true },
      sessionCapabilities: { resume: {}, fork: {} },
    },
    authMethods: [{
      id: process.env.KIMI_MODEL_API_KEY ? 'login' : process.env.XAI_API_KEY ? 'xai.api_key' : 'cached_token',
      name: 'Non-interactive login',
    }],
    agentInfo: { name: 'fake-acp', version: '1' },
  } });
  else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: {
    sessionId: 'session-new',
    configOptions: [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'kimi/old', options: [{ value: 'kimi/k3', name: 'Kimi K3' }] },
      { id: 'thought', name: 'Thought level', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'high', name: 'High' }] },
    ],
  } });
  else if (msg.method === 'authenticate') send({ jsonrpc: '2.0', id: msg.id, result: {} });
  else if (msg.method === 'session/resume' || msg.method === 'session/load')
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  else if (msg.method === 'session/fork') {
    // OpenCode 1.18.35 replays the copied conversation before it answers.
    const replay = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-forked', update } });
    replay({ sessionUpdate: 'tool_call', toolCallId: 'old-tool', title: 'An old step', kind: 'read', status: 'completed' });
    replay({ sessionUpdate: 'agent_message_chunk', messageId: 'old-message', content: { type: 'text', text: 'Said before the fork.' } });
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'session-forked' } });
  }
  else if (msg.method === 'session/set_config_option')
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
  else if (msg.method === 'session/cancel') {
    // Steer-driven cancellation: resolve the in-flight prompt as cancelled.
    if (pendingPrompt) { send({ jsonrpc: '2.0', id: pendingPrompt, result: { stopReason: 'cancelled' } }); pendingPrompt = undefined; }
  }
  else if (msg.method === 'session/prompt' && process.env.STUB_PROMPT_ERROR) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: process.env.STUB_PROMPT_ERROR } });
  }
  else if (msg.method === 'session/prompt') {
    pendingPrompt = msg.id;
    if (process.env.STUB_AWAIT_CANCEL) { // run long; wait for a steer-driven session/cancel
      const prompt = msg.id;
      // …or, given a time, finish then as an uninterrupted turn would.
      if (process.env.STUB_FINISH_AFTER_MS) setTimeout(() => { if (pendingPrompt === prompt) finish(); }, Number(process.env.STUB_FINISH_AFTER_MS));
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: msg.params.sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Edit file', kind: 'edit', status: 'pending' },
    } });
    send({ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: {
      sessionId: msg.params.sessionId,
      toolCall: { toolCallId: 'tool-1', title: 'Edit file', kind: 'edit', status: 'pending' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    } });
  } else if (msg.id === 900) {
    send({ jsonrpc: '2.0', id: 901, method: 'terminal/create', params: {
      sessionId: 'session-new',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("terminal-ok:" + (process.env.KARMAX_CUSTODY_CHAIN || "") + ":work:" + (process.env.DATABASE_URL || "") + ":" + (process.env.XAI_API_KEY || ""))'],
      outputByteLimit: 1024,
    } });
  } else if (msg.id === 901) {
    terminalId = msg.result.terminalId;
    send({ jsonrpc: '2.0', id: 902, method: 'terminal/wait_for_exit', params: { sessionId: 'session-new', terminalId } });
  } else if (msg.id === 902) {
    send({ jsonrpc: '2.0', id: 903, method: 'terminal/output', params: { sessionId: 'session-new', terminalId } });
  } else if (msg.id === 903) {
    send({ jsonrpc: '2.0', id: 904, method: 'terminal/release', params: { sessionId: 'session-new', terminalId } });
  } else if (msg.id === 904) {
    finish();
  }
});
`;

describe('generic ACP agent adapter', () => {
  let dir: string | undefined;

  afterEach(() => {
    delete process.env.KARMAX_OPENCODE_CMD;
    delete process.env.KARMAX_KIMI_CMD;
    delete process.env.KARMAX_GROK_CMD;
    delete process.env.STUB_REQUESTS_OUT;
    delete process.env.STUB_STOP_REASON;
    delete process.env.STUB_AWAIT_CANCEL;
    delete process.env.STUB_FINISH_AFTER_MS;
    delete process.env.STUB_MESSAGES;
    delete process.env.STUB_PROMPT_ERROR;
    delete process.env.KARMAX_HOME;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function run(opts: {
    hugeOutput?: boolean;
    briefing?: string;
    deliveredMessages?: number;
    subscription?: boolean;
    modelOptions?: Record<string, unknown>;
    secretEnv?: Record<string, string>;
    session?: string;
    fork?: boolean;
    image?: boolean;
    /** Earlier messages ahead of the new one: an image on the first, as a replay hands them over. */
    replay?: boolean;
    provider?: 'opencode' | 'kimi' | 'grok';
    model?: string;
    modelProvider?: string;
    pullFollowUps?: (from: number) => Promise<any[]>;
    participant?: string;
    systemPrompt?: string;
    homeLock?: unknown;
  } = {}) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-acp-'));
    if (opts.homeLock) {
      fs.mkdirSync(path.join(dir, 'home', 'config', 'opencode'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'home', 'config', 'opencode', 'package-lock.json'), JSON.stringify(opts.homeLock));
    }
    const stub = path.join(dir, 'agent.cjs');
    const requests = path.join(dir, 'requests.jsonl');
    fs.writeFileSync(stub, opts.hugeOutput ? STUB.replace('outputByteLimit: 1024', 'outputByteLimit: 1e12').replace('process.stdout.write("terminal-ok:"', 'process.stdout.write("x".repeat(2 * 1024 * 1024) + "terminal-ok:"') : STUB);
    fs.chmodSync(stub, 0o755);
    process.env.KARMAX_OPENCODE_CMD = stub;
    process.env.KARMAX_KIMI_CMD = stub;
    process.env.KARMAX_GROK_CMD = stub;
    process.env.STUB_REQUESTS_OUT = requests;
    process.env.KARMAX_HOME = path.join(dir, 'karmax-home');
    const output: string[] = [];
    const activities: any[] = [];
    const provider = opts.provider ?? 'opencode';
    const modelProvider = opts.modelProvider ?? (provider === 'grok' ? 'xai' : 'kimi');
    const model = opts.model ?? (provider === 'grok' ? 'grok-build' : 'kimi/k3');
    const image = opts.image ? new AttachmentStore().put(PNG, 'image/png') : undefined;
    const turn = await new AcpAdapter(provider).runTurn({
      profile: {
        id: 'p', name: 'Agent', provider, modelProvider,
        model, effort: 'high', maxTurns: 7, role: 'do',
      },
      world: { handle: { id: 'w', root: dir, branch: 'task', base: 'main' } },
      messages: opts.replay
        ? [{ id: 'old', role: 'user', text: 'here is the error', ts: 0, ...(image ? { images: [image] } : {}) },
          { id: 'a1', role: 'agent', text: 'noted', ts: 1 }, { id: 'm', role: 'user', text: 'make it beautiful', ts: 2 }]
        : [{ id: 'm', role: 'user', text: 'make it beautiful', ts: 0, ...(image ? { images: [image] } : {}) }],
      systemPrompt: opts.systemPrompt ?? 'Work carefully.',
      role: 'do',
      resolvedAuth: { ...(opts.subscription ? {} : { apiKey: 'secret-kimi-key' }), configHome: path.join(dir, 'home'),
        ...(opts.modelOptions ? { modelOptions: opts.modelOptions } : {}) },
      secretEnv: opts.secretEnv,
      extraEnv: { KARMAX_TOKEN: 'scoped-token' },
      agentMcp: [{ name: 'extra', command: process.execPath, args: ['server.js'] }],
      ...(opts.session ? { session: opts.session } : {}),
      ...(opts.fork ? { fork: true } : {}),
      ...(opts.briefing !== undefined ? { briefing: opts.briefing, deliveredMessages: opts.deliveredMessages } : {}),
    } as any, {
      emit(text: string) { output.push(text); },
      emitActivity(activity: any) { activities.push(activity); },
      onSession() {},
      ...(opts.pullFollowUps ? { pullFollowUps: opts.pullFollowUps } : {}),
      ...(opts.participant ? { participant: opts.participant } : {}),
    } as any);
    const records = fs.readFileSync(requests, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    return { turn, output, activities, records };
  }

  // #396 review item 6: ACP streams one turn as many messages. The live text is
  // each message's own, a finished message is a timeline item of its own, and a
  // thought is one reasoning item, not one per chunk.
  it('streams each message on its own and records one reasoning item per thought', async () => {
    process.env.STUB_MESSAGES = '1';
    const { turn, output, activities } = await run();
    expect(output).toEqual(['Found ', 'Found the bug.', 'Tests pass.', 'All ', 'All done.']);
    expect(activities.filter((a) => a.kind === 'message').map((a) => a.title)).toEqual(['Found the bug.', 'Tests pass.', 'All done.']);
    expect(activities.filter((a) => a.kind === 'reasoning').map((a) => a.detail)).toEqual(['Reading the parser.', 'Summarize.']);
    expect(new Set(activities.filter((a) => a.kind === 'reasoning').map((a) => a.id)).size).toBe(2);
    expect(turn.output).toBe('Found the bug.\n\nTests pass.\n\nAll done.');
  });

  // Linux caps one environment string at 128 KiB (MAX_ARG_STRLEN): a role
  // prompt inlined in OPENCODE_CONFIG_CONTENT failed the whole spawn (E2BIG).
  it('hands OpenCode a large system prompt as a private file it reads, removed after the turn', async () => {
    const systemPrompt = 'Role instructions.\n'.repeat(10_000);
    const { records } = await run({ systemPrompt });
    const config = JSON.parse(records.find((record) => record.env)!.env.OPENCODE_CONFIG_CONTENT);
    const file = /^\{file:(.+)\}$/.exec(config.agent.build.prompt)?.[1];
    expect(file).toBeTruthy();
    expect(fs.existsSync(file!)).toBe(false);
    expect(Buffer.byteLength(records.find((record) => record.env)!.env.OPENCODE_CONFIG_CONTENT)).toBeLessThan(4096);
  });

  // Live 2026-10-08: an exhausted Anthropic workspace failed an OpenCode task
  // outright, where a Claude or Codex turn would have waited for the reset.
  it('reports the agent\'s error answer to a prompt as the model provider\'s failure', async () => {
    process.env.STUB_PROMPT_ERROR = 'Internal error: You have reached your specified workspace API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.';
    const failure = await run().catch((error) => error);
    expect(failure).toBeInstanceOf(ProviderStreamError);
    expect(classifyProviderTurnError(failure, 'opencode').classification).toMatchObject({ limited: true });
  });

  it('caps provider-requested terminal output retention', async () => {
    const { records } = await run({ hugeOutput: true });
    const output = records.find(r => r.id === 903)?.result;
    expect(output.truncated).toBe(true);
    expect(Buffer.byteLength(output.output)).toBeLessThanOrEqual(1024 * 1024);
  });

  it('honors a leased subscription over ambient keys while giving terminals their project secrets', async () => {
    const prior = process.env.XAI_API_KEY;
    process.env.XAI_API_KEY = 'ambient-wrong-key';
    try {
      const { records } = await run({ subscription: true, model: 'xai/grok-4', modelProvider: 'xai',
        secretEnv: { XAI_API_KEY: 'project-xai', DATABASE_URL: 'project-db' } });
      const harness = records.find(r => r.env).env;
      expect(harness.XAI_API_KEY).toBeUndefined();
      expect(harness.DATABASE_URL).toBeUndefined();
      expect(records.find(r => r.nativeShellEnv).nativeShellEnv).toEqual({ XAI_API_KEY: 'project-xai', DATABASE_URL: 'project-db' });
      expect(fs.readdirSync(path.join(dir!, '.karmax-injection/work-env'))).toEqual([]);
      expect(harness.OPENCODE_CONFIG_CONTENT).not.toContain('project-xai');
      // No key in the config: only how long to wait on a silent provider (task #1243).
      expect(JSON.parse(harness.OPENCODE_CONFIG_CONTENT).provider).toEqual({ xai: { options: { headerTimeout: 300_000, chunkTimeout: 300_000 } } });
      expect(records.find(r => r.id === 903).result.output).toContain(':work:project-db:project-xai');
    } finally {
      if (prior === undefined) delete process.env.XAI_API_KEY; else process.env.XAI_API_KEY = prior;
    }
  });

  // ceo #2: a fresh session's replay must not hand an earlier message's image over as the newest one's.
  it('replays an earlier message\'s image after that message, not after the newest one', async () => {
    const { records } = await run({ image: true, replay: true });
    const prompt = records.find((r) => r.method === 'session/prompt').params.prompt;
    expect(prompt.map((block: any) => block.type)).toEqual(['text', 'image', 'text']);
    expect(prompt[0].text).toMatch(/here is the error$/);
    expect(prompt[2].text).toBe('assistant: noted\n\nmake it beautiful');
  });

  // Long-running mode: a fresh session starts from its briefing and the messages the
  // old session never held, never the whole transcript nor an old message's image.
  it('starts a fresh long-running session from its briefing, not the whole transcript', async () => {
    const { records } = await run({ image: true, replay: true, briefing: 'MEMORY', deliveredMessages: 2 });
    const prompt = records.find((r) => r.method === 'session/prompt').params.prompt;
    expect(prompt.map((block: any) => block.type)).toEqual(['text']);
    expect(prompt[0].text).toMatch(/MEMORY\n\nmake it beautiful$/);
    expect(prompt[0].text).not.toMatch(/here is the error|noted/);
  });

  it('negotiates ACP, configures the advertised model/effort, passes MCP, and verifies end_turn', async () => {
    const { turn, output, activities, records } = await run({ image: true });
    expect(turn).toMatchObject({
      termination: { kind: 'success', status: 'end_turn' },
      session: 'session-new',
      output: 'done',
      delivered: 1,
    });
    // The console renders each emit as the whole live message (LT-5), so chunks
    // are published as the growing text, never as bare deltas.
    expect(output).toEqual(['do', 'done']);
    expect(activities).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'tool-1', kind: 'file', phase: 'started' }),
      expect.objectContaining({ id: 'tool-1', kind: 'file', phase: 'completed' }),
    ]));
    const created = records.find((r) => r.method === 'session/new');
    const prompted = records.find((r) => r.method === 'session/prompt');
    expect(records.some((r) => r.method === 'authenticate' && r.params.methodId === 'cached_token')).toBe(true);
    // `karmax` is the durable gateway MCP; `karmax_control` is the per-turn socket
    // bridge that carries the TURN-LOCAL controls (confirm/resolve/review-info) an
    // ACP harness could otherwise never reach — see src/agent/control-bridge.ts.
    expect(created.params.mcpServers.map((s: any) => s.name)).toEqual(['karmax', 'karmax_control', 'extra']);
    const control = created.params.mcpServers.find((s: any) => s.name === 'karmax_control');
    expect(control.command).toBe(process.execPath);
    expect(control.args[0]).toMatch(/control-mcp\.mjs$/);
    // The socket path is NOT the credential: same-uid peers can reach it, so the
    // per-turn token must be plumbed here too (control-bridge.ts security notes).
    expect(control.env).toEqual([
      { name: 'KARMAX_CONTROL_SOCKET', value: expect.stringMatching(/\.sock$/) },
      { name: 'KARMAX_CONTROL_TOKEN', value: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    // The socket must not outlive the turn it mutates.
    expect(fs.existsSync(control.env[0].value)).toBe(false);
    expect(prompted.params.prompt.filter((block: any) => block.type === 'image')).toHaveLength(1);
    const configured = records.filter((r) => r.method === 'session/set_config_option').map((r) => r.params);
    expect(configured).toEqual(expect.arrayContaining([
      expect.objectContaining({ configId: 'model', value: 'kimi/k3' }),
      expect.objectContaining({ configId: 'thought', value: 'high' }),
    ]));
    const permission = records.find((r) => r.id === 900 && r.result);
    expect(permission.result.outcome).toMatchObject({ outcome: 'selected', optionId: 'yes' });
    const terminalResult = records.find((r) => r.id === 903)?.result;
    expect(terminalResult).toMatchObject({
      truncated: false,
      exitStatus: { exitCode: 0 },
    });
    const env = records[0].env;
    expect(terminalResult.output).toMatch(new RegExp(`^terminal-ok:${env.KARMAX_CUSTODY_CHAIN},[0-9a-f-]{36}:work::$`, 'i'));
    expect(env.KIMI_API_KEY).toBe('secret-kimi-key');
    expect(env.XDG_DATA_HOME).toContain('/home/data');
    expect(env.KARMAX_CUSTODY_CHAIN).toMatch(/[0-9a-f-]{36}$/i);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toMatchObject({
      model: 'kimi/k3',
      permission: { '*': 'allow' },
      agent: { build: { prompt: 'Work carefully.', steps: 7 } },
      provider: { kimi: { options: { baseURL: 'https://api.kimi.com/coding/v1' } } },
    });
  });

  it('treats an ACP max_tokens stop as a resumable interruption, not a hard failure (provider parity)', async () => {
    // A model that produced valid work but hit an output boundary should resume
    // the session on retry, like the Claude SDK's max_output_tokens — not escalate
    // to a human. The interruption is signalled by a transport-classified message.
    process.env.STUB_STOP_REASON = 'max_tokens';
    await expect(run()).rejects.toThrow(/interrupted before completion/i);
  });

  it('cancels an in-flight turn to hand a mid-turn follow-up to the next turn (cancel-to-boundary steering)', async () => {
    // The stub runs long and never finishes on its own; a queued follow-up must
    // gracefully cancel the prompt and return cleanly, leaving `delivered`
    // unchanged so the workflow loops back to Do and delivers it next turn.
    process.env.STUB_AWAIT_CANCEL = '1';
    const followUp = { id: 'f1', role: 'user', text: 'actually, add tests too', ts: 5 };
    const { turn, records } = await run({ pullFollowUps: async (from: number) => (from >= 1 ? [followUp] : []) });
    expect(turn.termination).toMatchObject({ kind: 'success', status: 'end_turn' });
    expect(turn.delivered).toBe(1); // follow-up left for the next turn, not marked delivered
    expect(records.some((r) => r.method === 'session/cancel')).toBe(true);
  }, 15000);

  // so-arena#6: Agent 1 (OpenCode) was handed work while Agent 0 worked beside
  // it; "Agent 0 stopped working", a quiet notice to it, ended its turn with
  // nothing said, and no turn followed — quiet notices never start one.
  it('ends a turn early only for a follow-up that calls this agent, never for a quiet notice', async () => {
    process.env.STUB_AWAIT_CANCEL = '1';
    process.env.STUB_FINISH_AFTER_MS = '3000';
    const peer = { id: 'prn-peer-8', role: 'system', to: ['agent:agent-1'], text: 'Agent 0 stopped working.', ts: 5 };
    const landed = { id: 'prn-9', role: 'user', text: 'Agent 2\'s work landed.', ts: 6 };
    const forOthers = { id: 'u2', role: 'user', author: 'user:ann', to: ['agent:do'], text: 'Agent 0, also the docs.', ts: 7 };
    const quiet = await run({ participant: 'agent-1', pullFollowUps: async (from: number) => (from >= 1 ? [peer, landed, forOthers] : []) });
    expect(quiet.records.some((r) => r.method === 'session/cancel')).toBe(false);
    expect(quiet.turn.termination).toMatchObject({ kind: 'success', status: 'end_turn' });

    // A message that calls it still hands over at once, after the notices before it.
    const call = { id: 'u3', role: 'user', author: 'user:ann', to: ['agent:agent-1'], text: 'Agent 1, use the new brief.', ts: 8 };
    const called = await run({ participant: 'agent-1', pullFollowUps: async (from: number) => (from >= 1 ? [peer, call] : []) });
    expect(called.records.some((r) => r.method === 'session/cancel')).toBe(true);
    expect(called.turn.delivered).toBe(1);

    // A conversation of one agent: anything but a quiet notice hands over.
    const alone = await run({ pullFollowUps: async (from: number) => (from >= 1 ? [landed] : []) });
    expect(alone.records.some((r) => r.method === 'session/cancel')).toBe(false);
  }, 30000);

  it('uses advertised native resume and fork instead of transcript emulation', async () => {
    const resumed = await run({ session: 'session-old' });
    expect(resumed.records.some((r) => r.method === 'session/resume' && r.params.sessionId === 'session-old')).toBe(true);

    const forked = await run({ session: 'session-old', fork: true });
    expect(forked.records.some((r) => r.method === 'session/fork' && r.params.sessionId === 'session-old')).toBe(true);
    expect(forked.turn.session).toBe('session-forked');
  });

  it("takes nothing a fork replays from its source for this turn's work", async () => {
    const { turn, activities } = await run({ session: 'session-old', fork: true });
    expect(turn.output).not.toContain('Said before the fork.');
    expect(JSON.stringify(activities)).not.toMatch(/old-tool|old-message/);
    expect(turn.output).toBe((await run({ session: 'session-old' })).turn.output);
  });

  it('binds an unprefixed custom model to the provider selected by Credentials', async () => {
    const { records } = await run({ model: 'custom-design-model', modelProvider: 'google' });
    expect(JSON.parse(records[0].env.OPENCODE_CONFIG_CONTENT)).toMatchObject({
      model: 'google/custom-design-model',
      provider: { google: { options: { apiKey: '{env:GEMINI_API_KEY}' } } },
    });
  });

  it('gives the model the options its key comes with (OpenRouter routing on tavya’s included key)', async () => {
    const { records } = await run({ model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', modelProvider: 'openrouter',
      modelOptions: { provider: { zdr: true } } });
    // Room for a model thinking at high effort (OpenCode's own cap is 32,000).
    expect(records[0].env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX).toBe('64000');
    expect(JSON.parse(records[0].env.OPENCODE_CONFIG_CONTENT)).toMatchObject({
      model: 'openrouter/deepseek/deepseek-v4.1-flash-1017',
      provider: { openrouter: { options: { apiKey: '{env:OPENROUTER_API_KEY}' },
        models: { 'deepseek/deepseek-v4.1-flash-1017': { options: { provider: { zdr: true } } } } } },
    });
    // A subscription (no key) is not given them.
    const subscription = await run({ model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', modelProvider: 'openrouter',
      modelOptions: { provider: { zdr: true } }, subscription: true });
    expect(JSON.stringify(JSON.parse(subscription.records[0].env.OPENCODE_CONFIG_CONTENT).provider ?? {})).not.toContain('zdr');
  });

  it('turns on OpenCode\'s web search and loads tavya\'s attachment check (admin_docs #8)', async () => {
    const { records } = await run({ model: 'openrouter/google/gemini-4-neon', modelProvider: 'openrouter' });
    // Without it OpenCode offers `websearch` only on its own Zen provider, and
    // the agent could only guess URLs for webfetch.
    expect(records[0].env.OPENCODE_ENABLE_EXA).toBe('1');
    const plugins: string[] = records.find((r) => r.plugins).plugins;
    expect(plugins.some((url) => url.endsWith('/src/agent/opencode-attachments.mjs'))).toBe(true);
  });

  // Task #1243: a provider that never answers ends the turn after one retry
  // (tests/opencode-stall.test.ts runs it on the real OpenCode).
  it('tells OpenCode how long to wait on a silent provider, and loads tavya\'s stall guard', async () => {
    const gemini = await run({ model: 'openrouter/google/gemini-4-neon', modelProvider: 'openrouter' });
    expect(JSON.parse(gemini.records[0].env.OPENCODE_CONFIG_CONTENT).provider.openrouter.options)
      .toMatchObject({ headerTimeout: 600_000, chunkTimeout: 300_000 });
    const plugins: string[] = gemini.records.find((r) => r.plugins).plugins;
    expect(plugins.some((url) => url.endsWith('/src/agent/opencode-stall-guard.mjs'))).toBe(true);
    expect(gemini.records[0].env.KARMAX_OPENCODE_STALL_FILE).toMatch(/model-stall\.json$/);
    // A sign-in has no key in the config, and gets the same waits.
    const signedIn = await run({ model: 'openai/gpt-6.1-sol', modelProvider: 'openai', subscription: true });
    expect(JSON.parse(signedIn.records[0].env.OPENCODE_CONFIG_CONTENT).provider)
      .toEqual({ openai: { options: { headerTimeout: 300_000, chunkTimeout: 300_000 } } });
  });

  it('starts OpenCode with nothing to install first, though it loads plugins (CI #3411)', async () => {
    // OpenCode npm-installs @opencode-ai/plugin into its config directory and a
    // turn with any plugin waits for that before it answers: on a fresh home,
    // every turn, and one that never starts without a fast registry.
    const { records } = await run({ model: 'openrouter/google/gemini-4-neon', modelProvider: 'openrouter' });
    expect(records.find((r) => 'pluginInstalled' in r)).toEqual({ configDir: path.join(dir!, 'home', 'config', 'opencode'), pluginInstalled: true });
    // A lock of the home's own keeps what it lists, so OpenCode still installs
    // a plugin package a person added there.
    const again = await run({ model: 'openrouter/google/gemini-4-neon', modelProvider: 'openrouter',
      homeLock: { lockfileVersion: 3, packages: { '': { dependencies: { 'opencode-wakatime': '^1.0.0' } } } } });
    expect(again.records.find((r) => 'pluginInstalled' in r).pluginInstalled).toBe(true);
    const lock = JSON.parse(fs.readFileSync(path.join(dir!, 'home', 'config', 'opencode', 'package-lock.json'), 'utf8'));
    expect(lock.packages[''].dependencies).toEqual({ 'opencode-wakatime': '^1.0.0', '@opencode-ai/plugin': '*' });
  });

  it('uses Kimi Code’s documented ephemeral model channel for vault API keys', async () => {
    const { records } = await run({ provider: 'kimi' });
    expect(records[0].env).toMatchObject({
      KIMI_MODEL_API_KEY: 'secret-kimi-key',
      KIMI_MODEL_NAME: 'k3',
      KIMI_MODEL_BASE_URL: 'https://api.kimi.com/coding/v1',
      // Kimi Code offers WebSearch only when a search service is configured:
      // `kimi login` writes one; a key turn is given the same one by env.
      KIMI_WEB_SEARCH_BASE_URL: 'https://api.kimi.com/coding/v1/search',
      KIMI_WEB_SEARCH_API_KEY: 'secret-kimi-key',
    });
    expect(records.some((r) => r.method === 'authenticate')).toBe(false);
  });

  it('uses Grok Build ACP with its isolated home and advertised API-key auth', async () => {
    const { records } = await run({ provider: 'grok' });
    expect(records[0].env).toMatchObject({
      XAI_API_KEY: 'secret-kimi-key',
      GROK_HOME: expect.stringContaining('/home'),
    });
    expect(records.some((r) => r.method === 'authenticate' && r.params.methodId === 'xai.api_key')).toBe(true);
  });
});

describe('ACP adapters and remote worlds', () => {
  /**
   * OpenCode runs inside a cloud world (tests/remote-acp.test.ts). Kimi Code
   * and Grok Build have no remote implementation; before the guard, a host
   * `spawn` with a cwd that exists only inside the sandbox failed with a
   * swallowed ENOENT and the turn hung on the ACP `initialize` handshake.
   */
  // Kimi Code and Antigravity now run in cloud worlds (tests/remote-plan-harnesses.test.ts).
  it.each(['grok'] as const)('refuses to run %s in a remote world with an actionable message instead of hanging', async (provider) => {
    const remoteWorld = {
      handle: { id: 'w', root: '/home/user/karmax', branch: 'task', base: 'main',
        version: 2, sealedProviderRef: 'sealed:e2b:abc' },
    };
    await expect(new AcpAdapter(provider).runTurn({
      profile: { id: 'p', name: 'Agent', provider, modelProvider: 'kimi',
        model: 'kimi/k3', effort: 'high', maxTurns: 7, role: 'do', capabilities: [] },
      world: remoteWorld,
      messages: [{ id: 'm', role: 'user', text: 'hi', ts: 0 }],
      systemPrompt: '',
      role: 'do',
    } as any, { emit() {}, emitActivity() {}, onSession() {} } as any))
      .rejects.toThrow(/cannot run in a remote \(cloud sandbox\) world/);
  });
});

// Antigravity caps the tool declarations it sends a model and drops the largest
// past the cap, so tavya chooses what it gets (acp-harnesses.ts).
describe('tools offered to a harness with a tool budget', () => {
  it('gives Antigravity every turn-local control and the essential platform tools, within its share', async () => {
    const { harnessTools, toolBytes, ANTIGRAVITY_TOOL_BYTES } = await import('../src/agent/acp-harnesses.js');
    const { PLATFORM_TOOL_SCHEMAS, SDK_CONTROL_TOOL_NAMES } = await import('../src/agent/tools.js');
    const offered = harnessTools('antigravity', PLATFORM_TOOL_SCHEMAS, SDK_CONTROL_TOOL_NAMES);
    const names = offered.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...SDK_CONTROL_TOOL_NAMES, 'platform_request', 'notify', 'escalate_to_human', 'update_status']));
    expect(offered.reduce((sum, tool) => sum + toolBytes(tool), 0)).toBeLessThanOrEqual(ANTIGRAVITY_TOOL_BYTES);
    expect(offered.length).toBeLessThan(PLATFORM_TOOL_SCHEMAS.length);
    // In the catalog's own order, and every other harness gets them all.
    expect(names).toEqual(PLATFORM_TOOL_SCHEMAS.map((tool) => tool.name).filter((name) => names.includes(name)));
    for (const provider of ['opencode', 'kimi', 'claude', 'codex'] as const)
      expect(harnessTools(provider, PLATFORM_TOOL_SCHEMAS, SDK_CONTROL_TOOL_NAMES)).toBe(PLATFORM_TOOL_SCHEMAS);
  });

  it('lists only the chosen tools from the local platform MCP server', async () => {
    const { PLATFORM_MCP_TOOLS_ENV, platformMcpTools } = await import('../src/mcp/tool-filter.js');
    expect(platformMcpTools({})).toBeUndefined();
    expect([...platformMcpTools({ [PLATFORM_MCP_TOOLS_ENV]: 'notify,platform_request' })!]).toEqual(['notify', 'platform_request']);
    const { createPlatformMcpServer } = await import('../src/platform/mcp.js');
    const server: any = createPlatformMcpServer({} as any, { tools: new Set(['notify', 'platform_request']) });
    expect(Object.keys(server._registeredTools).sort()).toEqual(['notify', 'platform_request']);
  });
});
