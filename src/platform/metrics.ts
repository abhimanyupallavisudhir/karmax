import type { Store } from '../store/db.js';
import {
  boundedDim, CI_CLASSES, DAY_MS, HOUR_MS, METRICS_PERIODS, normalizeThresholds, ratioRose, rateRose,
  SETUP_CAUSES, setupCause, THRESHOLD_RULES, type MetricName, type RateWindows, type RuleFinding, type ThresholdRuleId, type Thresholds,
} from '../domain/metrics.js';
import { conversationalTask } from '../domain/attention.js';
import { syntheticTask } from '../domain/metrics.js';
import {
  activeOrganizations, admissionsBetween, closeIncident, dayOf, factId, incidentsSince, insertFacts, markClearing, metricEvents,
  metricProjectEvents, openIncident, openIncidents, organizationsWithUsage, pruneFacts, readDays, readFacts, readMetricTaskStates,
  replaceCostDays, spendRows, touchIncident, writeMetricTaskState, type Fact, type IncidentRow,
} from '../store/metrics.js';
import { touchesBetween } from '../store/attention.js';
import { usageCostUsd } from '../scheduling/costs.js';
import { consoleOrigin, taskPath } from '../domain/console-links.js';

/**
 * Operational metrics (wiki features/metrics): the projector that turns what
 * tavya records — task events, project events (GitHub deliveries, deploys),
 * agent-turn admissions and usage — into daily rollups; the report the API,
 * the metrics_report tool and Insights read; and the watch that wakes the
 * organization's CEO when a threshold fires and again when it recovers.
 *
 * Like the attention record (src/platform/attention.ts) it reads every source
 * past a cursor (kv `metrics:cursor`) in bounded ranges, writes facts under
 * ids derived from what they count, so a range read twice writes nothing, and
 * runs beside the writers, never inside them: a bug here can delay a number,
 * never fail an event (#1105). A fresh cursor backfills 30 days, starting a
 * week earlier to learn what state each task was in.
 */

/** Task events that start, end or explain something counted. */
export const METRIC_EVENT_TYPES = [
  'view.updated', 'world.resized', 'world.hibernated', 'world.auto-sized',
  'github.ci.rerun-requested', 'github.ci.target-red', 'github.ci.elsewhere-red', 'github.ci.repair-requested', 'github.ci.validation-current',
] as const;
/** Project events: every GitHub delivery is one (src/integrations/github-app.ts inboxEvents), and each release says so. */
export const METRIC_PROJECT_EVENT_TYPES = ['github.workflow_run.completed', 'tavya.deployed'] as const;

const CURSOR_KEY = 'metrics:cursor';
const RED_KEY = 'metrics:red';
const RANGE = 20_000;
const TIME_RANGE = 6 * HOUR_MS;
/** Rows newer than this may still be committing: read them next pass. */
const SETTLE_MS = 2 * 60_000;
/** Spend is recomputed whole for its last days (usage rows arrive after the run they bill). */
const COST_DAYS = 3;
const COST_EVERY_MS = 10 * 60_000;
const FACTS_KEPT_MS = 100 * DAY_MS;
const RED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);

interface Cursor {
  seq: number; recordFrom: number; readFrom: number; startedAt: number;
  projectEventsAt: number; admittedAt: number;
  /** When spend was last recomputed, and from which day the first recomputation started. */
  costAt?: number;
}
interface TaskState {
  seq?: number;
  /** Started within reach: counted. Before reach: `startedAt` is the task's creation. */
  startedAt?: number;
  counted?: boolean;
  status?: string;
  stage?: string;
  stopped?: boolean;
  done?: boolean;
  cancelled?: boolean;
  ciWaitSince?: number;
}
interface RedEpisode { organizationId: string; projectId: string; repository: string; workflow: string; since: number; url?: string; runId?: number }
type RedState = Record<string, RedEpisode>;

const parse = (payload: string): Record<string, any> => { try { return JSON.parse(payload) ?? {}; } catch { return {}; } };

export interface MetricsProjection { events: number; facts: number; caughtUp: boolean; seq: number }

export class MetricsLedger {
  constructor(private readonly store: Store, private readonly options: {
    now?: () => number; backfillDays?: number; warmupDays?: number; range?: number;
  } = {}) {}

  private now() { return this.options.now?.() ?? Date.now(); }

  private async cursor(): Promise<Cursor> {
    const raw = await this.store.kvGet(CURSOR_KEY);
    if (raw) { try { return JSON.parse(raw) as Cursor; } catch { /* rebuilt below */ } }
    const now = this.now();
    const recordFrom = now - (this.options.backfillDays ?? 30) * DAY_MS;
    const readFrom = recordFrom - (this.options.warmupDays ?? 7) * DAY_MS;
    const max = Number(((await this.store.db.prepare('SELECT MAX(seq) AS seq FROM events').get()) as { seq?: unknown } | undefined)?.seq ?? 0);
    const first = ((await this.store.db.prepare('SELECT MIN(seq) AS seq FROM events WHERE ts >= ?').get(readFrom)) as { seq?: unknown } | undefined)?.seq;
    return { seq: first != null ? Number(first) - 1 : max, recordFrom, readFrom, startedAt: now,
      projectEventsAt: recordFrom, admittedAt: recordFrom };
  }

  private async save(cursor: Cursor) { await this.store.kvSet(CURSOR_KEY, JSON.stringify(cursor)); }

  /** Where the record starts: nothing before it was projected. */
  async coverage(): Promise<{ from: number; seq: number } | undefined> {
    const raw = await this.store.kvGet(CURSOR_KEY);
    if (!raw) return undefined;
    try { const cursor = JSON.parse(raw) as Cursor; return { from: cursor.recordFrom, seq: cursor.seq }; } catch { return undefined; }
  }

  /** Project everything past the cursors, a bounded range at a time, until caught up or out of time. */
  async project({ budgetMs = 5_000, signal }: { budgetMs?: number; signal?: AbortSignal } = {}): Promise<MetricsProjection> {
    const started = Date.now();
    const more = () => !signal?.aborted && Date.now() - started < budgetMs;
    let cursor = await this.cursor();
    let events = 0, facts = 0;
    // Task events, by seq.
    const watermark = await this.store.eventWatermark();
    const max = Number(((await this.store.db.prepare('SELECT MAX(seq) AS seq FROM events').get()) as { seq?: unknown } | undefined)?.seq ?? 0);
    const top = Math.min(max, watermark < 0 ? cursor.seq : watermark);
    while (cursor.seq < top && more()) {
      const through = Math.min(top, cursor.seq + (this.options.range ?? RANGE));
      const rows = (await metricEvents(this.store.db, cursor.seq, through, METRIC_EVENT_TYPES)).map((row) => ({ ...row, payload: parse(row.payload) }));
      facts += await this.applyTaskEvents(rows, cursor);
      events += rows.length;
      cursor = { ...cursor, seq: through };
      await this.save(cursor);
    }
    const settled = this.now() - SETTLE_MS;
    // Project events (GitHub deliveries, deploys), by when they arrived.
    while (cursor.projectEventsAt < settled && more()) {
      const through = Math.min(settled, cursor.projectEventsAt + TIME_RANGE);
      facts += await this.applyProjectEvents(cursor.projectEventsAt, through, cursor);
      cursor = { ...cursor, projectEventsAt: through };
      await this.save(cursor);
    }
    // Agent-turn attempts, by when they were admitted.
    while (cursor.admittedAt < settled && more()) {
      const through = Math.min(settled, cursor.admittedAt + TIME_RANGE);
      facts += await this.applyAdmissions(cursor.admittedAt, through, cursor);
      cursor = { ...cursor, admittedAt: through };
      await this.save(cursor);
    }
    // Spend: the recent days recomputed whole, now and then; the first time, every day since the record starts.
    if (more() && (cursor.costAt == null || this.now() - cursor.costAt >= COST_EVERY_MS)) {
      const now = this.now();
      const from = cursor.costAt == null ? cursor.recordFrom : now - (COST_DAYS - 1) * DAY_MS;
      for (const organizationId of await organizationsWithUsage(this.store.db, from - 7 * DAY_MS)) await this.recomputeSpend(organizationId, from, now);
      cursor = { ...cursor, costAt: now };
      await this.save(cursor);
      await pruneFacts(this.store.db, now - FACTS_KEPT_MS);
    }
    const caughtUp = cursor.seq >= top && cursor.projectEventsAt >= settled - 60_000 && cursor.admittedAt >= settled - 60_000;
    return { events, facts, caughtUp, seq: cursor.seq };
  }

  // ── task events ──────────────────────────────────────────────────────────

  private async applyTaskEvents(rows: Array<{ seq: number; taskId: string; type: string; ts: number; payload: Record<string, any> }>, cursor: Cursor): Promise<number> {
    if (!rows.length) return 0;
    const taskIds = [...new Set(rows.map((row) => row.taskId))];
    const [states, tasks] = await Promise.all([readMetricTaskStates(this.store.db, taskIds), this.tasks(taskIds)]);
    const touched = new Map<string, TaskState>();
    const facts: Fact[] = [];
    for (const row of rows) {
      const task = tasks.get(row.taskId);
      // tavya checking itself is not the organization's work.
      if (!task || task.synthetic) continue;
      let state = touched.get(row.taskId);
      if (!state) {
        state = {};
        const raw = states.get(row.taskId);
        if (raw) { try { state = JSON.parse(raw) as TaskState; } catch { state = {}; } }
        touched.set(row.taskId, state);
      }
      if (state.seq != null && row.seq <= state.seq) continue;
      state.seq = row.seq;
      const add = (fact: Omit<Fact, 'organizationId' | 'projectId' | 'taskId'>) => {
        if (fact.at >= cursor.recordFrom) facts.push({ ...fact, organizationId: task.organizationId, projectId: task.projectId, taskId: row.taskId });
      };
      this.reduce(state, row, task, cursor, add);
    }
    let written = 0;
    await this.store.db.transaction(async () => {
      written = await insertFacts(this.store.db, facts);
      const now = this.now();
      for (const [taskId, state] of touched) await writeMetricTaskState(this.store.db, taskId, JSON.stringify(state), now);
    });
    return written;
  }

  private reduce(state: TaskState, row: { seq: number; taskId: string; type: string; ts: number; payload: Record<string, any> },
    task: TaskInfo, cursor: Cursor, add: (fact: Omit<Fact, 'organizationId' | 'projectId' | 'taskId'>) => void): void {
    const { type, payload, ts, seq, taskId } = row;
    const closeCiWait = (at: number) => {
      if (state.ciWaitSince == null) return;
      add({ id: factId('ciwait', taskId, state.ciWaitSince), metric: 'ci.waited', at, value: Math.max(0, at - state.ciWaitSince) });
      state.ciWaitSince = undefined;
    };
    if (type === 'view.updated') {
      const status = String(payload.status ?? '');
      const rawStage = String(payload.stage ?? '');
      // Before 1.27 a failure was a stage of its own: the stage it failed in is the one before.
      const stage = rawStage === 'escalated' ? state.stage ?? 'escalated' : rawStage;
      const conversation = conversationalTask(task.params);
      if (state.startedAt == null) {
        // Its first view: it started now, if it was made within reach (else it started before the record).
        if (task.createdAt >= cursor.readFrom) {
          state.startedAt = ts;
          state.counted = true;
          if (!conversation) add({ id: factId('started', taskId), metric: 'task.started', at: ts });
        } else state.startedAt = task.createdAt;
      }
      const stopped = status === 'failed' || status === 'blocked' || rawStage === 'escalated' || payload.waitingReason === 'error';
      if (stopped && !state.stopped) {
        add({ id: factId('failed', taskId, seq), metric: 'task.failed', dim: stage, at: ts });
        if (stage === 'setup') add({ id: factId('setup', taskId, seq), metric: 'setup.failed',
          dim: setupCause(`${payload.error ?? ''}\n${payload.waitingDetail ?? ''}`), at: ts });
      }
      state.stopped = stopped;
      if (status === 'done' && !state.done && !conversation)
        add({ id: factId('landed', taskId), metric: 'task.landed', at: ts, value: Math.max(0, ts - (state.startedAt ?? task.createdAt)) });
      if (status === 'cancelled' && !state.cancelled && !state.done && !conversation)
        add({ id: factId('cancelled', taskId), metric: 'task.cancelled', at: ts });
      if (status === 'done') state.done = true;
      if (status === 'cancelled') state.cancelled = true;
      // A wait on a red target ends when the pull request leaves landing.
      if (status === 'done' || status === 'cancelled' || !['merge', 'pr'].includes(stage)) closeCiWait(ts);
      state.status = status;
      if (rawStage !== 'escalated') state.stage = rawStage;
      return;
    }
    if (type === 'world.resized' || (type === 'world.hibernated' && payload.resize)) {
      const resize = type === 'world.resized' ? payload : payload.resize;
      const from = resize?.from ?? {}, to = resize?.to ?? {};
      const grew = (key: string) => Number(to[key] ?? 0) > Number(from[key] ?? 0);
      const what = grew('memoryMb') ? 'memory' : grew('diskGb') ? 'disk' : grew('cpu') ? 'cpu' : 'smaller';
      add({ id: factId('resize', taskId, seq), metric: 'world.resized', dim: what, at: ts });
      return;
    }
    // Auto moving a task up a size after it ran out of memory (src/world/auto-size.ts
    // bumpAutoSize); the move itself records no world.resized. Its sizing at creation is no resize.
    if (type === 'world.auto-sized') {
      if (payload.bump) add({ id: factId('resize', taskId, seq), metric: 'world.resized', dim: 'memory', at: ts });
      return;
    }
    if (type === 'github.ci.rerun-requested') {
      const run = `${payload.runId ?? 0}:${payload.observedAttempt ?? payload.attempt ?? 0}`;
      // Before #1146 a rerun had no reason: it was GitHub's own failure (a runner, its setup, a cancellation).
      const reason = String(payload.reason ?? 'github-retry');
      add({ id: factId('rerun', taskId, run), metric: 'ci.rerun', dim: reason, at: ts });
      if (reason === 'infrastructure' || reason === 'github-retry') add({ id: factId('cifail', taskId, run, 'infra'), metric: 'ci.failure', dim: 'infrastructure', at: ts });
      return;
    }
    if (type === 'github.ci.target-red' || type === 'github.ci.elsewhere-red') {
      add({ id: factId('cifail', taskId, String(payload.key ?? seq), 'shared'), metric: 'ci.failure', dim: 'shared', at: ts });
      state.ciWaitSince ??= ts;
      return;
    }
    if (type === 'github.ci.repair-requested') {
      add({ id: factId('cifail', taskId, String(payload.key ?? seq), String(payload.runId ?? 0), 'own'), metric: 'ci.failure', dim: 'own', at: ts });
      closeCiWait(ts);
      return;
    }
    if (type === 'github.ci.validation-current' && String(payload.state ?? '') === 'success') closeCiWait(ts);
  }

  private async tasks(taskIds: string[]): Promise<Map<string, TaskInfo>> {
    const tasks = new Map<string, TaskInfo>();
    for (let i = 0; i < taskIds.length; i += 200) {
      const ids = taskIds.slice(i, i + 200);
      const rows = await this.store.db.prepare(`SELECT t.id, t.projectId, t.title, t.params, t.createdAt, COALESCE(p.organizationId, 'org_personal') AS organizationId
        FROM tasks t JOIN projects p ON p.id = t.projectId WHERE t.id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Array<Record<string, unknown>>;
      for (const row of rows) {
        let params: Record<string, unknown> = {};
        try { params = typeof row.params === 'string' ? JSON.parse(row.params) : (row.params as Record<string, unknown> | null) ?? {}; } catch { /* none */ }
        // Only what is read here: the rest of a task's params can be large.
        tasks.set(String(row.id), { organizationId: String(row.organizationId), projectId: String(row.projectId), createdAt: Number(row.createdAt),
          params: { computer: params.computer, coordinator: params.coordinator }, synthetic: syntheticTask({ title: String(row.title ?? '') }) });
      }
    }
    return tasks;
  }

  // ── project events: default branches and deploys ─────────────────────────

  private async applyProjectEvents(after: number, through: number, cursor: Cursor): Promise<number> {
    const rows = await metricProjectEvents(this.store.db, after, through, METRIC_PROJECT_EVENT_TYPES);
    if (!rows.length) return 0;
    const red = parseRed(await this.store.kvGet(RED_KEY));
    const facts: Fact[] = [];
    for (const row of rows) {
      const payload = parse(row.payload);
      if (row.type === 'tavya.deployed') {
        if (row.occurredAt >= cursor.recordFrom) facts.push({ id: factId('deploy', String(payload.revision ?? ''), row.occurredAt), organizationId: '*', projectId: '*',
          metric: 'deploy', at: row.occurredAt });
        continue;
      }
      const run = payload.workflow_run ?? {};
      const repository = payload.repository ?? {};
      const branch = String(run.head_branch ?? '');
      const defaultBranch = String(repository.default_branch ?? '');
      if (!branch || branch !== defaultBranch || !['push', 'schedule', 'workflow_dispatch'].includes(String(run.event ?? 'push'))) continue;
      const repo = String(repository.full_name ?? repository.id ?? '');
      // One name for the branch's workflow: "karmax · CI".
      const workflow = boundedDim(`${repo.split('/').pop()} · ${run.name ?? 'workflow'}`);
      const key = `${row.organizationId}|${repo}|${workflow}`;
      const conclusion = String(run.conclusion ?? '').toLowerCase();
      const at = Number(Date.parse(String(run.updated_at ?? ''))) || row.occurredAt;
      if (RED_CONCLUSIONS.has(conclusion)) {
        red[key] ??= { organizationId: row.organizationId, projectId: row.projectId, repository: repo, workflow, since: at,
          ...(run.html_url ? { url: String(run.html_url) } : {}), ...(run.id ? { runId: Number(run.id) } : {}) };
      } else if (conclusion === 'success' && red[key]) {
        const episode = red[key]!;
        delete red[key];
        if (at >= cursor.recordFrom) facts.push({ id: factId('red', row.organizationId, repo, workflow, episode.since), organizationId: row.organizationId,
          projectId: episode.projectId, metric: 'ci.red', dim: workflow, at, value: Math.max(0, at - episode.since) });
      }
    }
    let written = 0;
    await this.store.db.transaction(async () => {
      written = await insertFacts(this.store.db, facts);
      await this.store.kvSet(RED_KEY, JSON.stringify(red));
    });
    return written;
  }

  // ── agent-turn attempts ──────────────────────────────────────────────────

  private async applyAdmissions(after: number, through: number, cursor: Cursor): Promise<number> {
    const rows = await admissionsBetween(this.store.db, after, through);
    const facts: Fact[] = [];
    for (const row of rows) {
      if (row.createdAt < cursor.recordFrom) continue;
      const model = row.model || row.provider;
      const base = { organizationId: row.organizationId, projectId: row.projectId, taskId: row.taskId, dim: model, at: row.createdAt };
      facts.push({ ...base, id: factId('attempt', row.id), metric: 'turn.attempt' });
      // `<turn>:attempt:<n>` (src/domain/turn-admission.ts): the activity ran again after its turn had started.
      const attempt = Number(/:attempt:(\d+)$/.exec(row.id)?.[1] ?? 1);
      if (attempt > 1) facts.push({ ...base, id: factId('restart', row.id), metric: 'turn.restarted' });
    }
    if (!facts.length) return 0;
    let written = 0;
    await this.store.db.transaction(async () => { written = await insertFacts(this.store.db, facts); });
    return written;
  }

  // ── spend ────────────────────────────────────────────────────────────────

  /** One organization's spend for the days in [from, now], recomputed whole from usage_events. */
  async recomputeSpend(organizationId: string, from: number, now = this.now()): Promise<void> {
    const fromDay = dayOf(from), toDay = dayOf(now);
    const rows = await spendRows(this.store.db, organizationId, fromDay * DAY_MS, (toDay + 1) * DAY_MS);
    const sums = new Map<string, { day: number; metric: MetricName; dim: string; projectId: string; count: number; total: number }>();
    const put = (day: number, metric: MetricName, dim: string, projectId: string, count: number, micros: number) => {
      if (day < fromDay || day > toDay || !(micros > 0)) return;
      const key = `${day}\u0000${metric}\u0000${dim}\u0000${projectId}`;
      const entry = sums.get(key);
      if (entry) { entry.count += count; entry.total += micros; } else sums.set(key, { day, metric, dim, projectId, count, total: micros });
    };
    for (const row of rows) {
      const projectId = row.projectId ?? '';
      const metadata = parse(row.metadata ?? '');
      if (row.kind === 'agent.tokens') {
        // What the turn's tokens cost at list price, whoever paid (a subscription, a key, the credit).
        const micros = usageCostUsd({ inputTokens: Number(metadata.inputTokens ?? 0), outputTokens: Number(metadata.outputTokens ?? 0),
          cacheReadTokens: Number(metadata.cacheReadTokens ?? 0), cacheWriteTokens: Number(metadata.cacheWriteTokens ?? 0),
          inputTokensIncludeCacheRead: Boolean(metadata.inputTokensIncludeCacheRead), ...(metadata.models ? { models: metadata.models } : {}) },
          metadata.model ? String(metadata.model) : undefined) * 1e6;
        const day = dayOf(row.startedAt);
        put(day, 'cost.model', String(metadata.model || row.provider), projectId, 1, micros);
        put(day, 'cost.role', String(metadata.role || 'do'), projectId, 1, micros);
        continue;
      }
      // A machine's run, split over the days it spans.
      const start = row.startedAt, end = Math.max(row.endedAt, row.startedAt);
      if (end <= start) { put(dayOf(start), 'cost.compute', row.provider, projectId, 1, row.costMicros); continue; }
      for (let day = dayOf(start); day <= dayOf(end - 1); day++) {
        const share = (Math.min(end, (day + 1) * DAY_MS) - Math.max(start, day * DAY_MS)) / (end - start);
        put(day, 'cost.compute', row.provider, projectId, share, row.costMicros * share);
      }
    }
    await this.store.db.transaction(async () => replaceCostDays(this.store.db, organizationId, fromDay, toDay, [...sums.values()]));
  }
}

interface TaskInfo { organizationId: string; projectId: string; createdAt: number; params: Record<string, unknown>; synthetic: boolean }

function parseRed(raw: string | undefined): RedState {
  try { const value = raw ? JSON.parse(raw) : {}; return value && typeof value === 'object' ? value as RedState : {}; } catch { return {}; }
}

/** Default branches red right now, of one organization. */
export async function redNow(store: Store, organizationId: string): Promise<RedEpisode[]> {
  return Object.values(parseRed(await store.kvGet(RED_KEY))).filter((episode) => episode.organizationId === organizationId)
    .sort((a, b) => a.since - b.since);
}

// ── thresholds ─────────────────────────────────────────────────────────────

const THRESHOLD_SETTINGS = 'metrics-thresholds';
const thresholdScope = (organizationId: string) => `organization:${organizationId}`;

export async function readThresholds(store: Store, organizationId: string): Promise<Thresholds> {
  return normalizeThresholds(await store.getSettings(thresholdScope(organizationId), THRESHOLD_SETTINGS));
}

/** Save changes to some rules (the rest keep theirs); returns them all. */
export async function writeThresholds(store: Store, organizationId: string, changes: Record<string, Record<string, unknown>>): Promise<Thresholds> {
  const current = await readThresholds(store, organizationId);
  const next: Record<string, unknown> = { ...current };
  for (const [id, change] of Object.entries(changes)) next[id] = { ...current[id as ThresholdRuleId], ...change };
  const normalized = normalizeThresholds(next);
  await store.setSettings(thresholdScope(organizationId), THRESHOLD_SETTINGS, normalized as unknown as Record<string, unknown>);
  return normalized;
}

const EXAMPLES = 3;
const examplesOf = (facts: ReadonlyArray<{ taskId?: string; at: number }>) => {
  const ids: string[] = [];
  for (const fact of [...facts].sort((a, b) => b.at - a.at)) {
    if (fact.taskId && !ids.includes(fact.taskId)) ids.push(fact.taskId);
    if (ids.length >= EXAMPLES) break;
  }
  return ids;
};
const count = (facts: ReadonlyArray<{ at: number }>, from: number, to: number) => facts.filter((fact) => fact.at >= from && fact.at < to).length;
const usd = (micros: number) => `$${(micros / 1e6).toFixed(micros >= 100e6 ? 0 : 2)}`;

/**
 * Every rule's finding for an organization at `now`: rolling 7-day windows of
 * facts against the 7 days before (spend by whole UTC days), the last deploy's
 * window when there was one, and default branches red. Reads only bounded
 * ranges, so it also answers "would it have fired then" for a past `now`.
 */
export async function evaluateThresholds(store: Store, organizationId: string, thresholds: Thresholds, now = Date.now()): Promise<RuleFinding[]> {
  const week = 7 * DAY_MS;
  const from = now - 2 * week;
  // A deploy at least 6 hours ago, within the week: its window is compared with the week before it.
  const deploy = (await readFacts(store.db, '*', ['deploy'], now - week, now - 6 * HOUR_MS)).at(-1)?.at;
  const facts = await readFacts(store.db, organizationId,
    ['turn.attempt', 'turn.restarted', 'task.started', 'task.landed', 'task.cancelled', 'task.failed', 'setup.failed'], from, now + 1);
  const of = (metric: MetricName) => facts.filter((fact) => fact.metric === metric);
  const windows = (count: MetricName, base: MetricName): RateWindows => {
    const c = of(count), b = of(base);
    return {
      now: { count: countIn(c, now - week, now), base: countIn(b, now - week, now) },
      previous: { count: countIn(c, from, now - week), base: countIn(b, from, now - week) },
      ...(deploy ? { sinceDeploy: { at: deploy,
        now: { count: countIn(c, deploy, now), base: countIn(b, deploy, now) },
        previous: { count: countIn(c, deploy - week, deploy), base: countIn(b, deploy - week, deploy) } } } : {}),
    };
  };
  const findings: RuleFinding[] = [];
  const rules = thresholds;

  if (rules.restarts.enabled) {
    const result = rateRose(windows('turn.restarted', 'turn.attempt'), rules.restarts, { count: 'restarted', base: 'turn attempts' });
    findings.push({ rule: 'restarts', scope: '', ...result, examples: examplesOf(of('turn.restarted').filter((f) => f.at >= now - week)) });
  }
  if (rules.setupFailures.enabled) {
    const result = rateRose(windows('setup.failed', 'task.started'), rules.setupFailures, { count: 'setup failures', base: 'tasks started' });
    findings.push({ rule: 'setupFailures', scope: '', ...result, examples: examplesOf(of('setup.failed').filter((f) => f.at >= now - week)) });
  }
  if (rules.projectSetup.enabled) {
    const hours = rules.projectSetup.hours ?? 24, min = rules.projectSetup.min ?? 3;
    const recent = of('setup.failed').filter((fact) => fact.at >= now - hours * HOUR_MS);
    const byProject = new Map<string, typeof recent>();
    for (const fact of recent) byProject.set(fact.projectId, [...(byProject.get(fact.projectId) ?? []), fact]);
    for (const [projectId, failures] of byProject) {
      const causes = [...new Set(failures.map((fact) => SETUP_CAUSES[fact.dim as keyof typeof SETUP_CAUSES] ?? fact.dim))];
      findings.push({ rule: 'projectSetup', scope: projectId, projectId, firing: failures.length >= min, value: failures.length, previous: null,
        summary: `${failures.length} setup failure${failures.length === 1 ? '' : 's'} in the last ${hours} h (${causes.join('; ')})`, examples: examplesOf(failures) });
    }
  }
  if (rules.masterRed.enabled) {
    const hours = rules.masterRed.hours ?? 2;
    // Episodes that ended after `now` were open then; those still open are in the red state.
    const closedRed = await readFacts(store.db, organizationId, ['ci.red'], now - 2 * week, now + 30 * DAY_MS);
    const episodes: Array<{ key: string; projectId: string; workflow: string; since: number; url?: string }> = closedRed
      .filter((fact) => fact.at > now && fact.at - fact.value <= now)
      .map((fact) => ({ key: fact.dim, projectId: fact.projectId, workflow: fact.dim, since: fact.at - fact.value }));
    for (const episode of await redNow(store, organizationId))
      if (episode.since <= now) episodes.push({ key: episode.workflow, projectId: episode.projectId, workflow: episode.workflow,
        since: episode.since, ...(episode.url ? { url: episode.url } : {}) });
    for (const episode of episodes) {
      const redHours = (now - episode.since) / HOUR_MS;
      findings.push({ rule: 'masterRed', scope: boundedDim(episode.key), projectId: episode.projectId, firing: redHours > hours,
        value: Math.round(redHours * 10) / 10, previous: null, examples: [],
        summary: `${episode.key} has failed on the default branch for ${redHours.toFixed(1)} h${episode.url ? ` (${episode.url})` : ''}` });
    }
  }
  const landed = of('task.landed');
  const landedNow = countIn(landed, now - week, now), landedBefore = countIn(landed, from, now - week);
  if (rules.costPerLanded.enabled) {
    const today = dayOf(now);
    const days = await readDays(store.db, organizationId, today - 13, today);
    const spend = (a: number, b: number) => days.filter((row) => row.metric !== 'cost.role' && row.metric.startsWith('cost.') && row.day >= a && row.day <= b)
      .reduce((sum, row) => sum + row.total, 0);
    const result = ratioRose({ amount: spend(today - 6, today), landed: landedNow }, { amount: spend(today - 13, today - 7), landed: landedBefore },
      rules.costPerLanded, usd);
    findings.push({ rule: 'costPerLanded', scope: '', ...result, examples: [] });
  }
  if (rules.attentionPerTask.enabled) {
    const touches = await touchesBetween(store.db, organizationId, from, now);
    const result = ratioRose({ amount: count(touches.map((t) => ({ at: t.answeredAt })), now - week, now), landed: landedNow },
      { amount: count(touches.map((t) => ({ at: t.answeredAt })), from, now - week), landed: landedBefore }, rules.attentionPerTask, (v) => `${v.toFixed(2)} touches`);
    findings.push({ rule: 'attentionPerTask', scope: '', ...result,
      examples: examplesOf(touches.filter((t) => t.answeredAt >= now - week).map((t) => ({ taskId: t.taskId, at: t.answeredAt }))) });
  }
  if (rules.successRate.enabled) {
    const outcomes = (a: number, b: number) => {
      const l = countIn(landed, a, b), all = l + countIn(of('task.cancelled'), a, b) + countIn(of('task.failed'), a, b);
      return { landed: l, all, share: all ? l / all : null };
    };
    const a = outcomes(now - week, now), b = outcomes(from, now - week);
    const drop = rules.successRate.factor ?? 0.2, min = rules.successRate.min ?? 10;
    const firing = a.share != null && b.share != null && a.all >= min && b.all >= min && b.share - a.share >= drop;
    const share = (value: number | null) => (value == null ? '—' : `${Math.round(value * 100)} %`);
    findings.push({ rule: 'successRate', scope: '', firing, value: a.share, previous: b.share,
      summary: `Last 7 days: ${a.landed} of ${a.all} finished tasks landed (${share(a.share)}) vs ${share(b.share)} the 7 days before`,
      examples: examplesOf([...of('task.failed'), ...of('task.cancelled')].filter((f) => f.at >= now - week)) });
  }
  return findings;
}
const countIn = (facts: ReadonlyArray<{ at: number }>, from: number, to: number) => count(facts, from, to);

/** How long a rule must stay quiet before its incident counts as recovered: a
 * rolling window crossing its threshold back and forth is one incident. A
 * branch that turned green has recovered at once. */
export const RECOVERY_MS = 6 * HOUR_MS;
const recoveryMs = (rule: string) => (rule === 'masterRed' ? 0 : RECOVERY_MS);

export interface MetricsWatchDeps {
  /** Say something to the organization's CEO (src/platform/api.ts sayToTask); nothing when it has none. */
  tellCeo(organizationId: string, text: string): Promise<boolean>;
  /** Record a project event in this project, or the organization's CEO project when none is named. */
  emit(organizationId: string, projectId: string | undefined, event: { type: string; key: string; subject: string; payload: Record<string, unknown> }): Promise<void>;
  now?: () => number;
}

/**
 * The thresholds' watch: each pass evaluates every active organization's
 * rules, opens an incident for a rule that fires and has none open, keeps it
 * while it fires, and closes it once the rule has been quiet for RECOVERY_MS.
 * Opening and closing each tell the CEO once and record a project event; a
 * person is never told from here.
 */
export class MetricsWatch {
  constructor(private readonly store: Store, private readonly deps: MetricsWatchDeps) {}

  private now() { return this.deps.now?.() ?? Date.now(); }

  async run(): Promise<{ opened: number; closed: number }> {
    let opened = 0, closed = 0;
    for (const organizationId of await activeOrganizations(this.store.db, dayOf(this.now()) - 14)) {
      const result = await this.evaluate(organizationId).catch((error) => {
        console.warn(`  • Metrics thresholds for ${organizationId} failed: ${error instanceof Error ? error.message : String(error)}`);
        return { opened: 0, closed: 0 };
      });
      opened += result.opened; closed += result.closed;
    }
    return { opened, closed };
  }

  async evaluate(organizationId: string): Promise<{ opened: number; closed: number }> {
    const now = this.now();
    const findings = await evaluateThresholds(this.store, organizationId, await readThresholds(this.store, organizationId), now);
    const open = await openIncidents(this.store.db, organizationId);
    let opened = 0, closed = 0;
    const links = await taskLinks(this.store, findings.flatMap((finding) => finding.examples));
    for (const finding of findings) {
      const incident = open.find((entry) => entry.rule === finding.rule && entry.scope === finding.scope);
      const detail = { value: finding.value, previous: finding.previous, examples: finding.examples };
      if (finding.firing && !incident) {
        const id = factId('incident', organizationId, finding.rule, finding.scope || 'organization', now);
        if (!(await openIncident(this.store.db, { id, organizationId, rule: finding.rule, scope: finding.scope,
          ...(finding.projectId ? { projectId: finding.projectId } : {}), openedAt: now, summary: finding.summary, detail }))) continue;
        opened++;
        const label = THRESHOLD_RULES[finding.rule].label;
        const where = finding.rule === 'projectSetup' && finding.projectId ? (await this.store.getProject(finding.projectId).catch(() => undefined))?.name : undefined;
        const examples = finding.examples.map((taskId) => links.get(taskId)).filter(Boolean);
        await this.deps.emit(organizationId, finding.projectId, { type: 'metrics.threshold.fired', key: `${id}:fired`,
          subject: `metrics:${finding.rule}:${finding.scope || 'organization'}`,
          payload: { incident: id, rule: finding.rule, label, scope: finding.scope, summary: finding.summary, ...detail } }).catch(warn('event'));
        await this.deps.tellCeo(organizationId, [
          `**Metrics: ${label}${where ? ` in ${where}` : ''}** — ${finding.summary}.`,
          ...(examples.length ? [`Examples: ${examples.join(', ')}.`] : []),
          `Incident \`${id}\`; metrics_report lists what is open. A note follows when it recovers.`,
        ].join('\n\n')).catch(warn('message'));
      } else if (finding.firing && incident) {
        await touchIncident(this.store.db, incident.id, now, finding.summary, detail);
      }
    }
    for (const incident of open) {
      const finding = findings.find((entry) => entry.rule === incident.rule && entry.scope === incident.scope);
      if (finding?.firing) continue;
      if (incident.clearingSince == null && recoveryMs(incident.rule) > 0) { await markClearing(this.store.db, incident.id, now); continue; }
      if (now - (incident.clearingSince ?? now) < recoveryMs(incident.rule)) continue;
      if (!(await closeIncident(this.store.db, incident.id, now))) continue;
      closed++;
      const label = THRESHOLD_RULES[incident.rule as ThresholdRuleId]?.label ?? incident.rule;
      const lasted = hoursText(now - incident.openedAt);
      const summary = finding?.summary ?? (incident.rule === 'masterRed' ? 'the default branch is green again' : 'quiet again');
      await this.deps.emit(organizationId, incident.projectId, { type: 'metrics.threshold.recovered', key: `${incident.id}:recovered`,
        subject: `metrics:${incident.rule}:${incident.scope || 'organization'}`,
        payload: { incident: incident.id, rule: incident.rule, label, scope: incident.scope, summary, openedAt: incident.openedAt } }).catch(warn('event'));
      await this.deps.tellCeo(organizationId, `**Recovered: ${label}** (open ${lasted}) — ${summary}.`).catch(warn('message'));
    }
    return { opened, closed };
  }
}
const warn = (what: string) => (error: unknown) => console.warn(`  • Metrics incident ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
const hoursText = (ms: number) => (ms >= 2 * DAY_MS ? `${Math.round(ms / DAY_MS)} days` : `${Math.max(1, Math.round(ms / HOUR_MS))} h`);

/** Markdown links to tasks: `[#12](https://…/tasks/12)`. */
async function taskLinks(store: Store, taskIds: readonly string[]): Promise<Map<string, string>> {
  const links = new Map<string, string>();
  const origin = consoleOrigin();
  for (const taskId of new Set(taskIds)) {
    const task = await store.taskMetadata(taskId).catch(() => undefined);
    if (!task) continue;
    const project = await store.getProject(task.projectId).catch(() => undefined);
    if (!project) continue;
    const organization = project.organizationId ? await store.getOrganization(project.organizationId).catch(() => undefined) : undefined;
    const path = taskPath({ id: task.id, ...(task.num != null ? { num: task.num } : {}) }, project, organization);
    links.set(taskId, `[${task.num != null ? `#${task.num}` : task.title.slice(0, 40)}](${origin}${path})`);
  }
  return links;
}

// ── the report ─────────────────────────────────────────────────────────────

/** A value now, the previous period's, and the change (a fraction; null when there was nothing before). */
export interface Compared { now: number | null; prev: number | null; change: number | null }
const compared = (now: number | null, prev: number | null, digits = 2): Compared => {
  const round = (value: number | null) => (value == null || !Number.isFinite(value) ? null : Math.round(value * 10 ** digits) / 10 ** digits);
  return { now: round(now), prev: round(prev), change: now != null && prev ? Math.round(((now - prev) / prev) * 100) / 100 : null };
};
const ratio = (a: number, b: number) => (b ? a / b : null);
const quantile = (values: number[], q: number): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5))]!;
};
const hours = (ms: number | null) => (ms == null ? null : ms / HOUR_MS);

/** Per day or week, oldest first. `costUsd` only for readers who may see money. */
export interface MetricSeries {
  started: number[]; landed: number[]; failed: number[]; cancelled: number[]; restarts: number[]; setupFailures: number[];
  ciOwn: number[]; ciShared: number[]; ciInfrastructure: number[]; costUsd?: number[];
}

export interface MetricsReport {
  organizationId: string; projectId?: string;
  /** UTC days: the last `days` (today included) against as many before. */
  period: { days: number; from: string; to: string; previousFrom: string };
  /** Where the record starts: a previous period before it is partial. */
  coverage?: { from: string; previousPartial: boolean };
  tasks: { started: Compared; landed: Compared; cancelled: Compared; failed: Compared; landedShare: Compared;
    hoursToLand: { median: Compared; p90: Compared } };
  reliability: { turnAttempts: Compared; restarts: Compared; restartRate: Compared; setupFailures: Compared;
    setupByCause: Array<{ cause: string; label: string; now: number; prev: number }>; resized: Record<string, number>;
    failedByStage: Record<string, number> };
  ci: { failures: Record<string, Compared>; reruns: Compared; rerunsByReason: Record<string, number>;
    hoursWaitedOnTarget: { total: Compared; median: number | null };
    defaultBranchRedHours: Compared; redNow: Array<{ repository: string; workflow: string; hours: number; url?: string; projectId: string }> };
  cost: { usd: Compared; modelUsd: Compared; computeUsd: Compared; perLandedUsd: Compared;
    byProject: Array<{ id: string; name: string; usd: number; landed: number; perLandedUsd: number | null }>;
    byModel: Array<{ model: string; usd: number; turns: number }>; byRole: Array<{ role: string; usd: number; turns: number }>;
    basis: string };
  attention: { touches: Compared; perLanded: Compared; avoidableShare: Compared; approvalWaitHours: Compared; reviewFallThroughs: Compared };
  daily: { from: string; series: MetricSeries };
  weekly: { from: string; series: MetricSeries };
  incidents: Array<{ id: string; rule: string; label: string; scope: string; projectId?: string; openedAt: string; closedAt?: string;
    summary: string; examples: string[] }>;
  thresholds: Thresholds;
}

const isoDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const iso = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export async function metricsReport(store: Store, organizationId: string, options: {
  days?: number; projectId?: string; now?: number; incidents?: 'open' | 'all' | 'none'; coverageFrom?: number;
  /** Projects whose names the caller may read; others count, unnamed. */
  readable?: (projectId: string) => boolean | Promise<boolean>;
} = {}): Promise<MetricsReport> {
  const days = (METRICS_PERIODS as readonly number[]).includes(Number(options.days)) ? Number(options.days) : 7;
  const now = options.now ?? Date.now();
  const today = dayOf(now);
  const firstDay = today - days + 1, previousFirst = firstDay - days;
  const seriesDays = Math.max(14, days);
  const weeks = days >= 90 ? 13 : 8;
  const earliest = Math.min(previousFirst, today - seriesDays + 1, today - weeks * 7 + 1);
  const projectId = options.projectId;
  const rows = await readDays(store.db, organizationId, earliest, today, projectId);
  const from = firstDay * DAY_MS, previousFrom = previousFirst * DAY_MS, end = (today + 1) * DAY_MS;
  const sum = (metric: string, a: number, b: number, field: 'count' | 'total' = 'count', dim?: string) => rows
    .filter((row) => row.metric === metric && row.day >= a && row.day <= b && (dim == null || row.dim === dim))
    .reduce((total, row) => total + row[field], 0);
  const both = (metric: string, field: 'count' | 'total' = 'count', dim?: string) =>
    [sum(metric, firstDay, today, field, dim), sum(metric, previousFirst, firstDay - 1, field, dim)] as const;
  const cmp = (metric: string, field: 'count' | 'total' = 'count', dim?: string) => { const [a, b] = both(metric, field, dim); return compared(a, b); };

  // Facts for what does not add up by day: percentiles.
  const facts = await readFacts(store.db, organizationId, ['task.landed', 'ci.waited'], previousFrom, end, projectId);
  const values = (metric: string, a: number, b: number) => facts.filter((f) => f.metric === metric && f.at >= a && f.at < b).map((f) => f.value);
  const landHours = (a: number, b: number) => values('task.landed', a, b);

  const [started, startedPrev] = both('task.started');
  const [landed, landedPrev] = both('task.landed');
  const [cancelled, cancelledPrev] = both('task.cancelled');
  const [failed, failedPrev] = both('task.failed');
  const [attempts, attemptsPrev] = both('turn.attempt');
  const [restarts, restartsPrev] = both('turn.restarted');
  const dims = (metric: string, a = firstDay, b = today) => {
    const out: Record<string, number> = {};
    for (const row of rows) if (row.metric === metric && row.day >= a && row.day <= b) out[row.dim] = (out[row.dim] ?? 0) + row.count;
    return out;
  };
  const setupNow = dims('setup.failed'), setupPrev = dims('setup.failed', previousFirst, firstDay - 1);
  const spend = (metric: string, a: number, b: number) => sum(metric, a, b, 'total');
  const [modelNow, modelPrev] = [spend('cost.model', firstDay, today), spend('cost.model', previousFirst, firstDay - 1)];
  const [computeNow, computePrev] = [spend('cost.compute', firstDay, today), spend('cost.compute', previousFirst, firstDay - 1)];

  // Names of projects the caller may read.
  const projects = new Map((await store.listProjects()).map((project) => [project.id, project.name]));
  const readableCache = new Map<string, Promise<boolean>>();
  const named = (id: string) => {
    let cached = readableCache.get(id);
    if (!cached) readableCache.set(id, cached = Promise.resolve(options.readable ? options.readable(id) : true).catch(() => false));
    return cached;
  };
  const byProject = new Map<string, { usd: number; landed: number }>();
  for (const row of rows) if (row.day >= firstDay && row.day <= today) {
    if (row.metric === 'cost.model' || row.metric === 'cost.compute') {
      const entry = byProject.get(row.projectId) ?? { usd: 0, landed: 0 };
      entry.usd += row.total / 1e6; byProject.set(row.projectId, entry);
    } else if (row.metric === 'task.landed') {
      const entry = byProject.get(row.projectId) ?? { usd: 0, landed: 0 };
      entry.landed += row.count; byProject.set(row.projectId, entry);
    }
  }
  const top = <T extends { usd: number }>(list: T[]) => list.sort((a, b) => b.usd - a.usd).slice(0, 8);
  const grouped = (metric: string) => {
    const out = new Map<string, { usd: number; turns: number }>();
    for (const row of rows) if (row.metric === metric && row.day >= firstDay && row.day <= today) {
      const entry = out.get(row.dim) ?? { usd: 0, turns: 0 };
      entry.usd += row.total / 1e6; entry.turns += row.count; out.set(row.dim, entry);
    }
    return [...out].map(([key, value]) => ({ key, usd: Math.round(value.usd * 100) / 100, turns: Math.round(value.turns) }));
  };

  // Attention: #1210's touches, never counted again here.
  const touches = await touchesBetween(store.db, organizationId, previousFrom, end, projectId ? { projectId } : {});
  const inPeriod = (t: { answeredAt: number }) => t.answeredAt >= from;
  const now7 = touches.filter(inPeriod), prev7 = touches.filter((t) => !inPeriod(t));
  const approvalWait = (list: typeof touches) => quantile(list.filter((t) => t.kind === 'approval').map((t) => Math.max(0, t.answeredAt - t.raisedAt)), 0.5);
  const fallThroughs = (list: typeof touches) => list.filter((t) => t.cause === 'review-fell-through').length;

  const red = (await redNow(store, organizationId)).filter((episode) => !projectId || episode.projectId === projectId);
  const series = (firstOf: number, length: number, width: number): MetricSeries => {
    const pick = (metric: string, field: 'count' | 'total' = 'count', dim?: string, scale = 1) => Array.from({ length }, (_, index) => {
      const a = firstOf + index * width, b = a + width - 1;
      return Math.round((sum(metric, a, b, field, dim) / scale) * 100) / 100;
    });
    return {
      started: pick('task.started'), landed: pick('task.landed'), failed: pick('task.failed'), cancelled: pick('task.cancelled'),
      restarts: pick('turn.restarted'), setupFailures: pick('setup.failed'), ciOwn: pick('ci.failure', 'count', 'own'),
      ciShared: pick('ci.failure', 'count', 'shared'), ciInfrastructure: pick('ci.failure', 'count', 'infrastructure'),
      costUsd: Array.from({ length }, (_, index) => {
        const a = firstOf + index * width, b = a + width - 1;
        return Math.round(((spend('cost.model', a, b) + spend('cost.compute', a, b)) / 1e6) * 100) / 100;
      }),
    };
  };
  const weeklyFirst = today - weeks * 7 + 1;

  const incidentRows: IncidentRow[] = options.incidents === 'none' ? []
    : options.incidents === 'all' ? await incidentsSince(store.db, organizationId, now - 30 * DAY_MS)
      : await openIncidents(store.db, organizationId);
  const visible = incidentRows.filter((incident) => !projectId || !incident.projectId || incident.projectId === projectId);
  const links = await taskLinks(store, visible.flatMap((incident) => (incident.detail.examples as string[] | undefined) ?? []));
  const coverageFrom = options.coverageFrom;

  return {
    organizationId, ...(projectId ? { projectId } : {}),
    period: { days, from: isoDay(firstDay), to: isoDay(today), previousFrom: isoDay(previousFirst) },
    ...(coverageFrom != null ? { coverage: { from: iso(coverageFrom), previousPartial: previousFrom < coverageFrom } } : {}),
    tasks: {
      started: compared(started, startedPrev), landed: compared(landed, landedPrev), cancelled: compared(cancelled, cancelledPrev),
      failed: compared(failed, failedPrev),
      landedShare: compared(ratio(landed, landed + cancelled + failed), ratio(landedPrev, landedPrev + cancelledPrev + failedPrev)),
      hoursToLand: {
        median: compared(hours(quantile(landHours(from, end), 0.5)), hours(quantile(landHours(previousFrom, from), 0.5)), 1),
        p90: compared(hours(quantile(landHours(from, end), 0.9)), hours(quantile(landHours(previousFrom, from), 0.9)), 1),
      },
    },
    reliability: {
      turnAttempts: compared(attempts, attemptsPrev), restarts: compared(restarts, restartsPrev),
      restartRate: compared(ratio(restarts, attempts), ratio(restartsPrev, attemptsPrev), 3),
      setupFailures: cmp('setup.failed'),
      setupByCause: [...new Set([...Object.keys(setupNow), ...Object.keys(setupPrev)])]
        .map((cause) => ({ cause, label: SETUP_CAUSES[cause as keyof typeof SETUP_CAUSES] ?? cause, now: setupNow[cause] ?? 0, prev: setupPrev[cause] ?? 0 }))
        .sort((a, b) => b.now - a.now || b.prev - a.prev),
      resized: dims('world.resized'),
      failedByStage: dims('task.failed'),
    },
    ci: {
      failures: Object.fromEntries(Object.keys(CI_CLASSES).map((key) => [key, cmp('ci.failure', 'count', key)])),
      reruns: cmp('ci.rerun'), rerunsByReason: dims('ci.rerun'),
      hoursWaitedOnTarget: { total: compared(hours(sum('ci.waited', firstDay, today, 'total')), hours(sum('ci.waited', previousFirst, firstDay - 1, 'total')), 1),
        median: (() => { const median = hours(quantile(values('ci.waited', from, end), 0.5)); return median == null ? null : Math.round(median * 10) / 10; })() },
      defaultBranchRedHours: compared(hours(sum('ci.red', firstDay, today, 'total')), hours(sum('ci.red', previousFirst, firstDay - 1, 'total')), 1),
      redNow: red.map((episode) => ({ repository: episode.repository, workflow: episode.workflow, hours: Math.round(((now - episode.since) / HOUR_MS) * 10) / 10,
        ...(episode.url ? { url: episode.url } : {}), projectId: episode.projectId })),
    },
    cost: {
      usd: compared((modelNow + computeNow) / 1e6, (modelPrev + computePrev) / 1e6),
      modelUsd: compared(modelNow / 1e6, modelPrev / 1e6), computeUsd: compared(computeNow / 1e6, computePrev / 1e6),
      perLandedUsd: compared(landed ? (modelNow + computeNow) / 1e6 / landed : null, landedPrev ? (modelPrev + computePrev) / 1e6 / landedPrev : null),
      byProject: await Promise.all(top([...byProject].map(([id, value]) => ({ id, ...value }))).map(async (entry) => ({
        id: entry.id, name: (await named(entry.id)) ? projects.get(entry.id) ?? entry.id : 'Another project',
        usd: Math.round(entry.usd * 100) / 100, landed: entry.landed, perLandedUsd: entry.landed ? Math.round((entry.usd / entry.landed) * 100) / 100 : null }))),
      byModel: top(grouped('cost.model')).map(({ key, ...rest }) => ({ model: key, ...rest })),
      byRole: top(grouped('cost.role')).map(({ key, ...rest }) => ({ role: key, ...rest })),
      basis: 'Model: reported tokens at list price, whoever paid (subscription, key or credit). Compute: machines and disks at the provider\'s list price.',
    },
    attention: {
      touches: compared(now7.length, prev7.length),
      perLanded: compared(ratio(now7.length, landed), ratio(prev7.length, landedPrev)),
      avoidableShare: compared(ratio(now7.filter((t) => t.verdict === 'avoidable').length, now7.length),
        ratio(prev7.filter((t) => t.verdict === 'avoidable').length, prev7.length)),
      approvalWaitHours: compared(hours(approvalWait(now7)), hours(approvalWait(prev7)), 1),
      reviewFallThroughs: compared(fallThroughs(now7), fallThroughs(prev7)),
    },
    daily: { from: isoDay(today - seriesDays + 1), series: series(today - seriesDays + 1, seriesDays, 1) },
    weekly: { from: isoDay(weeklyFirst), series: series(weeklyFirst, weeks, 7) },
    incidents: await Promise.all(visible.map(async (incident) => ({
      id: incident.id, rule: incident.rule, label: THRESHOLD_RULES[incident.rule as ThresholdRuleId]?.label ?? incident.rule,
      scope: incident.projectId && incident.scope === incident.projectId ? ((await named(incident.projectId)) ? projects.get(incident.projectId) ?? incident.scope : 'Another project') : incident.scope,
      ...(incident.projectId ? { projectId: incident.projectId } : {}),
      openedAt: iso(incident.openedAt), ...(incident.closedAt ? { closedAt: iso(incident.closedAt) } : {}),
      summary: incident.summary,
      examples: ((incident.detail.examples as string[] | undefined) ?? []).map((taskId) => links.get(taskId) ?? taskId),
    }))),
    thresholds: await readThresholds(store, organizationId),
  };
}
