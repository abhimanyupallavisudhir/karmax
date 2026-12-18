/**
 * What a person holding only shares may do where (wiki planned/files-drive D11;
 * features/project-files § Sharing). Pure: the grants come from the permission
 * engine (rule `file-share`), these say which Files paths they open.
 *
 * - Read: the shared file or folder and everything under it.
 * - Write (Can edit): everything *under* a shared folder — never the folder
 *   itself (it stays where its owner put it) — and the content of a shared
 *   file (not deleting, moving or renaming it).
 * - Data mounted inside a share is part of it only if the person who shared it
 *   could read the project's data (`data`).
 */

export interface ShareRoot {
  id: string;
  /** Its Files path, split: [] is the project's whole Files. */
  segments: string[];
  kind: 'file' | 'folder';
  access: 'read' | 'write';
  data: boolean;
  expiresAt?: number;
  /** What its sharer holds in the project now (absent: not judged). A Can edit share changes a place only while they could change it themselves: `merge-into:<branch>` / `project:settings:write`. */
  sharerHolds?: readonly string[];
}

const startsWith = (path: readonly string[], prefix: readonly string[]) => prefix.length <= path.length && prefix.every((part, i) => path[i] === part);

/** The shares that cover `segments` (it is one, or inside one). */
export function coveringRoots(roots: readonly ShareRoot[], segments: readonly string[]): ShareRoot[] {
  return roots.filter((root) => startsWith(segments, root.segments));
}

/** Whether `segments` is shared with the caller at all. */
export function shareReads(roots: readonly ShareRoot[], segments: readonly string[]): boolean {
  return coveringRoots(roots, segments).length > 0;
}

/** Whether data mounted at or under `segments` may be read through the caller's shares. */
export function shareReadsData(roots: readonly ShareRoot[], segments: readonly string[]): boolean {
  return coveringRoots(roots, segments).some((root) => root.data);
}

/**
 * Whether the caller may change what is at `segments`: `content` is a write
 * of a file's bytes (allowed on a shared file itself); anything else (create,
 * delete, move, rename) must be strictly inside a shared folder.
 */
export function shareWrites(roots: readonly ShareRoot[], segments: readonly string[], content = false): boolean {
  return coveringRoots(roots, segments).some((root) => root.access === 'write'
    && (root.kind === 'folder' ? segments.length > root.segments.length : content && segments.length === root.segments.length));
}

/** Whether a folder shown at `segments` may take new files and folders (Can edit on it or above it). */
export function shareWritesInside(roots: readonly ShareRoot[], segments: readonly string[]): boolean {
  return coveringRoots(roots, segments).some((root) => root.access === 'write' && root.kind === 'folder');
}

/** The answer to anything outside a share: the same as for a path that does not exist. */
export const OUTSIDE_SHARE = 'Nothing here';
