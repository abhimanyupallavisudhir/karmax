import { describe, expect, it } from 'vitest';
import { bound, NonFiniteParameterError } from '../src/store/sql.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A number that is not finite (NaN, ±Infinity) bound into a statement
 * (src/store/sql.ts `bound`). PostgreSQL refuses it for every integer column
 * ("invalid input syntax for type bigint: \"NaN\"": GET /api/activity?since=<not
 * a number>, tavya-error 581dfbd8dc215930), while SQLite silently binds NaN as
 * NULL, so `seq > NaN` matched nothing and no test on SQLite could see the bug.
 * Both backends now refuse it alike, naming the statement and the parameter.
 */
describe.each(storeBackends)('a non-finite number bound into SQL ($name)', ({ open }) => {
  it('is refused, naming the parameter and the statement, never read as NULL', async () => {
    const store = await open();
    try {
      const failure = await store.allEventsSince(Number('2026-12-25T21:00:00Z'), 300).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(NonFiniteParameterError);
      expect(String((failure as Error).message)).toMatch(/parameter 1 is NaN/);
      expect(String((failure as Error).message)).toMatch(/SELECT \* FROM events/);
      // Not a request's fault by itself: a number that reached SQL unchecked is tavya's bug (500).
      expect((failure as { status?: number }).status).toBeUndefined();
      expect(await store.allEventsSince(0, 300)).toEqual([]);
    } finally {
      await store.close();
    }
  });
});

describe('bound', () => {
  it('refuses NaN and ±Infinity, also inside an array, and passes every other value as it is', () => {
    expect(() => bound([1, NaN], 'SELECT ?, ?')).toThrow(/parameter 2 is NaN in "SELECT \?, \?"/);
    expect(() => bound([Infinity])).toThrow(NonFiniteParameterError);
    expect(() => bound([[1, -Infinity]])).toThrow(/parameter 1 is -Infinity/);
    const params = [0, -1, 1.5, 'NaN', null, undefined, 10n, true];
    expect(bound(params)).toBe(params);
  });
});
