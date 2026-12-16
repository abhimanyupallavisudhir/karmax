import { afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { IdentityService } from '../src/auth/identity.js';

const url = process.env.KARMAX_TEST_POSTGRES_URL;

// DB-18 (reviews/2026-09-26): PostgreSQL restarts and server-side idle kills
// terminate the identity pool's idle connections. A pg Pool reports that as an
// 'error' event, and with no listener Node turns it into an uncaught exception
// that took tavya.io down during the 2026-09-30 password rotation.
describe.skipIf(!url)('identity store on PostgreSQL', () => {
  let identity: IdentityService | undefined;
  afterEach(async () => { await identity?.close(); identity = undefined; });

  it('survives PostgreSQL terminating its idle connections', async () => {
    identity = await IdentityService.create(':memory:', { databaseUrl: url });
    // better-auth's sessions run through this pool; a query leaves an idle connection.
    const pool = (identity as unknown as { pool: pg.Pool }).pool;
    await pool.query('SELECT 1');
    const uncaught: unknown[] = [];
    const record = (error: unknown) => { uncaught.push(error); };
    process.prependListener('uncaughtException', record);
    const admin = new pg.Client({ connectionString: url, application_name: 'karmax-test-admin' });
    await admin.connect();
    try {
      expect(pool.idleCount).toBeGreaterThan(0);
      // This pool's idle backends only: other files in this process may hold
      // 'karmax' connections, and a client checked out right now (better-auth's
      // background schema check) has no idle-error listener, so killing it is
      // not what this tests and lands in uncaughtException.
      const idle = (pool as unknown as { _idle: Array<{ client: { processID: number } }> })._idle;
      const pids = idle.map((item) => item.client.processID);
      // The pool reports each lost idle connection as an 'error' and drops it;
      // count those, since better-auth may open another connection meanwhile.
      const lost: unknown[] = [];
      pool.on('error', (error) => { lost.push(error); });
      const { rowCount } = await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = ANY($1::int[])', [pids]);
      expect(rowCount).toBe(pids.length);
      await expect.poll(() => lost.length, { timeout: 5_000 }).toBe(pids.length);
      expect(uncaught).toEqual([]);
      // The pool replaces the lost connection on the next query.
      expect((await pool.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    } finally {
      process.removeListener('uncaughtException', record);
      await admin.end();
    }
  });

  // A browsing relay signed in with a console session is re-checked by that session's id (wiki features/browsing-relay § Sign-in).
  it('reads a session’s state by id, and nothing once it ends', async () => {
    identity = await IdentityService.open(':memory:', { databaseUrl: url });
    const stamp = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    const email = `relay-${stamp}@example.test`;
    await identity.createUser({ name: `Relay ${stamp}`, email, password: 'long-fixture-password' });
    const signedIn = await identity.signIn(email, 'long-fixture-password');
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const session = await identity.session(new Headers({ cookie }));
    expect(session).toBeDefined();
    const state = await identity.sessionState(session!.session.id);
    expect(state!.expiresAt).toBeGreaterThan(Date.now());
    await identity.endSession(session!.session.id);
    expect(await identity.sessionState(session!.session.id)).toBeUndefined();
  });
});
