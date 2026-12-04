/**
 * Long-running mode evaluation (README.md, wiki features/long-running): what a
 * turn of a long task costs and knows when its agent resumes an ever-growing
 * transcript, versus a fresh session briefed from its Notes — with and without
 * the history tools.
 *
 *   npx tsx scripts/long-running-eval/run.ts fetch   --task <id> --name ceo [--notes-page <projectId>:<path>] [--events-since <seq>]
 *   npx tsx scripts/long-running-eval/run.ts propose --name ceo
 *   npx tsx scripts/long-running-eval/run.ts run     --name ceo [--arms replay,brief,tools] [--model claude-opus-5-5] [--effort medium]
 *   npx tsx scripts/long-running-eval/run.ts summary --name ceo
 *
 * fetch reads a task's conversation, to-do list, prompt (and a wiki page to
 * stand for its Notes) from tavya with KARMAX_GATEWAY_URL / KARMAX_TOKEN into
 * data/<name>/ (git-ignored: it is a person's conversation). propose drafts
 * questions whose answers are only in the Notes or only in older history and
 * keeps those the text confirms. run asks each question as the newest message
 * of a turn, three ways, and appends each call to results/<name>.jsonl (a rerun resumes):
 *
 *  - replay: the whole conversation as one prompt — what a fresh session of a
 *    task NOT in long-running mode is sent (conversationToPromptText), e.g.
 *    after a login switch; its size is also what a resumed session rereads;
 *  - brief:  the fresh long-running session: system prompt with the Notes
 *    pinned, the briefing (to-do list + last exchanges) and the new message
 *    (briefingText, briefed — the code a real turn runs);
 *  - tools:  brief, plus search_history / read_history answered by the real
 *    TaskHistoryService over an in-memory store holding the conversation.
 *
 * Without Notes (--notes-page absent) run first makes them as a switch to the
 * mode would: the whole transcript plus the upkeep step's instruction, the
 * agent writing its Notes with update_notes; that step is measured too.
 * Cost is at the model's list price; "cold" counts every input token uncached
 * (a session's first request), "billed" what the API reported with caching.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { Store } from '../../src/store/db.js';
import { TaskHistoryService } from '../../src/platform/task-history.js';
import { SEARCH_HISTORY, READ_HISTORY, historyToolAnswer } from '../../src/domain/task-history.js';
import { briefingText, upkeepText, LONG_RUNNING_GUIDE, pageBodyOf } from '../../src/domain/long-running.js';
import { statusText } from '../../src/activities/long-running.js';
import { briefed, conversationToPromptText } from '../../src/agent/history.js';
import type { Message } from '../../src/domain/types.js';
import type { TodoRow } from '../../src/domain/todos.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name: string, fallback?: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const command = process.argv[2];
const name = arg('name') ?? 'task';
const dataDir = path.join(here, 'data', name);
const model = arg('model', 'claude-opus-5-5')!;
const effort = arg('effort', 'medium') as 'low' | 'medium' | 'high';
/** List prices per million tokens (input, cache write 5 min, cache read, output). */
const PRICES: Record<string, { input: number; write: number; read: number; output: number }> = {
  'claude-opus-5-5': { input: 4, write: 5, read: 0.2, output: 20 },
  'claude-sonnet-5-5': { input: 2, write: 2.5, read: 0.1, output: 10 },
};

async function tavya(route: string): Promise<any> {
  const base = process.env.KARMAX_GATEWAY_URL ?? 'https://tavya.io';
  const res = await fetch(`${base}${route}`, { headers: { authorization: `Bearer ${process.env.KARMAX_TOKEN}` } });
  if (!res.ok) throw new Error(`${route}: ${res.status} ${await res.text()}`);
  return res.json();
}
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8'));
const write = (file: string, value: unknown) => fs.writeFileSync(path.join(dataDir, file), JSON.stringify(value, null, 1));

// ── fetch ──
async function fetchTask() {
  const task = arg('task');
  if (!task) throw new Error('--task <id>');
  fs.mkdirSync(dataDir, { recursive: true });
  const conversation = await tavya(`/api/tasks/${task}/conversation`);
  const params = await tavya(`/api/tasks/${task}/params`);
  const todos = await tavya(`/api/tasks/${task}/todos`).catch(() => ({ items: [] }));
  write('conversation.json', conversation.messages);
  write('task.json', { id: task, num: params.num, title: params.title, prompt: params.params?.prompt ?? '', projectId: params.projectId });
  write('todos.json', todos.items ?? todos.todos ?? []);
  const page = arg('notes-page');
  if (page) {
    const [projectId, pagePath] = page.split(':');
    const wiki = await tavya(`/api/projects/${projectId}/wiki/page?path=${encodeURIComponent(pagePath!)}`);
    fs.writeFileSync(path.join(dataDir, 'notes.md'), pageBodyOf((wiki.page ?? wiki).content));
  }
  // The agent's steps since a seq (its tool output), for the history tools.
  const since = arg('events-since');
  if (since) {
    const events: any[] = [];
    let at = Number(since);
    for (;;) {
      const page = await tavya(`/api/tasks/${task}/events?since=${at}`);
      const list: any[] = Array.isArray(page) ? page : page.events ?? [];
      if (!list.length) break;
      events.push(...list.filter((event) => event.type === 'agent.activity'));
      at = list[list.length - 1].seq;
      if (list.length < 50) break;
    }
    write('steps.json', events);
  }
  console.log(`fetched ${conversation.messages.length} messages into ${dataDir}`);
}

// ── the arms ──
const client = new Anthropic({ maxRetries: 6 });

interface Call { arm: string; question?: string; inputTokens: number; cacheWrite: number; cacheRead: number; outputTokens: number;
  firstEventMs: number; totalMs: number; rounds: number; toolCalls: string[]; answer: string; coldUsd: number; billedUsd: number }

function price(usage: { input_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null; output_tokens: number }) {
  const p = PRICES[model] ?? PRICES['claude-opus-5-5']!;
  const write = usage.cache_creation_input_tokens ?? 0, hit = usage.cache_read_input_tokens ?? 0;
  const all = usage.input_tokens + write + hit;
  return { cold: (all * p.input + usage.output_tokens * p.output) / 1e6,
    billed: (usage.input_tokens * p.input + write * p.write + hit * p.read + usage.output_tokens * p.output) / 1e6 };
}

const HISTORY_TOOLS: Anthropic.Tool[] = [
  { name: 'search_history', description: SEARCH_HISTORY, input_schema: { type: 'object', properties: {
    query: { type: 'string' }, kind: { type: 'string', enum: ['message', 'step'] }, limit: { type: 'number' } }, required: ['query'] } },
  { name: 'read_history', description: READ_HISTORY, input_schema: { type: 'object', properties: {
    around: { type: 'string' }, before: { type: 'number' }, after: { type: 'number' }, last: { type: 'number' },
    ref: { type: 'string' }, offset: { type: 'number' } } } },
];
const NOTES_TOOL: Anthropic.Tool = { name: 'update_notes', description: 'Replace your Notes (markdown) with content.',
  input_schema: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'] } };

/** One turn: a streamed request per round until the model stops calling tools. */
async function turn(arm: string, system: Anthropic.TextBlockParam[], prompt: string, tools: Anthropic.Tool[],
  runTool: (name: string, input: any) => Promise<string>, question?: string): Promise<Call> {
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: [{ type: 'text', text: prompt, cache_control: { type: 'ephemeral' } }] }];
  const call: Call = { arm, ...(question ? { question } : {}), inputTokens: 0, cacheWrite: 0, cacheRead: 0, outputTokens: 0,
    firstEventMs: 0, totalMs: 0, rounds: 0, toolCalls: [], answer: '', coldUsd: 0, billedUsd: 0 };
  const started = Date.now();
  for (let round = 0; round < 10; round++) {
    const t0 = Date.now();
    let first = 0;
    // An answer is short; a turn that writes more has gone wrong (counted, not hidden).
    const stream = client.messages.stream({ model, max_tokens: 4_000, system, messages, output_config: { effort },
      ...(tools.length ? { tools } : {}) });
    stream.on('streamEvent', (event) => { if (!first && event.type === 'content_block_start') first = Date.now() - t0; });
    const message = await stream.finalMessage();
    if (round === 0) call.firstEventMs = first;
    call.rounds++;
    call.inputTokens += message.usage.input_tokens;
    call.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
    call.cacheRead += message.usage.cache_read_input_tokens ?? 0;
    call.outputTokens += message.usage.output_tokens;
    const cost = price(message.usage);
    call.coldUsd += cost.cold;
    call.billedUsd += cost.billed;
    messages.push({ role: 'assistant', content: message.content });
    const uses = message.content.filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use');
    call.answer = message.content.filter((block): block is Anthropic.TextBlock => block.type === 'text').map((block) => block.text).join('\n') || call.answer;
    if (message.stop_reason !== 'tool_use' || !uses.length) break;
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const use of uses) {
      call.toolCalls.push(`${use.name}(${JSON.stringify(use.input)})`);
      let content: string, error = false;
      try { content = await runTool(use.name, use.input); } catch (e) { content = String((e as Error).message); error = true; }
      results.push({ type: 'tool_result', tool_use_id: use.id, content, ...(error ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  call.totalMs = Date.now() - started;
  return call;
}

/** The system prompt every arm shares (the task's prompt and tavya's agent
 *  instructions are the same in both modes), and the long-running additions. */
function systemPrompt(task: { prompt: string }, longRunning: boolean, notes?: string, notesPath?: string): Anthropic.TextBlockParam[] {
  const base = `You are an agent of tavya working on this task.\n\n# Task\n${task.prompt}`;
  if (!longRunning) return [{ type: 'text', text: base, cache_control: { type: 'ephemeral' } }];
  return [{ type: 'text', text: `${base}${LONG_RUNNING_GUIDE}\n\n## Your Notes (wiki page ${notesPath ?? 'tasks/<num>/notes'}, as they stood when this session began)\n${notes || '(none yet)'}`,
    cache_control: { type: 'ephemeral' } }];
}

async function historyService(messages: Message[], steps: any[]) {
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  const project = await store.createProject('Eval');
  const task = await store.createTask({ projectId: project.id, title: name, workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: name } });
  await store.saveView(task.id, { taskId: task.id, title: name, workflow: 'software-dev', stage: 'do', status: 'running', messages, state: {} } as any);
  for (const event of steps) await store.appendEvent({ type: 'agent.activity', taskId: task.id, ts: event.ts, payload: event.payload });
  const service = new TaskHistoryService({ store, secrets: async () => ({ scrub: (text: string) => text, size: 0 }) });
  const scope = { named: task.id, tasks: [{ taskId: task.id }] };
  return async (tool: string, input: any) => tool === 'search_history'
    ? historyToolAnswer('search', await service.search(scope, input))
    : historyToolAnswer('read', await service.read(scope, input));
}

/** Did the answer give the expected fact? The keys first; else a judge reads it (words differ: "2 h 40 min" / "2:40"). */
async function judge(question: string, keys: string[], answer: string): Promise<{ pass: boolean; by: 'keys' | 'judge' }> {
  if (keys.some((key) => answer.toLowerCase().includes(key.toLowerCase()))) return { pass: true, by: 'keys' };
  const message = await client.messages.create({ model, max_tokens: 2_000, output_config: { effort: 'low', format: { type: 'json_schema',
    schema: { type: 'object', additionalProperties: false, required: ['correct'], properties: { correct: { type: 'boolean' } } } } },
    messages: [{ role: 'user', content: `Question: ${question}\nThe right answer contains: ${keys.join(' or ')}\n\nAnswer given:\n${answer.slice(0, 6_000)}\n\n`
      + 'Does the answer state that fact (any wording, units or format)? An answer that says it does not know, or gives another value, is not correct.' }] });
  const text = message.content.find((block): block is Anthropic.TextBlock => block.type === 'text')?.text ?? '{}';
  return { pass: !!JSON.parse(text).correct, by: 'judge' };
}

async function run() {
  const task = read('task.json');
  const conversation: Message[] = read('conversation.json');
  const todos: TodoRow[] = read('todos.json');
  const steps: any[] = fs.existsSync(path.join(dataDir, 'steps.json')) ? read('steps.json') : [];
  const questions: Array<{ id: string; kind: string; question: string; keys: string[] }> = read('questions.json');
  const arms = (arg('arms', 'replay,brief,tools')!).split(',');
  const notesPath = `tasks/${task.num}/notes`;
  const noTools = async () => { throw new Error('no tools'); };
  // One line per call, so an interrupted run resumes where it stopped.
  fs.mkdirSync(path.join(here, 'results'), { recursive: true });
  const out = path.join(here, 'results', `${name}.jsonl`);
  const done = new Set(fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean)
    .map((line) => { const call = JSON.parse(line); return `${call.question ?? ''}/${call.arm}`; }) : []);
  const record = (call: object) => fs.appendFileSync(out, `${JSON.stringify(call)}\n`);
  // Said to every arm: answer only. An arm without tools is told so — its
  // Notes and briefing name search_history, and a model told of a tool it
  // lacks writes the calls out as text until its output runs out.
  const instruction = (tools: boolean) => tools
    ? 'Answer the newest message from what you know and your tools; do not start other work.'
    : 'You have no tools in this turn: answer the newest message from what is in your context, and say so if it is not there; do not start other work.';

  // Notes: the page that stands for them, or written as a switch to the mode writes them.
  const given = path.join(dataDir, 'notes.md'), generated = path.join(dataDir, 'notes.generated.md');
  let notes = fs.existsSync(given) ? fs.readFileSync(given, 'utf8') : fs.existsSync(generated) ? fs.readFileSync(generated, 'utf8') : '';
  if (!notes) {
    const switchStep = await turn('switch', systemPrompt(task, false), `${conversationToPromptText(conversation)}\n\n${upkeepText('switched', true)}`,
      [NOTES_TOOL], async (_tool, input) => { notes = String(input.content ?? ''); return 'Saved.'; });
    fs.writeFileSync(generated, notes);
    record({ ...switchStep, notesChars: notes.length });
    console.log(`switch step: ${notes.length} characters of Notes, $${switchStep.coldUsd.toFixed(3)} cold`);
  }
  const status = statusText(todos);
  const tools = arms.includes('tools') ? await historyService(conversation, steps) : noTools;

  for (const q of questions) {
    for (const arm of arms) {
      if (done.has(`${q.id}/${arm}`)) continue;
      const asked: Message = { id: `u-eval-${q.id}`, role: 'user', text: `Owner: ${q.question}\n\n(${instruction(arm === 'tools')})`, author: 'user:owner', authorLabel: 'Owner', ts: Date.now() };
      const all = [...conversation, asked];
      let call: Call;
      let sizes: Record<string, number>;
      if (arm === 'replay') {
        const prompt = conversationToPromptText(all);
        sizes = { promptChars: prompt.length };
        call = await turn('replay', systemPrompt(task, false), prompt, [], noTools, q.id);
      } else {
        const briefing = briefingText({ status, messages: all, boundary: conversation.length, number: 2, reason: 'size' });
        const prompt = conversationToPromptText(briefed({ messages: all, deliveredMessages: conversation.length, briefing }));
        sizes = { promptChars: prompt.length, notesChars: notes.length, statusChars: status.length };
        call = await turn(arm, systemPrompt(task, true, notes, notesPath), prompt, arm === 'tools' ? HISTORY_TOOLS : [], arm === 'tools' ? tools : noTools, q.id);
      }
      const verdict = await judge(q.question, q.keys, call.answer);
      record({ ...call, kind: q.kind, keys: q.keys, ...verdict, ...sizes, model, effort });
      console.log(`${q.id} ${arm}: ${verdict.pass ? 'PASS' : 'fail'} (${verdict.by}) in=${call.inputTokens + call.cacheWrite + call.cacheRead} out=${call.outputTokens} first=${call.firstEventMs}ms $${call.coldUsd.toFixed(3)} cold tools=${call.toolCalls.length}`);
    }
  }
  console.log(`wrote ${out}`);
}

// ── propose ──
const QUESTIONS_SCHEMA = { type: 'object', additionalProperties: false, required: ['questions'], properties: { questions: { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['question', 'keys'],
  properties: { question: { type: 'string' }, keys: { type: 'array', items: { type: 'string' } } } } } } };

async function proposeFrom(source: string, about: string): Promise<Array<{ question: string; keys: string[] }>> {
  const message = await client.messages.create({ model, max_tokens: 8_000, output_config: { effort: 'low', format: { type: 'json_schema', schema: QUESTIONS_SCHEMA } },
    messages: [{ role: 'user', content: `${source}\n\n---\nWrite 16 factual questions a person might later ask the agent of this task about ${about}. `
      + 'Each must have one short, distinctive answer that appears verbatim in the text above: a task number like "#1144", a figure like "13.5 s", '
      + 'a name or a decision. keys: 1–3 verbatim strings, any of which in an answer shows it is right (prefer task numbers and figures). '
      + 'Avoid questions whose answer is a common word.' }] });
  const text = message.content.find((block): block is Anthropic.TextBlock => block.type === 'text')?.text ?? '{"questions":[]}';
  return JSON.parse(text).questions;
}

async function propose() {
  const conversation: Message[] = read('conversation.json');
  const notes = fs.existsSync(path.join(dataDir, 'notes.md')) ? fs.readFileSync(path.join(dataDir, 'notes.md'), 'utf8') : '';
  const todos: TodoRow[] = read('todos.json');
  const everything = conversation.map((m) => m.text).join('\n').toLowerCase();
  const briefing = briefingText({ status: statusText(todos), messages: conversation, boundary: conversation.length, number: 2, reason: 'size' }).toLowerCase();
  const kept: Array<{ id: string; kind: string; question: string; keys: string[] }> = [];
  const has = (text: string, keys: string[]) => keys.some((key) => text.includes(key.toLowerCase()));
  // In the Notes and not in what else a fresh session is given (the briefing);
  // `notes-only` when the conversation never says it either.
  if (notes) for (const q of await proposeFrom(notes, 'its plan and open threads'))
    if (q.keys.every((key) => notes.toLowerCase().includes(key.toLowerCase())) && !has(briefing, q.keys))
      kept.push({ id: `notes-${kept.length + 1}`, kind: has(everything, q.keys) ? 'notes+history' : 'notes-only', ...q });
  // Only in older history: in the oldest 70% of the conversation, not in the Notes or the briefing.
  const older = conversation.slice(0, Math.floor(conversation.length * 0.7));
  let chunk = '';
  for (const m of older) { if (chunk.length > 300_000) break; chunk += `${m.role === 'agent' ? 'assistant' : 'user'}: ${m.text}\n\n`; }
  for (const q of await proposeFrom(chunk, 'what happened earlier in this task'))
    if (q.keys.every((key) => chunk.toLowerCase().includes(key.toLowerCase())) && !has(notes.toLowerCase(), q.keys) && !has(briefing, q.keys))
      kept.push({ id: `history-${kept.length + 1}`, kind: 'history-only', ...q });
  write('questions.proposed.json', kept);
  console.log(`kept ${kept.length} questions: data/${name}/questions.proposed.json (review, then save the chosen ones as questions.json)`);
}

// ── summary ──
function summary() {
  const file = path.join(here, 'results', `${name}.jsonl`);
  const calls = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const median = (xs: number[]) => { const v = [...xs].sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)]! : 0; };
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  console.log(`| ${name} | turns | input tokens (median) | output | first event (median) | cold $/turn | billed $/turn | tool calls |`);
  console.log('|---|---|---|---|---|---|---|---|');
  for (const arm of ['switch', 'replay', 'brief', 'tools']) {
    const of = calls.filter((call) => call.arm === arm);
    if (!of.length) continue;
    const input = of.map((call) => call.inputTokens + call.cacheWrite + call.cacheRead);
    console.log(`| ${arm} | ${of.length} | ${Math.round(median(input)).toLocaleString('en')} | ${Math.round(mean(of.map((c) => c.outputTokens)))} | ${(median(of.map((c) => c.firstEventMs)) / 1000).toFixed(1)} s | $${mean(of.map((c) => c.coldUsd)).toFixed(3)} | $${mean(of.map((c) => c.billedUsd)).toFixed(3)} | ${mean(of.map((c) => c.toolCalls.length)).toFixed(1)} |`);
  }
  const kinds = [...new Set(calls.filter((call) => call.kind).map((call) => call.kind))];
  console.log(`\n| correct | ${kinds.join(' | ')} |\n|---|${kinds.map(() => '---').join('|')}|`);
  for (const arm of ['replay', 'brief', 'tools']) {
    const cells = kinds.map((kind) => { const of = calls.filter((call) => call.arm === arm && call.kind === kind); return `${of.filter((call) => call.pass).length}/${of.length}`; });
    if (calls.some((call) => call.arm === arm)) console.log(`| ${arm} | ${cells.join(' | ')} |`);
  }
}

if (command === 'fetch') await fetchTask();
else if (command === 'summary') summary();
else if (command === 'propose') await propose();
else if (command === 'run') await run();
else console.log('commands: fetch | propose | run | summary (see the header of this file)');
