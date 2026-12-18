import type { SqlDatabase } from './sql.js';
import { boundedDim, DAY_MS, factDim, type MetricName, type TaskOutcome } from '../domain/metrics.js';

type Row = Record<string, unknown>;

// Operational metrics (wiki features/metrics). Written as events, usage and
// GitHub deliveries are recorded (src/platform/metrics.ts), so the report and
// the thresholds read a few rows per day and never a log:
//
//   metric_facts    one row per counted occurrence, under an id derived from
//                   what it counts, so projecting a range again writes nothing;
//                   kept 100 days for percentiles, windows shorter than a day
//                   and example tasks.
//   metric_days     the daily rollup per organization, project, metric and dim:
//                   a fact inserted adds to its day in the same transaction.
//                   Spend (`cost.*`) has no facts: its recent days are
//                   recomputed whole from usage_events (rows arrive late).
//   metric_outcomes one row per task: what came of it as it stands now (landed,
//                   failed, cancelled, open; src/domain/metrics.ts taskOutcome),
//                   rewritten when it changes, so a task counts once, by how it
//                   ended. Every count of landed/failed/cancelled tasks and the
//                   landed share read this table (outcomesBetween), nothing else.
//   metric_tasks    each task's lifecycle between two passes of the projector.
//   metric_incidents a threshold that fired, until it recovered.
//
// All but the incidents are derived (rebuilt by projecting again): deleted with
// their task or organization, never exported or imported.

export const METRIC_TABLES = `
  CREATE TABLE IF NOT EXISTS metric_facts (
    id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL, taskId TEXT,
    metric TEXT NOT NULL, dim TEXT NOT NULL, at INTEGER NOT NULL, value REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_metric_facts_org ON metric_facts(organizationId, metric, at);
  CREATE INDEX IF NOT EXISTS idx_metric_facts_task ON metric_facts(taskId);
  CREATE TABLE IF NOT EXISTS metric_days (
    organizationId TEXT NOT NULL, day INTEGER NOT NULL, metric TEXT NOT NULL, dim TEXT NOT NULL, projectId TEXT NOT NULL,
    count REAL NOT NULL, total REAL NOT NULL,
    PRIMARY KEY (organizationId, day, metric, dim, projectId)
  );
  CREATE TABLE IF NOT EXISTS metric_tasks (taskId TEXT PRIMARY KEY, state TEXT NOT NULL, updatedAt INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS metric_outcomes (
    taskId TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL,
    outcome TEXT NOT NULL, dim TEXT NOT NULL, startedAt INTEGER NOT NULL, at INTEGER NOT NULL, value REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_metric_outcomes_org ON metric_outcomes(organizationId, at);
  CREATE TABLE IF NOT EXISTS metric_incidents (
    id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, rule TEXT NOT NULL, scope TEXT NOT NULL, projectId TEXT,
    openedAt INTEGER NOT NULL, lastSeenAt INTEGER NOT NULL, clearingSince INTEGER, closedAt INTEGER,
    summary TEXT NOT NULL, detail TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_metric_incidents_org ON metric_incidents(organizationId, closedAt);
  CREATE INDEX IF NOT EXISTS idx_usage_admissions_created ON usage_admissions(createdAt);
`;
/** Derived tables: rebuilt from events, so never imported or exported. Incidents are history, kept with the organization. */
export const METRIC_TABLE_NAMES = ['metric_facts', 'metric_days', 'metric_tasks', 'metric_outcomes'] as const;
/** Tables with a taskId column, deleted with their task. */
export const METRIC_TASK_TABLE_NAMES = ['metric_facts', 'metric_tasks', 'metric_outcomes'] as const;

/** A fact id short enough for any index: long ones are cut, with a digest of the rest. */
export function factId(...parts: Array<string | number>): string {
  const id = parts.map(String).join(':');
  if (id.length <= 200) return id;
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193) >>> 0;
  return `${id.slice(0, 180)}~${hash.toString(16)}${id.length.toString(36)}`;
}

export interface Fact {
  id: string; organizationId: string; projectId: string; taskId?: string;
  metric: MetricName; dim?: string; at: number; value?: number;
}
export const dayOf = (ts: number) => Math.floor(ts / DAY_MS);

/** Record facts; each new one adds to its day. The same id again changes nothing. Call inside a transaction. */
export async function insertFacts(db: SqlDatabase, facts: readonly Fact[]): Promise<number> {
  let written = 0;
  for (const fact of facts) {
    const dim = factDim(fact.metric, fact.dim);
    const value = fact.value ?? 1;
    const result = await db.prepare(`INSERT INTO metric_facts (id, organizationId, projectId, taskId, metric, dim, at, value)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`)
      .run(fact.id, fact.organizationId, fact.projectId, fact.taskId ?? null, fact.metric, dim, fact.at, value);
    if (!(Number(result.changes) > 0)) continue;
    written++;
    await db.prepare(`INSERT INTO metric_days (organizationId, day, metric, dim, projectId, count, total) VALUES (?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT (organizationId, day, metric, dim, projectId) DO UPDATE SET count = metric_days.count + 1, total = metric_days.total + excluded.total`)
      .run(fact.organizationId, dayOf(fact.at), fact.metric, dim, fact.projectId, value);
  }
  return written;
}

/** Replace an organization's spend for [fromDay, toDay]: recomputed whole, so it is idempotent. Call inside a transaction. */
export async function replaceCostDays(db: SqlDatabase, organizationId: string, fromDay: number, toDay: number,
  rows: ReadonlyArray<{ day: number; metric: MetricName; dim: string; projectId: string; count: number; total: number }>): Promise<void> {
  await db.prepare(`DELETE FROM metric_days WHERE organizationId = ? AND day >= ? AND day <= ? AND metric IN ('cost.model', 'cost.role', 'cost.compute')`)
    .run(organizationId, fromDay, toDay);
  for (const row of rows) {
    if (row.day < fromDay || row.day > toDay) continue;
    await db.prepare(`INSERT INTO metric_days (organizationId, day, metric, dim, projectId, count, total) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (organizationId, day, metric, dim, projectId) DO UPDATE SET count = excluded.count, total = excluded.total`)
      .run(organizationId, row.day, row.metric, boundedDim(row.dim), row.projectId, row.count, row.total);
  }
}

export interface DayRow { day: number; metric: string; dim: string; projectId: string; count: number; total: number }

/** An organization's daily rollup for [fromDay, toDay], optionally of one project. */
export async function readDays(db: SqlDatabase, organizationId: string, fromDay: number, toDay: number, projectId?: string): Promise<DayRow[]> {
  const rows = await db.prepare(`SELECT day, metric, dim, projectId, count, total FROM metric_days
    WHERE organizationId = ? AND day >= ? AND day <= ?${projectId ? ' AND projectId = ?' : ''}`)
    .all(organizationId, fromDay, toDay, ...(projectId ? [projectId] : [])) as Row[];
  return rows.map((row) => ({ day: Number(row.day), metric: String(row.metric), dim: String(row.dim), projectId: String(row.projectId),
    count: Number(row.count), total: Number(row.total) }));
}

export interface FactRow { id: string; projectId: string; taskId?: string; metric: string; dim: string; at: number; value: number }

/** Facts of some metrics in [from, to), optionally of one project. */
export async function readFacts(db: SqlDatabase, organizationId: string, metrics: readonly MetricName[], from: number, to: number,
  projectId?: string): Promise<FactRow[]> {
  const rows = await db.prepare(`SELECT id, projectId, taskId, metric, dim, at, value FROM metric_facts
    WHERE organizationId = ? AND metric IN (${metrics.map(() => '?').join(',')}) AND at >= ? AND at < ?${projectId ? ' AND projectId = ?' : ''}
    ORDER BY at`).all(organizationId, ...metrics, from, to, ...(projectId ? [projectId] : [])) as Row[];
  return rows.map((row) => ({ id: String(row.id), projectId: String(row.projectId), ...(row.taskId ? { taskId: String(row.taskId) } : {}),
    metric: String(row.metric), dim: String(row.dim), at: Number(row.at), value: Number(row.value) }));
}

/** Organizations with anything recorded since `fromDay`. */
export async function activeOrganizations(db: SqlDatabase, fromDay: number): Promise<string[]> {
  const rows = await db.prepare(`SELECT DISTINCT organizationId FROM metric_days WHERE day >= ? AND organizationId <> '*'`).all(fromDay) as Row[];
  return rows.map((row) => String(row.organizationId));
}

/** Facts older than `before` go (the daily rollup stays). */
export async function pruneFacts(db: SqlDatabase, before: number): Promise<number> {
  return Number((await db.prepare('DELETE FROM metric_facts WHERE at < ?').run(before)).changes);
}

export async function readMetricTaskStates(db: SqlDatabase, taskIds: string[]): Promise<Map<string, string>> {
  const states = new Map<string, string>();
  for (let i = 0; i < taskIds.length; i += 200) {
    const ids = taskIds.slice(i, i + 200);
    const rows = await db.prepare(`SELECT taskId, state FROM metric_tasks WHERE taskId IN (${ids.map(() => '?').join(',')})`).all(...ids) as Row[];
    for (const row of rows) states.set(String(row.taskId), String(row.state));
  }
  return states;
}

export async function writeMetricTaskState(db: SqlDatabase, taskId: string, state: string, now: number): Promise<void> {
  await db.prepare(`INSERT INTO metric_tasks (taskId, state, updatedAt) VALUES (?, ?, ?)
    ON CONFLICT (taskId) DO UPDATE SET state = excluded.state, updatedAt = excluded.updatedAt`).run(taskId, state, now);
}

// ── outcomes ───────────────────────────────────────────────────────────────

export interface OutcomeRow {
  taskId: string; organizationId: string; projectId: string;
  outcome: TaskOutcome; dim: string;
  /** When it started (its first view, or its creation if before the record) and when it reached this outcome. */
  startedAt: number; at: number;
  /** Landed: ms from its start to landing; else 0. */
  value: number;
}

/** Set a task's outcome (it replaces the one before). Call inside a transaction. */
export async function writeOutcome(db: SqlDatabase, row: OutcomeRow): Promise<void> {
  await db.prepare(`INSERT INTO metric_outcomes (taskId, organizationId, projectId, outcome, dim, startedAt, at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (taskId) DO UPDATE SET organizationId = excluded.organizationId, projectId = excluded.projectId, outcome = excluded.outcome,
      dim = excluded.dim, startedAt = excluded.startedAt, at = excluded.at, value = excluded.value`)
    .run(row.taskId, row.organizationId, row.projectId, row.outcome, boundedDim(row.dim), row.startedAt, row.at, row.value);
}

/** Tasks of an organization whose outcome was reached in [from, to) — or, with `startedIn`, that started then — optionally of one project. */
export async function readOutcomes(db: SqlDatabase, organizationId: string, from: number, to: number,
  options: { projectId?: string; startedIn?: boolean } = {}): Promise<OutcomeRow[]> {
  const column = options.startedIn ? 'startedAt' : 'at';
  const rows = await db.prepare(`SELECT taskId, organizationId, projectId, outcome, dim, startedAt, at, value FROM metric_outcomes
    WHERE organizationId = ? AND ${column} >= ? AND ${column} < ?${options.projectId ? ' AND projectId = ?' : ''} ORDER BY at`)
    .all(organizationId, from, to, ...(options.projectId ? [options.projectId] : [])) as Row[];
  return rows.map((row) => ({ taskId: String(row.taskId), organizationId: String(row.organizationId), projectId: String(row.projectId),
    outcome: String(row.outcome) as TaskOutcome, dim: String(row.dim), startedAt: Number(row.startedAt), at: Number(row.at), value: Number(row.value) }));
}

/** Of these tasks, those whose view names a pull request (read when they reach Done, which is final: a report has none). */
export async function tasksWithPullRequests(db: SqlDatabase, taskIds: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < taskIds.length; i += 100) {
    const ids = taskIds.slice(i, i + 100);
    const rows = await db.prepare(`SELECT id, lastView FROM tasks WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Row[];
    for (const row of rows) {
      let view: { pr?: unknown; prs?: unknown } = {};
      try { view = typeof row.lastView === 'string' ? JSON.parse(row.lastView) ?? {} : (row.lastView as typeof view | null) ?? {}; } catch { /* none */ }
      if (view.pr || (Array.isArray(view.prs) && view.prs.length)) found.add(String(row.id));
    }
  }
  return found;
}

// ── sources ────────────────────────────────────────────────────────────────

/** Task events of these types in (after, through], with only the payload fields named (read in the database). */
export async function metricEvents(db: SqlDatabase, after: number, through: number, types: readonly string[]):
  Promise<Array<{ seq: number; taskId: string; type: string; ts: number; payload: string }>> {
  const rows = await db.prepare(`SELECT seq, taskId, type, ts, payload FROM events WHERE seq > ? AND seq <= ?
    AND type IN (${types.map(() => '?').join(',')}) ORDER BY seq`).all(after, through, ...types) as Row[];
  return rows.map((row) => ({ seq: Number(row.seq), taskId: String(row.taskId), type: String(row.type), ts: Number(row.ts), payload: String(row.payload) }));
}

/** Project events of these types received in (after, through]. */
export async function metricProjectEvents(db: SqlDatabase, after: number, through: number, types: readonly string[]):
  Promise<Array<{ id: string; organizationId: string; projectId: string; type: string; occurredAt: number; receivedAt: number; payload: string }>> {
  const rows = await db.prepare(`SELECT id, organizationId, projectId, type, occurredAt, receivedAt, payload FROM project_events
    WHERE receivedAt > ? AND receivedAt <= ? AND type IN (${types.map(() => '?').join(',')}) ORDER BY receivedAt`)
    .all(after, through, ...types) as Row[];
  return rows.map((row) => ({ id: String(row.id), organizationId: String(row.organizationId), projectId: String(row.projectId),
    type: String(row.type), occurredAt: Number(row.occurredAt), receivedAt: Number(row.receivedAt), payload: String(row.payload) }));
}

/**
 * Setup runs recorded only as steps (role `setup`, wiki features/setup-steps)
 * that started at or after `from` and ended: the history from before each run
 * wrote its `setup.ended` summary. Read once, when the ledger first projects
 * setup time (MetricsLedger.setupHistory); `agent_turns` finds them, their
 * steps (by task, the primary key) time the phases, and the run step's first
 * and last events say which run it was and how it ended.
 */
export async function setupStepRuns(db: SqlDatabase, from: number): Promise<Array<{ taskId: string; turn: string; title: string; outcome: string;
  startedAt: number; endedAt: number; phases: Array<{ step: string; startedAt: number; endedAt: number }> }>> {
  const turns = await db.prepare(`SELECT taskId, turn FROM agent_turns WHERE role = 'setup' AND startedAt >= ?`).all(from) as Row[];
  const wanted = new Set(turns.map((row) => `${row.taskId}\u0000${row.turn}`));
  const taskIds = [...new Set(turns.map((row) => String(row.taskId)))];
  const out: Awaited<ReturnType<typeof setupStepRuns>> = [];
  for (let i = 0; i < taskIds.length; i += 100) {
    const ids = taskIds.slice(i, i + 100);
    const steps = await db.prepare(`SELECT taskId, turn, step, first, last, startedAt, endedAt, open FROM agent_steps
      WHERE taskId IN (${ids.map(() => '?').join(',')}) AND role = 'setup'`).all(...ids) as Row[];
    const runs = new Map<string, { taskId: string; turn: string; run?: Row; phases: Array<{ step: string; startedAt: number; endedAt: number }> }>();
    for (const step of steps) {
      const key = `${step.taskId}\u0000${step.turn}`;
      if (!wanted.has(key)) continue;
      const entry = runs.get(key) ?? { taskId: String(step.taskId), turn: String(step.turn), phases: [] };
      runs.set(key, entry);
      if (String(step.step) === 'setup') entry.run = step;
      else entry.phases.push({ step: String(step.step), startedAt: Number(step.startedAt), endedAt: Number(step.endedAt) });
    }
    // A run still open (under way, or waiting for room) is summarized when it ends.
    const ended = [...runs.values()].filter((entry) => entry.run && Number(entry.run.open) === 0);
    const seqs = [...new Set(ended.flatMap((entry) => [Number(entry.run!.first), Number(entry.run!.last)]))];
    const payloads = new Map<number, Record<string, unknown>>();
    for (let j = 0; j < seqs.length; j += 200) {
      const batch = seqs.slice(j, j + 200);
      const rows = await db.prepare(`SELECT seq, payload FROM events WHERE seq IN (${batch.map(() => '?').join(',')})`).all(...batch) as Row[];
      for (const row of rows) {
        try { payloads.set(Number(row.seq), typeof row.payload === 'string' ? JSON.parse(row.payload) ?? {} : (row.payload as Record<string, unknown>) ?? {}); }
        catch { /* unreadable: the run is skipped */ }
      }
    }
    for (const entry of ended) {
      const first = payloads.get(Number(entry.run!.first)), last = payloads.get(Number(entry.run!.last));
      if (!first || !last) continue;
      out.push({ taskId: entry.taskId, turn: entry.turn, title: String(first.title ?? ''), outcome: String(last.phase ?? ''),
        startedAt: Number(entry.run!.startedAt), endedAt: Number(entry.run!.endedAt), phases: entry.phases });
    }
  }
  return out;
}

/** Agent-turn admissions (one per attempt) made in (after, through]. */
export async function admissionsBetween(db: SqlDatabase, after: number, through: number):
  Promise<Array<{ id: string; organizationId: string; projectId: string; taskId: string; provider: string; model: string | null; createdAt: number;
    restartCause: string | null; restartFailure: string | null }>> {
  const rows = await db.prepare(`SELECT id, organizationId, projectId, taskId, provider, model, createdAt, restartCause, restartFailure FROM usage_admissions
    WHERE createdAt > ? AND createdAt <= ? AND kind = 'agent' ORDER BY createdAt`).all(after, through) as Row[];
  return rows.map((row) => ({ id: String(row.id), organizationId: String(row.organizationId), projectId: String(row.projectId),
    taskId: String(row.taskId), provider: String(row.provider), model: row.model == null ? null : String(row.model), createdAt: Number(row.createdAt),
    restartCause: row.restartCause == null ? null : String(row.restartCause),
    restartFailure: row.restartFailure == null ? null : String(row.restartFailure) }));
}

/** Usage rows that cost something, of one organization, overlapping [from, to). Long rows start at most `reach` before `from`. */
export async function spendRows(db: SqlDatabase, organizationId: string, from: number, to: number, reach = 7 * DAY_MS):
  Promise<Array<{ projectId: string | null; taskId: string | null; provider: string; kind: string; quantity: number; costMicros: number;
    metadata: string | null; startedAt: number; endedAt: number }>> {
  const rows = await db.prepare(`SELECT projectId, taskId, provider, kind, quantity, costMicros, metadata, startedAt, endedAt FROM usage_events
    WHERE organizationId = ? AND startedAt >= ? AND startedAt < ? AND kind IN ('agent.tokens', 'world.active', 'world.disk')
      AND (endedAt > ? OR startedAt >= ?)`).all(organizationId, from - reach, to, from, from) as Row[];
  return rows.map((row) => ({ projectId: row.projectId == null ? null : String(row.projectId), taskId: row.taskId == null ? null : String(row.taskId),
    provider: String(row.provider), kind: String(row.kind), quantity: Number(row.quantity) || 0, costMicros: Number(row.costMicros) || 0,
    metadata: row.metadata == null ? null : String(row.metadata), startedAt: Number(row.startedAt), endedAt: Number(row.endedAt) }));
}

/** Organizations with usage since `since` (the spend recomputation's list). */
export async function organizationsWithUsage(db: SqlDatabase, since: number): Promise<string[]> {
  const rows = await db.prepare(`SELECT id FROM organizations`).all() as Row[];
  const ids = rows.map((row) => String(row.id));
  if (!ids.includes('org_personal')) ids.push('org_personal');
  const active: string[] = [];
  for (const id of ids) {
    const row = await db.prepare('SELECT 1 AS found FROM usage_events WHERE organizationId = ? AND startedAt >= ? LIMIT 1').get(id, since);
    if (row) active.push(id);
  }
  return active;
}

// ── incidents ──────────────────────────────────────────────────────────────

export interface IncidentRow {
  id: string; organizationId: string; rule: string; scope: string; projectId?: string;
  openedAt: number; lastSeenAt: number; clearingSince?: number; closedAt?: number;
  summary: string; detail: Record<string, unknown>;
}
const incidentOf = (row: Row): IncidentRow => {
  let detail: Record<string, unknown> = {};
  try { detail = JSON.parse(String(row.detail)) ?? {}; } catch { /* none */ }
  return { id: String(row.id), organizationId: String(row.organizationId), rule: String(row.rule), scope: String(row.scope),
    ...(row.projectId ? { projectId: String(row.projectId) } : {}), openedAt: Number(row.openedAt), lastSeenAt: Number(row.lastSeenAt),
    ...(row.clearingSince != null ? { clearingSince: Number(row.clearingSince) } : {}), ...(row.closedAt != null ? { closedAt: Number(row.closedAt) } : {}),
    summary: String(row.summary), detail };
};

export async function openIncidents(db: SqlDatabase, organizationId: string): Promise<IncidentRow[]> {
  return ((await db.prepare('SELECT * FROM metric_incidents WHERE organizationId = ? AND closedAt IS NULL ORDER BY openedAt').all(organizationId)) as Row[]).map(incidentOf);
}

export async function incidentsSince(db: SqlDatabase, organizationId: string, since: number): Promise<IncidentRow[]> {
  return ((await db.prepare(`SELECT * FROM metric_incidents WHERE organizationId = ? AND (closedAt IS NULL OR closedAt >= ?)
    ORDER BY openedAt DESC LIMIT 100`).all(organizationId, since)) as Row[]).map(incidentOf);
}

/** Open an incident unless one is open for the rule and scope. Returns whether it opened. */
export async function openIncident(db: SqlDatabase, incident: Omit<IncidentRow, 'lastSeenAt'>): Promise<boolean> {
  return db.transaction(async () => {
    const open = await db.prepare('SELECT id FROM metric_incidents WHERE organizationId = ? AND rule = ? AND scope = ? AND closedAt IS NULL')
      .get(incident.organizationId, incident.rule, incident.scope);
    if (open) return false;
    await db.prepare(`INSERT INTO metric_incidents (id, organizationId, rule, scope, projectId, openedAt, lastSeenAt, summary, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`).run(incident.id, incident.organizationId, incident.rule, incident.scope,
      incident.projectId ?? null, incident.openedAt, incident.openedAt, incident.summary, JSON.stringify(incident.detail));
    return true;
  });
}

export async function touchIncident(db: SqlDatabase, id: string, at: number, summary: string, detail: Record<string, unknown>): Promise<void> {
  await db.prepare('UPDATE metric_incidents SET lastSeenAt = ?, clearingSince = NULL, summary = ?, detail = ? WHERE id = ? AND closedAt IS NULL')
    .run(at, summary, JSON.stringify(detail), id);
}

export async function markClearing(db: SqlDatabase, id: string, at: number): Promise<void> {
  await db.prepare('UPDATE metric_incidents SET clearingSince = ? WHERE id = ? AND closedAt IS NULL AND clearingSince IS NULL').run(at, id);
}

/** Close an open incident; returns whether this call closed it. */
export async function closeIncident(db: SqlDatabase, id: string, at: number): Promise<boolean> {
  return Number((await db.prepare('UPDATE metric_incidents SET closedAt = ? WHERE id = ? AND closedAt IS NULL').run(at, id)).changes) > 0;
}
