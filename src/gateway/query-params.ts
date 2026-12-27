import { ValidationError } from '../platform/errors.js';

export interface QueryNumberOptions {
  /** A whole number (the default: cursors, limits, offsets, times in ms), or any finite number. */
  integer?: boolean;
  min?: number;
  max?: number;
}

/**
 * A number from a request's query string: `undefined` when absent or empty,
 * else a finite number (a safe integer unless `integer: false`) within
 * [min, max], or a ValidationError (400) naming the parameter and what it
 * expects. Never `Number()` of a raw parameter: anything that is not a
 * number becomes NaN, which PostgreSQL refuses for every integer column and
 * SQLite reads as NULL (`GET /api/activity?since=2026-12-25T21:00:00Z`,
 * tavya-error 581dfbd8dc215930). tests/gateway-query-numbers.test.ts keeps
 * every gateway route on this.
 */
export function queryNumber(params: URLSearchParams, name: string, options: QueryNumberOptions = {}): number | undefined {
  const raw = params.get(name)?.trim();
  if (!raw) return undefined;
  const integer = options.integer ?? true;
  const value = Number(raw);
  if (integer ? !Number.isSafeInteger(value) : !Number.isFinite(value))
    throw new ValidationError(`${name} must be ${integer ? 'a whole number' : 'a number'}, not "${raw.slice(0, 80)}"`);
  if (options.min !== undefined && value < options.min) throw new ValidationError(`${name} must be at least ${options.min}`);
  if (options.max !== undefined && value > options.max) throw new ValidationError(`${name} must be at most ${options.max}`);
  return value;
}
