import type { SqlDatabase } from './sql.js';

/**
 * Uploads made through upload-only links (wiki features/project-files §
 * Sharing; planned/files-drive C3b): one row per file a link let in, by
 * whichever path it came (one request or resumable), kept a day.
 *
 * - The rate limits read it: how many files and bytes a link (`link`, the
 *   link's actor `link:<hash>`) and an address (`client`, a salted hash of it:
 *   the address itself is never stored) started since a moment, by index
 *   (`(link, createdAt)`, `(client, createdAt)`), never a scan. A file's bytes
 *   are what arrived: a resumable upload holds what it declared (`size`) only
 *   while it goes on (its `resumable_uploads` row, same id, read by the link's
 *   actor as principal or by the address's rows); a one-request upload's row
 *   has what it received (staged, or read before it was cut off).
 * - A resumable upload saved through the link records the name it got
 *   (`savedAs`), so an answer lost on the way is given again rather than the
 *   file saved twice; `saving` is the name a save is trying, so one cut off
 *   between its version and this record is found there, not saved again.
 *
 * Rows go a day after they were made (`trimLinkUploads`, at every insert), with
 * the project, and with nothing else: the table holds no file content or name
 * a guest did not send. Down: {@link LINK_UPLOAD_DOWN}.
 */

export const LINK_UPLOAD_TABLES = `
  CREATE TABLE IF NOT EXISTS file_link_uploads (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, link TEXT NOT NULL, client TEXT NOT NULL,
    size INTEGER NOT NULL, createdAt INTEGER NOT NULL, saving TEXT, savedAs TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_file_link_uploads_link ON file_link_uploads(link, createdAt);
  CREATE INDEX IF NOT EXISTS idx_file_link_uploads_client ON file_link_uploads(client, createdAt);
  CREATE INDEX IF NOT EXISTS idx_file_link_uploads_created ON file_link_uploads(createdAt);
  CREATE INDEX IF NOT EXISTS idx_file_link_uploads_project ON file_link_uploads(projectId);
`;

/** The migration's way back: the table and its indexes dropped (only a day of rate-limit records is lost). */
export const LINK_UPLOAD_DOWN = `
  DROP INDEX IF EXISTS idx_file_link_uploads_link;
  DROP INDEX IF EXISTS idx_file_link_uploads_client;
  DROP INDEX IF EXISTS idx_file_link_uploads_created;
  DROP INDEX IF EXISTS idx_file_link_uploads_project;
  DROP TABLE IF EXISTS file_link_uploads;
`;

/** How long a row is kept: the longest window a limit counts over (no longer than an upload lives
 * unfinished, UPLOAD_TTL_MS: one that expired was made before every window, so it never counts). */
export const LINK_UPLOAD_KEEP_MS = 24 * 3_600_000;

/** How long an upload's declared bytes stay counted after it was made or last received a part;
 * then only what arrived counts (a declared size alone can't hold a link). */
export const LINK_UPLOAD_RESERVE_MS = 10 * 60_000;

export interface LinkUploadRow { id: string; projectId: string; link: string; client: string; size: number; createdAt: number; saving?: string; savedAs?: string }

type Row = Record<string, unknown>;
const fromRow = (row: Row): LinkUploadRow => ({ id: String(row.id), projectId: String(row.projectId), link: String(row.link), client: String(row.client),
  size: Number(row.size), createdAt: Number(row.createdAt), ...(row.saving != null ? { saving: String(row.saving) } : {}),
  ...(row.savedAs != null ? { savedAs: String(row.savedAs) } : {}) });

/** Rows older than `before` go (the limits never count them). */
export async function trimLinkUploads(db: SqlDatabase, before: number): Promise<void> {
  await db.prepare('DELETE FROM file_link_uploads WHERE createdAt < ?').run(before);
}

export async function insertLinkUpload(db: SqlDatabase, row: Omit<LinkUploadRow, 'saving' | 'savedAs'>): Promise<void> {
  await trimLinkUploads(db, row.createdAt - LINK_UPLOAD_KEEP_MS);
  await db.prepare('INSERT INTO file_link_uploads (id, projectId, link, client, size, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
    .run(row.id, row.projectId, row.link, row.client, row.size, row.createdAt);
}

export async function getLinkUpload(db: SqlDatabase, id: string): Promise<LinkUploadRow | undefined> {
  const row = await db.prepare('SELECT * FROM file_link_uploads WHERE id = ?').get(id) as Row | undefined;
  return row ? fromRow(row) : undefined;
}

/** What arrived, once it is all that counts: a one-request upload's once staged (or read before it failed), a given-up one's
 * (its row was made with what it declared). */
export async function setLinkUploadSize(db: SqlDatabase, id: string, size: number): Promise<void> {
  await db.prepare('UPDATE file_link_uploads SET size = ? WHERE id = ?').run(size, id);
}

/** The name a save is about to try. */
export async function setLinkUploadSaving(db: SqlDatabase, id: string, name: string): Promise<void> {
  await db.prepare('UPDATE file_link_uploads SET saving = ? WHERE id = ?').run(name, id);
}

/** The name it was saved under. */
export async function recordLinkUploadSaved(db: SqlDatabase, id: string, name: string): Promise<void> {
  await db.prepare('UPDATE file_link_uploads SET savedAs = ?, saving = NULL WHERE id = ?').run(name, id);
}

export type LinkUploadKey = { link: string } | { client: string };

/**
 * A key's open resumable uploads made since a moment (parameters: the key, since). A link's are read by `principal` (the link's actor: at most
 * RESUMABLE_LIMITS.open of them), an address's by its rows (as many as its
 * files limit lets in), so neither depends on how many uploads are open elsewhere.
 */
const OPEN = (column: 'link' | 'client') => column === 'link'
  ? 'resumable_uploads u JOIN file_link_uploads l ON l.id = u.id WHERE u.principal = ? AND l.createdAt >= ?'
  : 'file_link_uploads l JOIN resumable_uploads u ON u.id = l.id WHERE l.client = ? AND l.createdAt >= ?';
/** Holding what it declared: a part arriving, or one did lately (or it was just made). */
const HOLDS = '(COALESCE(u.busyUntil, 0) > ? OR u.updatedAt > ?)';

/**
 * The usage read (parameters: the key, since, now, now − LINK_UPLOAD_RESERVE_MS, the key, since): each row's
 * size — what was declared, what a one-request upload received, what a given-up one received
 * — less what open uploads that stopped declared and never sent. benchmarks/link-uploads.ts prints its plan.
 */
export const linkUploadUsageSql = (column: 'link' | 'client') => `SELECT COUNT(*) AS files,
    COALESCE(SUM(size), 0) - COALESCE((SELECT SUM(u.size - u.received) FROM ${OPEN(column)} AND NOT ${HOLDS}), 0) AS bytes
  FROM file_link_uploads WHERE ${column} = ? AND createdAt >= ?`;

/** Files started by a link or an address since `since`, and their bytes as counted at `now`: what arrived, or what
 * an upload declared while it goes on (LINK_UPLOAD_RESERVE_MS since its last part), never what one only declared. */
export async function linkUploadUsage(db: SqlDatabase, key: LinkUploadKey, since: number, now: number): Promise<{ files: number; bytes: number }> {
  const [column, value] = 'link' in key ? ['link', key.link] as const : ['client', key.client] as const;
  const row = await db.prepare(linkUploadUsageSql(column)).get(value, since, now, now - LINK_UPLOAD_RESERVE_MS, value, since) as Row | undefined;
  return { files: Number(row?.files ?? 0), bytes: Number(row?.bytes ?? 0) };
}

/** The open uploads {@link linkUploadsFreeAt} reads (parameters: now, now − LINK_UPLOAD_RESERVE_MS, the key, since). */
export const linkOpenUploadsSql = (column: 'link' | 'client') =>
  `SELECT u.id, u.received, u.updatedAt, u.busyUntil, CASE WHEN ${HOLDS} THEN 1 ELSE 0 END AS holds FROM ${OPEN(column)}`;

/**
 * When a link or an address is under its limits again, at the earliest: each
 * row leaves `windowMs` after it was made, and an upload holding what it
 * declared counts only what arrived from when it could stop
 * (LINK_UPLOAD_RESERVE_MS after its last part; a part arriving, its lease's
 * end) — it may go on, and the answer then is a later time. Read only when
 * refused: about `limits.files` rows are in a window at most (no more are let in).
 */
export async function linkUploadsFreeAt(db: SqlDatabase, key: LinkUploadKey, now: number, windowMs: number, limits: { files: number; bytes: number })
  : Promise<number> {
  const [column, value] = 'link' in key ? ['link', key.link] as const : ['client', key.client] as const;
  const rows = await db.prepare(`SELECT id, size, createdAt FROM file_link_uploads WHERE ${column} = ? AND createdAt >= ? ORDER BY createdAt LIMIT 50000`)
    .all(value, now - windowMs) as Row[];
  const open = new Map((await db.prepare(linkOpenUploadsSql(column)).all(now, now - LINK_UPLOAD_RESERVE_MS, value, now - windowMs) as Row[])
    .map((row) => [String(row.id), row]));
  // What leaves the count, and when: a reservation its unreceived part, a row's window all of it (and its file).
  const changes: Array<{ at: number; files: number; bytes: number }> = [];
  let files = rows.length, bytes = 0;
  for (const row of rows) {
    const upload = open.get(String(row.id)), size = Number(row.size), leaves = Number(row.createdAt) + windowMs;
    const arrived = upload ? Number(upload.received) : size;
    if (!upload || Number(upload.holds) !== 1) { bytes += arrived; changes.push({ at: leaves, files: 1, bytes: arrived }); continue; }
    bytes += size;
    const lapses = Math.max(Number(upload.updatedAt) + LINK_UPLOAD_RESERVE_MS, upload.busyUntil == null ? 0 : Number(upload.busyUntil));
    if (lapses < leaves) changes.push({ at: lapses, files: 0, bytes: size - arrived }, { at: leaves, files: 1, bytes: arrived });
    else changes.push({ at: leaves, files: 1, bytes: size });
  }
  changes.sort((a, b) => a.at - b.at);
  let free = now;
  for (const change of changes) {
    if (files < limits.files && bytes < limits.bytes) break;
    files -= change.files; bytes -= change.bytes;
    free = Math.max(now, change.at);
  }
  return free;
}

/** A project's records go with it. */
export async function deleteProjectLinkUploads(db: SqlDatabase, projectId: string): Promise<void> {
  await db.prepare('DELETE FROM file_link_uploads WHERE projectId = ?').run(projectId);
}
