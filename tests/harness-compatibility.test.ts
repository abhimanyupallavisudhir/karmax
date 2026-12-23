/** Real shipped Claude SDK + CLI against a local Messages fixture: no paid calls. */
import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { CLAUDE_EXTRA_ARGS, CLAUDE_MCP_DELIVERY, CLAUDE_SETTINGS_DELIVERY, controlMcpServer } from '../src/agent/claude.js';
import { claudeWorkEnvironment } from '../src/agent/work-environment.js';
import { ClaudeStreamUsage } from '../src/agent/claude-stream-usage.js';
import { PLATFORM_TOOL_SCHEMAS } from '../src/agent/tools.js';

it('Claude 2.1.356 preserves SDK tools, explicit effort, resume and fork', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-sdk-compat-'));
  const requests: any[] = [];
  const calls: string[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!req.url?.startsWith('/v1/messages')) { res.writeHead(200); res.end('{}'); return; }
    const body = JSON.parse(raw);
    if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: 10 })); return; }
    requests.push(body);
    const callTool = requests.length === 1;
    const block = callTool
      ? { type: 'tool_use', id: 'tool_fixture', name: 'mcp__compat__echo', input: { text: 'compat-marker' } }
      : { type: 'text', text: 'compat-complete' };
    const message = { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body.model,
      content: [block], stop_reason: callTool ? 'tool_use' : 'end_turn', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 } };
    if (!body.stream) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(message)); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: callTool ? { ...block, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: callTool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const run = async (resume?: string, forkSession = false) => {
      const mcp = createSdkMcpServer({ name: 'compat', tools: [tool('echo', 'Echo a test marker', { text: z.string() }, async ({ text }) => {
        calls.push(text); return { content: [{ type: 'text' as const, text }] };
      })] });
      const messages: any[] = [];
      const session = query({ prompt: 'compat-marker', options: {
        cwd: home, model: 'claude-opus-5-5', effort: 'high', resume, forkSession,
        tools: [], mcpServers: { compat: mcp }, strictMcpConfig: true,
        canUseTool: async (_name, input) => ({ behavior: 'allow', updatedInput: input }),
        abortController: controller, settingSources: [],
        env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home,
          ANTHROPIC_API_KEY: 'local-fixture-only', ANTHROPIC_BASE_URL: base,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      } });
      try { for await (const message of session) messages.push(message); }
      finally { session.close(); }
      expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success', is_error: false });
      return messages.at(-1).session_id as string;
    };
    const original = await run();
    expect(calls).toEqual(['compat-marker']);
    expect(await run(original)).toBe(original);
    expect(await run(original, true)).not.toBe(original);
    expect(requests).toHaveLength(4);
    for (const body of requests) {
      expect(body.model).toBe('claude-opus-5-5');
      expect(body.output_config?.effort).toBe('high');
    }
    expect(JSON.stringify(requests.at(-1).messages)).toContain('tool_fixture');
    expect(JSON.stringify(requests.at(-1).messages)).toContain('compat-complete');
  } finally {
    clearTimeout(timer); controller.abort(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

// Task #348: a Temporal retry kills the harness while a `run_in_background` shell runs,
// then resumes the session. Claude Code settles that orphan first and emits an empty
// `result` before it handles the resumed prompt, so only `session_state_changed: idle`
// ends the turn (src/agent/claude.ts). SDK 0.3.280 also dropped SDK MCP servers on this
// path, leaving every `karmax_control` tool "no longer available".
it('Claude keeps SDK tools when resuming a session orphaned with a background shell', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-sdk-orphan-'));
  const calls: string[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!req.url?.startsWith('/v1/messages')) { res.writeHead(200); res.end('{}'); return; }
    if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: 10 })); return; }
    const body = JSON.parse(raw);
    const text = JSON.stringify(body.messages.filter((m: any) => m.role === 'user').at(-1));
    const bash = (command: string, background: boolean) => ({ type: 'tool_use', id: `tool_${command.replace(/\W/g, '')}`,
      name: 'Bash', input: { command, description: command, ...(background ? { run_in_background: true } : {}) } });
    const block = text.includes('orphan-start') ? bash('sleep 600', true)
      : text.includes('toolsleep600') ? bash('sleep 60', false)
        : text.includes('resume-marker') ? { type: 'tool_use', id: 'tool_echo', name: 'mcp__compat__echo', input: { text: 'resumed-call' } }
          : { type: 'text', text: 'done' };
    const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'message_start', message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: body.model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } },
      { type: 'content_block_start', index: 0, content_block: block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: block.type === 'tool_use'
        ? { type: 'input_json_delta', partial_json: JSON.stringify((block as any).input) }
        : { type: 'text_delta', text: (block as any).text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const options = (abortController: AbortController, resume?: string) => ({
    cwd: home, model: 'claude-opus-5-5', resume, tools: ['Bash'], strictMcpConfig: true, settingSources: [],
    extraArgs: CLAUDE_EXTRA_ARGS,
    mcpServers: { compat: createSdkMcpServer({ name: 'compat', tools: [tool('echo', 'Echo a test marker', { text: z.string() }, async ({ text }) => {
      calls.push(text); return { content: [{ type: 'text' as const, text }] };
    })] }) },
    canUseTool: async (_name: string, input: any) => ({ behavior: 'allow' as const, updatedInput: input }),
    abortController,
    env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home,
      ANTHROPIC_API_KEY: 'local-fixture-only', ANTHROPIC_BASE_URL: base,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
  });
  try {
    // The first harness dies mid-command with its background shell still running.
    const killed = new AbortController();
    let session = '';
    const first = query({ prompt: 'orphan-start', options: options(killed) as any });
    await expect((async () => {
      for await (const m of first as AsyncIterable<any>) {
        session ||= m.session_id ?? '';
        if (m.type === 'assistant' && JSON.stringify(m).includes('sleep 60')) setTimeout(() => killed.abort(), 1000);
      }
    })()).rejects.toThrow();
    expect(session).toBeTruthy();

    // The resumed harness: keep input open, as the adapter does, until it reports idle
    // having answered our prompt (the orphan-settling pass may report idle before that).
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    async function* prompt() {
      yield { type: 'user', message: { role: 'user', content: 'resume-marker' }, parent_tool_use_id: null, uuid: promptId };
      await held;
    }
    const events: string[] = [];
    const promptId = crypto.randomUUID();
    let answered = false;
    let inventory: any[] = []; // the orphan-settling pass may report its own, earlier init
    const resumed = query({ prompt: prompt() as any, options: options(new AbortController(), session) as any });
    const timer = setTimeout(release, 45_000);
    try {
      for await (const m of resumed as AsyncIterable<any>) {
        if (m.type === 'system' && m.subtype === 'init') inventory = m.mcp_servers;
        if (m.type === 'assistant' && m.user_message_uuids?.includes(promptId)) answered = true;
        if (m.type === 'user' && m.isReplay && m.uuid === promptId) events.push('replay');
        if (m.type === 'result') events.push(answered ? 'result' : 'early-result');
        if (m.type === 'system' && m.subtype === 'session_state_changed' && m.state === 'idle') events.push('idle');
        if (m.type === 'system' && m.subtype === 'session_state_changed' && m.state === 'idle' && answered) release();
      }
    } finally { clearTimeout(timer); resumed.close(); }
    expect(inventory).toContainEqual(expect.objectContaining({ name: 'compat', status: 'connected' }));
    expect(calls).toEqual(['resumed-call']);
    // The resumed prompt's replay (the adapter's read receipt) comes only once the
    // orphan-settling pass is over, never with its early result or idle.
    expect(events.filter((e) => e !== 'idle')).toEqual(['early-result', 'replay', 'result']);
    expect(events.at(-1)).toBe('idle');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 90_000);

const lastUser = (body: any) => JSON.stringify(body.messages.filter((m: any) => m.role === 'user').at(-1));

/** A local Messages fixture whose model answers `reply(request)` as one streamed block. */
async function messagesFixture(reply: (body: any) => any,
  usage: (n: number) => Record<string, number> = () => ({ input_tokens: 10, output_tokens: 5 })) {
  const requests: any[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!req.url?.startsWith('/v1/messages')) { res.writeHead(200); res.end('{}'); return; }
    if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: 10 })); return; }
    const body = JSON.parse(raw);
    requests.push(body);
    const block = reply(body);
    const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
    const spent = usage(requests.length);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      // As the API streams: input and cache counts at the start, the output count at the end.
      { type: 'message_start', message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body.model,
        content: [], stop_reason: null, stop_sequence: null, usage: { ...spent, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: block.type === 'tool_use'
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: spent.output_tokens } },
      { type: 'message_stop' },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-sdk-fixture-'));
  const env = { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home,
    ANTHROPIC_API_KEY: 'local-fixture-only', ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as any).port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' };
  return { requests, home, env, async close() {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  } };
}

// funding-analysis#2: what a turn spent is counted from the CLI's frames, so a turn
// the usage limit ends is metered too. The main loop streams its final output count
// (`message_delta`); a sub-agent's frames carry only its exact input and cache counts.
it('Claude 2.1.356 frames meter every request of a turn, sub-agents included', async () => {
  const spent = (n: number) => ({ input_tokens: 1000 * n + 1, output_tokens: 50 + n,
    cache_read_input_tokens: 100 * n + 2, cache_creation_input_tokens: 10 * n + 3 });
  const fixture = await messagesFixture((body) => {
    const first = JSON.stringify(body.messages[0]);
    if (!first.includes('meter-marker')) return { type: 'text', text: 'sub-agent-done' };
    return JSON.stringify(body.messages).includes('sub-agent-done') ? { type: 'text', text: 'main-done' }
      : { type: 'tool_use', id: 'tool_agent', name: 'Agent',
        input: { description: 'delegate', prompt: 'answer briefly', subagent_type: 'general-purpose' } };
  }, spent);
  const meter = new ClaudeStreamUsage();
  const session = query({ prompt: 'meter-marker', options: {
    cwd: fixture.home, model: 'claude-opus-5-5', includePartialMessages: true, tools: ['Agent'], strictMcpConfig: true,
    settingSources: [], env: fixture.env,
    canUseTool: async (_name: string, input: any) => ({ behavior: 'allow' as const, updatedInput: input }),
  } as any });
  const sub: number[] = [];
  try {
    for await (const message of session as AsyncIterable<any>) {
      meter.observe(message);
      if (message.type === 'assistant' && message.parent_tool_use_id) sub.push(Number(message.message.id.slice(4)));
    }
  } finally { session.close(); await fixture.close(); }
  const n = fixture.requests.length;
  expect(n).toBeGreaterThanOrEqual(3);
  expect(sub.length).toBeGreaterThan(0);
  const all = Array.from({ length: n }, (_, i) => spent(i + 1));
  const sum = (key: string, rows = all) => rows.reduce((total, row: any) => total + row[key], 0);
  const usage = meter.total()!;
  expect(usage).toMatchObject({ inputTokens: sum('input_tokens'), cacheReadTokens: sum('cache_read_input_tokens'),
    cacheWriteTokens: sum('cache_creation_input_tokens') });
  const subs = new Set(sub);
  const main = all.filter((_, i) => !subs.has(i + 1));
  expect(usage.outputTokens).toBe(sum('output_tokens', main) + subs.size);
}, 60_000);

// Task #438: a message karmax sends while the agent works joins the running model
// turn. The CLI never names it in `user_message_uuids`; only the replay the adapter
// asks for (CLAUDE_EXTRA_ARGS) proves it was read. Without it every such turn ended
// the full settle grace (5 minutes) after the agent's last word.
it('Claude replays a message sent mid-turn with its uuid, the adapter\'s read receipt', async () => {
  const fixture = await messagesFixture((body) => {
    const last = lastUser(body);
    return last.includes('start-marker') ? { type: 'tool_use', id: 'tool_sleep', name: 'Bash', input: { command: 'sleep 4', description: 'wait' } }
      : { type: 'text', text: JSON.stringify(body.messages).includes('mid-turn-marker') ? 'saw-follow-up' : 'missed-follow-up' };
  });
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let push!: () => void;
  const sent = new Promise<void>((resolve) => { push = resolve; });
  async function* prompt() {
    yield { type: 'user', message: { role: 'user', content: 'start-marker' }, parent_tool_use_id: null, uuid: first };
    await sent;
    yield { type: 'user', message: { role: 'user', content: 'mid-turn-marker' }, parent_tool_use_id: null, uuid: second };
    await held;
  }
  const echoed: string[] = [], replayed: string[] = [];
  let text = '';
  const session = query({ prompt: prompt() as any, options: {
    cwd: fixture.home, model: 'claude-opus-5-5', tools: ['Bash'], strictMcpConfig: true, settingSources: [],
    extraArgs: CLAUDE_EXTRA_ARGS, env: fixture.env,
    canUseTool: async (_name: string, input: any) => ({ behavior: 'allow' as const, updatedInput: input }),
  } as any });
  const timer = setTimeout(() => { push(); release(); }, 45_000);
  try {
    for await (const m of session as AsyncIterable<any>) {
      // Send the follow-up once the tool is running (it sleeps for 4 s).
      if (m.type === 'assistant' && m.message?.content?.some((b: any) => b.type === 'tool_use')) setTimeout(push, 1000);
      if (m.type === 'assistant') {
        echoed.push(...(m.user_message_uuids ?? []));
        text += (m.message?.content ?? []).map((b: any) => b.text ?? '').join('');
      }
      if (m.type === 'user' && m.isReplay) replayed.push(m.uuid);
      if (m.type === 'system' && m.subtype === 'session_state_changed' && m.state === 'idle' && replayed.includes(second)) release();
    }
  } finally { clearTimeout(timer); session.close(); await fixture.close(); }
  expect(text).toContain('saw-follow-up'); // the model did read it…
  expect(echoed).not.toContain(second); // …the CLI never echoes it on an assistant frame…
  expect(replayed).toEqual([first, second]); // …but replays it, with our uuid.
}, 60_000);

// Task #438: the in-process control server connected with zero tools. The Agent SDK
// converts `tool()` zod shapes with the zod it bundles (4.4.3); karmax's own zod
// moved to 4.6.5 and its record schemas made that conversion throw, failing the
// whole tools/list. Serve the shared JSON Schemas verbatim and check the real CLI
// sees every tool and can call one taking a free-form object.
it('Claude sees every karmax_control tool and passes free-form objects through', async () => {
  const fixture = await messagesFixture((body) => lastUser(body).includes('tool_result')
    ? { type: 'text', text: 'done' }
    : { type: 'tool_use', id: 'tool_child', name: 'mcp__karmax_control__create_sub_task',
      input: { title: 'child', prompt: 'do it', params: { 'agent:do': { provider: 'codex' } } } });
  const calls: any[] = [];
  const handlers = Object.fromEntries(PLATFORM_TOOL_SCHEMAS.map((t) => [t.name, async (args: any) => { calls.push([t.name, args]); return 'ok'; }]));
  let tools: string[] = [];
  const session = query({ prompt: 'spawn-marker', options: {
    cwd: fixture.home, model: 'claude-opus-5-5', tools: [], strictMcpConfig: true, settingSources: [], env: fixture.env,
    mcpServers: { karmax_control: controlMcpServer(z, handlers, PLATFORM_TOOL_SCHEMAS) },
    canUseTool: async (_name: string, input: any) => ({ behavior: 'allow' as const, updatedInput: input }),
  } as any });
  try {
    for await (const m of session as AsyncIterable<any>) if (m.type === 'system' && m.subtype === 'init') tools = m.tools;
  } finally { session.close(); await fixture.close(); }
  expect(tools.filter((t) => t.startsWith('mcp__karmax_control__')).sort())
    .toEqual(PLATFORM_TOOL_SCHEMAS.map((t) => `mcp__karmax_control__${t.name}`).sort());
  expect(calls).toEqual([['create_sub_task', { title: 'child', prompt: 'do it', params: { 'agent:do': { provider: 'codex' } } }]]);
}, 60_000);

// SDK 0.3.326 deprecated putting MCP servers on Claude Code's command line, which a
// host that spawns Claude Code itself (as karmax does) gets by default: every
// server's env and headers were readable in `ps`. Delivered in the initialize
// request, a stdio server still starts with its env, and none of it is in argv.
it('Claude starts stdio MCP servers from the initialize request, their env off the command line', async () => {
  const secret = `mcp-env-${crypto.randomUUID()}`;
  const fixture = await messagesFixture((body) => lastUser(body).includes('tool_result')
    ? { type: 'text', text: 'done' }
    : { type: 'tool_use', id: 'tool_echo', name: 'mcp__fixture__echo', input: { text: 'delivery-marker' } });
  const argv: string[][] = [];
  let result = '';
  const session = query({ prompt: 'delivery-marker', options: {
    cwd: fixture.home, model: 'claude-opus-5-5', tools: [], strictMcpConfig: true, settingSources: [], env: fixture.env,
    mcpServersDelivery: CLAUDE_MCP_DELIVERY,
    mcpServers: { fixture: { command: process.execPath, args: [path.resolve('tests/fixtures/mcp-connection.mjs')],
      env: { FIXTURE_SECRET: secret } } },
    spawnClaudeCodeProcess: (o: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal: AbortSignal }) => {
      argv.push([o.command, ...o.args]);
      return spawn(o.command, o.args, { cwd: o.cwd, env: o.env, signal: o.signal, stdio: ['pipe', 'pipe', 'ignore'] });
    },
    canUseTool: async (_name: string, input: any) => ({ behavior: 'allow' as const, updatedInput: input }),
  } as any });
  try {
    for await (const m of session as AsyncIterable<any>) {
      if (m.type === 'user') for (const block of m.message?.content ?? [])
        if (block.type === 'tool_result') result += JSON.stringify(block.content);
    }
  } finally { session.close(); await fixture.close(); }
  expect(result).toContain(secret); // the server ran, with its env…
  expect(argv).toHaveLength(1);
  expect(argv[0]!.join(' ')).not.toContain(secret); // …which never reached the command line
  expect(argv[0]).not.toContain('--mcp-config');
}, 60_000);

// SDK 0.3.345 deprecated sending inline `settings` on Claude Code's command line
// (`--settings`), which a host that spawns Claude Code itself gets by default, and
// a later SDK switches the default. tavya's settings are its work-environment hook:
// delivered in the initialize request, the hook still runs before the first
// command, so Bash sees the project's secret, and neither the hook nor the
// secret is on the command line.
it('Claude runs the work-environment hook from settings delivered at initialize, off the command line', async () => {
  const secret = `work-env-${crypto.randomUUID()}`;
  const fixture = await messagesFixture((body) => lastUser(body).includes('tool_result')
    ? { type: 'text', text: 'done' }
    : { type: 'tool_use', id: 'tool_bash', name: 'Bash', input: { command: 'printf "seen:%s" "$PROJECT_SECRET"' } });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-work-env-'));
  const work = await claudeWorkEnvironment({ world: { handle: { root, kind: 'worktree' } },
    secretEnv: { PROJECT_SECRET: secret } } as any);
  const argv: string[][] = [];
  let result = '';
  const session = query({ prompt: 'work-env-marker', options: {
    cwd: root, model: 'claude-opus-5-5', tools: ['Bash'], strictMcpConfig: true, settingSources: [], env: fixture.env,
    settings: work.settings, settingsDelivery: CLAUDE_SETTINGS_DELIVERY,
    spawnClaudeCodeProcess: (o: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal: AbortSignal }) => {
      argv.push([o.command, ...o.args]);
      return spawn(o.command, o.args, { cwd: o.cwd, env: o.env, signal: o.signal, stdio: ['pipe', 'pipe', 'ignore'] });
    },
    canUseTool: async (_name: string, input: any) => ({ behavior: 'allow' as const, updatedInput: input }),
  } as any });
  try {
    for await (const m of session as AsyncIterable<any>) {
      if (m.type === 'user') for (const block of m.message?.content ?? [])
        if (block.type === 'tool_result') result += JSON.stringify(block.content);
    }
  } finally { session.close(); await work.cleanup(); await fixture.close(); fs.rmSync(root, { recursive: true, force: true }); }
  expect(result).toContain(`seen:${secret}`); // the hook ran and Bash sourced the file…
  expect(argv).toHaveLength(1);
  expect(argv[0]).not.toContain('--settings'); // …with no settings on the command line
  expect(argv[0]!.join(' ')).not.toContain('CLAUDE_ENV_FILE');
}, 60_000);
