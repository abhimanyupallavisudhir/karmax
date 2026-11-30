#!/usr/bin/env node
// Records what the pinned `codex app-server` tells a client while its agent
// spawns a sub-agent: every notification, in order, with its thread and turn.
//
// It runs the real Codex binary (node_modules/@openai/codex) against a scripted
// Responses server, as Codex's own app-server tests do
// (codex-rs/app-server/tests/suite/v2/turn_start.rs,
// turn_start_emits_spawn_agent_item_with_model_metadata_v2), so it needs no login
// and spends nothing:
//   1. the main agent calls spawn_agent;
//   2. the sub-agent answers "child done" — its turn finishes;
//   3. only then (CHILD_FIRST_MS later) does the main agent's next model request
//      answer "parent done", ending the main turn.
//
//   node scripts/record-codex-subagent-events.mjs [out.json]
//
// The output is the fixture tests/fixtures/codex-subagent-events.json, which
// tests/codex-app-server.test.ts replays through the adapter. Re-record it when
// upgrading Codex (wiki ops/agent-cli-upgrades).
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2];
const PARENT_PROMPT = 'spawn a child and continue';
const CHILD_PROMPT = 'child: do work';
const SPAWN_CALL_ID = 'spawn-call-1';
const CHILD_FIRST_MS = 3000;

const sse = (events) => events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join('');
const created = (id) => ({ type: 'response.created', response: { id } });
// Distinct token counts per request, so the fixture shows whose usage is whose.
const completed = (id, input, output) => ({ type: 'response.completed', response: { id, usage: { input_tokens: input, input_tokens_details: null, output_tokens: output, output_tokens_details: null, total_tokens: input + output } } });
const message = (id, text) => ({ type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id, content: [{ type: 'output_text', text }] } });
const spawnCall = { type: 'response.output_item.done', item: { type: 'function_call', call_id: SPAWN_CALL_ID, namespace: 'multi_agent_v1', name: 'spawn_agent', arguments: JSON.stringify({ message: CHILD_PROMPT }) } };

const requests = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (!req.url.endsWith('/responses')) { res.writeHead(404).end(); return; }
    const reply = (events, delay = 0) => setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse(events));
    }, delay);
    // The main agent's follow-up carries the spawn call's output; the child's own
    // request carries its prompt but not the call.
    if (body.includes(SPAWN_CALL_ID)) { requests.push('parent-follow-up'); reply([created('r-p2'), message('m-p2', 'parent done'), completed('r-p2', 300, 30)], CHILD_FIRST_MS); }
    else if (body.includes(CHILD_PROMPT)) { requests.push('child'); reply([created('r-c1'), message('m-c1', 'child done'), completed('r-c1', 200, 20)]); }
    else if (body.includes(PARENT_PROMPT)) { requests.push('parent'); reply([created('r-p1'), spawnCall, completed('r-p1', 100, 10)]); }
    else { requests.push('other'); reply([created('r-x'), message('m-x', 'ok'), completed('r-x', 1, 1)]); }
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const home = mkdtempSync(join(tmpdir(), 'codex-subagent-'));
const cwd = mkdtempSync(join(tmpdir(), 'codex-subagent-cwd-'));
writeFileSync(join(home, 'config.toml'), `
model = "mock-model"
approval_policy = "never"
sandbox_mode = "read-only"
model_provider = "mock_provider"

[features]
multi_agent = true

[model_providers.mock_provider]
name = "Mock provider"
base_url = "${base}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
supports_websockets = false
`);

const codexVersion = JSON.parse(readFileSync(join(root, 'node_modules/@openai/codex/package.json'), 'utf8')).version;
const child = spawn(process.execPath, [join(root, 'node_modules/@openai/codex/bin/codex.js'), 'app-server'], {
  cwd, env: { ...process.env, CODEX_HOME: home, RUST_LOG: 'warn' }, stdio: ['pipe', 'pipe', 'inherit'],
});
let nextId = 1;
const pending = new Map();
const events = [];
let parentThread;
let parentTurnDone;
const parentTurnFinished = new Promise((r) => { parentTurnDone = r; });
const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
const request = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  send({ id, method, params });
});
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id != null && !msg.method) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p?.reject(new Error(JSON.stringify(msg.error))); else p?.resolve(msg.result);
    return;
  }
  if (msg.id != null && msg.method) { send({ id: msg.id, result: {} }); return; }
  events.push({ method: msg.method, params: msg.params });
  if (msg.method === 'turn/completed' && msg.params?.threadId === parentThread) parentTurnDone();
});

const timer = setTimeout(() => { console.error('timed out; events so far:', JSON.stringify(events.map((e) => e.method))); process.exit(1); }, 60_000);
await request('initialize', { clientInfo: { name: 'probe', title: 'probe', version: '1.0.0' }, capabilities: { experimentalApi: true } });
send({ method: 'initialized' });
const started = await request('thread/start', { cwd });
parentThread = started.thread.id;
await request('turn/start', { threadId: parentThread, input: [{ type: 'text', text: PARENT_PROMPT, text_elements: [] }] });
await parentTurnFinished;
await new Promise((r) => setTimeout(r, 500));
clearTimeout(timer);
child.kill();
server.close();
rmSync(home, { recursive: true, force: true });
rmSync(cwd, { recursive: true, force: true });

// Ids are random per run: name them by role so the fixture is stable and readable.
const names = new Map([[parentThread, 'thread-main']]);
const name = (id, prefix) => {
  if (!names.has(id)) names.set(id, `${prefix}-${[...names.keys()].filter((k) => names.get(k).startsWith(prefix)).length + 1}`);
  return names.get(id);
};
const KEEP = new Set(['turn/started', 'turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta', 'thread/started', 'thread/status/changed', 'thread/tokenUsage/updated', 'error']);
const scrub = (v) => {
  if (typeof v === 'string') return names.get(v) ?? v;
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
  return v;
};
for (const e of events) {
  const t = e.params?.threadId ?? e.params?.thread?.id;
  if (t && !names.has(t)) name(t, 'thread-sub');
}
for (const e of events) {
  if (e.params?.item?.type === 'userMessage' && !names.has(e.params.item.id)) name(e.params.item.id, 'user-message');
  for (const id of [e.params?.turnId, e.params?.turn?.id]) if (id && !names.has(id)) name(id, `turn-${names.get(e.params?.threadId) === 'thread-main' ? 'main' : 'sub'}`);
}
const recorded = events.filter((e) => KEEP.has(e.method)).map((e) => {
  const p = scrub(e.params ?? {});
  // Keep what an adapter reads, not timing or rollout paths.
  const item = p.item ? { type: p.item.type, id: p.item.id, ...(p.item.text != null ? { text: p.item.text } : {}), ...(p.item.tool ? { tool: p.item.tool, senderThreadId: p.item.senderThreadId, receiverThreadIds: p.item.receiverThreadIds } : {}) } : undefined;
  const turn = p.turn ? { id: p.turn.id, status: p.turn.status, ...(p.turn.rootTurnId !== undefined ? { rootTurnId: p.turn.rootTurnId } : {}) } : undefined;
  const thread = p.thread ? { id: p.thread.id } : undefined;
  const tokens = (b) => b && { totalTokens: b.totalTokens, inputTokens: b.inputTokens, cachedInputTokens: b.cachedInputTokens, outputTokens: b.outputTokens, reasoningOutputTokens: b.reasoningOutputTokens };
  const tokenUsage = p.tokenUsage ? { total: tokens(p.tokenUsage.total), last: tokens(p.tokenUsage.last) } : undefined;
  return { method: e.method, params: {
    ...(p.threadId ? { threadId: p.threadId } : {}), ...(p.turnId ? { turnId: p.turnId } : {}),
    ...(thread ? { thread } : {}), ...(turn ? { turn } : {}), ...(item ? { item } : {}), ...(tokenUsage ? { tokenUsage } : {}),
    ...(p.delta != null ? { itemId: p.itemId, delta: p.delta } : {}), ...(p.status ? { status: p.status } : {}),
  } };
});
const fixture = { codexVersion, recordedWith: 'scripts/record-codex-subagent-events.mjs', mainThread: 'thread-main', modelRequests: requests, events: recorded };
const text = `${JSON.stringify(fixture, null, 2)}\n`;
if (out) writeFileSync(out, text); else process.stdout.write(text);
