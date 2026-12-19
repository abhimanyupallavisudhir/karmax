import crypto from 'node:crypto';
import type { SqlDatabase } from './sql.js';
import {
  DERIVERS, DERIVE_MAX_ATTEMPTS, DERIVE_MAX_REFUSALS, DERIVE_PRIORITY, OCR_DERIVER, PDF_TEXT_DERIVER, deriveBackoffMs, derivedSource, isDerivedSource,
  mediaKind, textOnEveryPage, type DerivePriority, type DeriverSpec,
} from '../domain/derivatives.js';
import { putFileText } from './file-search.js';

/**
 * The derivation queue and the derived-file records (wiki planned/files-drive
 * D10; features/project-files § Thumbnails and previews; the contract is in
 * src/domain/derivatives.ts). Four tables:
 *
 * - `derive_jobs`: one row per (organization, source, deriver) still to do or
 *   failed, with where its bytes were seen. Deleted once its record exists.
 * - `derive_queues`: one row per organization with queued jobs, how many and
 *   when it was last served — so the worker serves organizations in turn and
 *   one organization's backlog never starves another's new uploads.
 * - `derived_files`: what a deriver made of a source: its objects (variant →
 *   bytes, type) under `derived/`, its metadata.
 * - `derived_refs`: which repositories hold a source, each with a sample of
 *   its content blobs: after a prune, a source whose sampled blobs are gone
 *   from every repository that held it is no longer in any version, and its
 *   derived objects go (`DerivationService.collect`).
 *
 * Nothing scans: a claim reads the small queue table and one index walk of its
 * organization's jobs; lookups are by primary key.
 */

export const DERIVE_TABLES = `
  CREATE TABLE IF NOT EXISTS derive_jobs (
    organizationId TEXT NOT NULL, source TEXT NOT NULL, deriver TEXT NOT NULL, deriverVersion INTEGER NOT NULL,
    projectId TEXT NOT NULL, place TEXT NOT NULL, path TEXT NOT NULL, version TEXT NOT NULL, name TEXT NOT NULL, size INTEGER,
    priority INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL, refusals INTEGER NOT NULL,
    runAfter INTEGER NOT NULL, claimToken TEXT, claimedUntil INTEGER, error TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    PRIMARY KEY (organizationId, source, deriver)
  );
  CREATE INDEX IF NOT EXISTS idx_derive_jobs_next ON derive_jobs(organizationId, deriver, state, priority, runAfter);
  CREATE INDEX IF NOT EXISTS idx_derive_jobs_lease ON derive_jobs(state, claimedUntil);
  CREATE TABLE IF NOT EXISTS derive_queues (
    organizationId TEXT PRIMARY KEY, queued INTEGER NOT NULL, servedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS derived_files (
    organizationId TEXT NOT NULL, source TEXT NOT NULL, deriver TEXT NOT NULL, deriverVersion INTEGER NOT NULL,
    objects TEXT NOT NULL, meta TEXT, bytes INTEGER NOT NULL, createdAt INTEGER NOT NULL,
    PRIMARY KEY (organizationId, source, deriver)
  );
  CREATE TABLE IF NOT EXISTS derived_refs (
    organizationId TEXT NOT NULL, source TEXT NOT NULL, holder TEXT NOT NULL, sample TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (organizationId, source, holder)
  );
  CREATE INDEX IF NOT EXISTS idx_derived_refs_holder ON derived_refs(holder);
`;

/** The migration's way back: everything {@link DERIVE_TABLES} made, dropped. The objects stay until the reconciliation finds them unreferenced. */
export const DERIVE_DOWN = `
  DROP INDEX IF EXISTS idx_derive_jobs_next;
  DROP INDEX IF EXISTS idx_derive_jobs_lease;
  DROP INDEX IF EXISTS idx_derived_refs_holder;
  DROP TABLE IF EXISTS derive_jobs;
  DROP TABLE IF EXISTS derive_queues;
  DROP TABLE IF EXISTS derived_files;
  DROP TABLE IF EXISTS derived_refs;
`;

export const DERIVE_TABLE_NAMES = ['derive_jobs', 'derive_queues', 'derived_files', 'derived_refs'] as const;

/** Backfill jobs one organization may have queued: a Photos view of 100,000 files enqueues what it shows, and past this, nothing more until some are done. */
export const BACKFILL_QUEUED_MAX = 2_000;
/** How long a claimed job is held before another worker may take it (a worker renews it while it runs). */
export const DERIVE_LEASE_MS = 5 * 60_000;

type Row = Record<string, unknown>;
const CHUNK = 400;

/** A file seen somewhere, to derive. */
export interface DeriveSighting {
  source: string;
  projectId: string;
  place: string;
  path: string;
  version: string;
  name: string;
  size?: number;
}

export interface DeriveJob extends DeriveSighting {
  organizationId: string;
  deriver: string;
  deriverVersion: number;
  priority: DerivePriority;
  state: 'queued' | 'running' | 'failed';
  attempts: number;
  refusals: number;
  runAfter: number;
  claimToken?: string;
  claimedUntil?: number;
  error?: string;
  createdAt: number;
}

export interface DerivedObject { variant: string; bytes: number; type: string }
export interface DerivedRecord {
  organizationId: string;
  source: string;
  deriver: string;
  deriverVersion: number;
  objects: DerivedObject[];
  meta?: Record<string, unknown>;
  bytes: number;
  createdAt: number;
}

function jobFromRow(row: Row): DeriveJob {
  return {
    organizationId: String(row.organizationId), source: String(row.source), deriver: String(row.deriver), deriverVersion: Number(row.deriverVersion),
    projectId: String(row.projectId), place: String(row.place), path: String(row.path), version: String(row.version), name: String(row.name),
    ...(row.size === null || row.size === undefined ? {} : { size: Number(row.size) }),
    priority: Number(row.priority) as DerivePriority, state: String(row.state) as DeriveJob['state'], attempts: Number(row.attempts),
    refusals: Number(row.refusals), runAfter: Number(row.runAfter),
    ...(row.claimToken ? { claimToken: String(row.claimToken) } : {}),
    ...(row.claimedUntil === null || row.claimedUntil === undefined ? {} : { claimedUntil: Number(row.claimedUntil) }),
    ...(row.error ? { error: String(row.error) } : {}), createdAt: Number(row.createdAt),
  };
}

function recordFromRow(row: Row): DerivedRecord {
  return {
    organizationId: String(row.organizationId), source: String(row.source), deriver: String(row.deriver), deriverVersion: Number(row.deriverVersion),
    objects: JSON.parse(String(row.objects)) as DerivedObject[], ...(row.meta ? { meta: JSON.parse(String(row.meta)) as Record<string, unknown> } : {}),
    bytes: Number(row.bytes), createdAt: Number(row.createdAt),
  };
}

const placeholders = (count: number, width: number) =>
  Array.from({ length: count }, () => `(${Array.from({ length: width }, () => '?').join(', ')})`).join(', ');

/** The derived records of these sources by one deriver, by source. */
export async function derivedRecords(db: SqlDatabase, organizationId: string, sources: readonly string[], deriver: string): Promise<Map<string, DerivedRecord>> {
  const found = new Map<string, DerivedRecord>();
  const unique = [...new Set(sources)];
  for (let at = 0; at < unique.length; at += CHUNK) {
    const slice = unique.slice(at, at + CHUNK);
    const rows = await db.prepare(`SELECT * FROM derived_files WHERE organizationId = ? AND deriver = ? AND source IN (${slice.map(() => '?').join(', ')})`)
      .all(organizationId, deriver, ...slice) as Row[];
    for (const row of rows) found.set(String(row.source), recordFromRow(row));
  }
  return found;
}

/** Of these PDFs, the ones whose PDF extractor's record says every page has a text layer ({@link textOnEveryPage}): OCR would read none of their pages. */
export async function textLayerPdfs(db: SqlDatabase, organizationId: string, files: ReadonlyArray<{ source: string; name: string }>): Promise<Set<string>> {
  const pdfs = files.filter((file) => mediaKind(file.name) === 'pdf').map((file) => file.source);
  const found = new Set<string>();
  if (!pdfs.length) return found;
  for (const [source, record] of await derivedRecords(db, organizationId, pdfs, PDF_TEXT_DERIVER.name)) if (textOnEveryPage(record.meta)) found.add(source);
  return found;
}

/**
 * The migration of PDF extractor version 2 (and a sweep after any release that
 * queued OCR without asking): queued OCR jobs of PDFs whose every page has a
 * text layer, deleted — OCR would have read none of their pages. Running and
 * failed jobs are left as they are. Returns how many it deleted, by
 * organization. Reads each organization's queued OCR PDF jobs a chunk at a
 * time with their PDF records (by primary key), never the whole table.
 */
export async function dropTextLayerOcr(db: SqlDatabase, now = Date.now()): Promise<Map<string, number>> {
  const dropped = new Map<string, number>();
  const organizations = (await db.prepare(`SELECT DISTINCT organizationId FROM derive_jobs WHERE deriver = ? AND state = 'queued'`).all(OCR_DERIVER.name) as Row[])
    .map((row) => String(row.organizationId));
  for (const organizationId of organizations) {
    for (let after = ''; ;) {
      const jobs = await db.prepare(`SELECT source, name FROM derive_jobs WHERE organizationId = ? AND deriver = ? AND state = 'queued' AND source > ? ORDER BY source LIMIT ?`)
        .all(organizationId, OCR_DERIVER.name, after, CHUNK) as Row[];
      if (!jobs.length) break;
      after = String(jobs.at(-1)!.source);
      const text = [...await textLayerPdfs(db, organizationId, jobs.map((job) => ({ source: String(job.source), name: String(job.name) })))];
      if (text.length) await db.transaction(async () => {
        const result = await db.prepare(`DELETE FROM derive_jobs WHERE organizationId = ? AND deriver = ? AND state = 'queued' AND source IN (${text.map(() => '?').join(', ')})`)
          .run(organizationId, OCR_DERIVER.name, ...text);
        const n = Number(result.changes ?? 0);
        if (n) { await countQueued(db, organizationId, -n, now); dropped.set(organizationId, (dropped.get(organizationId) ?? 0) + n); }
      });
      if (jobs.length < CHUNK) break;
    }
  }
  return dropped;
}

/** The jobs of these sources by one deriver, by source (what is queued, running or failed). */
export async function deriveJobs(db: SqlDatabase, organizationId: string, sources: readonly string[], deriver: string): Promise<Map<string, DeriveJob>> {
  const found = new Map<string, DeriveJob>();
  const unique = [...new Set(sources)];
  for (let at = 0; at < unique.length; at += CHUNK) {
    const slice = unique.slice(at, at + CHUNK);
    const rows = await db.prepare(`SELECT * FROM derive_jobs WHERE organizationId = ? AND deriver = ? AND source IN (${slice.map(() => '?').join(', ')})`)
      .all(organizationId, deriver, ...slice) as Row[];
    for (const row of rows) found.set(String(row.source), jobFromRow(row));
  }
  return found;
}

export interface EnqueueOptions {
  priority: DerivePriority;
  now?: number;
  registry?: readonly DeriverSpec[];
  /** Backfill only: at most this many of the organization's backfill jobs of each deriver queued at once. */
  queuedMax?: number;
}

/**
 * Queue what these sightings need: a job per deriver that accepts the file
 * and has no current record of its source, unless one is queued already. A
 * write raises a queued backfill to write priority (someone is waiting on it);
 * a failed job stays failed unless its deriver's version moved on. Returns how
 * many jobs were added or raised.
 */
export async function enqueueDerivations(db: SqlDatabase, organizationId: string, sightings: readonly DeriveSighting[], options: EnqueueOptions): Promise<number> {
  const now = options.now ?? Date.now();
  const registry = options.registry ?? DERIVERS;
  let added = 0;
  for (const deriver of registry) {
    const wanted = new Map<string, DeriveSighting>();
    for (const sighting of sightings)
      if (isDerivedSource(sighting.source) && !wanted.has(sighting.source) && deriver.accepts({ name: sighting.name, ...(sighting.size !== undefined ? { size: sighting.size } : {}) }))
        wanted.set(sighting.source, sighting);
    // A PDF whose every page has a text layer needs no OCR (its PDF record says so): no job, nor a raised one.
    if (deriver.name === OCR_DERIVER.name) for (const source of await textLayerPdfs(db, organizationId, [...wanted.values()])) wanted.delete(source);
    if (!wanted.size) continue;
    const sources = [...wanted.keys()];
    const records = await derivedRecords(db, organizationId, sources, deriver.name);
    const jobs = await deriveJobs(db, organizationId, sources, deriver.name);
    const fresh: DeriveSighting[] = [];
    const again: DeriveSighting[] = [];
    let raise: string[] = [];
    for (const [source, sighting] of wanted) {
      const record = records.get(source);
      if (record && record.deriverVersion >= deriver.version) continue;
      const job = jobs.get(source);
      if (!job) fresh.push(sighting);
      else if (job.state === 'failed' ? job.deriverVersion < deriver.version : job.priority > options.priority && job.state === 'queued') {
        if (job.state === 'failed') again.push(sighting); else raise.push(source);
      }
    }
    let room = Number.POSITIVE_INFINITY;
    if (options.priority === DERIVE_PRIORITY.backfill && options.queuedMax !== undefined) {
      // Per deriver: a backfill of text extraction never takes the room a Photos view needs for its thumbnails.
      const queued = Number(((await db.prepare(`SELECT COUNT(*) AS n FROM derive_jobs WHERE organizationId = ? AND deriver = ? AND state = 'queued' AND priority = ?`)
        .get(organizationId, deriver.name, DERIVE_PRIORITY.backfill)) as Row | undefined)?.n ?? 0);
      room = Math.max(0, options.queuedMax - queued);
    }
    const insert = fresh.slice(0, room);
    let queuedNow = 0;
    for (let at = 0; at < insert.length; at += CHUNK) {
      const slice = insert.slice(at, at + CHUNK);
      const params: unknown[] = [];
      for (const sighting of slice)
        params.push(organizationId, sighting.source, deriver.name, deriver.version, sighting.projectId, sighting.place, sighting.path, sighting.version,
          sighting.name, sighting.size ?? null, options.priority, 'queued', 0, 0, now, now, now);
      const result = await db.prepare(`INSERT INTO derive_jobs (organizationId, source, deriver, deriverVersion, projectId, place, path, version, name, size,
        priority, state, attempts, refusals, runAfter, createdAt, updatedAt) VALUES ${placeholders(slice.length, 17)}
        ON CONFLICT (organizationId, source, deriver) DO NOTHING`).run(...params);
      queuedNow += Number(result.changes ?? 0);
    }
    for (const sighting of again) {
      const result = await db.prepare(`UPDATE derive_jobs SET state = 'queued', deriverVersion = ?, attempts = 0, refusals = 0, error = NULL, priority = ?,
        runAfter = ?, projectId = ?, place = ?, path = ?, version = ?, name = ?, size = ?, updatedAt = ?
        WHERE organizationId = ? AND source = ? AND deriver = ? AND state = 'failed'`)
        .run(deriver.version, options.priority, now, sighting.projectId, sighting.place, sighting.path, sighting.version, sighting.name, sighting.size ?? null,
          now, organizationId, sighting.source, deriver.name);
      queuedNow += Number(result.changes ?? 0);
    }
    if (options.priority === DERIVE_PRIORITY.backfill) raise = [];
    for (let at = 0; at < raise.length; at += CHUNK) {
      const slice = raise.slice(at, at + CHUNK);
      const result = await db.prepare(`UPDATE derive_jobs SET priority = ?, updatedAt = ? WHERE organizationId = ? AND deriver = ? AND state = 'queued' AND priority > ?
        AND source IN (${slice.map(() => '?').join(', ')})`).run(options.priority, now, organizationId, deriver.name, options.priority, ...slice);
      added += Number(result.changes ?? 0);
    }
    if (queuedNow) await countQueued(db, organizationId, queuedNow, now);
    added += queuedNow;
  }
  return added;
}

/**
 * Each deriver's room for more of the organization's backfill: `max` less
 * what it has queued at backfill priority, counted only up to `max` (one
 * index range each, LIMIT max), so a deriver's backlog of any size costs no
 * more to look at than a full queue.
 */
export async function backfillRoom(db: SqlDatabase, organizationId: string, derivers: readonly string[], max: number): Promise<Map<string, number>> {
  const room = new Map<string, number>();
  if (!derivers.length) return room;
  const one = `SELECT CAST(? AS TEXT) AS deriver, COUNT(*) AS n FROM (SELECT 1 AS one FROM derive_jobs WHERE organizationId = ? AND deriver = ? AND state = 'queued' AND priority = ?
    LIMIT ?) counted`;
  const rows = await db.prepare(derivers.map(() => one).join(' UNION ALL '))
    .all(...derivers.flatMap((deriver) => [deriver, organizationId, deriver, DERIVE_PRIORITY.backfill, max])) as Row[];
  for (const deriver of derivers) room.set(deriver, max);
  for (const row of rows) room.set(String(row.deriver), Math.max(0, max - Number(row.n)));
  return room;
}

/** The organization's queued count moves by `delta` (a row while it has any). */
async function countQueued(db: SqlDatabase, organizationId: string, delta: number, now: number): Promise<void> {
  await db.prepare(`INSERT INTO derive_queues (organizationId, queued, servedAt) VALUES (?, ?, 0)
    ON CONFLICT (organizationId) DO UPDATE SET queued = derive_queues.queued + excluded.queued`).run(organizationId, delta);
  if (delta < 0) await db.prepare('DELETE FROM derive_queues WHERE organizationId = ? AND queued <= 0').run(organizationId);
  void now;
}

/** What a write's activity rows give the queue: each file added, changed or moved with its content (data identities, Git blob ids). */
export function sightingsOfActivity(batch: { projectId: string; place: string; version: string; kind: 'data' | 'git';
  changes: ReadonlyArray<{ path: string; op: string; kind?: string; contentId?: string; size?: number }> }): DeriveSighting[] {
  const sightings: DeriveSighting[] = [];
  for (const change of batch.changes) {
    if (change.op === 'delete' || (change.kind ?? 'file') !== 'file' || !change.contentId) continue;
    const source = derivedSource(batch.kind, change.contentId);
    if (!source) continue;
    sightings.push({ source, projectId: batch.projectId, place: batch.place, path: change.path, version: batch.version,
      name: change.path.split('/').pop() ?? change.path, ...(change.size !== undefined ? { size: change.size } : {}) });
  }
  return sightings;
}

/**
 * The next job to run, claimed for `DERIVE_LEASE_MS`: from the organization
 * served longest ago that has one due, its highest priority, plain text before
 * the converter host's kinds and OCR after them, oldest first.
 * Claims are compare-and-swap on the row (no lock held), so several workers
 * and hosts can claim at once; an expired lease is taken over.
 */
export async function claimDeriveJob(db: SqlDatabase, now = Date.now(), leaseMs = DERIVE_LEASE_MS, derivers?: readonly string[],
  lanes: ReadonlyMap<string, number> = LANES): Promise<DeriveJob | undefined> {
  // A lease that ran out (a worker died, the host restarted): queued again, attempt counted.
  await reclaimExpired(db, now);
  // Only derivers this server can run now (no converters, or a converter host that is down: their jobs wait, untouched),
  // each its own index walk, so a deriver's backlog never makes another's claim read past it.
  const names = derivers ?? DERIVERS.map((deriver) => deriver.name);
  if (!names.length) return undefined;
  const rank = (row: Row) => Number(row.priority) * 3 + (lanes.get(String(row.deriver)) ?? 1);
  const queues = await db.prepare('SELECT organizationId FROM derive_queues WHERE queued > 0 ORDER BY servedAt, organizationId LIMIT 16').all() as Row[];
  for (const queue of queues) {
    const organizationId = String(queue.organizationId);
    for (let tries = 0; tries < 4; tries++) {
      let row: Row | undefined;
      for (const deriver of names)
        for (const priority of [DERIVE_PRIORITY.write, DERIVE_PRIORITY.backfill]) {
          const next = await db.prepare(`SELECT * FROM derive_jobs WHERE organizationId = ? AND deriver = ? AND state = 'queued' AND priority = ? AND runAfter <= ?
            ORDER BY runAfter LIMIT 1`).get(organizationId, deriver, priority, now) as Row | undefined;
          // Lowest priority first; within one, plain text's before every other's and a background deriver's (OCR) after them; then the oldest.
          if (next && (!row || rank(next) < rank(row) || (rank(next) === rank(row) && Number(next.runAfter) < Number(row.runAfter)))) row = next;
          if (next) break;
        }
      if (!row) {
        // Nothing due here (backing off, or only for a deriver that cannot run now): to the back of the turn, so it never holds a place ahead of others.
        if (!tries) await db.prepare('UPDATE derive_queues SET servedAt = ? WHERE organizationId = ?').run(now, organizationId);
        break;
      }
      const token = crypto.randomBytes(9).toString('base64url');
      const claimed = await db.transaction(async () => {
        const result = await db.prepare(`UPDATE derive_jobs SET state = 'running', claimToken = ?, claimedUntil = ?, updatedAt = ?
          WHERE organizationId = ? AND source = ? AND deriver = ? AND state = 'queued'`)
          .run(token, now + leaseMs, now, organizationId, row.source, row.deriver);
        if (!Number(result.changes)) return false;
        await db.prepare('UPDATE derive_queues SET queued = queued - 1, servedAt = ? WHERE organizationId = ?').run(now, organizationId);
        await db.prepare('DELETE FROM derive_queues WHERE organizationId = ? AND queued <= 0').run(organizationId);
        return true;
      });
      if (claimed) return { ...jobFromRow(row), state: 'running', claimToken: token, claimedUntil: now + leaseMs };
    }
  }
  return undefined;
}

/**
 * Each deriver's lane within a priority: 0 before the others (plain text, read
 * by the app in batches), 1 the rest, 2 after them (OCR). Without lanes an
 * organization's oldest job won whatever its deriver, so a converter backlog
 * queued first held every text job behind it, one PDF at a time.
 */
const LANES: ReadonlyMap<string, number> = new Map(DERIVERS.map((deriver) => [deriver.name, deriver.first ? 0 : deriver.background ? 2 : 1]));

/**
 * More due jobs of the claimed job's organization and deriver, claimed with
 * its token in one statement (a batch: plain text read through one Git
 * process a repository), up to `limit`. Each is the claimed job's until it
 * completes, fails or is deferred, like any claim.
 */
export async function claimMoreDeriveJobs(db: SqlDatabase, claimed: DeriveJob, limit: number, now = Date.now()): Promise<DeriveJob[]> {
  if (limit <= 0 || !claimed.claimToken) return [];
  return db.transaction(async () => {
    const result = await db.prepare(`UPDATE derive_jobs SET state = 'running', claimToken = ?, claimedUntil = ?, updatedAt = ?
      WHERE organizationId = ? AND deriver = ? AND state = 'queued' AND source IN (SELECT source FROM derive_jobs WHERE organizationId = ? AND deriver = ?
        AND state = 'queued' AND priority = ? AND runAfter <= ? ORDER BY runAfter LIMIT ?)`)
      .run(claimed.claimToken, claimed.claimedUntil ?? now + DERIVE_LEASE_MS, now, claimed.organizationId, claimed.deriver, claimed.organizationId, claimed.deriver,
        claimed.priority, now, limit);
    const taken = Number(result.changes ?? 0);
    if (!taken) return [];
    await db.prepare('UPDATE derive_queues SET queued = queued - ? WHERE organizationId = ?').run(taken, claimed.organizationId);
    await db.prepare('DELETE FROM derive_queues WHERE organizationId = ? AND queued <= 0').run(claimed.organizationId);
    const rows = await db.prepare(`SELECT * FROM derive_jobs WHERE organizationId = ? AND deriver = ? AND state = 'running' AND claimToken = ? AND source <> ?`)
      .all(claimed.organizationId, claimed.deriver, claimed.claimToken, claimed.source) as Row[];
    return rows.map(jobFromRow);
  });
}

async function reclaimExpired(db: SqlDatabase, now: number): Promise<void> {
  const expired = await db.prepare(`SELECT organizationId, source, deriver, claimToken FROM derive_jobs WHERE state = 'running' AND claimedUntil < ? LIMIT 50`)
    .all(now) as Row[];
  for (const row of expired) {
    await db.transaction(async () => {
      const result = await db.prepare(`UPDATE derive_jobs SET state = 'queued', claimToken = NULL, claimedUntil = NULL, attempts = attempts + 1,
        error = 'interrupted', runAfter = ?, updatedAt = ? WHERE organizationId = ? AND source = ? AND deriver = ? AND state = 'running' AND claimToken = ?`)
        .run(now, now, row.organizationId, row.source, row.deriver, row.claimToken);
      if (Number(result.changes)) await countQueued(db, String(row.organizationId), 1, now);
    });
  }
}

/** Keep a running job's claim; false when it was lost (taken over, or the job is gone). */
export async function renewDeriveClaim(db: SqlDatabase, job: Pick<DeriveJob, 'organizationId' | 'source' | 'deriver' | 'claimToken'>, now = Date.now(),
  leaseMs = DERIVE_LEASE_MS): Promise<boolean> {
  const result = await db.prepare(`UPDATE derive_jobs SET claimedUntil = ?, updatedAt = ? WHERE organizationId = ? AND source = ? AND deriver = ?
    AND state = 'running' AND claimToken = ?`).run(now + leaseMs, now, job.organizationId, job.source, job.deriver, job.claimToken ?? '');
  return Number(result.changes) > 0;
}

/** Keep every job claimed with this job's token (a batch shares one): how many are still held. */
export async function renewDeriveClaims(db: SqlDatabase, job: Pick<DeriveJob, 'organizationId' | 'deriver' | 'claimToken'>, now = Date.now(),
  leaseMs = DERIVE_LEASE_MS): Promise<number> {
  const result = await db.prepare(`UPDATE derive_jobs SET claimedUntil = ?, updatedAt = ? WHERE organizationId = ? AND deriver = ? AND state = 'running' AND claimToken = ?`)
    .run(now + leaseMs, now, job.organizationId, job.deriver, job.claimToken ?? '');
  return Number(result.changes ?? 0);
}

/**
 * A job done: its record (objects already stored) and the repository that
 * held its bytes, in one transaction that also deletes the job — only while
 * the claim is still this worker's. False when it was not (the record is not
 * written; the caller deletes the objects it stored only if no record names them).
 */
export async function completeDeriveJob(db: SqlDatabase, job: DeriveJob, record: Omit<DerivedRecord, 'organizationId' | 'source' | 'deriver' | 'deriverVersion' | 'createdAt'>,
  ref: { holder: string; sample: readonly string[] } | undefined, now = Date.now(), text?: { text: string; truncated?: boolean },
  /** An extractor's: whether its text is still wanted, asked inside the transaction under the organization's texts lock (Search inside files may have changed while it ran). */
  wanted?: () => Promise<boolean>): Promise<boolean> {
  return db.transaction(async () => {
    if (wanted) {
      await db.lock(textsLock(job.organizationId));
      // Turned off meanwhile: nothing kept, the job gone as one whose place does not index contents.
      if (!(await wanted())) {
        await db.prepare(`DELETE FROM derive_jobs WHERE organizationId = ? AND source = ? AND deriver = ? AND state = 'running' AND claimToken = ?`)
          .run(job.organizationId, job.source, job.deriver, job.claimToken ?? '');
        return false;
      }
    }
    const result = await db.prepare(`DELETE FROM derive_jobs WHERE organizationId = ? AND source = ? AND deriver = ? AND state = 'running' AND claimToken = ?`)
      .run(job.organizationId, job.source, job.deriver, job.claimToken ?? '');
    if (!Number(result.changes)) return false;
    await db.prepare(`INSERT INTO derived_files (organizationId, source, deriver, deriverVersion, objects, meta, bytes, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (organizationId, source, deriver) DO UPDATE SET deriverVersion = excluded.deriverVersion, objects = excluded.objects, meta = excluded.meta,
      bytes = excluded.bytes, createdAt = excluded.createdAt`)
      .run(job.organizationId, job.source, job.deriver, job.deriverVersion, JSON.stringify(record.objects), record.meta ? JSON.stringify(record.meta) : null,
        record.bytes, now);
    if (ref) await recordDerivedRef(db, job.organizationId, job.source, ref.holder, ref.sample, now);
    // A PDF found with a text layer on every page: its queued OCR job would read nothing, so it goes (a running one finishes as it would have).
    if (job.deriver === PDF_TEXT_DERIVER.name && textOnEveryPage(record.meta)) {
      const ocr = await db.prepare(`DELETE FROM derive_jobs WHERE organizationId = ? AND source = ? AND deriver = ? AND state = 'queued'`)
        .run(job.organizationId, job.source, OCR_DERIVER.name);
      if (Number(ocr.changes)) await countQueued(db, job.organizationId, -Number(ocr.changes), now);
    }
    // An extractor's text (C5b), under its name: with the record, so a record always means its text is there.
    if (text?.text) await putFileText(db, { organizationId: job.organizationId, source: job.source, extractor: job.deriver, text: text.text,
      ...(text.truncated ? { truncated: true } : {}) }, now);
    return true;
  });
}

/** The lock a text's save and *Search inside files* turning off both take: a text is never kept after its organization stopped wanting it. */
export const textsLock = (organizationId: string) => `file-texts:${organizationId}`;

/** A repository holds this source (its content blobs, sampled). */
export async function recordDerivedRef(db: SqlDatabase, organizationId: string, source: string, holder: string, sample: readonly string[], now = Date.now()): Promise<void> {
  await db.prepare(`INSERT INTO derived_refs (organizationId, source, holder, sample, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (organizationId, source, holder) DO UPDATE SET sample = excluded.sample, at = excluded.at`)
    .run(organizationId, source, holder, JSON.stringify(sample), now);
}

/**
 * A job failed: tried again after a backoff, or given up (`failed`, kept so a
 * view says so and nothing re-queues it until the deriver changes). A refusal
 * (the file cannot be converted) gives up sooner than an outage.
 */
export async function failDeriveJob(db: SqlDatabase, job: DeriveJob, error: string, refused: boolean, now = Date.now()): Promise<'retry' | 'failed' | 'lost'> {
  return db.transaction(async () => {
    const attempts = job.attempts + 1;
    const refusals = job.refusals + (refused ? 1 : 0);
    const give = attempts >= DERIVE_MAX_ATTEMPTS || refusals >= DERIVE_MAX_REFUSALS;
    const result = await db.prepare(`UPDATE derive_jobs SET state = ?, attempts = ?, refusals = ?, error = ?, runAfter = ?, claimToken = NULL, claimedUntil = NULL,
      updatedAt = ? WHERE organizationId = ? AND source = ? AND deriver = ? AND state = 'running' AND claimToken = ?`)
      .run(give ? 'failed' : 'queued', attempts, refusals, error.slice(0, 500), give ? now : now + deriveBackoffMs(attempts), now,
        job.organizationId, job.source, job.deriver, job.claimToken ?? '');
    if (!Number(result.changes)) return 'lost';
    if (!give) await countQueued(db, job.organizationId, 1, now);
    return give ? 'failed' : 'retry';
  });
}

/** A job this server could not run just now (its converter host is down): queued again at `runAfter`, no attempt counted. */
export async function deferDeriveJob(db: SqlDatabase, job: DeriveJob, runAfter: number, now = Date.now()): Promise<boolean> {
  return db.transaction(async () => {
    const result = await db.prepare(`UPDATE derive_jobs SET state = 'queued', runAfter = ?, claimToken = NULL, claimedUntil = NULL, updatedAt = ?
      WHERE organizationId = ? AND source = ? AND deriver = ? AND state = 'running' AND claimToken = ?`)
      .run(runAfter, now, job.organizationId, job.source, job.deriver, job.claimToken ?? '');
    if (!Number(result.changes)) return false;
    await countQueued(db, job.organizationId, 1, now);
    return true;
  });
}

/** A job whose bytes are nowhere now (the file changed or went before it ran): dropped. */
export async function dropDeriveJob(db: SqlDatabase, job: DeriveJob): Promise<void> {
  await db.prepare(`DELETE FROM derive_jobs WHERE organizationId = ? AND source = ? AND deriver = ? AND state = 'running' AND claimToken = ?`)
    .run(job.organizationId, job.source, job.deriver, job.claimToken ?? '');
}

/** What the queue holds now, by state and priority (for measuring and the operator). */
export async function deriveQueueStats(db: SqlDatabase, organizationId?: string, deriver?: string): Promise<{ queued: number; running: number; failed: number; backfill: number }> {
  const where = [...(organizationId ? ['organizationId = ?'] : []), ...(deriver ? ['deriver = ?'] : [])];
  const rows = await db.prepare(`SELECT state, priority, COUNT(*) AS n FROM derive_jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY state, priority`)
    .all(...(organizationId ? [organizationId] : []), ...(deriver ? [deriver] : [])) as Row[];
  const stats = { queued: 0, running: 0, failed: 0, backfill: 0 };
  for (const row of rows) {
    const n = Number(row.n);
    if (row.state === 'queued') stats.queued += n;
    if (row.state === 'running') stats.running += n;
    if (row.state === 'failed') stats.failed += n;
    if (row.state === 'queued' && Number(row.priority) === DERIVE_PRIORITY.backfill) stats.backfill += n;
  }
  return stats;
}

/** Each source a repository holds, with its sample, a page at a time (by source). */
export async function refsOfHolder(db: SqlDatabase, holder: string, after: string | undefined, limit: number)
  : Promise<Array<{ organizationId: string; source: string; sample: string[] }>> {
  const rows = await db.prepare(`SELECT organizationId, source, sample FROM derived_refs WHERE holder = ? ${after !== undefined ? 'AND source > ?' : ''}
    ORDER BY source LIMIT ?`).all(holder, ...(after !== undefined ? [after] : []), limit) as Row[];
  return rows.map((row) => ({ organizationId: String(row.organizationId), source: String(row.source), sample: JSON.parse(String(row.sample)) as string[] }));
}

/** The holders whose names start with `prefix` (a project's Git repositories: `git:<project>/`), by an index range. */
export async function holdersWithPrefix(db: SqlDatabase, prefix: string): Promise<string[]> {
  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  return (await db.prepare('SELECT DISTINCT holder FROM derived_refs WHERE holder >= ? AND holder < ?').all(prefix, end) as Row[]).map((row) => String(row.holder));
}

/**
 * A repository no longer holds these sources: their refs go, and each source
 * no repository holds any more loses its records, whose objects the caller
 * deletes (returned), and their texts. In one transaction, so a ref written meanwhile by a new
 * derivation of the same source keeps its record.
 */
export async function releaseDerivedRefs(db: SqlDatabase, organizationId: string, holder: string, sources: readonly string[])
  : Promise<Array<{ source: string; deriver: string; objects: DerivedObject[] }>> {
  if (!sources.length) return [];
  return db.transaction(async () => {
    const released: Array<{ source: string; deriver: string; objects: DerivedObject[] }> = [];
    for (let at = 0; at < sources.length; at += CHUNK) {
      const slice = sources.slice(at, at + CHUNK);
      const marks = slice.map(() => '?').join(', ');
      await db.prepare(`DELETE FROM derived_refs WHERE organizationId = ? AND holder = ? AND source IN (${marks})`).run(organizationId, holder, ...slice);
      const held = new Set((await db.prepare(`SELECT DISTINCT source FROM derived_refs WHERE organizationId = ? AND source IN (${marks})`)
        .all(organizationId, ...slice) as Row[]).map((row) => String(row.source)));
      const orphans = slice.filter((source) => !held.has(source));
      if (!orphans.length) continue;
      const omarks = orphans.map(() => '?').join(', ');
      const records = await db.prepare(`SELECT source, deriver, objects FROM derived_files WHERE organizationId = ? AND source IN (${omarks})`)
        .all(organizationId, ...orphans) as Row[];
      for (const row of records) released.push({ source: String(row.source), deriver: String(row.deriver), objects: JSON.parse(String(row.objects)) as DerivedObject[] });
      await db.prepare(`DELETE FROM derived_files WHERE organizationId = ? AND source IN (${omarks})`).run(organizationId, ...orphans);
      // And what the extractors kept of them (search's texts: no file holds those bytes any more).
      await db.prepare(`DELETE FROM file_texts WHERE organizationId = ? AND source IN (${omarks})`).run(organizationId, ...orphans);
    }
    return released;
  });
}

/** Every derived object key a record names (the reconciliation's references). */
export async function* derivedObjectKeys(db: SqlDatabase): AsyncGenerator<{ organizationId: string; source: string; variant: string }> {
  let after: [string, string, string] | undefined;
  for (;;) {
    const rows = await db.prepare(`SELECT organizationId, source, deriver, objects FROM derived_files
      ${after ? 'WHERE (organizationId > ?) OR (organizationId = ? AND source > ?) OR (organizationId = ? AND source = ? AND deriver > ?)' : ''}
      ORDER BY organizationId, source, deriver LIMIT 1000`)
      .all(...(after ? [after[0], after[0], after[1], after[0], after[1], after[2]] : [])) as Row[];
    for (const row of rows)
      for (const object of JSON.parse(String(row.objects)) as DerivedObject[])
        yield { organizationId: String(row.organizationId), source: String(row.source), variant: object.variant };
    if (rows.length < 1000) return;
    const last = rows.at(-1)!;
    after = [String(last.organizationId), String(last.source), String(last.deriver)];
  }
}

/** An organization's records and jobs, gone with it (its objects are left to the reconciliation). */
export async function deleteOrganizationDerivatives(db: SqlDatabase, organizationId: string): Promise<void> {
  for (const table of DERIVE_TABLE_NAMES) await db.prepare(`DELETE FROM ${table} WHERE organizationId = ?`).run(organizationId);
}

/**
 * The write-time hook (called at the end of `insertFileActivity`, in the
 * transaction that records the change): a job for every file the change
 * added, changed or moved that a deriver wants. A batch with no such file
 * costs nothing (decided from the names, before any query).
 */
export async function enqueueActivityDerivations(db: SqlDatabase, batch: { projectId: string; place: string; version: string; folded?: boolean;
  changes: ReadonlyArray<{ path: string; op: string; kind?: string; contentId?: string; size?: number }> }, registry: readonly DeriverSpec[] = DERIVERS): Promise<number> {
  // A write of more than the log keeps per file is folded into its folders: those files are derived when a view shows them.
  if (batch.folded) return 0;
  const candidates = batch.changes.filter((change) => change.op !== 'delete' && (change.kind ?? 'file') === 'file' && change.contentId
    && registry.some((deriver) => deriver.accepts({ name: change.path.split('/').pop() ?? '', ...(change.size !== undefined ? { size: change.size } : {}) })));
  if (!candidates.length) return 0;
  const project = await db.prepare('SELECT organizationId FROM projects WHERE id = ?').get(batch.projectId) as Row | undefined;
  if (!project?.organizationId) return 0;
  const data = !!await db.prepare('SELECT 1 FROM resource_attachments WHERE id = ? AND projectId = ?').get(batch.place, batch.projectId);
  return enqueueDerivations(db, String(project.organizationId), sightingsOfActivity({ ...batch, kind: data ? 'data' : 'git', changes: candidates }),
    { priority: DERIVE_PRIORITY.write, registry });
}
