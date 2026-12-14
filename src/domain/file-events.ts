/**
 * `file.added` project events (wiki planned/files-drive Phase 3 "Automations";
 * features/project-files § Automations): "when a file lands in Invoices/, run
 * this task".
 *
 * Every version (or commit) whose activity-log rows add files records one
 * outbox row in its own transaction (src/store/file-events.ts); a drainer off
 * the hot path turns that version's additions into project events — only
 * those some armed trigger watches — which the ordinary dispatcher offers to
 * triggers (src/platform/file-events.ts). Here: what counts as an addition,
 * the event's key, subject and payload, and the trigger Automate… makes.
 *
 * Pure: no Node imports beyond hashing.
 */

import crypto from 'node:crypto';
import { compileGlob } from './project-events.js';
import type { EventTrigger } from './triggers.js';
import type { FileActivityKind, FileActivityOp } from './file-activity.js';
import type { ProjectFileRef } from './project-file-ref.js';

export const FILE_ADDED = 'file.added';
/** The source of every `file.added` event: the platform's, which no caller can emit as (`emit_event` names the caller). */
export const FILE_EVENT_SOURCE = 'files';

/** One log row, as far as additions go. */
export interface ActivityLike { path: string; op: FileActivityOp; kind?: FileActivityKind; fromPath?: string; size?: number; contentId?: string }

const parent = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * The rows of one version that put something new in a folder:
 * - an added file;
 * - a file or folder moved in from another folder (a rename in place is not new there);
 * - in a version folded into its folders (past the log's row limit), an added
 *   folder, standing for the files in it — otherwise an added folder's files
 *   have rows of their own, and the folder itself is not a file.
 * Never a change or a delete.
 */
export function fileAdditions<T extends ActivityLike>(rows: readonly T[], folded: boolean): T[] {
  return rows.filter((row) => {
    const kind = row.kind ?? 'file';
    if (kind === 'link') return false;
    if (row.op === 'add') return kind === 'file' || (folded && kind === 'folder');
    if (row.op === 'move') return row.fromPath !== undefined && parent(row.fromPath) !== parent(row.path);
    return false;
  });
}

const KEY_PATH_MAX = 300;

/**
 * Its key: place + version + path, so recording it again is a no-op. A path
 * too long for an index (PostgreSQL's B-tree caps a key at 2,704 bytes) is
 * kept by its first part and a hash of the whole.
 */
export function fileEventKey(place: string, version: string, path: string): string {
  const short = path.length <= KEY_PATH_MAX ? path
    : `${path.slice(0, 64)}…#${crypto.createHash('sha256').update(path).digest('hex').slice(0, 32)}`;
  return `${place}@${version}:${short}`;
}

/** Its subject: the folder it landed in (a Files path), so a run started by one hears the next file there. */
export function fileEventSubject(folder: string): string {
  return `files:${folder}`;
}

/** What a `file.added` event carries (and a trigger's `where` reads). */
export interface FileAddedPayload {
  projectId: string;
  /** A repository's name, or a data attachment id. */
  place: string;
  /** Inside the place. */
  placePath: string;
  /** Its Files path: what people see and Automate… filters. */
  path: string;
  name: string;
  /** The Files path of the folder it landed in. */
  folder: string;
  kind: 'file' | 'folder';
  /** The data revision id or Git commit that added it. */
  version: string;
  size?: number;
  /** Who added it: `user:<id>`, `task:<id>` or `link:<hash>` (an upload-only link). */
  who: string;
  via: string;
  /** A move: where it was (a Files path). */
  fromPath?: string;
  /** It stands for a folder of files added at once (a version too large to log file by file). */
  folded?: true;
  file: ProjectFileRef;
}

export function fileAddedPayload(input: { projectId: string; place: string; placePath: string; filesPath: string; fromFilesPath?: string;
  kind: FileActivityKind; version: string; size?: number; actor: string; via: string; folded: boolean }): FileAddedPayload {
  const kind = input.kind === 'folder' ? 'folder' : 'file';
  return {
    projectId: input.projectId, place: input.place, placePath: input.placePath, path: input.filesPath, name: basename(input.filesPath),
    folder: parent(input.filesPath), kind, version: input.version, ...(input.size !== undefined ? { size: input.size } : {}),
    who: input.actor, via: input.via, ...(input.fromFilesPath !== undefined ? { fromPath: input.fromFilesPath } : {}),
    ...(input.folded && kind === 'folder' ? { folded: true as const } : {}),
    file: { projectId: input.projectId, path: input.filesPath, place: input.place, version: input.version, kind },
  };
}

/** Does `path` (a Files path) match a pattern of a trigger's `glob`? */
export function globMatches(glob: string, path: string): boolean {
  return compileGlob(glob)?.test(path) ?? false;
}

/** A glob's characters that are not literal. */
const WILD = /[*?]/;

/**
 * The trigger Automate… makes for a folder (its Files path; '' = the
 * project's top level) and optional name pattern (`*.pdf`): every file that
 * lands anywhere inside it.
 */
export function fileAutomationTrigger(folder: string, pattern?: string): EventTrigger {
  const inside = folder ? `${folder}/**` : '**';
  const glob = pattern?.trim() ? `${inside}/${pattern.trim()}` : inside;
  return { kind: 'event', type: FILE_ADDED, source: FILE_EVENT_SOURCE, where: { path: { glob } } };
}

/**
 * Which folder a trigger watches, for the folder's mark in Files: the
 * literal folders its `path` glob starts with, and the rest as its pattern
 * (none for Automate…'s plain "everything inside"). Undefined for a trigger
 * that is not about files landing.
 */
export function fileWatchOf(trigger: EventTrigger): { folder: string; pattern?: string } | undefined {
  if (trigger.type !== FILE_ADDED) return undefined;
  const expected = trigger.where?.path;
  const glob = expected && typeof expected === 'object' && 'glob' in expected ? expected.glob : typeof expected === 'string' ? expected : undefined;
  if (glob === undefined) return { folder: '' };
  const segments = glob.split('/');
  const literal: string[] = [];
  for (const segment of segments.slice(0, -1)) {
    if (segment === '**' || WILD.test(segment)) break;
    literal.push(segment);
  }
  const rest = segments.slice(literal.length).join('/');
  const pattern = rest === '**' ? undefined : rest.startsWith('**/') ? rest.slice(3) : rest;
  return { folder: literal.join('/'), ...(pattern ? { pattern } : {}) };
}
