/**
 * decide() latency (wiki features/autonomy § decide(); the phase-1 targets:
 * p50 < 50 µs, p95 < 2 ms). One person with a customized table and 200
 * exceptions; a task with its own field, created by another task with one;
 * a browser action on a site with an exception.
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
import type { Action, Actor } from '../src/platform/autonomy/decide.js';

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
  const autonomy = createAutonomy(store);
  const tables = autonomy.deps.tables;
  await tables.change({ kind: 'user', id: 'ada' }, (t) => ({
    ...t, preset: 'balanced', cells: { act: 'ask' },
    exceptions: Array.from({ length: 200 }, (_, i) => ({ id: `e${i}`, rows: ['act' as const], place: { kind: 'site' as const, key: `site${i}.example` },
      cell: i % 3 ? 'do' as const : 'block' as const, kinds: ['send' as const], at: 0, by: 'user:ada', via: 'profile' as const })),
  }), { by: 'user:ada', via: 'profile', mayLoosen: true });
  const parent = await store.createTask({ projectId: project.id, title: 'Parent', workflow: 'just-do', workflowVersion: '1',
    createdBy: { kind: 'user', userId: 'ada' }, params: { prompt: '', autonomy: 'balanced' } });
  const task = await store.createTask({ projectId: project.id, title: 'Child', workflow: 'just-do', workflowVersion: '1',
    createdBy: { kind: 'user', userId: 'ada' }, parentTaskId: parent.id, params: { prompt: '', autonomy: 'same' } } as never);
  const actor: Actor = { taskId: task.id, personUserId: 'ada', organizationId: org, projectId: project.id, principal: `task:${task.id}` };
  const action: Action = { surface: 'browser', row: 'act', kind: 'send', place: { kind: 'site', key: 'site100.example' }, what: 'Send', outward: true };

  const run = async (cold: boolean, n: number) => {
    const samples: number[] = [];
    for (let i = 0; i < n; i++) {
      if (cold) { tables.forget(); autonomy.forgetTask(); autonomy.forgetAuthorizer(); }
      const start = process.hrtime.bigint();
      const verdict = await autonomy.decide(actor, action);
      samples.push(micros(process.hrtime.bigint() - start));
      if (verdict.verdict !== 'allow') throw new Error(`unexpected verdict ${JSON.stringify(verdict)}`);
    }
    samples.sort((a, b) => a - b);
    return { calls: n, p50_us: +percentile(samples, 0.5).toFixed(2), p95_us: +percentile(samples, 0.95).toFixed(2), p99_us: +percentile(samples, 0.99).toFixed(2) };
  };
  await run(false, 2_000); // JIT warm-up
  const warm = await run(false, calls);
  const cold = await run(true, Math.min(calls, 5_000));
  const result = { store: name, at: new Date().toISOString(), node: process.version, exceptions: 200, warm, cold,
    targets: { p50_us: 50, p95_us: 2_000 }, met: warm.p50_us < 50 && warm.p95_us < 2_000 && cold.p95_us < 2_000 };
  console.log(JSON.stringify(result, null, 2));
  const out = path.join('benchmarks', 'results', `autonomy-decide-${name}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
} finally { await done(); }
