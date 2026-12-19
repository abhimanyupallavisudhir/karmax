/**
 * A person's relay history on the real store (SQLite always, PostgreSQL 16
 * when KARMAX_TEST_POSTGRES_URL names one): the hub writes it on every relay
 * connect and close, so the write is one read and one compare-and-set on one
 * row, bounded on every write, and two writers racing both land (task #1590).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { appendRelayEvents, deleteRelayData, latestRelayEvents, relayData, relayEvents } from '../src/platform/relays.js';
import { RELAY_EVENTS_LIMIT, type RelayEvent } from '../src/domain/browsing-relay.js';
import { importBackends, ownDatabase } from './helpers/own-database.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanups.splice(0)) await step(); });

const event = (at: number, n: number, kind: RelayEvent['event'] = 'online'): RelayEvent =>
  ({ at, event: kind, relay: `r${n}`, label: 'ThinkPad', version: 'cli 1.4.22', kind: 'cli' });

describe.each(importBackends)('relay history on $name', ({ url }) => {
  it('appends, bounds to the newest 200 within 30 days, survives racing writers, reads the latest per person, and is erased with the account', async () => {
    const store = await Store.create(await ownDatabase(url, cleanups), { hosted: url !== ':memory:' });
    cleanups.unshift(() => store.close());
    const now = Date.UTC(2026, 11, 18, 21);
    await appendRelayEvents(store, 'ada', [event(now - 31 * 86_400_000, 0)], now);
    for (let i = 1; i <= RELAY_EVENTS_LIMIT + 20; i += 10)
      await appendRelayEvents(store, 'ada', Array.from({ length: 10 }, (_, j) => event(now - 1000 + i + j, i + j)), now);
    const kept = await relayEvents(store, 'ada', now);
    expect(kept).toHaveLength(RELAY_EVENTS_LIMIT);
    expect(kept.map((e) => e.relay)).not.toContain('r0');
    expect(kept.at(-1)!.relay).toBe('r220');

    // Five writers at once (the hub's chain is one writer; an old process may still be closing as the new one starts).
    await Promise.all(Array.from({ length: 5 }, (_, i) => appendRelayEvents(store, 'bob', [event(now + i, i)], now)));
    expect((await relayEvents(store, 'bob', now)).map((e) => e.relay).sort()).toEqual(Array.from({ length: 5 }, (_, i) => `r${i}`).sort());

    await appendRelayEvents(store, 'bob', [event(now + 100, 99, 'closed')], now);
    expect((await latestRelayEvents(store)).map(({ owner, event: e }) => [owner, e.relay, e.event]).sort())
      .toEqual([['ada', 'r220', 'online'], ['bob', 'r99', 'closed']]);
    expect((await relayData(store, 'bob')).history).toHaveLength(6);

    await deleteRelayData(store, 'ada');
    expect(await relayEvents(store, 'ada', now)).toEqual([]);
    expect(await relayEvents(store, 'bob', now)).toHaveLength(6);
  });
});
