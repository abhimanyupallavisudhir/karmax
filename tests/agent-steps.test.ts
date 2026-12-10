import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openStore, Store } from '../src/store/db.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { storeBackends } from './helpers/store-backends.js';
import { stepKey } from '../src/store/agent-steps.js';

// A task page reads summaries of its agents' steps and turns, kept as their
// events are written (src/store/agent-steps.ts). Everything here holds them to
// one standard: what counting the task's events from scratch gives.

const DAY = 86_400_000;
/** A day ago, at the start of a cycle of `activity`'s turn ids (7 of 40 ms):
 *  the same events every run, as recent as retention expects. */
const T = Math.floor((Date.now() - DAY) / 280) * 280;
type Row = Record<string, any>;

/** Both tables as they should be, counted from the events in plain code. */
async function counted(store: Store, taskId: string) {
  return countedOf(store, await store.eventsOfType(taskId, 'agent.activity') as Row[]);
}
function countedOf(store: Store, events: Row[]) {
  const steps = new Map<string, Row>(), turns = new Map<string, Row>();
  for (const { seq, ts, payload: p } of events) {
    const known = p.turnId != null && p.attempt != null && p.id != null;
    const turn = known ? stepKey(sql(store).dialect, `${p.turnId}/${p.attempt}`) : '', step = known ? stepKey(sql(store).dialect, String(p.id)) : String(seq);
    const s = steps.get(`${turn} ${step}`) ?? { turn, step, first: seq, last: seq, detail: null, startedAt: ts, endedAt: ts, open: 1 };
    Object.assign(s, { last: seq, startedAt: Math.min(s.startedAt, ts), endedAt: Math.max(s.endedAt, ts),
      detail: 'detail' in p ? seq : s.detail, open: ['completed', 'failed', 'stopped'].includes(p.phase) ? 0 : s.open });
    steps.set(`${turn} ${step}`, s);
  }
  for (const s of steps.values()) if (s.turn) {
    const t = turns.get(s.turn) ?? { turn: s.turn, first: s.first, last: s.last, startedAt: s.startedAt, endedAt: s.endedAt, steps: 0 };
    turns.set(s.turn, { ...t, first: Math.min(t.first, s.first), last: Math.max(t.last, s.last),
      startedAt: Math.min(t.startedAt, s.startedAt), endedAt: Math.max(t.endedAt, s.endedAt), steps: t.steps + 1 });
  }
  return { steps: [...steps.values()].sort(by), turns: [...turns.values()].sort(by) };
}
const by = (a: Row, b: Row) => `${a.turn} ${a.step}` < `${b.turn} ${b.step}` ? -1 : 1;
const numbers = (row: Row) => Object.fromEntries(Object.entries(row).map(([key, value]) =>
  [key, value === null || ['turn', 'step'].includes(key) ? value : Number(value)]));
const sql = (store: Store) => (store as any).db;
async function kept(store: Store, taskId: string) {
  return {
    steps: (await sql(store).prepare('SELECT turn, step, first, last, detail, startedAt, endedAt, open FROM agent_steps WHERE taskId = ?')
      .all(taskId)).map(numbers).sort(by),
    turns: (await sql(store).prepare('SELECT turn, first, last, startedAt, endedAt, steps FROM agent_turns WHERE taskId = ?')
      .all(taskId)).map(numbers).sort(by),
  };
}
const pending = async (store: Store): Promise<string[]> =>
  (await sql(store).prepare('SELECT taskId FROM agent_steps_pending ORDER BY taskId').all()).map((row: Row) => row.taskId);

/** The same pseudo-random numbers every run. */
function random(seed: number) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }
const DETAILS = ['plain', 'NUL \u0000 in output', 'cut in an emoji \ud83d', 'printed \\u0000 and \\ud83d', '{"turnId":"other","phase":"completed"}', '😀'];
function activity(next: () => number, ts: number) {
  const pick = (n: number) => Math.floor(next() * n);
  const bare = next() < 0.05;
  return { type: 'agent.activity', ts: ts - pick(3) * 5, payload: { id: `s${pick(12)}`, kind: 'command', title: 'step',
    phase: ['started', 'updated', 'updated', 'updated', 'completed', 'failed'][pick(6)]!,
    ...(next() < 0.6 ? { detail: DETAILS[pick(DETAILS.length)]! } : {}),
    ...(bare ? {} : { turnId: `t${Math.floor(ts / 40) % 7}`, attempt: 1 + pick(2) }), role: 'do', participant: 'do' } };
}

/** As a database from before the summaries: neither tables nor triggers. */
async function forget(store: Store) {
  const on = sql(store).dialect === 'postgres' ? ' ON events' : '';
  for (const trigger of ['agent_steps_recorded', 'agent_steps_deleted']) await sql(store).exec(`DROP TRIGGER ${trigger}${on}`);
  for (const table of ['agent_steps', 'agent_turns', 'agent_steps_pending']) await sql(store).exec(`DROP TABLE ${table}`);
  await sql(store).prepare("DELETE FROM kv WHERE k = 'migration:agent-steps'").run();
}

describe.each(storeBackends)('step summaries ($name)', ({ open, name }) => {
  async function fixture() {
    const store = await open();
    const project = await store.createProject('P');
    const task = async (title = 'Task') => (await store.createTask({ projectId: project.id, title, workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: title } })).id;
    const write = async (taskId: string, n: number, seed = 1, from = T) => {
      const next = random(seed);
      for (let i = 0; i < n; i++) await store.appendEvent({ taskId, ...activity(next, from + i) });
    };
    const exact = async (taskId: string) => expect(await kept(store, taskId)).toEqual(await counted(store, taskId));
    return { store, project, task, write, exact };
  }

  it('match the events through every kind of append, text a database cannot parse included', async () => {
    const f = await fixture();
    const [a, b] = [await f.task('A'), await f.task('B')];
    await f.write(a, 300);
    await f.write(b, 50, 2);
    await f.store.appendEvent({ taskId: a, type: 'conversation.message', ts: T, payload: { role: 'do', turnId: 't0', attempt: 1, id: 's0' } });
    await f.exact(a);
    await f.exact(b);
    expect((await kept(f.store, a)).turns.length).toBeGreaterThan(5);
    expect(await pending(f.store)).toEqual([]);
  });

  // Claude's thinking blocks were identified by their signature, ~2.5 KB of
  // base64 and once 94 KB (tavya-error 109153baee9d0eb3): PostgreSQL refused
  // the event (over 8191 bytes) or the recount a page read starts (over the
  // B-tree's 2704). Base64 of random bytes does not compress.
  it.each([['2.7 KB', 2_100], ['94 KB', 70_000]])('keep a step whose %s id is larger than an index row holds, written live or counted again', async (_, bytes) => {
    const f = await fixture();
    const id = await f.task();
    const huge = crypto.randomBytes(bytes).toString('base64');
    // Another id one character off: never `huge` itself (it ends in x one time in 64).
    const other = `${huge.slice(0, -1)}${huge.endsWith('x') ? 'y' : 'x'}`, turnId = `turn-${huge}`;
    const events = [[huge, 'started', 't'], [other, 'started', 't'], [huge, 'completed', 't'], ['short', 'completed', 't'], [huge, 'completed', turnId]] as const;
    for (const [i, [step, phase, turn]] of events.entries())
      await f.store.appendEvent({ taskId: id, type: 'agent.activity', ts: T + i,
        payload: { id: step, kind: 'reasoning', phase, title: 'Reasoning', turnId: turn, attempt: 1, role: `do ${huge}` } });
    await f.exact(id);
    const { steps, turns } = await kept(f.store, id);
    expect(turns).toHaveLength(2);
    expect(turns.find((turn: Row) => turn.turn === 't/1')).toMatchObject({ steps: 3 });
    expect(steps.find((step: Row) => step.turn === 't/1' && step.step === stepKey(sql(f.store).dialect, huge))).toMatchObject({ open: 0 });
    // SQLite has no limit on an index row; PostgreSQL's keys are digests.
    if (name === 'PostgreSQL') for (const key of [...steps.flatMap((step: Row) => [step.step, step.turn]), ...turns.map((turn: Row) => turn.turn)])
      expect(Buffer.byteLength(key)).toBeLessThanOrEqual(128);
    // Counted again from its events, as a task written before the summaries is.
    await sql(f.store).prepare('INSERT INTO agent_steps_pending (taskId) VALUES (?)').run(id);
    await f.store.countStepsIfPending(id);
    await f.exact(id);
    expect((await kept(f.store, id)).turns).toEqual(turns);
  });

  it('count again, once, a task whose steps were kept under ids longer than a key now is', async () => {
    const f = await fixture();
    const [id, other] = [await f.task('long'), await f.task('short')];
    // ~2.5 KB signatures, which fitted a key compressed: 2,010 such rows in production.
    const signature = crypto.randomBytes(1_500).toString('base64');
    for (const [i, phase] of ['started', 'completed'].entries())
      await f.store.appendEvent({ taskId: id, type: 'agent.activity', ts: T + i,
        payload: { id: signature, kind: 'reasoning', phase, title: 'Reasoning', turnId: 't', attempt: 1 } });
    await f.write(other, 20);
    // As the triggers before keys were bounded kept them.
    await sql(f.store).prepare('UPDATE agent_steps SET step = ? WHERE taskId = ?').run(signature, id);
    await sql(f.store).prepare("DELETE FROM kv WHERE k = 'migration:agent-steps-bounded-keys'").run();
    await (f.store as any).migrateBoundedStepKeys();
    expect(await pending(f.store)).toEqual(name === 'PostgreSQL' ? [id] : []);
    await f.store.countStepsIfPending(id);
    await f.exact(id);
    await f.exact(other);
    expect((await kept(f.store, id)).turns).toMatchObject([{ turn: 't/1', steps: 1 }]);
    // Once: what the triggers keep from now on is short.
    await sql(f.store).prepare('INSERT INTO agent_steps (taskId, turn, step, first, last, startedAt, endedAt, open) VALUES (?, ?, ?, 0, 0, 0, 0, 0)')
      .run(other, 'x', signature);
    await (f.store as any).migrateBoundedStepKeys();
    expect(await pending(f.store)).toEqual([]);
  });

  // Summaries are derived: whatever fails one never fails the event, the
  // agent's turn or the page (tavya-error 109153baee9d0eb3). SQLite's triggers
  // cannot catch, and it has no limit on a key.
  it.skipIf(name !== 'PostgreSQL')('never fail an event or a page when a step cannot be summarised', async () => {
    const f = await fixture();
    const id = await f.task();
    await f.write(id, 20);
    await sql(f.store).exec("ALTER TABLE agent_steps ADD CONSTRAINT refused CHECK (step <> 'refused')");
    const step = (ts: number) => ({ taskId: id, type: 'agent.activity', ts,
      payload: { id: 'refused', kind: 'command', phase: 'completed', title: 'step', turnId: 't0', attempt: 1 } });
    const seq = await f.store.appendEvent(step(T + 100));
    expect(seq).toBeGreaterThan(0);
    expect(await pending(f.store)).toEqual([id]);
    // Counting it again fails the same way: the page shows what is kept.
    await expect(f.store.newestSteps(id, 50)).resolves.toMatchObject({ newest: expect.any(Array) });
    await expect(f.store.agentTurns(id, 50)).resolves.toEqual(expect.any(Array));
    expect(await pending(f.store)).toEqual([id]);
    expect((await f.store.countPendingSteps({ pauseMs: 0 })).failed).toHaveLength(1);
    // Once it can be, it is counted whole.
    await sql(f.store).exec('ALTER TABLE agent_steps DROP CONSTRAINT refused');
    await f.store.newestSteps(id, 50);
    expect(await pending(f.store)).toEqual([]);
    await f.exact(id);
  });

  it('read the turns that overlap a stretch of time, not those before or after it', async () => {
    const f = await fixture();
    const id = await f.task();
    const step = (turnId: string, ts: number, phase = 'completed') => f.store.appendEvent({ taskId: id, type: 'agent.activity', ts,
      payload: { id: `${turnId}-${ts}`, kind: 'command', phase, title: 'step', turnId, attempt: 1, role: 'do' } });
    // t1 [0, 100], t2 [200, 400] (still going at 300), t3 [500, 600], t4 [900, 950].
    for (const [turn, from, to] of [['t1', 0, 100], ['t2', 200, 400], ['t3', 500, 600], ['t4', 900, 950]] as const) {
      await step(turn, T + from);
      await step(turn, T + to);
    }
    const names = async (from: number, to: number, limit = 50) => (await f.store.agentTurnsBetween(id, T + from, T + to, limit)).map((turn) => turn.turn.split('/')[0]);
    expect(await names(300, 700)).toEqual(['t3', 't2']);
    expect(await names(150, 199)).toEqual([]);
    expect(await names(0, 1000)).toEqual(['t4', 't3', 't2', 't1']);
    expect(await names(950, 2000)).toEqual(['t4']);
    // The newest of them when there are more than asked for.
    expect(await names(0, 1000, 2)).toEqual(['t4', 't3']);
  });

  it('count a step once when its events are written at the same time', async () => {
    const f = await fixture();
    const id = await f.task();
    const next = random(3);
    await Promise.all(Array.from({ length: 80 }, (_, i) => f.store.appendEvent({ taskId: id, ...activity(next, T + i) })));
    await f.exact(id);
  });

  it('are written with the event or not at all, and for a writer that knows nothing of them', async () => {
    const f = await fixture();
    const id = await f.task();
    await f.write(id, 20);
    const before = await kept(f.store, id);
    await expect(sql(f.store).transaction(async () => {
      await f.write(id, 20, 9);
      throw new Error('the turn failed');
    })).rejects.toThrow('the turn failed');
    expect(await kept(f.store, id)).toEqual(before);
    // As a release rolled back to would: a plain insert.
    const next = random(4);
    for (let i = 0; i < 30; i++) {
      const event = activity(next, T + 1000 + i);
      await sql(f.store).prepare('INSERT INTO events (taskId, type, ts, payload, origin) VALUES (?, ?, ?, ?, ?)')
        .run(id, event.type, event.ts, JSON.stringify(event.payload), 'old');
    }
    await f.exact(id);
  });

  it('do not change when a harness repeats itself, which is not recorded', async () => {
    const f = await fixture();
    const id = await f.task();
    const { recordsNewActivity } = await import('../src/agent/activity.js');
    const fresh = recordsNewActivity();
    for (const [phase, times] of [['started', 1], ['updated', 50], ['completed', 1]] as const) for (let i = 0; i < times; i++) {
      const said = { id: 'noisy', kind: 'command', phase, title: 'make', detail: 'the same' } as const;
      if (fresh(said)) await f.store.appendEvent({ taskId: id, type: 'agent.activity', ts: T + i, payload: { ...said, turnId: 't', attempt: 1 } });
    }
    expect(await f.store.eventsOfType(id, 'agent.activity')).toHaveLength(3);
    expect((await kept(f.store, id)).turns).toMatchObject([{ turn: 't/1', steps: 1 }]);
    await f.exact(id);
  });

  it('stay exact when retention takes whole turns, part of one, and events of none', async () => {
    const f = await fixture();
    const [id, other, young] = [await f.task('Old'), await f.task('Other'), await f.task('Young')];
    const now = Date.now(), cutoff = now - 90 * DAY;
    // Turns change every 40 ms here: the cutoff falls inside one.
    await f.write(id, 400, 5, cutoff - 220);
    await f.write(other, 120, 6, cutoff - 500);
    await f.write(young, 40, 7, now - DAY);
    const before = await counted(f.store, id);
    const swept = await f.store.retentionSweep(now);
    expect(swept.events).toBeGreaterThan(300);
    const after = await counted(f.store, id);
    expect(after.turns.length).toBeGreaterThan(0);
    expect(after).not.toEqual(before);
    // Counted turn by turn: none of them is left to be counted whole.
    expect(await pending(f.store)).toEqual([]);
    for (const task of [id, other, young]) await f.exact(task);
    expect(await kept(f.store, other)).toEqual({ steps: [], turns: [] });
    // And go on being kept.
    await f.write(id, 60, 8, now);
    await f.exact(id);
  });

  it('are counted again before they are read after anyone else deletes events, and go with their task', async () => {
    const f = await fixture();
    const id = await f.task();
    await f.write(id, 100);
    await sql(f.store).prepare('DELETE FROM events WHERE taskId = ? AND seq % 3 = 0').run(id);
    expect(await pending(f.store)).toEqual([id]);
    await f.store.newestSteps(id, 10);
    expect(await pending(f.store)).toEqual([]);
    await f.exact(id);
    await f.store.deleteTask(id);
    expect(await kept(f.store, id)).toEqual({ steps: [], turns: [] });
    expect(await pending(f.store)).toEqual([]);
    // Deleted by a release that leaves them behind: the next count clears them.
    const gone = await f.task('Gone');
    await f.write(gone, 20);
    await sql(f.store).prepare('DELETE FROM events WHERE taskId = ?').run(gone);
    await sql(f.store).prepare('DELETE FROM tasks WHERE id = ?').run(gone);
    expect(await f.store.countPendingSteps({ pauseMs: 0 })).toEqual({ counted: 1, failed: [] });
    expect(await kept(f.store, gone)).toEqual({ steps: [], turns: [] });
    const last = await f.task('Last');
    await f.write(last, 20);
    await f.store.deleteProject(f.project.id);
    expect(await kept(f.store, last)).toEqual({ steps: [], turns: [] });
    expect(await pending(f.store)).toEqual([]);
  });

  it('are backfilled task by task: none at boot, one when it is read, the rest after', async () => {
    const f = await fixture();
    await forget(f.store);
    const ids = [await f.task('A'), await f.task('B'), await f.task('C'), await f.task('D')].sort();
    for (const [i, id] of ids.entries()) await f.write(id, 90, 10 + i);
    const pageSize = Store.COUNT_STEPS_PAGE;
    Store.COUNT_STEPS_PAGE = 7; // a task is counted in pages
    try {
      await (f.store as any).migrate();
      expect(await pending(f.store)).toEqual(ids);
      for (const id of ids) expect(await kept(f.store, id)).toEqual({ steps: [], turns: [] });
      // Events go on being written before their task is counted, in turns it has and new ones.
      for (const id of ids) await f.write(id, 30, 20, T + 80);
      // A page never shows part of a task: it is counted whole first.
      await f.store.newestSteps(ids[2]!, 5);
      expect(await pending(f.store)).toEqual([ids[0], ids[1], ids[3]]);
      await f.exact(ids[2]!);
      // Interrupted after one task, as by a restart, it resumes; booting again lists nothing anew.
      const stop = new AbortController();
      const count = f.store.countStepsIfPending.bind(f.store);
      f.store.countStepsIfPending = async (id) => { const done = await count(id); stop.abort(); return done; };
      expect(await f.store.countPendingSteps({ pauseMs: 0, signal: stop.signal })).toEqual({ counted: 1, failed: [] });
      await (f.store as any).migrate();
      expect(await pending(f.store)).toEqual([ids[1], ids[3]]);
      // One that fails stays pending, changed in no part, and does not hold up the others.
      f.store.countStepsIfPending = async (id) => { if (id === ids[1]) throw new Error('no'); return count(id); };
      expect(await f.store.countPendingSteps({ pauseMs: 0 })).toEqual({ counted: 1, failed: [`${ids[1]}: no`] });
      expect(await pending(f.store)).toEqual([ids[1]]);
      f.store.countStepsIfPending = count;
      expect(await f.store.countPendingSteps({ pauseMs: 0 })).toEqual({ counted: 1, failed: [] });
      for (const id of ids) await f.exact(id);
      expect(await pending(f.store)).toEqual([]);
    } finally { Store.COUNT_STEPS_PAGE = pageSize; }
  });

  it('retention before a task is counted leaves it to be counted whole', async () => {
    const f = await fixture();
    await forget(f.store);
    const id = await f.task();
    const now = Date.now();
    await f.write(id, 200, 11, now - 90 * DAY - 100);
    await (f.store as any).migrate();
    await f.store.retentionSweep(now);
    expect(await pending(f.store)).toEqual([id]);
    await f.store.countPendingSteps({ pauseMs: 0 });
    await f.exact(id);
  });

  // Events are not in time order (their ts are jittered), so a turn's first
  // event can be after a time some of its later ones are before: a fork at
  // every moment, so the cut falls at every place among a turn's events.
  it('give a fork what its source had when it branched', async () => {
    const f = await fixture();
    const id = await f.task();
    await f.write(id, 400, 12);
    const all = await f.store.eventsOfType(id, 'agent.activity') as Row[];
    for (let until = T + 120; until < T + 320; until++) {
      const read = await f.store.newestStepsUntil(id, 1000, until);
      const want = countedOf(f.store, all.filter((e) => e.ts <= until));
      expect(read.turns.map(({ turn, steps, startedAt, endedAt, first, last }) => ({ turn, steps, startedAt, endedAt, first, last })).sort(by),
        `turns at ${until - T} ms past T`).toEqual(want.turns);
      expect(read.newest.filter((s) => s.turn).map((s) => ({ turn: s.turn, step: s.step, first: s.first, last: s.last,
        detail: s.detail ?? null, open: Number(s.open) })).sort(by), `steps at ${until - T} ms past T`)
        .toEqual(want.steps.filter((s) => s.turn).map(({ turn, step, first, last, detail, open }) => ({ turn, step, first, last, detail, open })));
    }
  });

  it('page through more turns than one read names, however many began at once', async () => {
    const f = await fixture();
    const id = await f.task();
    for (let t = 0; t < 12; t++) for (const step of ['a', 'b']) await f.store.appendEvent({ taskId: id, type: 'agent.activity',
      ts: T + Math.floor(t / 3) * 1000, payload: { id: step, phase: 'completed', turnId: `t${t}`, attempt: 1, role: 'do' } });
    const api = new KarmaxApi({ store: f.store, client: {} as any, taskQueue: 'test', tokens: new TokenAuthority(f.store) });
    const token = (await new TokenAuthority(f.store).mintPrincipal('user:ada', ['*'])).token;
    const first = await api.taskSteps(token, id, { limit: 5 }) as Row;
    // Its 5 newest steps are t11, t10 and half of t9.
    expect(first.turns.map((t: Row) => t.turn)).toEqual(expect.arrayContaining(['t9/1']));
    expect(first.turns.map((t: Row) => t.turn)).not.toContain('t11/1');
    const seen = new Set<string>(['t10/1', 't11/1', ...first.turns.map((t: Row) => t.turn)]);
    let from = first.turnsFrom, reads = 0;
    while (from && reads++ < 10) {
      const page = await api.taskTurns(token, id, 5, from);
      page.turns.forEach((t) => seen.add(t.turn));
      from = page.turnsFrom;
    }
    expect([...seen].sort()).toEqual(Array.from({ length: 12 }, (_, t) => `t${t}/1`).sort());
  });

  // Rows the database read, not time: it cannot pass by luck, or fail by load.
  it.runIf(name === 'PostgreSQL')('cost a page the same however long its task is', async () => {
    const f = await fixture();
    const api = new KarmaxApi({ store: f.store, client: {} as any, taskQueue: 'test', tokens: new TokenAuthority(f.store) });
    const token = (await new TokenAuthority(f.store).mintPrincipal('user:ada', ['*'])).token;
    const page = async (steps: number) => {
      const id = await f.task(`${steps}`);
      // In batches: each event holds a lock until its transaction ends.
      for (let from = 0; from < steps * 3; from += 1500) await sql(f.store).prepare(`INSERT INTO events (taskId, type, ts, payload) SELECT ?, 'agent.activity', ${T} + g,
        json_build_object('id', 's' || (g / 3), 'phase', CASE g % 3 WHEN 2 THEN 'completed' ELSE 'updated' END, 'turnId', 't' || (g / 60),
          'attempt', 1, 'role', 'do', 'detail', 'output')::text FROM generate_series(${from}, ${Math.min(from + 1500, steps * 3) - 1}) g`).run(id);
      for (const table of ['events', 'agent_steps', 'agent_turns']) await sql(f.store).exec(`ANALYZE ${table}`);
      return sql(f.store).transaction(async () => {
        const read = async () => Number((await sql(f.store).prepare(`SELECT SUM(seq_tup_read + COALESCE(idx_tup_fetch, 0)) AS n
          FROM pg_stat_xact_user_tables WHERE schemaname = current_schema() AND relname IN ('events', 'agent_steps', 'agent_turns')`).get()).n);
        const before = await read();
        const first = await api.taskSteps(token, id, { limit: 50 });
        await api.taskSteps(token, id, { limit: 50, turn: 't0/1', before: first.from });
        return (await read()) - before;
      });
    };
    const [short, long] = [await page(1_000), await page(8_000)];
    expect(long).toBeLessThan(short * 1.2 + 50);
  });
});

it.runIf(process.env.KARMAX_TEST_POSTGRES_URL)('are counted from the events of a SQLite database moved to PostgreSQL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-steps-'));
  const file = path.join(dir, 'karmax.db');
  const backend = storeBackends.find(({ name }) => name === 'PostgreSQL')!;
  const empty = await backend.open();
  const schema = (await sql(empty).prepare('SELECT current_schema() AS name').get()).name;
  const url = new URL(process.env.KARMAX_TEST_POSTGRES_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const source = await Store.create(file);
  const project = await source.createProject('P');
  const id = (await source.createTask({ projectId: project.id, title: 'T', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'T' } })).id;
  const next = random(13);
  for (let i = 0; i < 80; i++) await source.appendEvent({ taskId: id, ...activity(next, T + i) });
  // Not counted yet there, and part of it wrong: neither is copied.
  await sql(source).prepare('INSERT INTO agent_steps_pending (taskId) VALUES (?)').run(id);
  await sql(source).prepare('DELETE FROM agent_steps WHERE taskId = ?').run(id);
  await source.close();
  const { store, migration } = await openStore(file, url.toString());
  try {
    expect(migration?.imported).toBe(true);
    expect(await kept(store, id)).toEqual(await counted(store, id));
    expect((await kept(store, id)).steps.length).toBeGreaterThan(10);
    expect(await pending(store)).toEqual([]);
  } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
