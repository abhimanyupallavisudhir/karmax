import { Readable } from 'node:stream';
import type { Store } from '../store/db.js';
import type { ObjectStore } from '../store/objects.js';
import {
  BACKFILL_QUEUED_MAX, DERIVE_LEASE_MS, claimDeriveJob, claimMoreDeriveJobs, completeDeriveJob, deferDeriveJob, deriveJobs, derivedRecords, dropDeriveJob, dropTextLayerOcr,
  enqueueDerivations, failDeriveJob, holdersWithPrefix, refsOfHolder, releaseDerivedRefs, renewDeriveClaims, textLayerPdfs, type DeriveJob, type DerivedRecord,
} from '../store/derivatives.js';
import {
  DERIVERS, DERIVE_PRIORITY, DeriveOutdated, DeriveRefusal, DeriveUnavailable, MEDIA_DERIVER, MEDIA_VARIANTS, OCR_DERIVER, PDF_TEXT_DERIVER, derivedObjectKey, derivedSource,
  mediaKind, type DeriverSpec, type MediaMeta,
} from '../domain/derivatives.js';
import { entryContent, FileNotFoundError, type FileEntry, type FileNode, type FileReadOptions, type OpenedFile, type ProjectFiles } from '../world/project-files.js';
import type { Converters } from '../world/derive/converters.js';
import { DERIVER_IMPLEMENTATIONS, type Deriver } from '../world/derive/media.js';
import type { FilesActivity } from './files-activity.js';
import { deriveMetrics, type DeriveMetrics, type DeriveStepTimes } from './derive-metrics.js';
import { contentIndexing, textWanted } from './files-search.js';
import { TEXT_FILE_MAX } from '../domain/file-search.js';

/**
 * Files' derived files at the platform (wiki planned/files-drive D10;
 * features/project-files § Thumbnails and previews): what a listing says of
 * each file's thumbnail, the derived objects a reader of the file is served,
 * the lazy backfill of files nobody derived yet, the worker that runs the
 * queue, and the cleanup after a prune.
 *
 * Access is never decided here: every caller has already read the file's node
 * through Files (a member, a share, a public link), and what is served is
 * found from that node's own content identity. A derived object is therefore
 * only ever served to someone who could read its source at that path.
 */

/** What a listing tells of one file (with `?derived=1`). */
export type DerivedState =
  | ({ thumb: true; v: string } & Partial<Omit<MediaMeta, 'kind'>> & { kind?: MediaMeta['kind'] })
  | { pending: true }
  | { failed: true };

export type DerivedVariant = 'thumb' | 'preview';

export interface DerivationsDeps {
  store: Store;
  /** Where derived objects are kept; without one nothing is made or served. */
  objects?: ObjectStore;
  files: Pick<ProjectFiles, 'open' | 'readBlobs'>;
  activity: Pick<FilesActivity, 'placeInfo' | 'filesPath' | 'layout' | 'locate'>;
  converters?: Converters;
  implementations?: Readonly<Record<string, Deriver>>;
  registry?: readonly DeriverSpec[];
  /** Jobs run at once (each a converter at a time): the host's CPU they may take. */
  concurrency?: number;
  /** How often an idle worker looks for work. */
  pollMs?: number;
  log?: (line: string) => void;
  now?: () => number;
  /** Where each job's step times go (default this process's `deriveMetrics`). */
  metrics?: DeriveMetrics;
  /** How often the summary of jobs' step times and the Git mirrors is logged (default 10 minutes; 0: never). */
  summaryMs?: number;
}

/** At most this many entries of one listing are looked up (a Photos view of 100,000 files says what it can). */
export const LISTING_LOOKUP_MAX = 5_000;
/** How long a deriver the converter host does not know yet (an outdated container) is left alone before the host is asked again. */
export const OUTDATED_RETRY_MS = 5 * 60_000;
/** How long a converter host that did not answer is left alone before its jobs are tried again. */
export const CONVERTERS_DOWN_MS = 30_000;
/** How long an OCR job of a PDF waits, when it comes up, for that PDF's text layer to be read first (it may need no OCR). */
export const PDF_FIRST_MS = 60_000;
/** The same, while that text layer is being read (it takes seconds). */
export const PDF_READING_MS = 5_000;
/** A sample of a content's blobs: enough that a prune removing any of the content is noticed. */
const SAMPLE_BLOBS = 8;
/** How often the deriver logs its jobs' step times and the Git mirrors' clones and evictions. */
export const SUMMARY_MS = 10 * 60_000;

export class Derivations {
  private readonly organizations = new Map<string, Promise<string | undefined>>();
  private running = false;
  /** Whether this process swept the queue's OCR jobs of PDFs with a text layer on every page (once, at the first start). */
  private swept = false;
  private loops: Promise<void>[] = [];
  private readonly waiting = new Set<() => void>();
  /** Wake idle workers: something was just queued. */
  private wake(): void { for (const done of this.waiting) done(); }
  /** Measured: what each run took, by kind (benchmarks read it). */
  readonly timings: Array<{ kind: string; deriver: string; ms: number; bytesRead?: number; bytes: number; ok: boolean; steps: DeriveStepTimes }> = [];
  private summaryTimer: ReturnType<typeof setInterval> | undefined;
  /** Aborted by stop(): a conversion in flight hangs up, a batch ends between two files, and what is left stays queued. */
  private stopping = new AbortController();

  /** Until when the converter host is taken as down (it did not answer). */
  private convertersDownUntil = 0;
  /** Background derivers' jobs (OCR) running in this process now, and reserved by a claim in progress. */
  private backgroundRunning = 0;
  /** Derivers the converter host does not know yet (it predates them), until when their jobs are left alone. */
  private readonly outdatedUntil = new Map<string, number>();

  constructor(private readonly deps: DerivationsDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private get registry(): readonly DeriverSpec[] { return this.deps.registry ?? DERIVERS; }
  private get implementations(): Readonly<Record<string, Deriver>> { return this.deps.implementations ?? DERIVER_IMPLEMENTATIONS; }

  /** Whether this server makes thumbnails at all (it has a converter host; it may be down for a while). */
  get thumbnails(): boolean { return !!this.deps.converters && !!this.deps.objects && !!this.implementations[MEDIA_DERIVER.name]; }

  /** The derivers whose jobs this server can run now. */
  runnable(): string[] {
    const now = this.now();
    return this.registry.map((spec) => spec.name).filter((name) => {
      const implementation = this.implementations[name];
      return !!implementation && (!implementation.converters || (!!this.deps.converters && now >= this.convertersDownUntil))
        && now >= (this.outdatedUntil.get(name) ?? 0);
    });
  }

  private organizationOf(projectId: string): Promise<string | undefined> {
    let known = this.organizations.get(projectId);
    if (!known) {
      known = this.deps.store.getProject(projectId).then((project) => project?.organizationId ?? undefined);
      known.catch(() => this.organizations.delete(projectId));
      if (this.organizations.size > 2_000) this.organizations.delete(this.organizations.keys().next().value!);
      this.organizations.set(projectId, known);
    }
    return known;
  }

  // ── Listings ───────────────────────────────────────────────────────────────

  /** Each file's thumbnail state, by name, for a folder's entries (the media deriver's: what Grid and Photos show). */
  async listing(projectId: string, entries: readonly FileEntry[]): Promise<Map<string, DerivedState>> {
    const states = new Map<string, DerivedState>();
    const organizationId = await this.organizationOf(projectId);
    if (!organizationId) return states;
    const bySource = new Map<string, string[]>();
    for (const entry of entries) {
      if (bySource.size >= LISTING_LOOKUP_MAX) break;
      const content = entryContent.get(entry);
      if (!content || entry.kind !== 'file' || !MEDIA_DERIVER.accepts({ name: entry.name, ...(entry.size !== undefined ? { size: entry.size } : {}) })) continue;
      const source = derivedSource(content.kind, content.id);
      if (source) bySource.set(source, [...bySource.get(source) ?? [], entry.name]);
    }
    if (!bySource.size) return states;
    const sources = [...bySource.keys()];
    const records = await derivedRecords(this.deps.store.db, organizationId, sources, MEDIA_DERIVER.name);
    const missing = sources.filter((source) => !records.has(source));
    const jobs = missing.length ? await deriveJobs(this.deps.store.db, organizationId, missing, MEDIA_DERIVER.name) : new Map<string, DeriveJob>();
    for (const [source, names] of bySource) {
      const record = records.get(source);
      const job = jobs.get(source);
      // Without converters a queued job is not "coming": the file shows its kind's icon, as one nothing was queued for.
      const state: DerivedState | undefined = record ? recordState(record) : job?.state === 'failed' ? { failed: true } : job && this.thumbnails ? { pending: true } : undefined;
      if (state) for (const name of names) states.set(name, state);
    }
    return states;
  }

  // ── Serving ────────────────────────────────────────────────────────────────

  /**
   * A file's derived object, for someone who just read its node at
   * `filesPath` (`read`: how they read it). Missing → why (`pending`: queued
   * now or already; `none`: nothing to make; `failed`), and a file nobody
   * derived yet is queued at backfill priority, so the next look finds it.
   */
  async object(projectId: string, filesPath: string, node: FileNode, variant: DerivedVariant)
    : Promise<{ found: { key: string; type: string; bytes: number } } | { missing: 'pending' | 'none' | 'failed' }> {
    if (node.kind !== 'file' || !node.version) return { missing: 'none' };
    const name = filesPath.split('/').pop() ?? '';
    if (!MEDIA_DERIVER.accepts({ name, ...(node.size !== undefined ? { size: node.size } : {}) })) return { missing: 'none' };
    const kind = node.source.kind === 'data' ? 'data' : node.source.kind === 'repository' ? 'git' : undefined;
    const source = kind && derivedSource(kind, node.version);
    const organizationId = await this.organizationOf(projectId);
    if (!source || !organizationId) return { missing: 'none' };
    const record = (await derivedRecords(this.deps.store.db, organizationId, [source], MEDIA_DERIVER.name)).get(source);
    if (record) {
      const wanted = variant === 'thumb' ? [MEDIA_VARIANTS.thumb] : [MEDIA_VARIANTS.previewImage, MEDIA_VARIANTS.previewPdf];
      const object = record.objects.find((candidate) => wanted.includes(candidate.variant as never));
      if (object) return { found: { key: derivedObjectKey(organizationId, source, object.variant), type: object.type, bytes: object.bytes } };
      return { missing: 'none' };
    }
    const job = (await deriveJobs(this.deps.store.db, organizationId, [source], MEDIA_DERIVER.name)).get(source);
    if (job) return { missing: job.state === 'failed' ? 'failed' : this.thumbnails ? 'pending' : 'none' };
    if (!this.thumbnails) return { missing: 'none' };
    // Nobody derived it yet (it predates derivations, or was folded in a big write): queue it, low priority.
    const located = await this.deps.activity.locate(projectId, filesPath).catch(() => undefined);
    const version = node.source.kind === 'data' ? node.source.revisionId : node.source.kind === 'repository' ? node.source.commit : undefined;
    if (!located || !version) return { missing: 'none' };
    const queued = await enqueueDerivations(this.deps.store.db, organizationId, [{ source, projectId, place: located.info.place, path: located.inside, version, name,
      ...(node.size !== undefined ? { size: node.size } : {}) }], { priority: DERIVE_PRIORITY.backfill, queuedMax: BACKFILL_QUEUED_MAX, registry: this.registry, now: this.now() });
    if (queued) this.wake();
    return { missing: queued ? 'pending' : 'none' };
  }

  // ── The worker ─────────────────────────────────────────────────────────────

  /** Run the queue in the background, `concurrency` jobs at a time, until `stop`. */
  start(): void {
    if (this.running || !this.deps.objects || !this.registry.some((spec) => this.implementations[spec.name])) return;
    this.running = true;
    if (this.stopping.signal.aborted) this.stopping = new AbortController();
    const concurrency = Math.max(1, this.deps.concurrency ?? 2);
    if (!this.swept) {
      this.swept = true;
      void this.sweepTextLayerOcr().catch((error) => this.deps.log?.(`derivations: sweeping OCR of PDFs with text: ${message(error)}`));
    }
    for (let at = 0; at < concurrency; at++) this.loops.push(this.loop());
    const every = this.deps.summaryMs ?? SUMMARY_MS;
    if (every > 0 && this.deps.log) {
      this.summaryTimer = setInterval(() => { const line = this.metrics.summary(); if (line) this.deps.log?.(`derivations, last ${Math.round(every / 60_000)} min: ${line}`); }, every);
      this.summaryTimer.unref?.();
    }
  }

  private get metrics(): DeriveMetrics { return this.deps.metrics ?? deriveMetrics; }

  /**
   * The migration of PDF extractor version 2, at each start (idempotent):
   * queued OCR jobs of PDFs whose every page has a text layer go, as a release
   * that knew no better may have queued them. Returns how many, and says so.
   */
  async sweepTextLayerOcr(): Promise<number> {
    const dropped = await dropTextLayerOcr(this.deps.store.db, this.now());
    const total = [...dropped.values()].reduce((sum, n) => sum + n, 0);
    if (total) this.deps.log?.(`derivations: dropped ${total} queued OCR jobs of PDFs with a text layer on every page (${[...dropped].map(([organization, n]) => `${organization} ${n}`).join(', ')})`);
    return total;
  }

  /** Stop: never waits for the queue, nor for a conversion in flight (it hangs up; its job runs again later, nothing counted). */
  async stop(): Promise<void> {
    this.running = false;
    clearInterval(this.summaryTimer);
    this.summaryTimer = undefined;
    this.stopping.abort();
    this.wake();
    await Promise.all(this.loops);
    this.loops = [];
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const ran = await this.runOnce().catch((error) => { this.deps.log?.(`derivations: ${message(error)}`); return false; });
      if (ran || !this.running) continue;
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); this.waiting.delete(done); resolve(); };
        const timer = setTimeout(done, this.deps.pollMs ?? 2_000);
        this.waiting.add(done);
      });
    }
  }

  /**
   * Claim one due job and run it — with more of its organization's jobs of
   * the same deriver when that deriver takes batches (plain text: a
   * repository's files read through one Git process) — false when there was
   * none. A stop between two files of a batch leaves the rest queued.
   */
  async runOnce(): Promise<boolean> {
    // Stopped: nothing more is claimed here (a drain in hand ends).
    if (this.stopping.signal.aborted) return false;
    // A background deriver (OCR: minutes a scanned book) takes at most all slots but one: thumbnails always have one.
    // Decided and reserved before the claim's first await, so two loops never both take the last.
    const backgroundRoom = this.backgroundRunning < Math.max(1, (this.deps.concurrency ?? 2) - 1);
    const runnable = this.runnable().filter((name) => backgroundRoom || !this.registry.find((spec) => spec.name === name)?.background);
    if (!runnable.length) return false;
    if (backgroundRoom) this.backgroundRunning++;
    let job: DeriveJob | undefined;
    try { job = await claimDeriveJob(this.deps.store.db, this.now(), DERIVE_LEASE_MS, runnable); }
    catch (error) { if (backgroundRoom) this.backgroundRunning--; throw error; }
    const background = !!job && !!this.registry.find((spec) => spec.name === job!.deriver)?.background;
    if (backgroundRoom && !background) this.backgroundRunning--;
    if (!job) return false;
    try {
      // Stopped while this claim was in flight: handed back as it was (no try counted), so nothing starts once stop() is called.
      if (this.stopping.signal.aborted) { await deferDeriveJob(this.deps.store.db, job, this.now(), this.now()).catch(() => undefined); return false; }
      return await this.runClaimed(job);
    } finally { if (background) this.backgroundRunning--; }
  }

  private async runClaimed(job: DeriveJob): Promise<boolean> {
    const implementation = this.implementations[job.deriver];
    const jobs = [job, ...(implementation?.batch && implementation.batch > 1 ? await claimMoreDeriveJobs(this.deps.store.db, job, implementation.batch - 1, this.now()) : [])];
    const renew = setInterval(() => { void renewDeriveClaims(this.deps.store.db, job, this.now()).catch(() => undefined); }, DERIVE_LEASE_MS / 3);
    try {
      if (implementation?.batch) await this.runBatch(implementation, jobs);
      else await this.runJob(job, implementation, (consume) => this.openJob(job, consume));
    } finally { clearInterval(renew); }
    return true;
  }

  /**
   * Whether a text extractor's job may run (Search inside files): where its
   * bytes were seen (asked once a batch per place), else anywhere else the
   * organization holds them with contents on (`textWanted`, per source).
   */
  private contentsAllowed(job: DeriveJob, known: Map<string, Promise<boolean>>): Promise<boolean> {
    const place = `${job.projectId}\0${job.place}`;
    let here = known.get(place);
    if (!here) known.set(place, here = contentIndexing(this.deps.store, job.projectId, job.place).catch(() => false));
    return here.then((yes) => yes || textWanted(this.deps.store, job).catch(() => false));
  }

  /**
   * Before OCR opens a PDF: `text` when its PDF record says every page has a
   * text layer; a wait in ms while its PDF job is still to run (the two were
   * queued together, and OCR claims in its own slot, so it can come first):
   * PDF_FIRST_MS while that job is queued, PDF_READING_MS while it runs; else
   * `run` (unknown: no record that says, that job failed, or this server
   * cannot read text layers now: an outdated converter host, which OCR then
   * finds out for itself).
   */
  private async pdfFirst(job: DeriveJob): Promise<'text' | 'run' | number> {
    const db = this.deps.store.db;
    if ((await textLayerPdfs(db, job.organizationId, [job])).size) return 'text';
    const pdf = (await deriveJobs(db, job.organizationId, [job.source], PDF_TEXT_DERIVER.name)).get(job.source);
    if (!pdf || pdf.state === 'failed' || !this.runnable().includes(PDF_TEXT_DERIVER.name)) return 'run';
    return pdf.state === 'running' ? PDF_READING_MS : PDF_FIRST_MS;
  }

  /** One job: its file opened by `open`, derived, its objects stored and its record (and text) written; or why not. */
  private async runJob(job: DeriveJob, implementation: Deriver | undefined, open: <T>(consume: (file: OpenedFile) => Promise<T>) => Promise<T | undefined>,
    contents = new Map<string, Promise<boolean>>(), failures?: string[]): Promise<void> {
    const started = performance.now();
    // Opening (finding the file; a Git mirror's sync or clone), extracting, writing back: where each ends.
    let opened: number | undefined;
    let derived: number | undefined;
    let written: number | undefined;
    let failed = false;
    let outcome: { kind: string; bytesRead?: number; bytes: number; ok: boolean } = { kind: job.name.split('.').pop()?.toLowerCase() ?? '', bytes: 0, ok: false };
    try {
      if (!implementation) throw new Error(`no deriver ${job.deriver} on this server`);
      // Names only here (Search inside files): nothing is read and nothing recorded, so a sighting where contents are on queues it again.
      if (implementation.contents && !(await this.contentsAllowed(job, contents))) { await dropDeriveJob(this.deps.store.db, job); return; }
      if (job.deriver === OCR_DERIVER.name && mediaKind(job.name) === 'pdf') {
        const first = await this.pdfFirst(job);
        // Every page has a text layer: OCR would read none of them, so it never opens the file (and is not queued again: its PDF record says why).
        if (first === 'text') { await dropDeriveJob(this.deps.store.db, job); return; }
        // Its text layer is still to be read: OCR waits for it (that read may find it needs no OCR), counting nothing against the file.
        if (typeof first === 'number') { await deferDeriveJob(this.deps.store.db, job, this.now() + first, this.now()); return; }
      }
      const converters = this.deps.converters;
      if (implementation.converters && !converters) throw new DeriveUnavailable('no converter host');
      const result = await open(async (file) => {
        opened = performance.now();
        const output = await implementation.derive({ organizationId: job.organizationId, source: job.source, projectId: job.projectId, place: job.place, name: job.name, file,
          converters: converters!, signal: this.stopping.signal });
        derived = performance.now();
        return { output, holder: file.holder };
      });
      if (!result) { await dropDeriveJob(this.deps.store.db, job); return; }
      const { output, holder } = result;
      let bytes = 0;
      for (const object of output.objects) {
        await this.deps.objects!.put(derivedObjectKey(job.organizationId, job.source, object.variant), object.data, object.type);
        bytes += object.data.length;
      }
      const ref = holder ? { holder: holder.repository, sample: sample(holder.content) } : job.source.startsWith('g-') ? { holder: gitHolder(job.projectId, job.place), sample: [] } : undefined;
      // Recorded as the version that made it: a job queued by an older one is not queued again for this one.
      await completeDeriveJob(this.deps.store.db, { ...job, deriverVersion: Math.max(job.deriverVersion, implementation.version) },
        { objects: output.objects.map((object) => ({ variant: object.variant, bytes: object.data.length, type: object.type })),
        ...(output.meta ? { meta: output.meta } : {}), bytes }, ref, this.now(), output.text,
        // Asked again as it is saved: Names only chosen while it ran keeps nothing.
        implementation.contents ? () => textWanted(this.deps.store, job) : undefined);
      written = performance.now();
      outcome = { ...outcome, ...(output.bytesRead !== undefined ? { bytesRead: output.bytesRead } : {}), bytes: bytes + (output.text?.text.length ?? 0), ok: true };
    } catch (error) {
      if (this.stopping.signal.aborted) {
        // This server is stopping: the job runs again at once wherever a worker is, nothing counted against the file.
        await deferDeriveJob(this.deps.store.db, job, this.now(), this.now()).catch(() => undefined);
        return;
      }
      if (error instanceof DeriveOutdated) {
        // The deriver container is older than this app: this deriver's jobs wait (nothing counted) and the host is asked again later.
        const until = this.now() + OUTDATED_RETRY_MS;
        if (this.now() >= (this.outdatedUntil.get(job.deriver) ?? 0))
          this.deps.log?.(`derivations: the deriver does not know ${job.deriver} yet (${message(error)}); its jobs wait, asked again in ${OUTDATED_RETRY_MS / 60_000} min`);
        this.outdatedUntil.set(job.deriver, until);
        this.deps.converters?.forget();
        await deferDeriveJob(this.deps.store.db, job, until, this.now()).catch(() => undefined);
        return;
      }
      if (error instanceof DeriveUnavailable) {
        // The converter host is down (restarting, or gone): the job waits for it, and so do the others needing it.
        const until = this.now() + CONVERTERS_DOWN_MS;
        if (this.now() >= this.convertersDownUntil) this.deps.log?.(`derivations: ${message(error)}; trying again in ${CONVERTERS_DOWN_MS / 1000} s`);
        this.convertersDownUntil = until;
        await deferDeriveJob(this.deps.store.db, job, until, this.now()).catch(() => undefined);
        return;
      }
      failed = true;
      const refused = error instanceof DeriveRefusal;
      const state = await failDeriveJob(this.deps.store.db, job, message(error), refused, this.now()).catch(() => 'lost');
      const line = `${job.name} (${job.source.slice(0, 14)}…): ${message(error)} → ${state}`;
      // A batch says what it could not read once (a repository gone fails every file of it alike), not once a file.
      if (failures) failures.push(line);
      else if (!refused || state === 'failed') this.deps.log?.(`derivations: ${line}`);
    } finally {
      const ended = performance.now();
      const steps: DeriveStepTimes = opened === undefined ? { open: ended - started }
        : { open: opened - started, extract: (derived ?? ended) - opened, ...(derived !== undefined ? { write: (written ?? ended) - derived } : {}) };
      // A job handed back (stopping, converters down or outdated) or dropped (its file gone) measured nothing worth keeping.
      if (outcome.ok || failed) this.metrics.record(job.deriver, steps, outcome.ok);
      if (this.timings.length < 100_000) this.timings.push({ ...outcome, deriver: job.deriver, ms: ended - started, steps });
    }
  }

  /**
   * A batch of one deriver's jobs (plain text): a repository's files read
   * through one `git cat-file --batch` (in slices of at most BATCH_BYTES of
   * declared size), data files opened one by one as any job. A stop between
   * two files leaves the rest queued, no attempt counted.
   */
  private async runBatch(implementation: Deriver, jobs: readonly DeriveJob[]): Promise<void> {
    const contents = new Map<string, Promise<boolean>>();
    const git = new Map<string, DeriveJob[]>();
    const data: DeriveJob[] = [];
    for (const job of jobs) {
      if (job.source.startsWith('g-')) { const key = `${job.projectId}\0${job.place}`; git.set(key, [...git.get(key) ?? [], job]); }
      else data.push(job);
    }
    const failures: string[] = [];
    const report = () => { if (failures.length) this.deps.log?.(`derivations: ${failures.length} of ${jobs.length} ${implementation.name} jobs failed (${failures[0]}${failures.length > 1 ? ', …' : ''})`); };
    const left = async (rest: readonly DeriveJob[]) => {
      report();
      for (const job of rest) await deferDeriveJob(this.deps.store.db, job, this.now(), this.now()).catch(() => undefined);
    };
    const done = new Set<DeriveJob>();
    for (const group of git.values()) {
      for (let at = 0; at < group.length;) {
        if (this.stopping.signal.aborted) { await left(jobs.filter((job) => !done.has(job))); return; }
        const slice: DeriveJob[] = [];
        for (let bytes = 0; at < group.length && (!slice.length || bytes + (group[at]!.size ?? TEXT_FILE_MAX) <= BATCH_BYTES); at++) {
          bytes += group[at]!.size ?? TEXT_FILE_MAX;
          slice.push(group[at]!);
        }
        // Names only here: dropped before anything is read.
        const wanted: DeriveJob[] = [];
        for (const job of slice) {
          if (implementation.contents && !(await this.contentsAllowed(job, contents))) { await dropDeriveJob(this.deps.store.db, job); done.add(job); }
          else wanted.push(job);
        }
        let blobs: Map<string, Buffer> | undefined;
        let failure: unknown;
        try { blobs = wanted.length ? await this.deps.files.readBlobs(wanted[0]!.projectId, wanted[0]!.place, wanted.map((job) => job.source.slice(2))) : new Map(); }
        catch (error) { failure = error; }
        // A repository not readable now fails every file of it alike: one line, not one per file.
        for (const job of wanted) {
          // A turn of the event loop between two files: requests this process serves meanwhile never wait for a whole batch (SQLite answers synchronously).
          await new Promise((resolve) => setImmediate(resolve));
          if (this.stopping.signal.aborted) { await left(jobs.filter((other) => !done.has(other))); return; }
          done.add(job);
          await this.runJob(job, implementation, async (consume) => {
            if (failure !== undefined) throw failure;
            const bytes = blobs!.get(job.source.slice(2));
            return bytes ? consume(bufferFile(bytes)) : undefined;
          }, contents, failures);
        }
      }
    }
    for (const job of data) {
      await new Promise((resolve) => setImmediate(resolve));
      if (this.stopping.signal.aborted) { await left(jobs.filter((other) => !done.has(other))); return; }
      done.add(job);
      await this.runJob(job, implementation, (consume) => this.openJob(job, consume), contents, failures);
    }
    report();
  }

  /**
   * The job's file, opened at the version it was seen in, or else what is at
   * its path now — only if it is still the same content. Undefined when it is
   * nowhere (the file changed or went before the job ran): the job is dropped.
   */
  private async openJob<T>(job: DeriveJob, consume: (file: OpenedFile) => Promise<T>): Promise<T | undefined> {
    const info = await this.deps.activity.placeInfo(job.projectId, job.place).catch(() => undefined);
    if (!info) return undefined;
    const filesPath = this.deps.activity.filesPath(info, job.path);
    const reads: FileReadOptions[] = [];
    if (info.kind === 'data') reads.push({ data: true, pins: { repositories: {}, data: { [info.place]: job.version } } });
    else {
      const checkout = (await this.deps.activity.layout(job.projectId)).checkouts.find((candidate) => candidate.name === info.place);
      if (checkout) reads.push({ data: true, pins: { repositories: { [checkout.sshUrl]: job.version }, data: {} } });
    }
    reads.push({ data: true, view: { kind: 'default' } });
    const wanted = job.source.slice(2);
    for (const read of reads) {
      const opened = await this.deps.files.open(job.projectId, filesPath, read, async (file) => {
        if (file.node.kind !== 'file' || file.node.version !== wanted) { file.stop(); return { skipped: true as const }; }
        return { value: await consume(file) };
      }).catch((error) => { if (error instanceof FileNotFoundError) return { skipped: true as const }; throw error; });
      if (!('skipped' in opened)) return opened.value;
    }
    return undefined;
  }

  // ── Cleanup ────────────────────────────────────────────────────────────────

  /**
   * After a prune of `repository`: every source it held whose sampled blobs
   * the fresh index no longer lists is in no version of it any more; a source
   * no other repository holds loses its derived objects. Reads only the
   * repository's index (already what the reader keeps) and this module's
   * own rows — never a tree or a file.
   */
  async pruned(repository: string, native: () => Promise<{ refreshIndex(options?: { fresh?: boolean }): Promise<void>; has(id: string, type: 'data'): boolean }>)
    : Promise<{ checked: number; released: number; objects: number }> {
    const totals = { checked: 0, released: 0, objects: 0 };
    let after: string | undefined;
    let reader: Awaited<ReturnType<typeof native>> | undefined;
    for (;;) {
      const refs = await refsOfHolder(this.deps.store.db, repository, after, 1_000);
      if (!refs.length) break;
      if (!reader) { reader = await native(); await reader.refreshIndex({ fresh: true }); }
      totals.checked += refs.length;
      const gone = new Map<string, string[]>();
      for (const ref of refs)
        if (ref.sample.length && ref.sample.some((blob) => !reader!.has(blob, 'data'))) gone.set(ref.organizationId, [...gone.get(ref.organizationId) ?? [], ref.source]);
      for (const [organizationId, sources] of gone) totals.objects += await this.release(organizationId, repository, sources);
      totals.released += [...gone.values()].reduce((sum, sources) => sum + sources.length, 0);
      after = refs.at(-1)!.source;
      if (refs.length < 1_000) break;
    }
    return totals;
  }

  /** A resource's repositories are gone: what only they held goes too. */
  async removed(repositories: readonly string[]): Promise<void> {
    for (const repository of repositories) {
      for (;;) {
        const refs = await refsOfHolder(this.deps.store.db, repository, undefined, 1_000);
        if (!refs.length) break;
        const byOrganization = new Map<string, string[]>();
        for (const ref of refs) byOrganization.set(ref.organizationId, [...byOrganization.get(ref.organizationId) ?? [], ref.source]);
        for (const [organizationId, sources] of byOrganization) await this.release(organizationId, repository, sources);
      }
    }
  }

  /** A project is deleted: what only its Git repositories held goes (its data went with its resources). */
  async projectRemoved(projectId: string): Promise<void> {
    await this.removed(await holdersWithPrefix(this.deps.store.db, `${gitHolder(projectId, '')}`));
  }

  private async release(organizationId: string, holder: string, sources: string[]): Promise<number> {
    let deleted = 0;
    for (const record of await releaseDerivedRefs(this.deps.store.db, organizationId, holder, sources))
      for (const object of record.objects) {
        await this.deps.objects!.delete(derivedObjectKey(organizationId, record.source, object.variant))
          .then(() => { deleted++; }, (error) => this.deps.log?.(`derivations: could not delete ${record.source}/${object.variant}: ${message(error)}`));
      }
    return deleted;
  }
}

/** Declared bytes of one `git cat-file --batch` of a text batch: what it may hold in memory at once. */
const BATCH_BYTES = 64 * 2 ** 20;

/** A file already in memory (a blob of a batch), as a deriver opens one. */
function bufferFile(bytes: Buffer): OpenedFile {
  const stream = Readable.from([bytes]);
  return { node: { kind: 'file', name: '', path: '', size: bytes.length } as unknown as FileNode, size: bytes.length, stream, done: Promise.resolve(), stop: () => stream.destroy() };
}

/** A project's repository, as a holder of the Git blobs derived from it. */
function gitHolder(projectId: string, repository: string): string { return `git:${projectId}/${repository}`; }

function recordState(record: DerivedRecord): DerivedState {
  const meta = (record.meta ?? {}) as Partial<MediaMeta>;
  const thumb = record.objects.some((object) => object.variant === MEDIA_VARIANTS.thumb);
  if (!thumb) return { failed: true };
  // `v` names the content (and the deriver's version) for the URL a browser caches it under; the reader can read the file anyway.
  return { thumb: true, v: `${record.source.slice(2, 14)}${record.deriverVersion}`, ...(meta.kind ? { kind: meta.kind } : {}), ...(meta.width ? { width: meta.width, height: meta.height } : {}),
    ...(meta.taken ? { taken: meta.taken } : {}), ...(meta.duration ? { duration: meta.duration } : {}), ...(meta.pages ? { pages: meta.pages } : {}),
    ...(meta.preview ? { preview: meta.preview } : {}) };
}

/** Up to SAMPLE_BLOBS of a content's blobs, spread over it (first and last included). */
function sample(content: readonly string[]): string[] {
  if (content.length <= SAMPLE_BLOBS) return [...content];
  const picked = new Set<string>();
  for (let at = 0; at < SAMPLE_BLOBS; at++) picked.add(content[Math.round((at * (content.length - 1)) / (SAMPLE_BLOBS - 1))]!);
  return [...picked];
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
