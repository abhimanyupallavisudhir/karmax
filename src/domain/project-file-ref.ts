/**
 * A file or folder of a project's Files that someone hands to an agent (wiki
 * features/project-files § Ask and tasks on files; planned/files-drive Phase 3):
 * Files' ⋯ → Ask about this… and Start a task with it…, `POST …/tasks` and
 * `POST …/ask` with `projectFiles`, and the runs a file landing starts
 * (`file.added`, D2). One shape everywhere; a task carries them as
 * `params.projectFiles`, apart from `params.files` (uploaded attachments).
 *
 * A reference names; it grants nothing. Every read goes through the Files
 * routes and the permission engine as its reader, so a path-only share holder's
 * agent reads only inside the share. The one thing a reference does is let a
 * task's agent reach its person's shares in the project it names (else only in
 * the task's own project): see `fileShareRoots`.
 */

export interface ProjectFileRef {
  projectId: string;
  /** The Files path: from the project's Files root, what `GET /api/projects/:id/files?path=` takes and Files shows. */
  path: string;
  /** Where it is: a repository's name or a data resource's id, as in the file activity log. Filled in when resolved. */
  place?: string;
  /** What it was when referenced: a data revision id or a Git commit. Absent: whatever is there now. Readers read what is there now. */
  version?: string;
  kind?: 'file' | 'folder';
}

/** At most this many references on one task or Ask (more is refused, 400). */
export const PROJECT_FILE_REFS_MAX = 50;

/**
 * The agent's reading limits (`GET /api/projects/:id/files/read`, the
 * `read_project_files` tool): what one call returns at most, so a folder of
 * 100,000 files or a 5 GB video costs a model call what it can hold.
 */
export const FILES_READ_LIMITS = {
  /** Bytes of a file per read (default 64 KiB). */
  bytes: 256 * 1024, defaultBytes: 64 * 1024,
  /** Characters of extracted text per read (default 64k). */
  chars: 256 * 1024, defaultChars: 64 * 1024,
  /** Entries of a folder per page (default 200). */
  entries: 1_000, defaultEntries: 200,
  /** A recursive listing walks at most this many files under a folder (the offline manifest's limit). */
  walkFiles: 20_000,
} as const;

/** A project id as a reference holds it: no space or slash (it goes into a route), at most 200 characters. */
const PROJECT_ID = /^[^\s/\\]{1,200}$/;
const PATH_MAX = 4096;

/** A Files path written the one way: segments joined by `/`, no leading slash, no `.` or `..`; undefined when it is not one. */
export function normalFilesPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > PATH_MAX) return undefined;
  const segments = value.replace(/\\/g, '/').split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.some((segment) => segment === '..' || segment.includes('\0'))) return undefined;
  return segments.join('/');
}

/** A Files path a reference may hold as it is: relative, no empty, `.` or `..` segment, no NUL ('' is the project's root). */
export function validFilesPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > PATH_MAX || value.includes('\u0000')) return false;
  if (value === '') return true;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** A reference as stored (its path already written the one way: `parseProjectFileRefs` writes it so). */
export function validProjectFileRef(value: unknown): value is ProjectFileRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  const optionalText = (field: unknown) => field === undefined || (typeof field === 'string' && field.length > 0 && field.length <= 300);
  return typeof ref.projectId === 'string' && PROJECT_ID.test(ref.projectId) && validFilesPath(ref.path)
    && optionalText(ref.place) && optionalText(ref.version) && (ref.kind === undefined || ref.kind === 'file' || ref.kind === 'folder');
}

export class ProjectFileRefsError extends Error {}

/**
 * A request's references, checked and written the one way (each path
 * normalized, duplicates dropped, only the known fields kept); undefined when
 * none were given. Throws `ProjectFileRefsError` for anything else, or more
 * than `PROJECT_FILE_REFS_MAX`.
 */
export function parseProjectFileRefs(value: unknown): ProjectFileRef[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new ProjectFileRefsError('projectFiles is a list of {projectId, path}');
  if (value.length > PROJECT_FILE_REFS_MAX) throw new ProjectFileRefsError(`At most ${PROJECT_FILE_REFS_MAX} files or folders at a time`);
  const seen = new Set<string>();
  const refs: ProjectFileRef[] = [];
  for (const given of value) {
    // A path as people write it (`/Reports/`) is written the one way first.
    const path = given && typeof given === 'object' ? normalFilesPath((given as { path?: unknown }).path) : undefined;
    const raw = path === undefined ? given : { ...(given as object), path };
    if (!validProjectFileRef(raw)) throw new ProjectFileRefsError('Each of projectFiles is {projectId, path, place?, version?, kind?: file | folder}');
    const ref: ProjectFileRef = { projectId: raw.projectId, path: raw.path,
      ...(raw.place ? { place: raw.place } : {}), ...(raw.version ? { version: raw.version } : {}), ...(raw.kind ? { kind: raw.kind } : {}) };
    const key = `${ref.projectId}\0${ref.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs.length ? refs : undefined;
}

/** A reference's name as people see it: its last segment (a project's whole Files: "the project"). */
export function projectFileName(ref: Pick<ProjectFileRef, 'path'>): string {
  return ref.path.split('/').filter(Boolean).pop() ?? '';
}

/**
 * The agent's prompt section for a task's references: what was handed to it
 * and how to read it. `computerless`: no world, so only the tool; otherwise its
 * own project's files are also in its world (on-demand data: the parts holding
 * them were fetched when the world was made).
 */
export function projectFilesPrompt(refs: readonly ProjectFileRef[] | undefined, options: { computerless: boolean; projectId?: string; projectNames?: Record<string, string> }): string {
  if (!refs?.length) return '';
  const lines = refs.map((ref) => {
    const project = options.projectNames?.[ref.projectId];
    return `- ${ref.kind === 'folder' ? 'folder' : ref.kind === 'file' ? 'file' : 'item'} \`${ref.path || '/'}\` in project ${project ? `"${project}" (${ref.projectId})` : ref.projectId}`;
  });
  const inWorld = !options.computerless && refs.some((ref) => ref.projectId === options.projectId);
  return `

Files attached: the person attached these from Files. The request is about them:
${lines.join('\n')}
Read them with read_project_files (project_id, path): a folder gives its listing (recursive: true lists every file under it), a file gives its text or bytes by range (offset, length) and, for PDFs, Office documents and pictures, the text extracted from them (extracted: true). Read only what you need; a read returns at most ${FILES_READ_LIMITS.bytes / 1024} KiB.${inWorld ? ' Those of this task\'s own project are also in your world at the same paths (data fetched on demand is already here for them).' : ''}`;
}

/** The `read_project_files` tool (every rail; wiki features/project-files § Ask and tasks on files). */
export const READ_PROJECT_FILES = 'Read a project\'s Files without a computer: files and folders people attached to this task, or any you may read. '
  + 'A folder gives its entries (recursive: every file under it, up to 20,000), a page at a time (offset/length, next); a file gives its text '
  + '(bytes from offset, at most 256 KiB a call; next says where to go on), or with extracted: true the text taken from a PDF, an Office document '
  + 'or a picture, plus a picture\'s or video\'s facts. Paths are Files paths (as people see them in Files).';

export const READ_PROJECT_FILES_PARAMETERS = {
  type: 'object',
  properties: {
    project_id: { type: 'string', description: 'The project (its id).' },
    path: { type: 'string', description: 'A file or folder, from the project\'s Files root; "" for the root.' },
    offset: { type: 'number', description: 'Where to start: a byte of a file, a character of extracted text, an entry of a folder (default 0).' },
    length: { type: 'number', description: 'How much: bytes (default 64 KiB, at most 256 KiB), characters, or entries (default 200, at most 1,000).' },
    recursive: { type: 'boolean', description: 'A folder: list every file under it, not just its entries.' },
    extracted: { type: 'boolean', description: 'A file: the text extracted from it (PDF, Office, OCR) instead of its bytes.' },
    encoding: { type: 'string', enum: ['base64'], description: 'A file that is not text: its bytes as base64.' },
  },
  required: ['project_id', 'path'],
} as const;

/** The route a `read_project_files` call reads. */
export function readProjectFilesRoute(args: { project_id?: unknown; path?: unknown; offset?: unknown; length?: unknown; recursive?: unknown; extracted?: unknown; encoding?: unknown }): string {
  const query = new URLSearchParams({ path: String(args.path ?? '') });
  for (const key of ['offset', 'length'] as const) if (args[key] !== undefined && args[key] !== null) query.set(key, String(Math.trunc(Number(args[key]))));
  if (args.recursive === true || args.recursive === 'true') query.set('recursive', '1');
  if (args.extracted === true || args.extracted === 'true') query.set('extracted', '1');
  if (args.encoding === 'base64') query.set('encoding', 'base64');
  return `/api/projects/${encodeURIComponent(String(args.project_id ?? ''))}/files/read?${query}`;
}
