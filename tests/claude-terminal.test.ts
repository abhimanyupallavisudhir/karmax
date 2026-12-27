import { ProjectResourceService } from '../src/world/resources.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sdkState = vi.hoisted(() => ({ messages: [] as any[], options: undefined as any, prompt: undefined as any,
  run: undefined as undefined | ((options: any) => AsyncGenerator<any>) }));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  createSdkMcpServer: (config: any) => ({ type: 'sdk', name: config.name, instance: {}, tools: config.tools }),
  tool: (name: string, description: string, schema: unknown, handler: unknown) => ({ name, description, schema, handler }),
  query: (args: any) => {
    sdkState.options = args.options;
    sdkState.prompt = args.prompt;
    if (sdkState.run) return sdkState.run(args.options);
    return (async function* () {
      for (const message of sdkState.messages) yield message;
    })();
  },
}));

// Provider transport bounds are exercised in bounded-exec.test.ts; these fake
// worlds answer commands directly instead of through a PTY.
vi.mock('../src/world/bounded-exec.js', () => ({
  boundedExec: async (world: any, command: string, options: { maxBytes: number }) => {
    // A verified read (remote-process.ts) appends its output's length and digest.
    const verified = /\{ ([\s\S]*)\n\} > "\$out"/.exec(command)?.[1];
    const result = await world.exec('bash', ['-lc', verified ?? command]);
    if (verified !== undefined && result.code === 0) {
      const { createHash } = await import('node:crypto');
      const output = Buffer.from(result.stdout);
      result.stdout += `\n${output.length} ${createHash('sha256').update(output).digest('hex')}\n`;
    }
    if (Buffer.byteLength(result.stdout) > options.maxBytes) throw new Error('world command output exceeds capture limit');
    return result;
  },
  IncompleteOutputError: class IncompleteOutputError extends Error {},
}));

import { ClaudeAdapter } from '../src/agent/claude.js';
import { CUSTODY_ENV } from '../src/agent/custody.js';
import { AgentToolsUnavailable, ProviderFailure, ProviderOutage, isTransportError } from '../src/agent/limits.js';
import { remoteAgentHomeRelative } from '../src/agent/remote-process.js';
import { localProviderCli } from '../src/agent/provider-cli.js';
import { controlClient } from './helpers/control-server.js';
import { pendingTimers } from './helpers/pending-timers.js';

const input: any = {
  profile: { id: 'p', name: 'claude', provider: 'claude', role: 'do', capabilities: [] },
  world: { handle: { id: 'w', root: '/tmp', branch: 'task', base: 'main' } },
  messages: [{ id: 'm', role: 'user', text: 'do the task', ts: 0 }],
  systemPrompt: 'Do the task.',
  role: 'do',
  resolvedAuth: { configHome: '/tmp/claude-terminal-test' },
};

const ctx: any = {
  signalCompletion() {},
  createReviewInfo() {},
  createSubTask() {},
  respondToSubTask() {},
  raiseToParent() {},
  waitForSubtasks() {},
  requestWait() {},
  jobStarted() {},
  saveSkill() {},
  resolveDecision() {},
  confirmDecision() {},
  requestSpend: async () => ({ status: 'denied' }),
  emit() {},
};

describe('Claude Agent SDK terminal outcome contract', () => {
  beforeEach(() => { sdkState.messages = []; sdkState.options = undefined; sdkState.run = undefined; });

  it('names each selected MCP connection that did not start, with its status, as a failure worth retrying', async () => {
    sdkState.messages = [{ type: 'system', subtype: 'init', session_id: 's', mcp_servers: [
      { name: 'chrome-devtools', status: 'failed' }, { name: 'linear', status: 'needs-auth' }, { name: 'github', status: 'connected' },
    ] }, { type: 'result', subtype: 'success' }];
    const agentMcp = ['chrome-devtools', 'linear', 'github', 'absent'].map((name) => ({ name, command: 'node' }));
    const failure = await new ClaudeAdapter().runTurn({ ...input, profile: { ...input.profile, mcpConnections: [] }, agentMcp }, ctx)
      .then(() => undefined, (error) => error);
    expect(failure).toBeInstanceOf(AgentToolsUnavailable);
    expect(failure.message).toBe("The agent's tools didn't start: chrome-devtools (failed), linear (needs-auth), absent (missing)");
    expect(failure.servers.map((server: any) => server.name)).toEqual(['chrome-devtools', 'linear', 'absent']);
  });

  it('on the retry, carries on without tools that still did not start, and tells the agent and the conversation', async () => {
    const sent: any[] = [];
    sdkState.run = async function* () {
      yield { type: 'system', subtype: 'init', session_id: 's', mcp_servers: [{ name: 'chrome-devtools', status: 'failed' }] };
      const prompt = sdkState.prompt[Symbol.asyncIterator]();
      sent.push((await prompt.next()).value, (await prompt.next()).value);
      yield { type: 'result', subtype: 'success', num_turns: 1 };
    };
    const activities: any[] = [];
    const agentMcp = [{ name: 'chrome-devtools', command: 'node' }];
    await new ClaudeAdapter().runTurn({ ...input, profile: { ...input.profile, mcpConnections: ['browser:chrome-devtools'] }, agentMcp,
      toolsOptional: true }, { ...ctx, emitActivity: (activity: any) => { activities.push(activity); } });
    expect(JSON.stringify(sent[1].message.content)).toContain("These tools didn't start this turn, so they are unavailable: chrome-devtools.");
    expect(activities).toContainEqual(expect.objectContaining({ id: 'tools-unavailable', title: 'Started without chrome-devtools' }));
  });

  it('passes explicit per-turn and profile caps to the SDK', async () => {
    sdkState.messages = [{ type: 'result', subtype: 'success' }];
    await new ClaudeAdapter().runTurn({ ...input, profile: { ...input.profile, maxTurns: 7 } }, ctx);
    expect(sdkState.options.maxTurns).toBe(7);
    await new ClaudeAdapter().runTurn({ ...input, profile: { ...input.profile, maxTurns: 7 }, maxTurns: 3 }, ctx);
    expect(sdkState.options.maxTurns).toBe(3);
  });

  it('retries a silent SDK startup without waiting for the 45-minute activity timeout', async () => {
    vi.useFakeTimers();
    const pending = pendingTimers(/src[\\/]agent[\\/]/);
    // A lost startup can leave next() pending even after the SDK is aborted.
    sdkState.run = async function* () { await new Promise(() => {}); };
    let failure: any;
    const activities: any[] = [];
    try {
      const turn = new ClaudeAdapter().runTurn(input, { ...ctx, emitActivity(activity: any) {
        activities.push(activity);
        if (activity.id === 'claude-startup-diagnostics') expect(sdkState.options.abortController.signal.aborted).toBe(false);
      } }).catch(error => { failure = error; });
      await vi.waitFor(() => expect(sdkState.options).toBeDefined());
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toContain('Claude agent did not respond during startup');
      expect(isTransportError(failure)).toBe(true);
      expect(sdkState.options.abortController.signal.aborted).toBe(true);
      const diagnostic = activities.find(a => a.id === 'claude-startup-diagnostics');
      expect(diagnostic).toMatchObject({ kind: 'error', phase: 'failed', title: 'Agent startup stalled' });
      expect(JSON.parse(diagnostic.detail)).toMatchObject({ version: 1, remote: false, process: 'not-observed' });
      await turn;
      expect(pending()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('removes the startup deadline after the first SDK event, including during quiet work', async () => {
    vi.useFakeTimers();
    const pending = pendingTimers(/src[\\/]agent[\\/]/);
    let finish!: () => void;
    const working = new Promise<void>(resolve => { finish = resolve; });
    sdkState.run = async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'started' };
      await working;
      yield { type: 'result', subtype: 'success', session_id: 'started' };
    };
    try {
      const onSession = vi.fn();
      const turn = new ClaudeAdapter().runTurn(input, { ...ctx, onSession });
      await vi.waitFor(() => expect(onSession).toHaveBeenCalledWith('started'));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(sdkState.options.abortController.signal.aborted).toBe(false);
      finish();
      expect((await turn).termination.kind).toBe('success');
      expect(pending()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('preserves diagnostic evidence and the original error for an early startup failure', async () => {
    const failure = new Error('spawn failed');
    sdkState.run = async function* () { throw failure; };
    const activities: any[] = [];
    await expect(new ClaudeAdapter().runTurn(input, { ...ctx, emitActivity: (activity: any) => { activities.push(activity); } }))
      .rejects.toBe(failure);
    const diagnostic = activities.find(a => a.id === 'claude-startup-diagnostics');
    expect(diagnostic.title).toBe('Agent startup failed');
    expect(JSON.parse(diagnostic.detail)).toMatchObject({ version: 1, reason: 'error', remote: false });
  });

  it('retains safe startup diagnostics from local harness stderr', async () => {
    sdkState.run = async function* (options) {
      const child = options.spawnClaudeCodeProcess({ command: process.execPath, args: ['-e', 'process.stderr.write("Cannot find module SECRET_TOKEN"); process.exitCode = 1'], env: {}, signal: new AbortController().signal });
      await new Promise(resolve => child.once('close', resolve));
      throw new Error('harness exited');
    };
    const activities: any[] = [];
    await expect(new ClaudeAdapter().runTurn(input, { ...ctx, emitActivity: (e: any) => activities.push(e) })).rejects.toThrow('harness exited');
    const detail = activities.find(a => a.id === 'claude-startup-diagnostics').detail;
    expect(JSON.parse(detail).stderr.flags).toContain('package');
    expect(detail).not.toContain('SECRET_TOKEN');
  });

  it('uses one stdio platform server plus a disjoint local-control server', async () => {
    sdkState.messages = [{ type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' }];
    await new ClaudeAdapter().runTurn({ ...input, extraEnv: { KARMAX_TOKEN: 'scoped' } }, ctx);
    expect(sdkState.options.strictMcpConfig).toBe(true);
    expect(sdkState.options.env.KARMAX_TOKEN).toBe('scoped');
    expect(sdkState.options.mcpServers.karmax).toMatchObject({
      command: process.execPath,
      env: expect.not.objectContaining({ KARMAX_TOKEN: expect.anything() }),
      alwaysLoad: true,
    });
    expect(sdkState.options.mcpServers.karmax_control).toMatchObject({ type: 'sdk', name: 'karmax_control' });
  });

  it('sends MCP servers in the initialize request, not on the harness command line', async () => {
    sdkState.messages = [{ type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' }];
    await new ClaudeAdapter().runTurn(input, ctx);
    expect(sdkState.options.mcpServersDelivery).toBe('initialize');
  });

  it('sends its settings (the work-environment hook) in the initialize request, not on the harness command line', async () => {
    sdkState.messages = [{ type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' }];
    await new ClaudeAdapter().runTurn({ ...input, secretEnv: { DATABASE_URL: 'postgres://task-db' } }, ctx);
    expect(sdkState.options.settings.hooks.SessionStart).toHaveLength(1);
    expect(sdkState.options.settingsDelivery).toBe('initialize');
  });

  it('keeps project secrets out of the harness while preserving Tavya control env', async () => {
    sdkState.messages = [{ type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' }];
    await new ClaudeAdapter().runTurn({
      ...input,
      secretEnv: { DATABASE_URL: 'postgres://task-db', KARMAX_TOKEN: 'resource-value' },
      extraEnv: { KARMAX_TOKEN: 'scoped-turn-token' },
    }, ctx);
    expect(sdkState.options.env.DATABASE_URL).toBeUndefined();
    expect(sdkState.options.settings.hooks.SessionStart).toHaveLength(1);
    expect(JSON.stringify(sdkState.options.settings)).not.toContain('postgres://task-db');
    expect(sdkState.options.env).toMatchObject({
      KARMAX_TOKEN: 'scoped-turn-token',
    });
  });

  it('stamps locally spawned Claude processes with inherited custody', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-claude-custody-'));
    const output = path.join(home, 'custody.txt');
    const previousHome = process.env.KARMAX_HOME;
    process.env.KARMAX_HOME = home;
    sdkState.messages = [{ type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' }];
    try {
      await new ClaudeAdapter().runTurn(input, ctx);
      const child = sdkState.options.spawnClaudeCodeProcess({
        command: process.execPath,
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(output)}, process.env.${CUSTODY_ENV} || '')`],
        cwd: home,
        env: { ...process.env },
        signal: new AbortController().signal,
      });
      await new Promise((resolve) => child.once('close', resolve));
      expect(fs.readFileSync(output, 'utf8')).toMatch(/[0-9a-f-]{36}$/i);
      const record = path.join(home, 'state', 'agents', `${child.pid}.json`);
      const deadline = Date.now() + 2000;
      while (fs.existsSync(record) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fs.existsSync(record)).toBe(false);
    } finally {
      if (previousHome === undefined) delete process.env.KARMAX_HOME;
      else process.env.KARMAX_HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([undefined, 'leased-setup-token'])('keeps project credentials from overriding the selected Claude login (%s)', async (oauthToken) => {
    sdkState.messages = [{ type: 'result', subtype: 'success', is_error: false, session_id: 's1' }];
    await new ClaudeAdapter().runTurn({
      ...input,
      resolvedAuth: { ...input.resolvedAuth, oauthToken },
      secretEnv: {
        ANTHROPIC_API_KEY: 'project-api-key', ANTHROPIC_AUTH_TOKEN: 'project-bearer',
        CLAUDE_CODE_OAUTH_TOKEN: 'different-account', DATABASE_URL: 'project-db',
      },
    }, ctx);
    expect(sdkState.options.env).toMatchObject({
      ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '',
      CLAUDE_CODE_OAUTH_TOKEN: oauthToken ?? '',
    });
  });

  // Model gateways (wiki features/model-gateways): Claude Code itself, pointed at the gateway.
  const gateway = { baseUrl: 'https://proxy.example/api/model-gateway', apiKey: 'tmg_turn', model: 'anthropic/claude-opus-5.5',
    env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: '~anthropic/claude-haiku-latest' } };

  it('runs Claude Code, not the Messages API, through a model gateway, with the gateway in its environment', async () => {
    sdkState.messages = [{ type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' }];
    await new ClaudeAdapter().runTurn({ ...input, profile: { ...input.profile, model: 'claude-opus-5-5', effort: 'high' },
      resolvedAuth: { configHome: input.resolvedAuth.configHome, gateway },
      secretEnv: { ANTHROPIC_BASE_URL: 'https://project.example', ANTHROPIC_AUTH_TOKEN: 'project-bearer' } }, ctx);
    expect(sdkState.options.model).toBe('anthropic/claude-opus-5.5');
    expect(sdkState.options.effort).toBe('high');
    expect(sdkState.options.env).toMatchObject({ ANTHROPIC_BASE_URL: gateway.baseUrl, ANTHROPIC_AUTH_TOKEN: 'tmg_turn',
      ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_DEFAULT_HAIKU_MODEL: '~anthropic/claude-haiku-latest',
      CLAUDE_CONFIG_DIR: input.resolvedAuth.configHome });
    // The final local spawn keeps it, whatever the SDK passes back.
    const output = path.join(os.tmpdir(), `karmax-gateway-env-${process.pid}.json`);
    const child = sdkState.options.spawnClaudeCodeProcess({ command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify({ url: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN, key: process.env.ANTHROPIC_API_KEY }))`],
      cwd: os.tmpdir(), env: { ...sdkState.options.env, ANTHROPIC_API_KEY: 'reintroduced', ANTHROPIC_BASE_URL: 'https://elsewhere' },
      signal: new AbortController().signal });
    await new Promise((resolve) => child.once('close', resolve));
    try { expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual({ url: gateway.baseUrl, token: 'tmg_turn', key: '' }); }
    finally { fs.rmSync(output, { force: true }); }
  });

  it('the shipped Claude binary sees the subscription at the final local spawn boundary', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-claude-auth-'));
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'fixture-access', scopes: ['user:inference', 'user:profile'],
      subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', expiresAt: Date.now() + 3600_000,
    } }));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'fixture@example.com', organizationUuid: 'fixture-org' },
    }));
    sdkState.messages = [{ type: 'result', subtype: 'success', is_error: false, session_id: 's1' }];
    try {
      await new ClaudeAdapter().runTurn({ ...input, resolvedAuth: { configHome: home },
        secretEnv: { ANTHROPIC_API_KEY: 'project-api-key' } }, ctx);
      // auth status is local metadata only: no model request or real credentials.
      const child = sdkState.options.spawnClaudeCodeProcess({
        command: localProviderCli('claude'), args: ['auth', 'status', '--json'], cwd: home,
        env: { ...sdkState.options.env, ANTHROPIC_API_KEY: 'reintroduced-key' },
        signal: new AbortController().signal,
      });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk; });
      const code = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
      expect(code).toBe(0);
      const status = JSON.parse(output);
      expect(status).toMatchObject({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' });
      expect(status.apiKeySource).toBeUndefined();
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it.each(['account_on_hold', 'verification_required', 'cloud_credential_error'])(
    'recognizes the structured %s login failure before a success result', async (code) => {
      sdkState.messages = [
        { type: 'assistant', error: code, message: { content: [{ type: 'text', text: 'Action required' }] } },
        { type: 'result', subtype: 'success' },
      ];
      await expect(new ClaudeAdapter().runTurn(input, ctx)).rejects.toMatchObject({
        metadata: { kind: 'credential', permanence: 'hard', diagnostic: { code } },
      });
    },
  );

  it.each(['model_not_found', 'invalid_request', 'unknown', 'future_error'])(
    'fails the task without parking the login for structured %s', async (code) => {
      sdkState.messages = [
        { type: 'assistant', error: code, message: { content: [{ type: 'text', text: 'Bad request' }] } },
        { type: 'result', subtype: 'success' },
      ];
      const failure = await new ClaudeAdapter().runTurn(input, ctx).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(ProviderFailure);
      expect(failure.message).toContain(code);
    },
  );

  it('returns only after an explicit SDK success result', async () => {
    sdkState.messages = [
      { type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'done' }] } },
      { type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' },
    ];
    const turn = await new ClaudeAdapter().runTurn(input, ctx);
    expect(turn.termination).toEqual({ kind: 'success', status: 'success', reason: 'end_turn' });
    expect(turn.output).toBe('done');
  });

  // indike.org#2, exten-epi#5: Claude Code hands prose the agent wrote between
  // tool calls back as a thinking block the server summarized ("narration"), and
  // lists it in `narration_block_indexes`. Shown as collapsed Reasoning, an
  // answer to the person ("cancel Task 15") looked like no answer at all.
  it('shows narration, the prose between tool calls, as a message rather than reasoning', async () => {
    sdkState.messages = [
      { type: 'assistant', session_id: 's1', narration_block_indexes: [1, 2], message: { content: [
        { type: 'thinking', thinking: 'Check the download first.', signature: 'sig-thinking' },
        { type: 'thinking', thinking: 'Task #15 is a leftover helper; cancel it rather than approving it.', signature: 'sig-narration' },
        { type: 'thinking', thinking: '', signature: 'sig-empty-narration' },
        { type: 'tool_use', id: 'toolu_1', name: 'mcp__karmax_control__pause', input: { minutes: 8 } },
      ] } },
      { type: 'assistant', session_id: 's1', message: { content: [
        { type: 'thinking', thinking: 'Unlisted, so ordinary reasoning.', signature: 'sig-unlisted' },
        { type: 'text', text: "I'll check the download again in about 8 minutes." },
      ] } },
      { type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' },
    ];
    const activities: any[] = [];
    const turn = await new ClaudeAdapter().runTurn(input, { ...ctx, emitActivity(activity: any) { activities.push(activity); } });
    const shown = activities.filter((a) => a.kind === 'message' || a.kind === 'reasoning')
      .map((a) => ({ id: a.id, kind: a.kind, title: a.title, ...(a.detail ? { detail: a.detail } : {}) }));
    expect(shown).toEqual([
      { id: 'sig-thinking', kind: 'reasoning', title: 'Reasoning', detail: 'Check the download first.' },
      { id: 'sig-narration', kind: 'message', title: 'Task #15 is a leftover helper; cancel it rather than approving it.' },
      { id: 'sig-empty-narration', kind: 'reasoning', title: 'Reasoning' },
      { id: expect.any(String), kind: 'message', title: "I'll check the download again in about 8 minutes." },
      { id: 'sig-unlisted', kind: 'reasoning', title: 'Reasoning', detail: 'Unlisted, so ordinary reasoning.' },
    ]);
    expect(turn.output).toBe("I'll check the download again in about 8 minutes.");
  });

  it.each(['rate_limit', 'authentication_failed'])('keeps sandbox %s signals task-local', async (code) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-untrusted-claude-'));
    const world: any = {
      handle: { version: 2, kind: 'e2b', sealedProviderRef: 'sealed', id: 'remote', root: '/workspace' },
      async exec() { return { stdout: '', stderr: '', code: 0 }; },
      async writeFileBuffer() {}, async writeFile() {}, async listFiles() { return []; },
      async readFile() { throw new Error('missing'); }, async readFileBuffer() { throw new Error('missing'); },
    };
    sdkState.messages = [{ type: 'assistant', error: code,
      message: { content: [{ type: 'text', text: 'usage limit; resets in 1209600s' }] } }];
    try {
      const failure = await new ClaudeAdapter().runTurn({ ...input, world, resolvedAuth: { configHome: home } }, ctx).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(ProviderFailure);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('selects the remote Claude spawn rail and keeps all platform tools available', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-claude-'));
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'subscription', refreshToken: 'host-only-refresh', expiresAt: Date.now() + 60 * 60_000 },
    }));
    const files = new Map<string, Buffer>();
    let spawnedEnv: Record<string, string> | undefined;
    const world: any = {
      handle: { version: 2, kind: 'e2b', provider: 'e2b', sealedProviderRef: 'sealed', id: 'remote',
        root: '/workspace', branch: 'task', base: 'main' },
      async exec(_command: string, args: string[], options: any = {}) {
        expect(options.env?.NODE_OPTIONS).toBeUndefined();
        expect(options.env?.DATABASE_URL).toBeUndefined();
        if (args[1]?.includes('-type f -print')) return { stdout: '', stderr: '', code: 0 };
        return { stdout: '', stderr: '', code: 0 };
      },
      async writeFileBuffer(name: string, value: Buffer) { files.set(name, Buffer.from(value)); },
      async readFile(name: string) { const value = files.get(name); if (!value) throw new Error('missing'); return value.toString(); },
      async readFileBuffer(name: string) { const value = files.get(name); if (!value) throw new Error('missing'); return value; },
      async writeFile(name: string, value: string) { files.set(name, Buffer.from(value)); },
      async listFiles() { return [...files.keys()]; }, async destroy() {},
      async openPty(spec: any) {
        spawnedEnv = spec.env;
        let exit: (code: number) => void = () => {};
        return { onData: () => () => {}, onExit: (fn: typeof exit) => { exit = fn; return () => {}; },
          write: async () => {}, resize: async () => {}, close: async () => { exit(0); } };
      },
    };
    sdkState.messages = [{ type: 'result', subtype: 'success', is_error: false, session_id: 'remote-session', stop_reason: 'end_turn' }];
    try {
      const secretEnv = { ANTHROPIC_API_KEY: 'project-api-key', NODE_OPTIONS: '--invalid-project-option', DATABASE_URL: 'project-db' };
      const decoratedWorld = await ProjectResourceService.prototype.withEnvironment.call({ environmentFor: async () => secretEnv } as any, world);
      await new ClaudeAdapter().runTurn({ ...input, world: decoratedWorld, resolvedAuth: { configHome: home }, secretEnv }, ctx);
      expect(sdkState.options.env.ANTHROPIC_API_KEY).toBe('');
      const child = sdkState.options.spawnClaudeCodeProcess({ command: localProviderCli('claude'), args: [],
        env: { ...sdkState.options.env, ANTHROPIC_API_KEY: 'sdk-key' }, signal: new AbortController().signal });
      const closed = new Promise(resolve => child.once('close', resolve));
      child.kill();
      await closed;
      expect(spawnedEnv?.DATABASE_URL).toBeUndefined();
      expect(spawnedEnv?.NODE_OPTIONS).not.toBe('--invalid-project-option');
      expect(spawnedEnv).toMatchObject({ ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '' });
      expect(sdkState.options.spawnClaudeCodeProcess).toBeTypeOf('function');
      expect(sdkState.options).not.toHaveProperty('getOAuthToken');
      expect(sdkState.options.mcpServers.karmax).toBeUndefined();
      expect(await (await controlClient(sdkState.options.mcpServers.karmax_control)).names())
        .toEqual(expect.arrayContaining(['message_agent', 'publish_task_branch', 'import_task_branch', 'refresh_upstream', 'propose_project_resource']));
      expect(files.get(`${remoteAgentHomeRelative('claude', home)}/.credentials.json`)?.toString()).toContain('subscription');
      expect(files.get(`${remoteAgentHomeRelative('claude', home)}/.credentials.json`)?.toString()).not.toContain('host-only-refresh');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  // Task 348: the sandbox froze, E2B dropped the PTY stream, and the SDK saw a
  // process "exit" with no code. The agent was in fact still running remotely.
  it('reports a lost sandbox connection rather than a process exit', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-lost-'));
    const cause = new Error('[unavailable] upstream connect error or disconnect/reset before headers');
    const world: any = {
      handle: { version: 2, kind: 'e2b', provider: 'e2b', sealedProviderRef: 'sealed', id: 'remote',
        root: '/workspace', branch: 'task', base: 'main' },
      async exec() { return { stdout: '', stderr: '', code: 0 }; },
      async writeFileBuffer() {}, async writeFile() {}, async listFiles() { return []; }, async destroy() {},
      async readFile() { throw new Error('missing'); }, async readFileBuffer() { throw new Error('missing'); },
      async openPty() {
        return { onData: () => () => {}, write: async () => {}, resize: async () => {}, close: async () => {},
          onExit(listener: any) { setTimeout(() => listener(null, { lost: cause }), 0); return () => {}; } };
      },
    };
    sdkState.run = async function* (options: any) {
      const child = options.spawnClaudeCodeProcess({ command: 'claude', args: [], env: {}, signal: new AbortController().signal });
      await new Promise((resolve) => child.once('exit', resolve));
    };
    try {
      const failure = await new ClaudeAdapter().runTurn({ ...input, world, resolvedAuth: { configHome: home } }, ctx).catch((e) => e);
      expect(failure.message).toMatch(/^lost the connection to the agent in the sandbox; it may still be running there \(\[unavailable\]/);
      expect(failure.cause).toBe(cause);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('rejects an SDK error result even after partial assistant output', async () => {
    sdkState.messages = [
      { type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'partial work' }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's1', errors: ['stream disconnected'] },
    ];
    await expect(new ClaudeAdapter().runTurn(input, ctx)).rejects.toThrow(/error_during_execution.*stream disconnected/i);
  });

  it.each(['Your prepaid balance has now been fully consumed.', 'Disk quota exceeded', 'npm 401 Unauthorized'])(
    'keeps aggregate SDK errors task-local: %s', async (detail) => {
      sdkState.messages = [{ type: 'result', subtype: 'error_during_execution', is_error: true,
        session_id: 's1', errors: [detail] }];
      const failure = await new ClaudeAdapter().runTurn(input, ctx).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(ProviderFailure);
      expect(failure.message).toContain(detail);
    },
  );

  // funding-analysis#2: ten agents spent a whole subscription window in minutes and
  // tavya metered none of it: a turn the limit ends has no result, and a result's
  // `usage` is the main loop of its last run only.
  const request = (id: string, usage: any, parent: string | null = null, model = 'claude-opus-5-5') => [
    ...(parent ? [] : [{ type: 'stream_event', parent_tool_use_id: null, session_id: 's1',
      event: { type: 'message_start', message: { id, model, usage: { ...usage, output_tokens: 1 } } } }]),
    { type: 'assistant', parent_tool_use_id: parent, session_id: 's1',
      message: { id, model, usage: { ...usage, output_tokens: 1 }, content: [{ type: 'text', text: 'working' }] } },
    ...(parent ? [] : [{ type: 'stream_event', parent_tool_use_id: null, session_id: 's1',
      event: { type: 'message_delta', usage: { output_tokens: usage.output_tokens } } }]),
  ];
  const opus = { inputTokens: 13, outputTokens: 70, cacheReadTokens: 3_000, cacheWriteTokens: 200 };
  const sonnet = { inputTokens: 5, outputTokens: 1, cacheReadTokens: 500, cacheWriteTokens: 40 };
  const frames = [
    ...request('msg_1', { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 200 }),
    ...request('msg_2', { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 500, cache_creation_input_tokens: 40 }, 'toolu_sub', 'claude-sonnet-5'),
    ...request('msg_3', { input_tokens: 3, output_tokens: 20, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 0 }),
  ];
  const total = (...rows: (typeof opus)[]) => {
    const sum = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const row of rows) for (const key of Object.keys(sum) as (keyof typeof sum)[]) sum[key] += row[key];
    return { ...sum, totalTokens: sum.inputTokens + sum.outputTokens + sum.cacheReadTokens + sum.cacheWriteTokens };
  };

  it('reports what a turn spent before a usage limit ended it', async () => {
    sdkState.messages = [...frames, { type: 'assistant', session_id: 's1', error: 'rate_limit',
      message: { id: 'synthetic', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 },
        content: [{ type: 'text', text: "You've hit your session limit · resets 2:20am (UTC)" }] } }];
    const reported: any[] = [];
    const failure = await new ClaudeAdapter().runTurn(input, { ...ctx, reportUsage: (usage: any) => reported.push(usage) }).catch((e) => e);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(reported.at(-1)).toEqual({ ...total(opus, sonnet), inputTokensIncludeCacheRead: false,
      models: { 'claude-opus-5-5': opus, 'claude-sonnet-5': sonnet } });
  });

  it('counts every request of a turn, its sub-agents and earlier results included', async () => {
    // A follow-up folded in mid-turn: the harness keeps working past the first result.
    const state = (value: string) => ({ type: 'system', subtype: 'session_state_changed', state: value, session_id: 's1' });
    sdkState.messages = [state('running'), ...frames.slice(0, 3),
      { type: 'result', subtype: 'success', is_error: false, session_id: 's1',
        usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 200 } },
      ...frames.slice(3),
      { type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn',
        usage: { input_tokens: 3, output_tokens: 20, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 0 } },
      state('idle')];
    const turn = await new ClaudeAdapter().runTurn(input, ctx);
    expect(turn.usage).toEqual({ ...total(opus, sonnet), inputTokensIncludeCacheRead: false,
      models: { 'claude-opus-5-5': opus, 'claude-sonnet-5': sonnet } });
  });

  it('uses the structured assistant rate-limit signal even when the SDK result lies about success', async () => {
    sdkState.messages = [
      {
        type: 'assistant', session_id: 's1', error: 'rate_limit',
        message: { content: [{ type: 'text', text: "You've hit your session limit · resets 2:20am (America/Los_Angeles)" }] },
      },
      // This is the exact misleading terminal shape observed in task #183.
      { type: 'result', subtype: 'success', is_error: true, session_id: 's1', errors: ['completed'] },
    ];
    const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure.metadata).toMatchObject({
      kind: 'quota', permanence: 'transient', provider: 'claude', source: 'structured', window: '5h',
    });
    expect(failure.metadata.resetHint).toBe('2:20am (America/Los_Angeles)');
  });

  it('uses a rejected SDK rate-limit event even without an assistant error frame', async () => {
    sdkState.messages = [
      {
        type: 'rate_limit_event', session_id: 's1',
        rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: Math.floor(Date.now() / 1000) + 120 },
      },
      { type: 'result', subtype: 'success', is_error: false, session_id: 's1' },
    ];
    const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure.metadata).toMatchObject({
      kind: 'quota', permanence: 'transient', provider: 'claude', source: 'structured', window: 'model', note: 'opus',
    });
    expect(failure.metadata.resetHint).toMatch(/^in \d+s$/);
  });

  // auto-rubric#3: the SDK names only Opus and Sonnet; a Fable cap read as the
  // login's week sent Fable turns back to logins with no Fable left.
  it.each([
    ['seven_day_fable', 'model', 'fable'],
    ['seven_day_overage_included', 'weekly', undefined],
    ['seven_day', 'weekly', undefined],
  ])('classifies a rejected %s rate-limit event as a %s limit', async (rateLimitType, window, note) => {
    sdkState.messages = [
      { type: 'rate_limit_event', session_id: 's1',
        rate_limit_info: { status: 'rejected', rateLimitType, resetsAt: Math.floor(Date.now() / 1000) + 120 } },
      { type: 'result', subtype: 'success', is_error: false, session_id: 's1' },
    ];
    const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure.metadata.window).toBe(window);
    expect(failure.metadata.note).toBe(note);
  });

  it('does not mistake unavailable paid overage for exhausted subscription quota', async () => {
    sdkState.messages = [
      {
        type: 'rate_limit_event', session_id: 's1',
        rate_limit_info: {
          status: 'allowed', utilization: 0.1, rateLimitType: 'five_hour',
          overageStatus: 'rejected', overageDisabledReason: 'overage_not_provisioned',
        },
      },
      { type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' },
    ];
    const turn = await new ClaudeAdapter().runTurn(input, ctx);
    expect(turn.termination).toEqual({ kind: 'success', status: 'success', reason: 'end_turn' });
  });

  it('continues through an exhausted base window when overage is usable', async () => {
    sdkState.messages = [
      {
        type: 'rate_limit_event', session_id: 's1',
        rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', overageStatus: 'allowed', isUsingOverage: true },
      },
      { type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' },
    ];
    await expect(new ClaudeAdapter().runTurn(input, ctx)).resolves.toMatchObject({
      termination: { kind: 'success', status: 'success' },
    });
  });

  it('preserves a text-only API transport failure before a misleading success result', async () => {
    sdkState.messages = [
      {
        type: 'assistant', session_id: 's1',
        message: {
          stop_reason: 'stop_sequence',
          content: [{ type: 'text', text: 'API Error: Connection closed mid-response. The response above may be incomplete.' }],
        },
      },
      // Exact terminal envelope observed in task #240.
      { type: 'result', subtype: 'success', is_error: true, session_id: 's1', errors: ['completed'] },
    ];
    const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ProviderFailure);
    expect(failure.message).toMatch(/transport interruption.*connection closed mid-response/i);
  });

  it.each([
    ['authentication_failed', 'credential'],
    ['billing_error', 'quota'],
  ])('types the structured %s assistant failure as hard %s unavailability', async (code, kind) => {
    sdkState.messages = [{
      type: 'assistant', session_id: 's1', error: code,
      message: { content: [{ type: 'text', text: 'account unavailable' }] },
    }];
    const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure.metadata).toMatchObject({ kind, permanence: 'hard', provider: 'claude', source: 'structured' });
  });

  // #1803: the frame Claude Code sent task #1687 on 27 Dec 2026 for login
  // claude-manyu-old-2, whose plan had ended (recorded from production; the
  // misleading result envelope is the one #183 recorded).
  const PLAN_ENDED = 'Claude Code can\'t use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)';
  const LIED_SUCCESS = { type: 'result', subtype: 'success', is_error: true, errors: ['completed'], session_id: 's1' };
  it('types the recorded plan-ended refusal as the login\'s hard credential failure, keeping its words', async () => {
    sdkState.messages = [{ type: 'assistant', session_id: 's1', error: 'oauth_org_not_allowed',
      message: { model: '<synthetic>', content: [{ type: 'text', text: PLAN_ENDED }] } }, LIED_SUCCESS];
    const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure.message).toBe(PLAN_ENDED);
    expect(failure.metadata).toEqual({ kind: 'credential', permanence: 'hard', provider: 'claude', source: 'structured',
      diagnostic: { code: 'oauth_org_not_allowed', message: PLAN_ENDED } });
  });

  it('reads the same notice on a frame Claude Code wrote itself without a code', async () => {
    sdkState.messages = [{ type: 'assistant', session_id: 's1',
      message: { model: '<synthetic>', content: [{ type: 'text', text: PLAN_ENDED }] } }, LIED_SUCCESS];
    const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure.metadata).toMatchObject({ kind: 'credential', permanence: 'hard', provider: 'claude',
      diagnostic: { code: 'oauth_org_not_allowed', message: PLAN_ENDED } });
  });

  it('reads the notice when only the failed result carries it', async () => {
    sdkState.messages = [{ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's1', result: PLAN_ENDED, errors: [] }];
    const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure.metadata).toMatchObject({ kind: 'credential', permanence: 'hard', diagnostic: { code: 'oauth_org_not_allowed' } });
  });

  it.each([
    'The customer\'s payment is past due and their plan has ended; I emailed them https://claude.ai/settings/billing.',
    // Even the notice word for word, when the model wrote it (asked what the error said).
    PLAN_ENDED,
  ])('finishes a turn whose agent writes about billing: %s', async (text) => {
    sdkState.messages = [
      { type: 'assistant', session_id: 's1', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text }] } },
      { type: 'result', subtype: 'success', is_error: false, session_id: 's1', stop_reason: 'end_turn' },
    ];
    const turn = await new ClaudeAdapter().runTurn(input, ctx);
    expect(turn.termination).toMatchObject({ kind: 'success' });
    expect(turn.output).toBe(text);
  });

  // tavya-error 3263761e3afa5929 (2026-11-13): Anthropic's Cloudflare edge answered
  // a sandbox with its HTML block page. Claude Code calls every 403 "Failed to
  // authenticate", reduces the page to its <title> and tags it authentication_failed;
  // the task stopped for a person as a sign-in failure although the login was fine.
  it.each([
    ['authentication_failed', 'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare'],
    ['authentication_failed', 'Failed to authenticate. API Error: 403 Access denied | api.anthropic.com used Cloudflare to restrict access'],
    [undefined, 'Failed to authenticate. API Error: 403 Just a moment...'],
  ])('retries a network edge block (%s, %s) instead of reporting a dead login', async (code, text) => {
    sdkState.messages = [{ type: 'assistant', session_id: 's1', ...(code ? { error: code } : {}),
      message: { content: [{ type: 'text', text }] } },
    { type: 'result', subtype: 'success', is_error: true, errors: ['completed'], session_id: 's1' }];
    const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
    expect(failure).toBeInstanceOf(ProviderOutage);
    expect(failure).not.toBeInstanceOf(ProviderFailure);
    expect(isTransportError(failure)).toBe(true);
    expect(failure.message).toMatch(/blocked requests from this computer/);
    expect(failure.message).toContain(text);
  });

  it.each(['overloaded', 'server_error', 'max_output_tokens'])(
    'surfaces the structured %s assistant failure as a retryable interruption',
    async (code) => {
      sdkState.messages = [{
        type: 'assistant', session_id: 's1', error: code,
        message: { content: [{ type: 'text', text: 'provider could not finish' }] },
      }];
      const failure = await new ClaudeAdapter().runTurn(input, ctx).catch((e) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(ProviderFailure);
      expect(failure.message).toMatch(/overloaded|server_error|interrupted before completion/);
    },
  );

  it('rejects a stream that ends without any result event', async () => {
    sdkState.messages = [
      { type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'partial work' }] } },
    ];
    await expect(new ClaudeAdapter().runTurn(input, ctx)).rejects.toThrow(/stream ended unexpectedly.*successful result/i);
  });
});
