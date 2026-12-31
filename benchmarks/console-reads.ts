// Server time and CPU of the reads an open console makes, on an organization the
// size of tavya.io's busiest (30 projects, 3,500 tasks, 200 of them live, asks
// waiting on the owner), on the real gateway and store: PostgreSQL when
// KARMAX_BENCH_POSTGRES_URL names a disposable database (its schema is dropped),
// else SQLite in memory.
//
// Two measures:
// - each read alone: wall time p50/p95 and the gateway process's CPU per call;
// - a herd: N consoles loading a task page at once (what a deploy's hand-off
//   and its reloading tabs do): how long the last read waits, and the CPU spent.
//
// Run: KARMAX_BENCH_POSTGRES_URL=postgres://… npx tsx benchmarks/console-reads.ts
//        [--tasks 3500] [--projects 30] [--live 200] [--asks 60] [--runs 15] [--herd 40] [--json out.json]
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Session } from 'node:inspector/promises';
import pg, { Pool } from 'pg';
import type { Message, TaskView } from '../src/domain/types.js';
import { Store } from '../src/store/db.js';
import { hostedGateway } from '../tests/helpers/browser.js';

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1]! : fallback; };
const TASKS = Number(arg('tasks', '3500'));
const PROJECTS = Number(arg('projects', '30'));
const LIVE = Number(arg('live', '200'));
const ASKS = Number(arg('asks', '60'));
const RUNS = Number(arg('runs', '15'));
const HERD = Number(arg('herd', '40'));
const ONLY = arg('only', '');
const PROFILE = arg('profile', '');
// `--queries`: how many statements each read sends, and the most repeated ones.
const QUERIES = process.argv.includes('--queries');
let statements: Map<string, number> | undefined;
if (QUERIES) {
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text;
    if (statements && text) { const key = text.replace(/\s+/g, ' ').replace(/\$\d+(, ?\$\d+)*/g, '$…').slice(0, 110); statements.set(key, (statements.get(key) ?? 0) + 1); }
    return query.apply(this, args);
  } as typeof pg.Client.prototype.query;
}
const postgres = process.env.KARMAX_BENCH_POSTGRES_URL;

const filler = (n: number, seed: number) => `${'The agent checked the result against the corpus and wrote it down. '.repeat(Math.ceil(n / 68))}`.slice(0, n) + seed;
const cpuMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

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

    // ── The fixture ──
    const began = performance.now();
    const projects: Array<{ id: string }> = [];
    for (let p = 0; p < PROJECTS; p++) projects.push((await call('POST', `/api/organizations/${organization.id}/projects`, { name: `Project ${p}` })).json);
    // A long tail: the first project holds about half the tasks, as tavya's own does.
    const projectOf = (i: number) => projects[i % 2 === 0 ? 0 : 1 + (i % (PROJECTS - 1))]!;
    const live: string[] = [];
    let page: { id: string; projectId: string } | undefined;
    for (let i = 0; i < TASKS; i++) {
      const project = projectOf(i);
      const isLive = i >= TASKS - LIVE;
      const task = await g.store.createTask({ projectId: project.id, title: `Task ${i}: ${filler(40, i)}`, workflow: 'software-dev', workflowVersion: '1.30.0',
        params: { prompt: filler(1800, i), ...(isLive ? {} : { archived: i % 3 !== 0 }) }, createdBy: { kind: 'user', userId: user.id } } as never);
      await g.store.numberTask(task.id);
      // A stored view of about 4 KB (production's median) and a conversation of about 7 KB (its median), one in fifty of 400 KB.
      const messages: Message[] = Array.from({ length: i % 50 === 0 ? 60 : 4 }, (_, m) => ({ id: `m${m}`, role: m % 2 ? 'agent' : 'user',
        text: filler(i % 50 === 0 ? 6_500 : 1_600, m), ts: 1_798_000_000_000 + m }) as Message);
      await g.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: isLive ? 'do' : 'done',
        status: isLive ? (i % 2 ? 'waiting' : 'active') : 'done', ...(isLive && i % 2 ? { waitingFor: { kind: 'human', detail: filler(200, i) } } : {}),
        messages, transcripts: [{ role: 'do', label: 'Do agent', messages }],
        actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, tip: filler(120, i) }],
        state: { notes: filler(2_500, i) }, updatedAt: 1 } as TaskView);
      if (isLive) live.push(task.id);
      if (isLive && project === projects[0] && !page) page = { id: task.id, projectId: project.id };
    }
    // Asks waiting on the owner: For me's candidates.
    for (let a = 0; a < Math.min(ASKS, live.length); a++) {
      await g.store.db.prepare(`INSERT INTO inbox (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt)
        VALUES (?, ?, ?, ?, ?, 'input-needed', 2, 1, 1, ?)`).run(`inbox_b${a}`, organization.id, user.id, a + 1, live[a]!, Date.now() - a * 60_000);
    }
    for (let s = 0; s < 10; s++) await call('POST', `/api/tasks/${page!.id}/status`, { id: `item${s}`, section: s < 6 ? 'work' : 'info', title: `Item ${s}`,
      body: filler(1_500, s), ...(s < 6 ? { status: 'working' } : {}) }).catch(() => undefined);
    const fixtureMs = Math.round(performance.now() - began);

    const id = encodeURIComponent(page!.id), pid = encodeURIComponent(page!.projectId), oid = encodeURIComponent(organization.id);
    const forMe = encodeURIComponent('for:me -is:archived');
    // A task page's load, as web/app.js asks for it (benchmarks/task-page-load.cjs's routes).
    const routes: Array<[string, string]> = [
      ['session', '/api/session'], ['meta', '/api/meta'], ['launch', '/api/launch'], ['installation', '/api/settings/installation'],
      ['organizations', '/api/organizations'], ['projects', '/api/projects'], ['schema', `/api/schema?projectId=${pid}`], ['contributions', `/api/contributions?projectId=${pid}`],
      ['world providers', `/api/organizations/${oid}/world-providers`], ['onboarding', `/api/user/onboarding?organizationId=${oid}`], ['inbox', `/api/inbox?organizationId=${oid}`],
      ['avatars', `/api/projects/${pid}/avatars`], ['for-me counts', `/api/search?q=${forMe}&countBy=project`],
      ['org list (for:me)', `/api/organizations/${oid}/search?q=${forMe}&limit=200`], ['project tasks', `/api/projects/${pid}/tasks?page=1&limit=200&offset=0`],
      ['task view', `/api/tasks/${id}?messages=100&chars=40000`], ['events', `/api/tasks/${id}/events?steps=300`], ['widgets', `/api/tasks/${id}/widgets`],
      ['sessions', `/api/tasks/${id}/sessions?metadata=1`], ['attempts', `/api/tasks/${id}/attempts`], ['status', `/api/tasks/${id}/status`],
      ['connections', `/api/connections?taskId=${id}&organizationId=${oid}`], ['models', `/api/models?projectId=${pid}`], ['defaults', `/api/defaults/${pid}/software-dev`],
    ].filter(([name]) => !ONLY || ONLY.split(',').includes(name!)) as Array<[string, string]>;

    const results: Record<string, { p50: number; p95: number; cpu: number; bytes: number }> = {};
    for (const [name, path] of routes) {
      const times: number[] = [];
      let bytes = 0;
      await call('GET', path); // warm
      const cpu0 = cpuMs();
      for (let r = 0; r < RUNS; r++) {
        const t = performance.now();
        bytes = (await call('GET', path)).bytes;
        times.push(performance.now() - t);
      }
      const cpu = (cpuMs() - cpu0) / RUNS;
      if (QUERIES) {
        statements = new Map();
        await call('GET', path);
        const all = [...statements].sort((a, b) => b[1] - a[1]);
        console.log(`${name}: ${all.reduce((n, [, c]) => n + c, 0)} statements; ${all.slice(0, Number(process.env.TOPQ ?? 6)).map(([k, c]) => `${c}× ${k}`).join('\n    ')}`);
        statements = undefined;
      }
      times.sort((a, b) => a - b);
      const q = (p: number) => Math.round(times[Math.min(times.length - 1, Math.ceil(p * times.length) - 1)]! * 10) / 10;
      results[name] = { p50: q(0.5), p95: q(0.95), cpu: Math.round(cpu * 10) / 10, bytes };
    }
    // `--profile <name>`: where that read's CPU goes (self time, top frames), over RUNS more reads.
    if (PROFILE) {
      const path = routes.find(([name]) => name === PROFILE)?.[1];
      if (!path) throw new Error(`no route ${PROFILE}`);
      const session = new Session();
      session.connect();
      await session.post('Profiler.enable');
      await session.post('Profiler.setSamplingInterval', { interval: 200 });
      await session.post('Profiler.start');
      for (let r = 0; r < RUNS; r++) await call('GET', path);
      const { profile } = await session.post('Profiler.stop');
      const self = new Map<string, number>();
      const counts = new Map<number, number>();
      for (const sample of profile.samples ?? []) counts.set(sample, (counts.get(sample) ?? 0) + 1);
      for (const node of profile.nodes) {
        const n = counts.get(node.id) ?? 0;
        if (!n) continue;
        const url = node.callFrame.url.replace(/^.*?\/(src|node_modules)\//, '$1/');
        const key = `${node.callFrame.functionName || '(anonymous)'} ${url}:${node.callFrame.lineNumber + 1}`;
        self.set(key, (self.get(key) ?? 0) + n);
      }
      const total = [...self.values()].reduce((a, b) => a + b, 0);
      console.log(`profile of ${PROFILE} (${total} samples):`);
      for (const [key, n] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`${(100 * n / total).toFixed(1).padStart(5)}%  ${key}`);
      session.disconnect();
    }
    console.table(Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { 'p50 ms': v.p50, 'p95 ms': v.p95, 'CPU ms': v.cpu, KB: Math.round(v.bytes / 1024) }])));
    const pageCpu = Object.values(results).reduce((sum, r) => sum + r.cpu, 0);

    // ── The herd: HERD consoles load the task page at once ──
    let herd: { consoles: number; lastMs: number; p95Ms: number; cpuMs: number } | undefined;
    if (HERD > 0) {
      const waits: number[] = [];
      const cpu0 = cpuMs(), t0 = performance.now();
      await Promise.all(Array.from({ length: HERD }, () => Promise.all(routes.map(async ([, path]) => {
        await call('GET', path);
        waits.push(performance.now() - t0);
      }))));
      waits.sort((a, b) => a - b);
      herd = { consoles: HERD, lastMs: Math.round(waits.at(-1)!), p95Ms: Math.round(waits[Math.ceil(0.95 * waits.length) - 1]!), cpuMs: Math.round(cpuMs() - cpu0) };
      console.log(`herd: ${HERD} task-page loads at once → last read after ${herd.lastMs} ms, p95 ${herd.p95Ms} ms, ${herd.cpuMs} ms of CPU`);
    }
    const report = { store: postgres ? 'postgres' : 'sqlite', runs: RUNS, fixture: { tasks: TASKS, projects: PROJECTS, live: LIVE, asks: ASKS, buildMs: fixtureMs },
      pageCpuMs: Math.round(pageCpu), routes: results, herd };
    console.log(`one task-page load: ${Math.round(pageCpu)} ms of gateway CPU`);
    const out = arg('json', '');
    if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  } finally {
    await g.close();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
