/**
 * People's attention from an organization's real rows (wiki features/attention
 * § First numbers): load an export made with `design/attention/export.sql`
 * (read-only, on the production database) into a fresh store, run the
 * projector exactly as production does (30 days backfilled, a week before to
 * learn each task's waits), and print the report: touches per landed task,
 * waits, kinds, and the avoidable causes ranked with example tasks. Writes the
 * report for design/attention/shoot.cjs.
 *
 *   npx tsx scripts/attention-from-export.ts attention-export.json [out.json] [days=30]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AttentionLedger, attentionReport } from '../src/platform/attention.js';
import { MetricsLedger } from '../src/platform/metrics.js';

const [input, output = '/tmp/attention-report.json', daysArg = '30'] = process.argv.slice(2);
if (!input) throw new Error('usage: attention-from-export.ts export.json [out.json] [days]');
const data = JSON.parse(fs.readFileSync(input, 'utf8')) as Record<string, any>;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-'));
const store = await Store.create(path.join(dir, 'store.db'), { hosted: true });
const value = (v: unknown) => v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? 1 : 0) : v;
const columnsOf = async (table: string) => new Set(((await store.db.prepare(`PRAGMA table_info(${table})`).all()) as any[]).map((row) => String(row.name)));
async function insert(table: string, rows: Array<Record<string, unknown>> | null | undefined) {
  const known = await columnsOf(table);
  await store.db.transaction(async () => {
    for (const row of rows ?? []) {
      const columns = Object.keys(row).filter((column) => known.has(column));
      await store.db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
        .run(...columns.map((column) => value(row[column])));
    }
  });
}
const organizationId = String(data.organizationId);
if (organizationId !== 'org_personal') await insert('organizations', [{ id: organizationId, name: organizationId, slug: organizationId, kind: 'team', createdAt: 0 }]);
await insert('projects', data.projects);
await insert('task_lists', [...new Set((data.tasks ?? []).map((task: any) => `${task.projectId}\u0000${task.listId}`))].map((key) => {
  const [projectId, id] = String(key).split('\u0000');
  return { id, projectId, name: 'Tasks', createdAt: 0, ord: 0 };
}));
await insert('tasks', (data.tasks ?? []).map((task: any) => ({ ...task, intentId: task.id })));
await insert('task_intents', (data.tasks ?? []).map((task: any) => ({ id: task.id, principalAttemptId: task.id, createdAt: task.createdAt })));
// Events keep their seqs and order; the projector reads them by seq.
await insert('events', (data.events ?? []).map((event: any) => ({ ...event, payload: typeof event.payload === 'string' ? event.payload : JSON.stringify(event.payload) })));
await insert('kv', data.kv);
await insert('payment_spend_requests', data.spend);
await insert('task_todos', data.todos);

const now = Number(data.exportedAt);
const ledger = new AttentionLedger(store, { now: () => now });
let pass;
do pass = await ledger.project({ budgetMs: 60_000 }); while (!pass.caughtUp);
// The denominator: landed tasks, from the metrics record (wiki features/metrics § Outcomes), as production reads them.
const metrics = new MetricsLedger(store, { now: () => now });
let metricsPass;
do metricsPass = await metrics.project({ budgetMs: 60_000 }); while (!metricsPass.caughtUp);
const days = Number(daysArg);
const report = await attentionReport(store, organizationId, { days, now, coverageFrom: (await ledger.coverage())?.from });
fs.writeFileSync(output, JSON.stringify(report, null, 1));
const t = report.totals;
const h = (ms: number) => `${(ms / 3_600_000).toFixed(1)} h`;
console.log(`${organizationId}, last ${days} days to ${new Date(now).toISOString()}: ${(data.events ?? []).length} events read`);
console.log(`touches ${t.touches} · landed ${t.landed} · per landed task ${t.perTask} · waited ${h(t.waitedMs)} (median ${h(t.medianWaitMs ?? 0)})`);
console.log(`avoidable ${t.avoidable} · necessary ${t.necessary} · not judged ${t.unsure} · judged by rule ${report.judgedBy.rule}, model ${report.judgedBy.model}, none ${report.judgedBy.none}`);
console.log('kinds:', report.kinds.map((k) => `${k.label} ${k.touches} (${k.avoidable} avoidable, waited ${h(k.waitedMs)})`).join('; '));
console.log('weeks:', report.weeks.filter((w) => w.covered).map((w) => `${new Date(w.from).toISOString().slice(5, 10)} ${w.touches}/${w.landed}`).join(' · '));
console.log('causes:');
for (const cause of report.causes)
  console.log(`  ${cause.verdict.padEnd(9)} ${String(cause.touches).padStart(4)}  ${cause.label} (confidence ${cause.confidence}, waited ${h(cause.waitedMs)}) e.g. ${cause.examples.map((e) => `#${e.num ?? '?'} ${e.title ?? ''}`).join(' | ')}`);
console.log('people:', report.people.map((p) => `${p.name} ${p.touches}`).join(', '));
console.log('projects:', report.projects.map((p) => `${p.name} ${p.touches}`).join(', '));
await store.close();
