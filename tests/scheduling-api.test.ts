import { describe, expect, it } from 'vitest';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { modelKey, observedKey, orderKey, queueKey, runNowKey } from '../src/scheduling/state.js';
import { ArrivalForecast } from '../src/scheduling/forecast.js';
import { PRIOR, fitModel } from '../src/scheduling/model.js';
import { planGrants, type PlanInput } from '../src/scheduling/planner.js';
import { meterKey } from '../src/domain/long-running.js';
import { readFileSync } from 'node:fs';

/**
 * Agent work in quota order, and the orders people (or agents) set by dragging
 * (wiki features/quota-scheduling): the API behind the Queues page.
 */
async function setup(caps = ['task:*', 'queue:*']) {
  const store = (await Store.create(':memory:'));
  (await store.claimPersonalOrganization('owner'));
  const project = (await store.createProject('Scheduling'));
  const tokens = new TokenAuthority(store);
  const token = (await tokens.mintPrincipal('user:owner', caps, project.id, 60_000, project.organizationId)).token;
  const signals: string[] = [];
  let live: any = { queue: [], granted: [], holds: [] };
  const client = { workflow: { getHandle: () => ({
    query: async () => live,
    signal: async (name: string) => { signals.push(name); },
  }) } } as any;
  const task = async (title: string, extra: Record<string, unknown> = {}) => store.createTask({ projectId: project.id, title,
    workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: title } as any, ...extra });
  return { store, project, token, signals, task, setLive: (v: any) => { live = v; },
    api: new KarmaxApi({ store, tokens, client, taskQueue: 'test' }) };
}

describe('scheduling queue API', () => {
  it('lists running and waiting work in the planned order, with why and until when, sub-tasks under their task', async () => {
    const { store, project, token, task, setLive, api } = await setup();
    const a = await task('Alpha'), b = await task('Beta');
    const sub = await task('Beta part', { parentTaskId: b.id });
    const org = project.organizationId ?? 'org_personal';
    setLive({ queue: [{ taskId: a.id, turnId: '1' }, { taskId: sub.id, turnId: '2' }],
      granted: [{ taskId: b.id, turnId: '0', accountId: 'login:x', grantedAt: 5 }],
      holds: [{ taskId: a.id, turnId: '1', status: 'held', until: 1000, untilReset: true }] });
    await store.kvSet(queueKey(org), JSON.stringify({ at: 1, running: [], prices: {}, waiting: [
      { taskId: sub.id, turnId: '2', root: b.id, status: 'next', priority: 'medium' },
      { taskId: a.id, turnId: '1', root: a.id, status: 'held', until: 900, priority: 'medium' }] }));
    const view = await api.schedulingQueue(token);
    expect(view.running).toEqual([expect.objectContaining({ taskId: b.id, root: b.id, accountId: 'login:x', since: 5 })]);
    expect(view.waiting.map((w) => [w.taskId, w.root, w.status, w.until])).toEqual([[sub.id, b.id, 'next', undefined], [a.id, a.id, 'held', 1000]]);
    expect(view.waiting[0]).toMatchObject({ rootTitle: 'Beta', title: 'Beta part' });
    // Held until a login out of quota resets (#1378): the row says so.
    expect(view.waiting[1]).toMatchObject({ untilReset: true });
    expect(view.waiting[0]).not.toHaveProperty('untilReset');
    (await store.close());
  });

  it('records a placement between two tasks, refuses one that mixes a task with sub-tasks, and replans', async () => {
    const { store, project, token, task, signals, api } = await setup();
    const a = await task('A'), b = await task('B'), c = await task('C');
    const sub = await task('A part', { parentTaskId: a.id }), sub2 = await task('A part 2', { parentTaskId: a.id });
    await api.placeInQueue(token, { taskId: c.id, above: a.id, below: b.id });
    const org = project.organizationId ?? 'org_personal';
    expect(JSON.parse((await store.kvGet(orderKey(org)))!)).toEqual([
      expect.objectContaining({ above: a.id, below: c.id, moved: 'below' }),
      expect.objectContaining({ above: c.id, below: b.id, moved: 'above' })]);
    expect(signals).toContain('replanAccounts');
    await expect(api.placeInQueue(token, { taskId: c.id, above: sub.id })).rejects.toThrow(/among other tasks/);
    await expect(api.placeInQueue(token, { taskId: sub.id, above: b.id })).rejects.toThrow(/its own task/);
    await api.placeInQueue(token, { taskId: sub2.id, below: sub.id });
    // Back to automatic order, and a new priority clears a task's placements too.
    await api.clearQueuePlacement(token, sub2.id);
    await api.setTaskPriority(token, c.id, 3);
    expect(await store.kvGet(orderKey(org))).toBeUndefined();
    (await store.close());
  });

  it('forecasts from the priority a task arrived with, not one it was bumped to after waiting', async () => {
    const { store, project, token, task, api } = await setup();
    const org = project.organizationId ?? 'org_personal';
    const filed = await task('Filed urgent');
    await api.setTaskPriority(token, filed.id, 4);
    const bumped = await task('Bumped later');
    // Filed 20 minutes ago, bumped now.
    await (store as any).db.prepare('UPDATE tasks SET createdAt=? WHERE id=?').run(Date.now() - 20 * 60_000, bumped.id);
    await api.setTaskPriority(token, bumped.id, 4);
    const model = await fitModel(store as any, org, Date.now());
    const { ArrivalForecast: F } = await import('../src/scheduling/forecast.js');
    const f = F.from(model.forecast), now = Date.now() / 60_000;
    const day = (p: 'medium' | 'urgent') => f.expected(p, now, now + 24 * 60);
    // One urgent arrival (set as it was filed) and one medium (bumped after 20 minutes).
    expect(day('urgent')).toBeGreaterThan(0);
    expect(day('medium') / day('urgent')).toBeGreaterThan(0.8);
    expect(day('medium') / day('urgent')).toBeLessThan(1.25);
    (await store.close());
  });

  // #1378: a task's wait shows the coordinator's answer whole, the login it waits for included, never a stale one.
  it('reads a held turn\'s wait live: until a login resets, or held for better work', async () => {
    const { store, setLive, api } = await setup();
    const view = { waitingFor: { kind: 'account' as const, provider: 'claude', reason: 'held' as const, until: 3, untilReset: true } };
    setLive({ waiting: true, reason: 'held', detail: 'Held until a login resets', heldUntil: 5, untilReset: true });
    expect((await api.withLiveAccountWait('t', view)).waitingFor).toEqual({ kind: 'account', provider: 'claude', reason: 'held',
      detail: 'Held until a login resets', until: 5, untilReset: true });
    setLive({ waiting: true, reason: 'held', detail: 'Held for higher-priority work', heldUntil: 9 });
    expect((await api.withLiveAccountWait('t', view)).waitingFor).toEqual({ kind: 'account', provider: 'claude', reason: 'held',
      detail: 'Held for higher-priority work', until: 9 });
    (await store.close());
  });

  it('refuses a caller without queue write access', async () => {
    const { store, token, task, api } = await setup(['task:read', 'queue:read']);
    const a = await task('A'), b = await task('B');
    await expect(api.placeInQueue(token, { taskId: a.id, below: b.id })).rejects.toThrow();
    (await store.close());
  });
});

describe('planner', () => {
  it('plans an organization\'s queued turns on its logins and saves the plan for the Queues page', async () => {
    const { store, project, task } = await setup();
    const urgent = await task('Urgent', { params: { prompt: 'u', priority: 4 } });
    const low = await task('Low', { params: { prompt: 'l', priority: 1 } });
    const org = project.organizationId ?? 'org_personal';
    const plan = await planGrants(store, {
      accounts: [{ id: 'login:a', provider: 'claude', kind: 'login', status: 'available', inUse: 9, maxConcurrent: 10 }],
      queue: [{ taskId: low.id, turnId: 'l', provider: 'claude', allowed: ['login:a'] },
        { taskId: urgent.id, turnId: 'u', provider: 'claude', allowed: ['login:a'] }],
      granted: [],
    }, Date.UTC(2030, 0, 1, 12));
    // One slot: it goes to the urgent task; the low one waits for the next slot.
    expect(plan.grants).toEqual([{ taskId: urgent.id, turnId: 'u', accountId: 'login:a' }]);
    expect(plan.holds).toEqual([{ taskId: low.id, turnId: 'l', status: 'next' }]);
    expect(plan.recheckMs).toBeGreaterThanOrEqual(60_000);
    const saved = JSON.parse((await store.kvGet(queueKey(org)))!);
    expect(saved.waiting.map((w: any) => [w.taskId, w.status, w.priority])).toEqual([[urgent.id, 'admit', 'urgent'], [low.id, 'next', 'low']]);
    (await store.close());
  });

  it('keeps a task on the login its agent\'s session is on (the session meter), not the login its policy lists first', async () => {
    const { store, task } = await setup();
    const ceo = await task('CEO');
    const accounts: PlanInput['accounts'] = [{ id: 'login:a', provider: 'claude', kind: 'login', status: 'available', inUse: 0, maxConcurrent: 10 },
      { id: 'login:b', provider: 'claude', kind: 'login', status: 'available', inUse: 0, maxConcurrent: 10 }];
    const input: PlanInput = { accounts, queue: [{ taskId: ceo.id, turnId: 't', provider: 'claude', allowed: ['login:a', 'login:b'] }], granted: [] };
    const now = Date.UTC(2030, 0, 1, 12);
    const first = (await planGrants(store, input, now)).grants[0]!.accountId;
    const other = first === 'login:a' ? 'login:b' : 'login:a';
    await store.kvSet(meterKey(ceo.id, 'do'), JSON.stringify({ session: 's1', login: other, turnStartedAt: 1, endedAt: 2, startedAt: 1, turns: 1, number: 1 }));
    expect((await planGrants(store, input, now)).grants).toEqual([{ taskId: ceo.id, turnId: 't', accountId: other }]);
    // That login is busy: the turn goes where it can run (its session is carried there).
    const busy = { ...input, accounts: accounts.map((a) => a.id === other ? { ...a, inUse: 10 } : a) };
    expect((await planGrants(store, busy, now)).grants).toEqual([{ taskId: ceo.id, turnId: 't', accountId: first }]);
    (await store.close());
  });

  // #1378: a held turn whose soonest start is a full login's reset says so, and is planned again then.
  it('holds a turn until a full login resets when that comes first, plans again at the reset, and starts it then', async () => {
    const { store, project, task } = await setup();
    const org = project.organizationId ?? 'org_personal';
    const min = 60_000, reset = Date.UTC(2030, 0, 7, 10, 5), now = reset - 5 * min;
    const hog = await task('Big low tree', { params: { prompt: 'h', priority: 1 } });
    await store.kvSet(`scheduling:tree:${hog.id}`, JSON.stringify({ organizationId: org, spent: 100, burn: 0.4 }));
    // a: 5-hour window full until `reset`; b: 98% of its window used, resets hours later.
    const probe = (session: number, sessionReset: number, weekReset: number) => JSON.stringify({ ok: true, at: now,
      session: { pct: session, resetAt: sessionReset }, week: { pct: 11, resetAt: weekReset } });
    await store.kvSet('usage:login:a', probe(100, reset, reset + 5 * 1440 * min));
    await store.kvSet('usage:login:b', probe(98, reset + 205 * min, reset + 6 * 1440 * min));
    // High-priority work arrives each day in the hour before the reset.
    const daily = new ArrivalForecast();
    for (let day = 21; day >= 1; day--) for (let i = 0; i < 3; i++) daily.observe((reset - 65 * min) / min - day * 1440 + 10 * i, 'high');
    daily.advanceTo(now / min);
    const plan = async (at: number) => {
      await store.kvSet(modelKey(org), JSON.stringify({ fittedAt: at, forecast: daily.toJSON(), size: PRIOR.size, burn: 0.4, lanes: 1, trees: 0 }));
      return planGrants(store, { accounts: ['login:a', 'login:b'].map((id) => ({ id, provider: 'claude', kind: 'login' as const, status: 'available', inUse: 0, maxConcurrent: 10 })),
        queue: [{ taskId: hog.id, turnId: 't', provider: 'claude', allowed: ['login:a', 'login:b'] }], granted: [] }, at);
    };
    const held = await plan(now);
    expect(held.grants).toEqual([]);
    expect(held.holds).toEqual([{ taskId: hog.id, turnId: 't', status: 'held', until: reset, untilReset: true }]);
    expect(JSON.parse((await store.kvGet(queueKey(org)))!).waiting[0]).toMatchObject({ status: 'held', until: reset, untilReset: true });
    // Planned again at the reset, not up to ten minutes after it …
    expect(held.recheckMs).toBe(5 * min);
    // … when it starts.
    expect((await plan(reset + min)).grants).toEqual([{ taskId: hog.id, turnId: 't', accountId: expect.stringMatching(/^login:[ab]$/) }]);
    (await store.close());
  });

  // tavya.io 2026-12-10 01:12 (#1378), replayed from production's kv: redwood's
  // 5-hour window full until 02:10 (its week nearly unused), claude-manyu-old
  // weekly-only (13% used, resets Dec 14). #1357 (high, $41 spent, rank 0.29) and
  // #1354 (medium, $13, rank 0.18) both read "Held for higher-priority work until"
  // Dec 12–14; redwood took #1357 at 02:10.
  describe('production, 2026-12-10 01:12', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/scheduling-2026-12-10.json', import.meta.url), 'utf8'));
    const redwood = 'login:claude:redwood', weekly = 'login:claude:claude-manyu-old';
    const resetAt: number = fixture.kv[`quota:observed:${redwood}`].session.resetsAt;
    const replay = async (num: '#1357' | '#1354') => {
      const { store, project, task } = await setup();
      const org = project.organizationId ?? 'org_personal';
      const tree = fixture.trees[num];
      const turn = await task(num, { params: { prompt: num, priority: tree.priority } });
      await store.kvSet(`scheduling:tree:${turn.id}`, JSON.stringify({ ...tree.ledger, organizationId: org }));
      for (const [k, v] of Object.entries(fixture.kv)) if (!k.startsWith('scheduling:model:')) await store.kvSet(k, JSON.stringify(v));
      const input: PlanInput = { accounts: [redwood, weekly].map((id) => ({ id, provider: 'claude', kind: 'login' as const, status: 'available', inUse: 0, maxConcurrent: 10 })),
        queue: [{ taskId: turn.id, turnId: 't', provider: 'claude', allowed: [redwood, weekly] }], granted: [] };
      const plan = async (at: number) => {
        await store.kvSet(modelKey(org), JSON.stringify({ ...fixture.kv['scheduling:model:org_personal'], fittedAt: at }));
        return planGrants(store, input, at);
      };
      return { store, org, turn, plan };
    };

    it('says the high-priority turn waits for redwood\'s reset, and starts it then', async () => {
      const { store, org, turn, plan } = await replay('#1357');
      const held = await plan(fixture.at);
      expect(held.grants).toEqual([]);
      expect(held.holds).toEqual([{ taskId: turn.id, turnId: 't', status: 'held', until: resetAt, untilReset: true }]);
      expect(JSON.parse((await store.kvGet(queueKey(org)))!).waiting[0]).toMatchObject({ status: 'held', until: resetAt, untilReset: true });
      // Once redwood is back, its week counts in the supply again and the turn starts (either login: they are priced alike then).
      expect((await plan(resetAt + 60_000)).grants).toEqual([{ taskId: turn.id, turnId: 't', accountId: expect.stringMatching(/redwood|manyu-old/) }]);
      (await store.close());
    });

    it('does not promise the medium one redwood\'s reset: the week there would still keep it for better work', async () => {
      const { store, turn, plan } = await replay('#1354');
      const held = await plan(fixture.at);
      expect(held.grants).toEqual([]);
      expect(held.holds).toEqual([{ taskId: turn.id, turnId: 't', status: 'held', until: expect.any(Number) }]);
      expect(held.holds[0]!.until!).toBeGreaterThan(resetAt);
      (await store.close());
    });
  });

  it('runs a held task when someone says to run it now, shows that, and forgets it once the task is done', async () => {
    const { store, project, token, task, signals, setLive, api } = await setup();
    const low = await task('Low', { params: { prompt: 'l', priority: 1 } });
    const org = project.organizationId ?? 'org_personal';
    const now = Date.UTC(2030, 0, 1, 12);
    // A busy organization (urgent work every hour) and a login whose 5-hour window is nearly spent.
    const forecast = new ArrivalForecast();
    for (let h = 0; h < 14 * 24; h++) for (let k = 0; k < 3; k++) forecast.observe(now / 60_000 - (14 * 24 - h) * 60 + k, 'urgent');
    forecast.advanceTo(now / 60_000);
    await store.kvSet(modelKey(org), JSON.stringify({ fittedAt: now, forecast: forecast.toJSON(), size: PRIOR.size, burn: PRIOR.burn, lanes: 1, trees: 0 }));
    await store.kvSet(observedKey('login:a'), JSON.stringify({ session: { utilization: 0.9, resetsAt: now + 4 * 3_600_000, at: now, spentAt: 0 },
      week: { utilization: 0.2, resetsAt: now + 5 * 86_400_000, at: now, spentAt: 0 } }));
    const input: PlanInput = { accounts: [{ id: 'login:a', provider: 'claude', kind: 'login', status: 'available', inUse: 0, maxConcurrent: 10 }],
      queue: [{ taskId: low.id, turnId: 'l', provider: 'claude', allowed: ['login:a'] }], granted: [] };
    const held = await planGrants(store, input, now);
    expect(held.grants).toEqual([]);
    expect(held.holds).toEqual([expect.objectContaining({ taskId: low.id, status: 'held' })]);

    await api.runNow(token, low.id);
    expect(signals).toContain('replanAccounts');
    const run = await planGrants(store, input, now);
    expect(run.grants).toEqual([{ taskId: low.id, turnId: 'l', accountId: 'login:a' }]);
    expect(JSON.parse((await store.kvGet(queueKey(org)))!).waiting[0]).toMatchObject({ taskId: low.id, runNow: true });
    setLive({ queue: [{ taskId: low.id, turnId: 'l' }], granted: [], holds: [] });
    expect((await api.schedulingQueue(token)).waiting[0]).toMatchObject({ taskId: low.id, runNow: true });

    // Undone, it is held again; done, its mark (and any drag placement on it) lapses.
    await api.cancelRunNow(token, low.id);
    expect((await planGrants(store, input, now)).grants).toEqual([]);
    await api.runNow(token, low.id);
    const other = await task('Other');
    await api.placeInQueue(token, { taskId: other.id, above: low.id });
    await store.appendEvent({ taskId: low.id, type: 'view.updated', ts: now, payload: { status: 'done' } } as any);
    await planGrants(store, { ...input, queue: [{ taskId: other.id, turnId: 'o', provider: 'claude', allowed: ['login:a'] }] }, now);
    expect(await store.kvGet(runNowKey(org))).toBeUndefined();
    expect(await store.kvGet(orderKey(org))).toBeUndefined();
    (await store.close());
  });

  it('asks a long-running low-priority turn to pause when far more important work is blocked on its login', async () => {
    const { store, task } = await setup();
    const hog = await task('Hog', { params: { prompt: 'h', priority: 1 } });
    const urgent = await task('Urgent', { params: { prompt: 'u', priority: 4 } });
    const now = Date.UTC(2030, 0, 1, 12);
    const plan = await planGrants(store, {
      accounts: [{ id: 'login:a', provider: 'claude', kind: 'login', status: 'available', inUse: 1, maxConcurrent: 1 }],
      queue: [{ taskId: urgent.id, turnId: 'u', provider: 'claude', allowed: ['login:a'] }],
      granted: [{ taskId: hog.id, turnId: 'h', accountId: 'login:a', grantedAt: now - 30 * 60_000 }],
    }, now);
    expect(plan.grants).toEqual([]);
    expect(plan.yields).toEqual([{ taskId: hog.id, turnId: 'h' }]);
    // A turn that only just started keeps going.
    const fresh = await planGrants(store, {
      accounts: [{ id: 'login:a', provider: 'claude', kind: 'login', status: 'available', inUse: 1, maxConcurrent: 1 }],
      queue: [{ taskId: urgent.id, turnId: 'u', provider: 'claude', allowed: ['login:a'] }],
      granted: [{ taskId: hog.id, turnId: 'h', accountId: 'login:a', grantedAt: now - 60_000 }],
    }, now);
    expect(fresh.yields).toEqual([]);
    (await store.close());
  });
});
