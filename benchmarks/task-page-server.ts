// Server time of every read a task page makes, for a task the size of
// pramana#335 (56 messages, ~220 KB of Markdown; 29 turns, 1,735 steps and
// 6 MB of events; 10 Status items), on the real gateway and store: PostgreSQL
// when KARMAX_BENCH_POSTGRES_URL names a disposable database (its schema is
// dropped), else SQLite in memory. No network, no browser: what the server
// adds to a page load, per route, p50/p95 over --runs reads.
//
// Run: KARMAX_BENCH_POSTGRES_URL=postgres://… npx tsx benchmarks/task-page-server.ts [--runs 30] [--json out.json]
import fs from 'node:fs';
import { Pool } from 'pg';
import type { Message, TaskView } from '../src/domain/types.js';
import { Store } from '../src/store/db.js';
import { hostedGateway } from '../tests/helpers/browser.js';

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1]! : fallback; };
const RUNS = Number(arg('runs', '30'));
const postgres = process.env.KARMAX_BENCH_POSTGRES_URL;

function answer(i: number): string {
  const para = `The estimate for case ${i} follows from $\\sum_{k=1}^{n} k^2$ and the bound below, checked against the corpus. `.repeat(10);
  return [`## Result ${i}`, para, '```python', ...Array.from({ length: 30 }, (_, l) => `weight[${l}] = math.log(count[${l}] + 1) / total  # case ${i}`), '```', para].join('\n');
}

async function main() {
  if (postgres) {
    const admin = new Pool({ connectionString: postgres });
    await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await admin.end();
  }
  const g = await hostedGateway(() => ({}), postgres ? { store: ({ hosted }) => Store.create(postgres, { hosted }) } : {});
  try {
    const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: 'correct horse battery staple 42', organization: 'Acme' });
    const signIn = await fetch(`${g.url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: g.url, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.test', password: 'correct horse battery staple 42' }) });
    const cookie = signIn.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${g.url}${path}`, { method, headers: { cookie, origin: g.url, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
      return { bytes: text.length, json: text ? JSON.parse(text) : null };
    };
    const project = (await call('POST', `/api/organizations/${organization.id}/projects`, { name: 'Pramana' })).json;
    const task = await g.store.createTask({ projectId: project.id, title: 'A long-running analysis', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'Question 0' }, createdBy: user.id } as never);
    await g.store.numberTask(task.id);
    const T0 = Date.now() - 2 * 86_400_000;
    const messages = Array.from({ length: 56 }, (_, i): Message => (i % 2
      ? { id: `a${i}`, role: 'agent', text: answer(i), ts: T0 + i * 3_600_000 }
      : { id: `m${i}`, role: 'user', text: `Question ${i}: ${'please look at the next case and say what changed. '.repeat(24)}`, ts: T0 + i * 3_600_000 }) as Message);
    await g.store.saveView(task.id, { taskId: task.id, title: 'A long-running analysis', workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human' }, messages, transcripts: [{ role: 'do', label: 'Do agent', messages }],
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1 } as TaskView);
    let events = 0;
    for (let turn = 0; turn < 29; turn++) {
      const ts = T0 + (2 * turn + 1) * 3_600_000 - 1_800_000;
      const step = (id: string, at: number, phase: string, extra: Record<string, unknown> = {}) => { events++; return g.store.appendEvent({ type: 'agent.activity', taskId: task.id, ts: at,
        payload: { id, kind: 'command', phase, title: `step ${id}`, role: 'do', attempt: 1, turnId: `t${turn}`, ...extra } }); };
      await step('turn', ts, 'started', { kind: 'turn', title: 'Agent started working' });
      for (let s = 0; s < 58; s++) {
        await step(`s${s}`, ts + s * 1000, 'started');
        await step(`s${s}`, ts + s * 1000 + 500, 'completed', { detail: `output line of step ${s}\n`.repeat(40) });
      }
      await step('turn', ts + 70_000, 'completed', { kind: 'turn', title: 'Agent finished' });
      for (const type of ['turn.result', 'view.updated', 'conversation.message', 'world.parked']) { events++; await g.store.appendEvent({ type, taskId: task.id, ts: ts + 71_000, payload: { role: 'do' } }); }
    }
    for (let i = 0; i < 10; i++) await call('POST', `/api/tasks/${task.id}/status`, { id: `item${i}`, section: i < 6 ? 'work' : 'info', title: `Item ${i}`,
      body: 'Details of the work and its evidence. '.repeat(50), ...(i < 6 ? { status: 'working' } : {}) }).catch(() => undefined);

    const id = encodeURIComponent(task.id);
    const routes: Array<[string, string]> = [
      ['view (before: newest 100)', `/api/tasks/${id}?messages=100`],
      ['view (after: ≤40,000 chars)', `/api/tasks/${id}?messages=100&chars=40000`],
      ['events?steps=300', `/api/tasks/${id}/events?steps=300`],
      ['widgets', `/api/tasks/${id}/widgets`],
      ['sessions?metadata=1', `/api/tasks/${id}/sessions?metadata=1`],
      ['attempts', `/api/tasks/${id}/attempts`],
      ['status', `/api/tasks/${id}/status`],
      ['explanations', `/api/tasks/${id}/explanations`],
      ['transcript (earlier)', `/api/tasks/${id}/transcript?role=do&before=47&limit=200&chars=120000`],
    ];
    const results: Record<string, { p50: number; p95: number; max: number; bytes: number }> = {};
    for (const [name, path] of routes) {
      const times: number[] = [];
      let bytes = 0;
      await call('GET', path); // warm
      for (let r = 0; r < RUNS; r++) {
        const began = performance.now();
        bytes = (await call('GET', path)).bytes;
        times.push(performance.now() - began);
      }
      times.sort((a, b) => a - b);
      const q = (p: number) => Math.round(times[Math.min(times.length - 1, Math.ceil(p * times.length) - 1)]! * 10) / 10;
      results[name] = { p50: q(0.5), p95: q(0.95), max: Math.round(times.at(-1)! * 10) / 10, bytes };
    }
    const report = { store: postgres ? 'postgres' : 'sqlite', runs: RUNS, task: { messages: messages.length, chars: messages.reduce((s, m) => s + m.text.length, 0), events }, routes: results };
    console.table(Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { 'p50 ms': v.p50, 'p95 ms': v.p95, 'max ms': v.max, 'KB': Math.round(v.bytes / 1024) }])));
    console.log(JSON.stringify(report.task));
    const out = arg('json', '');
    if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  } finally {
    await g.close();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
