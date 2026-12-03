import type { Store } from '../store/db.js';
import type { TaskRecord } from '../domain/types.js';
import type { WorldHandle } from '../world/types.js';
import { FileAccessError, FileNotFoundError, splitPath, type FileNode, type FileViewInfo, type ProjectFiles } from '../world/project-files.js';
import { hiddenTaskFile, TASK_FILE_LIMITS, type TaskFileListing, type TaskFileRead, type TaskFileSearch,
  type TaskFilesState, type TaskFilesTask } from '../domain/task-files.js';
import { redactDiagnosticText } from '../agent/home-diagnostics.js';

/**
 * Another task's files, read-only (wiki features/task-files): list a folder,
 * read a file, search them. Read from the task's latest state without ever
 * waking it (ProjectFiles' task view: its running world, else its last
 * checkpoint, else its published branch), and say which. Who may read is
 * decided by the caller (KarmaxApi: whoever may read the task's
 * conversation); what is never returned is decided here: tavya's and Git's
 * folders, secrets (hiddenTaskFile, the project's secret files), what Git
 * ignores, data without project:settings:read; text has secret-looking values
 * redacted (redactDiagnosticText, with the task's own secrets).
 */

export interface TaskFilesDeps {
  store: Store;
  files: ProjectFiles;
  /** What the task received, to redact from text (its TaskSecrets). */
  scrub?: (taskId: string) => Promise<((text: string) => string) | undefined>;
}

export interface TaskFilesRead { path: string; offset?: number; limit?: number }

export class TaskFiles {
  constructor(private readonly deps: TaskFilesDeps) {}

  async list(task: TaskRecord, relative: string, data: boolean): Promise<TaskFileListing> {
    const display = this.shown(relative);
    const hidden = await this.deps.files.hiddenInWorld(task.projectId);
    const node = await this.stat(task, display, data);
    const described = { task: describeTask(task), state: await this.state(task, node.view), path: node.path };
    if (node.kind !== 'directory') return { ...described, kind: node.kind,
      ...(node.size !== undefined ? { size: node.size } : {}), ...(node.target !== undefined ? { target: node.target } : {}) };
    const visible = (node.entries ?? []).filter((entry) => {
      const rel = node.path ? `${node.path}/${entry.name}` : entry.name;
      return !hiddenTaskFile(rel) && !hidden(rel);
    });
    const left = (node.entries?.length ?? 0) - visible.length + (node.hidden ?? 0);
    return { ...described, kind: 'directory', entries: visible.slice(0, TASK_FILE_LIMITS.entries),
      ...(left ? { hidden: left } : {}), ...(visible.length > TASK_FILE_LIMITS.entries ? { truncated: true } : {}) };
  }

  /** A text file, whole up to TASK_FILE_LIMITS.readBytes, else from line
   * `offset` (1-based) for at most `limit` lines and that many bytes. */
  async read(task: TaskRecord, input: TaskFilesRead, data: boolean): Promise<TaskFileRead> {
    const display = this.shown(input.path);
    if (!display) throw new FileAccessError('Name a file: this is the task’s root folder (list it with list_task_files).');
    const hidden = await this.deps.files.hiddenInWorld(task.projectId);
    if (hidden(display)) throw new FileAccessError(`${display} is not shown: it may hold secrets.`);
    const from = Math.max(1, Math.floor(input.offset ?? 1));
    const limit = input.limit === undefined ? Infinity : Math.max(1, Math.floor(input.limit));
    const scrub = await this.deps.scrub?.(task.id).catch(() => undefined);
    return this.deps.files.open(task.projectId, display, { data, view: { kind: 'task', taskId: task.id }, hideIgnored: true }, async (file) => {
      const described = { task: describeTask(task), state: await this.state(task, file.node.view), path: file.node.path, size: file.size };
      const lines: string[] = [];
      let line = 1, bytes = 0, scanned = 0, partial = Buffer.alloc(0), first = true, stopped = false, binary = false;
      const take = (text: string): boolean => {
        if (line++ < from) return true;
        if (lines.length >= limit || bytes + text.length + 1 > TASK_FILE_LIMITS.readBytes) return false;
        lines.push(text);
        bytes += Buffer.byteLength(text) + 1;
        return true;
      };
      try {
        for await (const chunk of file.stream) {
          const buffer = Buffer.from(chunk);
          if (first) { first = false; if (buffer.subarray(0, 8000).includes(0)) { binary = true; break; } }
          scanned += buffer.length;
          partial = partial.length ? Buffer.concat([partial, buffer]) : buffer;
          let end: number;
          while ((end = partial.indexOf(10)) >= 0) {
            if (!take(partial.subarray(0, end).toString('utf8').replace(/\r$/, ''))) { stopped = true; break; }
            partial = partial.subarray(end + 1);
          }
          if (stopped) break;
          if (scanned > TASK_FILE_LIMITS.scanBytes && line <= from)
            throw new FileAccessError(`${display} is too large to page past ${TASK_FILE_LIMITS.scanBytes / (1024 * 1024)} MB here; import its branch (import_task_branch) to read it all.`);
        }
        if (!stopped && !binary && partial.length && !take(partial.toString('utf8'))) stopped = true;
      } finally { file.stop(); await file.done.catch(() => undefined); }
      if (binary) return { ...described, binary: true };
      const raw = lines.join('\n');
      const content = redactDiagnosticText(raw, scrub);
      const redacted = count(content) - count(raw);
      return { ...described, content, lines: { from, to: from + lines.length - 1, ...(stopped ? {} : { total: line - 1 }) },
        ...(stopped ? { truncated: true } : {}), ...(redacted > 0 ? { redacted } : {}) };
    });
  }

  async search(task: TaskRecord, query: string, relative: string, data: boolean): Promise<TaskFileSearch> {
    const text = String(query ?? '');
    if (!text.trim()) throw new FileAccessError('Say what to search for (query).');
    let source = text;
    try { new RegExp(text, 'i'); } catch { source = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
    const display = this.shown(relative);
    const found = await this.deps.files.search(task.projectId, display, { data, view: { kind: 'task', taskId: task.id }, hideIgnored: true,
      pattern: { source, flags: 'i' }, limits: { matches: TASK_FILE_LIMITS.matches, files: TASK_FILE_LIMITS.searchFiles,
        fileBytes: TASK_FILE_LIMITS.searchFileBytes, bytes: TASK_FILE_LIMITS.searchBytes, lineChars: TASK_FILE_LIMITS.lineChars } });
    const scrub = await this.deps.scrub?.(task.id).catch(() => undefined);
    const skipped = Object.keys(found.skipped).length ? { skipped: found.skipped } : {};
    return { task: describeTask(task), state: await this.state(task, found.view), path: found.path, query: text,
      matches: found.matches.map((match) => ({ ...match, text: redactDiagnosticText(match.text, scrub) })),
      files: found.files, ...(found.truncated ? { truncated: true } : {}), ...(found.hidden ? { hidden: found.hidden } : {}), ...skipped };
  }

  /** `relative` normalised; a path that is never shown is refused before anything is read. */
  private shown(relative: string | undefined): string {
    let display: string;
    try { display = splitPath(String(relative ?? '').replace(/^\/+/, '')).join('/'); }
    catch { throw new FileNotFoundError('That path leaves the task’s world.'); }
    if (display && hiddenTaskFile(display)) throw new FileAccessError(`${display} is not shown: it may hold secrets, or it is tavya’s own.`);
    return display;
  }

  private async stat(task: TaskRecord, display: string, data: boolean): Promise<FileNode> {
    return this.deps.files.stat(task.projectId, display, { data, view: { kind: 'task', taskId: task.id }, hideIgnored: true });
  }

  /** Which state was read, as the tools say it. */
  private async state(task: TaskRecord, view: FileViewInfo | undefined): Promise<TaskFilesState> {
    if (view?.kind !== 'task' || view.mode === 'live') return { mode: 'live' };
    if (view.mode === 'saved') return { mode: 'saved', ...(view.savedAt ? { at: view.savedAt } : {}) };
    const handle = ((await this.deps.store.currentWorld(task.id)) ?? task.lastView?.world) as WorldHandle | undefined;
    return { mode: 'published', ...(handle?.branch ? { branch: handle.branch } : {}) };
  }
}

export function describeTask(task: TaskRecord): TaskFilesTask {
  return { id: task.id, ...(task.num != null ? { num: task.num } : {}), title: task.title,
    ...((task.attemptNumber ?? 1) > 1 ? { attempt: task.attemptNumber } : {}) };
}

function count(text: string): number {
  return text.split('[redacted]').length - 1;
}
