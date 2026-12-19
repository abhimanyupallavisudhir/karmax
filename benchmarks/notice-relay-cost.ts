/**
 * What the change-notice relay (src/gateway/notice-relay.ts, wiki
 * planned/deploy-drain) costs the database of an installation with one app,
 * the drain switch off: with the relay always on (as first built) and with it
 * on only beside another app (now). A real gateway on PostgreSQL takes N
 * writes (Status updates, each one change notice), then idles.
 *
 *   KARMAX_BENCH_POSTGRES_URL=postgres://… npx tsx benchmarks/notice-relay-cost.ts [writes] [idleSeconds]
 *
 * Prints, per mode: change_notices rows written, the relay's statements, and
 * the WAL (pg_current_wal_lsn) of the writes and of the idle time.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';

const url = process.env.KARMAX_BENCH_POSTGRES_URL;
if (!url) throw new Error('set KARMAX_BENCH_POSTGRES_URL');
const writes = Number(process.argv[2] ?? 500);
const idleSeconds = Number(process.argv[3] ?? 60);

async function lsn(client: pg.Client): Promise<bigint> {
  const { rows } = await client.query("SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::text AS at");
  return BigInt(rows[0].at);
}

async function measure(mode: 'always' | 'beside-only') {
  const schema = `relay_${mode.replace('-', '_')}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url!);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  const store = await Store.create(scoped.toString());
  const tokens = new TokenAuthority(store);
  const calls = { append: 0, read: 0, prune: 0 };
  for (const [name, key] of [['appendChangeNotice', 'append'], ['latestChangeNoticeSeq', 'read'], ['changeNoticesAfter', 'read'], ['pruneChangeNotices', 'prune']] as const) {
    const original = (store as any)[name].bind(store);
    (store as any)[name] = (...args: unknown[]) => { calls[key]++; return original(...args); };
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-relay-bench-'));
  const gateway = await Gateway.create({ store, tokens, bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    client: {} as any, api: new KarmaxApi({ store, tokens, client: {} as any, taskQueue: 'bench' }), taskQueue: 'bench', staticDir: home,
    agentInfo: { provider: 'mock', reason: 'bench' }, worlds: new WorldRegistry(), shareChangeNotices: true,
    // As first built, the relay ran whenever the store was PostgreSQL; now only beside another app.
    besideAnotherApp: () => mode === 'always' });
  const running = await gateway.listen(47_900);
  try {
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'ana' });
    const project = await store.createProject('App', {}, organization.id);
    const task = await store.createTask({ projectId: project.id, title: 'Ship it', workflow: 'just-do', workflowVersion: '1.0.0',
      params: {} as any, createdBy: { kind: 'user', userId: 'ana' } });
    const { token, record } = await tokens.mintPrincipal('user:ana', ['*'], undefined, 3_600_000, organization.id);
    await store.putScopedToken(crypto.createHash('sha256').update(token).digest('hex'), record.id, { ...record,
      actor: { kind: 'autonomous', principal: 'user:ana' }, humanSubject: { kind: 'user', userId: 'ana', presence: 'delegated' } } as any,
    record.expiresAt);
    const write = (text: string) => fetch(`${running.internalUrl}/api/tasks/${task.id}/status/now`, { method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
    await write('warm up');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    Object.assign(calls, { append: 0, read: 0, prune: 0 });
    const before = await lsn(admin);
    for (let i = 0; i < writes; i++) if ((await write(`step ${i}`)).status !== 200) throw new Error('write refused');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const afterWrites = await lsn(admin);
    const writeCalls = { ...calls };
    const rows = Number((await admin.query(`SELECT count(*) AS n FROM ${schema}.change_notices`)).rows[0].n);
    Object.assign(calls, { append: 0, read: 0, prune: 0 });
    await new Promise((resolve) => setTimeout(resolve, idleSeconds * 1_000));
    const afterIdle = await lsn(admin);
    return { mode, writes, changeNoticeRows: rows, relayStatementsDuringWrites: writeCalls,
      walBytesOfWrites: Number(afterWrites - before), walBytesPerWrite: Math.round(Number(afterWrites - before) / writes),
      idleSeconds, relayStatementsIdle: { ...calls }, relaySelectsPerHourIdle: Math.round(calls.read * 3600 / idleSeconds),
      walBytesIdle: Number(afterIdle - afterWrites) };
  } finally {
    await running.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const results = [];
for (const mode of ['always', 'beside-only'] as const) results.push(await measure(mode));
console.log(JSON.stringify(results, null, 2));
const [always, now] = results;
console.log(`change notice relay, one app: per write ${always!.walBytesPerWrite} -> ${now!.walBytesPerWrite} WAL bytes, `
  + `${always!.changeNoticeRows} -> ${now!.changeNoticeRows} rows for ${writes} writes; idle ${always!.relaySelectsPerHourIdle} -> ${now!.relaySelectsPerHourIdle} SELECTs/h`);
process.exit(0);
