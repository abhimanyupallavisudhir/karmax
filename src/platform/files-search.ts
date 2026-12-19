import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Store } from '../store/db.js';
import type { ResourceAttachment, ResourceRevision } from '../domain/types.js';
import {
  CONTENT_INDEXING, DATA_CONTENTS_AUTO_MAX, MATCH_TIERS, comparePaths, contentSource, normalQuery, snippetParts, tierRank, within,
  type ContentIndexing, type MatchTier, type SnippetPart,
} from '../domain/file-search.js';
import { changesFromDiff } from '../domain/file-activity.js';
import { OUTSIDE_SHARE, type ShareRoot } from '../domain/file-shares.js';
import {
  Folders, applyChanges, clearPlace, countPlace, deleteOrganizationTexts, feedCandidates, feedsToRun, indexedPlace, indexedPlaces, lockPlace, noteFeeds,
  notePlace, onIndexWork, placesToIndex, putFolderListing, restartFeed, searchIndex, sharedTrigrams, sweepGone, updateFeed, updatePlace, feedPlaces, type DeriveFeed, type FeedCursor,
  type IndexEntry, type IndexHit, type IndexedPlace, type SearchArea, type SearchCursor,
} from '../store/file-search.js';
import { backfillRoom, enqueueDerivations, textsLock, type DeriveSighting } from '../store/derivatives.js';
import { DERIVE_PRIORITY, EXTRACTORS, extractorsSignature, type DeriverSpec } from '../domain/derivatives.js';
import { FileNotFoundError, splitPath } from '../world/project-files.js';
import type { ProjectFiles } from '../world/project-files.js';
import type { FilesActivity, FilesCaller, Layout } from './files-activity.js';
import type { ResticResources, SnapshotEntry } from '../world/restic-engine.js';
import { RESTIC_ENGINE, storedRef } from '../world/restic-engine.js';
import { git, gitWithInput } from '../world/git.js';
import { readMirrored } from '../world/git-mirror.js';
import { materializeGitCredential } from '../world/git-credential.js';
import type { GitBrokerCredential } from '../world/git-broker.js';
import { parseRawDiff } from '../world/git-file-activity.js';
import { forEachConcurrent } from '../util/async-batch.js';

/**
 * Search in Files behind the API (wiki planned/files-drive D10;
 * features/project-files § Search): what a caller may search (their places,
 * data only with project:settings:read, someone holding shares only inside
 * them — told to the index as areas, so nothing else is ever read), a
 * project's or an organization's results as Files paths, and the indexer that
 * keeps src/store/file-search.ts current where the write-time hook could not:
 * a place's first walk (backfill), a catch-up from a tree diff, texts, and
 * the files of deleted folders.
 */

// ── the project's setting ────────────────────────────────────────────────────

const SETTING = (projectId: string) => `file-search-contents:project:${projectId}`;

/** What a project indexes the text of (Settings → Data → Search inside files). Automatic unless set. */
export async function contentIndexingSetting(store: Store, projectId: string): Promise<ContentIndexing> {
  const value = await store.kvGet(SETTING(projectId));
  return (CONTENT_INDEXING as readonly string[]).includes(value ?? '') ? value as ContentIndexing : 'auto';
}

export async function setContentIndexing(store: Store, projectId: string, value: ContentIndexing): Promise<void> {
  if (value === 'auto') await store.kvDelete(SETTING(projectId));
  else await store.kvSet(SETTING(projectId), value);
}

/** A data resource's size now (its current version's bytes); undefined when unknown. */
async function dataBytes(store: Store, place: string): Promise<number | undefined> {
  const attachment = await store.getResourceAttachment(place);
  if (!attachment?.currentRevisionId) return undefined;
  return (await store.getResourceRevision(attachment.currentRevisionId))?.bytes;
}

/**
 * Whether a place's files have their text indexed (C4's extractors ask this
 * too): never with "Names only"; always with "Everything"; automatically for
 * repositories and the wiki, and for data up to {@link DATA_CONTENTS_AUTO_MAX}.
 */
export async function contentIndexing(store: Store, projectId: string, place: string, kind?: 'data' | 'git'): Promise<boolean> {
  const setting = await contentIndexingSetting(store, projectId);
  if (setting !== 'auto') return setting === 'on';
  const placeKind = kind ?? (await indexedPlace(store.db, projectId, place))?.kind ?? ((await store.getResourceAttachment(place)) ? 'data' : 'git');
  if (placeKind === 'git') return true;
  return (await dataBytes(store, place) ?? 0) <= DATA_CONTENTS_AUTO_MAX;
}

/**
 * Whether an organization reads these bytes' words (a text extractor's job
 * may run, and keep what it read): where they were seen, or in any project
 * whose name index holds them with contents on. Texts are the organization's,
 * once per bytes — so one repository in two projects, one names only, is
 * read for the other, whichever saw the change first. Asked when the job runs
 * and again as its text is saved, never decided when it was queued.
 */
export async function textWanted(store: Store, job: { organizationId: string; source: string; projectId: string; place: string }): Promise<boolean> {
  if (await contentIndexing(store, job.projectId, job.place)) return true;
  const holders = await store.db.prepare(`SELECT DISTINCT e.projectId, f.place FROM file_index_entries e JOIN file_index_folders f ON f.id = e.folderId
    WHERE e.projectId IN (SELECT id FROM projects WHERE organizationId = ?) AND e.source = ? LIMIT 50`).all(job.organizationId, job.source) as Array<{ projectId: string; place: string }>;
  for (const holder of holders) {
    if (holder.projectId === job.projectId && holder.place === job.place) continue;
    if (await contentIndexing(store, holder.projectId, holder.place)) return true;
  }
  return false;
}

// ── results ──────────────────────────────────────────────────────────────────

/** One result as the API answers it. */
export interface SearchResultView {
  projectId: string;
  /** Its Files path (open it there). */
  path: string;
  name: string;
  /** The folder it is in, as a Files path. */
  folder: string;
  kind: 'file' | 'folder' | 'link';
  size?: number;
  /** Epoch ms; absent when the index does not know (a repository's files indexed before their next change). */
  modified?: number;
  match: MatchTier;
  /** A content match: the words around it, the matches marked. */
  snippet?: SnippetPart[];
  /** The snippet's words were read from a picture or a scan (OCR): they may hold its misreadings. */
  recognized?: true;
}

export interface SearchAnswer {
  results: SearchResultView[];
  next?: string;
  /** More matched than were ranked (a very common word in a huge folder): the newest found are shown. */
  partial?: true;
  /** Places in reach still being indexed: their files may be missing for now. */
  indexing?: Array<{ path: string; files: number; state: 'backfill' | 'stale' }>;
  /** Whether file contents were searched here (some place has them on). */
  contents: boolean;
}

export function encodeSearchCursor(cursor: SearchCursor): string {
  return Buffer.from(JSON.stringify([cursor.tier, cursor.modified, cursor.id])).toString('base64url');
}
export function decodeSearchCursor(value: string | undefined): SearchCursor | undefined {
  if (!value) return undefined;
  try {
    const [tier, modified, id] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return (MATCH_TIERS as readonly string[]).includes(tier) && Number.isFinite(modified) && typeof id === 'string' ? { tier, modified, id } : undefined;
  } catch { return undefined; }
}

const order = (a: IndexHit, b: IndexHit) => tierRank(a.tier) - tierRank(b.tier) || b.modified - a.modified || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

export interface FilesSearchDeps {
  store: Store;
  activity: Pick<FilesActivity, 'layout'>;
  files?: Pick<ProjectFiles, 'versionBytes'>;
  restic?: ResticResources;
  git?: (projectId: string, sshUrl: string) => Promise<GitBrokerCredential>;
  now?: () => number;
  /** Files and folders a walk writes per second at most (KARMAX_FILE_INDEX_RATE; 0: no limit). */
  rate?: number;
  /** One extractor's backfill jobs an organization may have queued while a feed runs (FEED_QUEUED_MAX). */
  feedQueuedMax?: number;
  /** A place's Git tip is looked at again after this long (a push from outside Files, a wiki edit): ms. */
  tipCheckMs?: number;
}

/** Where one project's places are, and what the caller may search in it. */
interface Reach { areas: SearchArea[]; contentAreas: SearchArea[]; layout: Layout; places: Map<string, string[]> }

export class FilesSearch {
  readonly indexer: FilesIndexer;
  constructor(private readonly deps: FilesSearchDeps) { this.indexer = new FilesIndexer(deps); }

  /**
   * Search the projects given (one, or every one of an organization the
   * caller may read): `scope` a Files path in the one project (its folder
   * and everything under it), else all of it. Best first across projects:
   * the tier, then the newest.
   */
  async search(caller: FilesCaller, projectIds: readonly string[], input: { query: string; scope?: string; limit?: number; after?: string; organizationId: string })
    : Promise<SearchAnswer> {
    const query = normalQuery(input.query);
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 30)));
    const after = decodeSearchCursor(input.after);
    const reaches = new Map<string, Reach>();
    await forEachConcurrent([...projectIds], async (projectId) => {
      const reach = await this.reach(caller, projectId, projectIds.length === 1 ? input.scope : undefined);
      if (reach) reaches.set(projectId, reach);
    }, 8);
    const answer: SearchAnswer = { results: [], contents: [...reaches.values()].some((reach) => reach.contentAreas.length > 0) };
    const indexing = await this.indexingIn(reaches);
    if (indexing.length) answer.indexing = indexing;
    if (!query || !reaches.size) return answer;
    const hits: IndexHit[] = [];
    let partial = false;
    const shared = reaches.size > 1 ? sharedTrigrams(this.deps.store.db) : undefined;
    await forEachConcurrent([...reaches], async ([projectId, reach]) => {
      const page = await searchIndex(this.deps.store.db, { projectId, organizationId: input.organizationId, areas: reach.areas, query, limit: limit + 1,
        ...(after ? { after } : {}), contents: reach.contentAreas.length > 0, contentAreas: reach.contentAreas, ...(shared ? { shared } : {}) });
      hits.push(...page.hits);
      if (page.partial) partial = true;
    }, 4);
    hits.sort(order);
    const shown = hits.slice(0, limit);
    for (const hit of shown) {
      const reach = reaches.get(hit.projectId)!;
      const segments = reach.places.get(hit.place);
      if (!segments) continue;
      const folder = [...segments, ...(hit.folder ? hit.folder.split('/') : [])].join('/');
      answer.results.push({ projectId: hit.projectId, path: folder ? `${folder}/${hit.name}` : hit.name, name: hit.name, folder, kind: hit.kind,
        ...(hit.size !== undefined ? { size: hit.size } : {}), ...(hit.modified > 0 ? { modified: hit.modified } : {}), match: hit.tier,
        ...(hit.snippet ? { snippet: snippetParts(hit.snippet) } : {}), ...(hit.extractor === 'ocr' ? { recognized: true as const } : {}) });
    }
    if (hits.length > limit) { const last = shown.at(-1)!; answer.next = encodeSearchCursor({ tier: last.tier, modified: last.modified, id: last.id }); }
    if (partial) answer.partial = true;
    return answer;
  }

  /**
   * What the caller may search in a project, as areas of its places: every
   * repository (and the wiki); data with project:settings:read; with only
   * shares, what is shared (data only when its sharer could read data); all
   * of it cut to `scope`. A scope outside everything they may read answers
   * as a path that is not there.
   */
  private async reach(caller: FilesCaller, projectId: string, scope: string | undefined): Promise<Reach | undefined> {
    const access = await caller.access(projectId);
    if (!access.read) return undefined;
    let scopeSegments: string[] = [];
    if (scope !== undefined) {
      try { scopeSegments = splitPath(scope); }
      catch { throw new FileNotFoundError(access.roots ? OUTSIDE_SHARE : `Nothing at ${scope}`); }
    }
    const layout = await this.deps.activity.layout(projectId);
    const places = new Map<string, string[]>();
    const kinds = new Map<string, 'data' | 'git'>();
    const placesIn: Array<{ place: string; segments: string[]; kind: 'data' | 'git'; branch?: string; shape?: string }> = [
      ...layout.checkouts.map((checkout) => ({ place: checkout.name, segments: checkout.segments, kind: 'git' as const, branch: checkout.branch })),
      ...layout.mounts.map((mount) => ({ place: mount.id, segments: mount.segments, kind: 'data' as const, shape: mount.shape })),
    ];
    for (const place of placesIn) { places.set(place.place, place.segments); kinds.set(place.place, place.kind); }
    // A place Files shows that the index never saw: the indexer walks it (a read writes only then).
    const known = new Set((await indexedPlaces(this.deps.store.db, projectId)).map((place) => place.place));
    let noted = false;
    for (const place of placesIn) {
      if (place.shape === 'file' || known.has(place.place)) continue;
      if (await notePlace(this.deps.store.db, { projectId, place: place.place, kind: place.kind, ...(place.branch ? { branch: place.branch } : {}) })) noted = true;
    }
    if (noted) this.indexer.wake();
    this.indexer.checkTips(projectId, layout);
    const areas: SearchArea[] = [];
    for (const place of placesIn) {
      if (place.shape === 'file') continue;
      if (place.kind === 'data' && !access.roots && !access.data) continue;
      const roots: Array<{ segments: string[]; file?: boolean }> = access.roots
        ? access.roots.filter((root: ShareRoot) => place.kind !== 'data' || root.data).map((root) => ({ segments: root.segments, ...(root.kind === 'file' ? { file: true } : {}) }))
        : [{ segments: [] }];
      for (const root of roots) {
        // The deeper of the share and the scope, when one holds the other; else nothing of this root here.
        const deeper = startsWith(root.segments, scopeSegments) ? root : startsWith(scopeSegments, root.segments) && !root.file ? { segments: scopeSegments } : undefined;
        if (!deeper) continue;
        const area = areaIn(place.place, place.segments, deeper.segments, 'file' in deeper && deeper.file === true);
        if (area) areas.push(area);
      }
    }
    if (access.roots && scope !== undefined && !areas.length && !access.roots.some((root) => startsWith(root.segments, scopeSegments)))
      throw new FileNotFoundError(OUTSIDE_SHARE);
    const contentAreas: SearchArea[] = [];
    for (const area of areas) if (await contentIndexing(this.deps.store, projectId, area.place, kinds.get(area.place))) contentAreas.push(area);
    return { areas, contentAreas, layout, places };
  }

  private async indexingIn(reaches: Map<string, Reach>): Promise<NonNullable<SearchAnswer['indexing']>> {
    const out: NonNullable<SearchAnswer['indexing']> = [];
    for (const [projectId, reach] of reaches) {
      const searched = new Set(reach.areas.map((area) => area.place));
      for (const place of await indexedPlaces(this.deps.store.db, projectId)) {
        if (place.state === 'ready' || !searched.has(place.place)) continue;
        out.push({ path: (reach.places.get(place.place) ?? []).join('/'), files: place.files, state: place.state });
      }
    }
    return out;
  }

  /** A project's index, place by place (Settings and agents: how far a backfill is). */
  async status(projectId: string): Promise<{ contents: ContentIndexing; places: Array<IndexedPlace & { path?: string; contents: boolean }> }> {
    const layout = await this.deps.activity.layout(projectId).catch(() => undefined);
    const where = new Map<string, string[]>([...(layout?.checkouts ?? []).map((c) => [c.name, c.segments] as [string, string[]]),
      ...(layout?.mounts ?? []).map((m) => [m.id, m.segments] as [string, string[]])]);
    const places = [];
    for (const place of await indexedPlaces(this.deps.store.db, projectId))
      places.push({ ...place, ...(where.has(place.place) ? { path: where.get(place.place)!.join('/') } : {}),
        contents: await contentIndexing(this.deps.store, projectId, place.place, place.kind) });
    return { contents: await contentIndexingSetting(this.deps.store, projectId), places };
  }

  /** Change what the project indexes the text of; turning it on feeds what its files hold to the extractors again (the index, not a walk). */
  async setContents(projectId: string, value: ContentIndexing): Promise<void> {
    if (value !== 'off') {
      await setContentIndexing(this.deps.store, projectId, value);
      await restartFeed(this.deps.store.db, projectId, extractorsSignature(), this.deps.now?.() ?? Date.now());
      void this.indexer.wake();
      return;
    }
    // Names only, under the organization's texts lock: a text being saved meanwhile asks again inside the same lock (completeDeriveJob), so none
    // is kept after this; the organization's texts go once none of its projects searches contents.
    const project = await this.deps.store.getProject(projectId);
    const organizationId = project?.organizationId ?? 'org_personal';
    await this.deps.store.db.transaction(async () => {
      await this.deps.store.db.lock(textsLock(organizationId));
      await setContentIndexing(this.deps.store, projectId, value);
      const siblings = await this.deps.store.listOrganizationProjects(organizationId);
      let used = false;
      for (const sibling of siblings) if ((await contentIndexingSetting(this.deps.store, sibling.id)) !== 'off') { used = true; break; }
      if (!used) await deleteOrganizationTexts(this.deps.store.db, organizationId, EXTRACTORS.map((extractor) => extractor.name));
    });
  }
}

const startsWith = (path: readonly string[], prefix: readonly string[]) => prefix.length <= path.length && prefix.every((part, i) => path[i] === part);

/** The area of a place a Files path (`segments`) names: all of it (the path holds the place), a folder in it, or one file. */
function areaIn(place: string, placeSegments: string[], segments: string[], file: boolean): SearchArea | undefined {
  if (startsWith(placeSegments, segments)) return file && segments.length === placeSegments.length ? undefined : { place, folder: '' };
  if (!startsWith(segments, placeSegments)) return undefined;
  const inside = segments.slice(placeSegments.length);
  return file ? { place, folder: inside.slice(0, -1).join('/'), name: inside.at(-1)! } : { place, folder: inside.join('/') };
}

// ── the indexer ──────────────────────────────────────────────────────────────

/** How long one step of a walk may run before the indexer turns to other work (ms). */
const SLICE_MS = 5_000;
/** Rows of the name index one feed step reads at most. */
const FEED_ROWS = 2_000;
/**
 * One extractor's backfill jobs an organization has queued at most while a
 * feed runs (the deriver drains them; the feed tops them up). Each extractor
 * has its own: OCR's backlog holds back OCR only, and an organization's
 * feeds queue at most EXTRACTORS.length × this.
 */
export const FEED_QUEUED_MAX = 1_000;
/** How soon an extractor found with a full queue is looked at again, at first: doubled at each look that finds it still full, up to FEED_RETRY_MAX_MS. */
const FEED_RETRY_MS = 2_000;
const FEED_RETRY_MAX_MS = 60_000;
/** Feeds read at a time while looking for one with an extractor that has room. */
const FEED_PAGE = 50;
/** How long a held feed trusts its project's organization as last read (a project moved to another organization is counted against its new one after this). */
const FEED_ORGANIZATION_MS = 10 * 60_000;
/** Whether some text extractor wants a file (by its name and size). */
const extractable = (name: string, size: number | undefined) => EXTRACTORS.some((extractor) => extractor.accepts({ name, ...(size !== undefined ? { size } : {}) }));
const nameOfPath = (path: string) => path.slice(path.lastIndexOf('/') + 1);
/**
 * Each extractor's place in a feed, as its row keeps them: the place most of
 * them share (the first extractor's on a tie) in `modified`/`entry`, every
 * other one in `cursors`; done once every extractor is through.
 */
function packPlaces(feed: DeriveFeed, places: ReadonlyMap<string, FeedCursor>): Pick<DeriveFeed, 'modified' | 'entry' | 'cursors' | 'done'> {
  const shared = new Map<string, { place: { modified: number; entry: string }; n: number }>();
  for (const extractor of EXTRACTORS) {
    const place = places.get(extractor.name);
    if (!place || place === 'done') continue;
    const key = `${place.modified}\0${place.entry}`;
    const counted = shared.get(key) ?? shared.set(key, { place, n: 0 }).get(key)!;
    counted.n++;
  }
  if (!shared.size) return { modified: feed.modified, entry: feed.entry, done: true };
  const main = [...shared.values()].reduce((best, next) => (next.n > best.n ? next : best)).place;
  const cursors: Record<string, FeedCursor> = {};
  for (const extractor of EXTRACTORS) {
    const place = places.get(extractor.name)!;
    if (place === 'done' || place.modified !== main.modified || place.entry !== main.entry) cursors[extractor.name] = place;
  }
  return { modified: main.modified, entry: main.entry, ...(Object.keys(cursors).length ? { cursors } : {}), done: false };
}
const TIP_CHECK_MS = 10 * 60_000;
/**
 * Files and folders a walk writes per second by default (KARMAX_FILE_INDEX_RATE):
 * below what one walk reaches unthrottled (6,000/s on PostgreSQL 16, 4,800/s on
 * SQLite, benchmarks/results/files-search-backfill-2026-12-14.json), so it binds:
 * a backfill takes a known share of the database, pramana's 1.6M files ~7 min.
 */
export const DEFAULT_INDEX_RATE = 4_000;

/** One folder as a source lists it. */
interface Listed { name: string; type: 'file' | 'dir' | 'link'; size?: number; modified?: number; source?: string; trees?: string[] }

/** A place to walk: its root trees and how to read one. */
interface Walkable { version: string; roots: string[]; tree(id: string): Promise<Listed[]> }

export interface IndexStep { place?: string; wrote: number; done?: boolean }

export class FilesIndexer {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private again = false;
  private stopped = true;
  /** Set by stop(): a background run ends after the job in hand, leaving the rest queued for the next start. */
  private halted = false;
  private readonly tipChecks = new Map<string, number>();
  /** Whether this indexer has noted every project's extraction feed (once a start). */
  private feedsNoted = false;
  /**
   * Extractors found with a full queue (`organization\0extractor`): not counted
   * again before `until`, which backs off while it stays full — an OCR
   * backlog of weeks costs a count a minute, not one every 2 s per feed.
   */
  private readonly feedHolds = new Map<string, { until: number; delay: number }>();
  /** The earliest hold among the feeds this run passed over: when to look again. */
  private feedHeldUntil: number | undefined;
  private feedRetry: ReturnType<typeof setTimeout> | undefined;
  /** Each feed's organization, as last read: a held feed is passed over without a query for FEED_ORGANIZATION_MS (one served reads it again). */
  private readonly feedOrganizations = new Map<string, { organizationId: string; at: number }>();
  /** Feeds whose places could not be read, told once. */
  private readonly feedWarned = new Set<string>();
  /** Folders and files written this second, for the rate (KARMAX_FILE_INDEX_RATE). */
  private bucket = { at: 0, used: 0 };

  constructor(private readonly deps: FilesSearchDeps) {}

  private now() { return this.deps.now?.() ?? Date.now(); }
  private get rate() { return this.deps.rate ?? Number(process.env.KARMAX_FILE_INDEX_RATE ?? DEFAULT_INDEX_RATE); }

  /** Run in the background: whenever woken, and every `idleMs` (work left by a restart, a tip to look at). */
  start(idleMs = 30_000): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.halted = false;
    onIndexWork(() => { void this.wake(); });
    const tick = () => { if (this.stopped) return; void this.wake(); this.timer = setTimeout(tick, idleMs); this.timer.unref?.(); };
    this.timer = setTimeout(tick, 1_000);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.halted = true;
    onIndexWork(undefined);
    if (this.timer) clearTimeout(this.timer);
    if (this.feedRetry) clearTimeout(this.feedRetry);
    await this.running;
  }

  /** Work now (or once more after the run in flight). Never throws. */
  wake(): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do {
        this.again = false;
        try { while (!this.halted && await this.step()); } catch (error) { console.warn(`[file search] indexer: ${error instanceof Error ? error.message : String(error)}`); }
      } while (this.again && !this.stopped && this.deps.store);
    })().finally(() => {
      this.running = undefined;
      // A feed held back by a full queue tops it up again when its hold ends (the deriver drains it), not at the next idle tick.
      if (this.feedHeldUntil !== undefined && !this.stopped) {
        const delay = Math.max(0, this.feedHeldUntil - this.now());
        this.feedHeldUntil = undefined;
        if (this.feedRetry) clearTimeout(this.feedRetry);
        this.feedRetry = setTimeout(() => { this.feedRetry = undefined; void this.wake(); }, delay);
        this.feedRetry.unref?.();
      }
    });
    return this.running;
  }

  /** Every step until nothing is left (tests and the benchmark call it directly). */
  async runUntilIdle(maxSteps = Number.MAX_SAFE_INTEGER): Promise<number> {
    let steps = 0;
    for (; steps < maxSteps && !this.halted; steps++) {
      const step = await this.step();
      if (!step) break;
    }
    return steps;
  }

  /** One unit of work: a place's slice, a batch of texts, or a sweep. False when there was none. */
  async step(): Promise<boolean> {
    const db = this.deps.store.db;
    for (const place of await placesToIndex(db)) {
      try { await this.indexPlace(place); return true; }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[file search] ${place.projectId}/${place.place}: ${message}`);
        // Tried again later; the error says why meanwhile.
        await updatePlace(db, place.projectId, place.place, { error: message.slice(0, 500), updatedAt: this.now() + 60_000 });
      }
    }
    if (await this.feed()) return true;
    if (this.halted) return false;
    return (await sweepGone(db)) > 0;
  }

  /** A slice of one place's walk or catch-up. */
  async indexPlace(place: IndexedPlace): Promise<IndexStep> {
    if (place.kind === 'data') return this.indexData(place);
    return this.indexGit(place);
  }

  // ── data ──

  private async dataVersion(place: IndexedPlace): Promise<{ attachment: ResourceAttachment; revision: ResourceRevision } | undefined> {
    const attachment = await this.deps.store.getResourceAttachment(place.place);
    if (!attachment || attachment.projectId !== place.projectId || !attachment.currentRevisionId) return undefined;
    const revision = await this.deps.store.getResourceRevision(attachment.currentRevisionId);
    return revision && revision.engine === RESTIC_ENGINE ? { attachment, revision } : undefined;
  }

  private dataWalkable(attachment: ResourceAttachment, revision: ResourceRevision): Walkable {
    const restic = this.deps.restic!;
    const repository = restic.of(attachment, revision);
    const ref = storedRef(revision);
    let roots: Promise<string[]> | undefined;
    const walkable: Walkable = {
      version: revision.id,
      roots: [],
      tree: async (id) => (await restic.tree(repository, id)).flatMap((entry) => listedOfSnapshot(entry)),
    };
    roots = Promise.all((ref.snapshot ? [ref.snapshot] : Object.keys(ref.parts ?? {}).sort().map((name) => ref.parts![name]!.snapshot))
      .map((snapshot) => restic.snapshotTree(repository, snapshot)));
    return Object.assign(walkable, { ready: roots.then((ids) => { walkable.roots = ids; }) });
  }

  private async indexData(place: IndexedPlace): Promise<IndexStep> {
    const db = this.deps.store.db;
    if (!this.deps.restic) { await updatePlace(db, place.projectId, place.place, { error: 'data is not readable here', updatedAt: this.now() + 3_600_000 }); return { wrote: 0 }; }
    const current = await this.dataVersion(place);
    if (!current) {
      // No version (or one another engine keeps): nothing to index; a first native version is applied by the hook.
      await db.transaction(async () => {
        await lockPlace(db, place.projectId, place.place);
        await clearPlace(db, place.projectId, place.place);
        await updatePlace(db, place.projectId, place.place, { state: 'ready', version: undefined, cursor: undefined, walkVersion: undefined, finishedAt: this.now(), error: undefined });
      });
      return { place: place.place, wrote: 0, done: true };
    }
    if (place.state === 'stale' && place.version) {
      const from = await this.deps.store.getResourceRevision(place.version);
      if (from && from.attachmentId === place.place && from.engine === RESTIC_ENGINE) {
        const restic = this.deps.restic;
        return this.catchUp(place, place.version, async () => {
          const latest = await this.dataVersion(place);
          return latest?.revision.id;
        }, async (fromVersion, toVersion) => {
          const [a, b] = await Promise.all([this.deps.store.getResourceRevision(fromVersion), this.deps.store.getResourceRevision(toVersion)]);
          if (!a || !b) return undefined;
          const repository = restic.of(current.attachment, b);
          const diff = await restic.diffVersions(repository, storedRef(a), storedRef(b));
          return { changes: changesFromDiff(diff), at: b.createdAt };
        });
      }
      // The version it held is gone (expired): walked again.
      await this.restartWalk(place);
      return { place: place.place, wrote: 0 };
    }
    const walkable = this.dataWalkable(current.attachment, current.revision) as Walkable & { ready: Promise<void> };
    await walkable.ready;
    return this.walk(place, walkable, async () => (await this.dataVersion(place))?.revision.id, async (fromVersion, toVersion) => {
      const [a, b] = await Promise.all([this.deps.store.getResourceRevision(fromVersion), this.deps.store.getResourceRevision(toVersion)]);
      if (!a || !b) return undefined;
      const diff = await this.deps.restic!.diffVersions(this.deps.restic!.of(current.attachment, b), storedRef(a), storedRef(b));
      return { changes: changesFromDiff(diff), at: b.createdAt };
    });
  }

  // ── Git ──

  private async withMirror<T>(place: Pick<IndexedPlace, 'projectId' | 'place'>, read: (mirror: string, commit: string, checkout: Layout['checkouts'][number]) => Promise<T>,
    known?: Layout): Promise<T | undefined> {
    const layout = known ?? await this.deps.activity.layout(place.projectId);
    const checkout = layout.checkouts.find((candidate) => candidate.name === place.place);
    if (!checkout || !this.deps.git) return undefined;
    const credential = await this.deps.git(place.projectId, checkout.sshUrl);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-file-index-'));
    try {
      const { env } = materializeGitCredential(scratch, credential);
      return await readMirrored(checkout.sshUrl, env, { branch: checkout.branch, scratch, scope: credential.mirrorScope }, (mirror, commit) => read(mirror, commit, checkout));
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }

  private async indexGit(place: IndexedPlace): Promise<IndexStep> {
    const db = this.deps.store.db;
    const answer = await this.withMirror(place, async (mirror, tip, checkout) => {
      if (place.branch !== checkout.branch) await updatePlace(db, place.projectId, place.place, { branch: checkout.branch });
      const diff = async (from: string, to: string) => {
        const changes = await gitTreeDiff(mirror, from, to);
        return changes ? { changes, at: this.now() } : undefined;
      };
      if (place.state === 'stale' && place.version) {
        if ((await git(mirror, ['cat-file', '-e', `${place.version}^{commit}`])).code !== 0) { await this.restartWalk(place); return { place: place.place, wrote: 0 }; }
        return this.catchUp(place, place.version, async () => tip, diff);
      }
      const tree = (await git(mirror, ['rev-parse', `${place.walkVersion ?? tip}^{tree}`])).stdout.trim();
      const walkable: Walkable = { version: place.walkVersion ?? tip, roots: [tree], tree: (id) => gitTree(mirror, id) };
      return this.walk(place, walkable, async () => tip, diff);
    });
    if (answer) return answer;
    // The repository is no longer in the project's layout: its rows go.
    await db.transaction(async () => { await clearPlace(db, place.projectId, place.place); await db.prepare('DELETE FROM file_index_places WHERE projectId = ? AND place = ?').run(place.projectId, place.place); });
    return { wrote: 0, done: true };
  }

  /** Look at a project's Git tips again (at most every few minutes): a branch moved outside Files is caught up. */
  checkTips(projectId: string, layout: Layout): void {
    const every = this.deps.tipCheckMs ?? TIP_CHECK_MS;
    const last = this.tipChecks.get(projectId) ?? 0;
    if (this.now() - last < every || !this.deps.git) return;
    this.tipChecks.set(projectId, this.now());
    if (this.tipChecks.size > 2_000) this.tipChecks.delete(this.tipChecks.keys().next().value!);
    void (async () => {
      for (const checkout of layout.checkouts) {
        const place = await indexedPlace(this.deps.store.db, projectId, checkout.name);
        if (!place || place.state !== 'ready') continue;
        const tip = await this.withMirror(place, async (_mirror, commit) => commit).catch(() => undefined);
        if (tip && tip !== place.version) await updatePlace(this.deps.store.db, projectId, checkout.name, { state: 'stale' }, { state: 'ready' });
        await updatePlace(this.deps.store.db, projectId, checkout.name, { checkedAt: this.now() });
      }
      this.wake();
    })().catch((error) => console.warn(`[file search] tips of ${projectId}: ${error instanceof Error ? error.message : String(error)}`));
  }

  // ── walking and catching up ──

  private async restartWalk(place: IndexedPlace): Promise<void> {
    const db = this.deps.store.db;
    await db.transaction(async () => {
      await lockPlace(db, place.projectId, place.place);
      await clearPlace(db, place.projectId, place.place);
      await updatePlace(db, place.projectId, place.place, { state: 'backfill', cursor: undefined, walkVersion: undefined, version: undefined, files: 0, folders: 0 });
    });
  }

  private async pace(written: number): Promise<void> {
    const rate = this.rate;
    if (!(rate > 0)) return;
    const now = Date.now();
    if (now - this.bucket.at >= 1_000) this.bucket = { at: now, used: 0 };
    this.bucket.used += written;
    if (this.bucket.used >= rate) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, 1_000 - (Date.now() - this.bucket.at))));
      this.bucket = { at: Date.now(), used: 0 };
    }
  }

  /**
   * One slice of a place's first walk: depth-first, folders in name order,
   * each folder written in its own transaction with the cursor (the walk
   * resumes after the last folder written, after a restart too: idempotent).
   * At the end, what changed since the walk's version is applied from its
   * tree diff, and the place is ready.
   */
  private async walk(place: IndexedPlace, walkable: Walkable, currentVersion: () => Promise<string | undefined>,
    diff: (from: string, to: string) => Promise<{ changes: ReturnType<typeof changesFromDiff>; at: number } | undefined>): Promise<IndexStep> {
    const db = this.deps.store.db;
    // A walk begun on another version goes on with it (the cursor is in its order); a new walk takes the current one.
    if (place.walkVersion !== walkable.version) {
      if (place.walkVersion) throw new Error('walk version moved');
      await updatePlace(db, place.projectId, place.place, { walkVersion: walkable.version, startedAt: place.startedAt ?? this.now(), cursor: undefined, error: undefined });
      place = { ...place, walkVersion: walkable.version };
      delete place.cursor;
    }
    const started = Date.now();
    const folders = new Folders(db, place.projectId, place.place);
    let wrote = 0, files = place.files, folderCount = place.folders;
    const cursor = place.cursor;
    const stack: Array<{ path: string; trees: string[] }> = [{ path: '', trees: walkable.roots }];
    const textJobs: DeriveSighting[] = [];
    const contents = await contentIndexing(this.deps.store, place.projectId, place.place, place.kind);
    while (stack.length) {
      const { path: folder, trees } = stack.pop()!;
      const ancestor = cursor !== undefined && within(cursor, folder);
      if (cursor !== undefined && !ancestor && comparePaths(folder, cursor) < 0) continue; // written before
      const listed = (await Promise.all(trees.map((id) => walkable.tree(id)))).flat();
      const subfolders = new Map<string, { trees: string[]; modified?: number }>();
      const entries: IndexEntry[] = [];
      for (const entry of listed) {
        if (entry.type === 'dir') {
          const known = subfolders.get(entry.name) ?? { trees: [], ...(entry.modified ? { modified: entry.modified } : {}) };
          known.trees.push(...(entry.trees ?? []));
          subfolders.set(entry.name, known);
        } else entries.push({ name: entry.name, kind: entry.type === 'link' ? 'link' : 'file', ...(entry.size !== undefined ? { size: entry.size } : {}),
          ...(entry.modified ? { modified: entry.modified } : {}), ...(entry.source ? { source: entry.source } : {}) });
      }
      const names = [...subfolders.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const name of names.reverse()) stack.push({ path: folder ? `${folder}/${name}` : name, trees: subfolders.get(name)!.trees });
      if (ancestor) continue; // this folder itself was written before the cursor
      await db.transaction(async () => {
        await lockPlace(db, place.projectId, place.place);
        await putFolderListing(db, folders, folder, { files: entries, folders: [...subfolders].map(([name, value]) => ({ name, ...(value.modified ? { modified: value.modified } : {}) })) });
        files += entries.length; folderCount += 1;
        await updatePlace(db, place.projectId, place.place, { cursor: folder, files, folders: folderCount });
      });
      if (contents) for (const entry of entries) if (entry.source && extractable(entry.name, entry.size))
        textJobs.push({ source: entry.source, projectId: place.projectId, place: place.place, path: folder ? `${folder}/${entry.name}` : entry.name, version: walkable.version,
          name: entry.name, ...(entry.size !== undefined ? { size: entry.size } : {}) });
      if (textJobs.length >= 500) await this.queueExtractions(place, textJobs.splice(0));
      wrote += entries.length + 1;
      await this.pace(entries.length + 1);
      if ((this.halted || Date.now() - started > SLICE_MS) && stack.length) {
        await this.queueExtractions(place, textJobs.splice(0));
        return { place: place.place, wrote };
      }
    }
    await this.queueExtractions(place, textJobs.splice(0));
    // The walk is whole at its version: catch up to the current one, then the hook takes over.
    await updatePlace(db, place.projectId, place.place, { cursor: '\u{10FFFF}' });
    const step = await this.catchUp({ ...place, files, folders: folderCount }, walkable.version, currentVersion, diff);
    return { ...step, wrote: wrote + step.wrote };
  }

  /** From `from` to the place's current version by tree diffs, then ready (under the place's lock, so a write meanwhile is never missed). */
  private async catchUp(place: IndexedPlace, from: string, currentVersion: () => Promise<string | undefined>,
    diff: (from: string, to: string) => Promise<{ changes: ReturnType<typeof changesFromDiff>; at: number } | undefined>): Promise<IndexStep> {
    const db = this.deps.store.db;
    let at = from, wrote = 0;
    for (let round = 0; round < 20; round++) {
      // Stopped: the place stays stale and a later run applies again from its version (applying is idempotent, as after a crash).
      if (this.halted) return { place: place.place, wrote };
      const target = await currentVersion();
      if (!target) break;
      if (target !== at) {
        const changed = await diff(at, target);
        if (!changed) { await this.restartWalk(place); return { place: place.place, wrote }; }
        for (let i = 0; i < changed.changes.length; i += 2_000) {
          const slice = changed.changes.slice(i, i + 2_000);
          await db.transaction(async () => { await lockPlace(db, place.projectId, place.place); await applyChanges(db, place.projectId, place.place, slice, changed.at); });
          // What it added or changed, for the extractors (a folded write or a skipped version queued none of it).
          if (await contentIndexing(this.deps.store, place.projectId, place.place, place.kind))
            await this.queueExtractions(place, slice.flatMap((change) => {
              const source = change.op !== 'delete' && (change.kind ?? 'file') === 'file' ? contentSource(place.kind, change.contentId) : undefined;
              return source && extractable(nameOfPath(change.path), change.size) ? [{ source, projectId: place.projectId, place: place.place, path: change.path, version: target,
                name: nameOfPath(change.path), ...(change.size !== undefined ? { size: change.size } : {}) }] : [];
            }));
          wrote += slice.length;
          await this.pace(slice.length);
          if (this.halted) return { place: place.place, wrote };
        }
        at = target;
        continue;
      }
      // Ready only if nothing moved since: the hook's own transaction holds the same lock.
      const done = await db.transaction(async () => {
        await lockPlace(db, place.projectId, place.place);
        if (place.kind === 'data' && (await currentVersion()) !== at) return false;
        const counted = await countPlace(db, place.projectId, place.place);
        await updatePlace(db, place.projectId, place.place, { state: 'ready', version: at, cursor: undefined, walkVersion: undefined, finishedAt: this.now(), error: undefined,
          files: counted.files, folders: counted.folders });
        return true;
      });
      if (done) return { place: place.place, wrote, done: true };
    }
    return { place: place.place, wrote };
  }

  // ── extraction (C5b): what the text extractors on the derivation queue still need ──

  /** Files a walk or catch-up found, queued for the extractors at backfill priority (each skips what it made already). */
  private async queueExtractions(place: IndexedPlace, sightings: DeriveSighting[]): Promise<void> {
    if (!sightings.length) return;
    const organizationId = (await this.deps.store.getProject(place.projectId))?.organizationId ?? 'org_personal';
    await enqueueDerivations(this.deps.store.db, organizationId, sightings, { priority: DERIVE_PRIORITY.backfill, registry: EXTRACTORS, now: this.now() });
  }

  /**
   * One step of a project's extraction backfill (`file_text_feeds`): the files
   * its name index holds, after each extractor's place in it (by modified, id:
   * one index range), that the extractor wants and has not made, queued at
   * backfill priority — never more than FEED_QUEUED_MAX of one extractor's
   * backfill queued for the organization, so the queue fills as fast as the
   * deriver drains it and a Photos view's thumbnails keep their own room.
   * Only extractors with room take part: one whose queue is full keeps its
   * place (the files after it are its to read later), while the others go
   * on. Resumable (each place is written with what it queued), rate-limited
   * with the walk.
   */
  private async feed(): Promise<boolean> {
    const db = this.deps.store.db;
    if (!this.feedsNoted) { await noteFeeds(db, extractorsSignature(), this.now()); this.feedsNoted = true; }
    for (let after: DeriveFeed | undefined; ;) {
      const page = await feedsToRun(db, FEED_PAGE, after);
      for (const feed of page) {
        if (this.halted) return false;
        const organizationId = await this.feedOrganization(feed.projectId);
        if (!organizationId) { await updateFeed(db, feed.projectId, { ...feed, cursors: undefined, done: true, updatedAt: this.now() }); return true; }
        if (feed.cursorsState === 'unreadable' && !this.feedWarned.has(feed.projectId)) {
          this.feedWarned.add(feed.projectId);
          console.warn(`[file search] feed of ${feed.projectId}: its extractors' places cannot be read; each starts again from the first file (what was queued or made already is not queued again)`);
        }
        const places = await feedPlaces(db, feed, EXTRACTORS.map((extractor) => extractor.name));
        const waiting = EXTRACTORS.filter((extractor) => places.get(extractor.name) !== 'done');
        const room = await this.feedRoom(organizationId, waiting.map((extractor) => extractor.name));
        // Extractors at one place read the index together, each up to its own room.
        const groups = new Map<string, { from: { modified: number; entry: string }; extractors: DeriverSpec[] }>();
        for (const extractor of waiting) {
          const from = places.get(extractor.name) as { modified: number; entry: string };
          if (!room.get(extractor.name)) continue;
          const key = `${from.modified}\0${from.entry}`;
          if (!groups.has(key)) groups.set(key, { from, extractors: [] });
          groups.get(key)!.extractors.push(extractor);
        }
        if (waiting.length && !groups.size) {
          // Every extractor it still needs is full: left as it is (no write), looked at again when the first hold ends.
          const until = Math.min(...waiting.map((extractor) => this.feedHolds.get(`${organizationId}\0${extractor.name}`)?.until ?? this.now()));
          this.feedHeldUntil = Math.min(this.feedHeldUntil ?? Number.POSITIVE_INFINITY, until);
          continue;
        }
        // Served: its organization as it is now (a project can move to another; the cache only lets a held feed be passed over cheaply).
        this.feedOrganizations.delete(feed.projectId);
        if ((await this.feedOrganization(feed.projectId)) !== organizationId) return true;
        let read = 0, fed = 0;
        for (const group of groups.values()) {
          const step = await this.feedFrom(feed.projectId, organizationId, group.from, group.extractors, room);
          read += step.read;
          fed += step.fed;
          for (const [name, place] of step.places) places.set(name, place);
        }
        // Written only if nothing restarted or moved the feed meanwhile (contents turned on again, another release): else the next step reads it as it is now.
        await updateFeed(db, feed.projectId, { ...packPlaces(feed, places), fed: feed.fed + fed, read: feed.read + read, updatedAt: this.now() }, feed);
        await this.pace(read);
        return true;
      }
      if (page.length < FEED_PAGE) return false;
      after = page.at(-1);
    }
  }

  private async feedOrganization(projectId: string): Promise<string | undefined> {
    const known = this.feedOrganizations.get(projectId);
    if (known && this.now() - known.at < FEED_ORGANIZATION_MS) return known.organizationId;
    this.feedOrganizations.delete(projectId);
    const organizationId = (await this.deps.store.getProject(projectId))?.organizationId ?? undefined;
    if (organizationId) {
      if (this.feedOrganizations.size >= 10_000) this.feedOrganizations.delete(this.feedOrganizations.keys().next().value!);
      this.feedOrganizations.set(projectId, { organizationId, at: this.now() });
    }
    return organizationId;
  }

  /** Each extractor's room in the organization's queue; one held (found full a moment ago) is not counted again before its hold ends. */
  private async feedRoom(organizationId: string, extractors: readonly string[]): Promise<Map<string, number>> {
    const now = this.now();
    const hold = (name: string) => this.feedHolds.get(`${organizationId}\0${name}`);
    const look = extractors.filter((name) => (hold(name)?.until ?? 0) <= now);
    const room = await backfillRoom(this.deps.store.db, organizationId, look, this.deps.feedQueuedMax ?? FEED_QUEUED_MAX);
    for (const name of extractors) {
      if (!room.has(name)) { room.set(name, 0); continue; }
      const key = `${organizationId}\0${name}`;
      if (room.get(name)! > 0) { this.feedHolds.delete(key); continue; }
      const delay = Math.min(FEED_RETRY_MAX_MS, hold(name) ? hold(name)!.delay * 2 : FEED_RETRY_MS);
      this.feedHolds.set(key, { until: now + delay, delay });
    }
    return room;
  }

  /** The extractors at one place in a project's feed, each queueing what it wants up to its room; where each is then. */
  private async feedFrom(projectId: string, organizationId: string, from: { modified: number; entry: string }, extractors: readonly DeriverSpec[],
    room: ReadonlyMap<string, number>): Promise<{ read: number; fed: number; places: Map<string, FeedCursor> }> {
    const db = this.deps.store.db;
    const rows = await feedCandidates(db, projectId, from, FEED_ROWS);
    // Each job carries the version its place's index was read at (a walk's, else the indexed one), so it opens
    // that commit or snapshot (a Git mirror that holds it asks origin nothing) rather than whatever the tip is then.
    const versions = new Map((await indexedPlaces(db, projectId)).map((place) => [place.place, place.walkVersion ?? place.version ?? '']));
    const taken = new Map<string, DeriveSighting[]>(extractors.map((extractor) => [extractor.name, []]));
    const places = new Map<string, FeedCursor>(extractors.map((extractor) => [extractor.name, from]));
    const full = new Set<string>();
    const allowed = new Map<string, Promise<boolean>>();
    let read = 0;
    for (const row of rows) {
      if (full.size === extractors.length) break;
      read++;
      const open = extractors.filter((extractor) => !full.has(extractor.name));
      const file = { name: row.name, ...(row.size !== undefined ? { size: row.size } : {}) };
      const wanting = row.source && row.place ? open.filter((extractor) => extractor.accepts(file)) : [];
      let indexed = false;
      if (wanting.length) {
        let on = allowed.get(row.place);
        if (!on) allowed.set(row.place, on = contentIndexing(this.deps.store, projectId, row.place).catch(() => false));
        indexed = await on;
      }
      for (const extractor of open) {
        if (indexed && wanting.includes(extractor)) {
          const sightings = taken.get(extractor.name)!;
          // Its queue is full: it stays before this file, and reads it when it has room again.
          if (sightings.length >= room.get(extractor.name)!) { full.add(extractor.name); continue; }
          sightings.push({ source: row.source!, projectId, place: row.place, path: row.folder ? `${row.folder}/${row.name}` : row.name, version: versions.get(row.place) ?? '', ...file });
        }
        places.set(extractor.name, { modified: row.modified, entry: row.id });
      }
    }
    // Through the index: each extractor that was not stopped by its room is done.
    if (rows.length < FEED_ROWS && read === rows.length)
      for (const extractor of extractors) if (!full.has(extractor.name)) places.set(extractor.name, 'done');
    let fed = 0;
    for (const extractor of extractors) {
      const sightings = taken.get(extractor.name)!;
      if (sightings.length) fed += await enqueueDerivations(db, organizationId, sightings, { priority: DERIVE_PRIORITY.backfill, registry: [extractor], now: this.now() });
    }
    return { read, fed, places };
  }

  /** Every project's places, noted for a walk when the index has not seen them (boot, then now and then). */
  async discover(projects: ReadonlyArray<{ id: string }>): Promise<number> {
    let noted = 0;
    for (const project of projects) {
      const layout = await this.deps.activity.layout(project.id).catch(() => undefined);
      if (!layout) continue;
      for (const checkout of layout.checkouts)
        if (await notePlace(this.deps.store.db, { projectId: project.id, place: checkout.name, kind: 'git', branch: checkout.branch })) noted++;
      for (const mount of layout.mounts)
        if (mount.shape !== 'file' && await notePlace(this.deps.store.db, { projectId: project.id, place: mount.id, kind: 'data' })) noted++;
    }
    if (noted) this.wake();
    return noted;
  }
}

function listedOfSnapshot(entry: SnapshotEntry): Listed[] {
  if (entry.type === 'other') return [];
  if (entry.type === 'dir') return [{ name: entry.name, type: 'dir', ...(entry.tree ? { trees: [entry.tree] } : {}), ...(entry.modifiedAt ? { modified: entry.modifiedAt } : {}) }];
  const source = entry.type === 'file' ? contentSource('data', entry.identity) : undefined;
  return [{ name: entry.name, type: entry.type === 'symlink' ? 'link' : 'file', ...(entry.size !== undefined ? { size: entry.size } : {}),
    ...(entry.modifiedAt ? { modified: entry.modifiedAt } : {}), ...(source ? { source } : {}) }];
}

/** A Git tree's entries (`git ls-tree -z -l`): files with their blob and size, folders with their tree. Submodules are not files. */
async function gitTree(mirror: string, id: string): Promise<Listed[]> {
  const listed = await git(mirror, ['ls-tree', '-z', '-l', id]);
  if (listed.code !== 0) throw new Error(listed.stderr || 'git ls-tree failed');
  const out: Listed[] = [];
  for (const record of listed.stdout.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, object, size] = record.slice(0, tab).split(/\s+/);
    const name = record.slice(tab + 1);
    if (type === 'tree') out.push({ name, type: 'dir', trees: [object!] });
    else if (type === 'blob') out.push({ name, type: mode === '120000' ? 'link' : 'file', ...(size && /^\d+$/.test(size) ? { size: Number(size) } : {}),
      ...(mode !== '120000' && contentSource('git', object) ? { source: contentSource('git', object)! } : {}) });
  }
  return out;
}

/** What changed between two commits' trees (any two: a force-push too), as the log tells it, with the blobs' sizes. */
async function gitTreeDiff(mirror: string, from: string, to: string) {
  const diffed = await git(mirror, ['diff-tree', '-r', '-t', '-z', '--raw', '--no-renames', '--no-commit-id', from, to], { timeoutMs: 5 * 60_000 });
  if (diffed.code !== 0) return undefined;
  const raw = parseRawDiff(diffed.stdout);
  const blobs = [...new Set(raw.flatMap((entry) => entry.after?.type === 'file' && entry.after.identity ? [entry.after.identity] : []))];
  if (blobs.length) {
    const checked = await gitWithInput(mirror, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], `${blobs.join('\n')}\n`, {});
    const sizes = new Map<string, number>();
    if (checked.code === 0) for (const line of checked.stdout.split('\n')) { const [id, size] = line.split(' '); if (id && size && /^\d+$/.test(size)) sizes.set(id, Number(size)); }
    for (const entry of raw) if (entry.after?.type === 'file' && entry.after.identity && sizes.has(entry.after.identity)) entry.after.size = sizes.get(entry.after.identity);
  }
  return changesFromDiff(raw.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
}
