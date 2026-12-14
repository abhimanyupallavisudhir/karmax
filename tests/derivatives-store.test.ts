import { describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import { insertFileActivity } from '../src/store/file-activity.js';
import {
  BACKFILL_QUEUED_MAX, DERIVE_DOWN, DERIVE_TABLES, claimDeriveJob, completeDeriveJob, deriveJobs, deriveQueueStats, derivedObjectKeys, derivedRecords,
  deferDeriveJob, enqueueDerivations, failDeriveJob, refsOfHolder, releaseDerivedRefs, renewDeriveClaim,
} from '../src/store/derivatives.js';
import {
  DERIVE_PRIORITY, MEDIA_DERIVER, derivedObjectKey, derivedSource, parseDerivedObjectKey, type DeriverSpec,
} from '../src/domain/derivatives.js';

/**
 * The derivation queue at the store (wiki planned/files-drive D10): jobs
 * queued in the transaction that records a file change, one per
 * (organization, content, deriver), claimed fairly across organizations,
 * retried with backoff, taken over when a worker dies, and the records and
 * references that decide when derived objects go — SQLite and PostgreSQL.
 */

const hex = (n: number) => n.toString(16).padStart(40, '0');

async function tables(store: Store, backend: string): Promise<string[]> {
  return (await store.db.prepare(backend === 'PostgreSQL'
    ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()'
    : "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
    .filter((name) => name.startsWith('derive')).sort();
}

async function withData(store: Store, name = 'Drive') {
  await store.claimPersonalOrganization('owner');
  const project = await store.createProject(name);
  const attachment = await store.createResourceAttachment({ id: `resource_${name.toLowerCase()}`, organizationId: project.organizationId!, projectId: project.id,
    name: 'photos', driver: 'volume@1', target: { kind: 'path', path: 'photos' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [],
    publish: 'review' });
  let n = 0;
  const revision = (base: string | undefined) => ({ attachmentId: attachment.id, parentRevisionId: base, engine: 'restic@1',
    sealedRef: JSON.stringify({ snapshot: `${String(++n).padStart(2, '0')}${'a'.repeat(62)}` }), rootDigest: `digest-${n}`, bytes: n, files: n });
  return { project, attachment, revision, organizationId: project.organizationId! };
}

const sighting = (projectId: string, n: number, name = `p${n}.jpg`) =>
  ({ source: `d-${hex(n)}`, projectId, place: 'resource_x', path: `a/${name}`, version: 'v1', name, size: 1000 });

describe('derived object keys', () => {
  it('name a source within its organization, and only valid ones', () => {
    const source = derivedSource('data', hex(7))!;
    expect(source).toBe(`d-${hex(7)}`);
    expect(derivedSource('git', 'not hex')).toBeUndefined();
    const key = derivedObjectKey('org_a', source, 'thumb-512.webp');
    expect(key).toBe(`derived/org_a/00/${source}/thumb-512.webp`);
    expect(parseDerivedObjectKey(key)).toEqual({ organizationId: 'org_a', source, variant: 'thumb-512.webp' });
    expect(parseDerivedObjectKey('derived/org_a/11/' + source + '/thumb-512.webp')).toBeUndefined();
    expect(() => derivedObjectKey('org/../x', source, 'thumb')).toThrow();
  });

  it('the media deriver takes pictures, PDFs, videos and Office documents, by name and size', () => {
    for (const name of ['a.JPG', 'b.heic', 'c.pdf', 'd.mov', 'e.docx', 'f.pptx', 'g.webp', 'h.xlsx']) expect(MEDIA_DERIVER.accepts({ name, size: 10 })).toBe(true);
    for (const name of ['a.txt', 'b', 'c.svg', 'd.zip']) expect(MEDIA_DERIVER.accepts({ name, size: 10 })).toBe(false);
    expect(MEDIA_DERIVER.accepts({ name: 'huge.jpg', size: 500 * 2 ** 20 })).toBe(false);
    expect(MEDIA_DERIVER.accepts({ name: 'huge.mp4', size: 50 * 2 ** 30 })).toBe(true);
    expect(MEDIA_DERIVER.accepts({ name: 'empty.png', size: 0 })).toBe(false);
  });
});

describe.each(storeBackends)('derivation queue ($name)', ({ name, open }) => {
  it('makes its tables on boot, and goes back down and up again', async () => {
    const store = await open();
    const all = ['derive_jobs', 'derive_queues', 'derived_files', 'derived_refs'];
    expect(await tables(store, name)).toEqual(all);
    await store.db.exec(DERIVE_DOWN);
    expect(await tables(store, name)).toEqual([]);
    await store.db.exec(DERIVE_TABLES);
    expect(await tables(store, name)).toEqual(all);
    await store.close();
  });

  it('queues a job per content with the version that adds it, once for the same bytes in two places, and nothing when the version is not saved', async () => {
    const store = await open();
    const { attachment, revision, organizationId } = await withData(store);
    const v1 = await store.saveAndPromoteResourceRevision(revision(undefined), undefined, { actor: 'user:owner', changes: [
      { path: 'trip/a.jpg', op: 'add', contentId: hex(1), size: 3000 }, { path: 'copy/a.jpg', op: 'add', contentId: hex(1), size: 3000 },
      { path: 'notes.txt', op: 'add', contentId: hex(2), size: 10 }, { path: 'deck.pptx', op: 'add', contentId: hex(3), size: 5000 },
    ] });
    let jobs = await deriveJobs(store.db, organizationId, [`d-${hex(1)}`, `d-${hex(2)}`, `d-${hex(3)}`], 'media');
    expect([...jobs.keys()].sort()).toEqual([`d-${hex(1)}`, `d-${hex(3)}`]);
    const photo = jobs.get(`d-${hex(1)}`)!;
    expect(photo).toMatchObject({ place: attachment.id, version: v1.id, priority: DERIVE_PRIORITY.write, state: 'queued', name: 'a.jpg', size: 3000 });
    expect((await deriveQueueStats(store.db, organizationId)).queued).toBe(2);
    // A version whose swap fails records nothing, its jobs included.
    await expect(store.saveAndPromoteResourceRevision(revision('stale'), 'stale', { actor: 'user:owner', changes: [
      { path: 'late.jpg', op: 'add', contentId: hex(9), size: 1 }] })).rejects.toThrow();
    jobs = await deriveJobs(store.db, organizationId, [`d-${hex(9)}`], 'media');
    expect(jobs.size).toBe(0);
    // Deletions and folders queue nothing.
    await store.saveAndPromoteResourceRevision(revision(v1.id), v1.id, { actor: 'user:owner', changes: [
      { path: 'trip/a.jpg', op: 'delete', size: 3000 }, { path: 'trip', op: 'add', kind: 'folder' }] });
    expect((await deriveQueueStats(store.db, organizationId)).queued).toBe(2);
    await store.close();
  });

  it('queues Git files by blob id', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    await insertFileActivity(store.db, { projectId: project.id, place: 'site', version: 'c0ffee', at: 1, actor: 'user:owner', via: 'files',
      changes: [{ path: 'img/logo.png', op: 'add', contentId: hex(5), size: 900 }, { path: 'README.md', op: 'add', contentId: hex(6), size: 9 }] });
    const jobs = await deriveJobs(store.db, organizationId, [`g-${hex(5)}`, `d-${hex(5)}`], 'media');
    expect([...jobs.keys()]).toEqual([`g-${hex(5)}`]);
    expect(jobs.get(`g-${hex(5)}`)).toMatchObject({ place: 'site', version: 'c0ffee', path: 'img/logo.png' });
    await store.close();
  });

  it('serves organizations in turn, writes before backfills, oldest first', async () => {
    const store = await open();
    const a = await withData(store, 'A');
    const b = await withData(store, 'B');
    // Organizations differ: projects in one personal organization share it, so B gets its own.
    await store.db.prepare('UPDATE projects SET organizationId = ? WHERE id = ?').run('org_b', b.project.id);
    await enqueueDerivations(store.db, a.organizationId, [1, 2, 3].map((n) => sighting(a.project.id, n)), { priority: DERIVE_PRIORITY.write, now: 100 });
    await enqueueDerivations(store.db, a.organizationId, [4].map((n) => sighting(a.project.id, n)), { priority: DERIVE_PRIORITY.backfill, now: 50 });
    await enqueueDerivations(store.db, 'org_b', [10].map((n) => sighting(b.project.id, n)), { priority: DERIVE_PRIORITY.write, now: 200 });
    const order: string[] = [];
    for (let at = 0; at < 5; at++) {
      const job = await claimDeriveJob(store.db, 1_000 + at);
      order.push(`${job!.organizationId === 'org_b' ? 'B' : 'A'}${Number.parseInt(job!.source.slice(2), 16)}`);
    }
    // The first two are one from each (in either order: neither was served yet), then A's in order, its backfill last.
    expect(order.slice(0, 2).sort()).toEqual(['A1', 'B10']);
    expect(order.slice(2)).toEqual(['A2', 'A3', 'A4']);
    expect(await claimDeriveJob(store.db, 2_000)).toBeUndefined();
    await store.close();
  });

  it('claims only for derivers that can run now; a deferred job waits without an attempt counted, and an organization with nothing due goes to the back', async () => {
    const store = await open();
    const a = await withData(store, 'A');
    const b = await withData(store, 'B');
    await store.db.prepare('UPDATE projects SET organizationId = ? WHERE id = ?').run('org_b', b.project.id);
    const text: DeriverSpec = { name: 'text', version: 1, accepts: (file) => file.name.endsWith('.txt') };
    const registry = [MEDIA_DERIVER, text];
    await enqueueDerivations(store.db, a.organizationId, [sighting(a.project.id, 1)], { priority: DERIVE_PRIORITY.write, now: 100, registry });
    await enqueueDerivations(store.db, 'org_b', [sighting(b.project.id, 2, 'notes.txt')], { priority: DERIVE_PRIORITY.write, now: 200, registry });
    // The converters are down: only text runs; A (media only) holds no place ahead of B.
    expect(await claimDeriveJob(store.db, 1_000, undefined, [])).toBeUndefined();
    const first = await claimDeriveJob(store.db, 1_000, undefined, ['text']);
    expect(first).toMatchObject({ organizationId: 'org_b', deriver: 'text' });
    expect(await claimDeriveJob(store.db, 1_001, undefined, ['text'])).toBeUndefined();
    // Back up: A's media job runs; deferred (the host went down again mid-job), it is queued again, attempts untouched.
    const media = await claimDeriveJob(store.db, 1_002, undefined, ['media', 'text']);
    expect(media).toMatchObject({ organizationId: a.organizationId, deriver: 'media', attempts: 0 });
    expect(await deferDeriveJob(store.db, media!, 5_000, 1_003)).toBe(true);
    expect(await deferDeriveJob(store.db, media!, 5_000, 1_003)).toBe(false);
    expect(await claimDeriveJob(store.db, 4_999, undefined, ['media'])).toBeUndefined();
    expect(await claimDeriveJob(store.db, 5_000, undefined, ['media'])).toMatchObject({ deriver: 'media', attempts: 0 });
    expect(await deriveQueueStats(store.db)).toMatchObject({ queued: 0, running: 2 });
    await store.close();
  });

  it('retries after a backoff, gives up after its attempts (sooner for a refused file), and is taken over when its worker dies', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1), sighting(project.id, 2)], { priority: DERIVE_PRIORITY.write, now: 0 });
    let job = (await claimDeriveJob(store.db, 10))!;
    const lease = 10 * 60_000;
    expect(await failDeriveJob(store.db, job, 'object store down', false, 20)).toBe('retry');
    // Not due for a minute: the other job runs first.
    const other = (await claimDeriveJob(store.db, 30, lease))!;
    expect(other.source).toBe(`d-${hex(2)}`);
    expect(await claimDeriveJob(store.db, 40)).toBeUndefined();
    job = (await claimDeriveJob(store.db, 20 + 60_000))!;
    expect(job).toMatchObject({ source: `d-${hex(1)}`, attempts: 1 });
    // A refusal twice: failed, kept, not queued again by another write of the same bytes.
    expect(await failDeriveJob(store.db, job, 'not an image', true, 70_000)).toBe('retry');
    job = (await claimDeriveJob(store.db, 70_000 + 5 * 60_000))!;
    expect(await failDeriveJob(store.db, job, 'not an image', true, 500_000)).toBe('failed');
    expect(await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1)], { priority: DERIVE_PRIORITY.write, now: 600_000 })).toBe(0);
    expect((await deriveJobs(store.db, organizationId, [`d-${hex(1)}`], 'media')).get(`d-${hex(1)}`)).toMatchObject({ state: 'failed', error: 'not an image' });
    // ... until its deriver changes.
    const next: DeriverSpec = { ...MEDIA_DERIVER, version: MEDIA_DERIVER.version + 1 };
    expect(await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1)], { priority: DERIVE_PRIORITY.write, now: 600_000, registry: [next] })).toBe(1);
    await store.close();
  });

  it('a job whose worker died is taken over once its lease runs out; the first worker can neither renew nor complete it', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 2)], { priority: DERIVE_PRIORITY.write, now: 0 });
    const other = (await claimDeriveJob(store.db, 30))!;
    expect(await renewDeriveClaim(store.db, other, 50)).toBe(true);
    expect(await claimDeriveJob(store.db, 50 + 5 * 60_000 - 1)).toBeUndefined();
    const taken = (await claimDeriveJob(store.db, 50 + 5 * 60_000 + 1))!;
    expect([taken.source, taken.attempts]).toEqual([`d-${hex(2)}`, 1]);
    expect(await completeDeriveJob(store.db, other, { objects: [], bytes: 0 }, undefined)).toBe(false);
    expect(await renewDeriveClaim(store.db, other)).toBe(false);
    expect(await completeDeriveJob(store.db, taken, { objects: [{ variant: 'thumb-512.webp', bytes: 10, type: 'image/webp' }], bytes: 10, meta: { kind: 'image' } },
      { holder: 'repo-1', sample: ['b1'] })).toBe(true);
    expect((await derivedRecords(store.db, organizationId, [`d-${hex(2)}`], 'media')).get(`d-${hex(2)}`)).toMatchObject({ bytes: 10, meta: { kind: 'image' } });
    // Done: the same bytes seen again queue nothing.
    expect(await enqueueDerivations(store.db, organizationId, [sighting(project.id, 2)], { priority: DERIVE_PRIORITY.write })).toBe(0);
    expect((await deriveQueueStats(store.db, organizationId))).toMatchObject({ running: 0, queued: 0 });
    await store.close();
  });

  it('bounds an organization\'s queued backfill, and a write raises a queued backfill to write priority', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    const many = Array.from({ length: 30 }, (_, n) => sighting(project.id, n + 1));
    expect(await enqueueDerivations(store.db, organizationId, many, { priority: DERIVE_PRIORITY.backfill, queuedMax: 20 })).toBe(20);
    expect(await enqueueDerivations(store.db, organizationId, many, { priority: DERIVE_PRIORITY.backfill, queuedMax: 20 })).toBe(0);
    expect((await deriveQueueStats(store.db, organizationId))).toMatchObject({ queued: 20, backfill: 20 });
    expect(BACKFILL_QUEUED_MAX).toBeGreaterThan(100);
    // Someone uploads #25 (never queued) and #5 (queued as backfill).
    expect(await enqueueDerivations(store.db, organizationId, [sighting(project.id, 25), sighting(project.id, 5)], { priority: DERIVE_PRIORITY.write })).toBe(2);
    const first = (await claimDeriveJob(store.db))!;
    const second = (await claimDeriveJob(store.db))!;
    expect([first.source, second.source].sort()).toEqual([`d-${hex(5)}`, `d-${hex(25)}`]);
    await store.close();
  });

  it('keeps derived objects while a repository holds their source, and gives them up with the last one', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1)], { priority: DERIVE_PRIORITY.write });
    const job = (await claimDeriveJob(store.db))!;
    const objects = [{ variant: 'thumb-512.webp', bytes: 10, type: 'image/webp' }];
    await completeDeriveJob(store.db, job, { objects, bytes: 10 }, { holder: 'repo-a', sample: ['b1', 'b2'] });
    const { recordDerivedRef } = await import('../src/store/derivatives.js');
    await recordDerivedRef(store.db, organizationId, job.source, 'repo-b', ['c1']);
    expect(await refsOfHolder(store.db, 'repo-a', undefined, 10)).toEqual([{ organizationId, source: job.source, sample: ['b1', 'b2'] }]);
    expect(await releaseDerivedRefs(store.db, organizationId, 'repo-a', [job.source])).toEqual([]);
    expect((await derivedRecords(store.db, organizationId, [job.source], 'media')).size).toBe(1);
    const keys: string[] = [];
    for await (const key of derivedObjectKeys(store.db)) keys.push(derivedObjectKey(key.organizationId, key.source, key.variant));
    expect(keys).toEqual([derivedObjectKey(organizationId, job.source, 'thumb-512.webp')]);
    expect(await releaseDerivedRefs(store.db, organizationId, 'repo-b', [job.source])).toEqual([{ source: job.source, deriver: 'media', objects }]);
    expect((await derivedRecords(store.db, organizationId, [job.source], 'media')).size).toBe(0);
    await store.close();
  });
});
