/** `file.added` events at scale (wiki planned/files-drive Phase 3 "Automations";
 * features/project-files § Automations), on PostgreSQL and SQLite:
 *
 * A. The hot path: what a version that adds files pays for its outbox row, inside
 *    the transaction that records it — a 2,100-file version (the size of
 *    tests/project-file-changes' commit) and a 100,000-file write (folded by the
 *    activity log into its folders, as every writer does past 20,000 rows) —
 *    against the whole insertFileActivity of that version. Among 200,000 other
 *    activity rows in 20 other projects.
 * B. The drain, off the hot path: turning those versions into events — nobody
 *    watching, a trigger on one folder, a trigger on everything — and the
 *    worst case, a 20,000-file version (the most the log keeps file by file)
 *    with every file watched.
 * C. What follows for the dispatcher: 2,100 new events offered to one armed
 *    repeatable task (its runs no-ops), with its default 60 runs an hour.
 *
 * Usage: tsx benchmarks/file-events.ts [--postgres <url>] [--sqlite] [--out <file.json>]
 * Without --postgres, KARMAX_TEST_POSTGRES_URL is used when set. */
import crypto from 'node:crypto';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { insertFileActivity, type ActivityBatch } from '../src/store/file-activity.js';
import { enqueueFileEvents } from '../src/store/file-events.js';
import { FileEvents } from '../src/platform/file-events.js';
import { TriggerScheduler } from '../src/platform/trigger-scheduler.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { FILE_ADDED, FILE_EVENT_SOURCE, fileAutomationTrigger } from '../src/domain/file-events.js';
import { foldChanges, FILE_ACTIVITY_ROWS_MAX } from '../src/domain/file-activity.js';
import type { EventTrigger } from '../src/domain/triggers.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');
const RUNS = 7;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => Math.round(value * 100) / 100;
const hex = (bytes: number) => crypto.randomBytes(bytes).toString('hex');

async function freshPostgres(url: string): Promise<{ url: string; drop: () => Promise<void>; version: string }> {
  const schema = `bench_${hex(5)}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: url }); await client.connect(); try { return await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  const version = String((await admin('SHOW server_version')).rows[0].server_version);
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return { url: scoped.toString(), drop: async () => { await admin(`DROP SCHEMA ${schema} CASCADE`); }, version };
}

const adds = (count: number, folder: (i: number) => string) => Array.from({ length: count }, (_, i) =>
  ({ path: `${folder(i)}/file-${String(i).padStart(6, '0')}.bin`, op: 'add' as const, size: 1_000 + i, contentId: hex(16) }));

async function run(name: string, store: Store) {
  const result: Record<string, unknown> = { database: name };
  const db = store.db;
  // Noise: 20 other projects with 10,000 rows each.
  const projects = [];
  for (let p = 0; p < 20; p++) projects.push(await store.createProject(`noise ${p}`));
  let at = 1_000;
  for (const project of projects)
    for (let v = 0; v < 10; v++)
      await insertFileActivity(db, { projectId: project.id, place: `att_${project.id}`, version: `rev_${hex(6)}`, at: at++, actor: 'user:noise', via: 'files',
        changes: adds(1_000, (i) => `noise/${i % 50}`).map((change, i) => ({ ...change, op: i % 3 === 0 ? 'change' as const : change.op })) });
  const project = await store.createProject('Drive');
  const place = `att_drive_${hex(4)}`;
  const version = (extra: Partial<ActivityBatch> & Pick<ActivityBatch, 'changes'>): ActivityBatch =>
    ({ projectId: project.id, place, version: `rev_${hex(8)}`, at: at++, actor: 'user:alice', via: 'files', ...extra });

  // A. The hot path.
  const hot = async (label: string, make: () => ActivityBatch) => {
    const whole: number[] = [], outbox: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const batch = make();
      let t = performance.now();
      await db.transaction(() => insertFileActivity(db, batch));
      whole.push(performance.now() - t);
      // The outbox row alone, for another version of the same shape: its statement inside an open transaction, as the hook runs in the caller's.
      const other = make();
      await db.transaction(async () => {
        await db.prepare('SELECT 1').get();
        const s = performance.now();
        await enqueueFileEvents(db, other);
        outbox.push(performance.now() - s);
      });
      await db.prepare('DELETE FROM file_event_outbox WHERE projectId = ? AND version = ?').run(project.id, other.version);
    }
    const entry = { insertFileActivityMs: ms(median(whole)), outboxRowMs: ms(median(outbox)), share: `${(100 * median(outbox) / median(whole)).toFixed(2)} %` };
    console.log(`  ${label}: whole version ${entry.insertFileActivityMs} ms, its outbox row ${entry.outboxRowMs} ms (${entry.share})`);
    return entry;
  };
  console.log(`${name}: A. the hot path (median of ${RUNS})`);
  const hundredK = foldChanges(adds(100_000, (i) => `import/batch-${String(Math.floor(i / 100)).padStart(4, '0')}`));
  result.hotPath = {
    version2100: await hot('2,100 files added', () => version({ changes: adds(2_100, (i) => `bot_data/part-${i % 7}`) })),
    changes2100: await hot('2,100 files changed (decided from the ops: no statement)', () => version({ changes: adds(2_100, (i) => `bot_data/part-${i % 7}`).map((change) => ({ ...change, op: 'change' as const })) })),
    version100k: { foldedRows: hundredK.length,
      ...await hot(`100,000 files added (folded to ${hundredK.length} folder rows)`, () => version({ folded: true, changes: hundredK })) },
  };
  await db.prepare('DELETE FROM file_event_outbox').run();

  // B. The drain.
  console.log(`${name}: B. the drain`);
  let triggers: EventTrigger[] = [];
  const recorded = { count: 0 };
  const places = { placeInfo: async () => ({ kind: 'data' as const, place, segments: [], name: 'drive', shape: 'directory' as const }),
    filesPath: (_info: unknown, inside: string) => inside };
  const drainer = new FileEvents({ store, places, pollMs: 0, watchers: { fileTriggers: () => triggers, projectEventRecorded: () => { recorded.count++; } } });
  const drain = async (label: string, batch: ActivityBatch, watching: EventTrigger[]) => {
    await insertFileActivity(db, batch);
    triggers = watching;
    recorded.count = 0;
    const t = performance.now();
    const answer = await drainer.drainOnce();
    const took = performance.now() - t;
    const entry = { ms: ms(took), events: answer.events, perEventMs: answer.events ? ms(took / answer.events) : undefined };
    console.log(`  ${label}: ${entry.ms} ms, ${entry.events} events`);
    return entry;
  };
  const everything: EventTrigger[] = [{ kind: 'event', type: FILE_ADDED, source: FILE_EVENT_SOURCE }];
  result.drain = {
    folded100kNobody: await drain('100,000 files, nobody watching', version({ folded: true, changes: hundredK }), []),
    folded100kOneFolder: await drain('100,000 files, a trigger on Invoices/', version({ folded: true, changes: hundredK }), [fileAutomationTrigger('Invoices')]),
    folded100kEverything: await drain('100,000 files, a trigger on everything', version({ folded: true, changes: hundredK }), everything),
    files2100Everything: await drain('2,100 files, a trigger on everything', version({ changes: adds(2_100, (i) => `bot_data/part-${i % 7}`) }), everything),
    files2100Pdf: await drain('2,100 files, a trigger on *.pdf (none match)', version({ changes: adds(2_100, (i) => `bot_data/part-${i % 7}`) }), [fileAutomationTrigger('', '*.pdf')]),
    files20kEverything: await drain(`${FILE_ACTIVITY_ROWS_MAX} files (the most logged file by file), a trigger on everything`,
      version({ changes: adds(FILE_ACTIVITY_ROWS_MAX, (i) => `bulk/part-${i % 40}`) }), everything),
  };

  // C. The dispatcher, given 2,100 new events for one armed repeatable task.
  console.log(`${name}: C. the dispatcher`);
  const series = await store.createTask({ projectId: project.id, title: 'On every file', workflow: 'software-dev', workflowVersion: '1.27.0',
    params: { prompt: 'p', repeatable: true, triggers: [{ kind: 'event', type: FILE_ADDED, source: FILE_EVENT_SOURCE, where: { path: { glob: 'dispatch/**' } } }] } });
  await store.updateTaskParams(series.id, { ...series.params, triggerState: 'armed' });
  let started = 0;
  const scheduler = new TriggerScheduler({ store, bus: new KarmaxBus(), reconcileMs: 0, inboxSweepMs: 0, mayReadFile: async () => true,
    fire: async () => { started++; return { startedTaskId: `run_${started}` }; } });
  await scheduler.start();
  const dispatcher = new FileEvents({ store, places, pollMs: 0, watchers: scheduler });
  await insertFileActivity(db, version({ changes: adds(2_100, (i) => `dispatch/part-${i % 7}`) }));
  let t = performance.now();
  const told = await dispatcher.drainOnce();
  const drained = performance.now() - t;
  t = performance.now();
  await scheduler.drain();
  const dispatched = performance.now() - t;
  // The inbox sweep (every 15 s) while those wait: it re-reads every deferred claim.
  const sweeps: number[] = [];
  for (let i = 0; i < 3; i++) { t = performance.now(); await scheduler.sweepProjectEvents(); sweeps.push(performance.now() - t); }
  await scheduler.stop();
  result.dispatch = { events: told.events, drainMs: ms(drained), dispatchMs: ms(dispatched), runsStarted: started, sweepWithWaitingMs: ms(median(sweeps)) };
  console.log(`  2,100 events: recorded in ${ms(drained)} ms, offered in ${ms(dispatched)} ms; ${started} runs started (the rest wait: 60 an hour); a sweep while they wait ${ms(median(sweeps))} ms`);
  return result;
}

const results: Record<string, unknown>[] = [];
const machine = { cpus: os.cpus().length, cpu: os.cpus()[0]?.model, memoryGb: Math.round(os.totalmem() / 1e9), node: process.version };
if (postgresUrl) {
  const fresh = await freshPostgres(postgresUrl);
  const store = await Store.create(fresh.url);
  try { results.push({ ...(await run(`PostgreSQL ${fresh.version}`, store)), server: fresh.version }); } finally { await store.close(); await fresh.drop(); }
}
if (!postgresUrl || process.argv.includes('--sqlite')) {
  const store = await Store.create(':memory:');
  try { results.push(await run('SQLite', store)); } finally { await store.close(); }
}
if (out) {
  const fs = await import('node:fs');
  fs.writeFileSync(out, `${JSON.stringify({ benchmark: 'file-events', date: new Date().toISOString().slice(0, 10), machine, results }, null, 2)}\n`);
  console.log(`wrote ${out}`);
}
