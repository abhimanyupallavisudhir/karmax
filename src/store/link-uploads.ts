import type { SqlDatabase } from './sql.js';

/**
 * Uploads made through upload-only links (wiki features/project-files §
 * Sharing; planned/files-drive C3b): one row per file a link let in, by
 * whichever path it came (one request or resumable), kept a day.
 *
 * - The rate limits read it: how many files and declared bytes a link (`link`,
 *   the link's actor `link:<hash>`) and an address (`client`, a salted hash
 *   of it: the address itself is never stored) started since a moment, by
 *   index (`(link, createdAt)`, `(client, createdAt)`), never a scan.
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

/** How long a row is kept: the longest window a limit counts over. */
export const LINK_UPLOAD_KEEP_MS = 24 * 3_600_000;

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

/** A one-request upload's size once it arrived (its row was made with what it declared). */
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

/** Files and declared bytes started by a link or an address since `since`. */
export async function linkUploadUsage(db: SqlDatabase, key: LinkUploadKey, since: number): Promise<{ files: number; bytes: number }> {
  const [column, value] = 'link' in key ? ['link', key.link] : ['client', key.client];
  const row = await db.prepare(`SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM file_link_uploads WHERE ${column} = ? AND createdAt >= ?`)
    .get(value, since) as Row | undefined;
  return { files: Number(row?.files ?? 0), bytes: Number(row?.bytes ?? 0) };
}

/**
 * When a link or an address is under its limits again: the moment enough of
 * what it started in the window ending `now` leaves it (each row leaves
 * `windowMs` after it was made), oldest first. Read only when refused: about
 * `limits.files` rows are in a window at most (no more are let in).
 */
export async function linkUploadsFreeAt(db: SqlDatabase, key: LinkUploadKey, now: number, windowMs: number, limits: { files: number; bytes: number })
  : Promise<number> {
  const [column, value] = 'link' in key ? ['link', key.link] : ['client', key.client];
  const rows = await db.prepare(`SELECT size, createdAt FROM file_link_uploads WHERE ${column} = ? AND createdAt >= ? ORDER BY createdAt LIMIT 50000`)
    .all(value, now - windowMs) as Row[];
  let files = rows.length, bytes = rows.reduce((sum, row) => sum + Number(row.size), 0), free = now;
  for (const row of rows) {
    if (files < limits.files && bytes < limits.bytes) break;
    files--; bytes -= Number(row.size);
    free = Number(row.createdAt) + windowMs;
  }
  return free;
}

/** A project's records go with it. */
export async function deleteProjectLinkUploads(db: SqlDatabase, projectId: string): Promise<void> {
  await db.prepare('DELETE FROM file_link_uploads WHERE projectId = ?').run(projectId);
}
