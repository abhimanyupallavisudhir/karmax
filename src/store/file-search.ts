import crypto from 'node:crypto';
import type { SqlDatabase } from './sql.js';
import { FILE_ACTIVITY_ROWS_MAX, pathHash } from '../domain/file-activity.js';
import type { FileActivityChange } from '../domain/types.js';
import {
  MATCH_TIERS, SNIPPET_CLOSE, SNIPPET_OPEN, contentSource, contentWords, likeEscape, nameKeyOf, nameOf, organizationToken, parentOf,
  pathKeyOf, prefixRange, subtreeRange, TEXT_KEPT_MAX, within, type MatchTier,
} from '../domain/file-search.js';

/**
 * The search index of Files (wiki planned/files-drive D10; features/project-files
 * § Search). Derived from write-time records, never from a scan at query time:
 *
 * - **Names** — what every repository (at the branch Files shows), the wiki
 *   and every data resource (its current version) holds, as two tables: a
 *   folder per row (`file_index_folders`, its whole path) and a file per row
 *   (`file_index_entries`, its name and its folder's id). A folder renamed or
 *   moved is a rewrite of its folders' rows, never of the files under it; a
 *   folder deleted removes its folders' rows at once (files whose folder is
 *   gone are never answered: every read joins the folder) and its files later
 *   (`file_index_gone`, swept in small batches).
 * - **Where each place is** (`file_index_places`): the version it was indexed
 *   at. A write records its changes in the transaction that records the
 *   change (beside the activity log's rows, `indexFileChanges`) when it
 *   continues that version; anything else (a place never indexed, a version
 *   written without its changes, a branch moved outside Files) marks the
 *   place for the indexer (src/platform/files-search.ts), which walks it once
 *   (backfill) or diffs the indexed version to the current one (catch-up).
 * - **Texts** (`file_texts`): what a file's bytes say, one row per
 *   (organization, source, extractor) — `source` as C4's derivation jobs name
 *   it (`d-<content identity>` | `g-<blob id>`), so the same bytes are read
 *   once in an organization, wherever they are. Written only by the text
 *   extractors on C4's derivation queue (plain text, PDF, Office, OCR: C5b),
 *   with their job's record (`putFileText`). What existing files still need
 *   is fed to that queue from this index (`file_text_feeds`, `feedCandidates`).
 *
 * PostgreSQL: trigram GIN indexes (pg_trgm; with btree_gin the project is a
 * column of the same index, so a common trigram costs what one project holds)
 * and a tsvector with the organization's token (task-history's trick).
 * SQLite: FTS5 (trigram for names, unicode61 for text) kept by triggers.
 * Paths are never a B-tree key whole: hashed, or cut ({@link pathKeyOf}).
 */

export const FILE_SEARCH_TABLE_NAMES = ['file_index_entries', 'file_index_folders', 'file_index_places', 'file_index_gone', 'file_texts', 'file_text_feeds'] as const;

/** At most this many candidates of one tier are sorted in memory; past it, the project is walked newest first instead. */
export const CANDIDATES_MAX = 2_000;
/** Rows of the newest-first walk read per step. */
const WINDOW = 20_000;
/** Rows a walk reads at most per request (then it answers with what it found and where to go on). */
const WALK_MAX = 400_000;
/** SQLite: a project of at most this many files has its names read through, not FTS5's trigram index, which holds every project's. */
export const SCAN_MAX = 20_000;
const CHUNK = 400;

type Row = Record<string, unknown>;

/** What PostgreSQL can index trigrams with: the schema of pg_trgm and of btree_gin, when installed (or installable). */
export interface TrigramSupport { trgm?: string; btreeGin?: string }
const trigramSupport = new WeakMap<SqlDatabase, TrigramSupport>();

/** PostgreSQL's extensions, created in `public` (once per database; trusted, so the database's owner may). */
async function postgresExtensions(db: SqlDatabase): Promise<TrigramSupport> {
  const read = async () => {
    const rows = await db.prepare(`SELECT e.extname AS name, n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname IN ('pg_trgm', 'btree_gin')`).all() as Array<{ name: string; schema: string }>;
    return Object.fromEntries(rows.map((row) => [row.name, row.schema])) as Record<string, string>;
  };
  let found = await read();
  for (const name of ['pg_trgm', 'btree_gin']) {
    if (found[name]) continue;
    try { await db.exec(`CREATE EXTENSION IF NOT EXISTS ${name} SCHEMA public`); }
    catch (error) { console.warn(`[file search] ${name} is not available (${error instanceof Error ? error.message : String(error)}): names are searched without it`); }
    found = await read();
  }
  return { ...(found.pg_trgm ? { trgm: found.pg_trgm } : {}), ...(found.btree_gin ? { btreeGin: found.btree_gin } : {}) };
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Make (or keep) the search tables. Derived data only: down is {@link FILE_SEARCH_DOWN}, and the indexer rebuilds it all. */
export async function migrateFileSearch(db: SqlDatabase): Promise<void> {
  const postgres = db.dialect === 'postgres';
  const c = postgres ? ' COLLATE "C"' : '';
  const rid = postgres ? '' : 'rid INTEGER PRIMARY KEY, ';
  const pk = (columns: string) => postgres ? `PRIMARY KEY (${columns})` : `UNIQUE (${columns})`;
  await db.exec(`
    CREATE TABLE IF NOT EXISTS file_index_places (
      projectId TEXT NOT NULL, place TEXT NOT NULL, kind TEXT NOT NULL, branch TEXT, version TEXT, state TEXT NOT NULL,
      target TEXT, cursor TEXT, walkVersion TEXT, files INTEGER NOT NULL DEFAULT 0, folders INTEGER NOT NULL DEFAULT 0,
      startedAt INTEGER, updatedAt INTEGER NOT NULL, finishedAt INTEGER, checkedAt INTEGER, error TEXT, PRIMARY KEY (projectId, place)
    );
    CREATE INDEX IF NOT EXISTS idx_file_index_places_state ON file_index_places(state, updatedAt);
    CREATE TABLE IF NOT EXISTS file_index_folders (
      ${rid}id TEXT ${postgres ? 'PRIMARY KEY' : 'NOT NULL UNIQUE'}, projectId TEXT NOT NULL, place TEXT NOT NULL, path TEXT NOT NULL, pathHash TEXT NOT NULL,
      pathKey TEXT${c} NOT NULL, nameKey TEXT${c} NOT NULL, search TEXT NOT NULL, modified INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_file_index_folders_path ON file_index_folders(projectId, place, pathHash);
    CREATE INDEX IF NOT EXISTS idx_file_index_folders_tree ON file_index_folders(projectId, place, pathKey);
    CREATE INDEX IF NOT EXISTS idx_file_index_folders_name ON file_index_folders(projectId, nameKey);
    CREATE TABLE IF NOT EXISTS file_index_entries (
      ${rid}id TEXT ${postgres ? 'PRIMARY KEY' : 'NOT NULL UNIQUE'}, folderId TEXT NOT NULL, projectId TEXT NOT NULL, name TEXT NOT NULL,
      nameKey TEXT${c} NOT NULL, kind TEXT NOT NULL, size INTEGER, modified INTEGER NOT NULL DEFAULT 0, source TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_file_index_entries_folder ON file_index_entries(folderId);
    CREATE INDEX IF NOT EXISTS idx_file_index_entries_name ON file_index_entries(projectId, nameKey);
    CREATE INDEX IF NOT EXISTS idx_file_index_entries_recent ON file_index_entries(projectId, modified, id);
    CREATE INDEX IF NOT EXISTS idx_file_index_entries_source ON file_index_entries(projectId, source);
    CREATE TABLE IF NOT EXISTS file_index_gone (folderId TEXT PRIMARY KEY, projectId TEXT NOT NULL, at INTEGER NOT NULL);
  `);
  if (postgres) {
    await db.exec(`CREATE TABLE IF NOT EXISTS file_texts (
      organizationId TEXT NOT NULL, source TEXT NOT NULL, extractor TEXT NOT NULL, scope TEXT NOT NULL, text TEXT NOT NULL,
      chars INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, extractedAt INTEGER NOT NULL,
      -- Words split at every sign, as SQLite's unicode61 does (PostgreSQL's parser would keep docs/guide.md one token).
      search tsvector GENERATED ALWAYS AS (to_tsvector('simple', scope) || to_tsvector('simple', regexp_replace(text, '[^[:alnum:]]+', ' ', 'g'))) STORED,
      PRIMARY KEY (organizationId, source, extractor))`);
    await db.exec('CREATE INDEX IF NOT EXISTS idx_file_texts_search ON file_texts USING GIN (search)');
    const support = await postgresExtensions(db);
    trigramSupport.set(db, support);
    if (support.trgm) {
      const ops = `${quoteIdent(support.trgm)}.gin_trgm_ops`;
      // With btree_gin the project is part of the index: a query reads one project's postings, not every tenant's.
      const lead = support.btreeGin ? 'projectId, ' : '';
      await db.exec(`CREATE INDEX IF NOT EXISTS idx_file_index_entries_trgm ON file_index_entries USING GIN (${lead}nameKey ${ops});
        CREATE INDEX IF NOT EXISTS idx_file_index_folders_trgm ON file_index_folders USING GIN (${lead}search ${ops})`);
    }
    return;
  }
  await db.exec(`
    CREATE TABLE IF NOT EXISTS file_texts (
      rid INTEGER PRIMARY KEY, organizationId TEXT NOT NULL, source TEXT NOT NULL, extractor TEXT NOT NULL, scope TEXT NOT NULL, text TEXT NOT NULL,
      chars INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, extractedAt INTEGER NOT NULL, ${pk('organizationId, source, extractor')}
    );`);
  // One statement at a time: a trigger's body holds semicolons.
  const statements: string[] = [];
  for (const [table, fts, column] of [['file_index_entries', 'file_index_entries_fts', 'nameKey'], ['file_index_folders', 'file_index_folders_fts', 'search']] as const) {
    statements.push(`CREATE VIRTUAL TABLE IF NOT EXISTS ${fts} USING fts5(${column}, content='${table}', content_rowid='rid', tokenize='trigram')`,
      `CREATE TRIGGER IF NOT EXISTS ${table}_fts_added AFTER INSERT ON ${table} BEGIN
        INSERT INTO ${fts} (rowid, ${column}) VALUES (NEW.rid, NEW.${column}); END`,
      `CREATE TRIGGER IF NOT EXISTS ${table}_fts_removed AFTER DELETE ON ${table} BEGIN
        INSERT INTO ${fts} (${fts}, rowid, ${column}) VALUES ('delete', OLD.rid, OLD.${column}); END`,
      `CREATE TRIGGER IF NOT EXISTS ${table}_fts_changed AFTER UPDATE OF ${column} ON ${table} BEGIN
        INSERT INTO ${fts} (${fts}, rowid, ${column}) VALUES ('delete', OLD.rid, OLD.${column});
        INSERT INTO ${fts} (rowid, ${column}) VALUES (NEW.rid, NEW.${column}); END`);
  }
  statements.push(`CREATE VIRTUAL TABLE IF NOT EXISTS file_texts_fts USING fts5(scope, text, content='file_texts', content_rowid='rid', tokenize='unicode61 remove_diacritics 2')`,
    `CREATE TRIGGER IF NOT EXISTS file_texts_fts_added AFTER INSERT ON file_texts BEGIN
      INSERT INTO file_texts_fts (rowid, scope, text) VALUES (NEW.rid, NEW.scope, NEW.text); END`,
    `CREATE TRIGGER IF NOT EXISTS file_texts_fts_removed AFTER DELETE ON file_texts BEGIN
      INSERT INTO file_texts_fts (file_texts_fts, rowid, scope, text) VALUES ('delete', OLD.rid, OLD.scope, OLD.text); END`,
    `CREATE TRIGGER IF NOT EXISTS file_texts_fts_changed AFTER UPDATE ON file_texts BEGIN
      INSERT INTO file_texts_fts (file_texts_fts, rowid, scope, text) VALUES ('delete', OLD.rid, OLD.scope, OLD.text);
      INSERT INTO file_texts_fts (rowid, scope, text) VALUES (NEW.rid, NEW.scope, NEW.text); END`);
  for (const statement of statements) await db.prepare(statement).run();
}

/** The way back: every search table dropped (derived: a later boot rebuilds them, and the indexer walks every place again). */
export const FILE_SEARCH_DOWN = `
  DROP TABLE IF EXISTS file_index_entries_fts;
  DROP TABLE IF EXISTS file_index_folders_fts;
  DROP TABLE IF EXISTS file_texts_fts;
  DROP TABLE IF EXISTS file_index_entries;
  DROP TABLE IF EXISTS file_index_folders;
  DROP TABLE IF EXISTS file_index_places;
  DROP TABLE IF EXISTS file_index_gone;
  DROP TABLE IF EXISTS file_texts;
  DROP TABLE IF EXISTS file_text_feeds;
`;

/** Whether names are searched by trigram index here (PostgreSQL without pg_trgm walks instead; stated). */
export function trigramsOn(db: SqlDatabase): boolean {
  return db.dialect === 'sqlite' || !!trigramSupport.get(db)?.trgm;
}

// ── places ───────────────────────────────────────────────────────────────────

export type PlaceState = 'backfill' | 'stale' | 'ready';
export interface IndexedPlace {
  projectId: string; place: string; kind: 'data' | 'git'; branch?: string;
  /** The version (data revision | Git commit) the index holds; none until a walk finished. */
  version?: string;
  state: PlaceState;
  /** A walk's position: the last folder fully written (depth-first, sorted). */
  cursor?: string;
  /** The version a walk under way is reading. */
  walkVersion?: string;
  files: number; folders: number;
  startedAt?: number; updatedAt: number; finishedAt?: number; checkedAt?: number; error?: string;
}

const text = (value: unknown) => (value === null || value === undefined ? undefined : String(value));
const num = (value: unknown) => (value === null || value === undefined ? undefined : Number(value));

function placeFromRow(row: Row): IndexedPlace {
  return {
    projectId: String(row.projectId), place: String(row.place), kind: row.kind === 'git' ? 'git' : 'data',
    ...(text(row.branch) ? { branch: text(row.branch)! } : {}), ...(text(row.version) ? { version: text(row.version)! } : {}),
    state: (['backfill', 'stale', 'ready'].includes(String(row.state)) ? row.state : 'backfill') as PlaceState,
    ...(text(row.cursor) !== undefined ? { cursor: text(row.cursor)! } : {}), ...(text(row.walkVersion) ? { walkVersion: text(row.walkVersion)! } : {}),
    files: Number(row.files ?? 0), folders: Number(row.folders ?? 0),
    ...(num(row.startedAt) !== undefined ? { startedAt: num(row.startedAt)! } : {}), updatedAt: Number(row.updatedAt),
    ...(num(row.finishedAt) !== undefined ? { finishedAt: num(row.finishedAt)! } : {}), ...(num(row.checkedAt) !== undefined ? { checkedAt: num(row.checkedAt)! } : {}),
    ...(text(row.error) ? { error: text(row.error)! } : {}),
  };
}

export async function indexedPlace(db: SqlDatabase, projectId: string, place: string): Promise<IndexedPlace | undefined> {
  const row = await db.prepare('SELECT * FROM file_index_places WHERE projectId = ? AND place = ?').get(projectId, place) as Row | undefined;
  return row ? placeFromRow(row) : undefined;
}

export async function indexedPlaces(db: SqlDatabase, projectId: string): Promise<IndexedPlace[]> {
  return (await db.prepare('SELECT * FROM file_index_places WHERE projectId = ? ORDER BY place').all(projectId) as Row[]).map(placeFromRow);
}

/** Places the indexer has work in (a walk to make or a version to catch up), longest waiting first. */
export async function placesToIndex(db: SqlDatabase, limit = 20): Promise<IndexedPlace[]> {
  return (await db.prepare("SELECT * FROM file_index_places WHERE state <> 'ready' ORDER BY updatedAt LIMIT ?").all(limit) as Row[]).map(placeFromRow);
}

/** A place Files shows that the index does not know yet: to be walked (its data existed before the index). */
export async function notePlace(db: SqlDatabase, place: { projectId: string; place: string; kind: 'data' | 'git'; branch?: string }, now = Date.now()): Promise<boolean> {
  const result = await db.prepare(`INSERT INTO file_index_places (projectId, place, kind, branch, state, updatedAt) VALUES (?, ?, ?, ?, 'backfill', ?)
    ON CONFLICT (projectId, place) DO NOTHING`).run(place.projectId, place.place, place.kind, place.branch ?? null, now);
  return Number(result.changes ?? 0) > 0;
}

export async function updatePlace(db: SqlDatabase, projectId: string, place: string, fields: Partial<Omit<IndexedPlace, 'projectId' | 'place'>>,
  where?: { state?: PlaceState; version?: string | null }): Promise<boolean> {
  const sets: string[] = [], params: unknown[] = [];
  for (const [key, value] of Object.entries(fields)) { sets.push(`${key} = ?`); params.push(value === undefined ? null : value); }
  if (!('updatedAt' in fields)) { sets.push('updatedAt = ?'); params.push(Date.now()); }
  const conditions = ['projectId = ?', 'place = ?'];
  params.push(projectId, place);
  if (where?.state) { conditions.push('state = ?'); params.push(where.state); }
  if (where && 'version' in where) {
    if (where.version === null || where.version === undefined) conditions.push('version IS NULL');
    else { conditions.push('version = ?'); params.push(where.version); }
  }
  const result = await db.prepare(`UPDATE file_index_places SET ${sets.join(', ')} WHERE ${conditions.join(' AND ')}`).run(...params);
  return Number(result.changes ?? 0) > 0;
}

/** Hold a place's index for the rest of the transaction (its writes and the indexer's last step take turns). */
export const lockPlace = (db: SqlDatabase, projectId: string, place: string) => db.lock(`file-index:${projectId}:${place}`);

// ── the write-time hook ──────────────────────────────────────────────────────

/** What one version (or commit) changed, as insertFileActivity has it. */
export interface IndexBatch {
  projectId: string;
  place: string;
  version: string;
  previousVersion?: string;
  at: number;
  /** A Git commit's branch: only the branch Files shows is indexed. Data has none. */
  branch?: string;
  /** Folded into folders by the log (too many to keep one by one): the indexer catches up from the tree. */
  folded?: boolean;
  changes: ReadonlyArray<FileActivityChange>;
}

/**
 * A version's changes into the name index, in the transaction that records
 * it (beside its activity rows). Applied when it continues the version the
 * index holds; else the place is left to the indexer: a place it never saw
 * is walked (its first version, from nothing, is applied at once), and a
 * version that skipped one — or changed more than the log keeps file by file
 * — marks it for a catch-up from its tree diff. (Its files' texts are
 * queued beside it with every other derivation: enqueueActivityDerivations.)
 */
export async function indexFileChanges(db: SqlDatabase, batch: IndexBatch): Promise<void> {
  if (!batch.changes.length) return;
  const kind: 'data' | 'git' = batch.branch !== undefined ? 'git' : 'data';
  await lockPlace(db, batch.projectId, batch.place);
  const place = await indexedPlace(db, batch.projectId, batch.place);
  if (place?.kind === 'git' && place.branch && batch.branch && batch.branch !== place.branch) return;
  if (!place) {
    if (batch.previousVersion !== undefined || batch.folded) {
      await notePlace(db, { projectId: batch.projectId, place: batch.place, kind, ...(batch.branch ? { branch: batch.branch } : {}) });
      db.afterCommit(() => indexWaker?.());
      return;
    }
    // A new resource (or a repository's first commit): its changes are all it holds.
    await db.prepare(`INSERT INTO file_index_places (projectId, place, kind, branch, version, state, updatedAt, finishedAt) VALUES (?, ?, ?, ?, ?, 'ready', ?, ?)
      ON CONFLICT (projectId, place) DO NOTHING`).run(batch.projectId, batch.place, kind, batch.branch ?? null, batch.version, Date.now(), Date.now());
    await applyChanges(db, batch.projectId, batch.place, batch.changes, batch.at);
    return;
  }
  if (place.state !== 'ready') return;
  if ((place.version ?? undefined) !== batch.previousVersion || batch.folded || batch.changes.length > FILE_ACTIVITY_ROWS_MAX) {
    await updatePlace(db, batch.projectId, batch.place, { state: 'stale' });
    db.afterCommit(() => indexWaker?.());
    return;
  }
  await applyChanges(db, batch.projectId, batch.place, batch.changes, batch.at);
  // A folder that came whole without its files (a restore from Trash grafts it: one row): the indexer reads it from the tree,
  // catching up from the version before this one (applying this batch again changes nothing).
  if (bareFolders(batch.changes)) { await updatePlace(db, batch.projectId, batch.place, { state: 'stale' }); db.afterCommit(() => indexWaker?.()); return; }
  await updatePlace(db, batch.projectId, batch.place, { version: batch.version });
}

/** Whether a batch adds a folder without naming anything in it (its contents are in the tree only). */
function bareFolders(changes: IndexBatch['changes']): boolean {
  const added = changes.filter((change) => change.op === 'add' && change.kind === 'folder').map((change) => change.path);
  if (!added.length) return false;
  const paths = changes.map((change) => change.path);
  return added.some((folder) => !paths.some((path) => path.startsWith(`${folder}/`)));
}

let indexWaker: (() => void) | undefined;
/** Who to tell when a write left a place for the indexer (after its transaction commits). */
export function onIndexWork(wake: (() => void) | undefined): void { indexWaker = wake; }

// ── writing the index ────────────────────────────────────────────────────────

const folderIdNew = () => `fd_${crypto.randomBytes(10).toString('hex')}`;
export const entryId = (folderId: string, name: string) => `fe_${crypto.createHash('sha256').update(`${folderId}\n${name}`).digest('hex').slice(0, 30)}`;

interface FolderRow { id: string; path: string }

/** The folders of one place, found or made, for the rest of a batch. */
export class Folders {
  private readonly known = new Map<string, string>();
  constructor(private readonly db: SqlDatabase, readonly projectId: string, readonly place: string) {}

  async find(path: string): Promise<string | undefined> {
    const known = this.known.get(path);
    if (known) return known;
    const row = await this.db.prepare('SELECT id, path FROM file_index_folders WHERE projectId = ? AND place = ? AND pathHash = ?')
      .get(this.projectId, this.place, pathHash(path)) as FolderRow | undefined;
    if (!row || row.path !== path) return undefined;
    this.known.set(path, row.id);
    return row.id;
  }

  /** The folder at `path` and every folder above it, made where missing. */
  async ensure(path: string, modified = 0): Promise<string> {
    const found = await this.find(path);
    if (found) return found;
    if (path !== '') await this.ensure(parentOf(path));
    await this.db.prepare(`INSERT INTO file_index_folders (id, projectId, place, path, pathHash, pathKey, nameKey, search, modified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (projectId, place, pathHash) DO NOTHING`).run(folderIdNew(), this.projectId, this.place, path, pathHash(path), pathKeyOf(path),
      nameKeyOf(nameOf(path)), path.toLowerCase(), modified);
    this.known.delete(path);
    const made = await this.find(path);
    if (!made) throw new Error(`file index: no folder at ${path}`);
    return made;
  }

  forget(prefix: string) { for (const path of this.known.keys()) if (within(path, prefix)) this.known.delete(path); }
}

/** An entry (a file or a link) as the index keeps it. */
export interface IndexEntry { name: string; kind: 'file' | 'link'; size?: number; modified?: number; source?: string }

/** Write a folder's files (a walk's step, or a version's adds), replacing what was at those names. */
export async function putEntries(db: SqlDatabase, projectId: string, folderId: string, entries: readonly IndexEntry[]): Promise<void> {
  for (let at = 0; at < entries.length; at += CHUNK) {
    const slice = entries.slice(at, at + CHUNK);
    const params: unknown[] = [];
    for (const entry of slice) params.push(entryId(folderId, entry.name), folderId, projectId, entry.name, nameKeyOf(entry.name), entry.kind,
      entry.size ?? null, Math.max(0, Math.floor(entry.modified ?? 0)), entry.source ?? null);
    await db.prepare(`INSERT INTO file_index_entries (id, folderId, projectId, name, nameKey, kind, size, modified, source)
      VALUES ${slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
      ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, size = excluded.size, modified = excluded.modified, source = excluded.source`).run(...params);
  }
}

/** The folders at and under `path` (none for a path no folder has). */
async function subtreeFolders(db: SqlDatabase, projectId: string, place: string, path: string): Promise<FolderRow[]> {
  const own = await db.prepare('SELECT id, path FROM file_index_folders WHERE projectId = ? AND place = ? AND pathHash = ?')
    .get(projectId, place, pathHash(path)) as FolderRow | undefined;
  const range = subtreeRange(path);
  const inside = range === undefined
    ? await db.prepare('SELECT id, path FROM file_index_folders WHERE projectId = ? AND place = ?').all(projectId, place) as FolderRow[]
    : 'equal' in range
      ? await db.prepare('SELECT id, path FROM file_index_folders WHERE projectId = ? AND place = ? AND pathKey = ?').all(projectId, place, range.equal) as FolderRow[]
      : await db.prepare('SELECT id, path FROM file_index_folders WHERE projectId = ? AND place = ? AND pathKey >= ? AND pathKey < ?')
        .all(projectId, place, range.from, range.to) as FolderRow[];
  const out = new Map<string, FolderRow>();
  if (own?.path === path) out.set(own.id, own);
  for (const row of inside) if (within(row.path, path) && row.path !== path) out.set(row.id, row);
  return [...out.values()];
}

/** Folders gone: their rows now, the files under them later (they are never answered meanwhile). */
async function dropFolders(db: SqlDatabase, projectId: string, folders: readonly FolderRow[], now = Date.now()): Promise<void> {
  for (let at = 0; at < folders.length; at += CHUNK) {
    const ids = folders.slice(at, at + CHUNK).map((folder) => folder.id);
    const marks = ids.map(() => '?').join(', ');
    await db.prepare(`DELETE FROM file_index_folders WHERE id IN (${marks})`).run(...ids);
    await db.prepare(`INSERT INTO file_index_gone (folderId, projectId, at) VALUES ${ids.map(() => '(?, ?, ?)').join(', ')} ON CONFLICT (folderId) DO NOTHING`)
      .run(...ids.flatMap((id) => [id, projectId, now]));
  }
}

async function entryAt(db: SqlDatabase, folders: Folders, path: string): Promise<(IndexEntry & { id: string; folderId: string }) | undefined> {
  const folderId = await folders.find(parentOf(path));
  if (!folderId) return undefined;
  const row = await db.prepare('SELECT * FROM file_index_entries WHERE id = ?').get(entryId(folderId, nameOf(path))) as Row | undefined;
  if (!row || String(row.name) !== nameOf(path)) return undefined;
  return { id: String(row.id), folderId, name: String(row.name), kind: row.kind === 'link' ? 'link' : 'file', ...(num(row.size) !== undefined ? { size: num(row.size)! } : {}),
    modified: Number(row.modified ?? 0), ...(text(row.source) ? { source: text(row.source)! } : {}) };
}

/**
 * Apply one version's changes, in order (a tree diff's or the activity log's):
 * adds and changes upsert, deletes remove (a folder with everything in it),
 * moves rename (a folder: its folders' rows only). Idempotent: applying the
 * same changes again leaves the same index.
 */
export async function applyChanges(db: SqlDatabase, projectId: string, place: string, changes: ReadonlyArray<FileActivityChange>, at: number): Promise<void> {
  const folders = new Folders(db, projectId, place);
  const kind = await placeKind(db, projectId, place);
  for (const change of changes) {
    // A file-shaped data resource (path ''): its one file is the place itself, shown by its mount (stated: not a search result).
    if (change.path === '') continue;
    const changeKind = change.kind ?? 'file';
    if (change.op === 'delete') {
      if (changeKind === 'folder') { await dropFolders(db, projectId, await subtreeFolders(db, projectId, place, change.path)); folders.forget(change.path); continue; }
      const folderId = await folders.find(parentOf(change.path));
      if (folderId) await db.prepare('DELETE FROM file_index_entries WHERE id = ?').run(entryId(folderId, nameOf(change.path)));
      // A file that replaced a folder (or the reverse) is told as a delete and an add; a folder of that name goes too.
      continue;
    }
    if (change.op === 'move' && change.fromPath !== undefined) {
      if (changeKind === 'folder') { await moveFolder(db, folders, change.fromPath, change.path, at); continue; }
      const before = await entryAt(db, folders, change.fromPath);
      if (before) await db.prepare('DELETE FROM file_index_entries WHERE id = ?').run(before.id);
      const folderId = await folders.ensure(parentOf(change.path));
      await putEntries(db, projectId, folderId, [{ name: nameOf(change.path), kind: changeKind === 'link' ? 'link' : 'file',
        ...(change.size ?? before?.size) !== undefined ? { size: (change.size ?? before?.size)! } : {}, modified: before?.modified || at,
        ...(contentSource(kind, change.contentId) ?? before?.source) ? { source: (contentSource(kind, change.contentId) ?? before?.source)! } : {} }]);
      continue;
    }
    if (changeKind === 'folder') { await folders.ensure(change.path, at); continue; }
    const folderId = await folders.ensure(parentOf(change.path));
    const source = contentSource(kind, change.contentId);
    await putEntries(db, projectId, folderId, [{ name: nameOf(change.path), kind: changeKind === 'link' ? 'link' : 'file',
      ...(change.size !== undefined ? { size: change.size } : {}), modified: at, ...(source ? { source } : {}) }]);
  }
}

async function placeKind(db: SqlDatabase, projectId: string, place: string): Promise<'data' | 'git'> {
  const row = await db.prepare('SELECT kind FROM file_index_places WHERE projectId = ? AND place = ?').get(projectId, place) as { kind?: string } | undefined;
  return row?.kind === 'git' ? 'git' : 'data';
}

async function moveFolder(db: SqlDatabase, folders: Folders, from: string, to: string, at: number): Promise<void> {
  if (from === to || within(to, from)) return;
  const moved = await subtreeFolders(db, folders.projectId, folders.place, from);
  folders.forget(from); folders.forget(to);
  if (!moved.length) { await folders.ensure(to, at); return; }
  if (to !== '' ) await folders.ensure(parentOf(to));
  for (const folder of moved) {
    const path = to + folder.path.slice(from.length);
    const existing = await folders.find(path);
    if (existing && existing !== folder.id) {
      // A folder already there (a merge the writer allowed): this one's files join it.
      await rehome(db, folders.projectId, folder.id, existing);
      await dropFolders(db, folders.projectId, [folder]);
      continue;
    }
    await db.prepare('UPDATE file_index_folders SET path = ?, pathHash = ?, pathKey = ?, nameKey = ?, search = ? WHERE id = ?')
      .run(path, pathHash(path), pathKeyOf(path), nameKeyOf(nameOf(path)), path.toLowerCase(), folder.id);
  }
  folders.forget(to);
}

async function rehome(db: SqlDatabase, projectId: string, from: string, to: string): Promise<void> {
  for (;;) {
    const rows = await db.prepare('SELECT * FROM file_index_entries WHERE folderId = ? LIMIT 500').all(from) as Row[];
    if (!rows.length) return;
    await putEntries(db, projectId, to, rows.map((row) => ({ name: String(row.name), kind: row.kind === 'link' ? 'link' : 'file',
      ...(num(row.size) !== undefined ? { size: num(row.size)! } : {}), modified: Number(row.modified ?? 0), ...(text(row.source) ? { source: text(row.source)! } : {}) })));
    await db.prepare(`DELETE FROM file_index_entries WHERE id IN (${rows.map(() => '?').join(', ')})`).run(...rows.map((row) => row.id));
  }
}

/** One folder as a walk found it: its own row, its files, its subfolders (made). Replaces what the index held there. */
export async function putFolderListing(db: SqlDatabase, folders: Folders, path: string, listing: { modified?: number; files: readonly IndexEntry[]; folders: ReadonlyArray<{ name: string; modified?: number }> }): Promise<void> {
  const id = await folders.ensure(path, listing.modified);
  // What the index held here and the walk did not find (a file deleted since a catch-up's base): gone.
  const names = new Set(listing.files.map((entry) => entry.name));
  const held = await db.prepare('SELECT id, name FROM file_index_entries WHERE folderId = ?').all(id) as Array<{ id: string; name: string }>;
  const stale = held.filter((row) => !names.has(row.name)).map((row) => row.id);
  for (let at = 0; at < stale.length; at += CHUNK) {
    const ids = stale.slice(at, at + CHUNK);
    await db.prepare(`DELETE FROM file_index_entries WHERE id IN (${ids.map(() => '?').join(', ')})`).run(...ids);
  }
  await putEntries(db, folders.projectId, id, listing.files);
  for (const folder of listing.folders) await folders.ensure(path ? `${path}/${folder.name}` : folder.name, folder.modified);
}

/** Files whose folder went, removed a batch at a time (the indexer's housekeeping). Returns how many. */
export async function sweepGone(db: SqlDatabase, limit = 5_000): Promise<number> {
  const gone = await db.prepare('SELECT folderId FROM file_index_gone ORDER BY at LIMIT 20').all() as Array<{ folderId: string }>;
  let removed = 0;
  for (const { folderId } of gone) {
    const ids = (await db.prepare('SELECT id FROM file_index_entries WHERE folderId = ? LIMIT ?').all(folderId, limit - removed) as Array<{ id: string }>).map((row) => row.id);
    for (let at = 0; at < ids.length; at += CHUNK) {
      const some = ids.slice(at, at + CHUNK);
      await db.prepare(`DELETE FROM file_index_entries WHERE id IN (${some.map(() => '?').join(', ')})`).run(...some);
    }
    removed += ids.length;
    if (removed >= limit) break;
    await db.prepare('DELETE FROM file_index_gone WHERE folderId = ?').run(folderId);
  }
  return removed;
}

/** How much a place holds in the index (its progress, after a walk). */
export async function countPlace(db: SqlDatabase, projectId: string, place: string): Promise<{ files: number; folders: number }> {
  const folders = Number((await db.prepare('SELECT COUNT(*) AS n FROM file_index_folders WHERE projectId = ? AND place = ?').get(projectId, place) as { n: number }).n);
  const files = Number((await db.prepare(`SELECT COUNT(*) AS n FROM file_index_entries e JOIN file_index_folders f ON f.id = e.folderId
    WHERE f.projectId = ? AND f.place = ?`).get(projectId, place) as { n: number }).n);
  return { files, folders };
}

/** Everything a place held (a resource or repository removed, or a walk started over). */
export async function clearPlace(db: SqlDatabase, projectId: string, place: string): Promise<void> {
  const folders = await db.prepare('SELECT id, path FROM file_index_folders WHERE projectId = ? AND place = ?').all(projectId, place) as FolderRow[];
  await dropFolders(db, projectId, folders);
}

export async function deletePlaceSearchRows(db: SqlDatabase, projectId: string, place: string): Promise<void> {
  await clearPlace(db, projectId, place);
  await db.prepare('DELETE FROM file_index_places WHERE projectId = ? AND place = ?').run(projectId, place);
}

/** Everything of these projects (their deletion). Texts are the organization's, shared by its projects: kept until the organization goes. */
export async function deleteProjectSearchRows(db: SqlDatabase, projectIds: readonly string[]): Promise<void> {
  for (const projectId of projectIds)
    for (const table of ['file_index_entries', 'file_index_folders', 'file_index_places', 'file_index_gone', 'file_text_feeds'])
      await db.prepare(`DELETE FROM ${table} WHERE projectId = ?`).run(projectId);
}

// ── texts ────────────────────────────────────────────────────────────────────

export interface FileText { organizationId: string; source: string; extractor: string; text: string; truncated?: boolean }

/** What an extractor read from a source's bytes (the derivation queue's text extractors call it with their record). Idempotent. */
export async function putFileText(db: SqlDatabase, row: FileText, now = Date.now()): Promise<void> {
  const kept = row.text.length > TEXT_KEPT_MAX ? row.text.slice(0, TEXT_KEPT_MAX) : row.text;
  // NUL is no character a database keeps in text.
  const clean = kept.replace(/\u0000/g, ' ');
  await db.prepare(`INSERT INTO file_texts (organizationId, source, extractor, scope, text, chars, truncated, extractedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (organizationId, source, extractor) DO UPDATE SET text = excluded.text, chars = excluded.chars, truncated = excluded.truncated, extractedAt = excluded.extractedAt`)
    .run(row.organizationId, row.source, row.extractor, organizationToken(row.organizationId), clean, row.text.length,
      row.truncated || kept.length < row.text.length ? 1 : 0, now);
}

/**
 * An organization's texts, when nothing may search them any more (its
 * projects all turned contents off): the texts, the extractors' records
 * (so turning contents on again extracts them again) and their queued jobs.
 */
export async function deleteOrganizationTexts(db: SqlDatabase, organizationId: string, extractors: readonly string[]): Promise<number> {
  return db.transaction(async () => {
    if (extractors.length) {
      const marks = extractors.map(() => '?').join(', ');
      await db.prepare(`DELETE FROM derived_files WHERE organizationId = ? AND deriver IN (${marks})`).run(organizationId, ...extractors);
      const dropped = Number((await db.prepare(`DELETE FROM derive_jobs WHERE organizationId = ? AND deriver IN (${marks}) AND state = 'queued'`)
        .run(organizationId, ...extractors)).changes ?? 0);
      if (dropped) {
        await db.prepare('UPDATE derive_queues SET queued = queued - ? WHERE organizationId = ?').run(dropped, organizationId);
        await db.prepare('DELETE FROM derive_queues WHERE organizationId = ? AND queued <= 0').run(organizationId);
      }
    }
    return Number((await db.prepare('DELETE FROM file_texts WHERE organizationId = ?').run(organizationId)).changes ?? 0);
  });
}

// ── one queue: texts on the derivation queue (C5b) ───────────────────────────

/**
 * Where each project's extraction backfill is (C5b): a walk of the project's
 * name index by (modified, id) — one index range, resumable from its cursor
 * — queueing at backfill priority what the extractors named in `signature`
 * have not made yet. A new extractor or version changes the signature, and
 * every project's feed starts again.
 */
const DERIVE_FEEDS_TABLE = `CREATE TABLE IF NOT EXISTS file_text_feeds (
  projectId TEXT PRIMARY KEY, signature TEXT NOT NULL, modified INTEGER NOT NULL, entry TEXT NOT NULL, done INTEGER NOT NULL,
  fed INTEGER NOT NULL, read INTEGER NOT NULL, updatedAt INTEGER NOT NULL)`;

const tableExists = async (db: SqlDatabase, table: string) => db.dialect === 'postgres'
  ? !!(await db.prepare('SELECT 1 AS found FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?').get(table))
  : !!(await db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));

/** The organizations' queued counts, from their jobs (after rows moved in or out of the queue in bulk). */
async function recountQueues(db: SqlDatabase): Promise<void> {
  await db.prepare('DELETE FROM derive_queues').run();
  await db.prepare(`INSERT INTO derive_queues (organizationId, queued, servedAt) SELECT organizationId, COUNT(*), 0 FROM derive_jobs WHERE state = 'queued'
    GROUP BY organizationId`).run();
}

/**
 * C5's own text queue (`file_text_jobs`) onto C4's derivation queue, once:
 * its jobs become `text` jobs at backfill priority, each text already read
 * gets the `text` deriver's record (so nothing is read again), and the table
 * goes. Down: {@link revertTextQueue}. Runs after DERIVE_TABLES.
 */
export async function migrateTextQueue(db: SqlDatabase): Promise<void> {
  await db.exec(DERIVE_FEEDS_TABLE);
  // Each extractor's own place in a feed, where it is not the feed's (one held back by its full queue; an older release ignores it).
  const feedColumns = await db.prepare('PRAGMA table_info(file_text_feeds)').all() as Array<{ name: string }>;
  if (!feedColumns.some((column) => column.name.toLowerCase() === 'cursors')) await db.exec('ALTER TABLE file_text_feeds ADD COLUMN cursors TEXT');
  if (!(await tableExists(db, 'file_text_jobs'))) return;
  await db.transaction(async () => {
    for (let after = ['', ''];;) {
      const rows = await db.prepare('SELECT * FROM file_text_jobs WHERE (organizationId, source) > (?, ?) ORDER BY organizationId, source LIMIT 500')
        .all(...after) as Row[];
      if (!rows.length) break;
      after = [String(rows.at(-1)!.organizationId), String(rows.at(-1)!.source)];
      await db.prepare(`INSERT INTO derive_jobs (organizationId, source, deriver, deriverVersion, projectId, place, path, version, name, size, priority, state,
        attempts, refusals, runAfter, createdAt, updatedAt) VALUES ${rows.map(() => '(?, ?, \'text\', 1, ?, ?, ?, ?, ?, ?, 1, \'queued\', 0, 0, ?, ?, ?)').join(', ')}
        ON CONFLICT (organizationId, source, deriver) DO NOTHING`).run(...rows.flatMap((row) => [row.organizationId, row.source, row.projectId, row.place, row.path,
        row.version, nameOf(String(row.path)), row.size ?? null, Number(row.notBefore ?? 0), Number(row.at), Number(row.at)]));
    }
    await db.prepare(`INSERT INTO derived_files (organizationId, source, deriver, deriverVersion, objects, meta, bytes, createdAt)
      SELECT organizationId, source, 'text', 1, '[]', NULL, 0, extractedAt FROM file_texts WHERE extractor = 'text'
      ON CONFLICT (organizationId, source, deriver) DO NOTHING`).run();
    await recountQueues(db);
    await db.exec('DROP INDEX IF EXISTS idx_file_text_jobs_due; DROP TABLE IF EXISTS file_text_jobs;');
  });
}

/**
 * The way back to C5's own text queue: `file_text_jobs` again, holding the
 * `text` jobs still to do; the extractors' jobs and records leave the
 * derivation queue (their texts stay: C5 searches every extractor's rows,
 * and nothing derived is lost — it is all read again on the way forward).
 */
export async function revertTextQueue(db: SqlDatabase, extractors: readonly string[]): Promise<void> {
  await db.transaction(async () => {
    await db.exec(`CREATE TABLE IF NOT EXISTS file_text_jobs (
      organizationId TEXT NOT NULL, source TEXT NOT NULL, projectId TEXT NOT NULL, place TEXT NOT NULL, path TEXT NOT NULL, version TEXT NOT NULL,
      size INTEGER, at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, notBefore INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (organizationId, source));
      CREATE INDEX IF NOT EXISTS idx_file_text_jobs_due ON file_text_jobs(notBefore, at);`);
    await db.prepare(`INSERT INTO file_text_jobs (organizationId, source, projectId, place, path, version, size, at)
      SELECT organizationId, source, projectId, place, path, version, size, createdAt FROM derive_jobs WHERE deriver = 'text' AND state <> 'failed'
      ON CONFLICT (organizationId, source) DO NOTHING`).run();
    const marks = extractors.map(() => '?').join(', ');
    await db.prepare(`DELETE FROM derive_jobs WHERE deriver IN (${marks})`).run(...extractors);
    await db.prepare(`DELETE FROM derived_files WHERE deriver IN (${marks})`).run(...extractors);
    await recountQueues(db);
    await db.exec('DROP TABLE IF EXISTS file_text_feeds');
  });
}

/** Where one extractor is in a feed: after this (modified, entry), or through every file (`'done'`). */
export type FeedCursor = { modified: number; entry: string } | 'done';
/**
 * A project's feed. `modified`/`entry` is the place of every extractor not
 * named in `cursors`; `cursors` holds the extractors elsewhere (one whose
 * queue was full stayed where it was while the others went on, or one went
 * through every file first). `done` once every extractor is through.
 *
 * `cursors` is stamped with the row it was written with (`"@"`: modified,
 * entry, done, fed, read, updatedAt). A release that predates the column
 * (during a deploy's drain, or after a rollback) moves, restarts or ends the
 * feed without touching it; the stamp then no longer matches, and
 * {@link feedPlaces} reads each extractor's place so that none skips a file.
 */
export interface DeriveFeed { projectId: string; signature: string; modified: number; entry: string; done: boolean; fed: number; read: number; updatedAt: number;
  cursors?: Record<string, FeedCursor>;
  /** How `cursors` stands: written with this very row, written before another release changed the row, or unreadable. */
  cursorsState?: 'current' | 'stale' | 'unreadable';
  /** Stale: the shared place when `cursors` was written (where every extractor not named in it was then). */
  cursorsBase?: FeedCursor }
type FeedRow = Pick<DeriveFeed, 'modified' | 'entry' | 'done' | 'fed' | 'read' | 'updatedAt'>;
const stampOf = (row: FeedRow) => [row.modified, row.entry, row.done ? 1 : 0, row.fed, row.read, row.updatedAt];
const feedOf = (row: Row): DeriveFeed => {
  const feed: DeriveFeed = { projectId: String(row.projectId), signature: String(row.signature), modified: Number(row.modified), entry: String(row.entry),
    done: !!Number(row.done), fed: Number(row.fed), read: Number(row.read), updatedAt: Number(row.updatedAt) };
  const json = text(row.cursors);
  if (!json) return feed;
  const parsed = cursorsOf(json);
  const stamp = parsed?.stamp;
  if (!parsed || !Array.isArray(stamp) || typeof stamp[0] !== 'number' || typeof stamp[1] !== 'string') return { ...feed, cursorsState: 'unreadable' };
  if (JSON.stringify(stamp) === JSON.stringify(stampOf(feed))) return { ...feed, cursors: parsed.cursors, cursorsState: 'current' };
  return { ...feed, cursors: parsed.cursors, cursorsState: 'stale', cursorsBase: stamp[2] === 1 ? 'done' : { modified: stamp[0], entry: stamp[1] } };
};
function cursorsOf(json: string): { cursors: Record<string, FeedCursor>; stamp: unknown } | undefined {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const cursors: Record<string, FeedCursor> = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (name === '@') continue;
      if (value === 'done') cursors[name] = 'done';
      else if (Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'string') cursors[name] = { modified: value[0], entry: value[1] };
      else return undefined;
    }
    return { cursors, stamp: (parsed as Record<string, unknown>)['@'] };
  } catch { return undefined; }
}
const cursorsJson = (cursors: Record<string, FeedCursor> | undefined, row: FeedRow) => cursors && Object.keys(cursors).length
  ? JSON.stringify({ '@': stampOf(row), ...Object.fromEntries(Object.entries(cursors).map(([name, cursor]) => [name, cursor === 'done' ? 'done' : [cursor.modified, cursor.entry]])) })
  : null;

/** Whether place `a` comes before place `b` in the name index's order (asked of the database: its collation orders the entries). */
async function placeBefore(db: SqlDatabase, a: { modified: number; entry: string }, b: { modified: number; entry: string }): Promise<boolean> {
  const row = await db.prepare('SELECT CASE WHEN (CAST(? AS BIGINT), CAST(? AS TEXT)) < (CAST(? AS BIGINT), CAST(? AS TEXT)) THEN 1 ELSE 0 END AS before')
    .get(a.modified, a.entry, b.modified, b.entry) as Row | undefined;
  return Number(row?.before) === 1;
}

/**
 * Each extractor's place in a feed. Current `cursors`: its own, else the
 * shared one. Stale (another release wrote the row since, knowing only the
 * shared place): the earlier of its own (else the shared place `cursors` was
 * written with) and the shared one now, `done` counting
 * as the end — what the other release restarted or moved on, it fed for
 * every extractor, and what this one had not reached, it still reads.
 * Unreadable: every extractor from the start (what was queued or made
 * already is not queued again).
 */
export async function feedPlaces(db: SqlDatabase, feed: DeriveFeed, extractors: readonly string[]): Promise<Map<string, FeedCursor>> {
  const shared: FeedCursor = feed.done ? 'done' : { modified: feed.modified, entry: feed.entry };
  const places = new Map<string, FeedCursor>();
  for (const name of extractors) {
    if (feed.cursorsState === 'unreadable') { places.set(name, { modified: -1, entry: '' }); continue; }
    if (feed.cursorsState !== 'stale') { places.set(name, feed.cursors?.[name] ?? shared); continue; }
    const own = feed.cursors?.[name] ?? feed.cursorsBase!;
    if (own === 'done') places.set(name, shared);
    else if (shared === 'done') places.set(name, own);
    else places.set(name, (await placeBefore(db, own, shared)) ? own : shared);
  }
  return places;
}

/** Every project the index holds gets a feed for the extractors of `signature`; a feed made for others starts again. Returns how many are to do. */
export async function noteFeeds(db: SqlDatabase, signature: string, now = Date.now()): Promise<number> {
  await db.prepare(`UPDATE file_text_feeds SET signature = ?, modified = -1, entry = '', cursors = NULL, done = 0, fed = 0, read = 0, updatedAt = ? WHERE signature <> ?`)
    .run(signature, now, signature);
  await db.prepare(`INSERT INTO file_text_feeds (projectId, signature, modified, entry, done, fed, read, updatedAt)
    SELECT DISTINCT projectId, ?, -1, '', 0, 0, 0, CAST(? AS BIGINT) FROM file_index_places p WHERE NOT EXISTS (SELECT 1 FROM file_text_feeds f WHERE f.projectId = p.projectId)`)
    .run(signature, now);
  return Number((await db.prepare('SELECT COUNT(*) AS n FROM file_text_feeds WHERE done = 0').get() as Row | undefined)?.n ?? 0);
}

/** A project's feed from the start (its contents were just turned on). */
export async function restartFeed(db: SqlDatabase, projectId: string, signature: string, now = Date.now()): Promise<void> {
  await db.prepare(`INSERT INTO file_text_feeds (projectId, signature, modified, entry, done, fed, read, updatedAt) VALUES (?, ?, -1, '', 0, 0, 0, ?)
    ON CONFLICT (projectId) DO UPDATE SET signature = excluded.signature, modified = -1, entry = '', cursors = NULL, done = 0, fed = 0, read = 0,
    updatedAt = excluded.updatedAt`).run(projectId, signature, now);
}

/**
 * Feeds still to do, least recently moved first; `after` the last of a
 * previous page (a held feed is left as it is, so the next page goes past it).
 * A feed this release ends has no `cursors`: one done with `cursors` was
 * ended by a release that knew only the shared place, and an extractor it
 * left behind still has files to read.
 */
export async function feedsToRun(db: SqlDatabase, limit = 20, after?: Pick<DeriveFeed, 'updatedAt' | 'projectId'>): Promise<DeriveFeed[]> {
  const rows = after
    ? await db.prepare('SELECT * FROM file_text_feeds WHERE (done = 0 OR cursors IS NOT NULL) AND (updatedAt, projectId) > (?, ?) ORDER BY updatedAt, projectId LIMIT ?')
      .all(after.updatedAt, after.projectId, limit) as Row[]
    : await db.prepare('SELECT * FROM file_text_feeds WHERE done = 0 OR cursors IS NOT NULL ORDER BY updatedAt, projectId LIMIT ?').all(limit) as Row[];
  return rows.map(feedOf);
}

export async function deriveFeed(db: SqlDatabase, projectId: string): Promise<DeriveFeed | undefined> {
  const row = await db.prepare('SELECT * FROM file_text_feeds WHERE projectId = ?').get(projectId) as Row | undefined;
  return row ? feedOf(row) : undefined;
}

/**
 * A feed's new places, written only if its row is still as `read` (nothing
 * restarted it, and no other release or server moved it, while the step
 * ran); false when it was not, and the step's places are dropped (what it
 * queued stays queued, and is not queued twice).
 */
export async function updateFeed(db: SqlDatabase, projectId: string, fields: FeedRow & Pick<DeriveFeed, 'cursors'>, read?: DeriveFeed): Promise<boolean> {
  const set = 'UPDATE file_text_feeds SET modified = ?, entry = ?, cursors = ?, done = ?, fed = ?, read = ?, updatedAt = ? WHERE projectId = ?';
  const values = [fields.modified, fields.entry, cursorsJson(fields.cursors, fields), fields.done ? 1 : 0, fields.fed, fields.read, fields.updatedAt, projectId];
  const result = read
    ? await db.prepare(`${set} AND modified = ? AND entry = ? AND done = ? AND fed = ? AND read = ? AND updatedAt = ?`)
      .run(...values, read.modified, read.entry, read.done ? 1 : 0, read.fed, read.read, read.updatedAt)
    : await db.prepare(set).run(...values);
  return Number(result.changes ?? 0) > 0;
}

/** A project's files after a feed's cursor, by (modified, id): one range of the recency index, each with its place and folder. */
export async function feedCandidates(db: SqlDatabase, projectId: string, after: { modified: number; entry: string }, limit: number)
  : Promise<Array<{ id: string; name: string; size?: number; modified: number; source?: string; place: string; folder: string }>> {
  const recency = db.dialect === 'sqlite' ? ' INDEXED BY idx_file_index_entries_recent' : '';
  const rows = await db.prepare(`SELECT e.id, e.name, e.size, e.modified, e.source, f.place, f.path AS folder FROM file_index_entries e${recency}
    LEFT JOIN file_index_folders f ON f.id = e.folderId WHERE e.projectId = ? AND (e.modified, e.id) > (?, ?) ORDER BY e.modified, e.id LIMIT ?`)
    .all(projectId, after.modified, after.entry, limit) as Row[];
  // A file whose folder is gone (deleted, swept later) still moves the cursor, but is no candidate.
  return rows.map((row) => ({ id: String(row.id), name: String(row.name), ...(num(row.size) !== undefined ? { size: num(row.size)! } : {}),
    modified: Number(row.modified ?? 0), ...(text(row.source) ? { source: text(row.source)! } : {}), place: String(row.place ?? ''), folder: String(row.folder ?? '') }));
}

// ── searching ────────────────────────────────────────────────────────────────

/**
 * Where a search may look in one project: a place and a folder in it ('' =
 * all of it), or one file (`name` in `folder`). The caller's permissions and
 * the scope chosen are both said this way, so nothing outside is ever read.
 */
export interface SearchArea { place: string; folder: string; name?: string }

/** One result, before it is turned into a Files path. */
export interface IndexHit {
  id: string;
  projectId: string;
  place: string;
  /** The folder it is in (inside its place). */
  folder: string;
  name: string;
  kind: 'file' | 'link' | 'folder';
  size?: number;
  modified: number;
  source?: string;
  tier: MatchTier;
  /** A content match's snippet, its matches marked ({@link SNIPPET_OPEN} … {@link SNIPPET_CLOSE}). */
  snippet?: string;
  /** Which extractor's text the snippet is from (`text`, `pdf`, `office`, `ocr`). */
  extractor?: string;
}

/** Where a page of results ended: the tier it was in, and the last row's (modified, id) there. */
export interface SearchCursor { tier: MatchTier; modified: number; id: string }

export interface SearchPage { hits: IndexHit[]; next?: SearchCursor;
  /** A tier had more candidates than are sorted, or the walk stopped: what shows is the newest found, not every match. */
  partial?: true }

interface Clause { sql: string; params: unknown[] }

function areaClause(areas: readonly SearchArea[], alias: string, entries: boolean): Clause {
  const parts: string[] = [], params: unknown[] = [];
  for (const area of areas) {
    if (area.name !== undefined) {
      if (!entries) continue;
      parts.push(`(${alias}.place = ? AND ${alias}.pathHash = ? AND e.name = ?)`);
      params.push(area.place, pathHash(area.folder), area.name);
      continue;
    }
    const range = subtreeRange(area.folder);
    if (!range) { parts.push(`(${alias}.place = ?)`); params.push(area.place); continue; }
    if ('equal' in range) { parts.push(`(${alias}.place = ? AND (${alias}.pathHash = ? OR ${alias}.pathKey = ?))`); params.push(area.place, pathHash(area.folder), range.equal); continue; }
    parts.push(`(${alias}.place = ? AND (${alias}.pathHash = ? OR (${alias}.pathKey >= ? AND ${alias}.pathKey < ?)))`);
    params.push(area.place, pathHash(area.folder), range.from, range.to);
  }
  return parts.length ? { sql: `(${parts.join(' OR ')})`, params } : { sql: '1 = 0', params: [] };
}

/** Whether a row really is inside one of the areas (keys are cut: the full path decides). */
function insideAreas(areas: readonly SearchArea[], place: string, folder: string, name: string | undefined): boolean {
  return areas.some((area) => area.place === place && (area.name !== undefined ? area.folder === folder && area.name === name : within(folder, area.folder)));
}

const like = (value: string) => `%${likeEscape(value)}%`;
const ESC = " ESCAPE '\\'";

/** The SQL condition of a tier on a name key (`column`), with its parameters. */
function tierCondition(db: SqlDatabase, query: string, tier: Exclude<MatchTier, 'content' | 'path'>, column: string): Clause | undefined {
  const range = prefixRange(query);
  if (tier === 'exact') return { sql: `${column} = ?`, params: [query] };
  if (tier === 'prefix') return range ? { sql: `${column} >= ? AND ${column} < ? AND ${column} <> ?`, params: [range.from, range.to, query] }
    : { sql: `${column} LIKE ?${ESC} AND ${column} <> ?`, params: [`${likeEscape(query)}%`, query] };
  const notPrefix = range ? { sql: `NOT (${column} >= ? AND ${column} < ?)`, params: [range.from, range.to] } : { sql: `${column} NOT LIKE ?${ESC}`, params: [`${likeEscape(query)}%`] };
  const contains = db.dialect === 'postgres' ? `${column} LIKE ?${ESC}` : `instr(${column}, ?) > 0`;
  return { sql: `${contains} AND ${notPrefix.sql}`, params: [db.dialect === 'postgres' ? like(query) : query, ...notPrefix.params] };
}

/** A path match on the folder's path joined with the name: the file's whole path holds the query, its name does not. */
function pathCondition(db: SqlDatabase, query: string): Clause {
  const whole = db.dialect === 'postgres' ? "(f.search || '/' || e.nameKey) LIKE ?" + ESC : "instr(f.search || '/' || e.nameKey, ?) > 0";
  const name = db.dialect === 'postgres' ? `e.nameKey NOT LIKE ?${ESC}` : 'instr(e.nameKey, ?) = 0';
  const value = db.dialect === 'postgres' ? like(query) : query;
  return { sql: `${whole} AND ${name}`, params: [value, value] };
}

const ENTRY_COLUMNS = 'e.id, e.name, e.kind, e.size, e.modified, e.source, f.place, f.path AS folder';
const FOLDER_COLUMNS = "f.id, f.path, f.place, f.modified";

function entryHit(row: Row, projectId: string, tier: MatchTier): IndexHit {
  return { id: String(row.id), projectId, place: String(row.place), folder: String(row.folder), name: String(row.name),
    kind: row.kind === 'link' ? 'link' : 'file', ...(num(row.size) !== undefined ? { size: num(row.size)! } : {}), modified: Number(row.modified ?? 0),
    ...(text(row.source) ? { source: text(row.source)! } : {}), tier };
}
function folderHit(row: Row, projectId: string, tier: MatchTier): IndexHit {
  const path = String(row.path);
  return { id: String(row.id), projectId, place: String(row.place), folder: parentOf(path), name: nameOf(path), kind: 'folder', modified: Number(row.modified ?? 0), tier };
}

const newestFirst = (a: IndexHit, b: IndexHit) => b.modified - a.modified || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const beyond = (hit: Pick<IndexHit, 'modified' | 'id'>, cursor: SearchCursor | undefined) =>
  !cursor || hit.modified < cursor.modified || (hit.modified === cursor.modified && hit.id < cursor.id);

/**
 * One project's matches of `query` (a normalQuery), best first: the exact
 * name, a name starting with it, a name holding it, a path holding it, then
 * (with `contents`) files whose text holds its words; within each, the most
 * recently modified first. Each tier reads its candidates by index (at most
 * {@link CANDIDATES_MAX}) and sorts them; a tier with more (a common word in
 * a 1.6M-file dataset) walks the project newest first instead and stops at
 * the page — the dense case is the one where that walk is short.
 */
export async function searchIndex(db: SqlDatabase, input: { projectId: string; organizationId: string; areas: readonly SearchArea[]; query: string;
  limit: number; after?: SearchCursor; contents?: boolean; contentAreas?: readonly SearchArea[]; shared?: SharedTrigrams }): Promise<SearchPage> {
  const limit = Math.max(1, Math.min(200, Math.floor(input.limit)));
  const query = input.query;
  if (!query || !input.areas.length) return { hits: [] };
  const tiers = MATCH_TIERS.filter((tier) => tier !== 'content' || (input.contents && contentWords(query).length));
  const start = input.after ? Math.max(0, tiers.indexOf(input.after.tier)) : 0;
  const hits: IndexHit[] = [];
  let partial = false;
  for (let index = start; index < tiers.length && hits.length < limit; index++) {
    const tier = tiers[index]!;
    // A name never holds '/': such a query is a path.
    if (query.includes('/') && tier !== 'path' && tier !== 'content') continue;
    const after = input.after && input.after.tier === tier ? input.after : undefined;
    const want = limit - hits.length;
    const page = tier === 'content'
      ? await contentTier(db, { ...input, areas: input.contentAreas ?? input.areas }, want + 1, after)
      : await nameTier(db, input, tier, want + 1, after);
    if (page.partial) partial = true;
    if (page.hits.length > want) {
      hits.push(...page.hits.slice(0, want));
      const last = hits.at(-1)!;
      return { hits, next: { tier, modified: last.modified, id: last.id }, ...(partial ? { partial: true as const } : {}) };
    }
    hits.push(...page.hits);
    if (page.more) { const last = page.hits.at(-1) ?? after; return { hits, ...(last ? { next: { tier, modified: last.modified, id: last.id } } : {}), partial: true }; }
  }
  // Full at a tier's very end: the next page starts after its last row (and may find the next tiers).
  const last = hits.at(-1);
  return { hits, ...(hits.length >= limit && last ? { next: { tier: last.tier, modified: last.modified, id: last.id } } : {}), ...(partial ? { partial: true as const } : {}) };
}

interface TierPage { hits: IndexHit[]; partial?: boolean; more?: boolean }

async function nameTier(db: SqlDatabase, input: { projectId: string; areas: readonly SearchArea[]; query: string; shared?: SharedTrigrams }, tier: Exclude<MatchTier, 'content'>, want: number,
  after: SearchCursor | undefined): Promise<TierPage> {
  const { projectId, areas, query } = input;
  const head = query.lastIndexOf('/') > 0 ? query.slice(0, query.lastIndexOf('/')) : query;
  const indexed = tier === 'exact' || tier === 'prefix' || (trigramsOn(db) && [...(tier === 'path' ? head : query)].length >= 3);
  // Entries: the condition, the areas, and the cursor.
  const condition = tier === 'path' ? pathCondition(db, query) : tierCondition(db, query, tier, 'e.nameKey')!;
  const entryAreas = areaClause(areas, 'f', true);
  const cursorSql = after ? ' AND (e.modified < ? OR (e.modified = ? AND e.id < ?))' : '';
  const cursorParams = after ? [after.modified, after.modified, after.id] : [];
  const keep = (hit: IndexHit) => insideAreas(areas, hit.place, hit.folder, hit.kind === 'folder' ? undefined : hit.name) && beyond(hit, after);
  // Folders by their own name (never by path: every subfolder of a match would be one).
  const folderHits = async (): Promise<IndexHit[]> => {
    if (tier === 'path') return [];
    const folderCondition = tierCondition(db, query, tier, 'f.nameKey')!;
    const folderAreas = areaClause(areas, 'f', false);
    const rows = await db.prepare(`SELECT ${FOLDER_COLUMNS} FROM file_index_folders f WHERE f.projectId = ? AND f.path <> '' AND ${folderCondition.sql} AND ${folderAreas.sql}
      LIMIT ${CANDIDATES_MAX}`).all(projectId, ...folderCondition.params, ...folderAreas.params) as Row[];
    return rows.map((row) => folderHit(row, projectId, tier)).filter(keep);
  };
  const folders = await folderHits();
  const sorted = (rows: IndexHit[]) => rows.filter(keep).sort(newestFirst);
  if (indexed) {
    const candidates = await entryCandidates(db, projectId, tier === 'path' ? head : query, tier, condition, entryAreas, cursorSql, cursorParams, input.shared);
    if (candidates.length <= CANDIDATES_MAX) return { hits: sorted([...folders, ...candidates.map((row) => entryHit(row, projectId, tier))]).slice(0, want) };
  }
  // Too many to sort (or no index for so short a query): the project's files newest first, a window at a time.
  const walked = await walkNewest(db, projectId, { sql: `${condition.sql} AND ${entryAreas.sql}`, params: [...condition.params, ...entryAreas.params] }, want, after);
  const merged = sorted([...folders, ...walked.rows.map((row) => entryHit(row, projectId, tier))]);
  return { hits: merged.slice(0, want), partial: indexed || walked.stopped, ...(walked.stopped && merged.length < want ? { more: true } : {}) };
}

/** A tier's entries read by index, unordered, at most one more than are sorted. */
async function entryCandidates(db: SqlDatabase, projectId: string, indexedText: string, tier: Exclude<MatchTier, 'content'>, condition: Clause, areas: Clause,
  cursorSql: string, cursorParams: unknown[], shared?: SharedTrigrams): Promise<Row[]> {
  const query = await candidateQuery(db, projectId, indexedText, tier, { sql: `${condition.sql} AND ${areas.sql}${cursorSql}`, params: [...condition.params, ...areas.params, ...cursorParams] }, shared);
  return await db.prepare(query.sql).all(...query.params) as Row[];
}

async function candidateQuery(db: SqlDatabase, projectId: string, indexedText: string, tier: Exclude<MatchTier, 'content'>, clause: Clause,
  shared?: SharedTrigrams): Promise<Clause> {
  const base = `SELECT ${ENTRY_COLUMNS} FROM file_index_entries e JOIN file_index_folders f ON f.id = e.folderId WHERE e.projectId = ? AND f.projectId = ?`;
  const limit = ` LIMIT ${CANDIDATES_MAX + 1}`;
  const byProject = db.dialect === 'sqlite' && (tier === 'substring' || tier === 'path') && shared
    ? await shared.rows(tier === 'path' ? 'file_index_folders' : 'file_index_entries', indexedText) : undefined;
  if (byProject) {
    // The organization's one read of FTS5's index, this project's rows of it.
    const rids = JSON.stringify(byProject.get(projectId) ?? []);
    return { sql: `${base} AND ${tier === 'path' ? 'f' : 'e'}.rid IN (SELECT value FROM json_each(?)) AND ${clause.sql}${limit}`,
      params: [projectId, projectId, rids, ...clause.params] };
  }
  if (db.dialect === 'sqlite' && (tier === 'substring' || tier === 'path') && await manyEntries(db, projectId)) {
    // FTS5's trigram index finds the rows holding the query; the condition then says which tier each is.
    const phrase = `"${indexedText.replace(/"/g, '""')}"`;
    const sql = tier === 'path'
      ? `${base} AND f.rid IN (SELECT rowid FROM file_index_folders_fts WHERE file_index_folders_fts MATCH ?)`
      : `${base} AND e.rid IN (SELECT rowid FROM file_index_entries_fts WHERE file_index_entries_fts MATCH ?)`;
    return { sql: `${sql} AND ${clause.sql}${limit}`, params: [projectId, projectId, phrase, ...clause.params] };
  }
  if (tier === 'path' && db.dialect === 'postgres') {
    // The folders whose path holds the query's folder part, by their trigram index; then their files.
    return { sql: `${base} AND f.search LIKE ?${ESC} AND ${clause.sql}${limit}`, params: [projectId, projectId, like(indexedText), ...clause.params] };
  }
  return { sql: `${base} AND ${clause.sql}${limit}`, params: [projectId, projectId, ...clause.params] };
}

/** Rows of FTS5's index one search of many projects reads once (see {@link sharedTrigrams}). */
export const SHARED_TRIGRAM_MAX = 50_000;

/** One search's memo of FTS5's trigram index, read once for every project it asks about. */
export interface SharedTrigrams {
  /** The rows (`rid`) holding `text`, by project; undefined past {@link SHARED_TRIGRAM_MAX} (each project then reads its own). */
  rows(table: 'file_index_entries' | 'file_index_folders', text: string): Promise<Map<string, number[]> | undefined>;
}

/**
 * For a search of many projects (an organization's) on SQLite: FTS5's index
 * holds every project, so it is read once, its rows grouped by project,
 * rather than once per project or each project's names read through (50
 * projects of 20,000 files took 3.4 s, benchmarks/results/files-search-*.json);
 * a project it found nothing in costs nothing more. PostgreSQL's trigram
 * index is per project already: none there.
 */
export function sharedTrigrams(db: SqlDatabase): SharedTrigrams | undefined {
  if (db.dialect !== 'sqlite') return undefined;
  const read = new Map<string, Promise<Map<string, number[]> | undefined>>();
  return {
    rows(table, text) {
      const key = `${table}\u0000${text}`;
      if (!read.has(key)) read.set(key, (async () => {
        if ([...text].length < 3) return undefined;
        const rows = await db.prepare(`SELECT t.rid, t.projectId FROM ${table}_fts JOIN ${table} t ON t.rid = ${table}_fts.rowid
          WHERE ${table}_fts MATCH ? LIMIT ${SHARED_TRIGRAM_MAX + 1}`).all(`"${text.replace(/"/g, '""')}"`) as Row[];
        if (rows.length > SHARED_TRIGRAM_MAX) return undefined;
        const byProject = new Map<string, number[]>();
        for (const row of rows) {
          const id = String(row.projectId);
          if (!byProject.has(id)) byProject.set(id, []);
          byProject.get(id)!.push(Number(row.rid));
        }
        return byProject;
      })());
      return read.get(key)!;
    },
  };
}

/** Whether a project holds more files than SQLite reads through by name (an index-only count, stopped there). */
async function manyEntries(db: SqlDatabase, projectId: string): Promise<boolean> {
  return !!await db.prepare(`SELECT 1 FROM file_index_entries WHERE projectId = ? LIMIT 1 OFFSET ${SCAN_MAX}`).get(projectId);
}

/**
 * The project's files newest first (index (projectId, modified, id)), a
 * window of {@link WINDOW} at a time, keeping those meeting `clause`, until
 * `want` are found or {@link WALK_MAX} were read.
 */
async function walkNewest(db: SqlDatabase, projectId: string, clause: Clause, want: number, after: SearchCursor | undefined): Promise<{ rows: Row[]; stopped: boolean }> {
  const out: Row[] = [];
  let edge: { modified: number; id: string } | undefined = after ? { modified: after.modified, id: after.id } : undefined;
  for (let read = 0; read < WALK_MAX; read += WINDOW) {
    const below = (alias: string) => edge ? ` AND (${alias}modified < ? OR (${alias}modified = ? AND ${alias}id < ?))` : '';
    const belowParams = edge ? [edge.modified, edge.modified, edge.id] : [];
    // The window's last row (an index-only read), then the rows of the window that match.
    const bound = await db.prepare(`SELECT modified, id FROM file_index_entries WHERE projectId = ?${below('')} ORDER BY modified DESC, id DESC LIMIT 1 OFFSET ${WINDOW - 1}`)
      .get(projectId, ...belowParams) as { modified: number; id: string } | undefined;
    const floor = bound ? ' AND (e.modified > ? OR (e.modified = ? AND e.id >= ?))' : '';
    const floorParams = bound ? [Number(bound.modified), Number(bound.modified), String(bound.id)] : [];
    const rows = await db.prepare(walkQuery(db, `${below('e.')}${floor}`, clause))
      .all(projectId, ...belowParams, ...floorParams, ...clause.params, want - out.length) as Row[];
    out.push(...rows);
    if (out.length >= want || !bound) return { rows: out, stopped: false };
    // The next window starts below this one's last row.
    edge = { modified: Number(bound.modified), id: String(bound.id) };
  }
  return { rows: out, stopped: true };
}

/**
 * One window's matching rows, newest first. SQLite is told the recency index:
 * left to itself it reads a common prefix's names (1.5M) and sorts them.
 */
function walkQuery(db: SqlDatabase, window: string, clause: Clause): string {
  const recency = db.dialect === 'sqlite' ? ' INDEXED BY idx_file_index_entries_recent' : '';
  return `SELECT ${ENTRY_COLUMNS} FROM file_index_entries e${recency} JOIN file_index_folders f ON f.id = e.folderId
      WHERE e.projectId = ?${window} AND ${clause.sql} ORDER BY e.modified DESC, e.id DESC LIMIT ?`;
}

/** Files whose text holds the query's words (the last one as a prefix: it may still be being typed), not already found by name or path. */
async function contentTier(db: SqlDatabase, input: { projectId: string; organizationId: string; areas: readonly SearchArea[]; query: string }, want: number,
  after: SearchCursor | undefined): Promise<TierPage> {
  const words = contentWords(input.query);
  if (!words.length) return { hits: [] };
  const scope = organizationToken(input.organizationId);
  let sources: string[];
  if (db.dialect === 'postgres') {
    const tsquery = words.map((word, i) => `'${word.replace(/'/g, "''")}'${i === words.length - 1 ? ':*' : ''}`).join(' & ');
    sources = (await db.prepare(`SELECT DISTINCT source FROM file_texts WHERE search @@ (to_tsquery('simple', ?) && to_tsquery('simple', ?)) LIMIT ${CANDIDATES_MAX + 1}`)
      .all(tsquery, scope) as Array<{ source: string }>).map((row) => row.source);
  } else {
    const match = `scope : "${scope}" AND text : (${words.map((word, i) => `"${word.replace(/"/g, '""')}"${i === words.length - 1 ? '*' : ''}`).join(' AND ')})`;
    sources = (await db.prepare(`SELECT DISTINCT t.source FROM file_texts_fts JOIN file_texts t ON t.rid = file_texts_fts.rowid WHERE file_texts_fts MATCH ? LIMIT ${CANDIDATES_MAX + 1}`)
      .all(match) as Array<{ source: string }>).map((row) => row.source);
  }
  if (!sources.length) return { hits: [] };
  const partial = sources.length > CANDIDATES_MAX;
  sources = sources.slice(0, CANDIDATES_MAX);
  const areas = areaClause(input.areas, 'f', true);
  const notByName = db.dialect === 'postgres'
    ? `e.nameKey NOT LIKE ?${ESC} AND (f.search || '/' || e.nameKey) NOT LIKE ?${ESC}`
    : "instr(e.nameKey, ?) = 0 AND instr(f.search || '/' || e.nameKey, ?) = 0";
  const value = db.dialect === 'postgres' ? like(input.query) : input.query;
  const rows: Row[] = [];
  for (let at = 0; at < sources.length; at += CHUNK) {
    const some = sources.slice(at, at + CHUNK);
    rows.push(...await db.prepare(`SELECT ${ENTRY_COLUMNS} FROM file_index_entries e JOIN file_index_folders f ON f.id = e.folderId
      WHERE e.projectId = ? AND e.source IN (${some.map(() => '?').join(', ')}) AND ${notByName} AND ${areas.sql} LIMIT ${CANDIDATES_MAX + 1}`)
      .all(input.projectId, ...some, value, value, ...areas.params) as Row[]);
  }
  const hits = rows.map((row) => entryHit(row, input.projectId, 'content'))
    .filter((hit) => insideAreas(input.areas, hit.place, hit.folder, hit.name) && beyond(hit, after)).sort(newestFirst).slice(0, want);
  await addSnippets(db, input.organizationId, words, hits);
  return { hits, ...(partial ? { partial: true } : {}) };
}

/**
 * Each content hit's snippet: the words around the first place its rarest
 * (longest) query word occurs, read by the database for the page's rows
 * only, the matches marked here — the same on both databases.
 */
async function addSnippets(db: SqlDatabase, organizationId: string, words: readonly string[], hits: IndexHit[]): Promise<void> {
  const sources = [...new Set(hits.map((hit) => hit.source).filter((source): source is string => !!source))];
  if (!sources.length) return;
  const anchor = [...words].sort((a, b) => b.length - a.length)[0]!;
  const position = db.dialect === 'postgres' ? 'strpos(lower(text), ?)' : 'instr(lower(text), ?)';
  const start = db.dialect === 'postgres' ? `greatest(1, ${position} - 60)` : `max(1, ${position} - 60)`;
  const rows = await db.prepare(`SELECT source, extractor, substr(text, ${start}, 220) AS around, ${position} > 61 AS cut, ${position} > 0 AS holds FROM file_texts
    WHERE organizationId = ? AND source IN (${sources.map(() => '?').join(', ')})`).all(anchor, anchor, anchor, organizationId, ...sources) as Row[];
  // A source may have texts of several extractors (a PDF's text layer and OCR of its scanned pages): the one holding the word.
  const truthy = (value: unknown) => Boolean(Number(value ?? 0) || value === true);
  rows.sort((a, b) => Number(truthy(b.holds)) - Number(truthy(a.holds)));
  const snippets = new Map<string, { snippet: string; extractor: string }>();
  for (const row of rows) if (!snippets.has(String(row.source)))
    snippets.set(String(row.source), { snippet: markWords(String(row.around ?? ''), words, truthy(row.cut)), extractor: String(row.extractor) });
  for (const hit of hits) {
    const found = hit.source ? snippets.get(hit.source) : undefined;
    if (found) { hit.snippet = found.snippet; hit.extractor = found.extractor; }
  }
}

/** A window of text with each query word marked (the last as a prefix), cut at word edges, "…" where it was cut. */
export function markWords(around: string, words: readonly string[], cutStart: boolean): string {
  let text = around.replace(/\s+/g, ' ');
  if (cutStart) text = `…${text.replace(/^\S*\s/, '')}`;
  if (around.length >= 220) text = `${text.replace(/\s\S*$/, '')}…`;
  const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(${escaped.join('|')})`, 'giu');
  return text.replace(pattern, `${SNIPPET_OPEN}$1${SNIPPET_CLOSE}`);
}

/** How the database reads a substring tier's candidates, or a prefix tier's newest-first walk (the queries search runs), for tests and the benchmark. */
export async function explainSearch(db: SqlDatabase, projectId: string, query: string, how: 'candidates' | 'walk', shared?: SharedTrigrams): Promise<string> {
  const explained = how === 'walk'
    ? (() => { const condition = tierCondition(db, query, 'prefix', 'e.nameKey')!; return { sql: walkQuery(db, '', condition), params: [projectId, ...condition.params, 30] }; })()
    : await candidateQuery(db, projectId, query, 'substring', tierCondition(db, query, 'substring', 'e.nameKey')!, shared);
  const rows = await db.prepare(`${db.dialect === 'postgres' ? 'EXPLAIN' : 'EXPLAIN QUERY PLAN'} ${explained.sql}`).all(...explained.params) as Row[];
  return rows.map((row) => String(row.detail ?? Object.values(row)[0])).join('\n');
}
