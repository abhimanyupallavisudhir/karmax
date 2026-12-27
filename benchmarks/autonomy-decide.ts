/**
 * decide() latency (wiki features/autonomy § decide(); the phase-1 targets:
 * p50 < 50 µs, p95 < 2 ms). One person with a customized table and 200
 * exceptions; a task with its own field, created by another task with one;
 * a browser action on a site with an exception, and one action of each surface
 * phase 2 put on decide() (wiki features/autonomy § Surfaces): an app read and a
 * Gmail send through a person's account (the catalogue's classification inside the
 * timed call, as AppAutonomy.call does it), a vault item's use, a payment from the
 * person's own card (Money at the card, within budget) and a Lending ask (an
 * own task's permission request, Lending: Do).
 *
 * Phase 3 (wiki features/autonomy § What agents did as you, § Burst brake):
 * every call is an allowed outward action, so decide() also counts it for the
 * burst brake and queues its row for agent_actions (written in batches off the
 * call's path; those writes run in this process during the measurement, as in
 * production). Calls rotate over enough tasks that none passes the brake's
 * 20 in 10 minutes. `evaluate` is the same judgment with neither, for the
 * difference; at the end every allowed call must be in the log.
 *
 * Phase 4 (wiki features/autonomy § Organizations and projects): the organization's
 * things go through decide() on the organization's table (stored Full, as the
 * migration writes it) and the project's (none: it follows the organization), never
 * the person's: an organization card's payment, an organization vault item's use and
 * an act through a project's app account. The person-only surfaces above read no
 * organization table (the path phase 4 must not slow).
 *
 * - warm: the person's table, the task chain and the Authorizer cached (what a
 *   working task sees: every read is a Map lookup).
 * - cold: every cache dropped before each call, so each decide() reads the
 *   person's table (one kv primary-key read), both tasks' rows and start
 *   records, and the Authorizer, from the database.
 *
 *   npx tsx benchmarks/autonomy-decide.ts [calls=20000] [postgresUrl]
 *
 * With a Postgres URL (or KARMAX_TEST_POSTGRES_URL) the store is Postgres in a
 * throwaway schema; else SQLite in memory. Writes benchmarks/results/autonomy-decide-<store>.json.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { createAutonomy } from '../src/platform/autonomy/index.js';
import { outwardAllow, type Action, type Actor } from '../src/platform/autonomy/decide.js';
import { classifyAppTool } from '../src/domain/app-catalogue.js';
import { itemPlace } from '../src/platform/autonomy/items.js';
import { BURST } from '../src/platform/autonomy/brake.js';

const calls = Number(process.argv[2] ?? 20_000);
const postgresUrl = process.argv[3] ?? process.env.KARMAX_TEST_POSTGRES_URL;

async function open(): Promise<{ store: Store; done: () => Promise<void>; name: string }> {
  if (!postgresUrl) { const store = await Store.create(':memory:'); return { store, done: () => store.close(), name: 'sqlite' }; }
  const schema = `karmax_bench_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: postgresUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgresUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const store = await Store.create(url.toString());
  return { store, name: 'postgres', done: async () => { await store.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); } };
}

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
const micros = (ns: bigint) => Number(ns) / 1_000;

const { store, done, name } = await open();
try {
  const org = (await store.createOrganization({ name: 'Bench', ownerUserId: 'ada' })).id;
  const project = await store.createProject('Bench', {}, org);
  // (A fixed budget: the spend surface read its task's budget before phase 2 too; the cold numbers leave that read out.)
  const autonomy = createAutonomy(store, { budget: async () => ({ remaining: 1_000_000, currency: 'usd' }) });
  const tables = autonomy.deps.tables;
  await tables.change({ kind: 'user', id: 'ada' }, (t) => ({
    ...t, preset: 'balanced',
    exceptions: Array.from({ length: 200 }, (_, i) => ({ id: `e${i}`, rows: ['act' as const], place: { kind: 'site' as const, key: `site${i}.example` },
      cell: i % 3 ? 'do' as const : 'block' as const, kinds: ['send' as const], at: 0, by: 'user:ada', via: 'profile' as const })).concat([
      // The kinds of exception phase 2 writes: an app's "Always allow this here", an item's, a card's Money and Lending: Do.
      { id: 'gmail', rows: ['sensitive'], place: { kind: 'app', key: 'gmail' }, cell: 'do', kinds: ['send'], at: 0, by: 'user:ada', via: 'card' },
      { id: 'card', rows: ['money'], place: itemPlace('card_1'), cell: 'do', at: 0, by: 'user:ada', via: 'card' },
    ] as never[]),
    cells: { act: 'ask', lending: 'do' },
  }), { by: 'user:ada', via: 'profile', mayLoosen: true });
  // The organization's table as the phase-4 migration stores it (Full); the project has none (Same as organization).
  await tables.change({ kind: 'organization', id: org }, (t) => ({ ...t, preset: 'full', cells: {} }), { by: 'migration', via: 'migration', mayLoosen: false, force: true });
  const warmup = 2_000, coldCalls = Math.min(calls, 5_000);
  // Phase 2's surfaces, each: a JIT warm-up, warm and cold (three of them outward, so counted by the brake too).
  const surfaceWarmup = 500, surfaceWarm = Math.min(calls, 5_000), surfaceCold = Math.min(calls, 2_000);
  // At most BURST.actions outward calls per task tree over the whole run (one of them the first touch below): the brake
  // counts per root of the task chain, so each child has a parent of its own, and the brake counts, never trips. Each
  // timed run starts again at the first task of its pool, so a run of n calls adds at most ⌈n / tasks⌉ to any one tree.
  // The browser's runs have one pool, each surface its own (else 3 runs per surface would pass the brake's bound on their own).
  const poolFor = async (runs: number[]): Promise<Actor[]> => {
    let count = Math.ceil(runs.reduce((a, b) => a + b, 0) / (BURST.actions - 1));
    while (1 + runs.reduce((a, n) => a + Math.ceil(n / count), 0) > BURST.actions - 1) count++;
    const pool: Actor[] = [];
    for (let i = 0; i < count; i++) {
      const parent = await store.createTask({ projectId: project.id, title: `Parent ${i}`, workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'user', userId: 'ada' }, params: { prompt: '', autonomy: 'full' } }); // (a field of its own; Balanced's would ask what the person's exceptions allow)
      const task = await store.createTask({ projectId: project.id, title: `Child ${i}`, workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'user', userId: 'ada' }, parentTaskId: parent.id, params: { prompt: '', autonomy: 'same' } } as never);
      pool.push({ taskId: task.id, personUserId: 'ada', organizationId: org, projectId: project.id, principal: `task:${task.id}` });
    }
    return pool;
  };
  const actors = await poolFor([warmup, calls, Math.min(calls, 5_000), coldCalls, Math.min(calls, 2_000)]);
  const surfaceActors = async () => poolFor([surfaceWarmup, surfaceWarm, surfaceCold]);
  const action: Action = { surface: 'browser', row: 'act', kind: 'send', place: { kind: 'site', key: 'site100.example' }, what: 'Send', outward: true };
  const owner = { kind: 'user' as const, userId: 'ada' };
  const account = { id: 'conn_1', label: 'ada@gmail' };
  const app = (tool: string, args: Record<string, unknown>) => () => {
    const cls = classifyAppTool({ toolkit: 'gmail' }, tool, args);
    return { surface: 'app', row: cls.row, ...(cls.kind ? { kind: cls.kind } : {}), place: cls.place, ...(cls.recipients ? { recipients: cls.recipients } : {}),
      resource: account, owner, what: tool, outward: !cls.read } as Action;
  };
  const surfaces: Record<string, () => Action> = {
    browser: () => ({ surface: 'browser', row: 'act', kind: 'send', place: { kind: 'site', key: 'site100.example' }, what: 'Send', outward: true }),
    'app read': app('GMAIL_FETCH_EMAILS', { query: 'invoice' }),
    'app send (Gmail, Always here)': app('GMAIL_SEND_EMAIL', { recipient_email: 'Bob@example.com', subject: 'Hi', body: 'Hello' }),
    'vault use': () => ({ surface: 'vault', row: 'read', kind: 'use', place: itemPlace('vi_1'), resource: { id: 'vi_1', label: 'GitHub' }, owner, what: 'Use “GitHub”', outward: false }),
    'spend (own card)': () => ({ surface: 'spend', row: 'money', kind: 'purchase', place: itemPlace('card_1'), resource: { id: 'card_1', label: 'Visa ••4242' }, owner,
      amount: { minor: 1_500, currency: 'usd' }, what: 'Pay Example with “Visa ••4242”', outward: true }),
    'lending (permission)': () => ({ surface: 'permission', row: 'lending', kind: 'lend', owner, what: 'Lend project:write', outward: true }),
    // Phase 4: the organization's things, on its table.
    'org card spend': () => ({ surface: 'spend', row: 'money', kind: 'purchase', place: itemPlace('card_org'), resource: { id: 'card_org', label: 'Bench card' },
      amount: { minor: 1_500, currency: 'usd' }, what: 'Pay Example with “Bench card”', outward: true, org: {} }),
    'org vault use': () => ({ surface: 'vault', row: 'read', kind: 'use', place: itemPlace('vi_org'), resource: { id: 'vi_org', label: 'Deploy key' }, what: 'Use “Deploy key”', outward: false, org: {} }),
    'project app act': () => {
      const cls = classifyAppTool({ toolkit: 'linear' }, 'LINEAR_CREATE_ISSUE', { title: 'Bug' });
      return { surface: 'app', row: cls.row, ...(cls.kind ? { kind: cls.kind } : {}), place: cls.place, resource: { id: 'conn_project', label: 'Linear' },
        what: 'LINEAR_CREATE_ISSUE', outward: true, org: {} } as Action;
    },
  };

  let next = 0, allowed = 0;

  // quiet: the log's previous write finished before each timed call (decide()'s own cost); else rows are written
  // while calls run, at this loop's rate (tens of thousands a second: far more write load than a person's agents make).
  const run = async (cold: boolean, n: number, how: 'decide' | 'evaluate' = 'decide', quiet = false, make: () => Action = () => action, pool: Actor[] = actors) => {
    const samples: number[] = [];
    next = 0;
    for (let i = 0; i < n; i++) {
      const actor = how === 'decide' ? pool[next++ % pool.length]! : pool[0]!;
      if (quiet) {
        await autonomy.deps.actions!.flush();
        // Its caches (the table's 1 s, the brake record's as long, the chain's 2 s) warm again after the wait, as for a task acting now.
        if (!cold) { await autonomy.evaluate(actor, action); await autonomy.deps.brake!.prime('ada', (await autonomy.chainOf(actor.taskId)).root); }
      }
      // Cold: as after a restart, the brake's counts too (each task's window is read from agent_actions again).
      if (cold) { tables.forget(); autonomy.forgetTask(); autonomy.forgetAuthorizer(); autonomy.forgetJudge(); autonomy.deps.brake!.forget(); }
      const start = process.hrtime.bigint();
      const act = make();
      const verdict = how === 'decide' ? await autonomy.decide(actor, act) : await autonomy.evaluate(actor, act);
      samples.push(micros(process.hrtime.bigint() - start));
      if (verdict.verdict !== 'allow') throw new Error(`unexpected verdict ${JSON.stringify(verdict)}`);
      if (how === 'decide' && outwardAllow(act)) allowed++;
    }
    samples.sort((a, b) => a - b);
    return { calls: n, p50_us: +percentile(samples, 0.5).toFixed(2), p95_us: +percentile(samples, 0.95).toFixed(2), p99_us: +percentile(samples, 0.99).toFixed(2) };
  };
  // JIT warm-up; every task touched once, so its chain and brake count are cached (a working task's view).
  for (const actor of actors) { await autonomy.decide(actor, action); allowed++; }
  await run(false, warmup);
  await run(false, warmup, 'evaluate');
  const evaluateWarm = await run(false, calls, 'evaluate');
  const warm = await run(false, calls);
  const quietWarm = await run(false, Math.min(calls, 5_000), 'decide', true);
  const cold = await run(true, coldCalls);
  const quietCold = await run(true, Math.min(calls, 2_000), 'decide', true);
  // Every surface (phase 2), with the log and the brake on as for the browser.
  const surfaceTasks: Actor[] = [];
  const bySurface: Record<string, { warm: Awaited<ReturnType<typeof run>>; cold: Awaited<ReturnType<typeof run>> }> = { browser: { warm, cold } };
  for (const [surface, make] of Object.entries(surfaces)) {
    if (surface === 'browser') continue;
    const pool = await surfaceActors();
    for (const actor of pool) { await autonomy.decide(actor, make()); if (outwardAllow(make())) allowed++; }
    await run(false, surfaceWarmup, 'decide', false, make, pool);
    bySurface[surface] = { warm: await run(false, surfaceWarm, 'decide', false, make, pool), cold: await run(true, surfaceCold, 'decide', false, make, pool) };
    surfaceTasks.push(...pool);
  }
  const flushStart = process.hrtime.bigint();
  await autonomy.deps.actions!.flush();
  const flushMs = +(micros(process.hrtime.bigint() - flushStart) / 1000).toFixed(1);
  let logged = 0;
  for (const actor of [...actors, ...surfaceTasks]) logged += (await store.agentActions('ada', { taskId: actor.taskId, limit: 100 })).length;
  if (logged !== allowed) throw new Error(`logged ${logged} of ${allowed} allowed calls`);
  const result = { store: name, at: new Date().toISOString(), node: process.version, exceptions: 202, tasks: actors.length + surfaceTasks.length,
    logging: true, burstBrake: true, warm, cold, quietWarm, quietCold, evaluateWarm, surfaces: bySurface, logged, lastFlushMs: flushMs,
    targets: { p50_us: 50, p95_us: 2_000 }, met: quietWarm.p50_us < 50 && quietWarm.p95_us < 2_000 && quietCold.p95_us < 2_000
      && Object.values(bySurface).every((r) => r.warm.p95_us < 2_000 && r.cold.p95_us < 2_000) };
  console.log(JSON.stringify(result, null, 2));
  const out = path.join('benchmarks', 'results', `autonomy-decide-${name}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
} finally { await done(); }
