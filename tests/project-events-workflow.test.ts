import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { TriggerScheduler, createTriggerFire, createTriggerTell } from '../src/platform/trigger-scheduler.js';
import { GithubEvents, RECOVERY_PROMPT } from '../src/integrations/github-events.js';
import type { TaskRecord } from '../src/domain/types.js';

/**
 * External events end to end (wiki features/events-and-automations):
 * a real gateway, a real Temporal worker and the trigger dispatcher. A webhook
 * delivery and an emitted event each become a project event; the armed series
 * whose trigger matches starts a run that carries the event.
 */
describe('project events start runs (real gateway + Temporal)', () => {
  let h: Harness;
  let base: string;
  let token: string;
  let scheduler: TriggerScheduler;
  let projectId: string;
  const auth = () => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

  beforeAll(async () => {
    h = await bootHarness('mock');
    scheduler = new TriggerScheduler({ store: h.store, bus: h.bus, fire: createTriggerFire(h.api, h.tokens),
      tell: createTriggerTell(h.api, h.tokens), inboxSweepMs: 0, reconcileMs: 0 });
    h.api.setTriggerArmer(scheduler);
    await scheduler.start();
    base = (await h.startGateway()).url;
    token = ((await (await fetch(`${base}/api/session`)).json()) as { token: string }).token;
    const repo = await h.makeRepo('events-repo');
    projectId = (await h.store.createProject('Events', { repos: [repo], defaultBase: 'main', defaultTarget: 'main' })).id;
  }, 90_000);
  afterAll(async () => {
    await scheduler?.stop();
    await h?.stop();
  });

  const view = (taskId: string) => h.client.workflow.getHandle(taskId).query<{ status: string; messages: unknown[] }>('view').catch(() => undefined);
  const runsOf = async (seriesId: string): Promise<TaskRecord[]> =>
    (await h.store.listTasks(projectId)).filter((task) => task.params?.runOf === seriesId);

  const createSeries = async (body: Record<string, unknown>) => {
    const response = await fetch(`${base}/api/projects/${projectId}/tasks`, { method: 'POST', headers: auth(), body: JSON.stringify(body) });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return (await response.json()) as TaskRecord;
  };

  it('a follow-up trigger reaches a running agent, then forks the task once it is done', async () => {
    const task = await createSeries({ title: 'Watch deploys', workflow: 'just-do', prompt: '@write note.txt :: first',
      params: { confirm: { layers: [{ kind: 'human' }] }, followUpTriggers: [{ kind: 'event', type: 'deploy.*', recurring: true }] } });
    await expect.poll(async () => ((await view(task.id)) as any)?.waitingFor?.kind, { timeout: 60_000 }).toBe('human');

    const emit = async (key: string, env: string) => (await h.store.recordProjectEvent({ organizationId: 'org_personal', projectId, source: 'webhook:hk', type: 'deploy.finished',
      key, occurredAt: Date.now(), receivedAt: Date.now(), origin: 'external', hops: 0, payload: { env } })).event;
    scheduler.projectEventRecorded(await emit('d-1', 'staging'));
    await scheduler.drain();
    await expect.poll(async () => JSON.stringify((await view(task.id))?.messages ?? []), { timeout: 30_000 }).toContain('A follow-up trigger fired');
    expect(JSON.stringify((await view(task.id))?.messages)).toContain('staging');

    // It came back to Do; let it reach Review again, then finish.
    await expect.poll(async () => ((await view(task.id)) as any)?.waitingFor?.kind, { timeout: 60_000 }).toBe('human');
    await h.client.workflow.getHandle(task.id).signal('confirm');
    await expect.poll(async () => (await h.store.getTask(task.id))?.lastView?.status, { timeout: 60_000 }).toBe('done');

    scheduler.projectEventRecorded(await emit('d-2', 'prod'));
    await scheduler.drain();
    const forks = async () => (await h.store.listTasks(projectId)).filter((candidate) => (candidate.params['agent:do'] as any)?.resumeFrom?.taskId === task.id
      || (candidate.params['agent:unified'] as any)?.resumeFrom?.taskId === task.id);
    await expect.poll(async () => (await forks()).length, { timeout: 30_000 }).toBe(1);
    const [fork] = await forks();
    expect(fork!.params.prompt).toMatch(/^A follow-up trigger fired/);
    expect(fork!.params.prompt).toContain('prod');
    // The next one is about the fork's work now, not the finished original's.
    expect((await h.store.getTask(task.id))!.params.followUpTriggers).toBeUndefined();
    expect(fork!.params.followUpTriggers).toMatchObject([{ type: 'deploy.*' }]);
  }, 180_000);

  // wiki features/events-and-automations § Keys: an error is an event keyed by
  // which error it is. One task per key, for good.
  it('keeps one task per error: repeats are counted, and the error coming back carries its finished task on', async () => {
    const series = await createSeries({ title: 'Fix: {{summary ?? "an error"}}', workflow: 'just-do', prompt: '@write fix.txt :: fixed',
      params: { repeatable: true, confirm: { layers: [] },
        triggers: [{ kind: 'event', type: 'app.error', recurring: true, concurrency: { key: '{{$key}}', mode: 'continue' } }] } });
    const report = async (times: number) => {
      let last: { event: { id: string; count: number }; duplicate: boolean } | undefined;
      for (let i = 0; i < times; i++) {
        const response = await fetch(`${base}/api/projects/${projectId}/events`, { method: 'POST', headers: auth(),
          body: JSON.stringify({ type: 'app.error', key: 'checkout-null', payload: { summary: 'checkout failed', customer: `c${i % 3}` }, distinct: ['customer'] }) });
        expect(response.status, await response.clone().text()).toBeLessThan(300);
        last = (await response.json()) as typeof last;
      }
      await scheduler.sweepProjectEvents();
      await scheduler.drain();
      return last!;
    };
    const keys = async () => ((await (await fetch(`${base}/api/tasks/${series.id}/keys`, { headers: auth() })).json()) as
      { keys: Array<{ key: string; taskId?: string; state: string; seen: number; task?: { status: string } }> }).keys;

    expect(await report(1)).toMatchObject({ duplicate: false, event: { count: 1 } });
    await expect.poll(async () => (await runsOf(series.id)).length, { timeout: 30_000 }).toBe(1);
    const [run] = await runsOf(series.id);
    expect(run!.title).toBe('Fix: checkout failed');
    // It keeps happening: counted on the one event, and no second task.
    expect(await report(3)).toMatchObject({ duplicate: true, event: { count: 4 } });
    expect(await runsOf(series.id)).toHaveLength(1);
    await expect.poll(async () => (await h.store.getTask(run!.id))?.lastView?.status, { timeout: 60_000 }).toBe('done');
    expect(await keys()).toMatchObject([{ key: 'checkout-null', taskId: run!.id, state: 'run', task: { status: 'done' } }]);
    const event = (await (await fetch(`${base}/api/projects/${projectId}/events?type=app.error`, { headers: auth() })).json() as
      Array<{ count: number; distinct?: Record<string, string[]> }>)[0]!;
    expect(event).toMatchObject({ count: 4, distinct: { customer: ['c0', 'c1', 'c2'] } });

    // Its task changed nothing, so a few more say nothing new; tenfold does:
    // the same line of work carries on, as a run of the series, key and all.
    await report(6);
    await expect.poll(async () => (await runsOf(series.id)).length, { timeout: 30_000 }).toBe(2);
    const carried = (await runsOf(series.id)).find((task) => task.id !== run!.id)!;
    expect(carried.params.prompt).toMatch(/came again after it finished: 9 more times/);
    expect((carried.params['agent:do'] as any)?.resumeFrom ?? (carried.params['agent:unified'] as any)?.resumeFrom).toMatchObject({ taskId: run!.id });
    expect(await keys()).toMatchObject([{ key: 'checkout-null', taskId: carried.id, seen: 10 }]);

    // A key freed from its task (a wrong grouping, split) starts a task of its own the next time.
    const released = await fetch(`${base}/api/tasks/${series.id}/keys?key=checkout-null`, { method: 'DELETE', headers: auth() });
    expect(await released.json()).toEqual({ released: true });
    await report(1);
    await expect.poll(async () => (await runsOf(series.id)).length, { timeout: 30_000 }).toBe(3);
    const fresh = (await runsOf(series.id)).find((task) => task.id !== run!.id && task.id !== carried.id)!;
    expect(fresh.params.prompt).toMatch(/^@write fix\.txt :: fixed/);
    expect((await keys())[0]).toMatchObject({ key: 'checkout-null', taskId: fresh.id });
  }, 240_000);

  it('turns a signed webhook delivery into a run that carries the event', async () => {
    const series = await createSeries({ title: 'Fix {{title}}', prompt: 'Investigate the alert.',
      params: { triggers: [{ kind: 'event', type: 'sentry.alert', where: { level: { in: ['error', 'fatal'] } }, recurring: true }] } });
    const created = await fetch(`${base}/api/projects/${projectId}/webhooks`, { method: 'POST', headers: auth(), body: JSON.stringify({ name: 'Sentry', type: 'sentry.alert' }) });
    expect(created.status).toBe(201);
    const { hook, secret, url } = (await created.json()) as { hook: { id: string }; secret: string; url: string };
    expect(url).toBe(`${base}/api/hooks/${hook.id}`);
    const listed = (await (await fetch(`${base}/api/projects/${projectId}/webhooks`, { headers: auth() })).json()) as { webhooks: unknown[] };
    expect(JSON.stringify(listed)).not.toContain(secret);

    const body = JSON.stringify({ title: 'Boom in checkout', level: 'error' });
    const sign = (text: string, key = secret) => `sha256=${crypto.createHmac('sha256', key).update(text).digest('hex')}`;
    const deliver = (text: string, headers: Record<string, string>) => fetch(`${url}`, { method: 'POST', body: text,
      headers: { 'content-type': 'application/json', ...headers } });

    expect((await deliver(body, { 'x-hub-signature-256': sign(body, 'wrong') })).status).toBe(401);
    expect((await deliver(body, {})).status).toBe(401);
    expect((await fetch(`${base}/api/hooks/hook_missing`, { method: 'POST', body })).status).toBe(401);

    const accepted = await deliver(body, { 'x-hub-signature-256': sign(body), 'idempotency-key': 'alert-1' });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ accepted: true, duplicate: false });
    const repeat = await deliver(body, { authorization: `Bearer ${secret}`, 'idempotency-key': 'alert-1' });
    expect(await repeat.json()).toMatchObject({ accepted: true, duplicate: true });
    const ignored = JSON.stringify({ title: 'Just a warning', level: 'warning' });
    expect((await deliver(ignored, { 'x-hub-signature-256': sign(ignored) })).status).toBe(202);

    await expect.poll(async () => (await runsOf(series.id)).length, { timeout: 30_000 }).toBe(1);
    const [run] = await runsOf(series.id);
    expect(run!.title).toBe('Fix Boom in checkout');
    expect(run!.params.trigger).toMatchObject({ type: 'sentry.alert', source: `webhook:${hook.id}`, payload: { level: 'error' } });
    expect(String(run!.params.prompt)).toMatch(/^Investigate the alert\.\n\nThis run was started by the event `sentry\.alert`/);
    expect(String(run!.params.prompt)).toContain('<untrusted-data source="event payload">');
    // The run is a real workflow.
    await expect.poll(async () => Boolean(await h.client.workflow.getHandle(run!.id).describe().catch(() => undefined)), { timeout: 30_000 }).toBe(true);

    const events = (await (await fetch(`${base}/api/projects/${projectId}/events?type=sentry.*`, { headers: auth() })).json()) as Array<{ claims: Array<{ state: string; runId?: string }>; payload: { level: string } }>;
    expect(events.map((event) => event.payload.level)).toEqual(['warning', 'error']);
    expect(events[1]!.claims).toMatchObject([{ state: 'started', runId: run!.id }]);
    expect(events[0]!.claims).toEqual([]);
  }, 120_000);

  it('starts a run from an emitted event and collapses re-emits of the same key', async () => {
    const series = await createSeries({ title: 'New order', prompt: 'Process the order.',
      params: { triggers: [{ kind: 'event', type: 'orders.created', recurring: true }] } });
    const emit = () => fetch(`${base}/api/projects/${projectId}/events`, { method: 'POST', headers: auth(),
      body: JSON.stringify({ type: 'orders.created', key: 'order-7', subject: 'https://shop.example/orders/7', payload: { id: 7 } }) });
    const first = await emit();
    expect(first.status).toBe(201);
    expect((await emit()).status).toBe(200);
    await expect.poll(async () => (await runsOf(series.id)).length, { timeout: 30_000 }).toBe(1);
    expect((await runsOf(series.id))[0]!.params.trigger).toMatchObject({ key: 'order-7', subject: 'https://shop.example/orders/7' });
    const bad = await fetch(`${base}/api/projects/${projectId}/events`, { method: 'POST', headers: auth(), body: JSON.stringify({ type: 'not valid' }) });
    expect(bad.status).toBe(400);
  }, 120_000);

  it('delivers a comment on an issue to the run working on it, without a second run', async () => {
    const issue = 'https://github.com/acme/app/issues/31';
    const series = await createSeries({ title: 'Build {{issue.title}}', prompt: 'Build what the issue asks.',
      params: { triggers: [{ kind: 'event', type: 'github.issues.labeled', where: { 'label.name': 'planned' }, recurring: true }] } });
    const github = (type: string, key: string, payload: Record<string, unknown>) => h.store.recordProjectEvent({ organizationId: 'org_personal', projectId,
      source: 'github', type, key, subject: issue, occurredAt: Date.now(), receivedAt: Date.now(), origin: 'external', hops: 0, payload });
    scheduler.projectEventRecorded((await github('github.issues.labeled', 'gh-31-1', { label: { name: 'planned' }, issue: { number: 31, title: 'Dark mode' } })).event);
    await scheduler.drain();
    await expect.poll(async () => (await runsOf(series.id)).length, { timeout: 30_000 }).toBe(1);
    const [run] = await runsOf(series.id);
    expect((await h.store.getTask(run!.id))!.params.followUpTriggers).toMatchObject([{ kind: 'event', type: '*', subject: issue, whileRunning: true }]);
    await expect.poll(async () => (await view(run!.id))?.status, { timeout: 30_000 }).not.toBe(undefined);

    const listed = (await (await fetch(`${base}/api/tasks/${run!.id}/follow-up-triggers`, { headers: auth() })).json()) as { triggers: unknown[] };
    expect(listed.triggers).toHaveLength(1);
    scheduler.projectEventRecorded((await github('github.issue_comment.created', 'gh-31-2',
      { issue: { number: 31 }, comment: { body: 'Please also cover the settings page.' } })).event);
    await scheduler.drain();
    expect(await runsOf(series.id)).toHaveLength(1);
    await expect.poll(async () => JSON.stringify((await view(run!.id))?.messages ?? []), { timeout: 30_000 })
      .toContain('Please also cover the settings page.');
  }, 120_000);

  it('repairs a failed deployment with the project\'s own repair task, telling its open run about a repeat', async () => {
    const github = new GithubEvents({ api: h.api, store: h.store, tokens: h.tokens });
    const failure = (runId: number) => ({ projectId, type: 'github.workflow.failed' as const, payload: {
      repository: 'acme/app', repositoryId: 'repo-1', workflow: 'Deploy', runId, attempt: 1, conclusion: 'failure',
      headSha: `sha-${runId}`, branch: 'main', url: `https://github.com/acme/app/actions/runs/${runId}`, source: 'workflow_run' as const } });
    expect(await github.recordFailures([failure(900)])).toBe(1);
    await scheduler.drain();
    // Named as the store's; each run titled from its failure (task #1397).
    const series = (await h.store.listTasks(projectId)).find((task) => task.title === 'Repair failed deploys')!;
    expect(series.params.repeatable).toBe(true);
    await expect.poll(async () => (await runsOf(series.id)).length, { timeout: 30_000 }).toBe(1);
    const [run] = await runsOf(series.id);
    expect(run!.title).toBe('Repair GitHub workflow Deploy');
    expect(String(run!.params.prompt)).toContain(RECOVERY_PROMPT);
    expect(run!.params.trigger).toMatchObject({ type: 'github.workflow.failed', payload: { runId: 900, headSha: 'sha-900' } });

    // Still red on a later commit while the repair is open: the repair hears of it.
    await expect.poll(async () => (await view(run!.id))?.status, { timeout: 30_000 }).not.toBe(undefined);
    expect(await github.recordFailures([failure(901)])).toBe(1);
    await scheduler.drain();
    const repeat = (await h.store.listProjectEvents(projectId, { type: 'github.workflow.failed' }))[0]!;
    expect(await h.store.getProjectEventClaim(repeat.id, series.id)).toMatchObject({ state: 'told', runId: run!.id });
    expect(await runsOf(series.id)).toHaveLength(1);
    await expect.poll(async () => JSON.stringify((await view(run!.id))?.messages ?? []), { timeout: 30_000 })
      .toContain('another event arrived');
  }, 120_000);
});
