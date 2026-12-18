import { phase } from '../util/phases.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, types, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';
import { splitStatements, translate } from './postgres-sql.mjs';
import { LiveWaits } from '../util/live-waits.js';

/** Requests one process may have admitted to the database at once, waiting
 * or running: a ceiling on memory, not the overload signal. Overload is a
 * request that waited out its bound (`DATABASE_ADMISSION_WAIT_MS`, then
 * `DatabaseQueueTimeoutError`). It was 256, and a count that low refused
 * bursts a pool serves in milliseconds (tavya-error 2b61171469404794: the
 * lifecycle sweep's steps refused in the instant something put over 256
 * statements in flight, while none had waited even 5 s for a connection). */
export const DATABASE_MAX_PENDING = 4096;

/** How long a request may wait for a connection (or a transaction for its
 * turn) before it is refused as an overload: time the process ran, not time it
 * stood still (`LiveWaits`; tavya-error 67fdc0137fcaceba). */
export const DATABASE_ADMISSION_WAIT_MS = 5_000;

/** How long opening one new connection may take before it is given up as
 * unreachable. Waiting for a free connection is `DATABASE_ADMISSION_WAIT_MS`'s. */
export const DATABASE_CONNECT_TIMEOUT_MS = 30_000;

export class DatabaseCapacityError extends Error {
  readonly status = 503;
  /** `detail`: what fills the capacity, so the caller that flooded it can be found. */
  constructor(detail?: string) {
    super(`database request capacity exceeded${detail ? `: ${detail}` : ''}`);
    this.name = 'DatabaseCapacityError';
  }
}

export class DatabaseQueueTimeoutError extends Error {
  readonly status = 503;
  /** `detail`: how long it waited and behind what, so a report names the work that held the connections. */
  constructor(detail?: string) {
    super(`database request expired before execution${detail ? `: ${detail}` : ''}`);
    this.name = 'DatabaseQueueTimeoutError';
  }
}

/** The database was out of reach — restarting, shutting down, its name not
 * resolving, the connection cut — so every statement that ran then failed
 * alike, and none of the call sites is at fault: answered 503, and one bug to
 * error reports however many places met it (`errorFingerprint`). Keeps the
 * driver's words and `code` (ECONNREFUSED, 57P01, …). */
export class DatabaseUnavailableError extends Error {
  readonly status = 503;
  readonly code?: string;
  constructor(cause: Error) {
    super(`database unavailable: ${cause.message}`);
    this.name = 'DatabaseUnavailableError';
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string') this.code = code;
  }
}

/**
 * pg-pool hears a connection's 'error' only while it is idle. One checked out
 * (a transaction, an ORM's) whose server goes away — a restart, a shutdown —
 * emits it to nobody: an uncaught exception, which ends the process (main.ts
 * lets those crash). Its own statements fail anyway, and the pool discards it
 * on release since it is no longer queryable; so every client has a listener.
 */
export function keepLostConnectionsCaught(pool: Pool): void {
  pool.on('connect', client => { client.on('error', () => { /* its statements fail with it */ }); });
}

/** A new connection's failure that says the server could not be reached at
 * all: its name not resolving, nothing listening, no route, or the server
 * refusing new sessions while it starts up or shuts down (57P03, which only a
 * connection being opened is ever sent). A statement that met one was never
 * sent, so it can always be tried again, a write as safely as a read. */
const NEVER_CONNECTED = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', '57P03']);
function neverConnected(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && NEVER_CONNECTED.has(code);
}

/** How long opening a connection waits for a database out of reach before
 * its statement fails. PostgreSQL restarting under the app (a Compose
 * recreate, a crash) is gone for ~15 s: every loop and request that met it
 * failed alike, and an agent turn that did failed whole (tavya-error
 * 7d24bf3cfe971d6f, 2026-12-09; wiki incidents/lessons). */
export const DATABASE_REACH_WAIT_MS = 30_000;

/**
 * A pool whose new connections wait out a database that cannot be reached for
 * a while (`neverConnected`), retrying with backoff up to `reachWaitMs`, and
 * then fail as before. Every use opens its connections through `connect`
 * (pg-pool's own `query` does, and Kysely's dialect), so a restart is ridden
 * out by every caller instead of failing each one. A connection that breaks
 * mid-statement is not retried: whether that statement ran is unknown.
 */
export class PatientPool extends Pool {
  private readonly reachWaitMs: number;

  constructor(config: PoolConfig & { reachWaitMs?: number }) {
    const { reachWaitMs, ...pool } = config;
    super(pool);
    this.reachWaitMs = reachWaitMs ?? DATABASE_REACH_WAIT_MS;
  }

  override connect(): Promise<PoolClient>;
  override connect(callback: (err: Error | undefined, client: PoolClient | undefined, done: (release?: any) => void) => void): void;
  override connect(callback?: (err: Error | undefined, client: PoolClient | undefined, done: (release?: any) => void) => void): Promise<PoolClient> | void {
    const connected = this.reach();
    if (!callback) return connected;
    connected.then(client => callback(undefined, client, client.release.bind(client)), error => callback(error, undefined, () => {}));
  }

  private async reach(): Promise<PoolClient> {
    const deadline = Date.now() + this.reachWaitMs;
    for (let delay = 100; ; delay = Math.min(delay * 2, 2000)) {
      try { return await super.connect(); }
      catch (error) {
        if (this.ended || this.ending || !neverConnected(error) || Date.now() + delay > deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
}

/** Socket errors on the way to the server, SQLSTATE class 08 (connection
 * exception) and 57P01–57P03 (the server shutting down, crashed, starting up). */
const UNREACHABLE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH']);
function unreachable(error: Error): boolean {
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') return UNREACHABLE.has(code) || /^08[0-9A-Z]{3}$/.test(code) || /^57P0[123]$/.test(code);
  return /^Connection terminated\b/.test(error.message); // the driver's own word for a socket that closed
}

/** What a failed statement or connection says to its caller. */
function databaseFailure(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  if (error instanceof DatabaseUnavailableError || error instanceof DatabaseQueueTimeoutError) return error; // said already
  // A pool checkout that waited out `connectionTimeoutMillis` was never
  // executed: the same retryable admission timeout as the queue's. (AsyncPostgres
  // admits no more checkouts than connections, so its pool never queues one.)
  if (/timeout exceeded when trying to connect/i.test(error.message)) return new DatabaseQueueTimeoutError();
  return unreachable(error) ? new DatabaseUnavailableError(error) : error;
}

/** Who holds a connection: its request (SQL, or a transaction) and since when. */
interface ConnectionHolder { request: string; since: number }
interface ConnectionWaiter { request: string; admit: (holder: ConnectionHolder) => void; refuse: (error: Error) => void }

/**
 * At most `capacity` connections in use, the rest of the requests waiting in
 * order, each for at most `waitMs` of the time the process ran (`LiveWaits`).
 * It, not the pool, keeps the queue, so the pool's own timer (wall-clock: a
 * frozen event loop fires it before the answers that would free a connection
 * are read) never refuses a request, and a refusal can say what held every
 * connection.
 */
class ConnectionGate {
  private readonly holders = new Set<ConnectionHolder>();
  private readonly waiters: ConnectionWaiter[] = [];
  private readonly deadlines: LiveWaits<ConnectionWaiter>;

  constructor(private readonly capacity: number, waitMs: number) {
    this.deadlines = new LiveWaits<ConnectionWaiter>(waitMs, (waiter, waitedMs) => {
      const index = this.waiters.indexOf(waiter);
      if (index < 0) return;
      this.waiters.splice(index, 1);
      waiter.refuse(new DatabaseQueueTimeoutError(this.describe(waitedMs)));
    });
  }

  get waiting(): number { return this.waiters.length; }

  acquire(request: string): Promise<ConnectionHolder> {
    if (this.holders.size < this.capacity && !this.waiters.length) return Promise.resolve(this.hold(request));
    return new Promise<ConnectionHolder>((resolve, reject) => {
      const waiter: ConnectionWaiter = { request, admit: resolve, refuse: reject };
      this.waiters.push(waiter);
      this.deadlines.add(waiter);
    });
  }

  release(holder: ConnectionHolder): void {
    if (!this.holders.delete(holder)) return;
    const next = this.waiters.shift();
    if (!next) return;
    this.deadlines.delete(next);
    next.admit(this.hold(next.request));
  }

  private hold(request: string): ConnectionHolder {
    const holder = { request, since: performance.now() };
    this.holders.add(holder);
    return holder;
  }

  /** "waited 5.0 s for one of 8 connections, held by 5× (transaction) (longest 6.2 s), 3× "SELECT …" (longest 5.1 s); 40 more waiting". */
  private describe(waitedMs: number): string {
    const now = performance.now();
    const held = new Map<string, { count: number; longest: number }>();
    for (const { request, since } of this.holders) {
      const key = request.replace(/\s+/g, ' ').trim().slice(0, 120);
      const entry = held.get(key) ?? { count: 0, longest: 0 };
      entry.count++; entry.longest = Math.max(entry.longest, now - since);
      held.set(key, entry);
    }
    const holders = [...held].sort((a, b) => b[1].longest - a[1].longest).slice(0, 3)
      .map(([request, { count, longest }]) => `${count}× ${request === '(transaction)' ? request : `"${request}"`} (longest ${seconds(longest)})`);
    return `waited ${seconds(waitedMs)} for one of ${this.capacity} connections, held by ${holders.join(', ') || 'nothing'}`
      + (this.waiters.length ? `; ${this.waiters.length} more waiting` : '');
  }
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** `running`: the statements in flight, so a callback that returns under one
 * of them can be told which (`transaction`). */
interface TransactionScope { client: PoolClient; active: boolean; pending: number; running: Set<{ sql: string }>; failure?: unknown }

/** Connections per process (`KARMAX_STORE_POOL_SIZE`, default 8). Transactions
 * use all but one (`sql.ts`). It was 4 until the 2026-10 load test: once the
 * per-socket permission reads were gone, the activity worker queued past its
 * 256-request admission bound behind 4 connections at 96 tenants while
 * PostgreSQL had 43 of 100 connections spare. Each app process (gateway,
 * worker) holds up to this many; keep the sum, Temporal's and identity's well
 * under PostgreSQL's max_connections. */
export function storePoolSize(env: NodeJS.ProcessEnv = process.env): number {
  const configured = env.KARMAX_STORE_POOL_SIZE?.trim();
  if (!configured) return 8;
  const size = Number(configured);
  if (!Number.isSafeInteger(size) || size < 1 || size > 64) throw new Error('KARMAX_STORE_POOL_SIZE must be an integer from 1 to 64');
  return size;
}

/** Bounded native asynchronous PostgreSQL access. Each transaction has its own
 * checked-out connection; unrelated requests never inherit its transaction. */
export class AsyncPostgres {
  private readonly pool: Pool;
  private readonly transactionScope = new AsyncLocalStorage<TransactionScope>();
  private closed = false;
  private pending = 0;
  /** What is admitted, by request (its SQL, or a transaction), for the
   * capacity error to name. */
  private readonly admittedRequests = new Map<string, number>();
  private readonly maxPending: number;
  readonly maxConnections: number;
  private readonly connections: ConnectionGate;

  constructor(url: string, options: { max?: number; maxPending?: number; admissionWaitMs?: number; statementTimeoutMs?: number; reachWaitMs?: number } = {}) {
    this.maxPending = options.maxPending ?? DATABASE_MAX_PENDING;
    this.maxConnections = options.max ?? storePoolSize();
    if (!Number.isSafeInteger(this.maxPending) || this.maxPending < 1
      || !Number.isSafeInteger(this.maxConnections) || this.maxConnections < 1)
      throw new Error('database pool and admission limits must be positive integers');
    this.pool = new PatientPool({ connectionString: url, max: this.maxConnections, application_name: 'karmax',
      ...(options.reachWaitMs !== undefined ? { reachWaitMs: options.reachWaitMs } : {}),
      connectionTimeoutMillis: DATABASE_CONNECT_TIMEOUT_MS, idleTimeoutMillis: 30_000,
      statement_timeout: options.statementTimeoutMs ?? 15_000,
      types: { getTypeParser: (oid, format) => oid === 20 || oid === 1700 ? Number : types.getTypeParser(oid, format) } });
    this.connections = new ConnectionGate(this.maxConnections, options.admissionWaitMs ?? DATABASE_ADMISSION_WAIT_MS);
    this.pool.on('error', error => console.error('[postgres] idle connection failed:', error.message));
    keepLostConnectionsCaught(this.pool);
  }
  /** Hold this pool to at most `max` connections from now on (an app draining
   * beside its successor, wiki planned/deploy-drain): checkouts beyond it wait,
   * and connections over it close as they idle. Never above its configured size. */
  limit(max: number): void {
    this.pool.options.max = Math.max(1, Math.min(Math.floor(max), this.maxConnections));
  }


  get stats() { return { pending: this.pending, connections: this.pool.totalCount, waiting: this.connections.waiting + this.pool.waitingCount }; }

  /** A connection of the pool for `request`, once one of `maxConnections` is free. */
  private async checkout(request: string): Promise<{ client: PoolClient; release: (error?: Error) => void }> {
    const holder = await this.connections.acquire(request);
    let client: PoolClient;
    try { client = await this.pool.connect(); }
    catch (error) { this.connections.release(holder); throw databaseFailure(error); }
    let released = false;
    return { client, release: (error) => {
      if (released) return;
      released = true;
      client.release(error);
      this.connections.release(holder);
    } };
  }

  private async admitted<T>(request: string, operation: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('database is closed');
    if (this.pending >= this.maxPending) throw new DatabaseCapacityError(this.occupants());
    this.pending++;
    this.admittedRequests.set(request, (this.admittedRequests.get(request) ?? 0) + 1);
    try { return await operation(); }
    finally {
      this.pending--;
      const left = this.admittedRequests.get(request)! - 1;
      if (left) this.admittedRequests.set(request, left); else this.admittedRequests.delete(request);
    }
  }

  /** "N requests pending, most 900× "SELECT …", …": the three most numerous. */
  private occupants(): string {
    const most = [...this.admittedRequests].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([request, count]) => `${count}× "${request.replace(/\s+/g, ' ').trim().slice(0, 120)}"`);
    return `${this.pending} requests pending${most.length ? `, most ${most.join(', ')}` : ''}`;
  }

  async query<T extends QueryResultRow = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.result<T>(sql, params)).rows;
  }

  async result<T extends QueryResultRow = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<Pick<QueryResult<T>, 'rows' | 'rowCount'>> {
    const scope = this.transactionScope.getStore();
    if (scope && !scope.active) throw new Error('transaction is already closed: a query started inside it ran after it ended (something it started was not awaited; await it, or start it once the transaction commits: afterCommit)');
    const statements = splitStatements(sql);
    if (statements.length > 1) throw new Error('query() accepts one statement; use exec() for a batch');
    const command = sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
    if (/^(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION|END|ABORT|PREPARE\s+TRANSACTION)\b/i.test(command))
      throw new Error('use transaction() for transaction control');
    const translated = translate(sql);
    if (translated.skip) return { rows: [], rowCount: 0 };
    const execute = async () => {
      try {
        return await phase('db', async () => {
          if (scope) return scope.client.query<T>(translated.sql!, translated.forcedParams ?? params);
          const { client, release } = await this.checkout(sql);
          try {
            const result = await client.query<T>(translated.sql!, translated.forcedParams ?? params);
            release();
            return result;
          } catch (error) {
            // As the pool's own query() does: a connection whose statement failed is not reused.
            release(error instanceof Error ? error : new Error(String(error)));
            throw error;
          }
        });
      } catch (error) {
        if (!scope) throw databaseFailure(error);
        // PostgreSQL aborts the transaction after any statement error, even if
        // application code catches it. Never report a silently rolled-back
        // COMMIT as a successful transaction.
        scope.failure = databaseFailure(error);
        throw scope.failure;
      }
    };
    // The outer transaction already holds one admission slot. Bound its own
    // queued statements separately so maxPending=1 still permits transactions.
    if (scope) {
      if (scope.pending >= this.maxPending) throw new DatabaseCapacityError(`${scope.pending} statements pending in one transaction`);
      scope.pending++;
      const running = { sql };
      scope.running.add(running);
      try { return await execute(); } finally { scope.pending--; scope.running.delete(running); }
    }
    return this.admitted(sql, execute);
  }

  async exec(sql: string): Promise<void> {
    for (const statement of splitStatements(sql)) await this.query(statement);
  }

  async transaction<T>(operation: () => Promise<T>): Promise<T> {
    const parent = this.transactionScope.getStore();
    if (parent) {
      if (!parent.active) throw new Error('transaction is already closed');
      return operation();
    }
    return phase('db.tx', () => this.admitted('(transaction)', async () => {
      const { client, release } = await this.checkout('(transaction)');
      const scope: TransactionScope = { client, active: true, pending: 0, running: new Set() };
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const result = await this.transactionScope.run(scope, operation);
        // Work the callback started and did not await (a listener told of the
        // change, a `void` call) runs on this transaction's connection: it
        // can neither commit under it nor be left to outlive it.
        if (scope.pending) throw new Error(`transaction callback returned with pending queries: ${[...scope.running]
          .map(({ sql }) => sql.replace(/\s+/g, ' ').trim().slice(0, 120)).join('; ')}. Something it started was not `
          + 'awaited; await it, or start it once the transaction commits (afterCommit)');
        if (scope.failure) throw scope.failure;
        scope.active = false;
        await client.query('COMMIT');
        return result;
      } catch (error) {
        scope.active = false;
        try { await client.query('ROLLBACK'); }
        catch (rollback) { broken = rollback instanceof Error ? rollback : new Error(String(rollback)); }
        throw databaseFailure(error);
      } finally { release(broken); }
    }));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }
}
