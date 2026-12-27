import { summarizeAlertReceipts, type AlertSummary } from '../domain/alert-receipts.js';
import type { Store } from '../store/db.js';
import {
  boundedDim, branchCiRun, CI_CLASSES, MODEL_FAILURE_EVENT, modelFailureDim, parseModelFailureDim, DAY_MS, HOUR_MS, landedShare, METRICS_PERIODS, normalizeThresholds, periodOf, ratioRose, rateRose,
  parseSetupSummary, SETUP_CAUSES, SETUP_ENDED_EVENT, setupCause, setupPhaseLabel, setupSummaryFromSteps, setupTimeRose, taskOutcome, THRESHOLD_RULES,
  type MetricName, type RateWindows, type RuleFinding, type SetupSummary, type TaskOutcome, type ThresholdRuleId, type Thresholds,
} from '../domain/metrics.js';
import { conversationalTask, judgeAlarming, JUDGE_MAX_TRIES, type JudgeStatus } from '../domain/attention.js';
import { syntheticTask } from '../domain/metrics.js';
import { restartLabel } from '../domain/turn-admission.js';
import {
  activeOrganizations, admissionsBetween, closeIncident, dayOf, factId, incidentsSince, insertFacts, markClearing, metricEvents,
  metricProjectEvents, openIncident, openIncidents, organizationsWithUsage, pruneFacts, readDays, readFacts, readMetricTaskStates,
  readOutcomes, replaceCostDays, setupStepRuns, tasksWithPullRequests, spendRows, touchIncident, writeMetricTaskState, writeOutcome, type Fact, type IncidentRow, type OutcomeRow,
} from '../store/metrics.js';
import { chatTaskIds, modelJudgedSince, touchesBetween, unjudgedBetween } from '../store/attention.js';
import { AttentionLedger } from './attention.js';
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
  SETUP_ENDED_EVENT, MODEL_FAILURE_EVENT,
] as const;
/** Project events: every GitHub delivery is one (src/integrations/github-app.ts inboxEvents), and each release says so. */
export const METRIC_PROJECT_EVENT_TYPES = ['github.workflow_run.completed', 'tavya.deployed'] as const;

const CURSOR_KEY = 'metrics:cursor';
/** Each default-branch workflow's state (BranchWorkflow). Until version 2 it was `metrics:red`, which counted dispatch runs as red. */
const BRANCH_KEY = 'metrics:branches';
const VERSION_KEY = 'metrics:version';
/**
 * 2: outcomes per task (metric_outcomes) instead of landed/cancelled/failed
 * facts, stops as `task.stopped`, and a branch red only by its CI. Moving to
 * it deletes the old facts and rollups of those metrics and of `ci.red`, the
 * task states and the red state, and projects the record again from where it
 * started (every other fact is written under the same id, so nothing doubles).
 */
const VERSION = 2;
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
  /** From when setup time is recorded whole (the first run summarized or found as steps; else when the ledger began counting it):
   * a window before it says nothing to the setupTime rule. Unset until the setup history was read (MetricsLedger.setupHistory). */
  setupFrom?: number;
}
interface TaskState {
  seq?: number;
  /** Started within reach: counted. Before reach: `startedAt` is the task's creation. */
  startedAt?: number;
  counted?: boolean;
  status?: string;
  stage?: string;
  stopped?: boolean;
  /** Its outcome as last written (metric_outcomes). */
  outcome?: TaskOutcome;
  outcomeDim?: string;
  ciWaitSince?: number;
}
interface RedEpisode { organizationId: string; projectId: string; repository: string; workflow: string; since: number; url?: string; runId?: number }
/** One default-branch workflow: whether it runs on push, the newest commit its CI has a verdict on, and what is failing now. */
interface BranchWorkflow {
  organizationId: string; projectId: string; repository: string; workflow: string;
  onPush?: boolean;
  head?: { sha: string; createdAt: number };
  /** Its CI on the newest commit failed (branchCiRun 'ci'): the default branch is red. */
  red?: { since: number; url?: string; runId?: number };
  /** Its newest manual release/deploy run failed ('release'): reported apart, never as red. */
  release?: { since: number; createdAt: number; url?: string; runId?: number };
  releaseCreatedAt?: number;
}
type BranchState = Record<string, BranchWorkflow>;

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
    return this.freshCursor(this.now() - (this.options.backfillDays ?? 30) * DAY_MS);
  }

  /** A cursor that projects everything again from `recordFrom`, reading a week earlier to learn task states. */
  private async freshCursor(recordFrom: number): Promise<Cursor> {
    const now = this.now();
    const readFrom = recordFrom - (this.options.warmupDays ?? 7) * DAY_MS;
    const max = Number(((await this.store.db.prepare('SELECT MAX(seq) AS seq FROM events').get()) as { seq?: unknown } | undefined)?.seq ?? 0);
    const first = ((await this.store.db.prepare('SELECT MIN(seq) AS seq FROM events WHERE ts >= ?').get(readFrom)) as { seq?: unknown } | undefined)?.seq;
    return { seq: first != null ? Number(first) - 1 : max, recordFrom, readFrom, startedAt: now,
      projectEventsAt: recordFrom, admittedAt: recordFrom };
  }

  private async save(cursor: Cursor) { await this.store.kvSet(CURSOR_KEY, JSON.stringify(cursor)); }

  /** Where the record starts: nothing before it was projected. */
  async coverage(): Promise<{ from: number; seq: number; setupFrom?: number } | undefined> {
    const raw = await this.store.kvGet(CURSOR_KEY);
    if (!raw) return undefined;
    try {
      const cursor = JSON.parse(raw) as Cursor;
      return { from: cursor.recordFrom, seq: cursor.seq, ...(cursor.setupFrom != null ? { setupFrom: cursor.setupFrom } : {}) };
    } catch { return undefined; }
  }

  /** Move a record kept by an earlier version to this one's definitions (VERSION). */
  private async upgrade(): Promise<void> {
    if (Number(await this.store.kvGet(VERSION_KEY) ?? 0) >= VERSION) return;
    const raw = await this.store.kvGet(CURSOR_KEY);
    let old: Cursor | undefined;
    if (raw) { try { old = JSON.parse(raw) as Cursor; } catch { /* a fresh one */ } }
    // Projected again from where the record started, so the rebuilt metrics cover the same days as the rest.
    const cursor = old ? { ...(await this.freshCursor(old.recordFrom)), ...(old.costAt != null ? { costAt: old.costAt } : {}) } : undefined;
    await this.store.db.transaction(async () => {
      const gone = ['task.landed', 'task.cancelled', 'task.failed', 'ci.red'];
      const marks = gone.map(() => '?').join(',');
      await this.store.db.prepare(`DELETE FROM metric_facts WHERE metric IN (${marks})`).run(...gone);
      await this.store.db.prepare(`DELETE FROM metric_days WHERE metric IN (${marks})`).run(...gone);
      await this.store.db.prepare('DELETE FROM metric_tasks').run();
      await this.store.db.prepare('DELETE FROM metric_outcomes').run();
      await this.store.kvDelete('metrics:red');
      await this.store.kvDelete(BRANCH_KEY);
      if (cursor) await this.save(cursor);
      await this.store.kvSet(VERSION_KEY, String(VERSION));
    });
  }

  /** Project everything past the cursors, a bounded range at a time, until caught up or out of time. */
  async project({ budgetMs = 5_000, signal }: { budgetMs?: number; signal?: AbortSignal } = {}): Promise<MetricsProjection> {
    const started = Date.now();
    const more = () => !signal?.aborted && Date.now() - started < budgetMs;
    await this.upgrade();
    let cursor = await this.cursor();
    let events = 0, facts = 0;
    // Setup time before runs summarized themselves: read once from their steps.
    if (cursor.setupFrom == null) ({ cursor, facts } = await this.setupHistory(cursor));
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
    const done = [...new Set(rows.filter((row) => row.type === 'view.updated' && row.payload.status === 'done').map((row) => row.taskId))];
    const [states, tasks, withPr] = await Promise.all([readMetricTaskStates(this.store.db, taskIds), this.tasks(taskIds),
      done.length ? tasksWithPullRequests(this.store.db, done) : Promise.resolve(new Set<string>())]);
    for (const taskId of withPr) { const task = tasks.get(taskId); if (task) task.withPr = true; }
    const touched = new Map<string, TaskState>();
    const facts: Fact[] = [];
    const outcomes = new Map<string, OutcomeRow>();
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
      this.reduce(state, row, task, cursor, add, (entry) => {
        // An outcome reached before the record starts is not written; a later one replaces it.
        if (entry.at >= cursor.recordFrom) outcomes.set(row.taskId, { ...entry, taskId: row.taskId, organizationId: task.organizationId, projectId: task.projectId });
      });
    }
    let written = 0;
    await this.store.db.transaction(async () => {
      written = await insertFacts(this.store.db, facts);
      for (const entry of outcomes.values()) await writeOutcome(this.store.db, entry);
      const now = this.now();
      for (const [taskId, state] of touched) await writeMetricTaskState(this.store.db, taskId, JSON.stringify(state), now);
    });
    return written;
  }

  private reduce(state: TaskState, row: { seq: number; taskId: string; type: string; ts: number; payload: Record<string, any> },
    task: TaskInfo, cursor: Cursor, add: (fact: Omit<Fact, 'organizationId' | 'projectId' | 'taskId'>) => void,
    outcome: (row: Pick<OutcomeRow, 'outcome' | 'dim' | 'startedAt' | 'at' | 'value'>) => void): void {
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
        add({ id: factId('stopped', taskId, seq), metric: 'task.stopped', dim: stage, at: ts });
        if (stage === 'setup') add({ id: factId('setup', taskId, seq), metric: 'setup.failed',
          dim: setupCause(`${payload.error ?? ''}\n${payload.waitingDetail ?? ''}`), at: ts });
      }
      // What came of the task, as it stands: rewritten when it changes, so it counts once, by how it ended.
      if (!conversation) {
        const withPr = Boolean(task.withPr) || Boolean(payload.pr) || (Array.isArray(payload.prs) && payload.prs.length > 0);
        const next = taskOutcome({ status, stage, stopped, withPr }, { outcome: state.outcome, dim: state.outcomeDim, stopped: state.stopped });
        if (next.outcome !== state.outcome || next.dim !== state.outcomeDim) {
          state.outcome = next.outcome;
          state.outcomeDim = next.dim;
          const startedAt = state.startedAt ?? task.createdAt;
          outcome({ ...next, startedAt, at: ts, value: next.outcome === 'landed' ? Math.max(0, ts - startedAt) : 0 });
        }
      }
      state.stopped = stopped;
      // A wait on a red target ends when the pull request leaves landing.
      if (status === 'done' || status === 'cancelled' || !['merge', 'pr'].includes(stage)) closeCiWait(ts);
      state.status = status;
      if (rawStage !== 'escalated') state.stage = rawStage;
      return;
    }
    // A turn its model provider failed: written as it is recorded, by kind, context size, effort, harness and model.
    if (type === MODEL_FAILURE_EVENT) {
      const dim = modelFailureDim(payload);
      const drops = Number(payload.drops);
      if (dim) add({ id: factId('modelfail', taskId, seq), metric: 'model.failure', dim, at: ts,
        value: Number.isFinite(drops) && drops > 0 ? Math.round(drops) : 0 });
      return;
    }
    if (type === SETUP_ENDED_EVENT) {
      const summary = parseSetupSummary(payload);
      if (summary) for (const fact of setupFacts(taskId, summary, ts)) add(fact);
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

  // ── setup time: the history from before runs summarized themselves ──────

  /**
   * Setup runs recorded only as steps (wiki features/setup-steps, since
   * 2026-12-11) become the same facts a `setup.ended` summary makes, under
   * the same ids (a run found both ways counts once). Read once per record;
   * `setupFrom` then says from when setup time is whole.
   */
  private async setupHistory(cursor: Cursor): Promise<{ cursor: Cursor; facts: number }> {
    const runs = await setupStepRuns(this.store.db, cursor.recordFrom);
    const tasks = await this.tasks([...new Set(runs.map((run) => run.taskId))]);
    const facts: Fact[] = [];
    let first = this.now();
    for (const run of runs) {
      const task = tasks.get(run.taskId);
      const summary = setupSummaryFromSteps({ ...run, turnId: run.turn });
      if (!task || task.synthetic || !summary) continue;
      first = Math.min(first, summary.startedAt);
      if (summary.endedAt < cursor.recordFrom) continue;
      for (const fact of setupFacts(run.taskId, summary, summary.endedAt))
        facts.push({ ...fact, organizationId: task.organizationId, projectId: task.projectId, taskId: run.taskId });
    }
    const summarized = ((await this.store.db.prepare(`SELECT MIN(ts) AS ts FROM events WHERE type = ?`).get(SETUP_ENDED_EVENT)) as { ts?: unknown } | undefined)?.ts;
    if (summarized != null) first = Math.min(first, Number(summarized));
    const next = { ...cursor, setupFrom: Math.max(cursor.recordFrom, first) };
    let written = 0;
    await this.store.db.transaction(async () => {
      written = await insertFacts(this.store.db, facts);
      await this.save(next);
    });
    return { cursor: next, facts: written };
  }

  // ── project events: default branches and deploys ─────────────────────────

  private async applyProjectEvents(after: number, through: number, cursor: Cursor): Promise<number> {
    const rows = await metricProjectEvents(this.store.db, after, through, METRIC_PROJECT_EVENT_TYPES);
    if (!rows.length) return 0;
    const branches = parseBranches(await this.store.kvGet(BRANCH_KEY));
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
      if (!branch || branch !== String(repository.default_branch ?? '')) continue;
      const repo = String(repository.full_name ?? repository.id ?? '');
      // One name for the branch's workflow: "karmax · CI".
      const workflow = boundedDim(`${repo.split('/').pop()} · ${run.name ?? 'workflow'}`);
      const key = `${row.organizationId}|${repo}|${workflow}`;
      const state = branches[key] ??= { organizationId: row.organizationId, projectId: row.projectId, repository: repo, workflow };
      const event = String(run.event ?? 'push');
      if (event === 'push') state.onPush = true;
      const kind = branchCiRun(event, Boolean(state.onPush));
      const conclusion = String(run.conclusion ?? '').toLowerCase();
      const failed = RED_CONCLUSIONS.has(conclusion);
      // Cancelled, skipped or neutral runs say nothing about the branch.
      if (!kind || (!failed && conclusion !== 'success')) continue;
      const at = Number(Date.parse(String(run.updated_at ?? ''))) || row.occurredAt;
      const createdAt = Number(Date.parse(String(run.created_at ?? run.run_started_at ?? ''))) || at;
      const sha = String(run.head_sha ?? '');
      const link = { ...(run.html_url ? { url: String(run.html_url) } : {}), ...(run.id ? { runId: Number(run.id) } : {}) };
      if (kind === 'release') {
        // The newest release run decides; an older one finishing late says nothing.
        if (state.releaseCreatedAt != null && createdAt < state.releaseCreatedAt) continue;
        state.releaseCreatedAt = createdAt;
        if (failed) state.release ??= { since: at, createdAt, ...link };
        else delete state.release;
        continue;
      }
      // Only the newest commit's CI says what the branch is now: an older commit's run finishing late (or rerun) does not.
      if (state.head && sha !== state.head.sha && createdAt < state.head.createdAt) continue;
      if (!state.head || sha !== state.head.sha) state.head = { sha, createdAt };
      if (failed) state.red ??= { since: at, ...link };
      else if (state.red) {
        const episode = state.red;
        delete state.red;
        if (at >= cursor.recordFrom) facts.push({ id: factId('red', row.organizationId, repo, workflow, episode.since), organizationId: row.organizationId,
          projectId: state.projectId, metric: 'ci.red', dim: workflow, at, value: Math.max(0, at - episode.since) });
      }
    }
    let written = 0;
    await this.store.db.transaction(async () => {
      written = await insertFacts(this.store.db, facts);
      await this.store.kvSet(BRANCH_KEY, JSON.stringify(branches));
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
      // A release of tavya restarted it: counted with the rest, but no sign of a regression (wiki features/metrics § Restarts).
      if (attempt > 1 && row.restartCause === 'deploy') facts.push({ ...base, id: factId('restart-deploy', row.id), metric: 'turn.restarted-by-deploy' });
      // Why it ran, for the report's split (none recorded: "unknown").
      const cause = attempt > 1 ? restartLabel(row.restartCause, row.restartFailure) : undefined;
      if (cause) facts.push({ ...base, id: factId('restart-cause', row.id), metric: 'turn.restart-cause', dim: cause });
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

/** The facts one setup run counts (wiki features/metrics § Setup time): its machine time whatever its end, its time to ready
 * when it got there, and each phase. Ids name the run, so its summary and its steps make the same ones. */
function setupFacts(taskId: string, summary: SetupSummary, at: number): Array<Omit<Fact, 'organizationId' | 'projectId' | 'taskId'>> {
  const facts: Array<Omit<Fact, 'organizationId' | 'projectId' | 'taskId'>> = [
    { id: factId('setup-machine', taskId, summary.turnId), metric: 'setup.machine', dim: summary.run, at, value: summary.machineMs }];
  if (summary.outcome === 'completed') facts.push({ id: factId('setup-time', taskId, summary.turnId), metric: 'setup.time', dim: summary.run, at, value: summary.ms });
  for (const [phase, ms] of Object.entries(summary.phases))
    if (ms > 0) facts.push({ id: factId('setup-phase', taskId, summary.turnId, phase), metric: 'setup.phase', dim: phase, at, value: ms });
  return facts;
}

interface TaskInfo { organizationId: string; projectId: string; createdAt: number; params: Record<string, unknown>; synthetic: boolean; withPr?: boolean }

function parseBranches(raw: string | undefined): BranchState {
  try { const value = raw ? JSON.parse(raw) : {}; return value && typeof value === 'object' ? value as BranchState : {}; } catch { return {}; }
}

/** Default branches whose CI is red right now (the newest commit's push runs failed), of one organization. */
export async function redNow(store: Store, organizationId: string): Promise<RedEpisode[]> {
  return Object.values(parseBranches(await store.kvGet(BRANCH_KEY)))
    .filter((entry) => entry.organizationId === organizationId && entry.red)
    .map((entry) => ({ organizationId: entry.organizationId, projectId: entry.projectId, repository: entry.repository, workflow: entry.workflow,
      since: entry.red!.since, ...(entry.red!.url ? { url: entry.red!.url } : {}), ...(entry.red!.runId ? { runId: entry.red!.runId } : {}) }))
    .sort((a, b) => a.since - b.since);
}

/** Manual release/deploy runs on a default branch whose newest run failed: reported apart, never as the branch red. */
export async function releaseRunsFailing(store: Store, organizationId: string): Promise<RedEpisode[]> {
  return Object.values(parseBranches(await store.kvGet(BRANCH_KEY)))
    .filter((entry) => entry.organizationId === organizationId && entry.release)
    .map((entry) => ({ organizationId: entry.organizationId, projectId: entry.projectId, repository: entry.repository, workflow: entry.workflow,
      since: entry.release!.since, ...(entry.release!.url ? { url: entry.release!.url } : {}), ...(entry.release!.runId ? { runId: entry.release!.runId } : {}) }))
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

// ── outcomes: the one computation ──────────────────────────────────────────

/** How the tasks that ended in a window did, and those started in it that are still open (wiki features/metrics § Outcomes). */
export interface Outcomes {
  landed: number;
  /** Of `landed`, those done as a report without a pull request. */
  reports: number;
  failed: number;
  /** Of `failed`, those cancelled while stopped on an error. */
  abandoned: number;
  cancelled: number;
  /** Started in the window, no outcome yet (`stuck` of them stopped on an error). */
  open: number;
  stuck: number;
  /** landed ÷ (landed + failed). */
  share: number | null;
  /** The tasks that failed, newest first: the examples, with how each ended. */
  failures: OutcomeRow[];
}

/** Summarize outcome rows for [from, to): every count of landed/failed/cancelled tasks and every landed share is this. */
export function summarizeOutcomes(ended: readonly OutcomeRow[], started: readonly OutcomeRow[], from: number, to: number): Outcomes {
  const inWindow = ended.filter((row) => row.at >= from && row.at < to);
  const of = (outcome: TaskOutcome) => inWindow.filter((row) => row.outcome === outcome);
  const landed = of('landed'), failed = of('failed');
  const open = started.filter((row) => row.startedAt >= from && row.startedAt < to && row.outcome === 'open');
  return {
    landed: landed.length, reports: landed.filter((row) => row.dim === 'report').length,
    failed: failed.length, abandoned: failed.filter((row) => row.dim === 'abandoned').length,
    cancelled: of('cancelled').length, open: open.length, stuck: open.filter((row) => row.dim === 'stuck').length,
    share: landedShare({ landed: landed.length, failed: failed.length }),
    failures: [...failed].sort((a, b) => b.at - a.at),
  };
}

/** Outcomes in [from, to), read from metric_outcomes. */
export async function outcomesBetween(store: Store, organizationId: string, from: number, to: number, projectId?: string): Promise<Outcomes> {
  const [ended, started] = await Promise.all([
    readOutcomes(store.db, organizationId, from, to, projectId ? { projectId } : {}),
    readOutcomes(store.db, organizationId, from, to, { ...(projectId ? { projectId } : {}), startedIn: true }),
  ]);
  return summarizeOutcomes(ended, started, from, to);
}

/** How a failed task ended, in words: "failed in Do", "cancelled after failing". */
export function failureWords(row: Pick<OutcomeRow, 'dim'>): string {
  if (row.dim === 'abandoned') return 'cancelled after failing';
  const stage = row.dim && row.dim !== 'failed' ? row.dim : '';
  return stage ? `failed in ${STAGE_WORDS[stage] ?? stage}` : 'failed';
}
const STAGE_WORDS: Record<string, string> = { setup: 'Setup', do: 'Do', pr: 'opening its PR', review: 'Review', merge: 'Landing', resolve: 'Resolve' };

/**
 * Every rule's finding for an organization at `now`. Weekly windows are the
 * report's (periodOf: UTC days, today included, against the 7 days before),
 * so a rule's numbers are metrics_report's for the same moment; the last
 * deploy's window when there was one; and default branches whose CI is red.
 * Reads only bounded ranges, so it also answers "would it have fired then"
 * for a past `now`.
 */
export async function evaluateThresholds(store: Store, organizationId: string, thresholds: Thresholds, now = Date.now()): Promise<RuleFinding[]> {
  const week = 7 * DAY_MS;
  const period = periodOf(now, 7);
  const from = period.previousFrom, end = period.end;
  // A deploy at least 6 hours ago, within the week: its window is compared with the week before it.
  const deploy = (await readFacts(store.db, '*', ['deploy'], now - week, now - 6 * HOUR_MS)).at(-1)?.at;
  const facts = await readFacts(store.db, organizationId,
    ['turn.attempt', 'turn.restarted', 'turn.restarted-by-deploy', 'task.started', 'setup.failed', 'setup.machine'], Math.min(from, (deploy ?? now) - week), now + 1);
  const of = (metric: MetricName) => facts.filter((fact) => fact.metric === metric);
  // The restarts a deploy caused say how many turns were running when it happened, not whether it broke anything:
  // without them, a window since one deploy no longer holds the next one's restarts as a regression of its own.
  // Both facts of a deploy's restart come from its one admission: same task, same time.
  const byDeploy = new Map<string, number>();
  for (const fact of of('turn.restarted-by-deploy')) byDeploy.set(`${fact.taskId}\u0000${fact.at}`, (byDeploy.get(`${fact.taskId}\u0000${fact.at}`) ?? 0) + 1);
  const restarts = of('turn.restarted').filter((fact) => {
    const key = `${fact.taskId}\u0000${fact.at}`, left = byDeploy.get(key) ?? 0;
    if (left) byDeploy.set(key, left - 1);
    return !left;
  });
  const windows = (count: MetricName | ReadonlyArray<{ at: number }>, base: MetricName): RateWindows => {
    const c = typeof count === 'string' ? of(count) : count, b = of(base);
    return {
      now: { count: countIn(c, period.from, end), base: countIn(b, period.from, end) },
      previous: { count: countIn(c, from, period.from), base: countIn(b, from, period.from) },
      ...(deploy ? { sinceDeploy: { at: deploy,
        now: { count: countIn(c, deploy, now + 1), base: countIn(b, deploy, now + 1) },
        previous: { count: countIn(c, deploy - week, deploy), base: countIn(b, deploy - week, deploy) } } } : {}),
    };
  };
  const findings: RuleFinding[] = [];
  const rules = thresholds;

  if (rules.restarts.enabled) {
    const result = rateRose(windows(restarts, 'turn.attempt'), rules.restarts, { count: 'restarted', base: 'turn attempts' });
    findings.push({ rule: 'restarts', scope: '', ...result, examples: examplesOf(restarts.filter((f) => f.at >= period.from)) });
  }
  if (rules.setupFailures.enabled) {
    const result = rateRose(windows('setup.failed', 'task.started'), rules.setupFailures, { count: 'setup failures', base: 'tasks started' });
    findings.push({ rule: 'setupFailures', scope: '', ...result, examples: examplesOf(of('setup.failed').filter((f) => f.at >= period.from)) });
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
    // Episodes that ended after `now` were open then; those still open are in the branch state.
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
        summary: `${episode.key}: CI has failed on the newest commit of the default branch for ${redHours.toFixed(1)} h${episode.url ? ` (${episode.url})` : ''}` });
    }
  }
  if (rules.setupTime.enabled) {
    // A week before setup time was recorded whole (setupFrom) is not a fast week (wiki features/metrics § Setup time).
    const setupFrom = (await setupCoverage(store)) ?? Infinity;
    const machine = of('setup.machine');
    const window = (a: number, b: number) => {
      const runs = machine.filter((fact) => fact.at >= a && fact.at < b);
      return { machineMs: runs.reduce((sum, fact) => sum + fact.value, 0), runs: runs.length, started: countIn(of('task.started'), a, b) };
    };
    const current = window(period.from, end);
    const result = setupTimeRose(current, { ...window(from, period.from), recorded: from >= setupFrom }, rules.setupTime);
    // The examples: the tasks whose setup took most machine time this week.
    const perTask = new Map<string, number>();
    for (const fact of machine) if (fact.at >= period.from && fact.taskId) perTask.set(fact.taskId, (perTask.get(fact.taskId) ?? 0) + fact.value);
    const longest = [...perTask].sort((a, b) => b[1] - a[1]).slice(0, EXAMPLES);
    findings.push({ rule: 'setupTime', scope: '', ...result, examples: longest.map(([taskId]) => taskId),
      notes: Object.fromEntries(longest.map(([taskId, ms]) => [taskId, `${Math.round(ms / 60_000)} min of setup`])) });
  }
  const needOutcomes = rules.costPerLanded.enabled || rules.attentionPerTask.enabled || rules.successRate.enabled;
  const [outcomesNow, outcomesBefore] = needOutcomes ? await Promise.all([
    outcomesBetween(store, organizationId, period.from, end), outcomesBetween(store, organizationId, from, period.from)]) : [undefined, undefined];
  const landedNow = outcomesNow?.landed ?? 0, landedBefore = outcomesBefore?.landed ?? 0;
  if (rules.costPerLanded.enabled) {
    const days = await readDays(store.db, organizationId, period.previousFirst, period.today);
    const spend = (a: number, b: number) => days.filter((row) => row.metric !== 'cost.role' && row.metric.startsWith('cost.') && row.day >= a && row.day <= b)
      .reduce((sum, row) => sum + row.total, 0);
    const result = ratioRose({ amount: spend(period.firstDay, period.today), landed: landedNow },
      { amount: spend(period.previousFirst, period.firstDay - 1), landed: landedBefore }, rules.costPerLanded, usd);
    findings.push({ rule: 'costPerLanded', scope: '', ...result, examples: [] });
  }
  const judge = rules.attentionPerTask.enabled || rules.attentionUnjudged.enabled ? await new AttentionLedger(store).judgeStatus(organizationId) : {};
  if (rules.attentionPerTask.enabled) {
    const all = await touchesBetween(store.db, organizationId, from, end);
    // Per landed task counts the same tasks on both sides: no Ask or co-ordinator chat is landed work (#1627).
    const chats = await chatTaskIds(store.db, [...new Set(all.map((t) => t.taskId))]);
    const touches = all.filter((t) => !chats.has(t.taskId)).map((t) => ({ taskId: t.taskId, at: t.answeredAt, unjudged: t.judgedBy === 'none' }));
    const result = ratioRose({ amount: count(touches, period.from, end), landed: landedNow },
      { amount: count(touches, from, period.from), landed: landedBefore }, rules.attentionPerTask, (v) => `${v.toFixed(2)} touches`);
    const inChats = all.filter((t) => chats.has(t.taskId) && t.answeredAt >= period.from).length;
    // Touches nobody judged are people's attention all the same, but not yet avoidable or necessary: say so (#1627).
    const unjudged = (a: number, b: number) => touches.filter((t) => t.unjudged && t.at >= a && t.at < b).length;
    const summary = `${result.summary}${inChats ? ` (${inChats} more in Ask and co-ordinator chats, not counted per task)` : ''}${
      unjudgedWords(unjudged(period.from, end), count(touches, period.from, end), unjudged(from, period.from), judge)}`;
    findings.push({ rule: 'attentionPerTask', scope: '', ...result, summary, examples: examplesOf(touches.filter((t) => t.at >= period.from)) });
  }
  if (rules.attentionUnjudged.enabled) {
    const stale = await unjudgedBetween(store.db, organizationId, now - 30 * DAY_MS, now - (rules.attentionUnjudged.hours ?? 6) * HOUR_MS);
    const oldest = stale[0]?.answeredAt;
    const tasks = [...new Set(stale.map((t) => t.taskId))];
    const gaveUp = stale.filter((t) => t.judgeTries >= JUDGE_MAX_TRIES).length;
    // Only a judge that is failing: an organization that never had anything to pay the judge with is told on its page (#1627).
    const alarming = stale.length >= (rules.attentionUnjudged.min ?? 5)
      && judgeAlarming(judge, judge.okAt != null || await modelJudgedSince(store.db, organizationId, now - 90 * DAY_MS));
    findings.push({ rule: 'attentionUnjudged', scope: '', firing: alarming,
      value: stale.length, previous: null, examples: tasks.slice(0, EXAMPLES),
      summary: `${stale.length} touch${stale.length === 1 ? '' : 'es'} answered more than ${rules.attentionUnjudged.hours ?? 6} h ago ${stale.length === 1 ? 'is' : 'are'} not judged avoidable or necessary${
        oldest ? ` (the oldest ${isoMinute(oldest)} UTC, in ${tasks.length} task${tasks.length === 1 ? '' : 's'})` : ''}${
        gaveUp ? `, ${gaveUp} of them given up after ${JUDGE_MAX_TRIES} failed tries` : ''}; ${judgeWords(judge)}` });
  }
  if (rules.successRate.enabled && outcomesNow && outcomesBefore) {
    const a = outcomesNow, b = outcomesBefore;
    const drop = rules.successRate.factor ?? 0.2, min = rules.successRate.min ?? 10;
    const firing = a.share != null && b.share != null && a.landed + a.failed >= min && b.landed + b.failed >= min && b.share - a.share >= drop;
    const share = (value: number | null) => (value == null ? '—' : `${Math.round(value * 100)} %`);
    const days = `${new Date(period.from).toISOString().slice(5, 10)} – ${new Date(end - 1).toISOString().slice(5, 10)} UTC`;
    const aside = [a.cancelled ? `${a.cancelled} cancelled` : '', a.open ? `${a.open} still open` : ''].filter(Boolean);
    const failures = a.failures.slice(0, EXAMPLES);
    findings.push({ rule: 'successRate', scope: '', firing, value: a.share, previous: b.share,
      summary: `Last 7 days (${days}): ${a.landed} of ${a.landed + a.failed} tasks that ended landed (${share(a.share)}), ${a.failed} failed, vs ${share(b.share)} the 7 days before${
        aside.length ? `; not counted: ${aside.join(', ')}` : ''}`,
      examples: failures.map((row) => row.taskId),
      notes: Object.fromEntries(failures.map((row) => [row.taskId, failureWords(row)])) });
  }
  return findings;
}
const countIn = (facts: ReadonlyArray<{ at: number }>, from: number, to: number) => count(facts, from, to);
const isoMinute = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/** How the attention judge fares, in words (wiki features/attention § Avoidable or necessary). */
export function judgeWords(judge: JudgeStatus): string {
  const ok = judge.okAt ? `the model last judged at ${isoMinute(judge.okAt)} UTC` : 'the model has not judged any';
  const failed = judge.failedAt && (!judge.okAt || judge.failedAt > judge.okAt) && judge.error
    ? `; it last failed at ${isoMinute(judge.failedAt)} UTC: ${judge.error.slice(0, 200)}` : '';
  return `${ok}${failed}`;
}

/** What an attention-per-task summary says of touches nobody judged: nothing when there are none. */
export function unjudgedWords(now: number, of: number, previous: number, judge: JudgeStatus): string {
  if (!now && !previous) return '';
  return `; ${now} of the ${of} touches of the last 7 days ${now === 1 ? 'is' : 'are'} not judged avoidable or necessary yet (${previous} the 7 days before; ${judgeWords(judge)})`;
}

/** From when setup time is recorded whole (the ledger's `setupFrom`); undefined before the ledger has read it. */
export async function setupCoverage(store: Store): Promise<number | undefined> {
  const raw = await store.kvGet(CURSOR_KEY);
  if (!raw) return undefined;
  try { const value = (JSON.parse(raw) as Cursor).setupFrom; return value == null ? undefined : Number(value); } catch { return undefined; }
}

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
      const detail = { value: finding.value, previous: finding.previous, examples: finding.examples, ...(finding.notes ? { notes: finding.notes } : {}) };
      if (finding.firing && !incident) {
        const id = factId('incident', organizationId, finding.rule, finding.scope || 'organization', now);
        if (!(await openIncident(this.store.db, { id, organizationId, rule: finding.rule, scope: finding.scope,
          ...(finding.projectId ? { projectId: finding.projectId } : {}), openedAt: now, summary: finding.summary, detail }))) continue;
        opened++;
        const label = THRESHOLD_RULES[finding.rule].label;
        const where = finding.rule === 'projectSetup' && finding.projectId ? (await this.store.getProject(finding.projectId).catch(() => undefined))?.name : undefined;
        const examples = finding.examples.filter((taskId) => links.has(taskId))
          .map((taskId) => `${links.get(taskId)}${finding.notes?.[taskId] ? ` (${finding.notes[taskId]})` : ''}`);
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
      const summary = finding?.summary ?? (incident.rule === 'masterRed' ? 'the default branch’s CI is green' : 'quiet again');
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
    // A later attempt's link names it: its number alone opens the task's principal attempt.
    const pointer = await store.taskPointerAsync(task.id).catch(() => undefined);
    const path = taskPath(pointer ?? { id: task.id, ...(task.num != null ? { num: task.num } : {}) }, project, organization);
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
  /** landed / failed / cancelled: tasks by the day they reached their outcome (each task once); stops: each time a task stopped on an error. */
  started: number[]; landed: number[]; failed: number[]; cancelled: number[]; stops: number[]; restarts: number[]; setupFailures: number[];
  ciOwn: number[]; ciShared: number[]; ciInfrastructure: number[];
  /** Hours of setup machine time (wiki features/metrics § Setup time). */
  setupHours: number[];
  costUsd?: number[];
}

/** How long tasks waited for their computers, and where the time went (wiki features/metrics § Setup time). */
export interface SetupReport {
  /** Setup runs that made a computer ready (a task's first, or one brought back from its checkpoint). */
  runs: Compared;
  /** Runs that failed or were stopped before the computer was ready. */
  unfinished: Compared;
  /** From the computer asked for to ready, of the runs that got there. */
  minutes: { median: Compared; p90: Compared };
  /** Time a computer of a task was running or starting during setup (waiting for a machine left out), every run. */
  machineHours: Compared;
  /** Machine time per task started: what the setupTime rule watches. */
  machineMinutesPerTask: Compared;
  /** Where setup's time went, most first: hours, share of all, and minutes per run that had the phase. */
  byPhase: Array<{ phase: string; label: string; hours: number; share: number; minutesPerRun: number; runs: number }>;
  slowestPhase: { phase: string; label: string; hours: number; share: number; minutesPerRun: number } | null;
  /** Projects by setup machine time, most first. */
  byProject: Array<{ id: string; name: string; runs: number; medianMinutes: number | null; p90Minutes: number | null; machineHours: number }>;
  /** When setup time began to be recorded, if inside the previous period (that period's numbers are partial). */
  recordedFrom?: string;
}

export interface ModelFailureRow {
  kind: string; context: string; effort: string; harness: string; model: string;
  /** Failed turns (or stops) in the period and the one before. */
  now: number; prev: number;
  /** Requests the provider dropped in them, this period. */
  drops: number;
}

export interface MetricsReport {
  organizationId: string; projectId?: string;
  /** UTC days: the last `days` (today included) against as many before. */
  period: { days: number; from: string; to: string; previousFrom: string };
  /** Where the record starts: a previous period before it is partial. */
  coverage?: { from: string; previousPartial: boolean };
  /** Each task once, by how it ended (wiki features/metrics § Outcomes); the same computation as the successRate rule. */
  tasks: { started: Compared; landed: Compared; reports: Compared; failed: Compared; abandoned: Compared; cancelled: Compared;
    open: Compared; stuck: number; landedShare: Compared; hoursToLand: { median: Compared; p90: Compared };
    /** The tasks that failed in the period, newest first, with how each ended. */
    failures: Array<{ task: string; outcome: string }> };
  reliability: { turnAttempts: Compared; restarts: Compared; restartRate: Compared;
    /** Of the restarts, those a release of tavya caused: how many turns were running at each deploy. */
    deployRestarts: Compared;
    /** The restarts by why they ran: deploy, restart, failure:tools|auth|sandbox|other, and unknown (nothing recorded,
     * as for every restart before the kinds were kept), most first (wiki features/metrics § Restarts). */
    restartsByCause: Array<{ cause: string; now: number; prev: number }>;
    setupFailures: Compared;
    setupByCause: Array<{ cause: string; label: string; now: number; prev: number }>; resized: Record<string, number>;
    /** Each time a task stopped on an error for someone to fix, whatever came of it; by the stage it stopped in. */
    stops: Compared; stopsByStage: Record<string, number>;
    /** Turns a model provider failed (`model.failure`), by kind, context bucket, effort, harness and model: this period and the one before. */
    modelFailures: ModelFailureRow[] };
  setup: SetupReport;
  ci: { failures: Record<string, Compared>; reruns: Compared; rerunsByReason: Record<string, number>;
    hoursWaitedOnTarget: { total: Compared; median: number | null };
    defaultBranchRedHours: Compared; redNow: Array<{ repository: string; workflow: string; hours: number; url?: string; projectId: string }>;
    /** Manual release/deploy runs on a default branch whose newest run failed: not the branch red, and never a reason to hold a landing. */
    releaseRunsFailing: Array<{ repository: string; workflow: string; hours: number; url?: string; projectId: string }> };
  cost: { usd: Compared; modelUsd: Compared; computeUsd: Compared; perLandedUsd: Compared;
    byProject: Array<{ id: string; name: string; usd: number; landed: number; perLandedUsd: number | null }>;
    byModel: Array<{ model: string; usd: number; turns: number }>; byRole: Array<{ role: string; usd: number; turns: number }>;
    basis: string };
  attention: { touches: Compared; perLanded: Compared; inChats: Compared; avoidableShare: Compared; approvalWaitHours: Compared; reviewFallThroughs: Compared };
  /** Urgent asks against what showed them (#1596, src/domain/alert-receipts.ts): this period and the one before,
   * for the whole organization (receipts belong to no project). Receipts are kept 30 days. */
  alerts: Record<'high' | 'critical', { now: AlertSummary; prev: AlertSummary }>;
  daily: { from: string; series: MetricSeries };
  weekly: { from: string; series: MetricSeries };
  incidents: Array<{ id: string; rule: string; label: string; scope: string; projectId?: string; openedAt: string; closedAt?: string;
    summary: string; examples: string[] }>;
  thresholds: Thresholds;
}

/** `model.failure` rows grouped by their dim: counts now and before, drops now; most first. */
function modelFailures(rows: ReadonlyArray<{ day: number; metric: string; dim: string; count: number; total: number }>,
  firstDay: number, today: number, previousFirst: number): ModelFailureRow[] {
  const by = new Map<string, { now: number; prev: number; drops: number }>();
  for (const row of rows) {
    if (row.metric !== 'model.failure' || row.day < previousFirst || row.day > today) continue;
    const entry = by.get(row.dim) ?? { now: 0, prev: 0, drops: 0 };
    if (row.day >= firstDay) { entry.now += row.count; entry.drops += row.total; } else entry.prev += row.count;
    by.set(row.dim, entry);
  }
  return [...by].map(([dim, entry]) => ({ ...parseModelFailureDim(dim), now: Math.round(entry.now), prev: Math.round(entry.prev), drops: Math.round(entry.drops) }))
    .sort((a, b) => b.now - a.now || b.drops - a.drops || b.prev - a.prev || a.model.localeCompare(b.model));
}

const isoDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const iso = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

async function alertsBetween(store: Store, organizationId: string, previousFrom: number, from: number, end: number): Promise<MetricsReport['alerts']> {
  const rows = await store.alertReceiptsBetween(organizationId, previousFrom, end);
  // An ask belongs to the period it was asked in, with every receipt about it, whenever those came.
  const askedAt = new Map(rows.filter((row) => row.surface === 'inbox' && row.outcome === 'asked').map((row) => [row.inboxId, row.at]));
  const now = summarizeAlertReceipts(rows.filter((row) => (askedAt.get(row.inboxId) ?? 0) >= from));
  const prev = summarizeAlertReceipts(rows.filter((row) => (askedAt.get(row.inboxId) ?? end) < from));
  return { high: { now: now.high, prev: prev.high }, critical: { now: now.critical, prev: prev.critical } };
}

export async function metricsReport(store: Store, organizationId: string, options: {
  days?: number; projectId?: string; now?: number; incidents?: 'open' | 'all' | 'none'; coverageFrom?: number;
  /** From when setup time is recorded whole (MetricsLedger.coverage().setupFrom). */
  setupFrom?: number;
  /** Projects whose names the caller may read; others count, unnamed. */
  readable?: (projectId: string) => boolean | Promise<boolean>;
} = {}): Promise<MetricsReport> {
  const days = (METRICS_PERIODS as readonly number[]).includes(Number(options.days)) ? Number(options.days) : 7;
  const now = options.now ?? Date.now();
  const { today, firstDay, previousFirst, from, previousFrom, end } = periodOf(now, days);
  const seriesDays = Math.max(14, days);
  const weeks = days >= 90 ? 13 : 8;
  const earliest = Math.min(previousFirst, today - seriesDays + 1, today - weeks * 7 + 1);
  const projectId = options.projectId;
  const rows = await readDays(store.db, organizationId, earliest, today, projectId);
  const sum = (metric: string, a: number, b: number, field: 'count' | 'total' = 'count', dim?: string) => rows
    .filter((row) => row.metric === metric && row.day >= a && row.day <= b && (dim == null || row.dim === dim))
    .reduce((total, row) => total + row[field], 0);
  const both = (metric: string, field: 'count' | 'total' = 'count', dim?: string) =>
    [sum(metric, firstDay, today, field, dim), sum(metric, previousFirst, firstDay - 1, field, dim)] as const;
  const cmp = (metric: string, field: 'count' | 'total' = 'count', dim?: string) => { const [a, b] = both(metric, field, dim); return compared(a, b); };

  // Facts for what does not add up by day: percentiles.
  const facts = await readFacts(store.db, organizationId, ['ci.waited', 'setup.time'], previousFrom, end, projectId);
  const values = (metric: string, a: number, b: number) => facts.filter((f) => f.metric === metric && f.at >= a && f.at < b).map((f) => f.value);

  // Outcomes: each task once, by how it ended — one computation for the counts, the share, the series and the rule.
  const earliestAt = earliest * DAY_MS;
  const [ended, startedRows] = await Promise.all([
    readOutcomes(store.db, organizationId, earliestAt, end, projectId ? { projectId } : {}),
    readOutcomes(store.db, organizationId, previousFrom, end, { ...(projectId ? { projectId } : {}), startedIn: true }),
  ]);
  const outcomes = summarizeOutcomes(ended, startedRows, from, end), outcomesPrev = summarizeOutcomes(ended, startedRows, previousFrom, from);
  const landHours = (a: number, b: number) => ended.filter((row) => row.outcome === 'landed' && row.at >= a && row.at < b).map((row) => row.value);
  const landed = outcomes.landed, landedPrev = outcomesPrev.landed;
  const [started, startedPrev] = both('task.started');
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
    }
  }
  for (const row of ended) if (row.outcome === 'landed' && row.at >= from && row.at < end) {
    const entry = byProject.get(row.projectId) ?? { usd: 0, landed: 0 };
    entry.landed += 1; byProject.set(row.projectId, entry);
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
  const chats = await chatTaskIds(store.db, [...new Set(touches.map((t) => t.taskId))]);
  const inPeriod = (t: { answeredAt: number }) => t.answeredAt >= from;
  const now7 = touches.filter(inPeriod), prev7 = touches.filter((t) => !inPeriod(t));
  const work = (list: typeof touches) => list.filter((t) => !chats.has(t.taskId)).length;
  const approvalWait = (list: typeof touches) => quantile(list.filter((t) => t.kind === 'approval').map((t) => Math.max(0, t.answeredAt - t.raisedAt)), 0.5);
  const fallThroughs = (list: typeof touches) => list.filter((t) => t.cause === 'review-fell-through').length;

  const red = (await redNow(store, organizationId)).filter((episode) => !projectId || episode.projectId === projectId);
  const releases = (await releaseRunsFailing(store, organizationId)).filter((episode) => !projectId || episode.projectId === projectId);
  const outcomeOn = (outcome: TaskOutcome, a: number, b: number) => ended.filter((row) => row.outcome === outcome && row.at >= a * DAY_MS && row.at < (b + 1) * DAY_MS).length;
  const series = (firstOf: number, length: number, width: number): MetricSeries => {
    const pick = (metric: string, field: 'count' | 'total' = 'count', dim?: string, scale = 1) => Array.from({ length }, (_, index) => {
      const a = firstOf + index * width, b = a + width - 1;
      return Math.round((sum(metric, a, b, field, dim) / scale) * 100) / 100;
    });
    return {
      started: pick('task.started'), stops: pick('task.stopped'),
      ...Object.fromEntries((['landed', 'failed', 'cancelled'] as const).map((outcome) => [outcome, Array.from({ length }, (_, index) => {
        const a = firstOf + index * width;
        return outcomeOn(outcome, a, a + width - 1);
      })])) as Pick<MetricSeries, 'landed' | 'failed' | 'cancelled'>,
      restarts: pick('turn.restarted'), setupFailures: pick('setup.failed'), ciOwn: pick('ci.failure', 'count', 'own'),
      ciShared: pick('ci.failure', 'count', 'shared'), ciInfrastructure: pick('ci.failure', 'count', 'infrastructure'),
      setupHours: pick('setup.machine', 'total', undefined, HOUR_MS),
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
  const failureRows = outcomes.failures.slice(0, 10);
  const links = await taskLinks(store, [...visible.flatMap((incident) => (incident.detail.examples as string[] | undefined) ?? []),
    ...failureRows.map((row) => row.taskId)]);
  const coverageFrom = options.coverageFrom;

  // Setup time: runs and machine time from the day rows, percentiles from the facts.
  const setupMinutes = (a: number, b: number, q: number) => {
    const value = quantile(values('setup.time', a, b), q);
    return value == null ? null : value / 60_000;
  };
  const [ready, readyPrev] = both('setup.time');
  const [machineRuns, machineRunsPrev] = both('setup.machine');
  const [machineMs, machineMsPrev] = both('setup.machine', 'total');
  const phaseTotal = new Map<string, { ms: number; runs: number }>();
  for (const row of rows) if (row.metric === 'setup.phase' && row.day >= firstDay && row.day <= today) {
    const entry = phaseTotal.get(row.dim) ?? { ms: 0, runs: 0 };
    entry.ms += row.total; entry.runs += row.count; phaseTotal.set(row.dim, entry);
  }
  const allPhases = [...phaseTotal.values()].reduce((total, entry) => total + entry.ms, 0);
  const byPhase = [...phaseTotal].sort((a, b) => b[1].ms - a[1].ms).map(([phase, entry]) => ({
    phase, label: setupPhaseLabel(phase), hours: Math.round((entry.ms / HOUR_MS) * 100) / 100,
    share: allPhases ? Math.round((entry.ms / allPhases) * 100) / 100 : 0,
    minutesPerRun: entry.runs ? Math.round((entry.ms / entry.runs / 60_000) * 10) / 10 : 0, runs: Math.round(entry.runs) }));
  const setupProjects = new Map<string, { machineMs: number; times: number[] }>();
  for (const row of rows) if (row.metric === 'setup.machine' && row.day >= firstDay && row.day <= today) {
    const entry = setupProjects.get(row.projectId) ?? { machineMs: 0, times: [] };
    entry.machineMs += row.total; setupProjects.set(row.projectId, entry);
  }
  for (const fact of facts) if (fact.metric === 'setup.time' && fact.at >= from && fact.at < end) {
    const entry = setupProjects.get(fact.projectId) ?? { machineMs: 0, times: [] };
    entry.times.push(fact.value); setupProjects.set(fact.projectId, entry);
  }
  const minutesOf = (ms: number | null) => (ms == null ? null : Math.round((ms / 60_000) * 10) / 10);
  const setupFrom = await setupCoverage(store);

  return {
    organizationId, ...(projectId ? { projectId } : {}),
    period: { days, from: isoDay(firstDay), to: isoDay(today), previousFrom: isoDay(previousFirst) },
    ...(coverageFrom != null ? { coverage: { from: iso(coverageFrom), previousPartial: previousFrom < coverageFrom } } : {}),
    tasks: {
      started: compared(started, startedPrev), landed: compared(landed, landedPrev), reports: compared(outcomes.reports, outcomesPrev.reports),
      failed: compared(outcomes.failed, outcomesPrev.failed), abandoned: compared(outcomes.abandoned, outcomesPrev.abandoned),
      cancelled: compared(outcomes.cancelled, outcomesPrev.cancelled), open: compared(outcomes.open, outcomesPrev.open), stuck: outcomes.stuck,
      landedShare: compared(outcomes.share, outcomesPrev.share),
      hoursToLand: {
        median: compared(hours(quantile(landHours(from, end), 0.5)), hours(quantile(landHours(previousFrom, from), 0.5)), 1),
        p90: compared(hours(quantile(landHours(from, end), 0.9)), hours(quantile(landHours(previousFrom, from), 0.9)), 1),
      },
      failures: failureRows.map((row) => ({ task: links.get(row.taskId) ?? row.taskId, outcome: failureWords(row) })),
    },
    reliability: {
      turnAttempts: compared(attempts, attemptsPrev), restarts: compared(restarts, restartsPrev),
      restartRate: compared(ratio(restarts, attempts), ratio(restartsPrev, attemptsPrev), 3),
      deployRestarts: cmp('turn.restarted-by-deploy'),
      restartsByCause: (() => {
        const causesNow = dims('turn.restart-cause'), causesPrev = dims('turn.restart-cause', previousFirst, firstDay - 1);
        const known = (by: Record<string, number>) => Object.values(by).reduce((total, n) => total + n, 0);
        const unknown = { now: Math.max(0, restarts - known(causesNow)), prev: Math.max(0, restartsPrev - known(causesPrev)) };
        return [...[...new Set([...Object.keys(causesNow), ...Object.keys(causesPrev)])]
          .map((cause) => ({ cause, now: causesNow[cause] ?? 0, prev: causesPrev[cause] ?? 0 })),
          ...(unknown.now || unknown.prev ? [{ cause: 'unknown', ...unknown }] : [])]
          .sort((a, b) => b.now - a.now || b.prev - a.prev || a.cause.localeCompare(b.cause));
      })(),
      setupFailures: cmp('setup.failed'),
      setupByCause: [...new Set([...Object.keys(setupNow), ...Object.keys(setupPrev)])]
        .map((cause) => ({ cause, label: SETUP_CAUSES[cause as keyof typeof SETUP_CAUSES] ?? cause, now: setupNow[cause] ?? 0, prev: setupPrev[cause] ?? 0 }))
        .sort((a, b) => b.now - a.now || b.prev - a.prev),
      resized: dims('world.resized'),
      stops: cmp('task.stopped'), stopsByStage: dims('task.stopped'),
      modelFailures: modelFailures(rows, firstDay, today, previousFirst),
    },
    setup: {
      runs: compared(ready, readyPrev),
      unfinished: compared(machineRuns - ready, machineRunsPrev - readyPrev),
      minutes: { median: compared(setupMinutes(from, end, 0.5), setupMinutes(previousFrom, from, 0.5), 1),
        p90: compared(setupMinutes(from, end, 0.9), setupMinutes(previousFrom, from, 0.9), 1) },
      machineHours: compared(machineMs / HOUR_MS, machineMsPrev / HOUR_MS, 1),
      machineMinutesPerTask: compared(started ? machineMs / 60_000 / started : null, startedPrev ? machineMsPrev / 60_000 / startedPrev : null, 1),
      byPhase,
      slowestPhase: byPhase[0] ? { phase: byPhase[0].phase, label: byPhase[0].label, hours: byPhase[0].hours, share: byPhase[0].share,
        minutesPerRun: byPhase[0].minutesPerRun } : null,
      byProject: await Promise.all([...setupProjects].sort((a, b) => b[1].machineMs - a[1].machineMs).slice(0, 5).map(async ([id, entry]) => ({
        id, name: (await named(id)) ? projects.get(id) ?? id : 'Another project', runs: entry.times.length,
        medianMinutes: minutesOf(quantile(entry.times, 0.5)), p90Minutes: minutesOf(quantile(entry.times, 0.9)),
        machineHours: Math.round((entry.machineMs / HOUR_MS) * 100) / 100 }))),
      ...(setupFrom != null && setupFrom > previousFrom ? { recordedFrom: iso(setupFrom) } : {}),
    },
    ci: {
      failures: Object.fromEntries(Object.keys(CI_CLASSES).map((key) => [key, cmp('ci.failure', 'count', key)])),
      reruns: cmp('ci.rerun'), rerunsByReason: dims('ci.rerun'),
      hoursWaitedOnTarget: { total: compared(hours(sum('ci.waited', firstDay, today, 'total')), hours(sum('ci.waited', previousFirst, firstDay - 1, 'total')), 1),
        median: (() => { const median = hours(quantile(values('ci.waited', from, end), 0.5)); return median == null ? null : Math.round(median * 10) / 10; })() },
      defaultBranchRedHours: compared(hours(sum('ci.red', firstDay, today, 'total')), hours(sum('ci.red', previousFirst, firstDay - 1, 'total')), 1),
      redNow: red.map((episode) => ({ repository: episode.repository, workflow: episode.workflow, hours: Math.round(((now - episode.since) / HOUR_MS) * 10) / 10,
        ...(episode.url ? { url: episode.url } : {}), projectId: episode.projectId })),
      releaseRunsFailing: releases.map((episode) => ({ repository: episode.repository, workflow: episode.workflow,
        hours: Math.round(((now - episode.since) / HOUR_MS) * 10) / 10, ...(episode.url ? { url: episode.url } : {}), projectId: episode.projectId })),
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
      // Touches on work ÷ landed tasks, as the attentionPerTask alert and the Insights page count them (#1627).
      perLanded: compared(ratio(work(now7), landed), ratio(work(prev7), landedPrev)),
      inChats: compared(now7.length - work(now7), prev7.length - work(prev7)),
      // A share of all touches, chats included, on both sides: a chat's touch can be avoidable too, and Insights' "% avoidable" counts the same.
      avoidableShare: compared(ratio(now7.filter((t) => t.verdict === 'avoidable').length, now7.length),
        ratio(prev7.filter((t) => t.verdict === 'avoidable').length, prev7.length)),
      approvalWaitHours: compared(hours(approvalWait(now7)), hours(approvalWait(prev7)), 1),
      reviewFallThroughs: compared(fallThroughs(now7), fallThroughs(prev7)),
    },
    alerts: await alertsBetween(store, organizationId, previousFrom, from, end),
    daily: { from: isoDay(today - seriesDays + 1), series: series(today - seriesDays + 1, seriesDays, 1) },
    weekly: { from: isoDay(weeklyFirst), series: series(weeklyFirst, weeks, 7) },
    incidents: await Promise.all(visible.map(async (incident) => ({
      id: incident.id, rule: incident.rule, label: THRESHOLD_RULES[incident.rule as ThresholdRuleId]?.label ?? incident.rule,
      scope: incident.projectId && incident.scope === incident.projectId ? ((await named(incident.projectId)) ? projects.get(incident.projectId) ?? incident.scope : 'Another project') : incident.scope,
      ...(incident.projectId ? { projectId: incident.projectId } : {}),
      openedAt: iso(incident.openedAt), ...(incident.closedAt ? { closedAt: iso(incident.closedAt) } : {}),
      summary: incident.summary,
      examples: ((incident.detail.examples as string[] | undefined) ?? []).map((taskId) => {
        const note = (incident.detail.notes as Record<string, string> | undefined)?.[taskId];
        return `${links.get(taskId) ?? taskId}${note ? ` (${note})` : ''}`;
      }),
    }))),
    thresholds: await readThresholds(store, organizationId),
  };
}
