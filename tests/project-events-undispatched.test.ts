import { describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';

// The trigger scheduler polls `undispatchedProjectEvents` (events not yet
// offered to armed tasks, and those that came again since). Its condition,
// `dispatchedAt IS NULL OR count > dispatchedCount`, matched no index, so every
// poll walked every event ever received: on tavya.io (2026-12-20, #1666) 164,804
// rows, 141,802 buffers (1.1 GB) and 137 ms of PostgreSQL per poll for zero
// rows, growing with the table. A partial index holds only the pending ones.

const SQL = 'SELECT * FROM project_events WHERE dispatchedAt IS NULL OR count > dispatchedCount ORDER BY receivedAt, id LIMIT 100';

describe.each(storeBackends)('undispatched project events ($name)', ({ name, open }) => {
  const record = (store: Store, projectId: string, key: string, receivedAt: number) => store.recordProjectEvent({
    organizationId: 'org_personal', projectId, source: 'github', type: 'github.check_run.completed', key,
    occurredAt: receivedAt, receivedAt, origin: 'external', hops: 0, payload: { n: key },
  });

  it('lists only pending events, oldest first, through an index of pending ones', async () => {
    const store = await open();
    const projectId = (await store.createProject('P')).id;
    // Many events offered long ago, one still pending, one that came again since it was offered.
    for (let i = 0; i < 400; i++) {
      const { event } = await record(store, projectId, `old-${i}`, 1_000 + i);
      await store.markProjectEventDispatched(event.id, 2_000 + i, 1);
    }
    const pending = (await record(store, projectId, 'pending', 5_000)).event;
    const repeated = (await record(store, projectId, 'old-7', 6_000)).event;
    expect(repeated.count).toBe(2);

    // Oldest first: the repeated one keeps the time it was first received.
    expect((await store.undispatchedProjectEvents()).map((event) => event.id)).toEqual([repeated.id, pending.id]);
    await store.markProjectEventDispatched(repeated.id, 7_000, 2);
    await store.markProjectEventDispatched(pending.id, 7_000, 1);
    expect(await store.undispatchedProjectEvents()).toEqual([]);

    if (name === 'PostgreSQL') {
      // A few hundred rows are one page a sequential scan reads cheaper than any index;
      // without it, the planner must take the partial index (its predicate is the query's),
      // not walk another index filtering every event as before.
      const rows = await store.db.transaction(async () => {
        await store.db.exec('SET LOCAL enable_seqscan = off');
        return await store.db.prepare(`EXPLAIN (FORMAT JSON) ${SQL}`).all() as Array<Record<string, unknown>>;
      });
      const plan = JSON.stringify(Object.values(rows[0]!)[0]);
      expect(plan).toContain('idx_project_events_undispatched');
      expect(plan).not.toContain('Seq Scan');
    } else {
      const plan = JSON.stringify(await store.db.prepare(`EXPLAIN QUERY PLAN ${SQL}`).all());
      expect(plan).toContain('idx_project_events_undispatched');
    }
    await store.close();
  });
});
