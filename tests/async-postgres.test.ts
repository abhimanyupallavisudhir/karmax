import { afterEach, describe, expect, it, vi } from 'vitest';
import net from 'node:net';
import { Pool } from 'pg';
import { AsyncPostgres, DatabaseUnavailableError, keepLostConnectionsCaught, PatientPool } from '../src/store/async-sql.js';

const url = process.env.KARMAX_TEST_POSTGRES_URL;
describe.skipIf(!url)('native asynchronous PostgreSQL', () => {
  let db: AsyncPostgres;
  afterEach(async () => { await db?.close(); });

  // `deploy/karmax doctor` and operators reading pg_stat_activity tell the
  // app's sessions from psql, pg_dump and backups by this name.
  it('names its sessions after the app', async () => {
    db = new AsyncPostgres(url!, { max: 1 });
    expect(await db.query("SELECT current_setting('application_name') AS name")).toEqual([{ name: 'karmax' }]);
  });

  it('keeps timers and independent queries responsive while a query is sleeping', async () => {
    db = new AsyncPostgres(url!, { max: 2 });
    let timerFired = false;
    let finished = false;
    const slow = db.query('SELECT pg_sleep(0.3)').then(() => { finished = true; });
    await new Promise(resolve => setTimeout(() => { timerFired = true; resolve(undefined); }, 20));
    expect(timerFired).toBe(true);
    expect(finished).toBe(false);
    expect(await db.query('SELECT 42 AS answer')).toEqual([{ answer: 42 }]);
    expect(finished).toBe(false);
    await slow;
  });

  it('pins nested transactions, rolls back failures, and isolates concurrent callers', async () => {
    db = new AsyncPostgres(url!, { max: 2 });
    const table = `async_fixture_${process.pid}`;
    await db.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`);
    try {
      await expect(db.transaction(async () => {
        await db.query(`INSERT INTO ${table} (id) VALUES (?)`, [1]);
        await db.transaction(async () => { await db.query(`INSERT INTO ${table} (id) VALUES (?)`, [2]); });
        throw new Error('abort');
      })).rejects.toThrow('abort');
      expect(await db.query(`SELECT * FROM ${table}`)).toEqual([]);
      const transactions = await Promise.all([0, 1].map(() => db.transaction(async () => {
        const [before] = await db.query<{ id: number }>('SELECT txid_current() AS id');
        await db.query('SELECT pg_sleep(0.02)');
        const [after] = await db.query<{ id: number }>('SELECT txid_current() AS id');
        expect(after!.id).toBe(before!.id);
        return before!.id;
      })));
      expect(new Set(transactions).size).toBe(2);
    } finally { await db.exec(`DROP TABLE ${table}`); }
  });

  it('allows a transaction at minimum capacity and refuses raw transaction control', async () => {
    db = new AsyncPostgres(url!, { max: 1, maxPending: 1 });
    await db.transaction(async () => {
      expect(await db.query('SELECT 7 AS value')).toEqual([{ value: 7 }]);
      await db.transaction(async () => { await db.query('SELECT 1'); });
    });
    await expect(db.exec('BEGIN')).rejects.toThrow('use transaction()');
    await expect(db.query('/* comment */ BEGIN')).rejects.toThrow('use transaction()');
    await expect(db.query('SELECT 1; BEGIN')).rejects.toThrow('one statement');
    expect(db.stats.pending).toBe(0);
  });

  it('rejects a query escaping a completed transaction context', async () => {
    db = new AsyncPostgres(url!);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let escaped!: Promise<unknown>;
    await db.transaction(async () => {
      escaped = gate.then(() => db.query('SELECT 1'));
      await db.query('SELECT 1');
    });
    const rejected = expect(escaped).rejects.toThrow('transaction is already closed');
    release();
    await rejected;
    expect(await db.query('SELECT 1 AS ok')).toEqual([{ ok: 1 }]);
  });

  // tavya-error cb701a5d3ee7fe2e: the error said only "pending queries"; it
  // names what was still running, and what to do, so the next one is found at once.
  it('refuses to commit under a query the callback did not await, naming it', async () => {
    db = new AsyncPostgres(url!);
    let detached!: Promise<unknown>;
    const committed = db.transaction(async () => {
      // Queued behind the awaited statement, as a listener's lookup is.
      detached = Promise.resolve().then(() => db.query('SELECT pg_sleep(0.2) AS unawaited_lookup'));
      await db.query('SELECT 1');
    });
    await expect(committed).rejects.toThrow(/^transaction callback returned with pending queries: SELECT pg_sleep\(0\.2\) AS unawaited_lookup\. .*afterCommit/);
    await detached.catch(() => undefined);
    expect(await db.query('SELECT 1 AS ok')).toEqual([{ ok: 1 }]);
  });

  it('does not report success when the callback catches a PostgreSQL statement error', async () => {
    db = new AsyncPostgres(url!);
    await expect(db.transaction(async () => {
      await db.query('SELECT * FROM missing_async_fixture').catch(() => undefined);
      return 'would otherwise appear committed';
    })).rejects.toThrow('missing_async_fixture');
    expect(await db.query('SELECT 1 AS ok')).toEqual([{ ok: 1 }]);
  });

  it('sizes the pool from KARMAX_STORE_POOL_SIZE, and transactions use all but one connection', async () => {
    const { storePoolSize } = await import('../src/store/async-sql.js');
    expect(storePoolSize({})).toBe(8);
    expect(storePoolSize({ KARMAX_STORE_POOL_SIZE: '12' })).toBe(12);
    for (const bad of ['0', '65', '2.5', 'many']) expect(() => storePoolSize({ KARMAX_STORE_POOL_SIZE: bad })).toThrow('KARMAX_STORE_POOL_SIZE');
    db = new AsyncPostgres(url!);
    expect(db.maxConnections).toBe(8);
  });

  // tavya-error 2b61171469404794 (2026-12-13 11:05:50 UTC): something in the
  // gateway put more than 256 statements in flight at once, which 8
  // connections serve in milliseconds; every statement meeting that instant
  // was refused at once, the lifecycle sweep's four steps among them. No
  // statement had waited even the pool's 5 s, so the database was never
  // short: only the count was. A burst waits its turn; only a wait that
  // outlasts its bound, or a backlog no wait could serve, is refused.
  it('serves a burst of statements far beyond the pool, instead of refusing all but the first 256', async () => {
    db = new AsyncPostgres(url!, { max: 2 });
    const burst = await Promise.all(Array.from({ length: 1_000 }, (_, i) => db.query<{ n: number }>('SELECT ?::int AS n', [i])));
    expect(burst.map(rows => rows[0]!.n)).toEqual(Array.from({ length: 1_000 }, (_, i) => i));
    expect(db.stats.pending).toBe(0);
  });

  it('refuses a statement that waited out its admission bound for a connection', async () => {
    db = new AsyncPostgres(url!, { max: 1, admissionWaitMs: 200 });
    const slow = db.query('SELECT pg_sleep(0.6)');
    await expect(db.query('SELECT 1')).rejects.toMatchObject({ name: 'DatabaseQueueTimeoutError', status: 503 });
    await slow;
    expect(await db.query('SELECT 1 AS ok')).toEqual([{ ok: 1 }]);
  });

  // tavya-error 67fdc0137fcaceba (2026-12-18 21:14:23 UTC): right after a
  // boot the gateway's event loop stood still for ~11 s. The pool's 5 s wait
  // was a plain timer, which fires as the loop comes back, before the answers
  // that free a connection are read: every statement queued then was refused
  // as "expired before execution" (the lifecycle sweep's runner leases,
  // startup maintenance, the repair-task installer), though the database was
  // idle. A wait is charged only for time the process ran.
  it('serves a statement queued for a connection while the event loop stood still past its wait', async () => {
    db = new AsyncPostgres(url!, { max: 1, admissionWaitMs: 300 });
    const busy = db.query('SELECT pg_sleep(0.05)');
    const queued = db.query<{ ok: number }>('SELECT 1 AS ok');
    const end = Date.now() + 900;
    while (Date.now() < end) { /* a synchronous step holds the loop past the wait */ }
    expect(await queued).toEqual([{ ok: 1 }]);
    await busy;
    const inTransaction = db.transaction(async () => { await db.query('SELECT pg_sleep(0.05)'); });
    const transaction = db.transaction(async () => db.query<{ ok: number }>('SELECT 2 AS ok'));
    const until = Date.now() + 900;
    while (Date.now() < until) { /* again, for a transaction's connection */ }
    expect(await transaction).toEqual([{ ok: 2 }]);
    await inTransaction;
  });

  // A wait that really ran out says what held the connections, so the report
  // names the work to look at (slow statements, transactions held open).
  it('names what held the connections when a wait runs out', async () => {
    db = new AsyncPostgres(url!, { max: 1, admissionWaitMs: 300 });
    const slow = db.query('SELECT pg_sleep(0.8) AS slow');
    const refused = await db.query('SELECT 1').then(() => undefined, (error: unknown) => error as Error);
    expect(refused).toMatchObject({ name: 'DatabaseQueueTimeoutError', status: 503 });
    expect(refused!.message).toMatch(/^database request expired before execution: waited 0\.[345] s for one of 1 connections, held by 1× "SELECT pg_sleep\(0\.8\) AS slow" \(longest 0\.[345] s\)$/);
    await slow;
  });

  // When the ceiling is reached the error says what filled it, so the
  // caller that flooded the process is found from the report alone.
  it('names the statements that fill the ceiling when it refuses one', async () => {
    db = new AsyncPostgres(url!, { max: 1, maxPending: 3 });
    const flood = [db.query('SELECT pg_sleep(0.1) AS flood'), db.query('SELECT pg_sleep(0.1) AS flood'), db.query('SELECT 2 AS other')];
    const refused = await db.query('SELECT 1').then(() => undefined, (error: unknown) => error as Error);
    expect(refused).toMatchObject({ name: 'DatabaseCapacityError', status: 503 });
    expect(refused!.message).toMatch(/^database request capacity exceeded: 3 requests pending, most 2× "SELECT pg_sleep\(0\.1\) AS flood"/);
    await Promise.all(flood);
  });

  it('bounds admission and releases capacity after failures', async () => {
    db = new AsyncPostgres(url!, { max: 1, maxPending: 1 });
    const slow = db.query('SELECT pg_sleep(0.1)');
    await expect(db.query('SELECT 1')).rejects.toThrow('capacity exceeded');
    await slow;
    await expect(db.query('SELECT * FROM missing_async_fixture')).rejects.toThrow();
    expect(await db.query('SELECT 1 AS ok')).toEqual([{ ok: 1 }]);
  });
});

// A database out of reach fails every call site alike: what each meets says so,
// in one error the gateway answers 503 and error reports count as one bug.
describe('a database out of reach', () => {
  let db: AsyncPostgres;
  afterEach(async () => { await db?.close(); });

  it('is DatabaseUnavailableError, keeping what the driver said, once its wait is over', async () => {
    db = new AsyncPostgres('postgres://nobody:nothing@127.0.0.1:1/none', { max: 1, reachWaitMs: 400 });
    const started = Date.now();
    const refused = await db.query('SELECT 1').catch((error: unknown) => error);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(refused).toBeInstanceOf(DatabaseUnavailableError);
    expect(refused).toMatchObject({ name: 'DatabaseUnavailableError', status: 503, code: 'ECONNREFUSED' });
    expect((refused as Error).message).toMatch(/^database unavailable: .*ECONNREFUSED/);
    await expect(db.transaction(async () => db.query('SELECT 1'))).rejects.toBeInstanceOf(DatabaseUnavailableError);
  });

  // PostgreSQL restarting under the app (tavya-error 7d24bf3cfe971d6f): the
  // statements that met it waited instead of failing. Its port is a proxy here,
  // closed (connection refused, as while the server is down) until it opens.
  it.skipIf(!url)('waits out a server that comes back, for statements and transactions alike', async () => {
    const target = new URL(url!);
    const proxy = net.createServer(client => {
      const server = net.connect(Number(target.port || 5432), target.hostname);
      client.pipe(server).pipe(client);
      client.on('error', () => server.destroy()); server.on('error', () => client.destroy());
    });
    const port = await new Promise<number>(resolve => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as net.AddressInfo; probe.close(() => resolve(port));
      });
    });
    const through = new URL(url!); through.hostname = '127.0.0.1'; through.port = String(port);
    db = new AsyncPostgres(through.href, { max: 2, reachWaitMs: 10_000 });
    const identity = new PatientPool({ connectionString: through.href, max: 1, reachWaitMs: 10_000 });
    try {
      const started = Date.now();
      const read = db.query('SELECT 1 AS one');
      const written = db.transaction(async () => db.query('SELECT 2 AS two'));
      const checkedOut = identity.connect();
      const viaCallback = new Promise<unknown>((resolve, reject) =>
        identity.query('SELECT 3 AS three', (error, result) => error ? reject(error) : resolve(result.rows)));
      await new Promise(resolve => setTimeout(resolve, 700));
      await new Promise<void>(resolve => proxy.listen(port, '127.0.0.1', resolve));
      expect(await read).toEqual([{ one: 1 }]);
      expect(await written).toEqual([{ two: 2 }]);
      const client = await checkedOut;
      expect((await client.query('SELECT 4 AS four')).rows).toEqual([{ four: 4 }]);
      client.release();
      expect(await viaCallback).toEqual([{ three: 3 }]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(700);
    } finally {
      await identity.end();
      await db.close();
      await new Promise(resolve => proxy.close(resolve));
    }
  });

  it.skipIf(!url)('never ends the process when it goes away under a connection someone holds', async () => {
    // What an ORM's transaction does with a pool (the identity store's better-auth): check a client out.
    const pool = new Pool({ connectionString: url!, max: 1 });
    keepLostConnectionsCaught(pool);
    const uncaught = vi.fn();
    process.prependListener('uncaughtException', uncaught);
    try {
      const client = await pool.connect();
      await expect(client.query('SELECT pg_terminate_backend(pg_backend_pid())')).rejects.toMatchObject({ code: '57P01' });
      await new Promise(resolve => setTimeout(resolve, 200));
      client.release();
      expect((await pool.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    } finally { process.removeListener('uncaughtException', uncaught); await pool.end(); }
    expect(uncaught).not.toHaveBeenCalled();
  });

  it.skipIf(!url)('is so when the server ends the connection, and nothing else is', async () => {
    db = new AsyncPostgres(url!, { max: 1 });
    // What a restart or shutdown does to a session: 57P01, "terminating connection due to administrator command".
    await expect(db.query('SELECT pg_terminate_backend(pg_backend_pid())')).rejects.toMatchObject({ name: 'DatabaseUnavailableError', code: '57P01' });
    // A transaction's connection is the pool's no longer: its socket closing must not be an
    // uncaught 'error' event, which ends the process (main.ts lets uncaught exceptions crash).
    const uncaught = vi.fn();
    process.prependListener('uncaughtException', uncaught);
    try {
      await expect(db.transaction(async () => { await db.query('SELECT pg_terminate_backend(pg_backend_pid())'); }))
        .rejects.toMatchObject({ name: 'DatabaseUnavailableError', code: '57P01' });
      await new Promise(resolve => setTimeout(resolve, 200));
    } finally { process.removeListener('uncaughtException', uncaught); }
    expect(uncaught).not.toHaveBeenCalled();
    // The pool replaces the connection, and a statement's own error stays its own.
    expect(await db.query('SELECT 42 AS answer')).toEqual([{ answer: 42 }]);
    const wrong = await db.query('SELECT * FROM no_such_table_here').catch((error: unknown) => error);
    expect(wrong).not.toBeInstanceOf(DatabaseUnavailableError);
    expect(wrong).toMatchObject({ code: '42P01' });
  });
});
