import { describe, expect, it } from 'vitest';
import { DurableEventFanout, MAX_RESUME_EVENTS } from '../src/gateway/fanout.js';
import { storeBackends } from './helpers/store-backends.js';

// Production runs on PostgreSQL: every case runs on both databases (#1111).
describe.each(storeBackends)('durable event fan-out ($name)', ({ open }) => {

  describe('DurableEventFanout', () => {
    it('starts at the aggregate cursor and drains large bursts without gaps', async () => {
      const store = (await open());
      const project = (await store.createProject('fanout'));
      const task = (await store.createTask({
        projectId: project.id,
        title: 'task',
        workflow: 'software-dev',
        workflowVersion: '1.0.0',
        params: { prompt: 'x' },
      }));
      (await store.appendEvent({ taskId: task.id, type: 'old', ts: 0, payload: { index: -1 } }));

      const fanout = (await DurableEventFanout.create(store, undefined, 60_000));
      const seen: number[] = [];
      fanout.on((event) => seen.push(Number(event.payload.index)));

      for (let index = 0; index < 1_001; index++) {
        (await store.appendEvent({ taskId: task.id, type: 'new', ts: index + 1, payload: { index } }));
      }
      await (fanout as unknown as { drain(): Promise<void> }).drain();

      expect(seen).toEqual(Array.from({ length: 1_001 }, (_, index) => index));
      fanout.close();
      (await store.close());
    });
  });

  it('disconnects a subscriber with a full asynchronous delivery queue', async () => {
    const store = await open();
    const fanout = await DurableEventFanout.create(store, undefined, 60_000);
    const fast: number[] = [];
    const slow: number[] = [];
    let unblock!: () => void;
    const blocked = new Promise<void>(resolve => { unblock = resolve; });
    let overflow = 0;
    fanout.on(event => { fast.push(Number(event.payload.index)); });
    fanout.on(async event => {
      slow.push(Number(event.payload.index));
      await blocked;
    }, () => { overflow++; });
    try {
      for (let index = 0; index < 1030; index++) await store.appendEvent({ taskId: 'fanout-test', type: 'new', ts: index, payload: { index } });
      await (fanout as unknown as { drain(): Promise<void> }).drain();
      expect(fast).toHaveLength(1030);
      expect(slow).toEqual([0]);
      expect(overflow).toBe(1);
      unblock();
      await new Promise(resolve => setImmediate(resolve));
      expect(slow).toEqual([0]);
    } finally { unblock(); fanout.close(); await store.close(); }
  });

  it('awaits each subscriber in event order without delaying other subscribers', async () => {
    const store = await open();
    const fanout = await DurableEventFanout.create(store, undefined, 60_000);
    const seen: number[] = [];
    let unblock!: () => void;
    const blocked = new Promise<void>(resolve => { unblock = resolve; });
    fanout.on(async event => { await blocked; seen.push(Number(event.payload.index)); });
    try {
      for (let index = 0; index < 3; index++) await store.appendEvent({ taskId: 'fanout-test', type: 'new', ts: index, payload: { index } });
      await (fanout as unknown as { drain(): Promise<void> }).drain();
      expect(seen).toEqual([]);
      unblock();
      await new Promise(resolve => setImmediate(resolve));
      expect(seen).toEqual([0, 1, 2]);
    } finally { unblock(); fanout.close(); await store.close(); }
  });

  /**
   * Load test 2026-10: every socket was offered every tenant's events and asked,
   * for each, whether its person may read it. Subscribers now name the
   * organizations they may read, and an event is offered only to those (and to
   * installation-wide readers), in order.
   */
  describe('routing by organization', () => {
    async function fixture() {
      const store = await open();
      const a = await store.createOrganization({ name: 'A' });
      const b = await store.createOrganization({ name: 'B' });
      const make = async (organizationId: string) => (await store.createTask({ projectId: (await store.createProject(organizationId, {}, organizationId)).id,
        title: 't', workflow: 'just-do', workflowVersion: '1.0.0', params: {} as any })).id;
      const fanout = await DurableEventFanout.create(store, undefined, 60_000);
      const publish = async (taskIds: string[]) => {
        for (const [index, taskId] of taskIds.entries()) await store.appendEvent({ taskId, type: 'new', ts: index, payload: { index } });
        await (fanout as unknown as { drain(): Promise<void> }).drain();
      };
      return { store, fanout, a, b, taskA: await make(a.id), taskB: await make(b.id), publish };
    }

    it('offers an event only to subscribers of its organization and to installation-wide readers', async () => {
      const f = await fixture();
      try {
        const offered = { a: [] as number[], b: [] as number[], all: [] as number[], none: [] as number[] };
        f.fanout.on((event) => { offered.a.push(Number(event.payload.index)); }, undefined, new Set([f.a.id]));
        f.fanout.on((event) => { offered.b.push(Number(event.payload.index)); }, undefined, new Set([f.b.id]));
        f.fanout.on((event) => { offered.all.push(Number(event.payload.index)); }, undefined, 'all');
        f.fanout.on((event) => { offered.none.push(Number(event.payload.index)); }, undefined, new Set());
        await f.publish([f.taskA, f.taskB, f.taskA, 'no-such-task', f.taskB]);
        expect(offered).toEqual({ a: [0, 2], b: [1, 4], all: [0, 1, 2, 3, 4], none: [] });
      } finally { f.fanout.close(); await f.store.close(); }
    });

    it('follows a subscriber whose organizations change, keeping its order', async () => {
      const f = await fixture();
      try {
        const seen: string[] = [];
        const subscription = f.fanout.on((event) => { seen.push(`${event.taskId === f.taskA ? 'a' : 'b'}${event.payload.index}`); }, undefined, new Set([f.a.id]));
        await f.publish([f.taskA, f.taskB]);
        subscription.audience(new Set([f.a.id, f.b.id]));
        await f.publish([f.taskB, f.taskA, f.taskB]);
        subscription.audience(new Set([f.b.id]));
        await f.publish([f.taskA, f.taskB]);
        expect(seen).toEqual(['a0', 'b0', 'a1', 'b2', 'b1']);
        subscription();
        await f.publish([f.taskB]);
        expect(seen).toHaveLength(5);
      } finally { f.fanout.close(); await f.store.close(); }
    });
  });

  /**
   * A page that lost its socket used to read its whole page again on reconnect
   * (and a hidden one dropped every message): what an event did besides asking
   * for a read was lost (#1111). A subscriber resuming from its last event is
   * sent what it missed of its organizations first, then where live begins.
   */
  describe('resuming from a cursor', () => {
    async function fixture() {
      const store = await open();
      const mine = await store.createOrganization({ name: 'Mine', ownerUserId: 'ana' });
      const other = await store.createOrganization({ name: 'Other', ownerUserId: 'eve' });
      const task = async (organizationId: string) => store.createTask({ projectId: (await store.createProject('p', {}, organizationId)).id,
        title: 't', workflow: 'just-do', workflowVersion: '1.0.0', params: {} as any });
      const [a, b] = [await task(mine.id), await task(other.id)];
      const fanout = await DurableEventFanout.create(store, undefined, 60_000);
      const drain = () => (fanout as unknown as { drain(): Promise<void> }).drain();
      const append = (taskId: string, type: string, index: number) => store.appendEvent({ taskId, type, ts: index, payload: { index } });
      return { store, fanout, drain, append, mine, a, b, async close() { fanout.close(); await store.close(); } };
    }
    const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

    it('sends what it missed of its organizations, then caught up, then live, in order', async () => {
      const f = await fixture();
      try {
        await f.append(f.a.id, 'view.updated', 0);
        await f.drain();
        const cursor = await f.store.latestEventSeq();
        await f.append(f.a.id, 'conversation.message', 1);
        await f.append(f.b.id, 'conversation.message', 99); // another tenant's
        await f.append(f.a.id, 'agent.output', 98); // streamed text supersedes itself: never replayed
        await f.append(f.a.id, 'task.stage', 2);
        await f.drain();
        const heard: string[] = [];
        f.fanout.on(async (event) => { await settled(); heard.push(`${event.type} ${event.payload.index}`); }, undefined, new Set([f.mine.id]), {
          after: cursor, limit: 10, caughtUp: (replayed, head) => { heard.push(`caught up ${replayed} ${head}`); } });
        await f.append(f.a.id, 'view.updated', 3); // live, while the missed ones are still being sent
        await f.drain();
        const head = (await f.store.latestEventSeq()) - 1;
        await expect.poll(() => heard.length).toBe(4);
        expect(heard).toEqual(['conversation.message 1', 'task.stage 2', `caught up true ${head}`, 'view.updated 3']);
      } finally { await f.close(); }
    });

    it('more than it may be sent, or a cursor this log cannot resume: caught up false, then live only', async () => {
      const f = await fixture();
      try {
        for (let index = 0; index < 5; index++) await f.append(f.a.id, 'task.stage', index);
        await f.drain();
        const head = await f.store.latestEventSeq();
        for (const after of [head - 5, head + 7, -1]) {
          const heard: string[] = [];
          const off = f.fanout.on((event) => { heard.push(String(event.payload.index)); }, undefined, new Set([f.mine.id]), {
            after, limit: 3, caughtUp: (replayed) => { heard.push(`caught up ${replayed}`); } });
          await f.append(f.a.id, 'task.stage', 9);
          await f.drain();
          await expect.poll(() => heard).toEqual(['caught up false', '9']);
          off();
        }
      } finally { await f.close(); }
    });

    // Agent steps carry tool output: payloads of 100 KB and more come back whole.
    it('replays events with payloads of 100 KB and more intact', async () => {
      const f = await fixture();
      try {
        await f.drain();
        const cursor = await f.store.latestEventSeq();
        const big = (n: number) => `${'tool output é ✓ '.repeat(Math.ceil(n / 16))}`.slice(0, n);
        const sizes = [100_000, 150_000, 400_000];
        for (const [index, size] of sizes.entries()) await f.store.appendEvent({ taskId: f.a.id, type: 'agent.activity', ts: index, payload: { index, detail: big(size) } });
        await f.drain();
        const heard: any[] = [];
        let replayed: boolean | undefined;
        f.fanout.on((event) => { heard.push(event.payload); }, undefined, new Set([f.mine.id]), {
          after: cursor, limit: MAX_RESUME_EVENTS, caughtUp: (ok) => { replayed = ok; } });
        await expect.poll(() => replayed).toBe(true);
        expect(heard.map((payload) => [payload.index, payload.detail.length, payload.detail === big(sizes[payload.index]!)])).toEqual(
          sizes.map((size, index) => [index, size, true]));
      } finally { await f.close(); }
    });

    it(`replays exactly ${MAX_RESUME_EVENTS} missed events in order; one more is a gap`, async () => {
      const f = await fixture();
      try {
        await f.drain();
        const cursor = await f.store.latestEventSeq();
        for (let index = 0; index < MAX_RESUME_EVENTS; index++) await f.append(f.a.id, 'task.stage', index);
        await f.append(f.b.id, 'task.stage', -1); // another tenant's: not counted
        await f.drain();
        const resume = async () => {
          const heard: number[] = [];
          let replayed: boolean | undefined;
          const off = f.fanout.on((event) => { heard.push(Number(event.payload.index)); }, undefined, new Set([f.mine.id]), {
            after: cursor, limit: MAX_RESUME_EVENTS, caughtUp: (ok) => { replayed = ok; } });
          await expect.poll(() => replayed, { timeout: 10_000 }).not.toBeUndefined();
          off();
          return { replayed, heard };
        };
        expect(await resume()).toEqual({ replayed: true, heard: Array.from({ length: MAX_RESUME_EVENTS }, (_, index) => index) });
        await f.append(f.a.id, 'task.stage', MAX_RESUME_EVENTS);
        await f.drain();
        expect(await resume()).toEqual({ replayed: false, heard: [] });
      } finally { await f.close(); }
    });
  });
});
