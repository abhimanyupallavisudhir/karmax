import type { SqlDatabase } from './sql.js';

/**
 * Resumable uploads into project data (wiki features/project-files §
 * Resumable uploads; planned/files-drive B1b). Two tables:
 *
 * - `resumable_uploads`: one row per upload in progress: where it goes (the data
 *   resource, its repository, the path), what it declared (`size`), what
 *   arrived (`received`), up to where that is cut into stored blobs (`cut`;
 *   the bytes after it are one blob, `tailBlob`), the snapshot that keeps
 *   those blobs from a prune (`anchor`), when it expires, and the lease of
 *   the part being received (`busyBy`, `busyUntil`).
 * - `resumable_upload_parts`: per part received, the blob ids it cut (64 hex
 *   characters each, concatenated) and the tree holding them in the anchor
 *   (`tree`), so a 10 GB upload's ~10,000 ids are written once each, never
 *   rewritten.
 *
 * Nothing here scans: reads go by id, by (principal, project), by
 * (repository, expiresAt), by (organizationId) or by expiresAt.
 */

export const FILE_UPLOAD_TABLES = `
  CREATE TABLE IF NOT EXISTS resumable_uploads (
    id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL, principal TEXT NOT NULL,
    attachmentId TEXT NOT NULL, repository TEXT NOT NULL, path TEXT NOT NULL, view TEXT NOT NULL, metadata TEXT NOT NULL,
    size INTEGER NOT NULL, received INTEGER NOT NULL, cut INTEGER NOT NULL, parts INTEGER NOT NULL, tailBlob TEXT, anchor TEXT,
    madeAttachment INTEGER NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
    busyBy TEXT, busyUntil INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_resumable_uploads_principal ON resumable_uploads(principal, projectId);
  CREATE INDEX IF NOT EXISTS idx_resumable_uploads_repository ON resumable_uploads(repository, expiresAt);
  CREATE INDEX IF NOT EXISTS idx_resumable_uploads_organization ON resumable_uploads(organizationId);
  CREATE INDEX IF NOT EXISTS idx_resumable_uploads_expires ON resumable_uploads(expiresAt);
  CREATE INDEX IF NOT EXISTS idx_resumable_uploads_attachment ON resumable_uploads(attachmentId);
  CREATE TABLE IF NOT EXISTS resumable_upload_parts (
    uploadId TEXT NOT NULL, seq INTEGER NOT NULL, content TEXT NOT NULL, tree TEXT,
    PRIMARY KEY (uploadId, seq)
  );
`;

/** The migration's way back: everything {@link FILE_UPLOAD_TABLES} made, dropped (only uploads in progress are lost). */
export const FILE_UPLOAD_DOWN = `
  DROP INDEX IF EXISTS idx_resumable_uploads_principal;
  DROP INDEX IF EXISTS idx_resumable_uploads_repository;
  DROP INDEX IF EXISTS idx_resumable_uploads_organization;
  DROP INDEX IF EXISTS idx_resumable_uploads_expires;
  DROP INDEX IF EXISTS idx_resumable_uploads_attachment;
  DROP TABLE IF EXISTS resumable_uploads;
  DROP TABLE IF EXISTS resumable_upload_parts;
`;

export interface FileUploadRow {
  id: string;
  organizationId: string;
  projectId: string;
  principal: string;
  attachmentId: string;
  repository: string;
  /** Where in the project's Files it goes, and in which view (JSON). */
  path: string;
  view: string;
  /** tus `Upload-Metadata`, decoded (JSON). */
  metadata: Record<string, string>;
  size: number;
  received: number;
  cut: number;
  parts: number;
  tailBlob?: string;
  /** The snapshot naming every blob it stored so far (ResticResources.storeUploadPart): a prune keeps them. */
  anchor?: string;
  /** This upload made its data resource (a large file kept as data in a repository's folder). */
  madeAttachment: boolean;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  busyBy?: string;
  busyUntil?: number;
}

type Row = Record<string, unknown>;

function uploadFromRow(row: Row): FileUploadRow {
  let metadata: Record<string, string> = {};
  try { metadata = JSON.parse(String(row.metadata ?? '{}')); } catch { /* unreadable: none */ }
  return {
    id: String(row.id), organizationId: String(row.organizationId), projectId: String(row.projectId), principal: String(row.principal),
    attachmentId: String(row.attachmentId), repository: String(row.repository), path: String(row.path), view: String(row.view), metadata,
    size: Number(row.size), received: Number(row.received), cut: Number(row.cut), parts: Number(row.parts),
    ...(row.tailBlob ? { tailBlob: String(row.tailBlob) } : {}), ...(row.anchor ? { anchor: String(row.anchor) } : {}), madeAttachment: Number(row.madeAttachment) === 1,
    createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt), expiresAt: Number(row.expiresAt),
    ...(row.busyBy ? { busyBy: String(row.busyBy) } : {}), ...(row.busyUntil != null ? { busyUntil: Number(row.busyUntil) } : {}),
  };
}

export async function insertFileUpload(db: SqlDatabase, upload: Omit<FileUploadRow, 'received' | 'cut' | 'parts' | 'tailBlob' | 'anchor' | 'busyBy' | 'busyUntil'>): Promise<void> {
  await db.prepare(`INSERT INTO resumable_uploads (id, organizationId, projectId, principal, attachmentId, repository, path, view, metadata,
    size, received, cut, parts, tailBlob, madeAttachment, createdAt, updatedAt, expiresAt, busyBy, busyUntil)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, NULL, ?, ?, ?, ?, NULL, NULL)`).run(
    upload.id, upload.organizationId, upload.projectId, upload.principal, upload.attachmentId, upload.repository, upload.path, upload.view,
    JSON.stringify(upload.metadata), upload.size, upload.madeAttachment ? 1 : 0, upload.createdAt, upload.updatedAt, upload.expiresAt);
}

export async function getFileUpload(db: SqlDatabase, id: string): Promise<FileUploadRow | undefined> {
  const row = await db.prepare('SELECT * FROM resumable_uploads WHERE id = ?').get(id) as Row | undefined;
  return row ? uploadFromRow(row) : undefined;
}

/** A person's uploads into a project, oldest first (at most `limit`). */
export async function listFileUploads(db: SqlDatabase, principal: string, projectId: string, limit = 1_000): Promise<FileUploadRow[]> {
  return (await db.prepare('SELECT * FROM resumable_uploads WHERE principal = ? AND projectId = ? ORDER BY createdAt LIMIT ?')
    .all(principal, projectId, limit) as Row[]).map(uploadFromRow);
}

/** How many uploads a person has open, anywhere. */
export async function countOpenFileUploads(db: SqlDatabase, principal: string, now: number): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM resumable_uploads WHERE principal = ? AND expiresAt > ?').get(principal, now) as Row | undefined;
  return Number(row?.n ?? 0);
}

/** Who an upload-only link's uploads are made as (`link:<hash>`, src/gateway/link-uploads.ts `linkActor`): a guest, never a member. */
export const LINK_PRINCIPAL_PREFIX = 'link:';
export const linkPrincipal = (principal: string) => principal.startsWith(LINK_PRINCIPAL_PREFIX);

/**
 * Bytes an organization's members' open uploads declared and have not sent yet: spoken for in its quota.
 * A guest's (an upload link's) declaration speaks for nothing — only what arrives counts — so nothing a guest
 * declares can refuse a member's write. With `guestsBusy` (a guest's part about to arrive; not that upload's own),
 * also what other guests' uploads receiving a part now may still add: parts sent at once never overrun members' room.
 */
export async function outstandingUploadBytes(db: SqlDatabase, organizationId: string, now: number, guestsBusy?: { except: string }): Promise<number> {
  const members = `SELECT SUM(size - received) AS n FROM resumable_uploads WHERE organizationId = ? AND expiresAt > ?`;
  const row = (guestsBusy
    ? await db.prepare(`${members} AND (principal NOT LIKE '${LINK_PRINCIPAL_PREFIX}%' OR (busyUntil > ? AND id <> ?))`).get(organizationId, now, now, guestsBusy.except)
    : await db.prepare(`${members} AND principal NOT LIKE '${LINK_PRINCIPAL_PREFIX}%'`).get(organizationId, now)) as Row | undefined;
  return Number(row?.n ?? 0);
}

/** Whether other uploads go into a data resource. */
export async function attachmentHasUploads(db: SqlDatabase, attachmentId: string, except: string): Promise<boolean> {
  return Boolean(await db.prepare('SELECT 1 AS open FROM resumable_uploads WHERE attachmentId = ? AND id <> ? LIMIT 1').get(attachmentId, except));
}

export type Claim = { ok: true; upload: FileUploadRow } | { ok: false; why: 'missing' | 'expired' | 'busy' } | { ok: false; why: 'offset'; offset: number };

/** Take the lease to receive the part starting at `offset`: one part at a time, and only at the offset the server has. */
export async function claimFileUpload(db: SqlDatabase, id: string, principal: string, offset: number, by: string, until: number, now: number, expiresAt: number): Promise<Claim> {
  const result = await db.prepare(`UPDATE resumable_uploads SET busyBy = ?, busyUntil = ?, updatedAt = ?, expiresAt = ?
    WHERE id = ? AND principal = ? AND received = ? AND expiresAt > ? AND (busyUntil IS NULL OR busyUntil < ?)`)
    .run(by, until, now, expiresAt, id, principal, offset, now, now);
  const upload = await getFileUpload(db, id);
  if (!upload || upload.principal !== principal) return { ok: false, why: 'missing' };
  if (Number(result.changes ?? 0) === 1 && upload.busyBy === by) return { ok: true, upload };
  if (upload.expiresAt <= now) return { ok: false, why: 'expired' };
  if (upload.busyUntil !== undefined && upload.busyUntil >= now) return { ok: false, why: 'busy' };
  return { ok: false, why: 'offset', offset: upload.received };
}

/** Keep the lease while a part is still arriving. */
export async function renewFileUploadClaim(db: SqlDatabase, id: string, by: string, until: number): Promise<boolean> {
  return Number((await db.prepare('UPDATE resumable_uploads SET busyUntil = ? WHERE id = ? AND busyBy = ?').run(until, id, by)).changes ?? 0) === 1;
}

/** Let go of the lease, nothing recorded (nothing arrived, or the part failed). */
export async function releaseFileUploadClaim(db: SqlDatabase, id: string, by: string): Promise<void> {
  await db.prepare('UPDATE resumable_uploads SET busyBy = NULL, busyUntil = NULL WHERE id = ? AND busyBy = ?').run(id, by);
}

/** Record a part (its cut blobs and their tree, the new tail and anchor) and
 * let go of the lease, in one transaction. Returns the anchor it replaces
 * (for upkeep to forget), or false when the lease was lost meanwhile (nothing recorded). */
export async function recordFileUploadPart(db: SqlDatabase, part: { id: string; by: string; received: number; cut: number; tailBlob?: string;
  content: readonly string[]; tree?: string; anchor: string; now: number; expiresAt: number }): Promise<{ replaced?: string } | false> {
  return db.transaction(async () => {
    const upload = await db.prepare('SELECT parts, anchor FROM resumable_uploads WHERE id = ? AND busyBy = ?').get(part.id, part.by) as Row | undefined;
    if (!upload) return false;
    const seq = Number(upload.parts);
    const counted = part.content.length > 0;
    if (counted) await db.prepare('INSERT INTO resumable_upload_parts (uploadId, seq, content, tree) VALUES (?, ?, ?, ?)')
      .run(part.id, seq, part.content.join(''), part.tree ?? null);
    await db.prepare(`UPDATE resumable_uploads SET received = ?, cut = ?, tailBlob = ?, anchor = ?, parts = ?, updatedAt = ?, expiresAt = ?, busyBy = NULL, busyUntil = NULL
      WHERE id = ? AND busyBy = ?`).run(part.received, part.cut, part.tailBlob ?? null, part.anchor, counted ? seq + 1 : seq, part.now, part.expiresAt, part.id, part.by);
    return upload.anchor ? { replaced: String(upload.anchor) } : {};
  });
}

/** The trees of the upload's parts, in order (each part's blobs, as the anchor holds them). */
export async function fileUploadPartTrees(db: SqlDatabase, id: string): Promise<string[]> {
  return (await db.prepare('SELECT tree FROM resumable_upload_parts WHERE uploadId = ? ORDER BY seq').all(id) as Row[])
    .map((row) => String(row.tree ?? '')).filter(Boolean);
}

/** The anchors of a repository's uploads: snapshots no version names that upkeep must not forget. */
export async function uploadAnchors(db: SqlDatabase, repository: string): Promise<Set<string>> {
  return new Set((await db.prepare('SELECT anchor FROM resumable_uploads WHERE repository = ? AND anchor IS NOT NULL').all(repository) as Row[])
    .map((row) => String(row.anchor)));
}

/** Every blob id the upload's parts cut, in order. */
export async function fileUploadContent(db: SqlDatabase, id: string): Promise<string[]> {
  const rows = await db.prepare('SELECT content FROM resumable_upload_parts WHERE uploadId = ? ORDER BY seq').all(id) as Row[];
  const out: string[] = [];
  for (const row of rows) { const text = String(row.content); for (let at = 0; at < text.length; at += 64) out.push(text.slice(at, at + 64)); }
  return out;
}

/** Remove an upload unless a part is being received (`now`: a lease still running then keeps it). True when removed. */
export async function deleteFileUpload(db: SqlDatabase, id: string, now: number): Promise<boolean> {
  return db.transaction(async () => {
    const removed = Number((await db.prepare('DELETE FROM resumable_uploads WHERE id = ? AND (busyUntil IS NULL OR busyUntil < ?)').run(id, now)).changes ?? 0) === 1;
    if (removed) await db.prepare('DELETE FROM resumable_upload_parts WHERE uploadId = ?').run(id);
    return removed;
  });
}

/** Uploads past their expiry and not receiving (at most `limit`, oldest first). */
export async function expiredFileUploads(db: SqlDatabase, now: number, limit = 500): Promise<FileUploadRow[]> {
  return (await db.prepare('SELECT * FROM resumable_uploads WHERE expiresAt <= ? AND (busyUntil IS NULL OR busyUntil < ?) ORDER BY expiresAt LIMIT ?')
    .all(now, now, limit) as Row[]).map(uploadFromRow);
}

/** A project's uploads go with it. */
export async function deleteProjectFileUploads(db: SqlDatabase, projectId: string): Promise<void> {
  await db.prepare('DELETE FROM resumable_upload_parts WHERE uploadId IN (SELECT id FROM resumable_uploads WHERE projectId = ?)').run(projectId);
  await db.prepare('DELETE FROM resumable_uploads WHERE projectId = ?').run(projectId);
}
