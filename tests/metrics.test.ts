import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { Store } from '../src/store/db.js';
import { evaluateThresholds, MetricsLedger, metricsReport, MetricsWatch, readThresholds, RECOVERY_MS, writeThresholds } from '../src/platform/metrics.js';
import {
  DEFAULT_THRESHOLDS, metricsReportPath, normalizeThresholds, poissonTail, rateRose, ratioRose, setupCause, syntheticTask, thresholdProblems,
} from '../src/domain/metrics.js';
import { factId, openIncidents, readDays, readFacts } from '../src/store/metrics.js';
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
  const admission = (id: string, taskId: string, projectId: string, createdAt: number, model = 'claude-opus-5-5') => store.db.prepare(`INSERT INTO usage_admissions
    (id, organizationId, projectId, taskId, kind, provider, model, fundingSource, state, reservedCostMicros, createdAt) VALUES (?, ?, ?, ?, 'agent', 'anthropic', ?, 'byok', 'completed', 0, ?)`)
    .run(id, organization.id, projectId, taskId, model, createdAt);
  const usage = (row: { id: string; projectId: string; taskId?: string; kind: string; provider: string; costMicros?: number; quantity?: number;
    metadata?: Record<string, unknown>; startedAt: number; endedAt?: number }) => store.db.prepare(`INSERT INTO usage_events
    (id, organizationId, projectId, taskId, worldId, provider, kind, quantity, unit, costMicros, startedAt, endedAt, metadata, fundingSource, costClassification)
    VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'x', ?, ?, ?, ?, 'byok', 'none')`).run(row.id, organization.id, row.projectId, row.taskId ?? null, row.provider,
    row.kind, row.quantity ?? 0, row.costMicros ?? 0, row.startedAt, row.endedAt ?? row.startedAt, JSON.stringify(row.metadata ?? {}));
  const delivery = (projectId: string, key: string, run: Record<string, unknown>, at: number) => store.recordProjectEvent({ organizationId: organization.id,
    projectId, source: 'github', type: 'github.workflow_run.completed', key, occurredAt: at, receivedAt: at, origin: 'external', hops: 0,
    payload: { action: 'completed', repository: { id: 1, full_name: 'acme/web', default_branch: 'main' },
      workflow_run: { id: Number(key.replace(/\D/g, '')) || 1, name: 'CI', head_branch: 'main', event: 'push', updated_at: new Date(at).toISOString(), ...run } } } as any);
  const ledger = new MetricsLedger(store, { now: () => now });
  const days = async (metric: string) => (await readDays(store.db, organization.id, 0, 1e9)).filter((row) => row.metric === metric);
  const total = async (metric: string, dim?: string) => (await days(metric)).filter((row) => dim == null || row.dim === dim).reduce((sum, row) => sum + row.count, 0);
  return { store, organization, web, api, task, event, view, admission, usage, delivery, ledger, days, total };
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
      'restarts has no "hours"', 'unknown rule "nope" (restarts, setupFailures, projectSetup, masterRed, costPerLanded, attentionPerTask, successRate)',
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

      await f.ledger.project();
      expect(await f.total('task.started')).toBe(3);
      expect(await f.total('task.landed')).toBe(1);
      expect((await f.days('task.landed'))[0]!.total).toBe(2 * DAY);
      expect(await f.total('task.cancelled')).toBe(1);
      expect(await f.total('task.failed')).toBe(3);
      expect(await f.total('task.failed', 'setup')).toBe(2);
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
      // Deleting a task deletes its facts (the daily counts stay).
      await f.store.deleteTask(dropped.id);
      expect((await readFacts(f.store.db, f.organization.id, ['task.cancelled'], 0, Number.MAX_SAFE_INTEGER))).toHaveLength(0);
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
      expect(told.at(-1)).toBe('**Recovered: Default branch red** (open 1 h) — the default branch is green again.');
      expect((await f.days('ci.red')).map((row) => row.total)).toEqual([3 * HOUR + 10 * MIN]);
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
