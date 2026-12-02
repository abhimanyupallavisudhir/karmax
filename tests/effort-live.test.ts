import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/agent/acp.js';
import { ClaudeAdapter } from '../src/agent/claude.js';
import { CodexAdapter } from '../src/agent/codex.js';
import { localProviderCli } from '../src/agent/provider-cli.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { liveEnabled } from './helpers/live-gate.js';

/**
 * Does the effort a person picks change how much the model thinks? Each real
 * harness (OpenCode, Claude Code, Codex), started by its real adapter, answers
 * the same hard question at low and at high effort, through a proxy that
 * passes everything to the vendor and keeps two things: the effort field the
 * harness sent, and the thinking tokens the vendor counted. A field that is
 * sent but ignored passes `opencode-effort.test.ts` and fails here.
 *
 *   KARMAX_RUN_LIVE=1 OPENROUTER_KEY=… ANTHROPIC_API_KEY=… OPENAI_API_KEY=… \
 *     npx vitest run tests/effort-live.test.ts
 *
 * A harness without its key is skipped. KARMAX_LIVE_EFFORT_RUNS repeats each
 * effort (default 1); KARMAX_LIVE_EFFORT_MODEL names another OpenRouter model.
 * Results are printed and appended to <tmp>/effort-live.txt.
 */
const RUNS = Number(process.env.KARMAX_LIVE_EFFORT_RUNS ?? 1);
const OPENCODE_MODEL = process.env.KARMAX_LIVE_EFFORT_MODEL ?? 'openrouter/google/gemini-4-neon';
const CLAUDE_MODEL = 'claude-haiku-5-5';
const CODEX_MODEL = 'gpt-6-luna';

/** Independent sets of the 5×6 grid graph (a transfer matrix counts them). */
const QUESTION = 'Work this out by reasoning alone: do not use any tool, run code or read files. '
  + 'In how many ways can you place counters on a board of 5 columns and 6 rows, at most one to a square, so that '
  + 'no two counters are on squares that share a side? '
  + 'The empty board counts as one way. End your reply with a line "ANSWER: <integer>".';
const ANSWER = '454385';

interface Call { upstream: string; model?: string; effort?: unknown; tools: number; usage: any; provider?: string; ms: number; status: number }

const UPSTREAMS: Record<string, { base: string; headers: () => Record<string, string> }> = {
  openrouter: { base: 'https://openrouter.ai/api/v1', headers: () => ({ authorization: `Bearer ${process.env.OPENROUTER_KEY ?? process.env.OPENROUTER_API_KEY}` }) },
  anthropic: { base: 'https://api.anthropic.com', headers: () => ({ 'x-api-key': process.env.ANTHROPIC_API_KEY! }) },
  openai: { base: 'https://api.openai.com/v1', headers: () => ({ authorization: `Bearer ${process.env.OPENAI_API_KEY}` }) },
};

/** The thinking tokens a vendor counted, where it says; else all output. */
const thinking = (usage: any): number | undefined => usage?.completion_tokens_details?.reasoning_tokens
  ?? usage?.output_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.thinking_tokens;
const output = (usage: any): number => usage?.completion_tokens ?? usage?.output_tokens ?? 0;

describe.skipIf(!liveEnabled())('effort changes how much the model thinks, live', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-effort-live-'));
  const homes = new ConfigHomeManager(path.join(dir, 'homes'));
  const keys = { openrouter: process.env.OPENROUTER_KEY ?? process.env.OPENROUTER_API_KEY, anthropic: process.env.ANTHROPIC_API_KEY, openai: process.env.OPENAI_API_KEY };
  const saved = { KARMAX_OPENCODE_CMD: process.env.KARMAX_OPENCODE_CMD, KARMAX_HOME: process.env.KARMAX_HOME };
  const report: string[] = [];
  let server: http.Server;
  let root = '';
  let calls: Call[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => void proxy(req, res).catch((error) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(String(error));
    }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.KARMAX_OPENCODE_CMD = localProviderCli('opencode');
    process.env.KARMAX_HOME = path.join(dir, 'karmax-home');
  });
  afterAll(() => {
    server?.close();
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    console.log(`[effort-live]\n${report.join('\n')}`);
    fs.appendFileSync(path.join(os.tmpdir(), 'effort-live.txt'), `${new Date().toISOString()}\n${report.join('\n')}\n`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function proxy(req: http.IncomingMessage, res: http.ServerResponse) {
    const [, name = '', rest = ''] = /^\/([a-z]+)(\/.*)$/.exec(req.url ?? '') ?? [];
    const upstream = UPSTREAMS[name];
    if (!upstream) { res.writeHead(404); res.end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    let sent: any;
    try { sent = JSON.parse(body.toString('utf8')); } catch { /* not JSON: passed on, not recorded */ }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string' && !['host', 'connection', 'content-length', 'accept-encoding', 'authorization', 'x-api-key', 'transfer-encoding'].includes(key)) headers[key] = value;
    }
    const started = Date.now();
    const response = await fetch(upstream.base + rest, { method: req.method, headers: { ...headers, ...upstream.headers() },
      ...(body.length ? { body } : {}) });
    res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
    let text = '';
    const decoder = new TextDecoder();
    if (response.body) for await (const chunk of response.body as any) { text += decoder.decode(chunk, { stream: true }); res.write(chunk); }
    // Recorded before the harness sees the end, so a finished turn has its calls.
    if (sent?.model) {
      let usage: any; let provider: string | undefined;
      for (const line of [text, ...text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6))]) {
        let event: any;
        try { event = JSON.parse(line); } catch { continue; }
        const found = event?.usage ?? event?.response?.usage ?? event?.message?.usage;
        if (found) usage = { ...usage, ...found };
        provider ??= event?.provider;
      }
      calls.push({ upstream: name, model: sent.model, tools: (sent.tools ?? []).length, usage, provider, ms: Date.now() - started,
        effort: sent.reasoning?.effort ?? sent.reasoning_effort ?? sent.output_config?.effort, status: response.status });
    }
    res.end();
  }

  interface Result { effort: unknown; thinking: number; seconds: number; text: string; session?: string }

  /** One turn. Only the agent's own calls count: the ones with tools, since
   * OpenCode and Claude Code also ask a small model for a title. Codex does
   * not, and gives its tools outside the request's `tools`. */
  async function turn(harness: 'opencode' | 'claude' | 'codex', effort: string,
    opts: { session?: string; fork?: boolean; text?: string } = {}): Promise<Result> {
    calls = [];
    const world = fs.mkdtempSync(path.join(dir, 'world-'));
    const model = harness === 'opencode' ? OPENCODE_MODEL : harness === 'claude' ? CLAUDE_MODEL : CODEX_MODEL;
    let resolvedAuth: any;
    if (harness === 'opencode') {
      const configHome = path.join(dir, 'opencode-home'); // one home, so a later turn can fork an earlier one's session
      fs.mkdirSync(path.join(configHome, 'config', 'opencode'), { recursive: true });
      fs.writeFileSync(path.join(configHome, 'config', 'opencode', 'opencode.json'),
        JSON.stringify({ provider: { openrouter: { options: { baseURL: `${root}/openrouter` } } } }));
      resolvedAuth = { apiKey: 'proxied', configHome };
    } else {
      resolvedAuth = { configHome: homes.gatewayHome(harness, 'org_effort'),
        gateway: { baseUrl: `${root}/${harness === 'claude' ? 'anthropic' : 'openai'}`, apiKey: 'proxied', model, env: {} } };
    }
    const adapter = harness === 'opencode' ? new AcpAdapter('opencode') : harness === 'claude' ? new ClaudeAdapter() : new CodexAdapter();
    let text = '';
    let session: string | undefined;
    const started = Date.now();
    const result = await adapter.runTurn({
      profile: { id: 'live', name: 'Agent', provider: harness, model, effort, role: 'do', capabilities: [],
        ...(harness === 'opencode' ? { modelProvider: 'openrouter' } : {}) },
      world: { handle: { id: 'w', root: world, branch: 'task', base: 'main' } },
      messages: [{ id: 'm', role: 'user', text: opts.text ?? QUESTION, ts: 0 }],
      systemPrompt: 'Answer the question yourself, without tools.',
      role: 'do', resolvedAuth,
      ...(opts.session ? { session: opts.session } : {}), ...(opts.fork ? { fork: true } : {}),
    } as any, {
      emit(value: string) { text += value; },
      emitActivity() {}, heartbeat() {}, reportUsage() {},
      onSession(id: string) { session = id; },
    } as any);
    const seconds = (Date.now() - started) / 1000;
    const agent = calls.filter((call) => (harness === 'codex' || call.tools > 0) && call.status === 200);
    expect(agent.length, `${harness} ${effort}: no successful agent call; saw ${JSON.stringify(calls)}`).toBeGreaterThan(0);
    const total = agent.reduce((sum, call) => sum + (thinking(call.usage) ?? output(call.usage)), 0);
    const reply = `${text}\n${(result as any)?.output ?? ''}`;
    report.push([`${harness} ${model} chosen=${effort}${opts.fork ? ' (fork)' : opts.session ? ' (resumed)' : ''}`,
      `sent=${[...new Set(agent.map((call) => String(call.effort)))].join(',')}`, `calls=${agent.length}`,
      `thinking=${agent.map((call) => thinking(call.usage) ?? '?').join('+')}`, `output=${agent.map((call) => output(call.usage)).join('+')}`,
      `${seconds.toFixed(0)}s (vendor ${(agent.reduce((sum, call) => sum + call.ms, 0) / 1000).toFixed(0)}s)`,
      `provider=${[...new Set(agent.map((call) => call.provider ?? call.upstream))].join(',')}`,
      `cost=${agent.some((call) => call.usage?.cost) ? `$${agent.reduce((sum, call) => sum + (call.usage?.cost ?? 0), 0).toFixed(4)}` : 'n/a'}`,
      `${reply.replaceAll(',', '').includes(ANSWER) ? 'right' : 'wrong'} answer`].join('  '));
    return { effort: agent[0]!.effort, thinking: total, seconds, text: reply, session };
  }

  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

  for (const [harness, key] of [['opencode', 'openrouter'], ['claude', 'anthropic'], ['codex', 'openai']] as const)
  it.skipIf(!keys[key])(`${harness}: high thinks more than low`, async () => {
    const tokens: Record<string, number[]> = { low: [], high: [] };
    for (let run = 0; run < RUNS; run++) {
      for (const effort of ['low', 'high']) {
        const result = await turn(harness, effort);
        expect(result.effort, `${harness}: effort on the request`).toBe(effort);
        tokens[effort]!.push(result.thinking);
      }
    }
    expect(median(tokens.high!)).toBeGreaterThan(median(tokens.low!) * 1.3);
  }, 1_800_000);

  it.skipIf(!keys.openrouter)('opencode: a fork of a low-effort session runs at the effort chosen for the fork', async () => {
    const source = await turn('opencode', 'low', { text: 'Reply with the word ready.' });
    expect(source.session).toBeTruthy();
    const forked = await turn('opencode', 'high', { session: source.session, fork: true });
    expect(forked.effort).toBe('high');
    expect(forked.thinking).toBeGreaterThan(0);
  }, 900_000);
});
