import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/agent/acp.js';
import { openCodeKeyModels, parseOpenCodeModels } from '../src/agent/models.js';
import { localProviderCli } from '../src/agent/provider-cli.js';

/**
 * Effort for OpenCode models (task #1099): the model field offered no effort
 * for Gemini 4 Neon, or any OpenCode model but Kimi K3, while OpenCode and the
 * vendors take one; K3's was offered and dropped; and with none chosen
 * OpenCode's ACP ran a model at its *lowest* level, not its default.
 *
 * The fixture is models.dev's own entries (2026-11-30) for the models below.
 */
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'models-dev-effort.json');
const catalog = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const fetchCatalog = (async () => new Response(JSON.stringify(catalog))) as typeof fetch;

describe('the effort levels the picker offers for OpenCode models', () => {
  it('are each model\'s own, per vendor, from models.dev as OpenCode reads it', async () => {
    const models = await openCodeKeyModels(['google', 'xai', 'moonshotai', 'deepseek', 'openai', 'openrouter', 'kimi'],
      { fetch: fetchCatalog, now: Date.UTC(2031, 0, 1) });
    const effort = Object.fromEntries(models.map((model) => [model.id, model.effort]));
    expect(effort).toMatchObject({
      // Google: Gemini 4 Neon takes low…xhigh (Google's thinking docs), but the
      // pinned OpenCode's Google SDK refuses xhigh; through OpenRouter it is sent.
      'google/gemini-4-neon': ['low', 'medium', 'high'],
      'openrouter/google/gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
      'google/gemini-3.1-pro-preview': ['low', 'medium', 'high'],
      // A thinking on/off toggle is no effort setting (Gemma: minimal/high).
      'google/gemma-4-31b-it': [],
      'xai/grok-4.7': ['low', 'medium', 'high', 'xhigh'],
      'xai/grok-4.20-0309-non-reasoning': [],
      'moonshotai/kimi-k3': ['low', 'high', 'max'],
      'deepseek/deepseek-v4-pro': ['low', 'high', 'max'],
      // OpenAI through OpenCode: tavya's five levels; `none` is not one of them.
      'openai/gpt-6.1-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
      'openai/gpt-6.1-terra': ['low', 'medium', 'high', 'xhigh', 'max'],
      'openrouter/deepseek/deepseek-v4.1-flash-1017': ['low', 'high', 'max'],
      'openrouter/xiaomi/mimo-v2.6-pro': [],
      // A thinking budget: OpenCode's high and max.
      'openrouter/qwen/qwen3.8-flash': ['high', 'max'],
      // tavya's own Kimi Code provider (models.dev kimi-code-plan-global).
      'kimi/k3': ['low', 'high', 'max'],
      'kimi/kimi-for-coding': ['low', 'high', 'max'],
    });
  });

  it('come from OpenCode itself for a subscription (Copilot\'s variants)', () => {
    const verbose = [
      'github-copilot/gpt-6.1-sol',
      JSON.stringify({ id: 'gpt-6.1-sol', variants: { none: {}, low: {}, medium: {}, high: {}, xhigh: {} } }, null, 2),
      'github-copilot/gemini-4-neon',
      JSON.stringify({ id: 'gemini-4-neon', nested: { variants: { low: {} } }, variants: {} }, null, 2),
      'opencode/free-model',
    ].join('\n');
    expect(parseOpenCodeModels(verbose)).toEqual([
      { id: 'github-copilot/gpt-6.1-sol', effort: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'github-copilot/gemini-4-neon', effort: [] },
      { id: 'opencode/free-model' },
    ]);
  });
});

// The request the pinned OpenCode really sends, captured at a stand-in vendor.
const opencode = localProviderCli('opencode');
const haveOpenCode = path.isAbsolute(opencode) && fs.existsSync(opencode);

describe.skipIf(!haveOpenCode)('the chosen effort on the request OpenCode sends', () => {
  let server: http.Server;
  let base = '';
  let requests: { url: string; body: any }[] = [];
  const saved = { ...process.env };
  let dir = '';

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        requests.push({ url: req.url ?? '', body: body ? JSON.parse(body) : undefined });
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'captured', code: 400, status: 'INVALID_ARGUMENT' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}/v1`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-opencode-effort-'));
    Object.assign(process.env, {
      KARMAX_OPENCODE_CMD: opencode,
      OPENCODE_MODELS_PATH: FIXTURE,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      KARMAX_KIMI_BASE_URL: base,
      KARMAX_HOME: path.join(dir, 'karmax-home'),
    });
  });
  afterAll(() => {
    server?.close();
    for (const key of ['KARMAX_OPENCODE_CMD', 'OPENCODE_MODELS_PATH', 'OPENCODE_DISABLE_MODELS_FETCH', 'KARMAX_KIMI_BASE_URL', 'KARMAX_HOME']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** One turn; the agent's own request (the one with tools: OpenCode also
   * asks a small model for a title) as the vendor received it. */
  async function turn(model: string, effort?: string, session?: string, fork = false) {
    requests = [];
    const vendor = model.slice(0, model.indexOf('/'));
    const home = path.join(dir, `home-${vendor}`);
    fs.mkdirSync(path.join(home, 'config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config', 'opencode', 'opencode.json'),
      JSON.stringify({ provider: { [vendor]: { options: { baseURL: base } } } }));
    const world = path.join(dir, 'world');
    fs.mkdirSync(world, { recursive: true });
    const notes: string[] = [];
    let sessionId: string | undefined;
    await new AcpAdapter('opencode').runTurn({
      profile: { id: 'p', name: 'Agent', provider: 'opencode', modelProvider: vendor, model, ...(effort ? { effort } : {}), role: 'do' },
      world: { handle: { id: 'w', root: world, branch: 'task', base: 'main' } },
      messages: [{ id: 'm', role: 'user', text: 'say hi', ts: 0 }],
      systemPrompt: 'Be brief.',
      role: 'do',
      resolvedAuth: { apiKey: 'test-key', configHome: home },
      ...(session ? { session } : {}),
      ...(fork ? { fork } : {}),
    } as any, {
      emit() {},
      emitActivity(activity: any) { if (activity.id === 'acp-effort') notes.push(activity.title); },
      onSession(id: string) { sessionId = id; },
    } as any).catch(() => undefined); // the stand-in vendor refuses every call
    const sent = requests.find((request) => (request.body?.tools ?? []).length > 0)?.body;
    expect(sent, `${model}: no agent request reached the vendor`).toBeTruthy();
    return { sent, notes, sessionId };
  }

  // One test per vendor, each with its own time limit. Seven turns in one test
  // ran past 120 s on CI while every turn's startup waited for OpenCode's npm
  // install (task #1141, tests/opencode-startup.test.ts); a turn takes ~4 s now.
  const VENDORS: [model: string, effort: string, read: (sent: any) => unknown][] = [
    ['google/gemini-4-neon', 'medium', (sent) => sent.generationConfig.thinkingConfig.thinkingLevel],
    ['xai/grok-4.7', 'xhigh', (sent) => sent.reasoning.effort],
    ['moonshotai/kimi-k3', 'max', (sent) => sent.reasoning_effort],
    ['deepseek/deepseek-v4-pro', 'high', (sent) => sent.reasoning_effort],
    ['openai/gpt-6.1-sol', 'max', (sent) => sent.reasoning.effort],
    ['openrouter/google/gemini-4-neon', 'xhigh', (sent) => sent.reasoning.effort],
    // tavya's own Kimi Code provider sent no effort at all before.
    ['kimi/k3', 'max', (sent) => sent.reasoning_effort],
  ];
  it.each(VENDORS)('reaches %s in its own parameter (%s)', async (model, effort, read) => {
    expect(read((await turn(model, effort)).sent)).toBe(effort);
  }, 120_000);

  it('leaves the model at its own default when none is chosen (OpenCode\'s ACP picked the lowest)', async () => {
    // Google: Gemini 4 Neon defaults to high; before, every turn ran at low.
    expect((await turn('google/gemini-4-neon')).sent.generationConfig.thinkingConfig.thinkingLevel).toBe('high');
    const grok = (await turn('xai/grok-4.7')).sent;
    expect(grok.reasoning?.effort).toBeUndefined();
    expect((await turn('kimi/k3')).sent.reasoning_effort).toBeUndefined();
  }, 120_000);

  it('says so, and runs the model at its default, for a level it does not have', async () => {
    const refused = await turn('google/gemini-4-neon', 'xhigh');
    expect(refused.sent.generationConfig.thinkingConfig.thinkingLevel).toBe('high');
    expect(refused.notes).toEqual(['google/gemini-4-neon has no xhigh effort; it runs at its default']);
    const none = await turn('xai/grok-4.20-0309-non-reasoning', 'high');
    expect(none.sent.reasoning).toBeUndefined();
    expect(none.notes).toEqual(['xai/grok-4.20-0309-non-reasoning has no effort setting; high was not applied']);
  }, 120_000);

  it('applies the new model\'s levels when a resumed session changes model', async () => {
    const first = await turn('xai/grok-4.20-0309-non-reasoning');
    expect(first.sessionId).toBeTruthy();
    const second = await turn('xai/grok-4.7', 'xhigh', first.sessionId);
    expect(second.sent.model).toBe('grok-4.7');
    expect(second.sent.reasoning.effort).toBe('xhigh');
  }, 120_000);

  // A task that continues another's agent (nonvf #3): tavya skips setting a
  // level the session says it already has, so what it says must be what it sends.
  it('reaches a resumed session and a fork, changed or already set', async () => {
    const model = 'openrouter/google/gemini-4-neon';
    const source = (await turn(model, 'low')).sessionId!;
    const raised = await turn(model, 'high', source, true);
    expect(raised.sessionId).not.toBe(source);
    expect(raised.sent.reasoning.effort).toBe('high');
    const again = await turn(model, 'high', raised.sessionId, true);
    expect(again.sessionId).not.toBe(raised.sessionId);
    expect(again.sent.reasoning.effort).toBe('high');
    expect((await turn(model, 'high', again.sessionId)).sent.reasoning.effort).toBe('high');
    expect((await turn(model, 'high', source)).sent.reasoning.effort).toBe('high');
    expect((await turn(model, 'low', source)).sent.reasoning.effort).toBe('low');
  }, 240_000);
});
