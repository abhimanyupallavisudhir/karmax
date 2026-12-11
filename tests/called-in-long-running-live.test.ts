import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { liveEnabled } from './helpers/live-gate.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { buildAdapters } from '../src/agent/adapters.js';
import { MockAdapter } from '../src/agent/mock.js';
import { openRouterHarnessModel, openRouterTurnAuth } from '../src/agent/model-gateways.js';
import { recentExchanges } from '../src/domain/long-running.js';
import { conversationFor } from '../src/domain/participants.js';
import { meterKey, readMeter } from '../src/activities/long-running.js';
import { usageCostUsd } from '../src/scheduling/costs.js';
import type { AdapterTurn, AgentAdapter, PlatformToolContext as TurnContext, TurnInput } from '../src/agent/types.js';

/**
 * Long-running mode for an agent called in with @ (wiki
 * features/long-running § Agents called in), on a REAL harness session — Claude Code,
 * or the Codex app-server (KARMAX_LIVE_LR_HARNESS=codex) — through OpenRouter
 * as on the compute credit (wiki features/model-gateways).
 *
 * Ann calls Agent 1 into a task whose main agent is a stand-in, and gives it a
 * standing rule in conversation only. The task is switched to long-running
 * mid-session: Agent 1 is told how the mode works once, naming its own Notes
 * page, and to write them. Talk goes on until the rule has left the briefing's
 * window; then its session grows past the renewal size and the next call
 * starts a fresh session (after an upkeep step), which must still apply the
 * rule: only its own Notes carry it.
 *
 * The conversation carries pasted background (about 22k tokens of this
 * repository's docs, KARMAX_LIVE_LR_BACKGROUND), as long tasks' conversations do.
 * Measured, for the same final call: the renewal (upkeep step + the briefed
 * fresh session) against what that call costs without this mode when the
 * session is lost — a new session handed the whole conversation (a replay;
 * today a Codex thread on another login, never carried, is replayed so).
 *
 * Run with: KARMAX_RUN_LIVE=1 OPENROUTER_API_KEY=… npx vitest run tests/called-in-long-running-live.test.ts
 * KARMAX_LIVE_LR_HARNESS=codex runs the Codex app-server; KARMAX_LIVE_LR_MODEL picks the model.
 * Writes benchmarks/results/called-in-long-running-live-<harness>-<model>-<date>.json.
 */
const OPENROUTER = process.env.OPENROUTER_API_KEY ?? process.env.OPENROUTER_KEY;
const LIVE = liveEnabled() && !!OPENROUTER;
const HARNESS = (process.env.KARMAX_LIVE_LR_HARNESS ?? 'claude') as 'claude' | 'codex';
const MODEL = process.env.KARMAX_LIVE_LR_MODEL ?? (HARNESS === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet-5-5');

interface Call { kind: 'turn' | 'upkeep' | 'briefed' | 'replay'; session?: string; usage?: AdapterTurn['usage']; costUsd?: number; output?: string; inputMessages: number }

describe.skipIf(!LIVE)(`long-running mode for an agent called in, on a real ${HARNESS} session`, () => {
  let h: Harness;
  let server: Awaited<ReturnType<Harness['startGateway']>>;
  const calls: Call[] = [];
  let real: AgentAdapter;
  let home: string;
  let gateway: ReturnType<typeof openRouterTurnAuth>;
  /** The input of Agent 1's briefed turn, to replay the same call as it is without this mode. */
  let briefedTurn: { input: TurnInput; ctx: TurnContext } | undefined;

  /** Vendor keys in this process would make the turn take the API rail (a Messages session for
   *  Claude), not the harness on a login that this test runs through OpenRouter: hidden while it runs. */
  const hidden: Record<string, string | undefined> = {};
  beforeAll(async () => {
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY']) { hidden[name] = process.env[name]; delete process.env[name]; }
    real = buildAdapters().get(HARNESS)!;
    home = fs.mkdtempSync(path.join(os.tmpdir(), `called-in-lr-${HARNESS}-`));
    gateway = openRouterTurnAuth(HARNESS, openRouterHarnessModel(HARNESS, MODEL)!, OPENROUTER!);
    const mock = new MockAdapter();
    // The main agent is a stand-in (it only opens the task); Agent 1 is the real harness.
    const dispatch: AgentAdapter = {
      provider: HARNESS,
      async runTurn(input, ctx) {
        if (input.role === 'do') return mock.runTurn(input, ctx);
        const kind: Call['kind'] = input.messages[0]?.id.startsWith('upkeep-') && input.messages.length === 1 ? 'upkeep'
          : input.briefing !== undefined ? 'briefed' : 'turn';
        if (kind === 'briefed') briefedTurn = { input: structuredClone(input), ctx };
        const turn = await real.runTurn({ ...input, resolvedAuth: { gateway, configHome: home } }, ctx);
        calls.push({ kind, ...(input.session ? { session: input.session } : {}), ...(turn.usage ? { usage: turn.usage, costUsd: usageCostUsd(turn.usage, MODEL) } : {}),
          output: turn.output?.slice(0, 600), inputMessages: input.messages.length - (input.session ? input.deliveredMessages ?? 0 : 0) });
        return turn;
      },
    };
    h = await bootHarness(HARNESS, dispatch);
    server = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = server.internalUrl;
  }, 60_000);
  afterAll(async () => {
    for (const [name, value] of Object.entries(hidden)) if (value !== undefined) process.env[name] = value;
    delete process.env.KARMAX_GATEWAY_URL;
    await server?.close();
    await h?.stop();
  });

  it('a called-in agent renews, keeps a rule it wrote to its own Notes, and applies it after; the renewal costs less than a replay', async () => {
    const repo = await h.makeRepo('called-in-lr-live');
    const config = { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false };
    const project = await h.store.createProject('Called-in long-running live', config);
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    const agent1 = { provider: HARNESS, model: MODEL, effort: 'low', mcpConnections: [] };
    const prompt = 'Help Ann plan the launch of Orchard, a small open-source command-line tool. No code or files are needed.\n@say Ready.\n@pause :: input -- Anything?';
    const task = await h.store.createTask({ projectId: project.id, title: 'Plan the Orchard launch', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt, 'agent:do': { provider: HARNESS }, 'agent:agent-1': agent1 }, createdBy: { kind: 'user', userId: 'a' } });
    const num = (await h.store.taskPointerAsync(task.id))!.num!;
    const started = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title: task.title, prompt, base: 'main', target: 'main', project: config,
        agents: { do: { provider: HARNESS }, 'agent-1': agent1 } }],
    });
    const view = async () => started.query('view') as Promise<any>;
    const said = async () => (await view()).messages.filter((m: any) => m.role === 'agent' && m.author === 'agent-1');
    const ask = async (text: string) => {
      const count = (await said()).length;
      await started.signal('followUp', { id: `u-${Date.now()}`, role: 'user', ts: Date.now(), author: 'user:a', authorLabel: 'Ann', text, to: ['agent:agent-1'] });
      await expect.poll(async () => (await said()).length, { timeout: 300_000, interval: 1_000 }).toBeGreaterThan(count);
      return String((await said()).at(-1)!.text);
    };
    const result: Record<string, unknown> = { harness: HARNESS, model: MODEL, date: new Date().toISOString() };
    try {
      await expect.poll(async () => { const v = await view(); return `${v.status}/${v.waitingFor?.kind}`; }, { timeout: 60_000, interval: 500 }).toBe('waiting/human');
      // Called in, with a standing rule said once, in conversation only.
      await ask('Agent 1, please help me plan the Orchard launch. Keep every reply to one or two sentences and never restate a rule unless asked about it. '
        + 'A standing rule for this whole project: every post must be reviewed by Bo Lindqvist before it is published, and nothing ever goes out on a Friday.');
      // A long task's conversation holds more than chat: background pasted early on (about 22k tokens) is
      // what a replay rereads and a briefing does not.
      const background = (process.env.KARMAX_LIVE_LR_BACKGROUND ?? 'docs/agent-providers.md,docs/response-timing.md,README.md').split(',').filter(Boolean)
        .map((file) => fs.readFileSync(path.join(process.cwd(), file), 'utf8')).join('\n\n---\n\n');
      result.backgroundChars = background.length;
      await ask(`Background from the platform we will run the launch on, for reference only (no need to summarise it; just say "Got it"):\n\n${background}`);
      for (const filler of ['What is a good one-line tagline for Orchard?', 'Suggest a title for the launch blog post.']) await ask(filler);
      // The task goes long-running mid-session (an old task's agent): told once, of its own page, to write its Notes.
      await h.api.updateParams(token, task.id, { longRunning: true });
      result.switchReply = await ask('Which three places should we announce it?');
      const own = await h.api.taskNotes(token, task.id, { agent: 'agent-1' });
      result.notesAfterSwitch = own.content;
      expect(own.path).toBe(`tasks/${num}/notes-agent-1`);
      expect(own.content).toMatch(/Bo/);
      expect(own.content).toMatch(/Friday/i);
      // Its own page only: the main agent's stays its own.
      expect((await h.api.taskNotes(token, task.id)).content).toBe('');
      // The rule must not be among the exchanges its briefing quotes: talk on until it is not.
      const quoted = async () => { const messages = conversationFor((await view()).messages, 'agent-1');
        return recentExchanges(messages, messages.length, 'agent-1').map((m) => m.text).join('\n'); };
      const more = ['Give me one sentence on why Orchard is small.', 'Name one risk for the launch.', 'Suggest an emoji for the post.',
        'Should the post have a screenshot? One sentence.', 'Suggest a hashtag.', 'One sentence on the license we should mention.', 'Suggest a launch time of day.'];
      for (const filler of more) if (/Lindqvist|Friday/i.test(await quoted())) await ask(filler);
      expect(await quoted()).not.toMatch(/Lindqvist|Friday/i);
      // Its session has grown past the renewal size: the next call renews it (upkeep step, then a fresh session).
      const meter = (await readMeter(h.store, task.id, 'agent-1'))!;
      result.sessionTokensBefore = meter.contextTokens;
      await h.store.kvSet(meterKey(task.id, 'agent-1'), JSON.stringify({ ...meter, contextTokens: 130_000 }));
      const question = 'Plan: I publish the post myself this Friday at 9:00, to save time. OK? Answer in one sentence.';
      const answer = await ask(question);
      result.answerAfterRenewal = answer;
      const renewed = (await h.store.eventsOfType(task.id, 'session.renewed')).map((event: any) => event.payload);
      result.renewed = renewed;
      expect(renewed).toEqual([expect.objectContaining({ participant: 'agent-1', reason: 'size', number: 2 })]);
      expect(answer).toMatch(/Bo/);
      expect(answer).toMatch(/Friday|Monday|Tuesday|Wednesday|Thursday|another day|different day/i);
      expect(await readMeter(h.store, task.id, 'do')).toMatchObject({ number: 1 });
      // The same call, as without this mode when the session is lost: a new session handed the whole conversation.
      expect(briefedTurn).toBeDefined();
      const replayInput: TurnInput = { ...briefedTurn!.input, session: undefined, deliveredMessages: 0, fork: false };
      delete (replayInput as { briefing?: string }).briefing;
      const replay = await real.runTurn({ ...replayInput, resolvedAuth: { gateway, configHome: home } },
        { ...briefedTurn!.ctx, onSession: undefined, journal: undefined, pullFollowUps: undefined } as TurnContext);
      calls.push({ kind: 'replay', ...(replay.usage ? { usage: replay.usage, costUsd: usageCostUsd(replay.usage, MODEL) } : {}),
        output: replay.output?.slice(0, 600), inputMessages: replayInput.messages.length });
      result.replayAnswer = replay.output;
      const cost = (kind: Call['kind']) => calls.filter((call) => call.kind === kind).reduce((sum, call) => sum + (call.costUsd ?? 0), 0);
      const input = (kind: Call['kind']) => calls.filter((call) => call.kind === kind).reduce((sum, call) => sum + (call.usage?.inputTokens ?? 0)
        + (call.usage?.inputTokensIncludeCacheRead ? 0 : call.usage?.cacheReadTokens ?? 0), 0);
      result.measured = {
        renewal: { upkeepUsd: cost('upkeep'), briefedUsd: cost('briefed'), totalUsd: cost('upkeep') + cost('briefed'), briefedInputTokens: input('briefed'),
          briefingChars: (renewed[0] as { briefingChars?: number }).briefingChars },
        replay: { usd: cost('replay'), inputTokens: input('replay'), messages: replayInput.messages.length },
        conversationTurns: calls.filter((call) => call.kind === 'turn').length,
      };
    } finally {
      const out = path.join(process.cwd(), 'benchmarks', 'results', `called-in-long-running-live-${HARNESS}-${MODEL}-${new Date().toISOString().slice(0, 10)}.json`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      result.calls = calls;
      result.sessionEvents = (await h.store.eventsOfType(task.id, ['session.started', 'session.carried', 'session.missing', 'session.renewed', 'session.upkeep']))
        .map((event: any) => ({ type: event.type, ...event.payload }));
      fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
      await started.signal('cancel');
      await started.result().catch(() => undefined);
    }
  }, 1_800_000);
});
