import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FreehandAdapter, freehandEffort, freehandInstructions, freehandMcpCommand, freehandModel, freehandToolActivity, freehandTurnUsage,
  FREEHAND_TOOL_LOOKUP,
} from '../src/agent/freehand.js';
import { credentialProvider, credentialServesProfile, HARNESS_FLAGS, isAgentProvider, isLoginProvider, profilePlanFlag } from '../src/agent/provider-registry.js';
import { buildAdapters } from '../src/agent/adapters.js';
import { FEATURE_FLAGS } from '../src/config/feature-flags.js';
import { freehandModelCatalog } from '../src/agent/models.js';
import { materializeForkAt } from '../src/agent/fork-at.js';
import { ProviderStreamError } from '../src/agent/limits.js';
import { sessionFiles } from '../src/agent/acp-harnesses.js';
import { storedSession } from '../src/agent/session-store.js';

// Freehand (src/agent/freehand.ts, wiki features/freehand-harness): the
// pieces that make it a tavya agent, and one whole local turn against a
// stand-in `freehand` that speaks its headless JSON protocol.

describe('Freehand behind its switch', () => {
  it('is an agent on API keys only, admitted only where `freehand-harness` is on (off by default)', () => {
    expect(isAgentProvider('freehand')).toBe(true);
    expect(isLoginProvider('freehand')).toBe(false);
    expect(HARNESS_FLAGS.freehand).toBe('freehand-harness');
    expect(profilePlanFlag({ provider: 'freehand', model: 'anthropic/claude-opus-5-5' })).toBe('freehand-harness');
    expect(FEATURE_FLAGS['freehand-harness']?.stage).toBe('off');
  });

  it('has an adapter, as Kimi Code and Antigravity now do (no admitted agent without one)', async () => {
    const adapters = buildAdapters();
    const { AGENT_PROVIDERS } = await import('../src/agent/provider-registry.js');
    for (const provider of AGENT_PROVIDERS.filter((p) => p !== 'mock')) expect(adapters.has(provider), provider).toBe(true);
    expect(adapters.get('freehand')?.ownContextMeter).toBe(true);
  });

  it('runs on its model vendor’s key, never on a login or this machine’s sign-in', () => {
    const profile = { provider: 'freehand' as const, model: 'anthropic/claude-opus-5-5' };
    expect(credentialProvider(profile)).toBe('anthropic');
    const all = [{ provider: 'anthropic', kind: 'key' as const }, { provider: 'claude', kind: 'login' as const }];
    expect(credentialServesProfile(profile, { provider: 'anthropic', kind: 'key' }, all)).toBe(true);
    expect(credentialServesProfile(profile, { provider: 'claude', kind: 'key' }, all)).toBe(true);
    expect(credentialServesProfile(profile, { provider: 'claude', kind: 'login' }, all)).toBe(false);
    expect(credentialServesProfile(profile, { provider: 'claude', kind: 'ambient' }, all)).toBe(false);
    expect(credentialServesProfile(profile, { provider: 'openai', kind: 'key' }, all)).toBe(false);
  });

  it('offers the key models of the vendors it speaks to, or a few real ones', () => {
    expect(freehandModelCatalog([{ id: 'anthropic/claude-opus-5-5' }, { id: 'kimi/k3' }, { id: 'openai/gpt-6.2-astra' }]).map((m) => m.id))
      .toEqual(['anthropic/claude-opus-5-5', 'openai/gpt-6.2-astra']);
    expect(freehandModelCatalog([]).map((m) => m.id)).toContain('openai/gpt-6.2-astra');
  });
});

describe('Freehand models and effort', () => {
  it('reads vendor/model, and refuses a vendor it cannot reach', () => {
    expect(freehandModel('anthropic/claude-opus-5-5')).toEqual({ vendor: 'anthropic', model: 'claude-opus-5-5' });
    expect(freehandModel('openrouter/google/gemini-4-neon')).toEqual({ vendor: 'openrouter', model: 'google/gemini-4-neon' });
    expect(() => freehandModel('claude-opus-5-5')).toThrow(/vendor\/model/);
    expect(() => freehandModel('kimi/k3')).toThrow(/vendor\/model/);
  });

  it('sends only an effort the vendor’s model takes', () => {
    expect(freehandEffort('anthropic', 'claude-opus-5-5', undefined)).toBeUndefined();
    expect(freehandEffort('openai', 'gpt-6.2-astra', 'high')).toBe('high');
    expect(freehandEffort('openrouter', 'google/gemini-4-neon', 'low')).toBe('low');
  });
});

describe('Freehand’s tools from bash', () => {
  it('tells the model, in a few lines after tavya’s prompt, the absolute command for every MCP server', () => {
    const text = freehandInstructions('You are a tavya agent.', ['karmax_control', 'browser'], '/opt/fh/bin/python -m freehand');
    expect(text.startsWith('You are a tavya agent.')).toBe(true);
    expect(text).toContain("`/opt/fh/bin/python -m freehand mcp call karmax_control <tool> '<JSON arguments>'`");
    expect(text).toContain('`/opt/fh/bin/python -m freehand mcp tools karmax_control [<tool>]`');
    expect(text).toContain('`browser`');
    expect(text.split('\n').length).toBeLessThanOrEqual(6);
  });

  it('shows a tool call as the tool, and a schema lookup as bookkeeping', () => {
    expect(freehandMcpCommand("/x/bin/python -m freehand mcp call karmax_control open_pr '{}'"))
      .toEqual({ action: 'call', server: 'karmax_control', tool: 'open_pr' });
    expect(freehandMcpCommand('cd /w && freehand mcp tools karmax_control')).toEqual({ action: 'tools', server: 'karmax_control' });
    expect(freehandMcpCommand('git commit -m "freehand mcp call"')).toBeUndefined();
    const call = freehandToolActivity('a', { command: "freehand mcp call karmax_control pause '{\"minutes\":5}'" }, 'completed', '{"ok":true}');
    expect(call).toMatchObject({ kind: 'tool', title: 'karmax_control · pause' });
    expect(freehandToolActivity('b', { command: 'freehand mcp tools karmax_control open_pr' }, 'completed'))
      .toMatchObject({ kind: 'tool', title: FREEHAND_TOOL_LOOKUP, detail: 'karmax_control · open_pr' });
    expect(freehandToolActivity('c', { command: 'npm test', description: 'Run the tests' }, 'started'))
      .toMatchObject({ kind: 'command', title: 'Run the tests' });
  });
});

describe('Freehand usage', () => {
  it('counts the turn as the session less what it had used before, cache apart from fresh input', () => {
    const usage = freehandTurnUsage(
      { input_tokens: 12000, cached_tokens: 7000, cache_write_tokens: 4000, output_tokens: 800 },
      { input_tokens: 2000, cached_tokens: 1000, cache_write_tokens: 900, output_tokens: 100 }, 'anthropic/claude-opus-5-5')!;
    expect(usage).toMatchObject({ inputTokens: 10000 - 6000 - 3100, cacheReadTokens: 6000, cacheWriteTokens: 3100, outputTokens: 700 });
    expect(usage.totalTokens).toBe(900 + 6000 + 3100 + 700);
    expect(usage.models?.['anthropic/claude-opus-5-5']?.outputTokens).toBe(700);
    expect(freehandTurnUsage(undefined, undefined, 'm')).toBeUndefined();
  });
});

describe('Freehand sessions', () => {
  it('keeps a session’s directory but never its running lock', () => {
    const spec = sessionFiles('freehand', '20261204-010038-138a43')!;
    const pattern = new RegExp(spec.pattern);
    expect(pattern.test('sessions/20261204-010038-138a43/transcript.json')).toBe(true);
    expect(pattern.test('sessions/20261204-010038-138a43/.state/meta.json')).toBe(true);
    expect(pattern.test('sessions/20261204-010038-138a43/.state/session.lock')).toBe(false);
    expect(pattern.test('sessions/other/transcript.json')).toBe(false);
  });

  it('“Fork from here” starts from text, saying why: the model edits its own context', async () => {
    const made = await materializeForkAt({ provider: 'freehand', last: { id: 'm', role: 'agent', text: 'x', ts: 1 } as never,
      end: { point: 'p', session: '20261204-010038-138a43' } as never, forkHome: os.tmpdir(), worldPath: os.tmpdir(), remote: false, seed: 's' });
    expect(made).toEqual({ reason: expect.stringMatching(/Freehand edits its own context/) });
  });
});

describe('a Freehand turn on this machine', () => {
  let dir: string;
  let fake: string;
  const previous = { home: process.env.KARMAX_HOME, cmd: process.env.KARMAX_FREEHAND_CMD };
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-freehand-'));
    process.env.KARMAX_HOME = path.join(dir, 'home');
    fake = path.join(dir, 'freehand');
    // Freehand's headless protocol (0.1.1), driven by FAKE_* variables.
    fs.writeFileSync(fake, `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FAKE_LOG.args"
cat > "$FAKE_LOG.stdin"
cp "$FREEHAND_HOME/config.json" "$FAKE_LOG.config"
prompt=; while [ $# -gt 0 ]; do [ "$1" = --karmax-prompt ] && prompt=$2; shift; done
cp "$prompt" "$FAKE_LOG.prompt"
env > "$FAKE_LOG.env"
id=20261204-000000-abcdef
mkdir -p "$FREEHAND_HOME/sessions/$id/.state" && echo '{"items":[]}' > "$FREEHAND_HOME/sessions/$id/transcript.json"
[ -n "$FAKE_BASELINE" ] && echo '{"type":"karmax_usage_baseline","input_tokens":100,"cached_tokens":0,"cache_write_tokens":0,"output_tokens":10}'
echo '{"type":"session","id":"'$id'","path":"'$FREEHAND_HOME/sessions/$id'"}'
echo '{"type":"model_call","turn":1}'
echo '{"type":"tool_start","name":"bash","args":{"command":"freehand mcp call karmax_control open_pr {}"}}'
echo '{"type":"tool_end","name":"bash","result":"{\\"ok\\":true}"}'
echo '{"type":"model_call","turn":2}'
if [ -n "$FAKE_SILENT" ]; then
  echo '{"type":"retry","reason":"the model sent an empty reply","status":null,"wait_s":0.2,"attempt":1,"max_retries":2,"layer":"empty"}'
else
echo '{"type":"text","delta":"Fixed and "}'
echo '{"type":"text","delta":"opened the PR."}'
fi
[ -z "$FAKE_NORESULT" ] && echo '{"type":"result","status":"'\${FAKE_STATUS:-done}'","summary":"'\${FAKE_SUMMARY:-ok}'","session":"x","usage":{"input_tokens":1100,"cached_tokens":600,"cache_write_tokens":200,"output_tokens":60}}'
[ -z "$FAKE_NORESULT" ] && echo '{"type":"karmax_context","tokens":900}'
exit 0
`, { mode: 0o755 });
    process.env.KARMAX_FREEHAND_CMD = fake;
  });
  afterAll(() => {
    for (const [name, value] of [['KARMAX_HOME', previous.home], ['KARMAX_FREEHAND_CMD', previous.cmd]] as const)
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const turn = async (extra: Record<string, unknown> = {}, env: Record<string, string> = {}) => {
    const log = path.join(dir, `log-${Math.random().toString(36).slice(2)}`);
    const restore: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries({ FAKE_LOG: log, ...env })) { restore[name] = process.env[name]; process.env[name] = value; }
    const root = path.join(dir, 'world');
    fs.mkdirSync(root, { recursive: true });
    const activities: any[] = [];
    const usage: any[] = [];
    const ctx: any = { taskId: 'task_fh', role: 'do', emit: () => {}, emitActivity: (a: any) => { activities.push(a); },
      onSession: () => {}, heartbeat: () => {}, reportUsage: (u: any) => usage.push(u),
      platformRequest: async () => ({}), openPr: () => {}, requestWait: () => {} };
    try {
      const result = await new FreehandAdapter().runTurn({
        profile: { provider: 'freehand', model: 'anthropic/claude-haiku-5-5', effort: 'low' },
        world: { handle: { id: 'w', root, kind: 'worktree' } } as never, role: 'do',
        systemPrompt: 'You are a tavya agent.', resolvedAuth: { apiKey: 'sk-test-key' },
        messages: [{ id: 'm1', role: 'user', text: 'Fix it.', ts: 1 }], ...extra,
        agentMcp: [{ name: 'browser', command: 'node', args: ['b.js'] }],
      } as never, ctx);
      const read = (suffix: string) => fs.readFileSync(`${log}.${suffix}`, 'utf8');
      return { result, activities, usage, read };
    } finally {
      for (const [name, value] of Object.entries(restore)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  };

  it('runs headless with tavya’s prompt, its tools as MCP servers, and reports reply, session, usage and context', async () => {
    const { result, activities, usage, read } = await turn();
    expect(result.output).toBe('Fixed and opened the PR.');
    expect(result.session).toBe('20261204-000000-abcdef');
    expect(result.usage).toMatchObject({ inputTokens: 300, cacheReadTokens: 600, cacheWriteTokens: 200, outputTokens: 60 });
    expect(usage).toHaveLength(1);
    expect(result.context).toEqual({ tokens: 900 });
    const args = read('args').trim().split('\n');
    expect(args).toEqual(expect.arrayContaining(['-p', '-', '--json', '--provider', 'anthropic', '--model', 'claude-haiku-5-5', '--effort', 'low']));
    expect(args).not.toContain('--resume');
    expect(read('stdin')).toContain('Fix it.');
    const config = JSON.parse(read('config'));
    expect(Object.keys(config.mcp_servers)).toEqual(['karmax_control', 'browser']);
    expect(config.mcp_servers.browser).toMatchObject({ command: 'node', args: ['b.js'], persistent: true });
    expect(config.shell_environment_policy).toEqual({ exclude: ['ANTHROPIC_API_KEY'], set: { FREEHAND_MCP_TIMEOUT_S: '420' } });
    expect(read('prompt')).toContain(`${fake} mcp call karmax_control`);
    expect(read('env')).toContain('ANTHROPIC_API_KEY=sk-test-key');
    expect(read('env')).toContain('FREEHAND_MCP_TIMEOUT_S=420');
    expect(activities.find((a) => a.kind === 'tool' && a.phase === 'completed')?.title).toBe('karmax_control · open_pr');
    // The host keeps the session, as OpenCode's exports are kept.
    expect(storedSession('freehand', '20261204-000000-abcdef')).toMatchObject({ gzip: true, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('resumes and forks natively, counting only this turn', async () => {
    const { result, read } = await turn({ session: '20261204-000000-abcdef', fork: true }, { FAKE_BASELINE: '1' });
    const args = read('args').trim().split('\n');
    expect(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 3)).toEqual(['--resume', '20261204-000000-abcdef', '--karmax-fork']);
    expect(result.usage).toMatchObject({ inputTokens: 200, outputTokens: 50 });
  });

  it('fails a turn Freehand stopped as a provider error (a usage limit is classified like every harness’s)', async () => {
    await expect(turn({}, { FAKE_STATUS: 'stopped_usage_limit', FAKE_SUMMARY: 'rate limit: usage limit reached' }))
      .rejects.toBeInstanceOf(ProviderStreamError);
  });

  it('ends a turn normally when the model stops without a word (after open_pr, as tavya’s tools invite)', async () => {
    // Freehand 0.1.1 asks twice more, then reports status "error"; the other harnesses end such a turn quietly, and
    // tavya's own empty-turn handling (#1114) decides what a silent turn means.
    const { result, activities } = await turn({}, { FAKE_SILENT: '1', FAKE_STATUS: 'error',
      FAKE_SUMMARY: 'the model returned no assistant text or tool calls in 3 consecutive responses; no final answer was received' });
    expect(result.termination).toEqual({ kind: 'success', status: 'done' });
    expect(result.output).toBe('');
    expect(result.usage).toMatchObject({ outputTokens: 60 });
    expect(activities.some((a) => /Retrying/.test(String(a.title)))).toBe(false);
  });

  it('still fails any other error Freehand reports', async () => {
    await expect(turn({}, { FAKE_STATUS: 'error', FAKE_SUMMARY: 'model API error 400: bad request' })).rejects.toBeInstanceOf(ProviderStreamError);
  });

  it('fails a run that ended without its result', async () => {
    await expect(turn({}, { FAKE_NORESULT: '1' })).rejects.toThrow(/without a result/);
  });
});
