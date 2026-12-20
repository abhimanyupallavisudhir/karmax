import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { Store } from '../src/store/db.js';
import { evaluateThresholds, MetricsLedger, metricsReport, MetricsWatch, readThresholds, RECOVERY_MS, writeThresholds } from '../src/platform/metrics.js';
import {
  DEFAULT_THRESHOLDS, metricsReportPath, normalizeThresholds, parseSetupSummary, poissonTail, rateRose, ratioRose, setupCause, setupMachineMs,
  setupSummaryFromSteps, setupTimeRose, syntheticTask, thresholdProblems, type SetupSummary,
  contextBucket, modelFailureDim, parseModelFailureDim,
} from '../src/domain/metrics.js';
import { SetupLog } from '../src/world/setup-log.js';
import { factId, openIncident, openIncidents, readDays, readFacts, readOutcomes } from '../src/store/metrics.js';
import { insertTouch } from '../src/store/attention.js';

// Operational metrics (wiki features/metrics): rollups written as events,
// GitHub deliveries, admissions and usage are recorded; one report; and the
// thresholds that tell the organization's CEO once per incident. SQLite always;
// PostgreSQL too when KARMAX_TEST_POSTGRES_URL points at a disposable database.
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
const BACKENDS = ['sqlite', ...(postgresUrl ? ['postgres'] : [])];
let backend = 'sqlite';
afterAll(async () => { await admin?.end(); });

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 3, 12);

async function seed(now = NOW) {
  if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const store = await Store.create(backend === 'postgres' ? postgresUrl! : ':memory:', { hosted: true });
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' } as any);
  const web = await store.createProject('Web', {}, organization.id);
  const api = await store.createProject('Backend', {}, organization.id);
  const task = (projectId: string, title: string, params: Record<string, unknown> = {}) => store.createTask({ projectId, title,
    workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title, ...params } as any });
  const event = (taskId: string, type: string, payload: Record<string, unknown>, ts: number) => store.appendEvent({ taskId, type, ts, payload });
  const view = (taskId: string, view: Record<string, unknown>, ts: number) => event(taskId, 'view.updated', {
    stage: 'do', status: 'active', waitingFor: null, waitingDetail: null, ...view }, ts);
  const admission = (id: string, taskId: string, projectId: string, createdAt: number, model = 'claude-opus-5-5', restartCause: string | null = null,
    restartFailure: string | null = null) => store.db.prepare(`INSERT INTO usage_admissions
    (id, organizationId, projectId, taskId, kind, provider, model, fundingSource, state, reservedCostMicros, createdAt, restartCause, restartFailure)
    VALUES (?, ?, ?, ?, 'agent', 'anthropic', ?, 'byok', 'completed', 0, ?, ?, ?)`)
    .run(id, organization.id, projectId, taskId, model, createdAt, restartCause, restartFailure);
  const usage = (row: { id: string; projectId: string; taskId?: string; kind: string; provider: string; costMicros?: number; quantity?: number;
    metadata?: Record<string, unknown>; startedAt: number; endedAt?: number }) => store.db.prepare(`INSERT INTO usage_events
    (id, organizationId, projectId, taskId, worldId, provider, kind, quantity, unit, costMicros, startedAt, endedAt, metadata, fundingSource, costClassification)
    VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'x', ?, ?, ?, ?, 'byok', 'none')`).run(row.id, organization.id, row.projectId, row.taskId ?? null, row.provider,
    row.kind, row.quantity ?? 0, row.costMicros ?? 0, row.startedAt, row.endedAt ?? row.startedAt, JSON.stringify(row.metadata ?? {}));
  const delivery = (projectId: string, key: string, run: Record<string, unknown>, at: number) => store.recordProjectEvent({ organizationId: organization.id,
    projectId, source: 'github', type: 'github.workflow_run.completed', key, occurredAt: at, receivedAt: at, origin: 'external', hops: 0,
    payload: { action: 'completed', repository: { id: 1, full_name: 'acme/web', default_branch: 'main' },
      workflow_run: { id: Number(key.replace(/\D/g, '')) || 1, name: 'CI', head_branch: 'main', event: 'push', head_sha: `sha-${key}`,
        created_at: new Date(at - 5 * MIN).toISOString(), updated_at: new Date(at).toISOString(), ...run } } } as any);
  const ledger = new MetricsLedger(store, { now: () => now });
  const days = async (metric: string) => (await readDays(store.db, organization.id, 0, 1e9)).filter((row) => row.metric === metric);
  const total = async (metric: string, dim?: string) => (await days(metric)).filter((row) => dim == null || row.dim === dim).reduce((sum, row) => sum + row.count, 0);
  /** Each task's outcome as it stands: `title → outcome/dim`. */
  const outcomes = async () => Object.fromEntries(await Promise.all((await readOutcomes(store.db, organization.id, 0, Number.MAX_SAFE_INTEGER))
    .map(async (row) => [(await store.taskMetadata(row.taskId))!.title, `${row.outcome}/${row.dim}`])));
  /** A task whose view names a merged pull request (as tasks.lastView does once it is done). */
  const withPr = (taskId: string, number = 1) => store.db.prepare('UPDATE tasks SET lastView = ? WHERE id = ?')
    .run(JSON.stringify({ status: 'done', pr: { number, merged: true }, prs: [{ number, merged: true }] }), taskId);
  /** A setup run that ended, as SetupLog writes it: its summary event (and, with `steps`, its steps too, through the real log).
   * `phases` in minutes, run in that order from `at`; the run ends when the last one does. */
  const setupRun = async (taskId: string, at: number, phases: Array<[string, number]>,
    options: { outcome?: 'completed' | 'failed'; run?: 'setup' | 'restore'; summary?: boolean; steps?: boolean } = {}) => {
    let clock = at;
    const log = new SetupLog({ now: () => clock,
      record: (payload) => (options.steps ? event(taskId, 'agent.activity', payload, clock) : Promise.resolve()),
      ...(options.summary === false ? {} : { ended: (summary: SetupSummary) => event(taskId, 'setup.ended', { ...summary }, clock) }) }, options.run ?? 'setup');
    await log.begin();
    for (const [key, minutes] of phases) { await log.phase(key, key); clock += minutes * MIN; }
    await log.end(options.outcome === 'failed' ? new Error('No space left on device') : undefined);
    return log.turnId;
  };
  return { store, organization, web, api, task, event, view, admission, usage, delivery, ledger, days, total, outcomes, withPr, setupRun };
}

describe('metrics vocabulary', () => {
  it('names why setup failed from the error it stopped with', () => {
    expect(setupCause('Out of compute: the month’s credit is spent')).toBe('credit');
    expect(setupCause('All 20 of tavya’s E2B computers are in use')).toBe('capacity');
    expect(setupCause("fatal: could not read from remote repository. Clone of acme/web failed")).toBe('clone');
    expect(setupCause('Setup command `npm ci` exited with code 1')).toBe('install');
    expect(setupCause('write /home/user: no space left on device')).toBe('disk');
    expect(setupCause('Restoring the checkpoint failed: restic: repository not found')).toBe('clone');
    expect(setupCause('Restoring the checkpoint failed')).toBe('restore');
    expect(setupCause('Sandbox is probably not running anymore')).toBe('provider');
    expect(setupCause('Activity task failed → repository "git@github.com:a/cv.git": target branch "master" does not exist; choose an existing target')).toBe('branch');
    expect(setupCause('infrastructure: Activity task timed out → activity Heartbeat timeout')).toBe('timeout');
    expect(setupCause('')).toBe('other');
  });

  it('knows tavya’s own smoke checks are not work', () => {
    // scripts/smoke.mjs names its task so.
    expect(syntheticTask({ title: `Smoke check ${new Date(NOW).toISOString().slice(0, 16)}Z` })).toBe(true);
    expect(syntheticTask({ title: 'Smoke check 2026-12-03T23:09Z 1e14af64' })).toBe(true);
    expect(syntheticTask({ title: 'Smoke check the landing page copy' })).toBe(false);
  });

  it('keeps an organization’s thresholds over the defaults, and refuses what it does not know', () => {
    expect(normalizeThresholds(undefined)).toEqual(DEFAULT_THRESHOLDS);
    expect(normalizeThresholds({ restarts: { factor: 3, enabled: false }, masterRed: { hours: -1 }, bogus: {} })).toMatchObject({
      restarts: { enabled: false, factor: 3, min: 5 }, masterRed: { enabled: true, hours: 2 } });
    expect(thresholdProblems({ restarts: { factor: 3 } })).toEqual([]);
    expect(thresholdProblems({ restarts: { hours: 3 }, nope: {}, masterRed: { hours: 'x' } })).toEqual([
      'restarts has no "hours"', 'unknown rule "nope" (restarts, setupFailures, projectSetup, masterRed, costPerLanded, attentionPerTask, attentionUnjudged, setupTime, successRate)',
      'masterRed.hours must be a positive number']);
  });

  it('fires on a rate that doubled with enough of it, and says the numbers', () => {
    const rule = { enabled: true, factor: 2, min: 5 };
    const words = { count: 'restarted', base: 'attempts' };
    expect(rateRose({ now: { count: 15, base: 100 }, previous: { count: 4, base: 100 } }, rule, words)).toMatchObject({ firing: true, value: 0.15, previous: 0.04,
      summary: 'Last 7 days: 15 restarted of 100 attempts (15.0 %) vs 4.0 % before' });
    // Doubled, but as likely as not by chance: 10 where 4.5 were expected.
    expect(rateRose({ now: { count: 10, base: 100 }, previous: { count: 4, base: 100 } }, rule, words).firing).toBe(false);
    expect(poissonTail(0, 3)).toBe(1);
    expect(poissonTail(3, 1.36)).toBeCloseTo(0.157, 2);
    expect(rateRose({ now: { count: 4, base: 10 }, previous: { count: 0, base: 100 } }, rule, words).firing).toBe(false);
    expect(rateRose({ now: { count: 6, base: 100 }, previous: { count: 4, base: 100 } }, rule, words).firing).toBe(false);
    // Since the last deploy counts too.
    const deploy = rateRose({ now: { count: 6, base: 100 }, previous: { count: 4, base: 100 },
      sinceDeploy: { at: NOW, now: { count: 6, base: 20 }, previous: { count: 1, base: 40 } } }, rule, words);
    expect(deploy.firing).toBe(true);
    expect(deploy.summary).toContain('Since the deploy at 2026-12-03 12:00 UTC: 6 restarted of 20 attempts (30.0 %) vs 2.5 % before');
    expect(ratioRose({ amount: 30, landed: 10 }, { amount: 10, landed: 10 }, { enabled: true, factor: 1.5, min: 5 }, String).firing).toBe(true);
    expect(ratioRose({ amount: 30, landed: 4 }, { amount: 10, landed: 10 }, { enabled: true, factor: 1.5, min: 5 }, String).firing).toBe(false);
  });

  it('times a setup run phase by phase, machine time without waiting for a machine, across a wait for room', async () => {
    let clock = NOW;
    const summaries: SetupSummary[] = [];
    const deps = { now: () => clock, record: async () => undefined, ended: async (summary: SetupSummary) => { summaries.push(summary); } };
    const first = new SetupLog(deps, 'setup');
    await first.begin();
    await first.phase('pick', 'Picking a computer');
    clock += 20 * MIN;
    // No machine free: the run waits for room, and the next attempt carries it on.
    const suspended = (await first.suspend())!;
    expect(summaries).toEqual([]);
    clock += 40 * MIN;
    const next = new SetupLog(deps, 'setup', JSON.parse(JSON.stringify(suspended)));
    await next.phase('start', 'Starting the computer');
    clock += 2 * MIN;
    await next.phase('data', 'Restoring project data');
    clock += 18 * MIN;
    await next.command('pip install -r requirements.txt', async () => { clock += MIN; return { code: 0, stdout: '', stderr: '' }; });
    await next.command('make', async () => { clock += MIN; return { code: 0, stdout: '', stderr: '' }; });
    await next.end();
    expect(summaries).toEqual([{ run: 'setup', turnId: first.turnId, outcome: 'completed', startedAt: NOW, endedAt: NOW + 82 * MIN, ms: 82 * MIN,
      machineMs: 22 * MIN, phases: { pick: 60 * MIN, start: 2 * MIN, data: 18 * MIN, command: 2 * MIN } }]);
    // Waiting for room inside another phase (a provider refusing as the computer starts, suspended for 3 h and carried on):
    // the wait is no machine's work, whatever the phase.
    summaries.length = 0;
    clock = NOW;
    const refused = new SetupLog(deps, 'setup');
    await refused.begin();
    await refused.phase('pick', 'Picking a computer');
    clock += MIN;
    await refused.phase('start', 'Starting the computer');
    clock += 2 * MIN;
    await refused.wait('start', 'Starting the computer', 'Waiting for a machine: Hetzner is full.');
    clock += 30 * MIN;
    const kept = JSON.parse(JSON.stringify(await refused.suspend()));
    clock += 150 * MIN;
    const again = new SetupLog(deps, 'setup', kept);
    await again.phase('pick', 'Picking a computer');
    clock += MIN;
    await again.phase('start', 'Starting the computer');
    clock += 4 * MIN;
    // A wait that ends with progress in the same phase counts only its own span.
    await again.wait('start', 'Starting the computer', 'Waiting for a machine: queued');
    clock += 10 * MIN;
    await again.progress('booting');
    clock += MIN;
    await again.end();
    expect(summaries).toEqual([expect.objectContaining({ ms: 199 * MIN, machineMs: 7 * MIN,
      phases: { pick: 2 * MIN, start: 7 * MIN, wait: 190 * MIN } })]);
    expect(setupTimeRose({ machineMs: 20 * summaries[0]!.machineMs, started: 20, runs: 20 }, { machineMs: 20 * 7 * MIN, started: 20, runs: 20, recorded: true },
      DEFAULT_THRESHOLDS.setupTime).firing).toBe(false);
    summaries.length = 1;

    // Carried on from a release that kept no start: it cannot say how long it took, so it says nothing.
    const { startedAt: _unknown, phaseMs: _none, ...older } = suspended;
    const carried = new SetupLog(deps, 'setup', { ...older, at: clock });
    await carried.phase('start', 'Starting the computer');
    await carried.end();
    expect(summaries).toHaveLength(1);
    expect(setupMachineMs(10 * MIN, { pick: 3 * MIN, 'fork-wait': 2 * MIN, start: 5 * MIN })).toBe(5 * MIN);
    expect(parseSetupSummary({ ...summaries[0] })).toEqual(summaries[0]);
    expect(parseSetupSummary({ ms: 'x', turnId: 't', outcome: 'completed', startedAt: 1, endedAt: 2 })).toBeUndefined();
    // A run from before summaries, from its steps (`<n>-<key>`, turn `<id>/1`).
    expect(setupSummaryFromSteps({ turnId: 'setup-1/1', title: 'Restoring computer', outcome: 'failed', startedAt: 0, endedAt: 10 * MIN,
      phases: [{ step: '1-pick', startedAt: 0, endedAt: MIN }, { step: '2-files', startedAt: MIN, endedAt: 9 * MIN }] }))
      .toEqual({ run: 'restore', turnId: 'setup-1', outcome: 'failed', startedAt: 0, endedAt: 10 * MIN, ms: 10 * MIN, machineMs: 9 * MIN,
        phases: { pick: MIN, files: 8 * MIN } });
    expect(setupSummaryFromSteps({ turnId: 's/1', title: 'Setting up computer', outcome: 'started', startedAt: 0, endedAt: 1, phases: [] })).toBeUndefined();
  });

  it('lists a phase that took no measurable time, as the summary from its steps does', async () => {
    // A fast provider starts the computer within the millisecond: 'start' still ran (CI flake, 2026-12-16).
    const clock = NOW;
    const summaries: SetupSummary[] = [];
    const log = new SetupLog({ now: () => clock, record: async () => undefined, ended: async (summary: SetupSummary) => { summaries.push(summary); } }, 'setup');
    await log.begin();
    await log.phase('pick', 'Picking a computer');
    await log.phase('start', 'Starting the computer');
    await log.wait('start', 'Starting the computer', 'Waiting for a machine: queued');
    await log.phase('checkout', 'Checking out repositories');
    await log.end();
    expect(summaries).toEqual([expect.objectContaining({ ms: 0, machineMs: 0, phases: { pick: 0, start: 0, checkout: 0 } })]);
    expect(setupSummaryFromSteps({ turnId: 's/1', title: 'Setting up computer', outcome: 'completed', startedAt: 0, endedAt: 0,
      phases: [{ step: '1-pick', startedAt: 0, endedAt: 0 }, { step: '2-start', startedAt: 0, endedAt: 0 }] })?.phases).toEqual({ pick: 0, start: 0 });
  });

  it('fires on setup machine time per task started up ×1.5 and 5 minutes, with 20 tasks started in each week', () => {
    const rule = DEFAULT_THRESHOLDS.setupTime;
    const week = (minutesPerTask: number, started: number, recorded = true) => ({ machineMs: minutesPerTask * started * MIN, started, runs: started, recorded });
    expect(setupTimeRose(week(10.5, 48), week(3, 50), rule)).toMatchObject({ firing: true, value: 10.5, previous: 3,
      summary: 'Last 7 days: 10.5 min of setup machine time per task started (8.4 h over 48 setup runs, 48 tasks started) vs 3.0 min (50 tasks started) the 7 days before' });
    // The minimum sample, at its edges, in either week.
    expect(setupTimeRose(week(10, 20), week(2, 20), rule).firing).toBe(true);
    expect(setupTimeRose(week(10, 19), week(2, 20), rule).firing).toBe(false);
    expect(setupTimeRose(week(10, 20), week(2, 19), rule).firing).toBe(false);
    // ×1.5 but less than 5 minutes more; 5 minutes more but under ×1.5.
    expect(setupTimeRose(week(1.5, 50), week(0.5, 50), rule).firing).toBe(false);
    expect(setupTimeRose(week(14, 50), week(10, 50), rule).firing).toBe(false);
    expect(setupTimeRose(week(15, 50), week(10, 50), rule).firing).toBe(true);
    // A week before setup time was recorded is not a fast one.
    expect(setupTimeRose(week(10, 50), week(0, 50, false), rule)).toMatchObject({ firing: false, previous: null });
    expect(setupTimeRose(week(10, 50), week(0, 50, false), rule).summary).toContain('vs — (not recorded yet)');
    expect(normalizeThresholds({ setupTime: { minutes: 10, factor: 2 } }).setupTime).toEqual({ enabled: true, factor: 2, min: 20, minutes: 10 });
    expect(thresholdProblems({ setupTime: { minutes: 0 }, restarts: { minutes: 3 } })).toEqual(['setupTime.minutes must be a positive number', 'restarts has no "minutes"']);
  });

  it('names a model failure by kind, context bucket, effort, harness and model, the model last so it is what gets cut', () => {
    expect(contextBucket(602_619)).toBe('600K');
    expect(contextBucket(99_999)).toBe('0K');
    expect(contextBucket(undefined)).toBe('');
    const dim = modelFailureDim({ kind: 'provider-stuck', context: 704_472, effort: 'xhigh', harness: 'opencode', model: 'openrouter/google/gemini-4-neon' })!;
    expect(dim).toBe('provider-stuck|700K|xhigh|opencode|openrouter/google/gemini-4-neon');
    expect(parseModelFailureDim(dim)).toEqual({ kind: 'provider-stuck', context: '700K', effort: 'xhigh', harness: 'opencode', model: 'openrouter/google/gemini-4-neon' });
    // An unknown kind is no fact; a missing field is empty, and a pipe in a field cannot shift the others.
    expect(modelFailureDim({ kind: 'nonsense', harness: 'opencode' })).toBeUndefined();
    expect(modelFailureDim({ kind: 'no-progress', harness: 'claude', model: 'a|b' })).toBe('no-progress|||claude|ab');
    // Within the dim's limit, a long model name is cut, never the fields before it.
    const long = modelFailureDim({ kind: 'provider-drop', context: 1_234_567, effort: 'high', harness: 'opencode', model: `openrouter/${'x'.repeat(78)}` })!;
    expect(long.length).toBeLessThanOrEqual(120);
    expect(parseModelFailureDim(long)).toMatchObject({ kind: 'provider-drop', context: '1200K', effort: 'high', harness: 'opencode' });
  });

  it('builds the tool’s path', () => {
    expect(metricsReportPath({ organization_id: 'org_a', days: 30, project_id: 'proj_b', incidents: 'all' }))
      .toBe('/api/organizations/org_a/metrics?days=30&project=proj_b&incidents=all');
    expect(metricsReportPath({ organization_id: 'org_a', days: 9 })).toBe('/api/organizations/org_a/metrics');
    expect(factId('x'.repeat(300)).length).toBeLessThanOrEqual(200);
  });
});

for (const name of BACKENDS) {
  describe(`metrics on ${name}`, () => {
    it('counts outcomes, failures, setup causes, resizes and CI once, however often the events are read', async () => {
      backend = name;
      const f = await seed();
      const shipped = await f.task(f.web.id, 'Shipped');
      const dropped = await f.task(f.web.id, 'Dropped');
      const broken = await f.task(f.api.id, 'Broken setup');
      const ask = await f.task(f.web.id, 'Ask', { computer: { provider: 'none' } });
      await f.view(shipped.id, { stage: 'setup' }, NOW - 3 * DAY);
      await f.view(shipped.id, { stage: 'do' }, NOW - 3 * DAY + HOUR);
      // A failure is one episode, however many views say so.
      await f.view(shipped.id, { stage: 'do', status: 'failed', error: 'heartbeat timeout' }, NOW - 2 * DAY);
      await f.view(shipped.id, { stage: 'do', status: 'blocked', waitingFor: 'human', waitingReason: 'error' }, NOW - 2 * DAY + MIN);
      await f.view(shipped.id, { stage: 'do' }, NOW - 2 * DAY + HOUR);
      await f.event(shipped.id, 'world.hibernated', { resize: { from: { cpu: 2, memoryMb: 2048 }, to: { cpu: 2, memoryMb: 8192 } } }, NOW - 2 * DAY + 2 * HOUR);
      await f.event(shipped.id, 'world.resized', { from: { diskGb: 10 }, to: { diskGb: 30 }, inPlace: true }, NOW - 2 * DAY + 3 * HOUR);
      // Auto's move up a size after running out of memory is a memory resize; its sizing at creation is not.
      await f.event(shipped.id, 'world.auto-sized', { bump: true, from: { memoryMb: 4096 }, to: { memoryMb: 8192 }, reason: '8 GB' }, NOW - 2 * DAY + 4 * HOUR);
      await f.event(shipped.id, 'world.auto-sized', { dimensions: ['memoryMb'], machine: { memoryMb: 8192 } }, NOW - 2 * DAY + 5 * HOUR);
      // Landing: an infrastructure failure rerun, a failure shared with master it waited on, then its own.
      await f.view(shipped.id, { stage: 'merge', status: 'waiting' }, NOW - DAY - 6 * HOUR);
      await f.event(shipped.id, 'github.ci.rerun-requested', { key: 'k1', runId: 7, observedAttempt: 1, reason: 'infrastructure' }, NOW - DAY - 5 * HOUR);
      await f.event(shipped.id, 'github.ci.target-red', { key: 'k1', target: 'main', targetRunId: 9 }, NOW - DAY - 4 * HOUR);
      await f.event(shipped.id, 'github.ci.validation-current', { key: 'k1', runId: 8, attempt: 1, state: 'success' }, NOW - DAY - HOUR);
      await f.event(shipped.id, 'github.ci.repair-requested', { key: 'k2', runId: 10, attempt: 1 }, NOW - DAY - 30 * MIN);
      await f.view(shipped.id, { stage: 'done', status: 'done' }, NOW - DAY);
      await f.view(shipped.id, { stage: 'done', status: 'done' }, NOW - DAY + MIN);
      await f.view(dropped.id, { stage: 'do' }, NOW - 2 * DAY);
      await f.view(dropped.id, { stage: 'cancelled', status: 'cancelled' }, NOW - DAY);
      // Setup failing, the old way too (a stage of its own after the stage it failed in).
      await f.view(broken.id, { stage: 'setup' }, NOW - 5 * HOUR);
      await f.view(broken.id, { stage: 'setup', status: 'blocked', waitingFor: 'human', waitingReason: 'error',
        error: 'Setup command `npm ci` exited with code 1' }, NOW - 4 * HOUR);
      await f.view(broken.id, { stage: 'setup' }, NOW - 3 * HOUR);
      await f.view(broken.id, { stage: 'escalated', status: 'blocked', error: 'All 20 of tavya’s E2B computers are in use' }, NOW - 2 * HOUR);
      // tavya checking itself is not work.
      const smoke = await f.task(f.web.id, 'Smoke check 2026-12-02T10:09Z');
      await f.view(smoke.id, { stage: 'review', status: 'waiting', waitingFor: 'human' }, NOW - DAY);
      await f.view(smoke.id, { stage: 'cancelled', status: 'cancelled' }, NOW - DAY + MIN);
      // A rerun from before reruns said why: GitHub's own failure.
      await f.event(dropped.id, 'github.ci.rerun-requested', { key: 'k9', runId: 70, observedAttempt: 1 }, NOW - DAY - 2 * HOUR);
      // A conversation is not a task that lands.
      await f.view(ask.id, { stage: 'do' }, NOW - 2 * DAY);
      await f.view(ask.id, { stage: 'done', status: 'done' }, NOW - DAY);

      await f.withPr(shipped.id);
      await f.ledger.project();
      expect(await f.total('task.started')).toBe(3);
      // Each task once, by how it stands: the one that stopped and then landed counts as landed; a conversation has none.
      expect(await f.outcomes()).toEqual({ Shipped: 'landed/pr', Dropped: 'cancelled/decided', 'Broken setup': 'open/stuck' });
      expect((await readOutcomes(f.store.db, f.organization.id, 0, Number.MAX_SAFE_INTEGER)).find((row) => row.outcome === 'landed')!.value).toBe(2 * DAY);
      // Stops are every time a task stopped on an error, whatever came of it.
      expect(await f.total('task.stopped')).toBe(3);
      expect(await f.total('task.stopped', 'setup')).toBe(2);
      expect(await f.total('setup.failed', 'install')).toBe(1);
      expect(await f.total('setup.failed', 'capacity')).toBe(1);
      expect(await f.total('world.resized', 'memory')).toBe(2);
      expect(await f.total('world.resized', 'disk')).toBe(1);
      expect(await f.total('ci.failure', 'infrastructure')).toBe(2);
      expect(await f.total('ci.failure', 'shared')).toBe(1);
      expect(await f.total('ci.failure', 'own')).toBe(1);
      expect(await f.total('ci.rerun', 'infrastructure')).toBe(1);
      expect(await f.total('ci.rerun', 'github-retry')).toBe(1);
      expect((await f.days('ci.waited'))[0]!.total).toBe(3 * HOUR);

      // Read again from scratch: nothing is counted twice.
      const before = await readDays(f.store.db, f.organization.id, 0, 1e9);
      await f.store.kvDelete('metrics:cursor');
      await f.ledger.project();
      await f.ledger.project();
      expect(await readDays(f.store.db, f.organization.id, 0, 1e9)).toEqual(before);
      expect(await f.outcomes()).toEqual({ Shipped: 'landed/pr', Dropped: 'cancelled/decided', 'Broken setup': 'open/stuck' });
      // Deleting a task deletes its facts and outcome (the daily counts stay).
      await f.store.deleteTask(dropped.id);
      expect((await readFacts(f.store.db, f.organization.id, ['ci.rerun'], 0, Number.MAX_SAFE_INTEGER)).map((fact) => fact.dim)).toEqual(['infrastructure']);
      expect(await f.outcomes()).toEqual({ Shipped: 'landed/pr', 'Broken setup': 'open/stuck' });
      await f.store.close();
    });

    it('counts turns a model provider failed as they are recorded, by kind, context, effort, harness and model, drops summed, once', async () => {
      backend = name;
      const f = await seed();
      const arena = await f.task(f.web.id, 'Paper rewrite');
      const again = await f.task(f.web.id, 'Paper rewrite, attempt 2');
      const old = await f.task(f.api.id, 'Older');
      const gemini = { harness: 'opencode', model: 'openrouter/google/gemini-4-neon', effort: 'xhigh' };
      const failure = (taskId: string, payload: Record<string, unknown>, ts: number) => f.event(taskId, 'turn.model-failure', { role: 'do', ...gemini, ...payload }, ts);
      await f.view(arena.id, { stage: 'do' }, NOW - 3 * DAY);
      // Agent 1: the provider dropped six requests at ~600K, the turn was waited out; then stopped at the same size.
      await failure(arena.id, { role: 'agent', participant: 'agent-1', kind: 'provider-drop', drops: 6, context: 602_619, error: '502 Network connection lost.' }, NOW - 2 * HOUR);
      await failure(arena.id, { role: 'agent', participant: 'agent-1', kind: 'provider-stuck', drops: 1, context: 602_619 }, NOW - HOUR);
      // Attempt 2's main agent at ~700K: three waited-out turns, then stopped.
      for (const hours of [5, 4, 3]) await failure(again.id, { kind: 'provider-drop', drops: 6, context: 704_472 }, NOW - hours * HOUR);
      await failure(again.id, { kind: 'provider-stuck', drops: 1, context: 704_472 }, NOW - 2 * HOUR);
      // The guard on another model, its context unknown and nothing dropped; an unknown kind is not counted.
      await failure(old.id, { harness: 'codex', model: 'gpt-6.3-astra', effort: 'high', kind: 'no-progress' }, NOW - 3 * DAY);
      await failure(old.id, { kind: 'weird' }, NOW - 3 * DAY + MIN);
      // Twenty days ago: outside a 14-day window, inside 30.
      await failure(old.id, { kind: 'provider-drop', drops: 6, context: 350_000 }, NOW - 20 * DAY);
      await f.ledger.project();

      const facts = async () => (await f.days('model.failure')).map((row) => ({ dim: row.dim, count: row.count, total: row.total }))
        .reduce((by, row) => ({ ...by, [row.dim]: { count: (by[row.dim]?.count ?? 0) + row.count, drops: (by[row.dim]?.drops ?? 0) + row.total } }),
          {} as Record<string, { count: number; drops: number }>);
      expect(await facts()).toEqual({
        'provider-drop|600K|xhigh|opencode|openrouter/google/gemini-4-neon': { count: 1, drops: 6 },
        'provider-stuck|600K|xhigh|opencode|openrouter/google/gemini-4-neon': { count: 1, drops: 1 },
        'provider-drop|700K|xhigh|opencode|openrouter/google/gemini-4-neon': { count: 3, drops: 18 },
        'provider-stuck|700K|xhigh|opencode|openrouter/google/gemini-4-neon': { count: 1, drops: 1 },
        'no-progress||high|codex|gpt-6.3-astra': { count: 1, drops: 0 },
        'provider-drop|300K|xhigh|opencode|openrouter/google/gemini-4-neon': { count: 1, drops: 6 },
      });
      // Written as recorded: each event is one fact, under its own id.
      expect((await readFacts(f.store.db, f.organization.id, ['model.failure'], 0, Number.MAX_SAFE_INTEGER)).length).toBe(8);

      // Read again from scratch: nothing is counted twice.
      const before = await readDays(f.store.db, f.organization.id, 0, 1e9);
      await f.store.kvDelete('metrics:cursor');
      await f.ledger.project();
      await f.ledger.project();
      expect(await readDays(f.store.db, f.organization.id, 0, 1e9)).toEqual(before);

      // The report over 14 days: the last week against the one before; twenty days ago is in neither.
      const report = await metricsReport(f.store, f.organization.id, { days: 7, now: NOW });
      const rows = report.reliability.modelFailures;
      expect(rows.map((row) => [row.kind, row.context, row.effort, row.harness, row.model, row.now, row.prev, row.drops])).toEqual([
        ['provider-drop', '700K', 'xhigh', 'opencode', 'openrouter/google/gemini-4-neon', 3, 0, 18],
        ['provider-drop', '600K', 'xhigh', 'opencode', 'openrouter/google/gemini-4-neon', 1, 0, 6],
        ['provider-stuck', '600K', 'xhigh', 'opencode', 'openrouter/google/gemini-4-neon', 1, 0, 1],
        ['provider-stuck', '700K', 'xhigh', 'opencode', 'openrouter/google/gemini-4-neon', 1, 0, 1],
        ['no-progress', '', 'high', 'codex', 'gpt-6.3-astra', 1, 0, 0],
      ]);
      // A 14-day window: the stops of the last 14 days, by model.
      const fourteen = (await readFacts(f.store.db, f.organization.id, ['model.failure'], NOW - 14 * DAY, NOW + 1))
        .filter((fact) => parseModelFailureDim(fact.dim).kind !== 'provider-drop');
      expect(fourteen.length).toBe(3);
      expect(new Set(fourteen.map((fact) => parseModelFailureDim(fact.dim).model))).toEqual(new Set(['openrouter/google/gemini-4-neon', 'gpt-6.3-astra']));
      await f.store.close();
    });

    it('measures setup time per run from its summary: median, p90, machine time, the slowest phase and projects, against the week before', async () => {
      backend = name;
      const f = await seed();
      const started = async (projectId: string, title: string, at: number) => { const t = await f.task(projectId, title); await f.view(t.id, { stage: 'setup' }, at); return t; };
      // The week before: two quick setups.
      for (const i of [1, 2]) await f.setupRun((await started(f.web.id, `Before ${i}`, NOW - 9 * DAY)).id, NOW - 9 * DAY, [['pick', 1], ['start', 1], ['checkout', 1]]);
      // This week: Web's tasks restore 18 minutes of data; Backend's are quick; one fails after restoring for 10 minutes.
      const big = await started(f.web.id, 'Big data', NOW - 2 * DAY);
      await f.setupRun(big.id, NOW - 2 * DAY, [['pick', 2], ['start', 1], ['checkout', 1], ['data', 18], ['command', 1]]);
      await f.setupRun((await started(f.web.id, 'Big data 2', NOW - DAY)).id, NOW - DAY, [['pick', 1], ['start', 1], ['data', 18]]);
      await f.setupRun((await started(f.api.id, 'Quick', NOW - DAY)).id, NOW - DAY, [['pick', 1], ['start', 1], ['checkout', 1]]);
      await f.setupRun((await started(f.web.id, 'Disk full', NOW - 3 * HOUR)).id, NOW - 3 * HOUR, [['pick', 1], ['start', 1], ['data', 10]], { outcome: 'failed' });
      // Its computer brought back from its checkpoint later: a restore run.
      await f.setupRun(big.id, NOW - HOUR, [['pick', 1], ['start', 1], ['files', 2]], { run: 'restore' });
      await f.ledger.project();
      expect(await f.total('setup.time')).toBe(6);
      expect(await f.total('setup.time', 'restore')).toBe(1);
      expect(await f.total('setup.machine')).toBe(7);
      // Read again from scratch: nothing counted twice.
      const before = await readDays(f.store.db, f.organization.id, 0, 1e9);
      await f.store.kvDelete('metrics:cursor');
      await f.ledger.project();
      expect(await readDays(f.store.db, f.organization.id, 0, 1e9)).toEqual(before);

      const report = await metricsReport(f.store, f.organization.id, { now: NOW, days: 7 });
      const setup = report.setup;
      // Ready runs this week: 23, 20, 3 and 4 minutes; the failed one is not a time to ready.
      expect(setup.runs).toEqual({ now: 4, prev: 2, change: 1 });
      expect(setup.unfinished.now).toBe(1);
      expect(setup.minutes.median.now).toBe(20);
      expect(setup.minutes.p90.now).toBe(23);
      expect(setup.minutes.median.prev).toBe(3);
      // Machine time leaves out picking: 21 + 19 + 2 + 11 + 3 minutes = 56 over 4 tasks started.
      expect(setup.machineHours.now).toBeCloseTo(56 / 60, 1);
      expect(setup.machineMinutesPerTask).toEqual({ now: 14, prev: 2, change: 6 });
      expect(setup.slowestPhase).toMatchObject({ phase: 'data', label: 'Restoring project data', minutesPerRun: 15.3 });
      // 46 of the 62 minutes of phases this week.
      expect(setup.slowestPhase!.share).toBeCloseTo(46 / 62, 2);
      expect(setup.byPhase.map((phase) => phase.phase).slice(0, 3)).toEqual(['data', 'pick', 'start']);
      expect(setup.byPhase.at(-1)).toMatchObject({ phase: 'command', label: 'Setup commands', runs: 1 });
      expect(setup.byProject.map((project) => [project.name, project.runs, project.medianMinutes])).toEqual([['Web', 3, 20], ['Backend', 1, 3]]);
      expect(report.daily.series.setupHours.reduce((sum, hours) => sum + hours, 0)).toBeCloseTo(56 / 60 + 6 / 60, 1);
      // One project's view.
      expect((await metricsReport(f.store, f.organization.id, { now: NOW, days: 7, projectId: f.api.id })).setup.minutes.median.now).toBe(3);
      await f.store.close();
    });

    it('reads setup runs recorded before summaries from their steps once, and counts a run found both ways once', async () => {
      backend = name;
      const f = await seed();
      const old = await f.task(f.web.id, 'Old');
      await f.view(old.id, { stage: 'setup' }, NOW - 3 * DAY);
      // Before setup.ended existed: steps only.
      await f.setupRun(old.id, NOW - 3 * DAY, [['pick', 5], ['start', 1], ['data', 12]], { summary: false, steps: true });
      // Under way (no end yet): not a run to count.
      const open = await f.task(f.web.id, 'Open');
      await f.event(open.id, 'agent.activity', { id: 'setup', kind: 'setup', phase: 'started', title: 'Setting up computer', role: 'setup', turnId: 'setup-open', attempt: 1 }, NOW - HOUR);
      // A run with both its steps and its summary.
      const both = await f.task(f.api.id, 'Both');
      await f.view(both.id, { stage: 'setup' }, NOW - DAY);
      await f.setupRun(both.id, NOW - DAY, [['pick', 1], ['checkout', 2]], { steps: true });
      await f.ledger.project();
      expect(await f.total('setup.time')).toBe(2);
      expect(await f.total('setup.machine')).toBe(2);
      const facts = await readFacts(f.store.db, f.organization.id, ['setup.machine', 'setup.time'], 0, Number.MAX_SAFE_INTEGER);
      expect(facts.filter((fact) => fact.taskId === old.id).map((fact) => [fact.metric, fact.value])).toEqual([['setup.machine', 13 * MIN], ['setup.time', 18 * MIN]]);
      // Setup time is whole from the first run found.
      expect((await f.ledger.coverage())!.setupFrom).toBe(NOW - 3 * DAY);
      // Once: deleting what it found does not bring it back on the next pass.
      await f.store.db.prepare(`DELETE FROM metric_facts WHERE taskId = ?`).run(old.id);
      await f.ledger.project();
      expect((await readFacts(f.store.db, f.organization.id, ['setup.time'], 0, Number.MAX_SAFE_INTEGER)).map((fact) => fact.taskId)).toEqual([both.id]);
      await f.store.close();
    });

    it('wakes the CEO when setup machine time per task started rises, not on waiting for a machine nor before it was recorded', async () => {
      backend = name;
      let now = NOW;
      const f = await seed();
      const ledger = new MetricsLedger(f.store, { now: () => now });
      const week = async (label: string, at: number, count: number, phases: Array<[string, number]>) => {
        for (let i = 0; i < count; i++) {
          const t = await f.task(f.web.id, `${label} ${i}`);
          await f.view(t.id, { stage: 'setup' }, at + i * MIN);
          await f.setupRun(t.id, at + i * MIN, phases);
        }
      };
      const findings = async () => (await evaluateThresholds(f.store, f.organization.id, await readThresholds(f.store, f.organization.id), now))
        .find((finding) => finding.rule === 'setupTime')!;
      // Setup time recorded since three weeks ago.
      await week('Early', NOW - 20 * DAY, 1, [['start', 1]]);
      // The week before: 20 tasks, 2 minutes of machine each after waiting 30 minutes for a machine.
      await week('Before', NOW - 9 * DAY, 20, [['pick', 30], ['start', 1], ['checkout', 1]]);
      // This week: 19 tasks with 20 minutes of data each — one short of the sample.
      await week('Now', NOW - 2 * DAY, 19, [['pick', 1], ['start', 1], ['data', 20]]);
      await ledger.project();
      expect(await findings()).toMatchObject({ firing: false, previous: 2 });
      // The twentieth: it fires, and the CEO hears once, with the slowest tasks.
      await week('Twentieth', NOW - DAY, 1, [['pick', 1], ['start', 1], ['data', 20]]);
      await ledger.project();
      expect(await findings()).toMatchObject({ firing: true, value: 21, previous: 2 });
      const told: string[] = [];
      const watch = new MetricsWatch(f.store, { now: () => now, tellCeo: async (_organizationId, text) => { told.push(text); return true; }, emit: async () => undefined });
      await watch.evaluate(f.organization.id);
      await watch.evaluate(f.organization.id);
      expect(told.filter((text) => text.includes('Setup time'))).toHaveLength(1);
      expect(told.find((text) => text.includes('Setup time'))).toMatch(/^\*\*Metrics: Setup time\*\* — Last 7 days: 21\.0 min of setup machine time per task started .* vs 2\.0 min \(20 tasks started\) the 7 days before\./);
      expect(told.find((text) => text.includes('Setup time'))).toMatch(/Examples: \[#\d+\]\([^)]*\) \(21 min of setup\)/);
      // A week later, both weeks slow: it recovers after six quiet hours, once.
      now = NOW + 7 * DAY;
      await week('Later', NOW + 6 * DAY, 20, [['pick', 1], ['start', 1], ['data', 20]]);
      await ledger.project();
      await watch.evaluate(f.organization.id);
      now += RECOVERY_MS;
      await watch.evaluate(f.organization.id);
      expect(told.filter((text) => text.startsWith('**Recovered: Setup time**'))).toHaveLength(1);
      await f.store.close();
    });

    it('does not read waiting for a machine, nor a week before setup time was recorded, as setup time rising', async () => {
      backend = name;
      const f = await seed();
      const week = async (label: string, at: number, count: number, phases: Array<[string, number]>) => {
        for (let i = 0; i < count; i++) {
          const t = await f.task(f.web.id, `${label} ${i}`);
          await f.view(t.id, { stage: 'setup' }, at + i * MIN);
          await f.setupRun(t.id, at + i * MIN, phases);
        }
      };
      const finding = async () => (await evaluateThresholds(f.store, f.organization.id, DEFAULT_THRESHOLDS, NOW)).find((entry) => entry.rule === 'setupTime')!;
      // Recorded only since the week before began: that week is not whole.
      await week('Before', NOW - 9 * DAY, 20, [['start', 1]]);
      await week('Now', NOW - 2 * DAY, 20, [['start', 1], ['data', 20]]);
      await f.ledger.project();
      expect(await finding()).toMatchObject({ firing: false, previous: null });
      // Recorded long before: this week's tasks waited an hour each for a machine, and worked as long as before.
      await f.store.kvDelete('metrics:cursor');
      await week('Early', NOW - 20 * DAY, 1, [['start', 1]]);
      await week('Waiting', NOW - 2 * DAY, 20, [['pick', 60], ['start', 1]]);
      await f.ledger.project();
      const waiting = await finding();
      expect(waiting.previous).toBe(1);
      // 20 tasks of 21 minutes and 20 of 1 over 40 tasks started: 11 vs 1 — it fires on the data, not on the waiting.
      expect(waiting).toMatchObject({ firing: true, value: 11 });
      await f.store.close();
    });

    it('counts turn restarts from admissions, red default branches from deliveries, and spend per day', async () => {
      backend = name;
      const f = await seed();
      const t = await f.task(f.web.id, 'Work');
      await f.admission('turn:a', t.id, f.web.id, NOW - DAY);
      await f.admission('turn:a:attempt:2', t.id, f.web.id, NOW - DAY + MIN);
      await f.admission('turn:b', t.id, f.web.id, NOW - DAY + HOUR, 'gpt-5.5');
      // Red for three hours, then green; a pull request's run never counts.
      await f.delivery(f.web.id, 'd1', { conclusion: 'failure', html_url: 'https://github.com/acme/web/actions/runs/1' }, NOW - 10 * HOUR);
      await f.delivery(f.web.id, 'd2', { conclusion: 'failure' }, NOW - 9 * HOUR);
      await f.delivery(f.web.id, 'd3', { conclusion: 'failure', head_branch: 'feature' }, NOW - 8 * HOUR);
      await f.delivery(f.web.id, 'd4', { conclusion: 'success' }, NOW - 7 * HOUR);
      // And red again since an hour ago.
      await f.delivery(f.web.id, 'd5', { conclusion: 'failure', html_url: 'https://github.com/acme/web/actions/runs/5' }, NOW - HOUR);
      // Spend: a turn's tokens at list price, a machine's run split over two days.
      f.usage({ id: 'u1', projectId: f.web.id, taskId: t.id, kind: 'agent.tokens', provider: 'anthropic', quantity: 2_000_000,
        metadata: { model: 'claude-opus-5-5', role: 'review', inputTokens: 1_000_000, outputTokens: 1_000_000 }, startedAt: NOW - DAY });
      f.usage({ id: 'u2', projectId: f.web.id, taskId: t.id, kind: 'world.active', provider: 'e2b', costMicros: 2_000_000,
        startedAt: Date.UTC(2026, 11, 1, 23), endedAt: Date.UTC(2026, 11, 2, 1) });
      await f.ledger.project();
      expect(await f.total('turn.attempt')).toBe(3);
      expect(await f.total('turn.restarted', 'claude-opus-5-5')).toBe(1);
      const red = await f.days('ci.red');
      expect(red.map((row) => [row.dim, row.total])).toEqual([['web · CI', 3 * HOUR]]);
      const report = await metricsReport(f.store, f.organization.id, { now: NOW, days: 7 });
      expect(report.ci.redNow).toEqual([{ repository: 'acme/web', workflow: 'web · CI', hours: 1, url: 'https://github.com/acme/web/actions/runs/5', projectId: f.web.id }]);
      expect(report.reliability).toMatchObject({ turnAttempts: { now: 3 }, restarts: { now: 1 }, restartRate: { now: 0.333 } });
      const compute = await f.days('cost.compute');
      expect(compute.map((row) => [row.day, row.total]).sort()).toEqual([[Date.UTC(2026, 11, 1) / DAY, 1_000_000], [Date.UTC(2026, 11, 2) / DAY, 1_000_000]]);
      const model = await f.days('cost.model');
      expect(model).toHaveLength(1);
      expect(model[0]!.total).toBeGreaterThan(0);
      expect((await f.days('cost.role'))[0]).toMatchObject({ dim: 'review', count: 1 });
      // Recomputing spend replaces it.
      await f.ledger.recomputeSpend(f.organization.id, NOW - 5 * DAY, NOW);
      expect(await f.days('cost.compute')).toEqual(compute);
      await f.store.close();
    });

    it('reports each value against the previous period, by project, with attention from the touches', async () => {
      backend = name;
      const f = await seed();
      const landedNow = [await f.task(f.web.id, 'A'), await f.task(f.web.id, 'B'), await f.task(f.api.id, 'C')];
      const landedBefore = await f.task(f.web.id, 'Old');
      for (const [index, t] of landedNow.entries()) {
        await f.view(t.id, { stage: 'do' }, NOW - 3 * DAY);
        await f.view(t.id, { stage: 'done', status: 'done' }, NOW - 3 * DAY + (index + 1) * HOUR);
      }
      await f.view(landedBefore.id, { stage: 'do' }, NOW - 10 * DAY);
      await f.view(landedBefore.id, { stage: 'done', status: 'done' }, NOW - 9 * DAY);
      await insertTouch(f.store.db, { id: 't1', organizationId: f.organization.id, projectId: f.web.id, taskId: landedNow[0]!.id, kind: 'approval',
        action: 'approve', raisedAt: NOW - 2 * DAY, answeredAt: NOW - 2 * DAY + 2 * HOUR, cause: 'approved-before', verdict: 'avoidable',
        confidence: 0.8, judgedBy: 'rule', acts: 1 } as any);
      f.usage({ id: 'w1', projectId: f.api.id, kind: 'world.active', provider: 'e2b', costMicros: 3_000_000, startedAt: NOW - 2 * DAY, endedAt: NOW - 2 * DAY + HOUR });
      await f.ledger.project();
      const report = await metricsReport(f.store, f.organization.id, { now: NOW, days: 7, coverageFrom: NOW - 30 * DAY,
        readable: (projectId) => projectId === f.web.id });
      expect(report.period).toEqual({ days: 7, from: '2026-11-27', to: '2026-12-03', previousFrom: '2026-11-20' });
      expect(report.tasks.landed).toEqual({ now: 3, prev: 1, change: 2 });
      expect(report.tasks.landedShare).toEqual({ now: 1, prev: 1, change: 0 });
      expect(report.tasks.hoursToLand.median).toMatchObject({ now: 2, prev: 24 });
      expect(report.tasks.hoursToLand.p90).toMatchObject({ now: 3 });
      expect(report.cost.computeUsd).toMatchObject({ now: 3 });
      expect(report.cost.perLandedUsd).toEqual({ now: 1, prev: 0, change: null });
      expect(report.cost.byProject).toEqual([{ id: f.api.id, name: 'Another project', usd: 3, landed: 1, perLandedUsd: 3 },
        { id: f.web.id, name: 'Web', usd: 0, landed: 2, perLandedUsd: 0 }]);
      expect(report.attention).toMatchObject({ touches: { now: 1, prev: 0 }, perLanded: { now: 0.33 }, avoidableShare: { now: 1 }, approvalWaitHours: { now: 2 } });
      expect(report.daily.series.landed).toHaveLength(14);
      expect(report.daily.series.landed.at(-4)).toBe(3);
      expect(report.weekly.series.landed).toHaveLength(8);
      expect(report.weekly.series.landed.slice(-2)).toEqual([1, 3]);
      expect(report.coverage).toEqual({ from: '2026-11-03 12:00 UTC', previousPartial: false });
      const web = await metricsReport(f.store, f.organization.id, { now: NOW, days: 7, projectId: f.web.id });
      expect(web.tasks.landed.now).toBe(2);
      expect(web.cost.computeUsd.now).toBe(0);
      await f.store.close();
    });

    it('tells the CEO once when a threshold fires and once when it recovers, with a project event each time', async () => {
      backend = name;
      let now = NOW;
      const f = await seed();
      const ledger = new MetricsLedger(f.store, { now: () => now });
      // A project failing setup three times in a day.
      for (let i = 0; i < 3; i++) {
        const t = await f.task(f.api.id, `Broken ${i}`);
        await f.view(t.id, { stage: 'setup' }, NOW - (5 - i) * HOUR);
        await f.view(t.id, { stage: 'setup', status: 'blocked', waitingReason: 'error', waitingFor: 'human', error: 'Clone of acme/api failed' }, NOW - (4 - i) * HOUR);
      }
      await ledger.project();
      // The organization-wide rate rule would fire as well (3 of 3 started, none before): this test is about the project's.
      await writeThresholds(f.store, f.organization.id, { setupFailures: { enabled: false } });
      const told: Array<{ organizationId: string; text: string }> = [];
      const events: Array<{ projectId?: string; type: string; key: string }> = [];
      const watch = new MetricsWatch(f.store, { now: () => now,
        tellCeo: async (organizationId, text) => { told.push({ organizationId, text }); return true; },
        emit: async (_organizationId, projectId, event) => { events.push({ ...(projectId ? { projectId } : {}), type: event.type, key: event.key }); } });
      await watch.evaluate(f.organization.id);
      await watch.evaluate(f.organization.id);
      expect(told).toHaveLength(1);
      expect(told[0]!.text).toMatch(/^\*\*Metrics: A project failing setup in Backend\*\* — 3 setup failures in the last 24 h \(Could not clone a repository\)\./);
      expect(told[0]!.text).toMatch(/Examples: \[#\d+\]\(.*\/tasks\/\d+\)/);
      expect(events).toMatchObject([{ projectId: f.api.id, type: 'metrics.threshold.fired' }]);
      const [incident] = await openIncidents(f.store.db, f.organization.id);
      expect(incident).toMatchObject({ rule: 'projectSetup', scope: f.api.id, projectId: f.api.id });
      const report = await metricsReport(f.store, f.organization.id, { now });
      expect(report.incidents).toMatchObject([{ rule: 'projectSetup', label: 'A project failing setup', scope: 'Backend' }]);
      // A day later it no longer fires; it recovers after an hour of quiet, once.
      now = NOW + DAY;
      await watch.evaluate(f.organization.id);
      expect(told).toHaveLength(1);
      now = NOW + DAY + RECOVERY_MS;
      await watch.evaluate(f.organization.id);
      await watch.evaluate(f.organization.id);
      expect(told).toHaveLength(2);
      expect(told[1]!.text).toMatch(/^\*\*Recovered: A project failing setup\*\* \(open 30 h\)/);
      expect(events.map((e) => e.type)).toEqual(['metrics.threshold.fired', 'metrics.threshold.recovered']);
      expect(await openIncidents(f.store.db, f.organization.id)).toEqual([]);
      expect((await metricsReport(f.store, f.organization.id, { now, incidents: 'all' })).incidents[0]).toHaveProperty('closedAt');
      // Turned off for the organization: it never fires.
      await writeThresholds(f.store, f.organization.id, { projectSetup: { enabled: false } });
      expect((await readThresholds(f.store, f.organization.id)).projectSetup.enabled).toBe(false);
      expect((await evaluateThresholds(f.store, f.organization.id, await readThresholds(f.store, f.organization.id), NOW))
        .some((finding) => finding.rule === 'projectSetup')).toBe(false);
      await f.store.close();
    });

    it('fires on restarts doubled since the last deploy, and on a default branch red too long', async () => {
      backend = name;
      const f = await seed();
      const t = await f.task(f.web.id, 'Work');
      // Steady 1 restart in 20 attempts for a week; then 6 restarts in 20 since a deploy.
      for (let i = 0; i < 20; i++) await f.admission(`old${i}${i === 0 ? ':attempt:2' : ''}`, t.id, f.web.id, NOW - 6 * DAY + i * HOUR);
      await f.store.recordProjectEvent({ organizationId: f.organization.id, projectId: f.web.id, source: 'tavya', type: 'tavya.deployed',
        key: 'deploy:abc', occurredAt: NOW - 12 * HOUR, receivedAt: NOW - 12 * HOUR, origin: 'external', hops: 0, payload: { revision: 'abc' } } as any);
      for (let i = 0; i < 20; i++) await f.admission(`new${i}${i < 6 ? ':attempt:2' : ''}`, t.id, f.web.id, NOW - 11 * HOUR + i * 10 * MIN);
      await f.delivery(f.web.id, 'r1', { conclusion: 'failure' }, NOW - 3 * HOUR);
      await f.ledger.project();
      const findings = await evaluateThresholds(f.store, f.organization.id, await readThresholds(f.store, f.organization.id), NOW);
      const restarts = findings.find((finding) => finding.rule === 'restarts')!;
      expect(restarts.firing).toBe(true);
      expect(restarts.summary).toContain('Since the deploy at 2026-12-03 00:00 UTC: 6 restarted of 20 turn attempts (30.0 %) vs 5.0 % before');
      expect(findings.find((finding) => finding.rule === 'masterRed')).toMatchObject({ firing: true, scope: 'web · CI', value: 3 });
      // Two hours earlier it had been red for one hour only.
      const earlier = await evaluateThresholds(f.store, f.organization.id, await readThresholds(f.store, f.organization.id), NOW - 2 * HOUR);
      expect(earlier.find((finding) => finding.rule === 'masterRed')?.firing).toBe(false);
      // The branch turns green: recovered at once, not after the quiet hours other rules wait.
      let now = NOW;
      const told: string[] = [];
      const watch = new MetricsWatch(f.store, { now: () => now, tellCeo: async (_o, text) => { told.push(text); return true; }, emit: async () => {} });
      await watch.evaluate(f.organization.id);
      expect(told.filter((text) => text.startsWith('**Metrics: Default branch red**'))).toHaveLength(1);
      await f.delivery(f.web.id, 'r2', { conclusion: 'success' }, NOW + 10 * MIN);
      now = NOW + 15 * MIN;
      await new MetricsLedger(f.store, { now: () => now }).project();
      await watch.evaluate(f.organization.id);
      expect(told.at(-1)).toBe('**Recovered: Default branch red** (open 1 h) — the default branch’s CI is green.');
      expect((await f.days('ci.red')).map((row) => row.total)).toEqual([3 * HOUR + 10 * MIN]);
      await f.store.close();
    });

    // 2026-12-09 20:49 UTC, org_personal: "since the deploy at 12:50 UTC, 6 of 75 agent turn attempts restarted (8.0 %)
    // vs 2.2 %". All six were turns the next deploy (20:39) killed: the window since one deploy held the next one's kills,
    // and nothing told a turn a deploy restarted from one that crashed. A deploy's restarts are reported, not alarmed on.
    it('does not read the turns a deploy restarted as a regression, and reports them apart', async () => {
      backend = name;
      const f = await seed();
      const t = await f.task(f.web.id, 'Work');
      const killed = await f.task(f.web.id, 'Running at the deploy');
      const deployed = (revision: string, at: number) => f.store.recordProjectEvent({ organizationId: f.organization.id, projectId: f.web.id,
        source: 'tavya', type: 'tavya.deployed', key: `deploy:${revision}`, occurredAt: at, receivedAt: at, origin: 'external', hops: 0, payload: { revision } } as any);
      // A week of 1 restart in 40 attempts (a provider error).
      for (let i = 0; i < 40; i++) await f.admission(`old${i}${i === 0 ? ':attempt:2' : ''}`, t.id, f.web.id, NOW - 6 * DAY + i * 3 * HOUR,
        undefined, i === 0 ? 'failure' : null);
      await deployed('a', NOW - 8 * HOUR);
      for (let i = 0; i < 20; i++) await f.admission(`new${i}`, t.id, f.web.id, NOW - 7 * HOUR + i * 10 * MIN);
      // The next deploy kills the six turns running then; each resumes.
      await deployed('b', NOW - 20 * MIN);
      for (let i = 0; i < 6; i++) await f.admission(`new${14 + i}:attempt:2`, killed.id, f.web.id, NOW - 18 * MIN, undefined, 'deploy');
      await f.ledger.project();
      const findings = await evaluateThresholds(f.store, f.organization.id, await readThresholds(f.store, f.organization.id), NOW);
      const restarts = findings.find((finding) => finding.rule === 'restarts')!;
      expect(restarts.firing).toBe(false);
      expect(restarts.examples).not.toContain(killed.id);
      // Every restart is still counted, with the deploys' share.
      const report = await metricsReport(f.store, f.organization.id, { now: NOW, days: 7 });
      expect(report.reliability).toMatchObject({ restarts: { now: 7 }, deployRestarts: { now: 6 } });
      // Six restarts that are not a deploy's do fire.
      for (let i = 0; i < 6; i++) await f.admission(`new${i}:attempt:2`, t.id, f.web.id, NOW + 10 * MIN, undefined, 'failure');
      await new MetricsLedger(f.store, { now: () => NOW + HOUR }).project();
      const after = (await evaluateThresholds(f.store, f.organization.id, await readThresholds(f.store, f.organization.id), NOW + HOUR))
        .find((finding) => finding.rule === 'restarts')!;
      expect(after.firing).toBe(true);
      expect(after.summary).toContain('Since the deploy at 2026-12-03 04:00 UTC: 6 restarted of 32 turn attempts');
      await f.store.close();
    });

    // Incident restarts:organization:1797367439227 (2026-12-15): 8 restarts, all "failure", and only the tasks'
    // histories told a revoked login from a sandbox E2B could not place or a browser port another process held.
    it('splits the restarts by why they ran, the ones recorded before the kinds as unknown', async () => {
      backend = name;
      const f = await seed();
      const t = await f.task(f.web.id, 'Work');
      // The week before: two restarts with no cause recorded, one failure before its kind was kept.
      await f.admission('a:attempt:2', t.id, f.web.id, NOW - 10 * DAY);
      await f.admission('b:attempt:2', t.id, f.web.id, NOW - 9 * DAY);
      await f.admission('c:attempt:2', t.id, f.web.id, NOW - 9 * DAY, undefined, 'failure');
      // This week, shaped like 2026-12-15: seven tool failures, one revoked login, one placement, one deploy.
      for (let i = 0; i < 7; i++) await f.admission(`tools${i}:attempt:${i + 2}`, t.id, f.web.id, NOW - 5 * HOUR + i * 5 * MIN, undefined, 'failure', 'tools');
      await f.admission('auth:attempt:2', t.id, f.web.id, NOW - 6 * HOUR, undefined, 'failure', 'auth');
      await f.admission('box:attempt:2', t.id, f.web.id, NOW - 6 * HOUR, undefined, 'failure', 'sandbox');
      await f.admission('dep:attempt:2', t.id, f.web.id, NOW - 7 * HOUR, undefined, 'deploy');
      // A first attempt is no restart, whatever it says.
      await f.admission('first', t.id, f.web.id, NOW - 7 * HOUR, undefined, 'failure', 'auth');
      await f.ledger.project();
      const report = await metricsReport(f.store, f.organization.id, { now: NOW, days: 7 });
      expect(report.reliability.restarts).toMatchObject({ now: 10, prev: 3 });
      expect(report.reliability.restartsByCause).toEqual([
        { cause: 'failure:tools', now: 7, prev: 0 },
        { cause: 'deploy', now: 1, prev: 0 },
        { cause: 'failure:auth', now: 1, prev: 0 },
        { cause: 'failure:sandbox', now: 1, prev: 0 },
        { cause: 'unknown', now: 0, prev: 2 },
        { cause: 'failure:unknown', now: 0, prev: 1 },
      ]);
      // Projecting again counts nothing twice.
      await f.ledger.project();
      expect((await metricsReport(f.store, f.organization.id, { now: NOW, days: 7 })).reliability.restartsByCause)
        .toEqual(report.reliability.restartsByCause);
      await f.store.close();
    });

    // 2026-12-05 08:05 UTC, org_personal: "232 of 318 finished tasks landed (73 %) vs 98 %" while metrics_report
    // said 215/296 vs 91 %. Failure episodes were counted as failed tasks (59 on 2026-11-30, the agent_steps_pkey
    // outage, whose tasks were retried and landed), cancellations by the owner counted against the share, and the
    // rule's rolling hours were not the report's UTC days. Shaped like those tasks.
    it('counts each task once, by how it ended, in one computation the report and the rule share', async () => {
      backend = name;
      const f = await seed();
      const outage = Date.UTC(2026, 10, 30, 17);
      // Before: ten tasks landed the week before.
      for (let i = 0; i < 10; i++) {
        const t = await f.task(f.web.id, `Before ${i}`);
        await f.view(t.id, { stage: 'do' }, NOW - 10 * DAY);
        await f.view(t.id, { stage: 'done', status: 'done' }, NOW - 9 * DAY);
      }
      // #1116-like: stopped five times in the outage, retried, landed with its pull request.
      const hotfix = await f.task(f.web.id, 'Fix agent_steps_pkey');
      await f.view(hotfix.id, { stage: 'do' }, outage - HOUR);
      for (let i = 0; i < 5; i++) {
        await f.view(hotfix.id, { stage: 'do', status: 'failed', error: 'index row requires 9000 bytes' }, outage + i * HOUR);
        await f.view(hotfix.id, { stage: 'do' }, outage + i * HOUR + 10 * MIN);
      }
      await f.view(hotfix.id, { stage: 'merge', status: 'waiting' }, outage + 6 * HOUR);
      await f.view(hotfix.id, { stage: 'done', status: 'done' }, outage + 7 * HOUR);
      await f.withPr(hotfix.id, 1116);
      // #1226-like: stopped on 12-02, then landed (PR 1119 merged).
      const harness = await f.task(f.web.id, 'Harness comparison');
      await f.view(harness.id, { stage: 'do' }, NOW - 2 * DAY);
      await f.view(harness.id, { stage: 'do', status: 'blocked', waitingFor: 'human', waitingReason: 'error', error: 'turn failed' }, NOW - 2 * DAY + HOUR);
      await f.view(harness.id, { stage: 'do' }, NOW - 2 * DAY + 2 * HOUR);
      await f.view(harness.id, { stage: 'done', status: 'done' }, NOW - DAY);
      await f.withPr(harness.id, 1119);
      // A question answered as a report, no pull request: a success too.
      const report = await f.task(f.web.id, 'Is the PDF updated?');
      await f.view(report.id, { stage: 'do' }, NOW - DAY);
      await f.view(report.id, { stage: 'done', status: 'done' }, NOW - DAY + HOUR);
      // nonvf #6-like: stopped on a provider 502, retried, now waiting in Review: no outcome yet.
      const fork = await f.task(f.api.id, 'Fork of #3');
      await f.view(fork.id, { stage: 'do' }, NOW - 2 * DAY);
      await f.view(fork.id, { stage: 'do', status: 'failed', error: '502 Bad Gateway' }, NOW - 2 * DAY + HOUR);
      await f.view(fork.id, { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } }, NOW - DAY);
      // #1186-like: cancelled by the owner's decision while it worked: not a failure, not an example.
      const decided = await f.task(f.web.id, 'Organization Authorizer answers');
      await f.view(decided.id, { stage: 'do' }, NOW - 3 * DAY);
      await f.view(decided.id, { stage: 'cancelled', status: 'cancelled' }, NOW - 3 * DAY + HOUR);
      // Given up after failing: cancelled while stopped on an error.
      const abandoned = await f.task(f.web.id, 'HOTFIX superseded');
      await f.view(abandoned.id, { stage: 'do' }, outage);
      await f.view(abandoned.id, { stage: 'do', status: 'blocked', waitingFor: 'human', waitingReason: 'error' }, outage + 30 * MIN);
      await f.view(abandoned.id, { stage: 'cancelled', status: 'cancelled' }, outage + HOUR);
      // Still failed.
      const broken = await f.task(f.api.id, 'Still broken');
      await f.view(broken.id, { stage: 'do' }, NOW - 5 * HOUR);
      await f.view(broken.id, { stage: 'do', status: 'failed', error: 'boom' }, NOW - 4 * HOUR);
      // The CEO stopping is a stop, never an outcome: a co-ordinator does not land.
      const ceo = await f.task(f.web.id, 'CEO', { coordinator: { interval: 'day' } });
      await f.view(ceo.id, { stage: 'do' }, outage);
      for (let i = 0; i < 3; i++) {
        await f.view(ceo.id, { stage: 'do', status: 'failed' }, outage + i * HOUR + 1);
        await f.view(ceo.id, { stage: 'do' }, outage + i * HOUR + 2);
      }
      await f.ledger.project();

      expect(await f.outcomes()).toMatchObject({ 'Fix agent_steps_pkey': 'landed/pr', 'Harness comparison': 'landed/pr', 'Is the PDF updated?': 'landed/report',
        'Fork of #3': 'open/working', 'Organization Authorizer answers': 'cancelled/decided', 'HOTFIX superseded': 'failed/abandoned', 'Still broken': 'failed/do' });
      expect(Object.keys(await f.outcomes())).not.toContain('CEO');

      const r = await metricsReport(f.store, f.organization.id, { now: NOW, days: 7 });
      expect(r.tasks).toMatchObject({ landed: { now: 3, prev: 10 }, reports: { now: 1 }, failed: { now: 2, prev: 0 }, abandoned: { now: 1 },
        cancelled: { now: 1 }, open: { now: 1 }, stuck: 0, landedShare: { now: 0.6, prev: 1 } });
      expect(r.tasks.failures.map((failure) => failure.outcome)).toEqual(['failed in Do', 'cancelled after failing']);
      // Stops: 5 + 1 + 1 + 1 + 1 + 3 (the CEO's), each episode once; the daily "failed" bar is only the two that ended so.
      expect(r.reliability.stops.now).toBe(12);
      expect(r.daily.series.failed.reduce((a, b) => a + b, 0)).toBe(2);
      expect(r.daily.series.stops.reduce((a, b) => a + b, 0)).toBe(12);
      expect(r.weekly.series.landed.slice(-2)).toEqual([10, 3]);

      // The rule reads the same computation over the same days: its numbers are the report's.
      const thresholds = await readThresholds(f.store, f.organization.id);
      const rule = (await evaluateThresholds(f.store, f.organization.id, thresholds, NOW)).find((finding) => finding.rule === 'successRate')!;
      expect(rule.value).toBe(0.6);
      expect(rule.previous).toBe(r.tasks.landedShare.prev);
      expect(rule.summary).toBe('Last 7 days (11-27 – 12-03 UTC): 3 of 5 tasks that ended landed (60 %), 2 failed, vs 100 % the 7 days before; not counted: 1 cancelled, 1 still open');
      // Only tasks that really did not land are examples, with how each ended; 5 outcomes is under the default 10.
      expect(rule.examples).toEqual([broken.id, abandoned.id]);
      expect(rule.notes).toEqual({ [broken.id]: 'failed in Do', [abandoned.id]: 'cancelled after failing' });
      expect(rule.firing).toBe(false);
      await writeThresholds(f.store, f.organization.id, { successRate: { min: 5 } });
      const told: string[] = [];
      let now = NOW;
      const watch = new MetricsWatch(f.store, { now: () => now, tellCeo: async (_o, text) => { told.push(text); return true; }, emit: async () => {} });
      await watch.evaluate(f.organization.id);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatch(/^\*\*Metrics: Landed share\*\* — Last 7 days \(11-27 – 12-03 UTC\): 3 of 5 tasks that ended landed \(60 %\)/);
      expect(told[0]).toMatch(/Examples: \[#\d+\]\([^)]+\) \(failed in Do\), \[#\d+\]\([^)]+\) \(cancelled after failing\)\./);
      expect((await metricsReport(f.store, f.organization.id, { now })).incidents[0]!.examples[0]).toMatch(/\(failed in Do\)$/);
      // Retried and landed: it counts as landed (once), the share recovers, and the CEO hears so after the quiet hours.
      await f.view(broken.id, { stage: 'do' }, NOW + HOUR);
      await f.view(broken.id, { stage: 'done', status: 'done' }, NOW + 2 * HOUR);
      now = NOW + 3 * HOUR;
      await new MetricsLedger(f.store, { now: () => now }).project();
      expect((await f.outcomes())['Still broken']).toBe('landed/report');
      await watch.evaluate(f.organization.id);
      now += RECOVERY_MS;
      await watch.evaluate(f.organization.id);
      expect(told.at(-1)).toMatch(/^\*\*Recovered: Landed share\*\* \(open 9 h\) — Last 7 days \(11-27 – 12-03 UTC\): 4 of 5 tasks that ended landed \(80 %\)/);
      await f.store.close();
    });

    // 2026-12-05: "karmax · Mobile has failed on the default branch for 53.9 h" — run 47016390818 was a
    // workflow_dispatch release (Play upload, TestFlight archive); the push run on the same commit,
    // 47015916838, was green, as was every later push run.
    it('calls a default branch red only for its CI on the newest commit, never for a manual release run', async () => {
      backend = name;
      const f = await seed();
      const mobile = (key: string, run: Record<string, unknown>, at: number) => f.delivery(f.web.id, key, { name: 'Mobile', ...run }, at);
      await mobile('46978941201', { event: 'workflow_dispatch', conclusion: 'failure', head_sha: '5d01cc48',
        html_url: 'https://github.com/acme/web/actions/runs/46978941201' }, NOW - 62 * HOUR);
      await mobile('46992228522', { event: 'push', conclusion: 'success', head_sha: '975af8dd' }, NOW - 61 * HOUR);
      await mobile('47015916838', { event: 'push', conclusion: 'success', head_sha: 'b680fcfa' }, NOW - 58 * HOUR);
      await mobile('47016390818', { event: 'workflow_dispatch', conclusion: 'failure', head_sha: 'b680fcfa',
        html_url: 'https://github.com/acme/web/actions/runs/47016390818' }, NOW - 57.9 * HOUR);
      // A production check on a timer watches something else; CI on a timer is CI.
      await f.delivery(f.web.id, 'p1', { name: 'Production check', event: 'schedule', conclusion: 'failure' }, NOW - 5 * HOUR);
      // CI: an older commit's run finishing late (a rerun) does not turn the newer, green branch red.
      await f.delivery(f.web.id, 'c1', { event: 'push', conclusion: 'success', head_sha: 'newer', created_at: new Date(NOW - 6 * HOUR).toISOString() }, NOW - 5.5 * HOUR);
      await f.delivery(f.web.id, 'c2', { event: 'push', conclusion: 'failure', head_sha: 'older', created_at: new Date(NOW - 8 * HOUR).toISOString() }, NOW - 5 * HOUR);
      // A cancelled run (superseded) says nothing.
      await f.delivery(f.web.id, 'c3', { event: 'push', conclusion: 'cancelled', head_sha: 'newest' }, NOW - 4 * HOUR);
      // Under the old rule this was already an open incident.
      await openIncident(f.store.db, { id: 'incident:old:masterRed', organizationId: f.organization.id, rule: 'masterRed', scope: 'web · Mobile',
        projectId: f.web.id, openedAt: NOW - 4 * HOUR, summary: 'web · Mobile has failed on the default branch for 53.9 h', detail: {} });
      await f.ledger.project();

      const r = await metricsReport(f.store, f.organization.id, { now: NOW, days: 7 });
      expect(r.ci.redNow).toEqual([]);
      expect(r.ci.releaseRunsFailing).toEqual([{ repository: 'acme/web', workflow: 'web · Mobile', hours: 62,
        url: 'https://github.com/acme/web/actions/runs/46978941201', projectId: f.web.id }]);
      const findings = await evaluateThresholds(f.store, f.organization.id, await readThresholds(f.store, f.organization.id), NOW);
      expect(findings.filter((finding) => finding.rule === 'masterRed')).toEqual([]);
      // The open incident no longer meets the rule: it closes with the usual note, at once.
      const told: string[] = [];
      const watch = new MetricsWatch(f.store, { now: () => NOW, tellCeo: async (_o, text) => { told.push(text); return true; }, emit: async () => {} });
      await watch.evaluate(f.organization.id);
      expect(told.filter((text) => text.startsWith('**Metrics: Default branch red'))).toEqual([]);
      expect(told).toContain('**Recovered: Default branch red** (open 4 h) — the default branch’s CI is green.');
      expect((await openIncidents(f.store.db, f.organization.id)).filter((incident) => incident.rule === 'masterRed')).toEqual([]);

      // CI on the newest commit failing is red, by push or by a CI workflow's schedule; a green release run clears only the release.
      await f.delivery(f.web.id, 'c4', { event: 'schedule', conclusion: 'failure', head_sha: 'newest' }, NOW + HOUR);
      await mobile('47020000001', { event: 'workflow_dispatch', conclusion: 'success', head_sha: 'b680fcfa' }, NOW + HOUR);
      await new MetricsLedger(f.store, { now: () => NOW + 2 * HOUR }).project();
      const later = await metricsReport(f.store, f.organization.id, { now: NOW + 2 * HOUR, days: 7 });
      expect(later.ci.redNow.map((red) => [red.workflow, red.hours])).toEqual([['web · CI', 1]]);
      expect(later.ci.releaseRunsFailing).toEqual([]);
      await f.store.close();
    });

    it('moves a record kept by the first version to final outcomes and branch CI, from where it started', async () => {
      backend = name;
      const f = await seed();
      const t = await f.task(f.web.id, 'Retried');
      await f.view(t.id, { stage: 'do' }, NOW - 2 * DAY);
      await f.view(t.id, { stage: 'do', status: 'failed' }, NOW - 2 * DAY + HOUR);
      await f.view(t.id, { stage: 'done', status: 'done' }, NOW - DAY);
      await f.delivery(f.web.id, 'm1', { name: 'Mobile', event: 'workflow_dispatch', conclusion: 'failure' }, NOW - 3 * HOUR);
      await f.ledger.project();
      const cursor = JSON.parse((await f.store.kvGet('metrics:cursor'))!);
      // What version 1 left: failure episodes as failed tasks, landed facts, and a dispatch run as red.
      await f.store.kvDelete('metrics:version');
      await f.store.db.prepare("INSERT INTO metric_facts (id, organizationId, projectId, taskId, metric, dim, at, value) VALUES ('failed:x:1', ?, ?, ?, 'task.failed', 'do', ?, 1)")
        .run(f.organization.id, f.web.id, t.id, NOW - 2 * DAY);
      await f.store.db.prepare("INSERT INTO metric_days (organizationId, day, metric, dim, projectId, count, total) VALUES (?, ?, 'task.failed', 'do', ?, 1, 1)")
        .run(f.organization.id, Math.floor((NOW - 2 * DAY) / DAY), f.web.id);
      await f.store.kvSet('metrics:red', JSON.stringify({ x: { organizationId: f.organization.id, projectId: f.web.id, repository: 'acme/web', workflow: 'web · Mobile', since: NOW - 3 * HOUR } }));
      await f.store.db.prepare('DELETE FROM metric_outcomes').run();
      const started = await f.total('task.started');
      await f.ledger.project();
      expect(await f.store.kvGet('metrics:version')).toBe('2');
      expect(JSON.parse((await f.store.kvGet('metrics:cursor'))!).recordFrom).toBe(cursor.recordFrom);
      expect(await f.store.kvGet('metrics:red')).toBeUndefined();
      expect(await f.total('task.failed')).toBe(0);
      expect(await f.total('task.stopped')).toBe(1);
      expect(await f.total('task.started')).toBe(started);
      expect(await f.outcomes()).toEqual({ Retried: 'landed/report' });
      expect((await metricsReport(f.store, f.organization.id, { now: NOW })).ci.redNow).toEqual([]);
      await f.store.close();
    });
  });
}

describe('metrics over HTTP', () => {
  it('answers members, keeps money for payment:read, and lets only an organization editor change the thresholds', async () => {
    const { stubGateway } = await import('./helpers/stub-gateway.js');
    const { routeCapability } = await import('../src/gateway/server.js');
    const { PLATFORM_API_CATALOG } = await import('../src/platform/catalog.js');
    expect(routeCapability('GET', '/api/organizations/o/metrics')).toBe('organization:read');
    expect(routeCapability('GET', '/api/organizations/o/metrics/thresholds')).toBe('organization:read');
    expect(routeCapability('PUT', '/api/organizations/o/metrics/thresholds')).toBe('organization:edit');
    expect(JSON.stringify(PLATFORM_API_CATALOG)).toContain('/api/organizations/:organizationId/metrics/thresholds');
    const h = await stubGateway();
    try {
      const organization = await h.store.createOrganization({ name: 'Acme', ownerUserId: 'owner' } as any);
      const project = await h.store.createProject('Web', {}, organization.id);
      const mint = async (caps: string[]) => (await h.tokens.mintPrincipal('user:someone', caps as any)).token;
      const everything = await mint(['*']);
      const reader = await mint(['organization:read']);
      const call = (token: string, path: string, init: RequestInit = {}) => fetch(`${h.base}${path}`, { ...init,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
      const full: any = await (await call(everything, `/api/organizations/${organization.id}/metrics?days=30&project=${project.id}`)).json();
      expect(full).toMatchObject({ organizationId: organization.id, projectId: project.id, period: { days: 30 }, tasks: { landed: { now: 0 } },
        cost: { usd: { now: 0 } }, incidents: [] });
      expect(full.daily.series.costUsd).toHaveLength(30);
      const member: any = await (await call(reader, `/api/organizations/${organization.id}/metrics`)).json();
      expect(member.cost).toBeNull();
      expect(member.daily.series).not.toHaveProperty('costUsd');
      expect((await call(everything, `/api/organizations/${organization.id}/metrics?project=proj_elsewhere`)).status).toBe(404);
      // Thresholds: read by members, changed by editors, checked.
      const rules = await (await call(reader, `/api/organizations/${organization.id}/metrics/thresholds`)).json();
      expect(rules).toMatchObject({ thresholds: DEFAULT_THRESHOLDS, canManage: false });
      expect((await call(reader, `/api/organizations/${organization.id}/metrics/thresholds`, { method: 'PUT', body: '{"restarts":{"factor":3}}' })).status).toBe(403);
      expect((await call(everything, `/api/organizations/${organization.id}/metrics/thresholds`, { method: 'PUT', body: '{"restarts":{"hours":3}}' })).status).toBe(400);
      const saved: any = await (await call(everything, `/api/organizations/${organization.id}/metrics/thresholds`, { method: 'PUT', body: '{"restarts":{"factor":3}}' })).json();
      expect(saved.thresholds.restarts).toEqual({ enabled: true, factor: 3, min: 5 });
      expect((await readThresholds(h.store, organization.id)).restarts.factor).toBe(3);
    } finally { await h.close(); }
  });
});
