#!/usr/bin/env node
// Builds the canary's long conversation (wiki ops/canary): one task in the
// canary organization's "Chat history" project with thousands of agent steps
// over hundreds of turns, as the organization CEO's conversation had when the
// per-step index (#1105) failed on it. Built once and kept: every run reads it
// as Chat does (scenario chat-history). Resumable: run it again and it goes on
// from the turns the task already has.
//
//   CANARY_TOKEN=tvp_… node scripts/canary/fixtures.mjs chat --url https://staging.tavya.io
//
// Each turn asks the agent to run seven tiny shell commands, one tool call
// each, then answer the turn's number: about eight steps a turn. It costs about
// $3 of Claude Haiku and two hours of a small E2B computer.
import { Api, agentMessages, describeView, fail, sleep, textOf } from './lib.mjs';
import { CANARY_ORG, CHAT_FIXTURE, CHAT_FIXTURE_TITLE, COMPUTER, MODELS } from './config.mjs';

const COMMANDS = 7;
const prompt = (turn) => `Turn ${turn}. Run these ${COMMANDS} commands with your shell tool, one tool call each, in order: ${
  Array.from({ length: COMMANDS }, (_, i) => `\`echo ${turn}.${i + 1}\``).join(', ')}. Then reply with only the number ${turn}.`;

async function counts(api, taskId) {
  let before = Date.now() + 60_000, turns = [];
  for (let page = 0; page < 50; page++) {
    const read = await api.get(`/api/tasks/${taskId}/events?turns=300&before=${before}`);
    turns = turns.concat(read.turns ?? []);
    if (!read.turnsFrom) break;
    before = read.turnsFrom;
  }
  const unique = [...new Map(turns.map((turn) => [turn.turn, turn])).values()];
  return { turns: unique.length, steps: unique.reduce((sum, turn) => sum + Number(turn.steps ?? 0), 0) };
}

export async function buildChat({ url }, env = process.env, log = console.log) {
  const api = new Api({ url, token: env.CANARY_TOKEN });
  const org = (await api.get('/api/organizations')).find((candidate) => candidate.slug === CANARY_ORG.slug) ?? fail('no canary organization: run setup.mjs');
  const project = (await api.get(`/api/organizations/${org.id}/projects`)).find((candidate) => candidate.name === 'Chat history') ?? fail('no Chat history project');
  const listed = await api.get(`/api/projects/${project.id}/tasks`);
  let task = (Array.isArray(listed) ? listed : listed?.tasks ?? []).find((candidate) => candidate.title === CHAT_FIXTURE_TITLE);
  let turn = 1;
  if (!task) {
    task = await api.post(`/api/projects/${project.id}/tasks`, { title: CHAT_FIXTURE_TITLE, prompt: prompt(1),
      params: { 'agent:do': { ...MODELS.claude, mcpConnections: [] }, computer: COMPUTER } });
    log(`created ${task.id}`);
  } else {
    turn = agentMessages((await api.get(`/api/tasks/${task.id}?messages=5`)).messages).length ? (await counts(api, task.id)).turns + 1 : 1;
    log(`continuing ${task.id} at turn ${turn}`);
  }
  for (;; turn++) {
    if (turn > 1) await api.post(`/api/tasks/${task.id}/signal`, { signal: 'followUp', text: prompt(turn), role: 'do' });
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      await sleep(4_000);
      const view = await api.get(`/api/tasks/${task.id}?messages=4`);
      const last = agentMessages(view.messages).at(-1);
      if (view.status !== 'active' && last && textOf(last).trim().startsWith(String(turn))) break;
      if (['failed', 'cancelled'].includes(view.status)) fail(`the fixture task ${view.status}: ${describeView(view)}`);
      if (Date.now() > deadline) { log(`turn ${turn} did not answer in 10 min (${describeView(view)}); going on`); break; }
    }
    if (turn % 20 === 0) {
      const now = await counts(api, task.id);
      log(`turn ${turn}: ${now.turns} turns, ${now.steps} steps`);
      if (now.turns >= CHAT_FIXTURE.minTurns + 10 && now.steps >= CHAT_FIXTURE.minSteps + 200) return { taskId: task.id, ...now };
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [what, flag, url] = process.argv.slice(2);
  if (what !== 'chat' || flag !== '--url' || !url) { console.error('usage: fixtures.mjs chat --url <instance>'); process.exit(2); }
  try { console.log(JSON.stringify(await buildChat({ url }))); } catch (error) { console.error(error.message); process.exit(1); }
}
