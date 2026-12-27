import { describe, expect, it, vi } from 'vitest';
import { defaultSettings, isTighter, loosening, PRESETS_ORDER, ROWS, type AutonomySettings } from '../src/domain/autonomy.js';
import { judge, type Action, type Actor } from '../src/platform/autonomy/decide.js';
import { createAutonomy } from '../src/platform/autonomy/index.js';
import { ACTIONS_KEPT_MS, AgentActions } from '../src/platform/autonomy/actions.js';
import { BURST } from '../src/platform/autonomy/brake.js';
import { LooseningRefused } from '../src/platform/autonomy/tables.js';
import { storeBackends } from './helpers/store-backends.js';
import type { Store } from '../src/store/db.js';

/**
 * Autonomy phase 3 (wiki features/autonomy § What agents did as you, § Stop all,
 * § Burst brake; design features/autonomy): the log of what agents did without
 * asking, Stop all on every surface, and the burst brake (decide()'s step 5) —
 * on SQLite and PostgreSQL for every new query.
 */
const ada = { kind: 'user' as const, id: 'ada' };
const SURFACES: Action['surface'][] = ['browser', 'app', 'vault', 'spend', 'permission', 'authorization', 'repository', 'connection', 'relay', 'elicitation'];
const actorOf = (taskId: string): Actor => ({ taskId, personUserId: 'ada', organizationId: 'org_1', projectId: 'proj_1', principal: `task:${taskId}` });
const send = (n: number, extra: Partial<Action> = {}): Action => ({ surface: 'app', row: 'act', kind: 'send', place: { kind: 'app', key: 'slack' },
  what: `Send message ${n}`, outward: true, ...extra });
const asPerson = { by: 'user:ada', via: 'profile', mayLoosen: true };
const asAgent = (taskId = 'task_1') => ({ by: `task-agent:${taskId}:do`, via: 'api', mayLoosen: false });

/** An Autonomy on `store` whose brake cards are counted, under Full (everything allowed but what the test asks about). */
async function wired(store: Store, preset: AutonomySettings['preset'] = 'full') {
  const cards: Array<{ taskId: string; owner: string; text: string }> = [];
  const autonomy = createAutonomy(store, {
    brakeCard: async ({ actor, owner, text }) => { cards.push({ taskId: actor.taskId, owner, text }); return { id: `card_${cards.length}`, text: `Waiting on card_${cards.length}` }; },
  });
  await autonomy.deps.tables.change(ada, (t) => ({ ...t, preset, cells: {} }), asPerson);
  return { autonomy, cards, actions: autonomy.deps.actions!, brake: autonomy.deps.brake! };
}

describe('the burst brake and Stop all in the table (pure)', () => {
  it('the brake is on in every preset; turning it off is loosening, on is tightening', () => {
    for (const preset of PRESETS_ORDER) {
      const on = defaultSettings(ada, preset);
      expect([preset, on.burstBrake]).toEqual([preset, true]);
      const off = { ...on, burstBrake: false };
      expect([preset, loosening(on, off)]).toEqual([preset, 'turn the burst brake off']);
      expect(isTighter(off, on)).toBe(true);
    }
  });

  it('Stop is tightening; Resume is loosening', () => {
    const running = defaultSettings(ada, 'balanced');
    const stopped = { ...running, stopped: { by: 'task-agent:t1:do', at: 1 } };
    expect(isTighter(running, stopped)).toBe(true);
    expect(loosening(stopped, running)).toBe('let agents act for you again');
  });

  it('Stop all blocks every surface and every row, whatever the preset', () => {
    for (const preset of PRESETS_ORDER) for (const surface of SURFACES) for (const row of ROWS) {
      const settings = { ...defaultSettings(ada, preset), stopped: { by: 'user:ada', at: 1 } };
      const v = judge({ actor: actorOf('t1'), owner: 'ada', settings, action: { surface, row, what: 'x', outward: row !== 'read' } });
      expect([preset, surface, row, v.verdict, v.verdict === 'block' && v.reason]).toEqual([preset, surface, row, 'block', 'stopped']);
    }
  });

  it('step 5: an allow becomes the brake’s ask (its one card), never a block, and never what asked anyway', () => {
    const full = defaultSettings(ada, 'full');
    const input = { actor: actorOf('t1'), owner: 'ada', settings: full, action: send(1), brake: { card: { id: 'card_1', text: 'Waiting' } } };
    expect(judge(input)).toMatchObject({ verdict: 'ask', cause: 'brake', decider: { kind: 'person', userId: 'ada' }, asked: { card: 'card_1' } });
    const careful = defaultSettings(ada, 'careful');
    expect(judge({ ...input, settings: careful })).toMatchObject({ verdict: 'ask', cause: 'cell' });
  });
});

describe.each(storeBackends)('phase 3 on $name', ({ open }) => {
  it('the log records allows of outward rows, never asks, blocks, reads or previews', async () => {
    const store = await open();
    try {
      const { autonomy, actions } = await wired(store, 'balanced');
      const actor = actorOf('task_1');
      // Allowed and outward (Act: Do under Balanced): logged, with what the card would have said.
      const sent = await autonomy.decide(actor, send(1, { recipients: ['Bo@Example.com'] }));
      expect(sent).toMatchObject({ verdict: 'allow', via: 'table' });
      expect(sent.verdict === 'allow' && sent.logged).toBeTruthy();
      // Reads, asks (Money under Balanced), blocks and a preview (evaluate) are not.
      expect((await autonomy.decide(actor, { surface: 'browser', row: 'read', kind: 'open', place: { kind: 'site', key: 'news.example' }, what: 'Use news.example', outward: false })).verdict).toBe('allow');
      expect((await autonomy.decide(actor, { surface: 'spend', row: 'money', what: 'Pay 10 USD', amount: { minor: 1_000, currency: 'usd' }, outward: true })).verdict).toBe('ask');
      await autonomy.deps.tables.change(ada, (t) => ({ ...t, exceptions: [{ id: 'b', rows: '*', place: { kind: 'site', key: 'casino.example' }, cell: 'block', at: 1, by: 'user:ada', via: 'profile' }] }), asPerson);
      expect((await autonomy.decide(actor, { surface: 'browser', row: 'act', kind: 'post', place: { kind: 'site', key: 'casino.example' }, what: 'Post', outward: true })).verdict).toBe('block');
      expect((await autonomy.evaluate(actor, send(2))).verdict).toBe('allow');
      // Allowed but not outward (opening a sensitive place is reading it): not logged.
      await autonomy.deps.tables.change(ada, (t) => ({ ...t, preset: 'full', cells: {} }), asPerson);
      expect((await autonomy.decide(actor, { surface: 'browser', row: 'sensitive', kind: 'open', place: { kind: 'site', key: 'chase.com', category: 'banking' }, what: 'Use chase.com', outward: false })).verdict).toBe('allow');
      // Allowed money (within the budget is a spend's own check; an intent here) and lending through Sharing: logged with their via.
      expect(await autonomy.decide(actor, { surface: 'browser', row: 'lending', kind: 'share', what: 'Let Bea’s task #4 use your browser', outward: true },
        { sharing: { otherPerson: 'bea', visible: true, always: true } })).toMatchObject({ verdict: 'allow', via: 'sharing' });
      const page = await actions.list('ada');
      expect(page.actions.map((a) => [a.surface, a.row, a.what, a.via])).toEqual([
        ['browser', 'lending', 'Let Bea’s task #4 use your browser', 'sharing'],
        ['app', 'act', 'Send message 1', 'table'],
      ]);
      expect(page.actions[1]).toMatchObject({ personId: 'ada', taskId: 'task_1', place: 'slack', recipients: ['bo@example.com'], undoable: false });
      expect(page.actions[1]!.id).toBe(sent.verdict === 'allow' ? sent.logged : '');
      // Nobody else's log shows it.
      expect((await actions.list('bea')).actions).toEqual([]);
    } finally { await store.close(); }
  });

  it('writes that fail or stall drop no row: they are retried, the backlog is bounded, and decide() waits for room (loudly) instead of growing it', async () => {
    const store = await open();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let failing = true;
      let gate: Promise<void> | undefined;
      let openGate = () => {};
      const flaky = new Proxy(store, { get(target, key, receiver) {
        if (key === 'appendAgentActions') return async (rows: never[]) => {
          if (failing) throw new Error('database is down');
          if (gate) await gate;
          return target.appendAgentActions(rows);
        };
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      } }) as Store;
      const actions = new AgentActions(flaky, { pendingMax: 10, retryMs: 20 });
      for (let n = 0; n < 5; n++) actions.record({ personId: 'ada', surface: 'app', row: 'act', what: `Kept ${n}`, via: 'table' });
      await actions.flush().catch(() => undefined);
      expect(actions.pending).toBe(5);
      failing = false;
      await vi.waitFor(() => expect(actions.pending).toBe(0), { timeout: 2_000 });
      expect((await store.agentActions('ada')).map((r) => r.what).sort()).toEqual(['Kept 0', 'Kept 1', 'Kept 2', 'Kept 3', 'Kept 4']);
      // Writes stall: past the bound, room() waits until they drain, and says so loudly.
      gate = new Promise<void>((resolve) => { openGate = resolve; });
      for (let n = 0; n < 12; n++) actions.record({ personId: 'ada', surface: 'app', row: 'act', what: `Later ${n}`, via: 'table' });
      void actions.flush();
      expect(actions.full).toBe(true);
      let roomy = false;
      const waiting = actions.room().then(() => { roomy = true; });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(roomy).toBe(false);
      expect(errors.mock.calls.some(([text]) => /agent actions/.test(String(text)))).toBe(true);
      gate = undefined; openGate();
      await waiting;
      await actions.flush();
      expect((await store.agentActions('ada', { limit: 100 })).length).toBe(17);
    } finally { errors.mockRestore(); await store.close(); }
  });

  it('the log’s filters (task, surface, row, since) and paging', async () => {
    const store = await open();
    try {
      let now = 1_000_000;
      const actions = new AgentActions(store, { now: () => now });
      for (let n = 0; n < 25; n++) {
        now += 1_000;
        actions.record({ personId: 'ada', taskId: n % 2 ? 'task_odd' : 'task_even', surface: n % 3 ? 'app' : 'browser', row: n % 5 ? 'act' : 'money',
          place: 'shop.example', what: `Action ${n}`, via: 'table', ...(n % 5 ? {} : { amount: { minor: 100 * n, currency: 'usd' } }) });
      }
      actions.record({ personId: 'bea', taskId: 'task_odd', surface: 'app', row: 'act', what: 'Not Ada’s', via: 'table' });
      const all = await actions.list('ada', { limit: 10 });
      expect(all.actions.map((a) => a.what)).toEqual(Array.from({ length: 10 }, (_, i) => `Action ${24 - i}`));
      const second = await actions.list('ada', { limit: 10, cursor: all.next });
      expect(second.actions.map((a) => a.what)).toEqual(Array.from({ length: 10 }, (_, i) => `Action ${14 - i}`));
      const third = await actions.list('ada', { limit: 10, cursor: second.next });
      expect(third.actions).toHaveLength(5);
      expect(third.next).toBeUndefined();
      // Two actions in the same millisecond still page without loss or repeat (the cursor holds the id too).
      now += 1;
      actions.record({ personId: 'ada', taskId: 'task_same', surface: 'app', row: 'act', what: 'Same A', via: 'table' });
      actions.record({ personId: 'ada', taskId: 'task_same', surface: 'app', row: 'act', what: 'Same B', via: 'table' });
      const a = await actions.list('ada', { limit: 1, task: 'task_same' });
      const b = await actions.list('ada', { limit: 1, task: 'task_same', cursor: a.next });
      expect([...a.actions, ...b.actions].map((x) => x.what).sort()).toEqual(['Same A', 'Same B']);
      expect((await actions.list('ada', { task: 'task_odd' })).actions.every((x) => x.taskId === 'task_odd')).toBe(true);
      expect((await actions.list('ada', { task: 'task_odd' })).actions).toHaveLength(12);
      expect((await actions.list('ada', { surface: 'browser' })).actions.map((x) => x.what)).toEqual([24, 21, 18, 15, 12, 9, 6, 3, 0].map((n) => `Action ${n}`));
      expect((await actions.list('ada', { row: 'money' })).actions.map((x) => [x.what, x.amount])).toEqual([20, 15, 10, 5, 0].map((n) => [`Action ${n}`, { minor: 100 * n, currency: 'usd' }]));
      expect((await actions.list('ada', { since: 1_000_000 + 24_000 })).actions.map((x) => x.what)).toEqual(['Same B', 'Same A', 'Action 24', 'Action 23']);
      expect((await actions.list('ada', { task: 'task_even', surface: 'app', row: 'act' })).actions.map((x) => x.what)).toEqual([22, 16, 14, 8, 4, 2].map((n) => `Action ${n}`));
    } finally { await store.close(); }
  });

  it('retention: rows older than 90 days go', async () => {
    const store = await open();
    try {
      let now = Date.UTC(2026, 0, 1);
      const actions = new AgentActions(store, { now: () => now });
      actions.record({ personId: 'ada', taskId: 't', surface: 'app', row: 'act', what: 'Old', via: 'table', recipients: ['old@example.com'] });
      now += ACTIONS_KEPT_MS - 1_000;
      actions.record({ personId: 'ada', taskId: 't', surface: 'app', row: 'act', what: 'Recent', via: 'table' });
      now += 2_000;
      expect(await actions.prune()).toBe(1);
      expect((await actions.list('ada')).actions.map((a) => a.what)).toEqual(['Recent']);
      expect(ACTIONS_KEPT_MS).toBe(90 * 24 * 3600_000);
    } finally { await store.close(); }
  });

  it('Stop all: an agent may press Stop (logged, Undo-able by the person), never Resume; every surface blocks', async () => {
    const store = await open();
    try {
      const { autonomy, actions } = await wired(store, 'full');
      const tables = autonomy.deps.tables;
      await tables.change(ada, (t) => ({ ...t, stopped: { by: 'task-agent:task_9:do', at: Date.now() } }), asAgent('task_9'));
      for (const surface of SURFACES) for (const row of ROWS)
        expect([surface, row, (await autonomy.decide(actorOf('task_1'), { surface, row, what: 'x', outward: row !== 'read' })).verdict]).toEqual([surface, row, 'block']);
      // Resume by an agent: refused, still stopped.
      await expect(tables.change(ada, (t) => { delete t.stopped; return t; }, asAgent('task_9'))).rejects.toBeInstanceOf(LooseningRefused);
      expect((await tables.get(ada)).stopped).toMatchObject({ by: 'task-agent:task_9:do' });
      // The agent's Stop is in "What agents did as you", as a settings change the person can undo.
      const [logged] = (await actions.list('ada', { surface: 'settings' })).actions;
      expect(logged).toMatchObject({ surface: 'settings', taskId: 'task_9', what: 'Stopped all agents', undoable: true });
      await expect(actions.undo('ada', logged!.id, { by: 'task-agent:task_9:do', mayLoosen: false })).rejects.toBeInstanceOf(LooseningRefused);
      await actions.undo('ada', logged!.id, { by: 'user:ada', mayLoosen: true });
      expect((await tables.get(ada)).stopped).toBeUndefined();
      expect((await autonomy.decide(actorOf('task_1'), send(1))).verdict).toBe('allow');
      expect((await actions.list('ada', { surface: 'settings' })).actions[0]).toMatchObject({ undone: { by: 'user:ada' }, undoable: false });
      // The person's own changes are not "what agents did".
      await tables.change(ada, (t) => ({ ...t, stopped: { by: 'user:ada', at: 1 } }), asPerson);
      expect((await actions.list('ada', { surface: 'settings' })).actions).toHaveLength(1);
    } finally { await store.close(); }
  });

  it('Undo of an agent’s logged tightening; an app action is undone only through its surface’s inverse', async () => {
    const store = await open();
    try {
      const { autonomy, actions } = await wired(store, 'full');
      await autonomy.deps.tables.change(ada, (t) => ({ ...t, cells: { act: 'ask' } }), asAgent('task_3'));
      const [change] = (await actions.list('ada')).actions;
      expect(change).toMatchObject({ surface: 'settings', what: 'Act: Ask me', undoable: true });
      await actions.undo('ada', change!.id, { by: 'user:ada', mayLoosen: true });
      expect((await autonomy.deps.tables.get(ada)).cells).toEqual({});
      // Once only.
      await expect(actions.undo('ada', change!.id, { by: 'user:ada', mayLoosen: true })).rejects.toThrow(/already undone/);
      // An app action: not undoable until its surface names an inverse, and only with an executor for that kind.
      const sent = await autonomy.decide(actorOf('task_3'), send(1));
      const id = sent.verdict === 'allow' ? sent.logged! : '';
      await expect(actions.undo('ada', id, { by: 'user:ada', mayLoosen: true })).rejects.toThrow(/can’t be undone/);
      await actions.undoable(id, { kind: 'app', connection: 'conn_1', tool: 'SLACK_DELETE_MESSAGE', args: { ts: '1.2' }, label: 'Delete the message' });
      expect((await actions.get('ada', id))).toMatchObject({ undoable: false, undo: { kind: 'app', label: 'Delete the message' } });
      const undone: unknown[] = [];
      actions.onUndo('app', async (row, by) => { undone.push([row.id, by, row.undo]); });
      expect((await actions.get('ada', id))).toMatchObject({ undoable: true });
      await actions.undo('ada', id, { by: 'user:ada', mayLoosen: true });
      expect(undone).toEqual([[id, 'user:ada', { kind: 'app', connection: 'conn_1', tool: 'SLACK_DELETE_MESSAGE', args: { ts: '1.2' }, label: 'Delete the message' }]]);
      // Someone else's row: not found.
      await expect(actions.undo('bea', id, { by: 'user:bea', mayLoosen: true })).rejects.toThrow(/No such action/);
    } finally { await store.close(); }
  });

  it('the burst brake: none below the threshold, one ask per spike, that task’s outward actions wait on it, reads go on', async () => {
    const store = await open();
    try {
      const { autonomy, cards, brake } = await wired(store, 'full');
      const one = actorOf('task_1'), other = actorOf('task_2');
      for (let n = 1; n <= BURST.actions; n++) expect([n, (await autonomy.decide(one, send(n))).verdict]).toEqual([n, 'allow']);
      expect(cards).toEqual([]);
      const tripped = await autonomy.decide(one, send(21));
      expect(tripped).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_1' }, decider: { kind: 'person', userId: 'ada' } });
      // Every further outward action of that task waits on the same card; no second card.
      for (let n = 22; n < 30; n++) expect(await autonomy.decide(one, send(n))).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_1' } });
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ taskId: 'task_1', owner: 'ada' });
      expect(cards[0]!.text).toMatch(/21 things/);
      // Reading goes on; another task of the same person is not paused (counted per task).
      expect((await autonomy.decide(one, { surface: 'browser', row: 'read', kind: 'open', place: { kind: 'site', key: 'news.example' }, what: 'Use news.example', outward: false })).verdict).toBe('allow');
      expect((await autonomy.decide(other, send(1))).verdict).toBe('allow');
      expect((await brake.pausedFor('ada')).map((p) => p.taskId)).toEqual(['task_1']);
      // The person lets it go on: the spike is over; the count starts again.
      await brake.answered('ada', 'task_1', 'accept', 'user:ada');
      for (let n = 1; n <= BURST.actions; n++) expect([n, (await autonomy.decide(one, send(n))).verdict]).toEqual([n, 'allow']);
      expect(await autonomy.decide(one, send(21))).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_2' } });
      // Kept paused: its outward actions are refused until the person lets it go on.
      await brake.answered('ada', 'task_1', 'decline', 'user:ada');
      expect(await autonomy.decide(one, send(22))).toMatchObject({ verdict: 'block' });
      expect(cards).toHaveLength(2);
      // An agent's answer is not the person's: nothing changes.
      await brake.answered('ada', 'task_1', 'accept', 'task-agent:task_1:do');
      expect((await autonomy.decide(one, send(23))).verdict).toBe('block');
    } finally { await store.close(); }
  });

  it('the burst brake counts new recipients (11 new asks; known ones and none do not count)', async () => {
    const store = await open();
    try {
      const { autonomy, cards, actions } = await wired(store, 'full');
      const one = actorOf('task_1');
      // Known before: Ada's agents wrote to them last week.
      actions.record({ personId: 'ada', taskId: 'old', surface: 'app', row: 'act', what: 'Hello', via: 'table', recipients: ['known@example.com'], at: Date.now() - 7 * 24 * 3600_000 });
      await actions.flush();
      for (let n = 1; n <= 5; n++) expect((await autonomy.decide(one, send(n, { recipients: ['KNOWN@example.com'] }))).verdict).toBe('allow');
      for (let n = 1; n <= 3; n++) expect((await autonomy.decide(one, send(n))).verdict).toBe('allow');
      for (let n = 1; n <= BURST.recipients; n++) expect((await autonomy.decide(one, send(n, { recipients: [`new${n}@example.com`] }))).verdict).toBe('allow');
      // The same new person twice is one.
      expect((await autonomy.decide(one, send(99, { recipients: ['new1@example.com'] }))).verdict).toBe('allow');
      expect(cards).toEqual([]);
      expect(await autonomy.decide(one, send(11, { recipients: ['new11@example.com'] }))).toMatchObject({ verdict: 'ask', cause: 'brake' });
      expect(cards).toHaveLength(1);
      expect(cards[0]!.text).toMatch(/11 new/);
    } finally { await store.close(); }
  });

  it('the burst brake survives a restart (counted from the log), and is off only when the person turns it off', async () => {
    const store = await open();
    try {
      const first = await wired(store, 'full');
      for (let n = 1; n <= 15; n++) expect((await first.autonomy.decide(actorOf('task_1'), send(n))).verdict).toBe('allow');
      await first.actions.flush();
      // Another process (a restart) on the same database.
      const second = await wired(store, 'full');
      for (let n = 16; n <= BURST.actions; n++) expect((await second.autonomy.decide(actorOf('task_1'), send(n))).verdict).toBe('allow');
      expect(await second.autonomy.decide(actorOf('task_1'), send(21))).toMatchObject({ verdict: 'ask', cause: 'brake' });
      // A paused task stays paused across a restart too.
      const third = await wired(store, 'full');
      expect(await third.autonomy.decide(actorOf('task_1'), send(22))).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_1' } });
      expect(third.cards).toEqual([]);
      // An agent cannot turn it off; the person can, and then a burst goes on.
      await expect(third.autonomy.deps.tables.change(ada, (t) => ({ ...t, burstBrake: false }), asAgent())).rejects.toBeInstanceOf(LooseningRefused);
      await third.autonomy.deps.tables.change(ada, (t) => ({ ...t, burstBrake: false }), asPerson);
      for (let n = 1; n <= 30; n++) expect([n, (await third.autonomy.decide(actorOf('task_5'), send(n))).verdict]).toEqual([n, 'allow']);
      // On again by an agent (tightening): allowed.
      await third.autonomy.deps.tables.change(ada, (t) => ({ ...t, burstBrake: true }), asAgent());
      expect(await third.autonomy.decide(actorOf('task_5'), send(31))).toMatchObject({ verdict: 'ask', cause: 'brake' });
    } finally { await store.close(); }
  });

  it('every preset × the brake: on, and it acts wherever the table allows outward actions without asking', async () => {
    const store = await open();
    try {
      for (const preset of PRESETS_ORDER) {
        const { autonomy, cards } = await wired(store, preset);
        expect((await autonomy.deps.tables.get(ada)).burstBrake).toBe(true);
        const taskId = `task_${preset}`;
        // Act is Do in every preset but Careful, where every send asks anyway (no brake needed).
        for (let n = 0; n <= BURST.actions; n++) await autonomy.decide(actorOf(taskId), send(n));
        expect([preset, cards.length]).toEqual([preset, preset === 'careful' ? 0 : 1]);
      }
    } finally { await store.close(); }
  });
});

describe.each(storeBackends)('phase 3 review: the brake across processes, cancel, switch-off, the budget, trees, the window, pruning ($name)', ({ open }) => {
  const burst = async (autonomy: Awaited<ReturnType<typeof wired>>['autonomy'], actor: Actor, from = 1, to: number = BURST.actions) => {
    for (let n = from; n <= to; n++) expect([n, (await autonomy.decide(actor, send(n))).verdict]).toEqual([n, 'allow']);
  };
  const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('a trip, Keep paused or release in one process reaches another within a second', async () => {
    const store = await open();
    try {
      const a = await wired(store, 'full');
      const b = await wired(store, 'full');
      const actor = actorOf('task_x');
      // B has counted this task already (its pause state cached).
      expect((await b.autonomy.decide(actor, send(0))).verdict).toBe('allow');
      await b.actions.flush();
      await burst(a.autonomy, actor, 1, BURST.actions - 1);
      await a.actions.flush();
      const tripped = await a.autonomy.decide(actor, send(21));
      expect(tripped).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_1' } });
      await later(1_100);
      expect(await b.autonomy.decide(actor, send(22))).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_1' } });
      // Kept paused on A: refused on B.
      await a.brake.answered('ada', 'task_x', 'decline', 'user:ada', 'card_1');
      await later(1_100);
      expect((await b.autonomy.decide(actor, send(23))).verdict).toBe('block');
      // Released on B: A lets it go on.
      await b.brake.release('ada', 'task_x', 'user:ada');
      await later(1_100);
      expect((await a.autonomy.decide(actor, send(24))).verdict).toBe('allow');
    } finally { await store.close(); }
  });

  it('a release landing while the card is made is never overwritten by the card', async () => {
    const store = await open();
    try {
      const cards: string[] = [];
      const autonomy = createAutonomy(store, {
        // Another process releases it while this one makes the card.
        brakeCard: async ({ owner, root }) => {
          const now = Date.now();
          await store.kvSet(`autonomy:brake:${owner}:${root}`, JSON.stringify({ owner, taskId: root, state: 'clear', at: now, since: now, by: `user:${owner}` }));
          cards.push(root); return { id: 'card_late', text: 'Waiting' };
        },
      });
      await autonomy.deps.tables.change(ada, (t) => ({ ...t, preset: 'full', cells: {} }), asPerson);
      const actor = actorOf('task_y');
      for (let n = 1; n <= BURST.actions + 1; n++) await autonomy.decide(actor, send(n));
      expect(cards).toEqual(['task_y']);
      expect(await autonomy.deps.brake!.pausedFor('ada')).toEqual([]);
    } finally { await store.close(); }
  });

  it('cancel on the card is no answer: the next outward action asks again, with a fresh card', async () => {
    const store = await open();
    try {
      const { autonomy, cards, brake } = await wired(store, 'full');
      const actor = actorOf('task_c');
      await burst(autonomy, actor);
      expect(await autonomy.decide(actor, send(21))).toMatchObject({ asked: { card: 'card_1' } });
      await brake.answered('ada', 'task_c', 'cancel', 'user:ada', 'card_1');
      expect(await autonomy.decide(actor, send(22))).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_2' } });
      expect(await autonomy.decide(actor, send(23))).toMatchObject({ asked: { card: 'card_2' } });
      expect(cards).toHaveLength(2);
      // A stale answer to the cancelled card changes nothing.
      await brake.answered('ada', 'task_c', 'decline', 'user:ada', 'card_1');
      expect(await autonomy.decide(actor, send(24))).toMatchObject({ verdict: 'ask', asked: { card: 'card_2' } });
    } finally { await store.close(); }
  });

  it('the person switching the brake off lets every paused and kept-paused task go on', async () => {
    const store = await open();
    try {
      const released: string[] = [];
      const { autonomy, brake } = await wired(store, 'full');
      brake.setReleased(async (record) => { released.push(record.taskId); });
      await burst(autonomy, actorOf('task_p'));
      await autonomy.decide(actorOf('task_p'), send(21));
      await burst(autonomy, actorOf('task_h'));
      await autonomy.decide(actorOf('task_h'), send(21));
      await brake.answered('ada', 'task_h', 'decline', 'user:ada');
      expect((await brake.pausedFor('ada')).map((p) => p.state).sort()).toEqual(['held', 'paused']);
      await autonomy.deps.tables.change(ada, (t) => ({ ...t, burstBrake: false }), asPerson);
      expect(await brake.pausedFor('ada')).toEqual([]);
      expect(released.sort()).toEqual(['task_h', 'task_p']);
      expect((await autonomy.decide(actorOf('task_h'), send(30))).verdict).toBe('allow');
    } finally { await store.close(); }
  });

  // (A browser payment: the ledger reserves Money's Do there; a payment request reserves itself, so the spend surface skips it.)
  it('an action refused for the budget is not counted', async () => {
    const store = await open();
    try {
      const { autonomy, cards } = await wired(store, 'full');
      const broke = new (autonomy.constructor as typeof import('../src/platform/autonomy/decide.js').Autonomy)({ ...autonomy.deps,
        budget: async () => ({ remaining: 10_000, currency: 'usd' }), ledger: { used: async () => 0, reserve: async () => false } });
      const actor = actorOf('task_m');
      for (let n = 0; n < 25; n++) expect((await broke.decide(actor, { surface: 'browser', row: 'money', place: { kind: 'site', key: 'shop.example' }, what: 'Pay 1 USD', amount: { minor: 100, currency: 'usd' }, outward: true })).verdict).toBe('ask');
      await burst(broke as never, actor);
      expect(cards).toEqual([]);
    } finally { await store.close(); }
  });

  it('a card that expired (its task ended, or 7 days) is no answer: the tree’s next outward action gets a fresh card, never a wait on the dead one', async () => {
    const store = await open();
    try {
      const project = await store.createProject('Expiry');
      const root = await store.createTask({ projectId: project.id, title: 'Lead', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' } });
      const sub = await store.createTask({ projectId: project.id, title: 'Sub', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' }, parentTaskId: root.id,
        createdBy: { kind: 'task-agent', taskId: root.id } as never });
      const open = new Set<string>();
      const cards: string[] = [];
      const autonomy = createAutonomy(store, {
        brakeCard: async ({ actor }) => { const id = `card_${cards.length + 1}`; cards.push(actor.taskId); open.add(id); return { id, text: `Waiting on ${id}` }; },
        brakeCardOpen: async (record) => !!record.card && open.has(record.card.id),
      });
      await autonomy.deps.tables.change(ada, (t) => ({ ...t, preset: 'full', cells: {} }), asPerson);
      await burst(autonomy, actorOf(sub.id), 1, BURST.actions);
      expect(await autonomy.decide(actorOf(sub.id), send(21))).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_1' } });
      expect(await autonomy.decide(actorOf(root.id), send(22))).toMatchObject({ asked: { card: 'card_1' } });
      // The sub-task ends: its open cards expire (mcp-elicitations), and nobody answers the brake.
      open.delete('card_1');
      await later(1_100);
      expect(await autonomy.decide(actorOf(root.id), send(23))).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_2' } });
      expect(cards).toEqual([sub.id, root.id]);
      expect(await autonomy.decide(actorOf(root.id), send(24))).toMatchObject({ asked: { card: 'card_2' } });
      expect(cards).toHaveLength(2);
    } finally { await store.close(); }
  });

  it('erasing a person deletes their log rows and recipients only', async () => {
    const store = await open();
    try {
      const row = (personId: string, id: string) => ({ id, personId, at: Date.now(), taskId: 't', rootId: 't', surface: 'app', row: 'act', what: 'Send',
        via: 'table', recipients: [`to-${personId}@example.test`], fresh: 1 }) as never;
      await store.appendAgentActions([row('ada', 'e_1'), row('bea', 'e_2')]);
      await store.deleteAgentActionData('ada');
      expect(await store.agentActions('ada')).toEqual([]);
      expect(await store.knownAgentRecipients('ada', ['to-ada@example.test'])).toEqual([]);
      expect((await store.agentActions('bea')).map((r) => r.id)).toEqual(['e_2']);
      expect(await store.knownAgentRecipients('bea', ['to-bea@example.test'])).toEqual(['to-bea@example.test']);
    } finally { await store.close(); }
  });

  it('two processes tripping one spike make one card: the second waits on the card the first is making', async () => {
    const store = await open();
    try {
      const made: string[] = [];
      const make = (name: string, slow: number) => createAutonomy(store, {
        brakeCard: async () => { await later(slow); made.push(name); return { id: `${name}_card`, text: `Waiting on ${name}` }; },
      });
      const a = make('a', 400);
      const b = make('b', 0);
      await a.deps.tables.change(ada, (t) => ({ ...t, preset: 'full', cells: {} }), asPerson);
      const actor = actorOf('task_two');
      await burst(a, actor, 1, BURST.actions);
      await a.deps.actions!.flush();
      const first = a.decide(actor, send(21));
      await later(100);
      // B has never counted this tree: it loads the 20 from the log, and its action is the 21st too.
      const second = await b.decide(actor, send(22));
      expect(await first).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'a_card' } });
      expect(second).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'a_card' } });
      expect(made).toEqual(['a']);
      // Declining A's card holds the tree everywhere.
      await b.deps.brake!.answered('ada', 'task_two', 'decline', 'user:ada', 'a_card');
      await later(1_100);
      expect((await a.decide(actor, send(23))).verdict).toBe('block');
    } finally { await store.close(); }
  });

  it('a task’s sub-tasks count with it (at its root), and the whole tree waits on one card naming the root', async () => {
    const store = await open();
    try {
      const project = await store.createProject('Tree');
      const parent = await store.createTask({ projectId: project.id, title: 'Lead', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' } });
      const child = await store.createTask({ projectId: project.id, title: 'Phase', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' }, parentTaskId: parent.id,
        createdBy: { kind: 'task-agent', taskId: parent.id } as never });
      const grandchild = await store.createTask({ projectId: project.id, title: 'Fork', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' }, parentTaskId: child.id,
        createdBy: { kind: 'task-agent', taskId: child.id } as never });
      const { autonomy, cards, brake } = await wired(store, 'full');
      await burst(autonomy, actorOf(parent.id), 1, 10);
      await burst(autonomy, actorOf(child.id), 11, 15);
      await burst(autonomy, actorOf(grandchild.id), 16, 20);
      expect(await autonomy.decide(actorOf(grandchild.id), send(21))).toMatchObject({ verdict: 'ask', cause: 'brake', asked: { card: 'card_1' } });
      expect(cards).toEqual([expect.objectContaining({ taskId: grandchild.id })]);
      expect((await brake.pausedFor('ada')).map((p) => [p.taskId, p.cardTask])).toEqual([[parent.id, grandchild.id]]);
      for (const task of [parent, child]) expect(await autonomy.decide(actorOf(task.id), send(22))).toMatchObject({ verdict: 'ask', asked: { card: 'card_1' } });
      // Logged with its root; the person lets the tree go on.
      expect((await autonomy.deps.actions!.list('ada', { task: grandchild.id, limit: 1 })).actions[0]).toMatchObject({ rootId: parent.id });
      await brake.answered('ada', parent.id, 'accept', 'user:ada', 'card_1');
      expect((await autonomy.decide(actorOf(child.id), send(23))).verdict).toBe('allow');
    } finally { await store.close(); }
  });

  it('a task acting again reads its brake record beside the person’s table, never after its chain', async () => {
    const store = await open();
    try {
      const { autonomy } = await wired(store);
      const actor = actorOf('task_z');
      expect((await autonomy.decide(actor, send(1))).verdict).toBe('allow');
      // Every cache past its time, as for a task acting every few seconds; the chain's read held until we let it go.
      await later(2_100);
      const reads: string[] = [];
      const kvGet = store.kvGet.bind(store);
      store.kvGet = (async (key: string) => { reads.push(key); return kvGet(key); }) as typeof store.kvGet;
      let letChainGo!: () => void;
      const held = new Promise<void>((resolve) => { letChainGo = resolve; });
      const taskField = autonomy.deps.taskField;
      autonomy.deps.taskField = async (id) => { await held; return taskField(id); };
      const verdict = autonomy.decide(actor, send(2));
      await later(50);
      expect(reads).toContain('autonomy:brake:ada:task_z');
      letChainGo();
      expect((await verdict).verdict).toBe('allow');
    } finally { await store.close(); }
  });

  it('the brake’s window counts its limit after the person filter; prune drops old rows by time and released brake records past their window', async () => {
    const store = await open();
    try {
      const now = Date.now();
      const row = (personId: string, n: number, at = now - n) => ({ id: `aa_${personId}_${String(n).padStart(4, '0')}`, personId, at, taskId: 'r1', rootId: 'r1', organizationId: 'org_1',
        surface: 'app', row: 'act', what: `x${n}`, via: 'table' });
      await store.appendAgentActions([...Array.from({ length: 250 }, (_, n) => row('bea', n)), ...Array.from({ length: 5 }, (_, n) => row('ada', 300 + n))]);
      expect(await store.agentActionsWindow('ada', 'r1', now - 60_000, 200)).toHaveLength(5);
      // Prune: rows older than the bound go (the (at) index serves it), newer stay.
      await store.appendAgentActions([row('ada', 9_000, now - ACTIONS_KEPT_MS - 1)]);
      expect(await store.pruneAgentActions(now - ACTIONS_KEPT_MS)).toBe(1);
      expect((await store.agentActions('ada', { limit: 500 })).length).toBe(5);
      // Released records past their window go; paused ones and recent releases stay.
      const { brake } = await wired(store, 'full');
      await store.kvSet('autonomy:brake:ada:old', JSON.stringify({ owner: 'ada', taskId: 'old', state: 'clear', at: now - BURST.windowMs - 5, since: now - BURST.windowMs - 5 }));
      await store.kvSet('autonomy:brake:ada:recent', JSON.stringify({ owner: 'ada', taskId: 'recent', state: 'clear', at: now, since: now }));
      await store.kvSet('autonomy:brake:ada:held', JSON.stringify({ owner: 'ada', taskId: 'held', state: 'held', at: now - BURST.windowMs * 10 }));
      expect(await brake.prune()).toBe(1);
      expect(await store.kvGet('autonomy:brake:ada:old')).toBeUndefined();
      expect(await store.kvGet('autonomy:brake:ada:recent')).toBeTruthy();
      expect(await store.kvGet('autonomy:brake:ada:held')).toBeTruthy();
    } finally { await store.close(); }
  });
});
