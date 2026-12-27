import path from 'node:path';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { AsyncPostgres } from './async-sql.js';
import { DatabaseQueue } from './database-queue.js';
import { splitStatements } from './postgres-sql.mjs';
import { countStoreFailure, countStoreRetry, observeStore } from './transaction-metrics.js';
import { transactionAttempts } from './transaction-effects.js';
export { noteExternalEffect } from './transaction-effects.js';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
export interface SqlRunResult { changes: number | bigint; lastInsertRowid: number | bigint }
export interface SqlStatement {
  run(...params: any[]): Promise<SqlRunResult>;
  get(...params: any[]): Promise<unknown>;
  all(...params: any[]): Promise<unknown[]>;
}
export interface SqlDatabase {
  readonly dialect: 'sqlite' | 'postgres';
  readonly stats: { pending: number; connections: number; waiting: number };
  prepare(sql: string): SqlStatement;
  exec(sql: string): Promise<void>;
  result(sql: string, params: unknown[]): Promise<{ rows: unknown[]; changes?: number | bigint; lastInsertRowid?: number | bigint }>;
  transaction<T>(operation: () => Promise<T>): Promise<T>;
  /** Exclusive locks on named entities (`<domain>:<id>`), held until the
   * surrounding transaction ends. On PostgreSQL, transactions otherwise run
   * concurrently under READ COMMITTED: a compound read-modify-write whose
   * invariant spans rows (a count against a cap, uniqueness no constraint
   * enforces, an ordering) locks the entity that owns the invariant before
   * reading it. Take them before any row lock, coarsest first, in the order
   * of `STORE_LOCK_ORDER` (store/db.ts); a key already held is free. A no-op
   * on SQLite, whose writers are serialized. */
  lock(...keys: string[]): Promise<void>;
  inTransaction(): boolean;
  afterCommit(operation: () => unknown): void;
  /** Hold the connection pool to at most `max` (PostgreSQL; a no-op on SQLite). */
  limitConnections?(max: number): void;
  close(): Promise<void>;
}
interface Scope { active: boolean; rollback: boolean; afterCommit: Array<() => unknown>; locks: Set<string>; external: boolean }
/** Re-runs of an outermost PostgreSQL transaction aborted by a deadlock
 * (40P01) or serialization failure (40001); the rolled-back attempt left
 * nothing behind, and afterCommit callbacks run only for the one that commits. */
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 10;
const retryable = (error: unknown) => ['40P01', '40001'].includes(String((error as { code?: unknown })?.code));
/** The former installation-wide write lock, kept as a kill switch for one
 * release: `KARMAX_STORE_GLOBAL_LOCK=1` serializes every PostgreSQL Store
 * transaction again (in-process queue plus one advisory key across processes),
 * in case production finds an invariant the per-entity locks missed. */
const GLOBAL_LOCK_KEY = 1262572115;

/**
 * What a NUL (U+0000) in a bound string is stored as: U+2400 (␀), visible where
 * it was. PostgreSQL's text refuses NUL outright ("invalid byte sequence for
 * encoding UTF8: 0x00" — a shell step's output that held one failed every
 * history read of its task and of each fork of it), and SQLite cuts text at it.
 * Every statement of both backends binds through `bound`, so no write stores
 * one raw and none fails or loses the rest of the text over one. Text inside
 * JSON is unaffected: JSON.stringify writes NUL as the escape `\u0000`.
 */
export const NUL_STANDIN = '\u2400';
const withoutNul = (value: unknown): unknown => typeof value === 'string' ? (value.includes('\u0000') ? value.replaceAll('\u0000', NUL_STANDIN) : value)
  : Array.isArray(value) ? value.map(withoutNul) : value;
export function bound<T>(params: T[], sql?: string): T[] {
  params.forEach((value, index) => refuseNonFinite(value, index, sql));
  return params.some((value) => typeof value === 'string' ? value.includes('\u0000') : Array.isArray(value)) ? params.map(withoutNul) as T[] : params;
}

/**
 * A number that is not finite (NaN, ±Infinity) bound into a statement. It is
 * never a value anyone meant to store or compare: it is a number that reached
 * SQL unchecked (`Number("2026-12-25")` from a query string, a sum over a
 * missing field). PostgreSQL refuses it for every integer column ("invalid
 * input syntax for type bigint: \"NaN\"", tavya-error 581dfbd8dc215930) while
 * SQLite binds NaN as NULL, so `seq > NaN` matched nothing and a write lost
 * its value: the same bug failed only in production. `bound` refuses it on
 * both, naming the statement and parameter. It is tavya's bug (a 500): input
 * a caller sent is checked where it is read (src/gateway/query-params.ts).
 */
export class NonFiniteParameterError extends Error {
  constructor(readonly value: number, readonly position: number, sql?: string) {
    super(`parameter ${position} is ${value} in ${sql ? `"${sql.replace(/\s+/g, ' ').trim().slice(0, 160)}"` : 'a statement'}: a number bound into SQL must be finite`);
    this.name = 'NonFiniteParameterError';
  }
}
function refuseNonFinite(value: unknown, index: number, sql?: string): void {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new NonFiniteParameterError(value, index + 1, sql);
  if (Array.isArray(value)) for (const item of value) refuseNonFinite(item, index, sql);
}
/** JSON text for a column PostgreSQL reads as jsonb (tasks.params and
 * "lastView", events.payload): a NUL as ␀, as in text columns, and half of a
 * surrogate pair (text cut inside an emoji) as U+FFFD. JSON.stringify writes
 * both as escapes jsonb refuses, so a patch of such a prompt failed on
 * PostgreSQL ("unsupported Unicode escape sequence") while SQLite kept it:
 * written this way, both store the same, and PostgreSQL's check of tasks'
 * columns (Store.migrateJsonChecks) never refuses the store's own writes. */
export function jsonText(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === 'string' ? storableString(item) : item);
}
/** Text columns PostgreSQL checks as jsonb whenever they are written (a trigger,
 * Store.migrateJsonChecks), so that reads cast them plainly. */
export const CHECKED_JSON_COLUMNS: Record<string, readonly string[]> = { tasks: ['params', 'lastView'] };
/** An escape jsonb refuses (a NUL, or any surrogate half), not after an escaped backslash. */
const REFUSED_ESCAPE = /(?<!\\)(?:\\\\)*\\u(?:0000|[dD][89a-fA-F])/;
/** JSON text as jsonText writes it, for text written before (an old row, a
 * legacy import): unchanged unless it holds an escape jsonb refuses, else
 * parsed and written again (a NUL as ␀, a lone half as U+FFFD; a whole pair
 * as its character). Text that is not JSON stays as it is. */
export function storableJsonText(text: string): string {
  if (!REFUSED_ESCAPE.test(text)) return text;
  try { return jsonText(JSON.parse(text)); } catch { return text; }
}
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function storableString(value: string): string {
  const free = value.includes('\u0000') ? value.replaceAll('\u0000', NUL_STANDIN) : value;
  return /[\uD800-\uDFFF]/.test(free) ? free.replace(LONE_SURROGATE, '\uFFFD') : free;
}
export const globalStoreLock = (): boolean => /^(?:1|true|on)$/i.test(process.env.KARMAX_STORE_GLOBAL_LOCK ?? '');
class AsyncDatabase implements SqlDatabase {
  readonly dialect: 'sqlite' | 'postgres';
  readonly native?: DatabaseSyncType;
  private postgres?: AsyncPostgres;
  private scope = new AsyncLocalStorage<Scope>();
  private queue: DatabaseQueue;
  private closed = false;
  private closing = false;
  /** Whether PostgreSQL transactions serialize under the global lock. */
  private readonly serialized: boolean;
  get stats() {
    const pool = this.postgres?.stats ?? { pending: 0, connections: 0, waiting: 0 };
    return {
      connections: pool.connections,
      pending: this.postgres ? pool.pending + this.queue.waiting : this.queue.pending,
      waiting: pool.waiting + this.queue.waiting,
    };
  }
  private async enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed || this.closing) throw new Error('database is closed');
    return this.queue.enqueue(operation);
  }
  constructor(target: string, options?: { readOnly?: boolean }) {
    this.dialect = isPostgresTarget(target) ? 'postgres' : 'sqlite';
    this.serialized = this.dialect === 'postgres' && globalStoreLock();
    if (this.dialect === 'postgres') this.postgres = new AsyncPostgres(target);
    else this.native = options ? new DatabaseSync(target, options) : new DatabaseSync(target);
    // PostgreSQL transactions run concurrently, each on a pooled connection,
    // but never on the last one: transactions waiting on an entity lock must
    // not starve every other request's reads. SQLite (and the kill switch)
    // admit one at a time.
    this.queue = new DatabaseQueue({ concurrency: this.postgres && !this.serialized
      ? Math.max(1, this.postgres.maxConnections - 1) : 1 });
  }
  /** Hold a PostgreSQL pool to at most `max` connections (see AsyncPostgres.limit); SQLite has one. */
  limitConnections(max: number): void { this.postgres?.limit(max); }
  private async access<T>(operation: () => Promise<T>): Promise<T> {
    const scope = this.scope.getStore();
    if (this.closed || (this.closing && !scope?.active)) throw new Error('database is closed');
    if (scope && !scope.active) throw Error('transaction is already closed: a query started inside it ran after it ended (something it started was not awaited; await it, or start it once the transaction commits: afterCommit)');
    if (this.postgres || scope) return operation();
    return this.enqueue(operation);
  }
  async result(sql: string, raw: unknown[]) {
    const params = bound(raw, sql);
    return this.access(async () => {
      if (this.postgres) {
        const result = await this.postgres.result(sql, params);
        return { rows: result.rows, changes: result.rowCount ?? 0 };
      }
      const statement = this.native!.prepare(sql);
      if (statement.columns().length) return { rows: statement.all(...params as import('node:sqlite').SQLInputValue[]) };
      return { rows: [], ...statement.run(...params as import('node:sqlite').SQLInputValue[]) };
    });
  }
  prepare(sql: string): SqlStatement {
    return {
      run: (...raw) => this.access(async () => {
        const params = bound(raw, sql);
        if (!this.postgres) return this.native!.prepare(sql).run(...params);
        const result = await this.postgres.result(sql, params);
        return { changes: result.rowCount ?? 0, lastInsertRowid: Number(result.rows[0]?.seq ?? 0) };
      }),
      get: (...raw) => this.access(async () => { const params = bound(raw, sql); return this.postgres ? (await this.postgres.query(sql, params))[0] : this.native!.prepare(sql).get(...params); }),
      all: (...raw) => this.access(async () => { const params = bound(raw, sql); return this.postgres ? this.postgres.query(sql, params) : this.native!.prepare(sql).all(...params); }),
    };
  }
  async exec(sql: string): Promise<void> {
    for (const statement of splitStatements(sql)) {
      if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(statement.trim())) {
        const scope = this.scope.getStore();
        if (!scope?.active) throw Error('use transaction() for transaction control');
        if (/^ROLLBACK\b/i.test(statement.trim())) scope.rollback = true;
        continue;
      }
      await this.access(async () => { if (this.postgres) await this.postgres.exec(statement); else this.native!.exec(statement); });
    }
  }
  afterCommit(operation: () => unknown): void {
    const scope = this.scope.getStore();
    if (scope) {
      if (!scope.active) throw new Error('transaction is already closed');
      scope.afterCommit.push(operation);
    } else this.dispatchAfterCommit([operation]);
  }
  private dispatchAfterCommit(operations: Array<() => unknown>): void {
    this.scope.exit(() => {
      for (const operation of operations) {
        queueMicrotask(() => {
          void Promise.resolve().then(operation).catch(error => console.error('[store] after-commit callback failed:', error));
        });
      }
    });
  }
  inTransaction(): boolean { return this.scope.getStore()?.active === true; }
  async lock(...keys: string[]): Promise<void> {
    const scope = this.scope.getStore();
    if (!scope?.active) throw new Error('lock() must run inside a transaction');
    if (!this.postgres || this.serialized) return;
    for (const key of keys) {
      if (scope.locks.has(key)) continue;
      const started = performance.now();
      await this.postgres.query('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [key]);
      observeStore('entityLock', started);
      scope.locks.add(key);
    }
  }
  async transaction<T>(operation: () => Promise<T>): Promise<T> {
    const inherited = this.scope.getStore();
    if (inherited) {
      if (!inherited.active) throw Error('transaction is already closed');
      return operation();
    }
    const requested = performance.now();
    const attempt = async (scope: Scope) => {
      const rollback = new Error('transaction requested rollback');
      let result!: T;
      let opened = 0;
      const work = async () => {
        opened = performance.now();
        observeStore('admission', requested);
        try {
          result = await transactionAttempts.run(scope, () => this.scope.run(scope, operation));
          if (scope.rollback) throw rollback;
          return result;
        } finally { scope.active = false; }
      };
      try {
        try {
          if (this.postgres) {
            const value = await this.postgres.transaction(async () => {
              if (this.serialized) {
                const started = performance.now();
                await this.postgres!.query(`SELECT pg_advisory_xact_lock(${GLOBAL_LOCK_KEY})`);
                observeStore('globalLock', started);
              }
              return work();
            });
            this.dispatchAfterCommit(scope.afterCommit);
            return value;
          }
          this.native!.exec('BEGIN IMMEDIATE');
          try { const value = await work(); this.native!.exec('COMMIT'); this.dispatchAfterCommit(scope.afterCommit); return value; }
          catch (error) { this.native!.exec('ROLLBACK'); throw error; }
        } finally { if (opened) observeStore('duration', opened); }
      } catch (error) {
        if (error === rollback) return result;
        countStoreFailure(error);
        throw error;
      }
    };
    const run = async () => {
      for (let retry = 0; ; retry++) {
        const scope: Scope = { active: true, rollback: false, afterCommit: [], locks: new Set(), external: false };
        try { return await attempt(scope); }
        catch (error) {
          if (!this.postgres || !retryable(error)) throw error;
          if (scope.external) { countStoreRetry('unsafe'); throw error; }
          if (retry >= MAX_RETRIES) { countStoreRetry('exhausted'); throw error; }
          countStoreRetry('retried');
          // Jittered exponential backoff, so the two sides of a deadlock do not meet again.
          await new Promise(resolve => setTimeout(resolve, Math.random() * RETRY_BASE_MS * 2 ** retry));
        }
      }
    };
    return this.enqueue(run);
  }
  async close(): Promise<void> {
    this.closing = true;
    await this.queue.close();
    this.closed = true;
    if (this.postgres) await this.postgres.close(); else this.native!.close();
  }
}
export function isPostgresTarget(target: string): boolean { return /^postgres(?:ql)?:\/\//i.test(target); }
// Store and Identity open the same PostgreSQL target independently. Reusing the
// backend also reuses its transaction context: a nested service call must not
// take a second connection and wait on its own advisory lock. Each caller owns
// a reference, so closing one service cannot close another service's database.
const databases = new Map<string | symbol, { db: AsyncDatabase; references: number }>();
export function openSqlDatabase(target: string, options?: { readOnly?: boolean }): SqlDatabase {
  const key = target === ':memory:' ? Symbol('memory')
    : `${isPostgresTarget(target) ? new URL(target).href : path.resolve(target)}:${options?.readOnly === true}`;
  let shared = databases.get(key);
  if (!shared) {
    shared = { db: new AsyncDatabase(target, options), references: 0 };
    // Independent in-memory databases never need a shared registry entry.
    // Keeping them there would retain abandoned test/ephemeral stores forever.
    if (typeof key === 'string') databases.set(key, shared);
  }
  shared.references++;
  const backend = shared;
  let closed = false;
  const check = () => { if (closed) throw new Error('database handle is closed'); };
  return {
    dialect: backend.db.dialect,
    get stats() { return backend.db.stats; },
    prepare(sql) {
      check();
      const statement = backend.db.prepare(sql);
      return {
        async run(...params) { check(); return statement.run(...params); },
        async get(...params) { check(); return statement.get(...params); },
        async all(...params) { check(); return statement.all(...params); },
      };
    },
    async exec(sql) { check(); return backend.db.exec(sql); },
    async result(sql, params) { check(); return backend.db.result(sql, params); },
    async transaction(operation) { check(); return backend.db.transaction(operation); },
    async lock(...keys) { check(); return backend.db.lock(...keys); },
    inTransaction() { check(); return backend.db.inTransaction(); },
    afterCommit(operation) { check(); backend.db.afterCommit(operation); },
    async close() {
      if (closed) return;
      if (backend.db.inTransaction()) throw new Error('cannot close a database handle inside a transaction');
      closed = true;
      if (--backend.references === 0) {
        databases.delete(key);
        await backend.db.close();
      }
    },
  };
}
