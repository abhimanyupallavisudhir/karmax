import { describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { ensureUndispatchedEventsIndex, UNDISPATCHED_EVENTS_INDEX } from '../src/store/project-events-index.js';
import { storeBackends } from './helpers/store-backends.js';

// The trigger scheduler polls `undispatchedProjectEvents` (events not yet
// offered to armed tasks, and those that came again since). Its condition,
// `dispatchedAt IS NULL OR count > dispatchedCount`, matched no index, so every
// poll walked every event ever received: on tavya.io (2026-12-20, #1666) 164,804
// rows, 141,802 buffers (1.1 GB) and 137 ms of PostgreSQL per poll for zero
// rows, growing with the table. A partial index holds only the pending ones.

const SQL = 'SELECT * FROM project_events WHERE dispatchedAt IS NULL OR count > dispatchedCount ORDER BY receivedAt, id LIMIT 100';

async function indexState(store: Store): Promise<{ valid: boolean } | undefined> {
  return await store.db.prepare(`SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = ? AND c.relnamespace = current_schema()::regnamespace`).get(UNDISPATCHED_EVENTS_INDEX) as { valid: boolean } | undefined;
}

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
      // Built beside the boot, CONCURRENTLY (never holding back inserts), not by Store.create.
      expect(await indexState(store)).toBeUndefined();
      expect(await ensureUndispatchedEventsIndex(store.db)).toBe('built');
      expect(await indexState(store)).toEqual({ valid: true });
      expect(await ensureUndispatchedEventsIndex(store.db)).toBe('present');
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
      expect(await ensureUndispatchedEventsIndex(store.db)).toBe('present');
      const plan = JSON.stringify(await store.db.prepare(`EXPLAIN QUERY PLAN ${SQL}`).all());
      expect(plan).toContain('idx_project_events_undispatched');
    }
    await store.close();
  });

  // A concurrent build that failed (a crash, a cancel) leaves an INVALID index of that name: dropped and built again.
  it.runIf(name === 'PostgreSQL')('drops an index a failed concurrent build left INVALID and builds it again', async () => {
    const store = await open();
    const projectId = (await store.createProject('P')).id;
    await record(store, projectId, 'one', 1_000);
    await record(store, projectId, 'two', 1_000);
    // A unique build over two equal values fails, leaving its index INVALID.
    await expect(store.db.exec(`CREATE UNIQUE INDEX CONCURRENTLY ${UNDISPATCHED_EVENTS_INDEX} ON project_events(type)`)).rejects.toThrow();
    expect(await indexState(store)).toEqual({ valid: false });
    expect(await ensureUndispatchedEventsIndex(store.db)).toBe('built');
    expect(await indexState(store)).toEqual({ valid: true });
    const definition = await store.db.prepare('SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ?')
      .get(UNDISPATCHED_EVENTS_INDEX) as { indexdef: string };
    expect(definition.indexdef).toMatch(/\("receivedAt", id\) WHERE/i);
    await store.close();
  });
});
