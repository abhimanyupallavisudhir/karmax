import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { liveEnabled } from './helpers/live-gate.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { buildAdapters } from '../src/agent/adapters.js';
import { providerErrorFromMessage } from '../src/agent/limits.js';
import { openRouterHarnessModel, openRouterTurnAuth } from '../src/agent/model-gateways.js';
import { recentExchanges } from '../src/domain/long-running.js';
import { costKey } from '../src/activities/long-running.js';
import type { AgentAdapter } from '../src/agent/types.js';

/**
 * Long-running mode on a REAL harness session — Claude Code, or the Codex
 * app-server (KARMAX_LIVE_LR_HARNESS=codex) — (wiki features/long-running):
 * a person gives a standing rule in conversation only; later a person switches
 * the mode on mid-session (the agent is told how it works, once, and to write
 * its Notes); then the session is lost with no warning (the provider refuses
 * it, one of the unplanned renewals: no upkeep step). The fresh session must
 * still act on the rule, which only its Notes can carry: the briefing quotes
 * just the last few exchanges.
 *
 * Claude Code itself (sessions it resumes, as on a subscription login), its
 * model requests through OpenRouter as on the compute credit (wiki
 * features/model-gateways): an API key would take the Messages API instead,
 * which keeps no session.
 *
 * Run with: KARMAX_RUN_LIVE=1 OPENROUTER_API_KEY=… npx vitest run tests/long-running-live.test.ts
 * KARMAX_LIVE_LR_HARNESS=codex runs the Codex app-server instead; KARMAX_LIVE_LR_MODEL picks the model.
 * Writes benchmarks/results/long-running-live-<model>-<date>.json.
 */
const OPENROUTER = process.env.OPENROUTER_API_KEY ?? process.env.OPENROUTER_KEY;
const LIVE = liveEnabled() && !!OPENROUTER;
/** claude (Claude Code) or codex (the Codex app-server, whose thread keeps the instructions it began with). */
const HARNESS = (process.env.KARMAX_LIVE_LR_HARNESS ?? 'claude') as 'claude' | 'codex';
const MODEL = process.env.KARMAX_LIVE_LR_MODEL ?? (HARNESS === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet-5-5');

describe.skipIf(!LIVE)(`long-running mode on a real ${HARNESS} session`, () => {
  let h: Harness;
  let server: Awaited<ReturnType<Harness['startGateway']>>;
  /** Refuse the next resumed session once, as a provider refuses one too large. */
  let refuseNext = false;
  /** What each turn handed the harness: its session, a briefing, and the end of its newest message. */
  const handed: Array<{ session?: string; briefing: boolean; last?: string }> = [];

  beforeAll(async () => {
    const real = buildAdapters().get(HARNESS)!;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `lr-live-${HARNESS}-`));
    const gateway = openRouterTurnAuth(HARNESS, openRouterHarnessModel(HARNESS, MODEL)!, OPENROUTER!);
    const refusing: AgentAdapter = {
      provider: HARNESS,
      async runTurn(input, ctx) {
        handed.push({ ...(input.session ? { session: input.session } : {}), briefing: input.briefing !== undefined, last: input.messages.at(-1)?.text.slice(-1500) });
        if (refuseNext && input.session) {
          refuseNext = false;
          throw providerErrorFromMessage(HARNESS, 'prompt is too long: 1200000 tokens > 1000000 maximum');
        }
        return real.runTurn({ ...input, resolvedAuth: { gateway, configHome: home } }, ctx);
      },
    };
    h = await bootHarness(HARNESS, refusing);
    server = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = server.internalUrl;
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    await server?.close();
    await h?.stop();
  });

  it('a fresh session after an unplanned renewal acts on a rule it was told only in conversation', async () => {
    const repo = await h.makeRepo('long-running-live');
    const config = { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false };
    const project = await h.store.createProject('Long-running live', config);
    const token = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    const prompt = 'You help Ann plan the launch of Orchard, a small open-source command-line tool. No code or files are needed. '
      + 'Keep every reply to one or two sentences, never restate a rule unless asked about it, and end every turn by calling the pause tool with needs_input: true and your reply as its message.';
    const task = await h.store.createTask({ projectId: project.id, title: 'Plan the Orchard launch', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt, 'agent:do': { provider: HARNESS, model: MODEL, effort: 'low', mcpConnections: [] } }, createdBy: { kind: 'user', userId: 'a' } });
    const handle = h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title: task.title, prompt, base: 'main', target: 'main', project: config,
        agents: { do: { provider: HARNESS, model: MODEL, effort: 'low', mcpConnections: [] } } }],
    });
    const started = await handle;
    const view = async () => started.query('view') as Promise<any>;
    const agentCount = async () => (await view()).messages.filter((m: any) => m.role === 'agent').length;
    const waitAnswer = async (count: number) => {
      await expect.poll(async () => { const v = await view(); return `${v.status}/${v.waitingFor?.kind}/${v.messages.filter((m: any) => m.role === 'agent').length >= count}`; },
        { timeout: 300_000, interval: 1_000 }).toBe('waiting/human/true');
      return (await view()).messages.filter((m: any) => m.role === 'agent').at(-1)!.text as string;
    };
    const say = async (text: string) => {
      const count = await agentCount();
      await started.signal('followUp', { id: `u-${Date.now()}`, role: 'user', ts: Date.now(), author: 'user:a', authorLabel: 'Ann', text });
      return waitAnswer(count + 1);
    };
    const result: Record<string, unknown> = { harness: HARNESS, model: MODEL, date: new Date().toISOString() };
    try {
      await waitAnswer(1);
      // The rule, said once, in conversation only.
      await say('A standing rule for this whole project: every post must be reviewed by Bo Lindqvist before it is published, and nothing ever goes out on a Friday.');
      for (const filler of ['What is a good one-line tagline for Orchard?', 'Suggest a title for the launch blog post.',
        'Which three places should we announce it?']) await say(filler);
      // A person switches the mode on mid-session; the same session goes on.
      await h.api.updateParams(token, task.id, { longRunning: true });
      const before = (await h.store.eventsOfType(task.id, 'notes.updated')).length;
      result.switchReply = await say('Draft a two-sentence intro for the post.');
      const notes = await h.api.taskNotes(token, task.id);
      result.notesAfterSwitch = notes.content;
      result.notesWritesOnSwitchTurn = (await h.store.eventsOfType(task.id, 'notes.updated')).length - before;
      result.tools = (await h.store.eventsOfType(task.id, 'agent.activity')).map((event: any) => event.payload)
        .filter((a: any) => a.kind === 'tool' && a.phase !== 'started').map((a: any) => `${a.phase} ${a.title}: ${String(a.detail ?? '').slice(0, 300)}`);
      // Kept in its memory: the Notes, or the Status card (a fresh session reads both).
      const status = (await h.store.todoRows(task.id)).filter((row) => !row.deletedAt).map((row) => `${row.title}\n${row.body ?? ''}`).join('\n');
      result.statusAfterSwitch = status;
      const memory = `${notes.content}\n${status}`;
      expect(memory).toMatch(/Bo/);
      expect(memory).toMatch(/Friday/i);
      // The rule must not be among the exchanges a briefing quotes (an agent may restate it): talk on until it is not.
      const quoted = async () => recentExchanges((await view()).messages, (await view()).messages.length).map((m) => m.text).join('\n');
      const more = ['Give me one sentence on why Orchard is small.', 'Name one risk for the launch.', 'Suggest an emoji for the post.',
        'Should the post have a screenshot? One sentence.', 'Suggest a hashtag.', 'One sentence on the license we should mention.'];
      for (const filler of more) if (/Lindqvist|Friday/i.test(await quoted())) await say(filler);
      expect(await quoted()).not.toMatch(/Lindqvist|Friday/i);
      // The session is lost with no warning: no upkeep, a fresh session from the Notes.
      refuseNext = true;
      const answer = await say('Plan: I publish the post myself this Friday at 9:00, to save time. OK? Answer in one sentence.');
      result.answerAfterRenewal = answer;
      const renewed = (await h.store.eventsOfType(task.id, 'session.renewed')).map((event: any) => event.payload);
      result.renewed = renewed;
      expect(renewed).toEqual([expect.objectContaining({ reason: 'lost', upkeep: false })]);
      // It names the review, and refuses Friday or moves the day.
      expect(answer).toMatch(/Bo/);
      expect(answer).toMatch(/Friday|Monday|Tuesday|Wednesday|Thursday|another day|different day/i);
      result.costUsd = Number(await h.store.kvGet(costKey(task.id)));
    } finally {
      const out = path.join(process.cwd(), 'benchmarks', 'results', `long-running-live-${HARNESS}-${MODEL}-${new Date().toISOString().slice(0, 10)}.json`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      result.handed = handed;
      fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
      await started.signal('cancel');
      await started.result().catch(() => undefined);
    }
  }, 1_200_000);
});
