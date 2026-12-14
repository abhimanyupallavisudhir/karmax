/**
 * A reference to a file or folder in a project's Files (wiki
 * features/project-files): what a task started with files carries
 * (`params.projectFiles`; D1, "Start a task with it…") and what a run started
 * by a `file.added` event receives (D2, src/domain/file-events.ts). Kept apart
 * from `params.files`, which are uploaded attachments (`FileRef`).
 *
 * `path` is the Files path, from the project's Files root: what every Files
 * route takes and what people see. `place` (a repository's name, or a data
 * attachment id, as in file_activity) and `version` (a data revision id or a
 * Git commit; none = the current one) are filled in by the server; whoever
 * uses a reference resolves its path again, so a stale place widens nothing.
 *
 * Pure: no Node imports.
 */

export interface ProjectFileRef {
  projectId: string;
  /** Its Files path (no leading slash, no `.` or `..`). */
  path: string;
  place?: string;
  version?: string;
  kind?: 'file' | 'folder';
}

const PATH_MAX = 4096;

/** A Files path a reference may hold: relative, no empty, `.` or `..` segment, no NUL. */
export function validFilesPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > PATH_MAX || value.includes('\u0000')) return false;
  if (value === '') return true;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export function validProjectFileRef(value: unknown): value is ProjectFileRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  const optionalText = (field: unknown) => field === undefined || (typeof field === 'string' && field.length > 0 && field.length <= 300);
  return typeof ref.projectId === 'string' && ref.projectId.length > 0 && ref.projectId.length <= 200 && validFilesPath(ref.path)
    && optionalText(ref.place) && optionalText(ref.version) && (ref.kind === undefined || ref.kind === 'file' || ref.kind === 'folder');
}
