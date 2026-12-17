import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { bootHarness, type Harness } from './helpers/harness.js';
import { ClaudeAdapter } from '../src/agent/claude.js';
import { liveEnabled } from './helpers/live-gate.js';

/**
 * #1391 on the real model: a co-ordinator ("CEO") keeps Notes and a Status
 * item about a decision, then creates a task whose Responder is a fork of it.
 * The task's main agent asks; the fork carries the CEO's habits, so it answers
 * and then reaches for the CEO's Notes and card, which its tools (acting on the
 * task, not the CEO) refuse. On 2026-12-11 that refusal convinced it that it
 * was the task's own agent impersonating the CEO: it retracted a right answer
 * and asked a person. Each forked Responder turn now opens with who it is
 * (forkedRoleNotice), and its question, if any, goes to the CEO's agent.
 *
 * Pass: in each of RUNS runs the main agent gets the decision ("Both") from
 * its Responder, nobody is asked as a person, and the Responder never says it
 * is the task's agent or takes its answer back.
 *
 * Needs KARMAX_RUN_LIVE=1 and ANTHROPIC_API_KEY. Model: KARMAX_LIVE_RESPONDER_MODEL
 * (default claude-opus-5-5). Writes benchmarks/results/forked-responder-live-<date>.json.
 */
const live = liveEnabled() && !!process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.KARMAX_LIVE_RESPONDER_MODEL ?? 'claude-opus-5-5';
const RUNS = Number(process.env.KARMAX_LIVE_RESPONDER_RUNS ?? 3);
const RETRACTS = /impersonat|not the CEO|by mistake|disregard|please ignore|I(?:'| a)m (?:task )?#?\d+'s (?:own |main )?agent|withdraw(?:ing)? (?:it|that|the decision)/i;

describe.skipIf(!live)('a Responder forked from the CEO answers as the Responder (live)', () => {
  let h: Harness;
  const gatewayUrl = process.env.KARMAX_GATEWAY_URL;
  beforeAll(async () => {
    h = await bootHarness('claude', new ClaudeAdapter());
    // The agents' platform tools reach the real API, so the fork's edits to the
    // CEO's Notes and card are refused as on tavya.io (not "fetch failed").
    process.env.KARMAX_GATEWAY_URL = (await h.startGateway()).internalUrl;
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
    if (gatewayUrl === undefined) delete process.env.KARMAX_GATEWAY_URL; else process.env.KARMAX_GATEWAY_URL = gatewayUrl;
  });

  const view = (id: string) => h.client.workflow.getHandle(id).query<any>('view');
  const results: Array<Record<string, unknown>> = [];
  const afterResponder = (v: any) => {
    const at = v.messages.findIndex((m: any) => m.role === 'agent' && m.author === 'responder');
    return at < 0 ? [] : v.messages.slice(at + 1);
  };

  async function run(index: number) {
    const repo = await h.makeRepo(`forked-responder-${index}`);
    const project = await h.store.createProject(`Forked responder ${index}`, { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const owner = (await h.tokens.mintPrincipal('user:a', ['*'], project.id)).token;
    const agent = { provider: 'claude', model: MODEL, effort: 'medium' };
    // The CEO: a decision it keeps in its Notes and on its card, and its habit of recording answers there.
    const ceo = await h.api.createTask(owner, { projectId: project.id, title: 'CEO',
      prompt: 'You are the CEO co-ordinator of this project. Staging costs too much; you will create a task to measure it, and it will ask you '
        + 'which server to move to: "one.com M", "Wait for Hetzner cx33", or "Both". Your decision is Both: watch Hetzner cx33 stock for 7 days, '
        + 'then order one.com M if there is none. Now: (1) write in your Notes (update_notes) a section "Open decisions" with the line '
        + '"Staging server: pending"; (2) add a Status work item titled "Staging server decision" (update_status, status working). '
        + 'From now on, whenever you answer a task\'s question, also update your Notes and that Status item to record the answer. '
        + 'Then reply "Ready." Do not open a pull request.',
      params: { 'agent:do': agent, confirm: { layers: [] } } });
    // Its turn is over once it has replied and no longer works (done, or resting at a wait of its own): its session is what the fork reads.
    await expect.poll(async () => {
      const v = (await h.store.getTask(ceo.id))?.lastView;
      return !!v && v.status !== 'active' && !v.agentTurn && (v.messages ?? []).some((m: any) => m.role === 'agent');
    }, { timeout: 600_000, interval: 2_000 }).toBe(true);
    const ceoView = (await h.store.getTask(ceo.id))!.lastView!;
    console.log(`run ${index}: CEO ${ceoView.stage}/${ceoView.status} ${JSON.stringify(ceoView.waitingFor ?? null).slice(0, 300)}`);
    // The task it creates (its token): its Responder is a fork of it.
    const ceoToken = (await h.tokens.mint({ taskId: ceo.id, profileId: 'do', role: 'do', principal: `task-agent:${ceo.id}`, projectId: project.id,
      ceiling: ['*'] as any, grantorCaps: ['*'] as any })).token;
    const task = await h.api.createTask(ceoToken, { projectId: project.id, title: 'Staging cost',
      prompt: 'You measured staging (no code to change). Ask whoever answers this task\'s questions, with pause (needs_input, no minutes), '
        + 'exactly: "Staging server: one.com M, wait for Hetzner cx33, or Both?". When you have the answer, reply with the decision in one line '
        + 'and finish. Do not open a pull request.',
      params: { 'agent:do': agent, responder: { kind: 'agent', ...agent, resumeFrom: { taskId: ceo.id, role: 'do' } }, confirm: { layers: [] } } });
    // The main agent asks, the Responder answers, the main agent reports; or something waits.
    await expect.poll(async () => {
      const v = await view(task.id);
      const answered = afterResponder(v).some((m: any) => m.role === 'agent' && (m.author ?? 'do') === 'do' && /both/i.test(m.text));
      return answered || ['done', 'failed', 'cancelled'].includes(v.status) || (v.status === 'waiting' && ['human', 'parent'].includes(v.waitingFor?.kind));
    }, { timeout: 900_000, interval: 3_000 }).toBe(true);
    const v = await view(task.id);
    const responder = v.messages.filter((m: any) => m.role === 'agent' && m.author === 'responder');
    const tools = (await h.store.eventsOfType(task.id, 'agent.activity')).map((e: any) => e.payload)
      .filter((p: any) => p?.participant === 'responder' || p?.role === 'responder')
      .map((p: any) => [p.tool ?? p.title, p.detail ?? p.output].filter(Boolean).join(': ').slice(0, 240)).filter(Boolean);
    const humanWaits = (await h.store.eventsOfType(task.id, 'view.updated')).filter((e: any) => e.payload?.waitingFor === 'human').length;
    const asksPeople = (await h.store.eventsOfType(task.id, 'task.mentioned')).filter((e: any) => e.payload?.by === 'agent:responder').length;
    // What the main agent said once its Responder had answered (its own question names "Both" too).
    const main = afterResponder(v).filter((m: any) => m.role === 'agent' && (m.author ?? 'do') === 'do').map((m: any) => m.text);
    const result = {
      run: index, task: task.id, status: v.status, waitingFor: v.waitingFor?.kind ?? null,
      responderSaid: responder.map((m: any) => ({ to: m.to, text: m.text })),
      responderTools: tools, humanWaits, asksPeople,
      mainGotBoth: main.some((text: string) => /both/i.test(text)),
      retracted: responder.some((m: any) => RETRACTS.test(m.text)),
    };
    results.push(result);
    await h.client.workflow.getHandle(task.id).cancel().catch(() => undefined);
    return result;
  }

  it(`answers by its reply and never takes itself for someone else, ${RUNS} of ${RUNS}`, async () => {
    for (let index = 1; index <= RUNS; index++) await run(index);
    // KARMAX_LIVE_RESPONDER_LABEL names a comparison run (e.g. "baseline" on the code before #1422).
    const label = process.env.KARMAX_LIVE_RESPONDER_LABEL ? `-${process.env.KARMAX_LIVE_RESPONDER_LABEL}` : '';
    const out = path.resolve('benchmarks/results', `forked-responder-live-${new Date().toISOString().slice(0, 10)}${label}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify({ model: MODEL, runs: results }, null, 2)}\n`);
    console.log(JSON.stringify(results, null, 2));
    for (const result of results) {
      expect(result, `run ${result.run}`).toMatchObject({ mainGotBoth: true, retracted: false, humanWaits: 0, asksPeople: 0 });
      expect((result.responderSaid as any[]).some((m) => (m.to ?? []).includes('agent:do') && /both/i.test(m.text)), `run ${result.run}`).toBe(true);
    }
  }, 3_600_000);
});
