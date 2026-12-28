// When a resource repository is pruned (task #1677): garbage is recorded as
// it appears, with an estimate, and a prune runs only when it is worth its
// cost (restic reads every tree and holds the exclusive lock throughout).
// Pure policy, the state's SQL on SQLite and PostgreSQL, and real restic.
import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Gateway, routeCapability } from '../src/gateway/server.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { repositoryName, repositoryObjectKey, STALE_LOCK_MS } from '../src/world/resource-repository.js';
import { RepositoryWriter } from '../src/world/restic-native/writer.js';
import { runHostRestic } from '../src/world/restic.js';
import { PRUNE_POLICY, pruneDecision, worthBytes } from '../src/world/restic-prune-policy.js';
import { PRUNE_RECORD_ACTION, type RepositoryPruneState } from '../src/store/repository-prunes.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GIB = 2 ** 30;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const postgres = process.env.KARMAX_TEST_POSTGRES_URL;
const databases = [{ name: 'SQLite', url: undefined as string | undefined }, ...(postgres ? [{ name: 'PostgreSQL', url: postgres }] : [])];

/** A PostgreSQL URL with a schema of its own. */
async function freshSchema(url: string): Promise<string> {
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => { const client = new Pool({ connectionString: url }); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA ${schema} CASCADE`));
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return scoped.toString();
}

/** Where a store lives, so a second Store can open it (a restart). */
async function database(url: string | undefined, dir: string): Promise<string> {
  return url ? freshSchema(url) : path.join(dir, 'karmax.db');
}

async function openStore(location: string): Promise<Store> {
  const store = await Store.create(location);
  cleanups.push(() => store.close());
  return store;
}

/** Why a prune in the state's tests runs. */
const why = { rule: 'threshold', thresholdBytes: 2 * 2 ** 30, bytesBefore: 9 } as const;

const state = (fields: Partial<RepositoryPruneState>): RepositoryPruneState =>
  ({ repository: 'r', estimateBytes: 0, unestimated: 0, interruptions: 0, ...fields });

describe('pruneDecision', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  const stored = 100 * GIB;

  it('prunes nothing unmarked, whatever came before', () => {
    expect(pruneDecision(undefined, now, stored)).toEqual({ due: false, waiting: 'nothing' });
    expect(pruneDecision(state({ endedAt: now - 30 * DAY }), now, stored)).toEqual({ due: false, waiting: 'nothing' });
  });

  it('prunes large garbage at once, small garbage a week after it appeared', () => {
    // 2% of 100 GiB is 2 GiB: more than the 1 GiB floor.
    expect(worthBytes(stored)).toBe(Math.ceil(0.02 * stored));
    expect(worthBytes(5 * GIB)).toBe(GIB);
    expect(pruneDecision(state({ markedAt: now - HOUR, estimateBytes: 3 * GIB }), now, stored)).toEqual({ due: true, reason: 'threshold' });
    expect(pruneDecision(state({ markedAt: now - HOUR, estimateBytes: 1.5 * GIB }), now, stored)).toEqual({ due: false, waiting: 'small' });
    expect(pruneDecision(state({ markedAt: now - HOUR, estimateBytes: 1.5 * GIB }), now, 5 * GIB)).toEqual({ due: true, reason: 'threshold' });
    // A snapshot without a summary adds no bytes, but its mark is pruned within the week.
    expect(pruneDecision(state({ markedAt: now - 6 * DAY, unestimated: 4 }), now, stored)).toEqual({ due: false, waiting: 'small' });
    expect(pruneDecision(state({ markedAt: now - PRUNE_POLICY.oldestMs, unestimated: 4 }), now, stored)).toEqual({ due: true, reason: 'week' });
  });

  it('waits a day after the last prune that finished', () => {
    const big = { markedAt: now - 2 * HOUR, estimateBytes: 10 * GIB };
    expect(pruneDecision(state({ ...big, startedAt: now - 24 * HOUR, endedAt: now - 23 * HOUR }), now, stored)).toEqual({ due: false, waiting: 'floor' });
    expect(pruneDecision(state({ ...big, startedAt: now - 26 * HOUR, endedAt: now - 25 * HOUR }), now, stored)).toEqual({ due: true, reason: 'threshold' });
    // A week old, but the floor holds too.
    expect(pruneDecision(state({ markedAt: now - 8 * DAY, endedAt: now - HOUR }), now, stored)).toEqual({ due: false, waiting: 'floor' });
  });

  it('runs what a person or the quota asked for now, whatever the schedule, but not again at once after it failed or was stopped', () => {
    expect(pruneDecision(state({ markedAt: now - HOUR, requestedAt: now, endedAt: now - HOUR }), now, stored)).toEqual({ due: true, reason: 'requested' });
    // Stopped by a deploy (or failed) 1 min ago: the request waits for the retry, and is kept.
    expect(pruneDecision(state({ markedAt: now - HOUR, requestedAt: now - 2 * 60_000, startedAt: now - 60_000, endedAt: now - 2 * DAY }), now, stored))
      .toEqual({ due: false, waiting: 'retry' });
    expect(pruneDecision(state({ markedAt: now - HOUR, requestedAt: now - 2 * HOUR, startedAt: now - HOUR }), now, stored)).toEqual({ due: true, reason: 'requested' });
    // Failing in a row: daily, not hourly for ever.
    expect(pruneDecision(state({ markedAt: now - HOUR, requestedAt: now - 3 * HOUR, startedAt: now - 2 * HOUR, interruptions: 5 }), now, stored))
      .toEqual({ due: false, waiting: 'retry' });
    expect(pruneDecision(state({ markedAt: now - HOUR, requestedAt: now - 3 * DAY, startedAt: now - DAY, interruptions: 5 }), now, stored))
      .toEqual({ due: true, reason: 'requested' });
  });

  it('tries a prune that never finished again an hour after it started, then daily after three in a row', () => {
    const killed = { markedAt: now - 3 * DAY, estimateBytes: 10 * GIB, endedAt: now - 2 * DAY };
    // A deploy stopped it a few minutes in: the next boot does not start it again…
    expect(pruneDecision(state({ ...killed, startedAt: now - 10 * 60_000 }), now, stored)).toEqual({ due: false, waiting: 'retry' });
    // …the upkeep an hour after it started does; it does not wait a week.
    expect(pruneDecision(state({ ...killed, startedAt: now - HOUR }), now, stored)).toEqual({ due: true, reason: 'threshold' });
    expect(pruneDecision(state({ ...killed, startedAt: now - 2 * HOUR, interruptions: 1 }), now, stored)).toEqual({ due: true, reason: 'threshold' });
    // The third in a row: a day after the last start.
    expect(pruneDecision(state({ ...killed, startedAt: now - 2 * HOUR, interruptions: 2 }), now, stored)).toEqual({ due: false, waiting: 'retry' });
    expect(pruneDecision(state({ ...killed, startedAt: now - DAY, interruptions: 2 }), now, stored)).toEqual({ due: true, reason: 'threshold' });
  });
});

describe.each(databases)('prune state ($name)', ({ url }) => {
  const at = Date.parse('2026-12-21T05:48:00Z');

  it('adds up garbage from its first mark, and records nothing for writes that left none', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prunes-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const location = await database(url, dir);
    const store = await openStore(location);
    expect(await store.markRepositoryGarbage('r@default', { bytes: 0, unestimated: 0 }, at)).toBe(false);
    expect(await store.repositoryPruneStates()).toEqual([]);
    expect(await store.requestRepositoryPrune('r@default', at)).toBe(false);
    expect(await store.repositoryPruneStates()).toEqual([]);
    expect(await store.markRepositoryGarbage('r@default', { bytes: 300 }, at)).toBe(true);
    expect(await store.markRepositoryGarbage('r@default', { bytes: 200, unestimated: 2 }, at + HOUR)).toBe(true);
    await store.markRepositoryGarbage('other@default', { unestimated: 1 }, at);
    expect(await store.repositoryPruneStates(['r@default'])).toEqual([{ repository: 'r@default', markedAt: at, lastMarkedAt: at + HOUR,
      estimateBytes: 500, unestimated: 2, interruptions: 0 }]);
    expect(await store.requestRepositoryPrune('r@default', at + 2 * HOUR)).toBe(true);
    // Read again after a restart: the state is the database's, not the process's.
    const again = await openStore(location);
    expect((await again.repositoryPruneStates()).map((row) => row.repository).sort()).toEqual(['other@default', 'r@default']);
    expect((await again.repositoryPruneStates(['r@default']))[0]).toMatchObject({ requestedAt: at + 2 * HOUR, estimateBytes: 500 });
    await again.deleteRepositoryPruneState('other@default');
    expect((await again.repositoryPruneStates()).map((row) => row.repository)).toEqual(['r@default']);
  });

  it('keeps what was marked while a prune ran for the next one, and records how it ended', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prunes-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = await openStore(await database(url, dir));
    await store.markRepositoryGarbage('r@default', { bytes: 5 * GIB, unestimated: 1 }, at);
    await store.requestRepositoryPrune('r@default', at);
    const attempt = await store.startRepositoryPrune('r@default', why, at + 60_000);
    expect(attempt).toMatchObject({ startedAt: at + 60_000, estimateBytes: 5 * GIB, unestimated: 1, previous: { interruptions: 0 } });
    // A forget meanwhile: its garbage is not what this prune saw.
    await store.markRepositoryGarbage('r@default', { bytes: 700 }, at + 120_000);
    await store.finishRepositoryPrune(attempt, { bytesBefore: 100, bytesAfter: 40, durationMs: 1_000 }, at + 180_000);
    expect((await store.repositoryPruneStates(['r@default']))[0]).toEqual({ repository: 'r@default', markedAt: at + 120_000, lastMarkedAt: at + 120_000,
      estimateBytes: 700, unestimated: 0, startedAt: at + 60_000, endedAt: at + 180_000, interruptions: 0,
      outcome: { bytesBefore: 100, bytesAfter: 40, durationMs: 1_000 } });
    // Nothing marked meanwhile: nothing left.
    const next = await store.startRepositoryPrune('r@default', why, at + 2 * DAY);
    await store.finishRepositoryPrune(next, { bytesBefore: 40, bytesAfter: 39, durationMs: 1 }, at + 2 * DAY + 1);
    const [done] = await store.repositoryPruneStates(['r@default']);
    expect(done).toMatchObject({ estimateBytes: 0, unestimated: 0, interruptions: 0, endedAt: at + 2 * DAY + 1 });
    expect(done!.markedAt).toBeUndefined();
    expect(pruneDecision(done, at + 30 * DAY, 0).due).toBe(false);
  });

  it('counts prunes that never finished, and forgets one that could not take the lock', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prunes-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const location = await database(url, dir);
    const store = await openStore(location);
    await store.markRepositoryGarbage('r@default', { bytes: 5 * GIB }, at);
    const finished = await store.startRepositoryPrune('r@default', why, at);
    await store.finishRepositoryPrune(finished, { bytesBefore: 9, bytesAfter: 9, durationMs: 1 }, at + 1);
    await store.markRepositoryGarbage('r@default', { bytes: 5 * GIB }, at + 2 * DAY);
    // Killed by a deploy (no finish), twice.
    await store.startRepositoryPrune('r@default', why, at + 3 * DAY);
    const second = await store.startRepositoryPrune('r@default', why, at + 3 * DAY + HOUR);
    expect(second.previous).toEqual({ startedAt: at + 3 * DAY, interruptions: 0 });
    const restarted = await openStore(location);
    const [killed] = await restarted.repositoryPruneStates(['r@default']);
    expect(killed).toMatchObject({ startedAt: at + 3 * DAY + HOUR, endedAt: at + 1, interruptions: 1, estimateBytes: 5 * GIB });
    // A third that found the repository locked never ran: as if not started.
    const locked = await restarted.startRepositoryPrune('r@default', why, at + 3 * DAY + 2 * HOUR);
    expect((await restarted.repositoryPruneStates(['r@default']))[0]!.interruptions).toBe(2);
    await restarted.abandonRepositoryPrune(locked);
    expect((await restarted.repositoryPruneStates(['r@default']))[0]).toMatchObject({ startedAt: at + 3 * DAY + HOUR, interruptions: 1 });
    // One that finishes clears the count.
    const last = await restarted.startRepositoryPrune('r@default', why, at + 4 * DAY);
    await restarted.finishRepositoryPrune(last, { bytesBefore: 9, bytesAfter: 1, durationMs: 1 }, at + 4 * DAY + 1);
    expect((await restarted.repositoryPruneStates(['r@default']))[0]).toMatchObject({ interruptions: 0, estimateBytes: 0 });
  });

  // Task #1845: the row keeps only the last prune; each one also leaves a record.
  it('records each prune once: finished, stopped or failed, and one a deploy killed when the next starts; none for one that never ran', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prunes-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const location = await database(url, dir);
    const store = await openStore(location);
    const records = (repository?: string) => store.repositoryPruneRecords({ since: 0, ...(repository ? { repository } : {}) });
    await store.markRepositoryGarbage('r@default', { bytes: 3 * GIB, unestimated: 2 }, at);
    // Finished: the estimate it started from, the rule, the threshold, before → after.
    const done = await store.startRepositoryPrune('r@default', { rule: 'threshold', thresholdBytes: 2 * GIB, bytesBefore: 100 * GIB }, at + HOUR);
    await store.markRepositoryGarbage('r@default', { bytes: 700 }, at + HOUR + 60_000);
    await store.finishRepositoryPrune(done, { bytesBefore: 100 * GIB, bytesAfter: 96 * GIB, durationMs: 90_000 }, at + HOUR + 90_000);
    expect(await records()).toEqual([{ at: at + HOUR + 90_000, repository: 'r@default', resourceId: 'r', rule: 'threshold',
      startedAt: at + HOUR, endedAt: at + HOUR + 90_000, durationMs: 90_000, estimateBytes: 3 * GIB, unestimated: 2,
      thresholdBytes: 2 * GIB, markedAt: at, bytesBefore: 100 * GIB, bytesAfter: 96 * GIB, freedBytes: 4 * GIB, interrupted: false }]);

    // Stopped by a shutdown: recorded as it stops; the retry is a prune of its own.
    const stopped = await store.startRepositoryPrune('r@default', { rule: 'week', thresholdBytes: 2 * GIB, bytesBefore: 96 * GIB }, at + 9 * DAY);
    await store.interruptRepositoryPrune(stopped, { cause: 'stopped', error: 'restic was stopped' }, at + 9 * DAY + 60_000);
    expect((await records())[0]).toMatchObject({ rule: 'week', startedAt: at + 9 * DAY, endedAt: at + 9 * DAY + 60_000, durationMs: 60_000,
      estimateBytes: 700, unestimated: 0, markedAt: at + HOUR + 60_000, bytesBefore: 96 * GIB, interrupted: true, cause: 'stopped', error: 'restic was stopped' });
    expect((await records())[0]!.bytesAfter).toBeUndefined();
    // Still unfinished for the policy (its backoff), but not recorded a second time.
    expect((await store.repositoryPruneStates(['r@default']))[0]).toMatchObject({ startedAt: at + 9 * DAY, endedAt: at + HOUR + 90_000 });
    const failed = await store.startRepositoryPrune('r@default', { rule: 'week', thresholdBytes: 2 * GIB, bytesBefore: 96 * GIB }, at + 9 * DAY + HOUR);
    await store.interruptRepositoryPrune(failed, { cause: 'failed', error: 'x'.repeat(2_000) }, at + 9 * DAY + HOUR + 1_000);
    expect(await records()).toHaveLength(3);
    expect((await records())[0]).toMatchObject({ startedAt: at + 9 * DAY + HOUR, interrupted: true, cause: 'failed' });
    expect((await records())[0]!.error).toHaveLength(500);

    // Killed outright (a deploy's SIGKILL): nothing runs to record it; the next start does, from what it started with.
    await store.requestRepositoryPrune('r@default', at + 10 * DAY);
    await store.startRepositoryPrune('r@default', { rule: 'requested', thresholdBytes: 2 * GIB, bytesBefore: 96 * GIB }, at + 10 * DAY);
    expect(await records()).toHaveLength(3);
    const restarted = await openStore(location);
    // That next one found the lock held: it never ran, so no record of its own; the killed one's is written once.
    const locked = await restarted.startRepositoryPrune('r@default', { rule: 'requested', thresholdBytes: 2 * GIB, bytesBefore: 96 * GIB }, at + 10 * DAY + HOUR);
    await restarted.abandonRepositoryPrune(locked);
    const last = await restarted.startRepositoryPrune('r@default', { rule: 'requested', thresholdBytes: 2 * GIB, bytesBefore: 95 * GIB }, at + 10 * DAY + 2 * HOUR);
    await restarted.finishRepositoryPrune(last, { bytesBefore: 95 * GIB, bytesAfter: 95 * GIB, durationMs: 5 }, at + 10 * DAY + 2 * HOUR + 5);
    const all = await records();
    expect(all.map((record) => [record.startedAt, record.rule, record.interrupted, record.cause ?? null])).toEqual([
      [at + 10 * DAY + 2 * HOUR, 'requested', false, null],
      [at + 10 * DAY, 'requested', true, 'lost'],
      [at + 9 * DAY + HOUR, 'week', true, 'failed'],
      [at + 9 * DAY, 'week', true, 'stopped'],
      [at + HOUR, 'threshold', false, null],
    ]);
    // The lost one: written when the next start found it, its end unknown.
    expect(all[1]).toMatchObject({ at: at + 10 * DAY + HOUR, estimateBytes: 700, bytesBefore: 96 * GIB });
    expect(all[1]!.endedAt).toBeUndefined();
    expect(all[1]!.durationMs).toBeUndefined();

    // Filters: one repository, a time range, a limit; and the records outlive the repository's row.
    await restarted.markRepositoryGarbage('s@default', { bytes: 1 }, at);
    await restarted.finishRepositoryPrune(await restarted.startRepositoryPrune('s@default', why, at + 11 * DAY), { bytesBefore: 9, bytesAfter: 8, durationMs: 1 }, at + 11 * DAY + 1);
    expect((await restarted.repositoryPruneRecords({ since: 0 })).map((record) => record.repository)[0]).toBe('s@default');
    expect(await restarted.repositoryPruneRecords({ since: 0, repository: 'r@default' })).toHaveLength(5);
    expect((await restarted.repositoryPruneRecords({ since: at + 9 * DAY, until: at + 10 * DAY })).map((record) => record.cause)).toEqual(['failed', 'stopped']);
    expect(await restarted.repositoryPruneRecords({ since: 0, limit: 2 })).toHaveLength(2);
    await restarted.deleteRepositoryPruneState('r@default');
    expect(await restarted.repositoryPruneRecords({ since: 0, repository: 'r@default' })).toHaveLength(5);
    // Bounded: kept as the audit log is, 365 days.
    expect((await restarted.auditRecentByActionPrefix(PRUNE_RECORD_ACTION, 100)).every((row: { principalId: string }) => row.principalId === 'system:upkeep')).toBe(true);
    await restarted.retentionSweep(at + 10 * DAY + 2 * HOUR + 10 + 365 * DAY);
    expect((await restarted.repositoryPruneRecords({ since: 0 })).map((record) => record.repository)).toEqual(['s@default']);
  });
});

async function fixture(url: string | undefined) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restic-prunes-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const location = await database(url, dir);
  const store = await openStore(location);
  const project = await store.createProject('Prunes');
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const objects = new LocalObjectStore(path.join(dir, 'objects'));
  const service = () => new ProjectResourceService(store, new WorldRegistry(), new ObjectSnapshotEngine(objects, broker), broker);
  const resources = service();
  const attachment = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
    name: 'Corpus', driver: 'volume@1', target: { kind: 'path', path: 'corpus' }, access: 'write', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'review' });
  const name = repositoryName(attachment.id);
  const repository = await resources.restic.current(attachment);
  const snapshots = async () => (await store.listRepositoryFiles(name, 'snapshots')).map((file) => file.name);
  const packBytes = async () => (await store.listRepositoryFiles(name, 'data')).reduce((sum, file) => sum + file.bytes, 0);
  const prunes = async () => (await store.repositoryPruneStates([name]))[0];
  /** A save no version records (a cancelled task's), of `bytes` of random data. */
  const orphan = async (bytes: number, parent?: string) => {
    const source = fs.mkdtempSync(path.join(dir, 'orphan-'));
    if (bytes) fs.writeFileSync(path.join(source, 'b.bin'), crypto.randomBytes(bytes));
    return resources.restic.backupDirectory(source, repository, { quota: false, ...(parent ? { parent } : {}) });
  };
  const restic = (args: string[], options: { signal?: AbortSignal } = {}) =>
    (resources.restic as any).onHost(repository, 'admin', false, args, { key: 'host', ...options }) as Promise<{ code: number; stdout: string; stderr: string }>;
  return { dir, location, store, project, objects, resources, service, attachment, name, repository, snapshots, packBytes, prunes, orphan, restic };
}

describe.each(databases)('restic prunes ($name)', ({ url }) => {
  it('estimates the garbage forgotten snapshots leave from their summaries; one without a figure marks only', async () => {
    const f = await fixture(url);
    await f.resources.importFiles(f.attachment.id, [{ path: 'a.bin', data: crypto.randomBytes(100_000) }]);
    const stored = await f.orphan(300_000);
    expect(await f.resources.restic.forget(f.repository, [stored.snapshot])).toBe(1);
    const first = (await f.prunes())!;
    expect(first.estimateBytes).toBeGreaterThan(290_000);
    expect(first.estimateBytes).toBeLessThan(320_000);
    expect(first.unestimated).toBe(0);

    // A save that stored nothing new (the same files again) adds nothing.
    const source = fs.mkdtempSync(path.join(f.dir, 'same-'));
    fs.writeFileSync(path.join(source, 'c.bin'), Buffer.alloc(10));
    await f.resources.restic.backupDirectory(source, f.repository, { quota: false });
    const twice = await f.resources.restic.backupDirectory(source, f.repository, { quota: false });
    expect(await f.resources.restic.forget(f.repository, [twice.snapshot])).toBe(1);
    expect((await f.prunes())!).toMatchObject({ estimateBytes: first.estimateBytes, unestimated: 0, markedAt: first.markedAt });

    // A rewritten snapshot carries its original's summary: no figure of its own.
    const pair = fs.mkdtempSync(path.join(f.dir, 'pair-'));
    fs.writeFileSync(path.join(pair, 'x.txt'), 'x');
    fs.writeFileSync(path.join(pair, 'y.txt'), 'y');
    const both = await f.resources.restic.backupDirectory(pair, f.repository, { quota: false });
    const rewrite = await f.restic(['rewrite', both.snapshot, '--exclude', 'y.txt', '--forget']);
    expect(rewrite.code, rewrite.stderr).toBe(0);
    const listed = await f.restic(['snapshots', '--json', '--no-lock']);
    const rewritten = (JSON.parse(listed.stdout.slice(listed.stdout.indexOf('['))) as Array<{ id: string; original?: string }>)
      .find((entry) => entry.original === both.snapshot);
    expect(rewritten).toBeDefined();
    // (the rewrite's --forget went around tavya's forget: its original is not counted)
    expect(await f.resources.restic.forget(f.repository, [rewritten!.id])).toBe(1);
    expect((await f.prunes())!).toMatchObject({ estimateBytes: first.estimateBytes, unestimated: 1 });

    // A snapshot without a summary (restic before 0.17 wrote none): marks, adds no bytes.
    const native = await f.resources.restic.native(f.repository);
    const { tree } = await native.snapshot((await f.snapshots())[0]!);
    const bare = await new RepositoryWriter(native, { quota: false }).saveUnpacked('snapshots',
      { time: new Date().toISOString(), tree, paths: ['/'], hostname: 'old', username: 'old' });
    const before = (await f.prunes())!;
    expect(await f.resources.restic.forget(f.repository, [bare])).toBe(1);
    expect((await f.prunes())!).toMatchObject({ estimateBytes: before.estimateBytes, unestimated: before.unestimated + 1 });
    // Small garbage: not pruned today; the week's bound takes it.
    expect(await f.resources.pruneRepositories()).toBe(0);
    expect(await f.resources.pruneRepositories({ now: Date.now() + 6 * DAY })).toBe(0);
    expect(await f.resources.pruneRepositories({ now: Date.now() + 7 * DAY + HOUR })).toBe(1);
    expect((await f.prunes())!.markedAt).toBeUndefined();
    // Small garbage a week old: the week's rule fired, with the estimate under its threshold.
    const [record] = await f.store.repositoryPruneRecords({ since: 0, repository: f.name });
    expect(record).toMatchObject({ rule: 'week', estimateBytes: before.estimateBytes, unestimated: before.unestimated + 1,
      markedAt: first.markedAt, interrupted: false });
    expect(record!.estimateBytes).toBeLessThan(record!.thresholdBytes);
  }, 120_000);

  it('prunes large garbage at most daily, and a restart does not prune again', async () => {
    const f = await fixture(url);
    await f.resources.importFiles(f.attachment.id, [{ path: 'a.bin', data: crypto.randomBytes(100_000) }]);
    const stored = await f.orphan(400_000);
    await f.resources.restic.forget(f.repository, [stored.snapshot]);
    const before = await f.packBytes();
    // Counted as worth a prune (an estimate at the threshold).
    await f.store.markRepositoryGarbage(f.name, { bytes: worthBytes(before) });
    const now = Date.now();
    expect(await f.resources.pruneRepositories({ now })).toBe(1);
    expect(await f.packBytes()).toBeLessThan(before - 350_000);
    const pruned = (await f.prunes())!;
    expect(pruned.markedAt).toBeUndefined();
    expect(pruned.outcome!.bytesBefore - pruned.outcome!.bytesAfter).toBeGreaterThan(350_000);
    expect(pruned.outcome!.durationMs).toBeGreaterThan(0);
    // Its record: the rule that fired, the estimate against its threshold, what it freed.
    const [record] = await f.store.repositoryPruneRecords({ since: 0, repository: f.name });
    expect(record!.estimateBytes).toBeGreaterThanOrEqual(record!.thresholdBytes);
    expect(record).toMatchObject({ rule: 'threshold', thresholdBytes: worthBytes(pruned.outcome!.bytesBefore), unestimated: 0,
      bytesBefore: pruned.outcome!.bytesBefore, bytesAfter: pruned.outcome!.bytesAfter, durationMs: pruned.outcome!.durationMs,
      freedBytes: pruned.outcome!.bytesBefore - pruned.outcome!.bytesAfter, interrupted: false, endedAt: pruned.endedAt, startedAt: pruned.startedAt });

    // A restart: a new service on the same database finds nothing to do.
    const restarted = f.service();
    expect(await restarted.maintainRepositories(now)).toMatchObject({ pruned: 0 });
    // More garbage within the day waits for the floor, even when large.
    const again = await f.orphan(200_000);
    await restarted.restic.forget(f.repository, [again.snapshot]);
    await f.store.markRepositoryGarbage(f.name, { bytes: GIB });
    expect(await restarted.pruneRepositories({ now: now + 12 * HOUR })).toBe(0);
    expect(await f.service().pruneRepositories({ now: now + 23 * HOUR })).toBe(0);
    expect(await f.service().pruneRepositories({ now: now + 25 * HOUR })).toBe(1);
    expect(await f.service().pruneRepositories({ now: now + 26 * HOUR })).toBe(0);
  }, 120_000);

  it('prunes at once what a person or the quota freed, without waiting for the floor', async () => {
    const f = await fixture(url);
    await f.resources.importFiles(f.attachment.id, [{ path: 'a.bin', data: crypto.randomBytes(100_000) }]);
    await f.store.markRepositoryGarbage(f.name, { bytes: GIB });
    expect(await f.resources.pruneRepositories()).toBe(1);
    // Nothing marked: nothing to ask for.
    expect(await f.resources.pruneResources([f.attachment.id])).toBe(0);
    const stored = await f.orphan(300_000);
    await f.resources.restic.forget(f.repository, [stored.snapshot]);
    expect(await f.resources.pruneRepositories()).toBe(0);
    const before = await f.packBytes();
    expect(await f.resources.pruneResources([f.attachment.id])).toBe(1);
    expect(await f.packBytes()).toBeLessThan(before - 250_000);
    expect((await f.prunes())!.requestedAt).toBeUndefined();
    expect((await f.store.repositoryPruneRecords({ since: 0, repository: f.name })).map((record) => record.rule)).toEqual(['requested', 'threshold']);
  }, 120_000);

  it('a prune stopped by a shutdown removes its lock, so saves go on; it runs again an hour after it started, not at boot', async () => {
    const f = await fixture(url);
    await f.resources.importFiles(f.attachment.id, [{ path: 'a.bin', data: crypto.randomBytes(100_000) }]);
    for (let i = 0; i < 3; i++) await f.resources.restic.forget(f.repository, [(await f.orphan(200_000)).snapshot]);
    await f.store.markRepositoryGarbage(f.name, { bytes: GIB });
    // Reads of the index are slowed, so the prune is still running when the shutdown comes.
    const get = f.objects.get.bind(f.objects);
    vi.spyOn(f.objects, 'get').mockImplementation(async (key) => {
      if (key.includes('/index/')) await new Promise((resolve) => setTimeout(resolve, 1_500));
      return get(key);
    });
    const getStream = f.objects.getStream.bind(f.objects);
    vi.spyOn(f.objects, 'getStream').mockImplementation(async (key, range) => {
      if (key.includes('/index/')) await new Promise((resolve) => setTimeout(resolve, 1_500));
      return getStream(key, range);
    });
    const stopping = new AbortController();
    const started = Date.now();
    const running = f.resources.pruneRepositories({ signal: stopping.signal });
    let held: Record<string, unknown> | undefined;
    for (let tries = 0; !held && tries < 600; tries++) {
      held = await f.store.db.prepare("SELECT * FROM resource_repository_files WHERE repository=? AND kind='locks'").get(f.name) as Record<string, unknown> | undefined;
      if (!held) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(held, 'the prune took its lock').toBeDefined();
    stopping.abort();
    expect(await running).toBe(0);
    vi.restoreAllMocks();
    // restic removed its exclusive lock before it exited.
    expect(await f.store.listRepositoryFiles(f.name, 'locks')).toEqual([]);
    const killed = (await f.prunes())!;
    expect(killed.startedAt).toBeGreaterThanOrEqual(started);
    expect(killed.endedAt).toBeUndefined();
    expect(killed.estimateBytes).toBeGreaterThan(GIB);
    expect(await f.store.repositoryPruneRecords({ since: 0, repository: f.name })).toEqual([expect.objectContaining({ rule: 'threshold',
      startedAt: killed.startedAt, estimateBytes: killed.estimateBytes, interrupted: true, cause: 'stopped' })]);
    // A save goes on at once.
    const save = Date.now();
    await f.resources.importFiles(f.attachment.id, [{ path: 'b.bin', data: crypto.randomBytes(50_000) }]);
    expect(Date.now() - save).toBeLessThan(30_000);
    // After the restart: not again at boot, but within the hour.
    const restarted = f.service();
    expect(await restarted.pruneRepositories({ now: killed.startedAt! + 10 * 60_000 })).toBe(0);
    expect(await restarted.pruneRepositories({ now: killed.startedAt! + HOUR })).toBe(1);
    expect((await f.prunes())!).toMatchObject({ interruptions: 0, estimateBytes: 0 });
    // Two records, one per prune: the retry's own, finished; the stopped one not again as lost.
    expect((await f.store.repositoryPruneRecords({ since: 0, repository: f.name })).map((record) => [record.interrupted, record.cause ?? null]))
      .toEqual([[false, null], [true, 'stopped']]);
  }, 180_000);

  it('a lock left by a killed prune (SIGKILL) stops no save once stale', async () => {
    const f = await fixture(url);
    const kept = await f.resources.importFiles(f.attachment.id, [{ path: 'a.bin', data: crypto.randomBytes(100_000) }]);
    // What a prune killed with SIGKILL leaves: its exclusive lock, written by restic itself.
    const stopping = new AbortController();
    const get = f.objects.get.bind(f.objects);
    vi.spyOn(f.objects, 'get').mockImplementation(async (key) => {
      if (key.includes('/index/')) await new Promise((resolve) => setTimeout(resolve, 1_500));
      return get(key);
    });
    const getStream = f.objects.getStream.bind(f.objects);
    vi.spyOn(f.objects, 'getStream').mockImplementation(async (key, range) => {
      if (key.includes('/index/')) await new Promise((resolve) => setTimeout(resolve, 1_500));
      return getStream(key, range);
    });
    const running = f.restic(['prune', '--max-unused', '5%'], { signal: stopping.signal });
    let lock: Record<string, unknown> | undefined;
    for (let tries = 0; !lock && tries < 600; tries++) {
      lock = await f.store.db.prepare("SELECT * FROM resource_repository_files WHERE repository=? AND kind='locks'").get(f.name) as Record<string, unknown> | undefined;
      if (!lock) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(lock).toBeDefined();
    const key = repositoryObjectKey(f.name, 'locks', String(lock!.name));
    const object = await get(key).catch(() => undefined);
    stopping.abort();
    await running.catch(() => undefined);
    vi.restoreAllMocks();
    // Put it back as the killed process would have left it.
    const columns = Object.keys(lock!);
    await f.store.db.prepare(`INSERT INTO resource_repository_files (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...columns.map((column) => lock![column] as never));
    if (object) await f.objects.put(key, object);
    const listLocks = async () => (await f.restic(['list', 'locks', '--no-lock'])).stdout.trim().split('\n').filter(Boolean);
    expect(await listLocks()).toEqual([lock!.name]);
    // The restart came; 35 minutes after the lock was written it is stale, and restic no longer sees it.
    await f.store.db.prepare("UPDATE resource_repository_files SET createdAt=? WHERE repository=? AND kind='locks'").run(Date.now() - STALE_LOCK_MS - 60_000, f.name);
    expect(await listLocks()).toEqual([]);
    const save = await f.orphan(10_000, kept.rootDigest);
    expect(save.snapshot).toBeTruthy();
    expect(await f.store.listRepositoryFiles(f.name, 'locks')).toEqual([]);
  }, 180_000);

  it('a prune that fails is retried after its backoff; only restic\'s own lock refusal (exit 11) counts as never started', async () => {
    const f = await fixture(url);
    await f.resources.importFiles(f.attachment.id, [{ path: 'a.bin', data: crypto.randomBytes(10_000) }]);
    await f.store.markRepositoryGarbage(f.name, { bytes: GIB });
    const engine = f.resources.restic as any;
    const onHost = engine.onHost.bind(engine);
    const refuse = (code: number, stderr: string) => vi.spyOn(engine, 'onHost').mockImplementation(async (...args: any[]) =>
      (args[3] as string[])[0] === 'prune' ? { code, stdout: '', stderr } : onHost(...args));
    // The backend failed while restic wrote its lock: a failure, which waits for its retry.
    refuse(1, 'Fatal: unable to create lock in backend: Save(<lock/abc>) returned error: 500 Internal Server Error');
    const now = Date.now();
    expect(await f.resources.pruneResources([f.attachment.id])).toBe(0);
    const failed = (await f.prunes())!;
    expect(failed.startedAt).toBeGreaterThanOrEqual(now);
    expect(failed.requestedAt).toBeDefined();
    expect(await f.resources.pruneResources([f.attachment.id])).toBe(0);
    expect((await f.prunes())!.startedAt).toBe(failed.startedAt);
    expect(await f.resources.prunesPending([f.attachment.id])).toBe(true);
    expect(await f.store.repositoryPruneRecords({ since: 0, repository: f.name })).toEqual([expect.objectContaining({ rule: 'requested',
      startedAt: failed.startedAt, interrupted: true, cause: 'failed', error: expect.stringContaining('500 Internal Server Error') })]);
    // A lock another process holds (exit 11): as if never started, tried at the next run.
    vi.restoreAllMocks();
    await f.store.db.prepare('UPDATE resource_repository_prunes SET startedAt=?, endedAt=NULL WHERE repository=?').run(now - 2 * HOUR, f.name);
    refuse(11, 'unable to create lock in backend: repository is already locked exclusively by PID 7');
    expect(await f.resources.pruneResources([f.attachment.id])).toBe(0);
    expect((await f.prunes())!.startedAt).toBe(now - 2 * HOUR);
    expect(await f.store.repositoryPruneRecords({ since: 0, repository: f.name })).toHaveLength(1);
    vi.restoreAllMocks();
    expect(await f.resources.pruneResources([f.attachment.id])).toBe(1);
    expect((await f.store.repositoryPruneRecords({ since: 0, repository: f.name })).map((record) => record.interrupted)).toEqual([false, true]);
    expect(await f.resources.prunesPending([f.attachment.id])).toBe(false);
  }, 120_000);

  it('starts no prune once stopping, and keeps what was asked for', async () => {
    const f = await fixture(url);
    await f.resources.importFiles(f.attachment.id, [{ path: 'a.bin', data: crypto.randomBytes(10_000) }]);
    await f.store.markRepositoryGarbage(f.name, { bytes: GIB });
    const stopped = AbortSignal.abort();
    expect(await f.resources.pruneResources([f.attachment.id], { signal: stopped })).toBe(0);
    expect(await f.resources.maintainRepositories(Date.now(), { signal: stopped })).toMatchObject({ pruned: 0 });
    const kept = (await f.prunes())!;
    expect(kept.startedAt).toBeUndefined();
    expect(kept.requestedAt).toBeDefined();
    // The next run after the restart does it.
    expect(await f.service().pruneRepositories()).toBe(1);
  }, 120_000);

  it('a save whose first round restic skipped discards nothing it did not make (the parent stays)', async () => {
    const f = await fixture(url);
    const kept = await f.resources.importFiles(f.attachment.id, [{ path: 'a.bin', data: crypto.randomBytes(10_000) }]);
    const engine = f.resources.restic as any;
    const capture = { files: 1, bytes: 1, added: 0 };
    vi.spyOn(engine, 'backupOnce')
      .mockResolvedValueOnce({ ...capture, snapshot: kept.rootDigest, unchanged: true, changed: false })
      // Written to while it was saved: the check sees a change, so it saves again.
      .mockResolvedValueOnce({ changed: true })
      .mockResolvedValueOnce({ ...capture, snapshot: 'f'.repeat(64), changed: true })
      .mockResolvedValueOnce({ changed: false });
    const discard = vi.spyOn(engine, 'discard');
    const saved = await f.resources.restic.backup({ world: {} as any, path: 'corpus', entries: ['a.bin'] }, f.repository,
      { key: 'test', quota: false, parent: kept.rootDigest, skipIfUnchanged: true });
    expect(saved.snapshot).toBe('f'.repeat(64));
    for (const [, snapshots] of discard.mock.calls) expect(snapshots).not.toContain(kept.rootDigest);
  }, 120_000);
});

describe('prune records for an operator', () => {
  it('GET /api/diagnostics/prunes: installation-wide, so an unscoped diagnostic:read only', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prune-records-'));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.copyFileSync(new URL('../web/index.html', import.meta.url), path.join(home, 'index.html'));
    const store = await openStore(':memory:');
    const at = Date.now() - DAY;
    await store.markRepositoryGarbage('resource_a@default', { bytes: 5 * GIB }, at - DAY);
    const attempt = await store.startRepositoryPrune('resource_a@default', { rule: 'threshold', thresholdBytes: 2 * GIB, bytesBefore: 50 * GIB }, at);
    await store.finishRepositoryPrune(attempt, { bytesBefore: 50 * GIB, bytesAfter: 44 * GIB, durationMs: 60_000 }, at + 60_000);
    const tokens = new TokenAuthority();
    const api = new Proxy({ engine: undefined }, { get: (target, key) => key in target ? (target as any)[key] : async () => ({}) });
    const running = await (await Gateway.create({ store, bus: new KarmaxBus(), tokens, contributions: new ContributionRegistry(), overlays: new Overlays(),
      client: {} as any, api, taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'prune records test' },
      worlds: new WorldRegistry() } as any)).listen(await findFreePortFrom(48_760));
    cleanups.push(() => running.close());
    const call = async (caps: string[], route: string, projectId?: string) => fetch(`${running.url}${route}`,
      { headers: { authorization: `Bearer ${(await tokens.mintPrincipal('user:someone', caps as any, projectId)).token}` } });
    expect(routeCapability('GET', '/api/diagnostics/prunes')).toBe('diagnostic:read');
    expect(PLATFORM_API_CATALOG.operations.some((entry: string) => entry.startsWith('GET /api/diagnostics/prunes'))).toBe(true);

    const read = await call(['diagnostic:read'], '/api/diagnostics/prunes');
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ prunes: [{ repository: 'resource_a@default', resourceId: 'resource_a', rule: 'threshold',
      estimateBytes: 5 * GIB, thresholdBytes: 2 * GIB, bytesBefore: 50 * GIB, bytesAfter: 44 * GIB, freedBytes: 6 * GIB, durationMs: 60_000,
      startedAt: at, endedAt: at + 60_000, interrupted: false }] });
    expect(((await (await call(['diagnostic:read'], `/api/diagnostics/prunes?since=${new Date(at + HOUR).toISOString()}`)).json()) as { prunes: unknown[] }).prunes).toEqual([]);
    expect(((await (await call(['diagnostic:read'], '/api/diagnostics/prunes?repository=other@default')).json()) as { prunes: unknown[] }).prunes).toEqual([]);
    expect((await call(['diagnostic:read'], '/api/diagnostics/prunes?limit=0')).status).toBe(400);
    expect((await call(['diagnostic:read'], '/api/diagnostics/prunes?since=soon')).status).toBe(400);
    // Another organization's repositories: not for a project's diagnostic:read, nor without it.
    expect((await call(['diagnostic:read'], '/api/diagnostics/prunes', 'proj_x')).status).toBe(403);
    expect((await call(['settings:read'], '/api/diagnostics/prunes')).status).toBe(403);
  });

  it('adds the attempt column to a table made before it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prunes-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'karmax.db');
    const { DatabaseSync } = await import('node:sqlite');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE resource_repository_prunes (repository TEXT PRIMARY KEY, markedAt INTEGER, lastMarkedAt INTEGER,
      estimateBytes INTEGER NOT NULL DEFAULT 0, unestimated INTEGER NOT NULL DEFAULT 0, requestedAt INTEGER, startedAt INTEGER, endedAt INTEGER,
      interruptions INTEGER NOT NULL DEFAULT 0, outcome TEXT);
      INSERT INTO resource_repository_prunes (repository, markedAt, estimateBytes, startedAt) VALUES ('r@default', 1, 7, 5);`);
    old.close();
    const store = await openStore(file);
    // A prune the release before this one left unfinished: counted, but with no start of its own to record.
    await store.finishRepositoryPrune(await store.startRepositoryPrune('r@default', why, 10), { bytesBefore: 9, bytesAfter: 2, durationMs: 1 }, 11);
    expect((await store.repositoryPruneRecords({ since: 0 })).map((record) => [record.startedAt, record.estimateBytes, record.interrupted])).toEqual([[10, 7, false]]);
  });
});

describe('runHostRestic', () => {
  it('kills a stopped restic that has not exited soon after SIGTERM', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restic-kill-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const binary = path.join(dir, 'restic');
    fs.writeFileSync(binary, '#!/bin/sh\ntrap "" TERM\necho started\nwhile :; do sleep 0.1; done\n', { mode: 0o755 });
    const previous = process.env.KARMAX_RESTIC;
    process.env.KARMAX_RESTIC = binary;
    cleanups.push(() => { if (previous === undefined) delete process.env.KARMAX_RESTIC; else process.env.KARMAX_RESTIC = previous; });
    const stopping = new AbortController();
    const lines: string[] = [];
    const run = runHostRestic(['prune'], {}, { signal: stopping.signal, killAfterMs: 300, onLine: (line) => lines.push(line) });
    for (let tries = 0; !lines.length && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = Date.now();
    stopping.abort();
    await run.then(() => undefined, () => undefined);
    expect(Date.now() - stopped).toBeGreaterThanOrEqual(250);
    expect(Date.now() - stopped).toBeLessThan(5_000);
  });
});
