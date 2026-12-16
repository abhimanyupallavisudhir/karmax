import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpAdapter } from '../src/agent/acp.js';
import { remoteControlBridge, type ControlFrame } from '../src/agent/control-bridge.js';
import { multiplexAcpChannel, validAcpExport } from '../src/agent/remote-acp.js';
import { readSessionCopy } from './helpers/session-copies.js';
import { ANTIGRAVITY_VERSION, KIMI_CODE_PACKAGE, OPENCODE_PACKAGE, OPENCODE_VERSION } from '../src/agent/acp-packages.js';
import { OPENCODE_REMOTE_REFRESH_SENTINEL, isControlPlaneAuth, prewarmRemoteAgentHome, remoteAgentCommand, remoteAgentEnv,
  remoteAuthProjection } from '../src/agent/remote-process.js';
import { PINNED_REMOTE_NODE_VERSION } from '../src/agent/remote-node.js';
import { ProviderOutage, ProviderStreamError, SandboxProviderFailure } from '../src/agent/limits.js';
import type { World } from '../src/world/types.js';
import { offlineNpmRegistry } from './helpers/offline-npm.js';
import { sandboxWorld } from './helpers/sandbox-world.js';

/**
 * Remote OpenCode end to end, without a cloud: a world shaped like an E2B
 * sandbox whose "sandbox" is a local directory. Everything karmax runs there
 * runs for real — the uploaded launcher, `acp-relay.mjs`, the dependency-free
 * `control-mcp.mjs` the agent spawns, and a stub OpenCode that speaks ACP and
 * `export`/`import`. Only the runtime bootstrap is answered (it would install
 * Node and link it into /usr/local/bin: the 2026-10-02 incident).
 */

const STUB_AGENT = String.raw`#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const store = path.join(process.env.XDG_DATA_HOME || '/nonexistent', 'opencode', 'stub-sessions');
const records = path.join(process.cwd(), '.stub-records.jsonl');
const record = (value) => fs.appendFileSync(records, JSON.stringify(value) + '\n');
const sessionFile = (id) => path.join(store, id + '.json');
const load = (id) => { try { return JSON.parse(fs.readFileSync(sessionFile(id), 'utf8')); } catch { return undefined; } };
const save = (session) => { fs.mkdirSync(store, { recursive: true }); fs.writeFileSync(sessionFile(session.info.id), JSON.stringify(session)); };
const [command, argument] = process.argv.slice(2);
if (command === '--version') { console.log('0.0.0-stub'); process.exit(0); }
if (command === 'export') {
  const session = load(argument);
  if (!session) { console.error('Session not found: ' + argument); process.exit(1); }
  process.stdout.write(JSON.stringify(session, null, 2));
  process.exit(0);
}
if (command === 'import') {
  const session = JSON.parse(fs.readFileSync(argument, 'utf8'));
  save(session);
  record({ imported: session.info.id, messages: session.messages.length });
  console.log('Imported session: ' + session.info.id);
  process.exit(0);
}
if (command !== 'acp') process.exit(2);
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const sessions = new Map();
/** A minimal MCP client for one stdio server, as OpenCode spawns them. */
function mcp(server) {
  const env = { ...process.env, ...Object.fromEntries((server.env || []).map((e) => [e.name, e.value])) };
  const child = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let next = 1;
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  });
  const request = (method, params) => new Promise((resolve) => {
    const id = next++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { request, notify: (method) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'), close: () => child.kill() };
}
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    const authFile = path.join(process.env.XDG_DATA_HOME || '/nonexistent', 'opencode', 'auth.json');
    if (fs.existsSync(authFile)) record({ auth: JSON.parse(fs.readFileSync(authFile, 'utf8')) });
    record({ initialize: msg.params.clientCapabilities, env: { XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, KARMAX_TOKEN: process.env.KARMAX_TOKEN,
      MODEL_KEY: process.env.ANTHROPIC_API_KEY, CODING_PLAN_KEY: process.env.ALIBABA_CODING_PLAN_API_KEY, DATABASE_URL: process.env.DATABASE_URL,
      KARMAX_OPENCODE_STALL_FILE: process.env.KARMAX_OPENCODE_STALL_FILE },
      provider: config.provider, model: config.model });
    record({ plugins: config.plugin || [], enableExa: process.env.OPENCODE_ENABLE_EXA });
    // What OpenCode's Npm.install reads before it installs @opencode-ai/plugin
    // into its config directory (and a turn with plugins waits for it).
    const configDir = process.env.OPENCODE_CONFIG_DIR || '';
    const lockFile = path.join(configDir, 'package-lock.json');
    const lock = configDir && fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, 'utf8')) : {};
    record({ configDir, pluginInstalled: !!configDir && fs.existsSync(path.join(configDir, 'node_modules'))
      && !!(((lock.packages || {})[''] || {}).dependencies || {})['@opencode-ai/plugin'] });
    for (const url of config.plugin || []) {
      const plugin = await (await import(url)).default();
      if (!plugin['shell.env']) continue;
      const output = { env: {} };
      await plugin['shell.env']({}, output);
      record({ shellEnv: output.env });
    }
    const prompt = config.agent && config.agent.build && config.agent.build.prompt;
    const file = /^\{file:(.+)\}$/.exec(prompt || '');
    record({ systemPrompt: file ? fs.readFileSync(file[1], 'utf8').length : -1, inline: !file });
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true,
      promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, fork: {} } }, authMethods: [] } });
  } else if (msg.method === 'session/new') {
    const id = 'ses_' + Math.random().toString(36).slice(2, 12);
    save({ info: { id, directory: msg.params.cwd }, messages: [] });
    sessions.set(id, msg.params.mcpServers);
    record({ new: id, cwd: msg.params.cwd, servers: msg.params.mcpServers.map((s) => ({ name: s.name, command: s.command, args: s.args })) });
    send({ id: msg.id, result: { sessionId: id } });
  } else if (msg.method === 'session/resume' || msg.method === 'session/fork') {
    const source = load(msg.params.sessionId);
    if (!source) { send({ id: msg.id, error: { code: -32602, message: 'Session not found: ' + msg.params.sessionId } }); return; }
    let id = msg.params.sessionId;
    if (msg.method === 'session/fork') {
      id = 'ses_' + Math.random().toString(36).slice(2, 12);
      save({ info: { id, directory: msg.params.cwd, parent: source.info.id }, messages: [...source.messages] });
    }
    sessions.set(id, msg.params.mcpServers);
    record({ [msg.method === 'session/fork' ? 'forked' : 'resumed']: id, from: msg.params.sessionId, messages: source.messages.length });
    send({ id: msg.id, result: msg.method === 'session/fork' ? { sessionId: id } : {} });
  } else if (msg.method === 'session/prompt') {
    const id = msg.params.sessionId;
    const text = msg.params.prompt.filter((b) => b.type === 'text').map((b) => b.text).join('');
    if (text.includes('STUB_LAPSE')) { setTimeout(() => send({ id: msg.id, error: { code: -32603, message: 'xAI token refresh failed (400): invalid_grant' } }), 1500); return; }
    if (text.includes('STUB_QUOTA')) { send({ id: msg.id, error: { code: -32603, message: 'Internal error: You have reached your specified workspace API usage limits.' } }); return; }
    const session = load(id);
    session.messages.push({ role: 'user', text: text.slice(0, 200) }, { role: 'assistant', text: 'done' });
    // A session of that many MB, like pramana#231's (274 MB).
    const big = /STUB_BIG:(\d+)/.exec(text);
    if (big) session.messages.push({ info: { id: 'msg_big', role: 'assistant' }, text: 'x'.repeat(Number(big[1]) * 1024 * 1024) });
    save(session);
    record({ prompt: Buffer.byteLength(text), head: text.slice(0, 80) });
    const control = (sessions.get(id) || []).find((s) => s.name === 'karmax_control');
    if (control && process.env.STUB_CALL_TOOLS !== '0') {
      const client = mcp(control);
      const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stub', version: '1' } });
      client.notify('notifications/initialized');
      const listed = await client.request('tools/list', {});
      const called = await client.request('tools/call', { name: 'create_review_info', arguments: { summary: 'Remote review summary', caption: 'from the sandbox' } });
      const forged = mcp({ ...control, env: control.env.map((e) => e.name === 'KARMAX_CONTROL_TOKEN' ? { ...e, value: 'forged' } : e) });
      await forged.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'forged', version: '1' } });
      const refused = await forged.request('tools/call', { name: 'create_review_info', arguments: { summary: 'forged' } });
      forged.close();
      record({ mcp: init.result.serverInfo.name, tools: listed.result.tools.map((t) => t.name), called: called.result, refused: refused.result });
      client.close();
    }
    send({ method: 'session/update', params: { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'remote ' } } } });
    send({ method: 'session/update', params: { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;

function records(root: string): any[] {
  const file = path.join(root, '.stub-records.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
}

offlineNpmRegistry();

describe('remote OpenCode (ACP in a cloud sandbox)', () => {
  let dir: string;
  const worlds: World[] = [];
  const saved = { ...process.env };

  afterEach(async () => {
    for (const world of worlds.splice(0)) await world.destroy();
    // Restore in place: replacing process.env detaches it from vi.stubEnv.
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-acp-'));
    const pkg = path.join(dir, `opencode-stub-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'opencode-stub', version: '0.0.0', bin: { opencode: 'bin/opencode.js' } }));
    fs.writeFileSync(path.join(pkg, 'bin', 'opencode.js'), STUB_AGENT, { mode: 0o755 });
    process.env.KARMAX_REMOTE_OPENCODE_PACKAGE = pkg;
    process.env.KARMAX_HOME = path.join(dir, 'karmax-home');
  }

  function sandbox(name: string) {
    const root = path.join(dir, name);
    fs.mkdirSync(root, { recursive: true });
    const world = sandboxWorld(root);
    worlds.push(world);
    return world;
  }

  async function turn(world: World, opts: { session?: string; fork?: boolean; text?: string; systemPrompt?: string;
    secretEnv?: Record<string, string>; reviews?: any[]; activities?: any[]; provider?: 'opencode' | 'kimi';
    model?: string; resolvedAuth?: Record<string, unknown> } = {}) {
    const output: string[] = [];
    let session: string | undefined;
    const result = await new AcpAdapter(opts.provider ?? 'opencode').runTurn({
      profile: { id: 'p', name: 'Agent', provider: opts.provider ?? 'opencode', model: opts.model ?? 'anthropic/claude-haiku-4-5', role: 'do' },
      world,
      messages: [{ id: 'm1', role: 'user', text: opts.text ?? 'make it work', ts: 0 }],
      systemPrompt: opts.systemPrompt ?? 'Work carefully.',
      role: 'do',
      resolvedAuth: opts.resolvedAuth ?? { apiKey: 'sk-ant-test-key' },
      extraEnv: { KARMAX_TOKEN: 'scoped-token' },
      ...(opts.secretEnv ? { secretEnv: opts.secretEnv } : {}),
      agentMcp: [{ name: 'chrome-devtools', command: '/sandbox/node', args: ['/sandbox/chrome-cdp-launcher.mjs'], env: { KARMAX_CDP_PORT: '9222' } }],
      ...(opts.session ? { session: opts.session } : {}),
      ...(opts.fork ? { fork: true } : {}),
    } as any, {
      emit(text: string) { output.push(text); },
      emitActivity(activity: any) { opts.activities?.push(activity); },
      onSession(id: string) { session = id; },
      createReviewInfo(info: any) { opts.reviews?.push(info); },
    } as any);
    return { result, output, session: session! };
  }

  it('runs a SuperGrok login: renewed on the host before the turn, the sandbox given only the access token', async () => {
    setup();
    const world = sandbox('supergrok');
    const login = path.join(dir, 'config-homes', 'opencode-grok');
    fs.mkdirSync(path.join(login, 'data', 'opencode'), { recursive: true });
    const hostAuth = () => JSON.parse(fs.readFileSync(path.join(login, 'data', 'opencode', 'auth.json'), 'utf8'));
    fs.writeFileSync(path.join(login, 'data', 'opencode', 'auth.json'),
      JSON.stringify({ xai: { type: 'oauth', refresh: 'r0', access: 'a0', expires: Date.now() + 60_000 } }));
    let lifetime = 3600;
    const renewals: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      expect(url).toBe('https://auth.x.ai/oauth2/token');
      const refresh = new URLSearchParams(String(init.body)).get('refresh_token')!;
      renewals.push(refresh);
      return new Response(JSON.stringify({ access_token: `a${renewals.length}`, refresh_token: `r${renewals.length}`, expires_in: lifetime }));
    });
    try {
      const activities: any[] = [];
      const { result } = await turn(world, { model: 'xai/grok-4.7', resolvedAuth: { configHome: login }, activities });
      expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
      expect(renewals).toEqual(['r0']);
      expect(activities.map((a) => `${a.id}:${a.phase}`)).toEqual(expect.arrayContaining(['opencode-credential-preflight:completed']));
      // The host keeps the rotated refresh token; the sandbox never sees one.
      expect(hostAuth().xai).toMatchObject({ access: 'a1', refresh: 'r1' });
      expect(records(world.handle.root).find((r) => r.auth).auth.xai)
        .toEqual({ type: 'oauth', access: 'a1', refresh: OPENCODE_REMOTE_REFRESH_SENTINEL, expires: hostAuth().xai.expires });

      // A token that lapses during the turn is no sign-in failure: the turn is
      // retried (ProviderOutage), and the retry's preflight renews it.
      lifetime = 1;
      fs.writeFileSync(path.join(login, 'data', 'opencode', 'auth.json'),
        JSON.stringify({ xai: { ...hostAuth().xai, expires: Date.now() - 1 } }));
      const lapsed = await turn(world, { model: 'xai/grok-4.7', resolvedAuth: { configHome: login }, text: 'STUB_LAPSE' }).catch((error) => error);
      expect(lapsed).toBeInstanceOf(ProviderOutage);
      expect(lapsed.message).toMatch(/sign-in lapsed during the turn/);
      expect(renewals).toEqual(['r0', 'r1']);
    } finally { vi.unstubAllGlobals(); }
  });

  it('runs a ChatGPT login signed in through OpenCode: renewed on the host as OpenCode would, the sandbox given only the access token', async () => {
    setup();
    const world = sandbox('chatgpt');
    const login = path.join(dir, 'config-homes', 'opencode-chatgpt');
    fs.mkdirSync(path.join(login, 'data', 'opencode'), { recursive: true });
    const hostAuth = () => JSON.parse(fs.readFileSync(path.join(login, 'data', 'opencode', 'auth.json'), 'utf8'));
    fs.writeFileSync(path.join(login, 'data', 'opencode', 'auth.json'),
      JSON.stringify({ openai: { type: 'oauth', refresh: 'rt-0', access: 'at-0', expires: Date.now() + 60_000, accountId: 'acct-1' } }));
    const idToken = `x.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } })).toString('base64url')}.y`;
    const requests: Array<{ url: string; body: URLSearchParams; headers: Headers }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url, body: new URLSearchParams(String(init.body)), headers: new Headers(init.headers) });
      return new Response(JSON.stringify({ access_token: `at-${requests.length}`, refresh_token: `rt-${requests.length}`, id_token: idToken, expires_in: 864000 }));
    });
    try {
      const { result } = await turn(world, { model: 'openai/gpt-5.5', resolvedAuth: { configHome: login } });
      expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
      // OpenCode's own grant and client (the one the token was issued to), and
      // no client headers of anyone's: tavya names itself nowhere as OpenCode or Codex.
      expect(requests.map((request) => request.url)).toEqual(['https://auth.openai.com/oauth/token']);
      expect(Object.fromEntries(requests[0]!.body)).toEqual({ grant_type: 'refresh_token', refresh_token: 'rt-0', client_id: 'app_EMoamEEZ73f0CkXaXp7hrann' });
      expect(requests[0]!.headers.get('originator')).toBeNull();
      expect(requests[0]!.headers.get('user-agent')).toBeNull();
      // The host keeps the rotated refresh token and the account; the sandbox never sees the refresh token.
      expect(hostAuth().openai).toMatchObject({ access: 'at-1', refresh: 'rt-1', accountId: 'acct-1' });
      expect(records(world.handle.root).find((r) => r.auth).auth.openai)
        .toEqual({ type: 'oauth', access: 'at-1', refresh: OPENCODE_REMOTE_REFRESH_SENTINEL, expires: hostAuth().openai.expires, accountId: 'acct-1' });
    } finally { vi.unstubAllGlobals(); }
  });

  it('runs an Alibaba Coding Plan key on OpenCode’s own Coding Plan provider', async () => {
    setup();
    const world = sandbox('qwen');
    const { result } = await turn(world, { model: 'alibaba-coding-plan/qwen3-coder-next', resolvedAuth: { apiKey: 'sk-sp-test-plan-key' } });
    expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    const init = records(world.handle.root).find((r) => r.initialize);
    expect(init.env.CODING_PLAN_KEY).toBe('sk-sp-test-plan-key');
    expect(init.model).toBe('alibaba-coding-plan/qwen3-coder-next');
    expect(init.provider).toEqual({ 'alibaba-coding-plan': { options: { apiKey: '{env:ALIBABA_CODING_PLAN_API_KEY}',
      headerTimeout: 300_000, chunkTimeout: 300_000 } } });
  });

  it('runs a turn in the sandbox: relay, a control tool round trip, a 128 KiB+ prompt, and the session kept on the host', async () => {
    setup();
    const world = sandbox('first');
    const reviews: any[] = [];
    const systemPrompt = 'Role instructions for a remote OpenCode agent.\n'.repeat(4000);
    const text = 'Task context that is longer than any one PTY frame.\n'.repeat(3000);
    expect(Buffer.byteLength(systemPrompt)).toBeGreaterThan(128 * 1024);
    expect(Buffer.byteLength(text)).toBeGreaterThan(128 * 1024);
    const { result, session } = await turn(world, { systemPrompt, text, reviews, secretEnv: { DATABASE_URL: 'postgres://work-only' } });

    expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    expect(result.output).toBe('remote done');
    const seen = records(world.handle.root);
    const init = seen.find((r) => r.initialize);
    // The agent's own tools run in the sandbox; nothing is executed on the host.
    expect(init.initialize).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(init.env.XDG_DATA_HOME).toBe(`${world.handle.root}/.karmax-injection/agent/opencode/api/data`);
    expect(init.env.KARMAX_TOKEN).toBe('scoped-token');
    expect(init.env.MODEL_KEY).toBe('sk-ant-test-key');
    // Work secrets reach commands through the plugin only, never the harness.
    expect(init.env.DATABASE_URL).toBeUndefined();
    expect(seen.find((r) => r.shellEnv)?.shellEnv).toEqual({ DATABASE_URL: 'postgres://work-only' });
    // Web search on, and tavya's attachment check loaded from the sandbox's own copy.
    const loaded = seen.find((r) => r.plugins);
    expect(loaded.enableExa).toBe('1');
    const check = loaded.plugins.find((url: string) => url.endsWith('/opencode-attachments.mjs'));
    expect(check).toBe(`file://${world.handle.root}/.karmax-injection/agent/acp/opencode-attachments.mjs`);
    // …and its stall guard (task #1243), leaving its record with the turn's private files.
    expect(loaded.plugins).toContain(`file://${world.handle.root}/.karmax-injection/agent/acp/opencode-stall-guard.mjs`);
    expect(init.env.KARMAX_OPENCODE_STALL_FILE).toMatch(new RegExp(`^${world.handle.root}/.*/karmax-turn/[0-9a-f-]+/model-stall\\.json$`));
    // …with nothing for OpenCode to npm-install first, which a turn with a
    // plugin would wait for (CI #3411).
    expect(seen.find((r) => 'pluginInstalled' in r)).toEqual({
      configDir: `${world.handle.root}/.karmax-injection/agent/opencode/api/config/opencode`, pluginInstalled: true });
    // A >128 KiB system prompt travels as a file, a >128 KiB prompt in one line.
    expect(seen.find((r) => 'systemPrompt' in r)).toEqual({ systemPrompt: systemPrompt.length, inline: false });
    expect(seen.find((r) => r.prompt)?.prompt).toBeGreaterThan(128 * 1024);
    // MCP servers: the turn's controls and the declared browser, no host paths.
    const servers = seen.find((r) => r.new).servers;
    expect(servers.map((s: any) => s.name)).toEqual(['karmax_control', 'chrome-devtools']);
    expect(servers[0].command).toBe(`${world.handle.root}/.karmax-injection/agent/tools/node-${PINNED_REMOTE_NODE_VERSION}/bin/node`);
    expect(servers[0].args).toEqual([`${world.handle.root}/.karmax-injection/agent/acp/control-mcp.mjs`]);
    // The control tool ran in THIS activity, with the platform tools beside it.
    const mcp = seen.find((r) => r.mcp);
    expect(mcp.mcp).toBe('karmax_control');
    expect(mcp.tools).toEqual(expect.arrayContaining(['create_review_info', 'signal_completion', 'resolve_decision', 'platform_request', 'list_tasks']));
    expect(mcp.called.isError).toBeFalsy();
    expect(reviews).toEqual([expect.objectContaining({ summary: 'Remote review summary' })]);
    expect(mcp.refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('unauthorized') }] });
    // The session is kept on the host and the sandbox knows it holds that copy.
    const stored = readSessionCopy('opencode', session)!;
    expect(validAcpExport(stored, session)).toBe(true);
    expect(JSON.parse(stored.toString()).messages).toHaveLength(2);
    const digest = path.join(world.handle.root, '.karmax-injection/agent/opencode/api/karmax-sessions', `${session}.sha256`);
    expect(fs.readFileSync(digest, 'utf8')).toBe(crypto.createHash('sha256').update(stored).digest('hex'));
    // Nothing of the turn is left behind but the session and the agent home.
    expect(fs.readdirSync(path.join(world.handle.root, '.karmax-injection/agent/opencode/api/karmax-turn'))).toEqual([]);
    expect(fs.readdirSync(path.join(world.handle.root, '.karmax-injection/work-env'))).toEqual([]);
  }, 60_000);

  it('keeps a large session (pramana#231) by streaming it: saved, resumed and restored without the host ever parsing it', async () => {
    setup();
    const first = sandbox('large');
    const { session } = await turn(first, { text: 'STUB_BIG:96' });
    const stored = readSessionCopy('opencode', session)!;
    expect(stored.length).toBeGreaterThan(96 * 1024 * 1024);
    expect(validAcpExport(stored, session)).toBe(true);
    // The sandbox claims the copy the host holds; its export file is gone.
    const digest = path.join(first.handle.root, '.karmax-injection/agent/opencode/api/karmax-sessions', `${session}.sha256`);
    expect(fs.readFileSync(digest, 'utf8')).toBe(crypto.createHash('sha256').update(stored).digest('hex'));
    expect(fs.readdirSync(path.join(first.handle.root, '.karmax-injection/agent/opencode/api/karmax-export'))).toEqual([]);

    // Turn start and end in the same sandbox, then a restore into one that
    // lost it: nothing in this process parses anything of the session's size.
    const parse = vi.spyOn(JSON, 'parse');
    try {
      await turn(first, { session, text: 'and again' });
      expect(records(first.handle.root).filter((r) => r.imported)).toEqual([]);
      const restored = sandbox('restored-large');
      await turn(restored, { session, text: 'after a restore' });
      expect(records(restored.handle.root)).toEqual(expect.arrayContaining([expect.objectContaining({ imported: session, messages: 5 })]));
      // A fork from its latest point, into another world: imported by streaming, forked there.
      const other = sandbox('fork-large');
      const forked = await turn(other, { session, fork: true, text: 'a forked agent' });
      expect(forked.session).not.toBe(session);
      expect(records(other.handle.root).find((r) => r.forked)).toMatchObject({ from: session, messages: 7 });
    } finally { parse.mockRestore(); }
    expect((parse.mock.calls as unknown[][]).filter(([text]) => String(text).length > 1024 * 1024)).toEqual([]);
    expect(JSON.parse(readSessionCopy('opencode', session)!.toString()).messages).toHaveLength(7);
  }, 240_000);

  it('over the limit, keeps the turn and the last copy, and says the session stays on the computer', async () => {
    setup();
    const world = sandbox('over');
    const { session } = await turn(world);
    const before = readSessionCopy('opencode', session)!;
    process.env.KARMAX_SESSION_LIMIT_BYTES = String(1024 * 1024);
    const activities: any[] = [];
    const { result } = await turn(world, { session, text: 'STUB_BIG:2', activities });
    expect(result.termination).toEqual({ kind: 'success', status: 'end_turn' });
    expect(readSessionCopy('opencode', session)).toEqual(before);
    const notice = activities.find((a) => a.id === 'acp-session-export');
    expect(notice).toMatchObject({ kind: 'status', phase: 'completed', compact: true, suggest: 'long-running',
      title: 'Agent\u2019s session not backed up: 2 MB, over 1 MB' });
    expect(notice.detail).toMatch(/^The agent\u2019s session \(what it remembers of this task\) is on the computer it works on, and its next turns continue it there\. If that computer were lost .* the agent would resume from its backup of \d{4}-\d\d-\d\d \d\d:\d\d UTC and forget what came after\. Long-running keeps it small: the agent works from its working memory/);
    // Nothing of the refused export is left in the sandbox.
    expect(fs.readdirSync(path.join(world.handle.root, '.karmax-injection/agent/opencode/api/karmax-export'))).toEqual([]);
  }, 120_000);

  it('resumes the same session in a sandbox that lost it, and forks it into another world', async () => {
    setup();
    const first = sandbox('first');
    const { session } = await turn(first);
    // Same sandbox: it holds the session, so nothing is imported.
    await turn(first, { session, text: 'and again' });
    expect(records(first.handle.root).filter((r) => r.imported)).toEqual([]);
    expect(records(first.handle.root).find((r) => r.resumed)).toMatchObject({ resumed: session, messages: 2 });

    // A restored world has none of `.karmax-injection`: the host's copy is imported.
    const restored = sandbox('restored');
    const resumed = await turn(restored, { session, text: 'after a restore' });
    expect(resumed.session).toBe(session);
    expect(records(restored.handle.root)).toEqual(expect.arrayContaining([
      expect.objectContaining({ imported: session, messages: 4 }),
      expect.objectContaining({ resumed: session, messages: 4 }),
    ]));
    expect(JSON.parse(readSessionCopy('opencode', session)!.toString()).messages).toHaveLength(6);

    const other = sandbox('fork');
    const forked = await turn(other, { session, fork: true, text: 'a forked agent' });
    expect(forked.session).not.toBe(session);
    expect(records(other.handle.root).find((r) => r.forked)).toMatchObject({ from: session, messages: 6 });
    expect(!!readSessionCopy('opencode', forked.session)).toBe(true);
  }, 90_000);

  it('continues in a new session with the whole conversation when no copy of the session exists', async () => {
    setup();
    const world = sandbox('lost');
    const activities: any[] = [];
    const { session, result } = await turn(world, { session: 'ses_neverstored', text: 'the original request', activities });
    expect(result.termination.kind).toBe('success');
    expect(session).not.toBe('ses_neverstored');
    expect(activities).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'acp-session-recovery' })]));
    expect(records(world.handle.root).find((r) => r.prompt).head).toContain('the original request');
  }, 60_000);

  it('prepares the sandbox once, beside prompt preparation, and fetches the pinned CLI there', async () => {
    setup();
    const world = sandbox('prewarm');
    prewarmRemoteAgentHome(world, 'opencode', undefined, undefined);
    await turn(world);
    expect(world.bootstraps).toHaveLength(1);
    expect(world.bootstraps[0]).toContain(`npx --yes --no-audit --no-fund --package='${process.env.KARMAX_REMOTE_OPENCODE_PACKAGE}' -c true`);
    expect(world.bootstraps[0]).toContain(`'${world.handle.root}/.karmax-injection/agent/opencode/api'`);
  }, 60_000);

  it('leaves a provider limit reported from the sandbox for the host to confirm', async () => {
    setup();
    const failure = await turn(sandbox('quota'), { text: 'STUB_QUOTA' }).catch((error) => error);
    expect(failure).toBeInstanceOf(SandboxProviderFailure);
    expect(failure.failure).toBeInstanceOf(ProviderStreamError);
    expect(failure.message).toContain('workspace API usage limits');
  }, 60_000);

  // CI #2262–#2264 (2026-10-22): the npm registry's audit endpoint stopped
  // answering, and npx waited on it before handing over the CLI, so every
  // remote turn hung at "cli-resolve". Installing a pinned CLI needs no audit.
  it('starts the agent while the registry never answers an audit request', async () => {
    setup();
    const audits: string[] = [];
    const registry = http.createServer((request, response) => {
      if (request.url?.includes('/security/')) { audits.push(request.url); return; } // never answers
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => registry.listen(0, '127.0.0.1', resolve));
    process.env.npm_config_registry = `http://127.0.0.1:${(registry.address() as any).port}/`;
    try {
      const { output } = await turn(sandbox('audit-down'));
      expect(output.join('')).toContain('remote done');
      expect(audits).toEqual([]);
    } finally {
      registry.closeAllConnections();
      registry.close();
    }
  }, 30_000);

  it('refuses ACP harnesses without a remote implementation instead of running them on the host', async () => {
    setup();
    await expect(turn(sandbox('grok'), { provider: 'grok' as any })).rejects.toThrow(/cannot run in a remote \(cloud sandbox\) world/);
  });
});

describe('remote OpenCode pieces', () => {
  it('pins the OpenCode package and keeps the sandbox environment to the allowlist', () => {
    expect(OPENCODE_PACKAGE).toBe(`opencode-ai@${OPENCODE_VERSION}`);
    expect(remoteAgentCommand('opencode', 'opencode', ['acp'])).toEqual({ command: 'npx', args: ['--yes', OPENCODE_PACKAGE, 'acp'] });
    expect(remoteAgentCommand('kimi', 'kimi', ['acp'])).toEqual({ command: 'npx', args: ['--yes', KIMI_CODE_PACKAGE, 'acp'] });
    // Antigravity is not on npm: the launcher installs Google's build (antigravityInstall).
    expect(remoteAgentCommand('antigravity', 'antigravity', ['acp'])).toEqual({ command: 'release', args: ['--release', `antigravity@${ANTIGRAVITY_VERSION}`, 'acp'] });
    expect(() => remoteAgentCommand('grok', 'grok', ['agent'])).toThrow(/no remote/);
    const env = remoteAgentEnv('opencode', '/w/.karmax-injection/agent/opencode/api', {
      KARMAX_TOKEN: 't', OPENCODE_CONFIG_CONTENT: '{}', OPENCODE_DISABLE_AUTOUPDATE: '1', ANTHROPIC_API_KEY: 'k',
      OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: '64000', OPENCODE_ENABLE_EXA: '1', KARMAX_VAULT_KEY: 'never', XDG_DATA_HOME: '/host/data', DATABASE_URL: 'work-only',
    }, ['ANTHROPIC_API_KEY']);
    expect(env).toEqual({
      XDG_DATA_HOME: '/w/.karmax-injection/agent/opencode/api/data',
      XDG_CONFIG_HOME: '/w/.karmax-injection/agent/opencode/api/config',
      OPENCODE_CONFIG_DIR: '/w/.karmax-injection/agent/opencode/api/config/opencode',
      KARMAX_TOKEN: 't', OPENCODE_CONFIG_CONTENT: '{}', OPENCODE_DISABLE_AUTOUPDATE: '1', ANTHROPIC_API_KEY: 'k',
      OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: '64000', OPENCODE_ENABLE_EXA: '1',
    });
  });

  it('projects an OpenCode login without its rotating refresh tokens', () => {
    expect(isControlPlaneAuth('opencode', 'data/opencode/auth.json')).toBe(true);
    const projected = JSON.parse(remoteAuthProjection('opencode', 'data/opencode/auth.json', Buffer.from(JSON.stringify({
      anthropic: { type: 'oauth', refresh: 'host-only-refresh', access: 'access-token', expires: 1 },
      openrouter: { type: 'api', key: 'sk-or' },
    }))).toString());
    expect(projected).toEqual({
      anthropic: { type: 'oauth', refresh: OPENCODE_REMOTE_REFRESH_SENTINEL, access: 'access-token', expires: 1 },
      openrouter: { type: 'api', key: 'sk-or' },
    });
  });

  it('gives a sandbox GitHub Copilot\'s sign-in whole: its `refresh` is the bearer token OpenCode calls Copilot with', () => {
    const copilot = { type: 'oauth', refresh: 'gho_github-token', access: 'gho_github-token', expires: 0 };
    const projected = JSON.parse(remoteAuthProjection('opencode', 'data/opencode/auth.json', Buffer.from(JSON.stringify({
      'github-copilot': copilot,
      xai: { type: 'oauth', refresh: 'xai-refresh', access: 'xai-access', expires: 2 },
    }))).toString());
    expect(projected['github-copilot']).toEqual(copilot);
    expect(projected.xai).toEqual({ type: 'oauth', refresh: OPENCODE_REMOTE_REFRESH_SENTINEL, access: 'xai-access', expires: 2 });
  });

  it('demultiplexes control frames from ACP lines however the PTY splits them, and writes frames between lines', async () => {
    const ptyOut = new PassThrough();
    const ptyIn = new PassThrough();
    const frames: ControlFrame[] = [];
    const channel = multiplexAcpChannel({ stdin: ptyIn, stdout: ptyOut }, (frame) => frames.push(frame));
    const acp: string[] = [];
    channel.stdout.on('data', (chunk) => acp.push(chunk.toString()));
    const stream = `{"jsonrpc":"2.0","id":1}\n\x1eKXC {"c":3,"m":"{\\"op\\":\\"list\\"}"}\n{"jsonrpc":"2.0","method":"x","params":{"t":"\\u001e"}}\n`;
    for (let i = 0; i < stream.length; i += 7) ptyOut.write(stream.slice(i, i + 7));
    await new Promise((resolve) => setImmediate(resolve));
    expect(frames).toEqual([{ c: 3, m: '{"op":"list"}' }]);
    expect(acp.join('')).toBe('{"jsonrpc":"2.0","id":1}\n{"jsonrpc":"2.0","method":"x","params":{"t":"\\u001e"}}\n');

    const written: string[] = [];
    ptyIn.on('data', (chunk) => written.push(chunk.toString()));
    channel.stdin.write('{"jsonrpc":"2.0",');
    channel.sendControl({ c: 3, m: '{"ok":true}' });
    channel.stdin.write('"id":2}\n');
    await new Promise((resolve) => setImmediate(resolve));
    expect(written.join('')).toBe('\x1eKXC {"c":3,"m":"{\\"ok\\":true}"}\n{"jsonrpc":"2.0","id":2}\n');
  });

  it('answers sandbox frames only with the turn token, and nothing after the turn', async () => {
    const calls: any[] = [];
    const bridge = remoteControlBridge({ signal_completion: async (args: any) => { calls.push(args); return 'ok'; } } as any)!;
    const sent: ControlFrame[] = [];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    bridge.serve({ c: 1, m: JSON.stringify({ id: 1, token: 'wrong', op: 'list' }) }, (frame) => sent.push(frame));
    await settle();
    expect(sent).toEqual([{ c: 1, m: expect.stringContaining('unauthorized') }, { c: 1, close: true }]);
    bridge.serve({ c: 1, m: JSON.stringify({ id: 2, token: bridge.token, op: 'list' }) }, (frame) => sent.push(frame));
    bridge.serve({ c: 2, m: JSON.stringify({ id: 3, token: bridge.token, op: 'call', name: 'signal_completion', args: { summary: 's' } }) }, (frame) => sent.push(frame));
    await settle();
    expect(sent.slice(2)).toEqual([{ c: 2, m: JSON.stringify({ id: 3, ok: true, text: 'ok' }) }]);
    expect(calls).toEqual([{ summary: 's' }]);
    bridge.close();
    bridge.serve({ c: 2, m: JSON.stringify({ id: 4, token: bridge.token, op: 'call', name: 'signal_completion', args: {} }) }, (frame) => sent.push(frame));
    await settle();
    expect(calls).toHaveLength(1);
  });
});
