import { describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import { insertFileActivity } from '../src/store/file-activity.js';
import {
  BACKFILL_QUEUED_MAX, DERIVE_DOWN, DERIVE_TABLES, backfillRoom, claimDeriveJob, completeDeriveJob, deriveJobs, deriveQueueStats, derivedObjectKeys, derivedRecords,
  claimMoreDeriveJobs, deferDeriveJob, dropTextLayerOcr, enqueueDerivations, failDeriveJob, refsOfHolder, releaseDerivedRefs, renewDeriveClaim, renewDeriveClaims,
} from '../src/store/derivatives.js';
import {
  DERIVE_PRIORITY, DERIVERS, EXTRACTORS, MEDIA_DERIVER, OCR_DERIVER, OFFICE_TEXT_DERIVER, PDF_TEXT_DERIVER, TEXT_DERIVER, derivedObjectKey, derivedSource,
  extractorsSignature, parseDerivedObjectKey, type DeriverSpec,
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

/** The queue's mechanics, with the thumbnail deriver alone (a picture is OCR's too: the extractors have tests of their own below). */
const mediaOnly = { registry: [MEDIA_DERIVER] };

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

describe('the text extractors (C5b)', () => {
  it('each takes its kind of file, by name and size: plain text, a PDF\'s text layer, Office and OpenDocument, and OCR of pictures and PDFs', () => {
    const takes = (spec: DeriverSpec, names: string[], size = 1000) => names.filter((name) => spec.accepts({ name, size }));
    const names = ['notes.md', 'data.csv', 'Makefile', 'paper.pdf', 'letter.docx', 'old.doc', 'sheet.xlsx', 'deck.pptx', 'story.odt', 'calc.ods', 'show.odp', 'memo.rtf',
      'scan.png', 'photo.JPG', 'phone.heic', 'clip.mp4', 'archive.zip'];
    expect(takes(TEXT_DERIVER, names)).toEqual(['notes.md', 'data.csv', 'Makefile']);
    expect(takes(PDF_TEXT_DERIVER, names)).toEqual(['paper.pdf']);
    expect(takes(OFFICE_TEXT_DERIVER, names)).toEqual(['letter.docx', 'old.doc', 'sheet.xlsx', 'deck.pptx', 'story.odt', 'calc.ods', 'show.odp', 'memo.rtf']);
    expect(takes(OCR_DERIVER, names)).toEqual(['paper.pdf', 'scan.png', 'photo.JPG', 'phone.heic']);
    // What each reads at most: plain text 4 MiB, Office 100 MiB, a picture to OCR 100 MiB, a PDF 300 MiB; nothing of an empty file.
    expect(takes(TEXT_DERIVER, ['big.md'], 5 * 2 ** 20)).toEqual([]);
    expect(takes(OFFICE_TEXT_DERIVER, ['big.docx'], 101 * 2 ** 20)).toEqual([]);
    expect(takes(OCR_DERIVER, ['big.png', 'big.pdf'], 101 * 2 ** 20)).toEqual(['big.pdf']);
    expect(takes(PDF_TEXT_DERIVER, ['big.pdf'], 301 * 2 ** 20)).toEqual([]);
    expect(takes(PDF_TEXT_DERIVER, ['empty.pdf'], 0)).toEqual([]);
    // All are governed by Search inside files; OCR alone runs behind the others.
    expect(EXTRACTORS.every((extractor) => extractor.contents && DERIVERS.includes(extractor))).toBe(true);
    expect(DERIVERS.filter((deriver) => deriver.background)).toEqual([OCR_DERIVER]);
    expect(DERIVERS.filter((deriver) => deriver.first)).toEqual([TEXT_DERIVER]);
    expect(extractorsSignature()).toBe('text1,pdf2,office1,ocr1');
  });
});

describe.each(storeBackends)('derivation queue ($name)', ({ name, open }) => {
  it('OCR runs after every other job of its priority in an organization, a written one still before any backfill', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    // A scan written at 100, a photo at 200 (OCR's and the thumbnail's), and a backfilled PDF at 50.
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1, 'scan.png')], { priority: DERIVE_PRIORITY.write, now: 100 });
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 2, 'photo.jpg')], { priority: DERIVE_PRIORITY.write, now: 200 });
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 3, 'paper.pdf')], { priority: DERIVE_PRIORITY.backfill, now: 50 });
    const order: string[] = [];
    for (let job; (job = await claimDeriveJob(store.db, 1_000));) order.push(`${job.deriver}:${job.name}`);
    expect(order).toEqual(['media:scan.png', 'media:photo.jpg', 'ocr:scan.png', 'ocr:photo.jpg', 'media:paper.pdf', 'pdf:paper.pdf', 'ocr:paper.pdf']);
    await store.close();
  });

  it('plain text runs before the converter host\'s kinds of its priority, however much older their backlog; a write still before any backfill', async () => {
    // tavya.io, 2026-12-18: a PDF and Office backfill queued at 11:13 won every one of its organization's turns over
    // plain text queued at 16:22, so 2,101 text jobs (read by the app, 200 a claim) waited behind ~5,000 one-file conversions.
    const store = await open();
    const { project, organizationId } = await withData(store);
    const extractors = { registry: EXTRACTORS };
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1, 'paper.pdf')], { ...extractors, priority: DERIVE_PRIORITY.backfill, now: 50 });
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 2, 'memo.docx')], { ...extractors, priority: DERIVE_PRIORITY.backfill, now: 60 });
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 3, 'notes.md'), sighting(project.id, 4, 'data.csv')],
      { ...extractors, priority: DERIVE_PRIORITY.backfill, now: 100 });
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 5, 'written.pdf')], { ...extractors, priority: DERIVE_PRIORITY.write, now: 200 });
    const order: string[] = [];
    for (let job; (job = await claimDeriveJob(store.db, 1_000));) order.push(`${job.deriver}:${job.name}`);
    expect(order).toEqual(['pdf:written.pdf', 'ocr:written.pdf', 'text:notes.md', 'text:data.csv', 'pdf:paper.pdf', 'office:memo.docx', 'ocr:paper.pdf']);
    // A text batch takes the rest of its kind at once, whatever is older of other kinds.
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 6, 'old.pdf')], { ...extractors, priority: DERIVE_PRIORITY.backfill, now: 1_000 });
    await enqueueDerivations(store.db, organizationId, [7, 8, 9].map((n) => sighting(project.id, n, `n${n}.md`)), { ...extractors, priority: DERIVE_PRIORITY.backfill, now: 2_000 });
    const first = (await claimDeriveJob(store.db, 3_000))!;
    expect(first).toMatchObject({ deriver: 'text', name: 'n7.md' });
    expect((await claimMoreDeriveJobs(store.db, first, 199, 3_000)).map((job) => job.name).sort()).toEqual(['n8.md', 'n9.md']);
    await store.close();
  });

  it('a worker that dies holding a text batch strands none of it: after the lease every job is queued again, counted once, and runs', async () => {
    // What a restart without a stop leaves (the process killed mid-batch): rows still \`running\` under a token nobody holds.
    const store = await open();
    const { project, organizationId } = await withData(store);
    const texts = Array.from({ length: 120 }, (_, n) => sighting(project.id, n + 1, `n${n + 1}.md`));
    await enqueueDerivations(store.db, organizationId, texts, { registry: [TEXT_DERIVER], priority: DERIVE_PRIORITY.backfill, now: 0 });
    const lease = 5 * 60_000;
    const first = (await claimDeriveJob(store.db, 10, lease))!;
    expect(await claimMoreDeriveJobs(store.db, first, 199, 10)).toHaveLength(119);
    expect(await deriveQueueStats(store.db, organizationId)).toMatchObject({ queued: 0, running: 120 });
    // The worker is gone. Within its lease nobody takes its jobs...
    expect(await claimDeriveJob(store.db, 10 + lease - 1, lease)).toBeUndefined();
    // ... after it, every one is queued again (50 a claim), its try counted, and the organization's turn counts them all.
    const counted = async () => Number(((await store.db.prepare('SELECT queued FROM derive_queues WHERE organizationId = ?').get(organizationId)) as { queued?: unknown } | undefined)?.queued ?? 0);
    for (let at = 0; at < 3; at++) expect(await claimDeriveJob(store.db, 10 + lease + 1, lease, [])).toBeUndefined();
    expect(await deriveQueueStats(store.db, organizationId)).toMatchObject({ queued: 120, running: 0 });
    expect(await counted()).toBe(120);
    // A new worker runs them all.
    const done = new Set<string>();
    for (let at = 0; ; at++) {
      const job = await claimDeriveJob(store.db, 20 + lease + at, lease);
      if (!job) break;
      const batch = [job, ...await claimMoreDeriveJobs(store.db, job, 199, 20 + lease + at)];
      for (const one of batch) {
        expect(one.attempts).toBe(1);
        expect(await completeDeriveJob(store.db, one, { objects: [], bytes: 0, meta: { chars: 1 } }, undefined, 30 + lease + at, { text: 'x' })).toBe(true);
        done.add(one.source);
      }
    }
    expect(done.size).toBe(120);
    expect(await deriveQueueStats(store.db, organizationId)).toMatchObject({ queued: 0, running: 0, failed: 0 });
    expect(await counted()).toBe(0);
    await store.close();
  });

  it('claims a batch of one organization\'s jobs of one deriver with one token, renews them together, and keeps a text with its record', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    const texts = Array.from({ length: 5 }, (_, n) => sighting(project.id, n + 1, `n${n + 1}.md`));
    await enqueueDerivations(store.db, organizationId, texts, { priority: DERIVE_PRIORITY.write, now: 10 });
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 9, 'later.md')], { priority: DERIVE_PRIORITY.backfill, now: 5 });
    const first = (await claimDeriveJob(store.db, 100, undefined, ['text']))!;
    const more = await claimMoreDeriveJobs(store.db, first, 10, 100);
    // Its priority's only: the backfilled one waits for a batch of its own.
    expect(more.map((job) => job.name).sort()).toEqual(['n2.md', 'n3.md', 'n4.md', 'n5.md']);
    expect(new Set(more.map((job) => job.claimToken))).toEqual(new Set([first.claimToken]));
    expect(await deriveQueueStats(store.db, organizationId)).toMatchObject({ queued: 1, running: 5 });
    expect(await renewDeriveClaims(store.db, first, 200)).toBe(5);
    // Done with its text: record and text in one transaction; an empty text keeps no row.
    expect(await completeDeriveJob(store.db, more[0]!, { objects: [], bytes: 0, meta: { chars: 5 } }, undefined, 300, { text: 'hello' })).toBe(true);
    expect(await completeDeriveJob(store.db, more[1]!, { objects: [], bytes: 0, meta: { chars: 0, binary: true } }, undefined, 300, { text: '' })).toBe(true);
    const kept = await store.db.prepare('SELECT source, extractor, text FROM file_texts ORDER BY source').all();
    expect(kept).toEqual([{ source: more[0]!.source, extractor: 'text', text: 'hello' }]);
    expect((await derivedRecords(store.db, organizationId, [more[0]!.source, more[1]!.source], 'text')).size).toBe(2);
    // A batch never takes another deriver's or organization's jobs, nor more than asked.
    expect(await claimMoreDeriveJobs(store.db, first, 10, 400)).toEqual([]);
    await store.close();
  });

  it('a source no repository holds any more loses its texts with its records', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1, 'paper.pdf')], { priority: DERIVE_PRIORITY.write, registry: [PDF_TEXT_DERIVER] });
    const job = (await claimDeriveJob(store.db, Date.now(), undefined, ['pdf']))!;
    await completeDeriveJob(store.db, job, { objects: [], bytes: 0, meta: { chars: 9, pages: 1 } }, { holder: 'repo-a', sample: ['b1'] }, Date.now(), { text: 'the words' });
    expect(await store.db.prepare('SELECT COUNT(*) AS n FROM file_texts').get()).toMatchObject({ n: 1 });
    expect(await releaseDerivedRefs(store.db, organizationId, 'repo-a', [job.source])).toEqual([{ source: job.source, deriver: 'pdf', objects: [] }]);
    expect(Number((await store.db.prepare('SELECT COUNT(*) AS n FROM file_texts').get() as { n: unknown }).n)).toBe(0);
    await store.close();
  });

  it('bounds queued backfill per deriver: an extraction backfill never takes the room a view needs for thumbnails', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    const pdfs = Array.from({ length: 30 }, (_, n) => sighting(project.id, n + 1, `doc${n + 1}.pdf`));
    expect(await enqueueDerivations(store.db, organizationId, pdfs, { priority: DERIVE_PRIORITY.backfill, queuedMax: 20, registry: [PDF_TEXT_DERIVER] })).toBe(20);
    expect(await enqueueDerivations(store.db, organizationId, pdfs, { priority: DERIVE_PRIORITY.backfill, queuedMax: 20, registry: [MEDIA_DERIVER] })).toBe(20);
    expect(await deriveQueueStats(store.db, organizationId, 'media')).toMatchObject({ backfill: 20 });
    await store.close();
  });

  it('counts each extractor\'s room for backfill on its own, and no further than the room: a backlog of any size reads as full', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    const scans = Array.from({ length: 40 }, (_, n) => sighting(project.id, n + 1, `scan${n + 1}.png`));
    const docs = Array.from({ length: 4 }, (_, n) => sighting(project.id, 100 + n, `doc${n}.pdf`));
    await enqueueDerivations(store.db, organizationId, scans, { priority: DERIVE_PRIORITY.backfill, registry: [OCR_DERIVER] });
    await enqueueDerivations(store.db, organizationId, docs, { priority: DERIVE_PRIORITY.backfill, registry: [PDF_TEXT_DERIVER] });
    // Written jobs take no backfill room, nor do another organization's.
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 200, 'note.md')], { priority: DERIVE_PRIORITY.write, registry: [TEXT_DERIVER] });
    await enqueueDerivations(store.db, 'org_other', docs, { priority: DERIVE_PRIORITY.backfill, registry: [OFFICE_TEXT_DERIVER, PDF_TEXT_DERIVER] });
    const names = EXTRACTORS.map((extractor) => extractor.name);
    expect(Object.fromEntries(await backfillRoom(store.db, organizationId, names, 10))).toEqual({ text: 10, pdf: 6, office: 10, ocr: 0 });
    expect(Object.fromEntries(await backfillRoom(store.db, organizationId, ['ocr'], 50))).toEqual({ ocr: 10 });
    expect((await backfillRoom(store.db, organizationId, [], 10)).size).toBe(0);
    await store.close();
  });

  it('gives a PDF whose every page has a text layer no OCR job: not queued, dropped when its layer is read, and swept by the migration (which keeps the rest)', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    const db = store.db;
    const ocr = { registry: [OCR_DERIVER] };
    const pdfRecord = async (organization: string, n: number, version: number, meta: Record<string, unknown>) =>
      db.prepare(`INSERT INTO derived_files (organizationId, source, deriver, deriverVersion, objects, meta, bytes, createdAt) VALUES (?, ?, 'pdf', ?, '[]', ?, 0, 1)`)
        .run(organization, `d-${hex(n)}`, version, JSON.stringify(meta));
    const queuedOcr = async (organization = organizationId) => (await db.prepare(`SELECT name, state FROM derive_jobs WHERE organizationId = ? AND deriver = 'ocr' ORDER BY name`)
      .all(organization) as Array<{ name: string; state: string }>).map((row) => `${row.name}:${row.state}`);
    const counted = async (organization = organizationId) => Number((await db.prepare('SELECT queued FROM derive_queues WHERE organizationId = ?').get(organization) as any)?.queued ?? 0);

    // Queued as an older release queued them (OCR for every PDF), before any record said which pages have text.
    const files = ['all-text.pdf', 'mixed.pdf', 'old-record.pdf', 'no-record.pdf', 'scan.png', 'running.pdf'];
    await enqueueDerivations(db, organizationId, files.map((file, n) => sighting(project.id, n + 1, file)), { ...ocr, priority: DERIVE_PRIORITY.backfill, now: 10 });
    await enqueueDerivations(db, 'org_other', [sighting(project.id, 1, 'all-text.pdf')], { ...ocr, priority: DERIVE_PRIORITY.backfill, now: 10 });
    // What the PDF extractor found: every page with text (version 2 says so), one page without, a version 1 record (says nothing of pages).
    await pdfRecord(organizationId, 1, 2, { pages: 2, textless: 0, chars: 900 });
    await pdfRecord(organizationId, 2, 2, { pages: 3, textless: 1, chars: 700 });
    await pdfRecord(organizationId, 3, 1, { pages: 1, chars: 400 });
    await pdfRecord(organizationId, 6, 2, { pages: 1, textless: 0, chars: 300 });
    // running.pdf's OCR job is already running: it finishes as it would have.
    await db.prepare(`UPDATE derive_jobs SET state = 'running', claimToken = 't', claimedUntil = 99999999999999 WHERE organizationId = ? AND name = 'running.pdf' AND deriver = 'ocr'`)
      .run(organizationId);
    await db.prepare('UPDATE derive_queues SET queued = queued - 1 WHERE organizationId = ?').run(organizationId);
    expect(await counted()).toBe(5);

    // The migration drops only the queued OCR job of the PDF known to have text on every page, here; another organization's record is its own.
    expect(Object.fromEntries(await dropTextLayerOcr(db, 20))).toEqual({ [organizationId]: 1 });
    expect(await queuedOcr()).toEqual(['mixed.pdf:queued', 'no-record.pdf:queued', 'old-record.pdf:queued', 'running.pdf:running', 'scan.png:queued']);
    expect(await queuedOcr('org_other')).toEqual(['all-text.pdf:queued']);
    expect(await counted()).toBe(4);
    // Run again, it finds nothing more.
    expect((await dropTextLayerOcr(db, 30)).size).toBe(0);

    // Seen again (a walk, the feed, a write): nothing queued for it, nor raised to write priority; the mixed one keeps its job.
    expect(await enqueueDerivations(db, organizationId, [sighting(project.id, 1, 'all-text.pdf')], { ...ocr, priority: DERIVE_PRIORITY.write, now: 40 })).toBe(0);
    expect(await queuedOcr()).not.toContain('all-text.pdf:queued');
    // Both extractors queued for a new PDF; its text layer, read first, has text on every page: its OCR job goes with that record, in one transaction.
    await enqueueDerivations(db, organizationId, [sighting(project.id, 7, 'new.pdf')], { registry: [PDF_TEXT_DERIVER, OCR_DERIVER], priority: DERIVE_PRIORITY.write, now: 50 });
    expect(await queuedOcr()).toContain('new.pdf:queued');
    const before = await counted();
    const layer = (await claimDeriveJob(db, 60, 60_000, ['pdf']))!;
    expect(layer).toMatchObject({ deriver: 'pdf', name: 'new.pdf' });
    expect(await completeDeriveJob(db, layer, { objects: [], meta: { pages: 4, textless: 0, chars: 2000 }, bytes: 0 }, undefined, 70)).toBe(true);
    expect(await queuedOcr()).not.toContain('new.pdf:queued');
    expect(await counted()).toBe(before - 2);
    // A layer with a page to OCR leaves its OCR job queued.
    await enqueueDerivations(db, organizationId, [sighting(project.id, 8, 'half.pdf')], { registry: [PDF_TEXT_DERIVER, OCR_DERIVER], priority: DERIVE_PRIORITY.write, now: 80 });
    const half = (await claimDeriveJob(db, 90, 60_000, ['pdf']))!;
    expect(await completeDeriveJob(db, half, { objects: [], meta: { pages: 4, textless: 2, chars: 900 }, bytes: 0 }, undefined, 100)).toBe(true);
    expect(await queuedOcr()).toContain('half.pdf:queued');
    expect(Number((await db.prepare('SELECT COUNT(*) AS n FROM derive_jobs WHERE organizationId = ? AND state = \'queued\'').get(organizationId) as any).n)).toBe(await counted());
    await store.close();
  });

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
    expect((await deriveQueueStats(store.db, organizationId, 'media')).queued).toBe(2);
    // A version whose swap fails records nothing, its jobs included.
    await expect(store.saveAndPromoteResourceRevision(revision('stale'), 'stale', { actor: 'user:owner', changes: [
      { path: 'late.jpg', op: 'add', contentId: hex(9), size: 1 }] })).rejects.toThrow();
    jobs = await deriveJobs(store.db, organizationId, [`d-${hex(9)}`], 'media');
    expect(jobs.size).toBe(0);
    // Deletions and folders queue nothing.
    await store.saveAndPromoteResourceRevision(revision(v1.id), v1.id, { actor: 'user:owner', changes: [
      { path: 'trip/a.jpg', op: 'delete', size: 3000 }, { path: 'trip', op: 'add', kind: 'folder' }] });
    expect((await deriveQueueStats(store.db, organizationId, 'media')).queued).toBe(2);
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
    await enqueueDerivations(store.db, a.organizationId, [1, 2, 3].map((n) => sighting(a.project.id, n)), { ...mediaOnly, priority: DERIVE_PRIORITY.write, now: 100 });
    await enqueueDerivations(store.db, a.organizationId, [4].map((n) => sighting(a.project.id, n)), { ...mediaOnly, priority: DERIVE_PRIORITY.backfill, now: 50 });
    await enqueueDerivations(store.db, 'org_b', [10].map((n) => sighting(b.project.id, n)), { ...mediaOnly, priority: DERIVE_PRIORITY.write, now: 200 });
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
    await enqueueDerivations(store.db, a.organizationId, [sighting(a.project.id, 1)], { ...mediaOnly, priority: DERIVE_PRIORITY.write, now: 100, registry });
    await enqueueDerivations(store.db, 'org_b', [sighting(b.project.id, 2, 'notes.txt')], { ...mediaOnly, priority: DERIVE_PRIORITY.write, now: 200, registry });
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
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1), sighting(project.id, 2)], { ...mediaOnly, priority: DERIVE_PRIORITY.write, now: 0 });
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
    expect(await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1)], { ...mediaOnly, priority: DERIVE_PRIORITY.write, now: 600_000 })).toBe(0);
    expect((await deriveJobs(store.db, organizationId, [`d-${hex(1)}`], 'media')).get(`d-${hex(1)}`)).toMatchObject({ state: 'failed', error: 'not an image' });
    // ... until its deriver changes.
    const next: DeriverSpec = { ...MEDIA_DERIVER, version: MEDIA_DERIVER.version + 1 };
    expect(await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1)], { ...mediaOnly, priority: DERIVE_PRIORITY.write, now: 600_000, registry: [next] })).toBe(1);
    await store.close();
  });

  it('a job whose worker died is taken over once its lease runs out; the first worker can neither renew nor complete it', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 2)], { ...mediaOnly, priority: DERIVE_PRIORITY.write, now: 0 });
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
    expect(await enqueueDerivations(store.db, organizationId, [sighting(project.id, 2)], { ...mediaOnly, priority: DERIVE_PRIORITY.write })).toBe(0);
    expect((await deriveQueueStats(store.db, organizationId))).toMatchObject({ running: 0, queued: 0 });
    await store.close();
  });

  it('bounds an organization\'s queued backfill, and a write raises a queued backfill to write priority', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    const many = Array.from({ length: 30 }, (_, n) => sighting(project.id, n + 1));
    expect(await enqueueDerivations(store.db, organizationId, many, { ...mediaOnly, priority: DERIVE_PRIORITY.backfill, queuedMax: 20 })).toBe(20);
    expect(await enqueueDerivations(store.db, organizationId, many, { ...mediaOnly, priority: DERIVE_PRIORITY.backfill, queuedMax: 20 })).toBe(0);
    expect((await deriveQueueStats(store.db, organizationId))).toMatchObject({ queued: 20, backfill: 20 });
    expect(BACKFILL_QUEUED_MAX).toBeGreaterThan(100);
    // Someone uploads #25 (never queued) and #5 (queued as backfill).
    expect(await enqueueDerivations(store.db, organizationId, [sighting(project.id, 25), sighting(project.id, 5)], { ...mediaOnly, priority: DERIVE_PRIORITY.write })).toBe(2);
    const first = (await claimDeriveJob(store.db))!;
    const second = (await claimDeriveJob(store.db))!;
    expect([first.source, second.source].sort()).toEqual([`d-${hex(5)}`, `d-${hex(25)}`]);
    await store.close();
  });

  it('keeps derived objects while a repository holds their source, and gives them up with the last one', async () => {
    const store = await open();
    const { project, organizationId } = await withData(store);
    await enqueueDerivations(store.db, organizationId, [sighting(project.id, 1)], { ...mediaOnly, priority: DERIVE_PRIORITY.write });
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
