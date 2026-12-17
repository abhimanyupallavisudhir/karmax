/**
 * Reading another task's files (wiki features/task-files): what the agent
 * tools read_task_file, list_task_files and search_task_files take and say,
 * and which files they never return. The service is src/platform/task-files.ts.
 *
 * Pure (no Node imports): the in-world tools, the MCP servers and the
 * gateway share it.
 */

/** How every tool names a task (src/platform/task-ref.ts reads it). */
export const TASK_REF = 'The task: its id, its number in your project ("5" or "#5"), or another project\'s as "<project>#5" (its name as links spell it).';
export const TASK_FILES_TASK = TASK_REF;
export const TASK_FILES_ATTEMPT = 'Which of its attempts (1, 2, …); default its principal attempt.';
export const TASK_FILES_PATH = 'A path relative to the task\'s world root, as its Files view shows it (e.g. "proofs/Main.lean", or "<repo>/src" in a world with several repositories).';

/** One line each, so the agent prompt can name them briefly. */
export const READ_TASK_FILE = 'Read a file of another task\'s world, from its latest state without waking it: live while it runs, else as last saved (its checkpoint), else its published branch; the answer says which. Secrets, Git-ignored files and tavya\'s own folders are never returned.';
export const LIST_TASK_FILES = 'List a folder of another task\'s world (its root by default), from its latest state without waking it; says which state it read.';
export const SEARCH_TASK_FILES = 'Search another task\'s files with a case-insensitive regular expression (path:line matches), from its latest state without waking it. Data folders are not searched.';

/** A Status work item's task, and the task a blocked one waits on (update_status). */
export const STATUS_ITEM_TASK = 'work: the task doing it: its id, #12 in your project, or another project\'s as <project>#12; its end closes the item.';
export const STATUS_WAITS_ON = 'Blocked: the Needs-you item (its id, e.g. "connection:…") or the task it waits on (#12, <project>#12 or its id).';
export const IMPORT_TASK_BRANCH = 'Copy another task\'s branch into a local ref of your world (refs/tavya/tasks/<id>/<repo>) to inspect, build, test, cherry-pick or merge; a repository your world has no checkout of (another project\'s) goes into a copy at .karmax-injection/imports/<repo>, which is never saved or proposed. It comes from its running world, else its published or last-saved branch, without its agent; otherwise its agent is asked to publish and you are told when it has (then import again). The answer says which. A sub-task\'s project data comes into your world before you confirm it with platform_request(POST, "/api/tasks/<its id>/deliver-data").';

/** What one call returns at most. */
export const TASK_FILE_LIMITS = {
  /** Text returned by one read. */
  readBytes: 256 * 1024,
  /** How far into a file a read may page (`offset`). */
  scanBytes: 16 * 1024 * 1024,
  entries: 1000,
  matches: 200,
  searchFiles: 5000,
  searchFileBytes: 1024 * 1024,
  searchBytes: 32 * 1024 * 1024,
  lineChars: 300,
} as const;

/** Folders whose files are credentials. */
const SECRET_FOLDERS = new Set(['.ssh', '.gnupg', '.aws', '.kube']);
/** tavya's own state in a world (tokens, jobs) and Git's internals. */
export const PLATFORM_FOLDERS = new Set(['.karmax-injection', '.git']);
const KEY_FILE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i;
const PRIVATE_KEY = /^id_(?:rsa|dsa|ecdsa|ed25519)$/;
const CREDENTIAL_FILES = new Set(['.netrc', '.pgpass', '.git-credentials', '.npmrc', '.pypirc', '.htpasswd']);
/** A whole word: `client_secret.json`, `api-tokens.yml`, never `tokenizer.json`. */
const SECRET_WORD = /(?:^|[^a-z])(?:secrets?|credentials?|tokens?|passwords?|passwd)(?:[^a-z]|$)/i;
/** Source and prose: a file named for tokens (tokens.ts, password-reset.md) is code, not a credential. */
const CODE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|scala|sh|md|mdx|rst|html|css|scss|vue|svelte|lean|tex|sql|snap)$/i;

/** A `.env` file, not one documenting variables. */
function environmentFile(name: string): boolean {
  return /^\.env(?:\.|$)/.test(name) && !/^\.env\.(?:example|sample|template|dist|defaults?)$/i.test(name);
}

/** Whether `rel` (world-relative, `/`-separated) is never shown to another
 * task: tavya's and Git's folders, credential folders, `.env` files, keys,
 * credential dotfiles, and data files named for secrets. */
export function hiddenTaskFile(rel: string): boolean {
  const segments = rel.split('/').filter(Boolean);
  if (segments.some((segment) => PLATFORM_FOLDERS.has(segment) || SECRET_FOLDERS.has(segment))) return true;
  const name = segments.at(-1) ?? '';
  return environmentFile(name) || KEY_FILE.test(name) || PRIVATE_KEY.test(name) || CREDENTIAL_FILES.has(name)
    || (SECRET_WORD.test(name) && !CODE.test(name));
}

/** `hiddenTaskFile` for code that runs inside a world (the live search):
 * its folders and patterns as plain data. */
export const HIDDEN_TASK_FILE_RULES = {
  folders: [...PLATFORM_FOLDERS, ...SECRET_FOLDERS],
  names: [...CREDENTIAL_FILES],
  patterns: [String.raw`^\.env(?:\.|$)`, KEY_FILE.source, PRIVATE_KEY.source],
  except: [String.raw`^\.env\.(?:example|sample|template|dist|defaults?)$`],
  word: SECRET_WORD.source,
  code: CODE.source,
};

/** Which state of a task was read. */
export interface TaskFilesState {
  /** live: its running world now; saved: its last checkpoint; published: its branch on the remote. */
  mode: 'live' | 'saved' | 'published';
  /** When it was saved (ms). */
  at?: number;
  branch?: string;
}

export interface TaskFilesTask { id: string; num?: number; title: string; attempt?: number }

/** "as saved at 2026-12-03 10:04 UTC" and the like. */
export function describeTaskFilesState(state: TaskFilesState): string {
  if (state.mode === 'live') return 'live from its running world';
  if (state.mode === 'saved') return `as saved at ${state.at ? utc(state.at) : 'its last checkpoint'}`;
  return `as published on its branch${state.branch ? ` ${state.branch}` : ''} (it has no saved state)`;
}

function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function taskName(task: TaskFilesTask): string {
  return `${task.num != null ? `#${task.num}` : task.id}${task.attempt && task.attempt > 1 ? ` (attempt ${task.attempt})` : ''}`;
}

/** The query string of a tool call's `path` / `attempt` / … (with its leading `?`). */
export function taskFilesQuery(args: Record<string, unknown> | undefined, keys: string[]): string {
  const query = new URLSearchParams();
  for (const key of keys) {
    const value = args?.[key];
    if (value === undefined || value === null || value === '') continue;
    query.set(key, String(value));
  }
  const text = query.toString();
  return text ? `?${text}` : '';
}

/** The route of a task's files, by number (in the caller's project) or id. */
export function taskFilesRoute(task: unknown, suffix = ''): string {
  return `/api/tasks/${encodeURIComponent(String(task ?? '').trim())}/files${suffix}`;
}

export interface TaskFileListing {
  task: TaskFilesTask; state: TaskFilesState; path: string; kind: string;
  entries?: Array<{ name: string; kind: string; size?: number; mount?: string }>;
  hidden?: number; truncated?: boolean; size?: number; target?: string;
}

export interface TaskFileRead {
  task: TaskFilesTask; state: TaskFilesState; path: string; size: number;
  content?: string; binary?: true; lines?: { from: number; to: number; total?: number }; truncated?: boolean; redacted?: number;
}

export interface TaskFileSearch {
  task: TaskFilesTask; state: TaskFilesState; path: string; query: string;
  matches: Array<{ path: string; line: number; text: string }>;
  files: number; truncated?: boolean; hidden?: number; skipped?: { large?: number; binary?: number; data?: string[] };
}

/** A tool's answer: which state was read first, in words, then the result. */
export function taskFileToolAnswer(kind: 'list' | 'read' | 'search', answer: unknown): string {
  const value = answer as TaskFileListing & TaskFileRead & TaskFileSearch;
  if (!value?.task || !value.state) return JSON.stringify(answer);
  const where = `Task ${taskName(value.task)}, ${describeTaskFilesState(value.state)}`;
  if (kind === 'read') {
    if (value.binary) return `${where}: ${value.path} is binary (${value.size} bytes); not shown. Import its branch (import_task_branch) to use it.`;
    const lines = value.lines ? ` lines ${value.lines.from}–${value.lines.to}${value.lines.total ? ` of ${value.lines.total}` : ''}` : '';
    const more = value.truncated ? `\n[… more: read again with offset ${(value.lines?.to ?? 0) + 1}]` : '';
    const redacted = value.redacted ? ` (${value.redacted} secret-looking value${value.redacted === 1 ? '' : 's'} redacted)` : '';
    return `${where}: ${value.path}${lines}${redacted}\n${value.content ?? ''}${more}`;
  }
  if (kind === 'search') {
    const lines = value.matches.map((match) => `${match.path}:${match.line}: ${match.text}`);
    const notes = [value.truncated ? `stopped at ${value.matches.length} matches or the search limits` : '',
      value.hidden ? `${value.hidden} hidden file${value.hidden === 1 ? '' : 's'} not searched` : '',
      value.skipped?.large ? `${value.skipped.large} file${value.skipped.large === 1 ? '' : 's'} over 1 MB skipped` : '',
      value.skipped?.data?.length ? `data not searched: ${value.skipped.data.join(', ')}` : ''].filter(Boolean);
    return `${where}: ${value.matches.length} match${value.matches.length === 1 ? '' : 'es'} in ${value.files} file${value.files === 1 ? '' : 's'}`
      + ` under ${value.path || '/'}${notes.length ? ` (${notes.join('; ')})` : ''}\n${lines.join('\n')}`;
  }
  if (value.kind !== 'directory') return `${where}: ${value.path} is a ${value.kind}${value.size !== undefined ? ` (${value.size} bytes)` : ''}${value.target ? ` → ${value.target}` : ''}`;
  const rows = (value.entries ?? []).map((entry) => `${entry.name}${entry.kind === 'directory' ? '/' : ''}`
    + `${entry.size !== undefined && entry.kind === 'file' ? `  ${entry.size}` : ''}${entry.mount ? `  (${entry.mount})` : ''}`);
  const notes = [value.hidden ? `${value.hidden} hidden: secrets, Git-ignored or tavya's own` : '', value.truncated ? 'more not shown' : ''].filter(Boolean);
  return `${where}: ${value.path || '/'}${notes.length ? ` (${notes.join('; ')})` : ''}\n${rows.join('\n')}`;
}
