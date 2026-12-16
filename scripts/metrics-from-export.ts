/**
 * Operational metrics from an organization's real rows (wiki features/metrics
 * § First numbers): load an export made with `design/metrics/export.sql`
 * (read-only, on the production database) into a fresh store, run the attention
 * record and the metrics projector exactly as production does, print the
 * 30-day report, and replay the thresholds hour by hour over those 30 days
 * (default rules, the CEO's messages captured instead of sent) to say which
 * would have fired, when, and when they recovered.
 *
 *   npx tsx scripts/metrics-from-export.ts metrics-export.json [out.json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AttentionLedger } from '../src/platform/attention.js';
import { MetricsLedger, metricsReport, MetricsWatch } from '../src/platform/metrics.js';

const [input, output = '/tmp/metrics-report.json'] = process.argv.slice(2);
if (!input) throw new Error('usage: metrics-from-export.ts export.json [out.json]');
const data = JSON.parse(fs.readFileSync(input, 'utf8')) as Record<string, any>;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-'));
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
await insert('events', [...(data.events ?? []), ...(data.setupSteps ?? [])].map((event: any) => ({ ...event, payload: typeof event.payload === 'string' ? event.payload : JSON.stringify(event.payload) })));
// Deploys are recorded in the error-report project, which may be another organization's: kept under one of this one's projects.
const anyProject = String(data.projects?.[0]?.id ?? '');
await insert('project_events', (data.projectEvents ?? []).map((event: any) => ({ ...event, organizationId: event.type === 'tavya.deployed' ? organizationId : event.organizationId,
  projectId: event.type === 'tavya.deployed' ? anyProject : event.projectId, payload: typeof event.payload === 'string' ? event.payload : JSON.stringify(event.payload) })));
await insert('usage_admissions', data.admissions);
await insert('usage_events', data.usage);
await insert('kv', data.kv);
await insert('payment_spend_requests', data.spend);
await insert('task_todos', data.todos);

const exportedAt = Number(data.exportedAt);
const DAY = 86_400_000, HOUR = 3_600_000;
const attention = new AttentionLedger(store, { now: () => exportedAt, backfillDays: 44 });
let pass;
do pass = await attention.project({ budgetMs: 120_000 }); while (!pass.caughtUp);
const ledger = new MetricsLedger(store, { now: () => exportedAt, backfillDays: 44 });
do pass = await ledger.project({ budgetMs: 120_000 }); while (!pass.caughtUp);

const coverageFrom = exportedAt - 30 * DAY;
const report30 = await metricsReport(store, organizationId, { days: 30, now: exportedAt, coverageFrom, incidents: 'none' });
const report7 = await metricsReport(store, organizationId, { days: 7, now: exportedAt, coverageFrom, incidents: 'none' });

// Replay the thresholds hourly over the 30 days.
let now = exportedAt - 30 * DAY;
const told: Array<{ at: string; text: string }> = [];
const watch = new MetricsWatch(store, { now: () => now,
  tellCeo: async (_organization, text) => { told.push({ at: new Date(now).toISOString().slice(0, 16), text }); return true; },
  emit: async () => {} });
for (; now <= exportedAt; now += HOUR) await watch.evaluate(organizationId);
const incidents = (await store.db.prepare('SELECT rule, scope, openedAt, closedAt, summary FROM metric_incidents ORDER BY openedAt').all() as any[])
  .map((row) => ({ rule: row.rule, scope: row.scope, opened: new Date(Number(row.openedAt)).toISOString().slice(0, 16),
    closed: row.closedAt == null ? null : new Date(Number(row.closedAt)).toISOString().slice(0, 16), summary: row.summary }));

fs.writeFileSync(output, JSON.stringify({ report30, report7, incidents, told }, null, 1));
const c = (v: { now: number | null; prev: number | null; change: number | null }) => `${v.now ?? '—'} (prev ${v.prev ?? '—'}${v.change != null ? `, ${v.change > 0 ? '+' : ''}${Math.round(v.change * 100)}%` : ''})`;
const r = report30;
console.log(`${organizationId}, 30 days to ${new Date(exportedAt).toISOString()} (${(data.events ?? []).length} events, ${(data.admissions ?? []).length} admissions, ${(data.usage ?? []).length} usage rows, ${(data.projectEvents ?? []).length} project events)`);
for (const [label, report] of [['30 days', r], ['7 days', report7]] as const) {
  const t = report.tasks;
  console.log(`tasks (${label}): started ${c(t.started)} · landed ${c(t.landed)} (as a report ${c(t.reports)}) · failed ${c(t.failed)} (cancelled after failing ${c(t.abandoned)}) · cancelled ${c(t.cancelled)} · open ${c(t.open)} (stuck ${t.stuck}) · landed share ${c(t.landedShare)}`);
  console.log(`  failures: ${t.failures.map((f) => `${f.task} ${f.outcome}`).join('; ') || 'none'}`);
}
console.log(`hours to land: median ${c(r.tasks.hoursToLand.median)} · p90 ${c(r.tasks.hoursToLand.p90)}`);
console.log(`turns: attempts ${c(r.reliability.turnAttempts)} · restarts ${c(r.reliability.restarts)} · rate ${c(r.reliability.restartRate)}`);
console.log(`setup failures ${c(r.reliability.setupFailures)} by cause ${r.reliability.setupByCause.map((x) => `${x.cause} ${x.now}/${x.prev}`).join(', ')}`);
for (const [label, report] of [['30 days', r], ['7 days', report7]] as const) {
  const s = report.setup;
  console.log(`setup time (${label}): runs ${c(s.runs)} (+${c(s.unfinished)} failed or stopped) · median min ${c(s.minutes.median)} · p90 min ${c(s.minutes.p90)} · machine h ${c(s.machineHours)} · per task started min ${c(s.machineMinutesPerTask)}${s.recordedFrom ? ` · recorded from ${s.recordedFrom}` : ''}`);
  console.log(`  by phase: ${s.byPhase.map((x) => `${x.phase} ${x.hours} h (${Math.round(x.share * 100)}%, ${x.minutesPerRun} min/run)`).join('; ')}`);
  console.log(`  by project: ${s.byProject.map((x) => `${x.name} ${x.runs} runs, median ${x.medianMinutes} p90 ${x.p90Minutes} min, ${x.machineHours} h`).join('; ')}`);
}
console.log(`stops ${c(r.reliability.stops)} by stage ${JSON.stringify(r.reliability.stopsByStage)} · resized ${JSON.stringify(r.reliability.resized)}`);
console.log(`ci failures ${Object.entries(r.ci.failures).map(([k, v]) => `${k} ${c(v)}`).join(' · ')} · reruns ${c(r.ci.reruns)} ${JSON.stringify(r.ci.rerunsByReason)}`);
console.log(`ci waited on target ${c(r.ci.hoursWaitedOnTarget.total)} h (median ${r.ci.hoursWaitedOnTarget.median}) · default branch red ${c(r.ci.defaultBranchRedHours)} h · red now ${JSON.stringify(r.ci.redNow)} · release runs failing ${JSON.stringify(r.ci.releaseRunsFailing)}`);
console.log(`cost $${c(r.cost.usd)} · model ${c(r.cost.modelUsd)} · compute ${c(r.cost.computeUsd)} · per landed ${c(r.cost.perLandedUsd)}`);
console.log('by project:', r.cost.byProject.map((x) => `${x.name} $${x.usd} / ${x.landed} landed`).join('; '));
console.log('by model:', r.cost.byModel.map((x) => `${x.model} $${x.usd} (${x.turns} turns)`).join('; '));
console.log('by role:', r.cost.byRole.map((x) => `${x.role} $${x.usd}`).join('; '));
console.log(`attention: touches ${c(r.attention.touches)} · per landed ${c(r.attention.perLanded)} · avoidable ${c(r.attention.avoidableShare)} · approval wait h ${c(r.attention.approvalWaitHours)} · review fall-throughs ${c(r.attention.reviewFallThroughs)}`);
console.log(`weekly from ${r.weekly.from}: landed`, r.weekly.series.landed.join(' '), '· failed', r.weekly.series.failed.join(' '), '· cancelled', r.weekly.series.cancelled.join(' '), '· stops', r.weekly.series.stops.join(' '), '· restarts', r.weekly.series.restarts.join(' '), '· setup', r.weekly.series.setupFailures.join(' '), '· $', (r.weekly.series.costUsd ?? []).join(' '));
console.log(`\nthresholds that would have fired (${incidents.length}):`);
for (const incident of incidents) console.log(`  ${incident.rule}${incident.scope ? ` [${incident.scope}]` : ''}: ${incident.opened} → ${incident.closed ?? 'still open'} — ${incident.summary}`);
await store.close();
