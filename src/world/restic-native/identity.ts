import crypto from 'node:crypto';

/** What a file holds, as restic stores it: a digest of its content blobs'
 * ids (each the SHA-256 of a chunk). The same bytes give the same identity in
 * every snapshot, whatever their metadata (wiki features/offline-files).
 * Devices compare it: it must never change for the same content. */
export function contentIdentity(content: readonly string[]): string {
  return crypto.createHash('sha256').update(`restic-content\n${content.join('\n')}`).digest('hex').slice(0, 40);
}

/** A file node's content identity (an empty file's content is null). */
export function contentIdentityOf(node: { content?: readonly string[] | null }): string {
  return contentIdentity(Array.isArray(node.content) ? node.content : []);
}
