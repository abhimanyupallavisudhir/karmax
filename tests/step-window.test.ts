import { describe, expect, it } from 'vitest';
import type { AgentStep, StepTurn } from '../src/domain/agent-steps.js';
import { stepWindow } from '../src/platform/step-window.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import type { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';

// nonvf #2: a running turn of 69 steps had written 1,231 events (OpenCode
// writes one per output update), and a fresh page read the newest 300 events:
// the turn seemed to begin 11 minutes late. A page reads steps, not events,
// and is told of every turn it has not read all of.

const T = 1_796_024_868_000;

describe.each(storeBackends)('a task page reads steps ($name)', ({ open }) => {
  async function fixture() {
    const store: Store = await open();
    const project = await store.createProject('P');
    const task = await store.createTask({ projectId: project.id, title: 'Long', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'Long' } });
    const tokens = new TokenAuthority(store);
    const token = (await tokens.mintPrincipal('user:ada', ['*'])).token;
    const api = new KarmaxApi({ store, client: {} as any, taskQueue: 'test', tokens });
    const row = (ts: number, turnId: string, id: string, phase: string, extra: Record<string, unknown> = {}) =>
      store.appendEvent({ type: 'agent.activity', taskId: task.id, ts,
        payload: { id, kind: 'command', phase, title: id, role: 'do', participant: 'do', attempt: 1, turnId, ...extra } });
    return { store, task, api, token, row };
  }

  it('counts a step once however many updates it wrote, and keeps what they add up to', async () => {
    const f = await fixture();
    await f.row(T, 't1', 'turn', 'started', { kind: 'turn', title: 'Agent started working' });
    await f.store.appendEvent({ type: 'conversation.message', taskId: f.task.id, ts: T + 10, payload: { role: 'do', message: { id: 'u1' } } });
    for (let s = 1; s <= 5; s++) {
      await f.row(T + s * 60_000, 't1', `s${s}`, 'started', { detail: 'cwd' });
      for (let u = 0; u < 80; u++) await f.row(T + s * 60_000 + u * 100, 't1', `s${s}`, 'updated', { detail: `output ${u}` });
      await f.row(T + s * 60_000 + 9_000, 't1', `s${s}`, 'completed');
    }
    const page = await f.api.taskSteps(f.token, f.task.id, { limit: 300 });
    expect(page.turns).toEqual([]);
    expect(page.from).toBe(0);
    const s1 = page.events.filter((e) => e.payload.id === 's1');
    expect(s1.map((e) => e.payload.phase)).toEqual(['started', 'updated', 'completed']);
    // What folding every event would show: the latest detail, though the last event has none.
    expect(Object.assign({}, ...s1.map((e) => e.payload))).toMatchObject({ phase: 'completed', detail: 'output 79' });
    expect(page.events[0]).toMatchObject({ ts: T, payload: { id: 'turn' } });
    // A person's message is not crowded out by the steps after it.
    expect(page.events.some((e) => e.type === 'conversation.message')).toBe(true);
    expect(page.events.map((e) => e.seq)).toEqual(page.events.map((e) => e.seq).sort((a, b) => a - b));
  });

  it('says when a turn it read in part began, ended and how many steps it has, and reads the rest', async () => {
    const f = await fixture();
    await f.row(T - 600_000, 't0', 'turn', 'started', { kind: 'turn' });
    await f.row(T - 500_000, 't0', 'old', 'completed');
    await f.row(T - 400_000, 't0', 'turn', 'completed', { kind: 'turn' });
    await f.row(T, 't1', 'turn', 'started', { kind: 'turn' });
    for (let s = 1; s <= 25; s++) await f.row(T + s * 1000, 't1', `s${s}`, 'completed');
    const page = await f.api.taskSteps(f.token, f.task.id, { limit: 10 });
    const ids = (events: typeof page.events) => events.map((e) => e.payload.id);
    // The running turn's own first event comes however old it is.
    expect(ids(page.events)).toEqual(['turn', ...Array.from({ length: 10 }, (_, i) => `s${i + 16}`)]);
    expect(page.turns).toEqual([
      { turn: 't0/1', role: 'do', participant: 'do', first: 1, last: 3, startedAt: T - 600_000, endedAt: T - 400_000, steps: 2 },
      { turn: 't1/1', role: 'do', participant: 'do', first: 4, last: 29, startedAt: T, endedAt: T + 25_000, steps: 26 },
    ]);
    expect(page.turnsFrom).toBe(0);
    const second = await f.api.taskSteps(f.token, f.task.id, { limit: 10, turn: 't1/1', before: page.from });
    expect(ids(second.events)).toEqual(Array.from({ length: 10 }, (_, i) => `s${i + 6}`));
    const third = await f.api.taskSteps(f.token, f.task.id, { limit: 10, turn: 't1/1', before: second.from });
    expect(ids(third.events)).toEqual(['turn', 's1', 's2', 's3', 's4', 's5']);
    expect(third.from).toBe(0);
    const old = await f.api.taskSteps(f.token, f.task.id, { limit: 10, turn: 't0/1', before: page.from });
    expect(ids(old.events)).toEqual(['turn', 'old', 'turn']);
  });

  it('still shows events from before turns were recorded, without inventing a turn for them', async () => {
    const f = await fixture();
    for (let i = 0; i < 5; i++) await f.store.appendEvent({ type: 'agent.activity', taskId: f.task.id, ts: T + i,
      payload: { role: 'do', id: 'same', kind: 'command', phase: 'completed', title: `c${i}` } });
    const page = await f.api.taskSteps(f.token, f.task.id, { limit: 3 });
    expect(page.events.map((e) => e.payload.title)).toEqual(['c2', 'c3', 'c4']);
    expect(page.turns).toEqual([]);
  });
});

describe('step window', () => {
  const step = (n: number, turn: string): AgentStep => ({ turn, step: `s${n}`, first: n, last: n, startedAt: n, endedAt: n, open: false, role: 'do' });
  const turn = (id: string, first: number, last: number, steps: number): StepTurn => ({ turn: id, first, last, startedAt: first, endedAt: last, steps });

  it('names only the turns it does not give in full', () => {
    expect(stepWindow({ newest: [step(3, 'b/1'), step(2, 'a/1')], turns: [turn('a/1', 1, 2, 2), turn('b/1', 3, 3, 1)], limit: 1 }))
      .toEqual({ seqs: [3], from: 3, seq: 3, turns: [turn('a/1', 1, 2, 2)] });
  });

  it('misses nothing it has when steps were written between its reads', () => {
    // The turns were read before step 4, or after: neither lacks a step of those given.
    const newest = [step(4, 'a/1'), step(2, 'a/1')];
    expect(stepWindow({ newest, turns: [turn('a/1', 2, 2, 1)], limit: 5 }).turns).toEqual([]);
    // One begun after the steps were read arrives live.
    expect(stepWindow({ newest, turns: [turn('a/1', 2, 4, 2), turn('b/1', 5, 5, 1)], limit: 5 }).turns).toEqual([]);
  });
});

describe('what an agent turn records', () => {
  it('records a step update only when it says something new', async () => {
    const { recordsNewActivity } = await import('../src/agent/activity.js');
    const fresh = recordsNewActivity();
    const update = { id: 'c', kind: 'command', phase: 'updated', title: 'make', detail: 'out' } as const;
    expect(fresh({ ...update, phase: 'started' })).toBe(true);
    expect(fresh(update)).toBe(true);
    expect(fresh({ ...update })).toBe(false);
    expect(fresh({ ...update, detail: 'out 2' })).toBe(true);
    expect(fresh({ ...update, id: 'd', detail: 'out 2' })).toBe(true);
    // An end always counts, and a repeat of it too: it is not progress.
    expect(fresh({ ...update, phase: 'completed' })).toBe(true);
    expect(fresh({ ...update, phase: 'completed' })).toBe(true);
    expect(fresh(update)).toBe(true);
  });
});
