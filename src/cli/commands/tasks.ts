import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import type { Api } from '../api.js';
import { projectPath, taskPath } from '../../domain/console-links.js';
import { namesOrganization, resolveTarget, slug, type Target } from '../refs.js';
import { CliError, EXIT, readStdin, table, type Output } from '../util.js';
import { taskFileToolAnswer } from '../../domain/task-files.js';
import { historyRoute, historyToolAnswer } from '../../domain/task-history.js';
import type { Workspace } from '../workspace.js';

/** A task named on the command line, or the workspace's own task. `#12` and
 * `12` are task numbers in the workspace's project. */
export async function resolveTask(api: Api, ref: string | undefined, workspace?: Workspace): Promise<Target & { taskId: string }> {
  if (!ref) {
    if (workspace?.manifest.task) return { project: workspace.manifest.project, taskId: workspace.manifest.task.id,
      ...(workspace.manifest.task.number != null ? { taskNumber: workspace.manifest.task.number } : {}) };
    throw new CliError('name a task: <organization>/<project>#<number>, or #<number> inside a workspace', EXIT.usage);
  }
  const target = await resolveTarget(api, /^#?\d+$/.test(ref) ? `#${ref.replace(/^#/, '')}` : ref, workspace?.manifest.project.id);
  if (!target.taskId) throw new CliError(`"${ref}" names a project, not a task (add #<number>)`, EXIT.usage);
  return target as Target & { taskId: string };
}

/** Whether a word names a task (`12`, `#12`, `<org>/<project>#12`, a task id) rather than a path. */
function namesTask(word: string | undefined): boolean {
  return Boolean(word && (/^#?\d+$/.test(word) || /#\d+$/.test(word) || /^task_[A-Za-z0-9]+$/.test(word)));
}

export async function resolveProject(api: Api, ref: string | undefined, workspace?: Workspace): Promise<Target> {
  if (ref) return resolveTarget(api, ref);
  if (workspace) return { project: workspace.manifest.project };
  throw new CliError('name a project with --project <organization>/<project>, or run this inside a workspace', EXIT.usage);
}

/** Where `task new` makes a task: the project named, else the workspace's —
 * unless that is its organization's CEO project, the whole organization's,
 * which tavya never assumes (as the console's New task does, wiki
 * features/coordinator § Not the default project): name one, the CEO project too. */
export async function resolveNewTaskProject(api: Api, ref: string | undefined, workspace?: Workspace): Promise<Target> {
  const target = await resolveProject(api, ref, workspace);
  if (ref) return target;
  const project = await api.get<{ coordinator?: boolean } | null>(`/api/projects/${encodeURIComponent(target.project.id)}`).catch(() => null);
  if (project?.coordinator) {
    throw new CliError(`${target.project.name} is the organization's CEO project: name the project with --project <organization>/<project>`, EXIT.usage);
  }
  return target;
}

export function taskUrl(server: string, target: Target, organization?: { name: string; slug?: string }): string {
  return server + taskPath({ id: target.taskId ?? '', num: target.taskNumber, attempt: target.taskAttempt }, target.project, target.organization ?? organization);
}

export function projectUrl(server: string, project: { name: string }, organization?: { name: string; slug?: string }): string {
  return server + projectPath(project, organization);
}

/** The projects you can open, as `<organization>/<project>` (what clone and --project take). */
export async function projects(api: Api, args: string[], out: Output, flags: Record<string, any>): Promise<number> {
  if (args[0] && !['list', 'ls'].includes(args[0])) throw new CliError('usage: tavya projects [--organization <org>]', EXIT.usage);
  const [organizations, list] = await Promise.all([api.get<Array<{ id: string; name: string; slug?: string }>>('/api/organizations').catch(() => []),
    api.get<Array<{ id: string; name: string; organizationId?: string }>>('/api/projects')]);
  const orgOf = (id?: string) => organizations.find((entry) => entry.id === id);
  const wanted = flags.organization ? organizations.find((entry) => namesOrganization(entry, flags.organization!)) : undefined;
  if (flags.organization && !wanted) throw new CliError(`no organization "${flags.organization}" that you can access`, EXIT.notFound);
  const shown = list.filter((project) => !wanted || project.organizationId === wanted.id).map((project) => {
    const organization = orgOf(project.organizationId);
    return { ...project, ref: `${organization ? organization.slug ?? slug(organization.name) : project.organizationId ?? ''}/${slug(project.name)}` };
  });
  out.result(shown, table(shown.map((project) => [project.ref, project.name])) || 'No projects.');
  return 0;
}

interface TaskTemplate { id: string; name: string; projectId: string }

/** A template by its number (as `n` shows it; 0 is the Task defaults) or its name. */
async function resolveTemplate(api: Api, projectId: string, ref: string): Promise<TaskTemplate | undefined> {
  const templates = await api.get<TaskTemplate[]>(`/api/projects/${encodeURIComponent(projectId)}/templates`);
  if (/^\d+$/.test(ref)) {
    const n = Number(ref);
    if (n === 0) return undefined;
    if (templates[n - 1]) return templates[n - 1];
  } else {
    const wanted = ref.trim().toLowerCase();
    const exact = templates.filter((entry) => entry.name.toLowerCase() === wanted);
    const matches = exact.length ? exact : templates.filter((entry) => entry.name.toLowerCase().startsWith(wanted));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new CliError(`"${ref}" names ${matches.length} templates: ${matches.map((entry) => entry.name).join(', ')}`, EXIT.usage);
  }
  throw new CliError(`no template "${ref}" in this project (tavya task templates lists them)`, EXIT.notFound);
}

interface TaskView { taskId?: string; id?: string; title: string; num?: number; status?: string; stage?: string;
  waitingFor?: { kind?: string; summary?: string; until?: number }; branch?: string; lastView?: TaskView;
  /** What it needs from people (task_needs, as the console's label reads it). */
  needs?: { kinds?: string[]; open?: number; held?: number; heldUntil?: number } }

/** What a task needs from people, in the console's words: an open request, a question, a Status step. */
const needsWords = (needs: TaskView['needs']): string => {
  const held = (needs?.held ?? 0) > 0 && (needs?.heldUntil ?? 0) > Date.now() ? needs!.held! : 0;
  return (needs?.open ?? 0) > held ? 'approval' : needs?.kinds?.includes('question') ? 'an answer' : needs?.kinds?.includes('step') ? 'a step' : '';
};

const describeStatus = (view: TaskView) => {
  const live = view.lastView ?? view;
  const wait = live.waitingFor;
  const ask = needsWords(live.needs ?? view.needs);
  // An open ask to a person outranks what the task waits for by itself (a timer, a job): when it
  // resumes without them is the detail (wiki features/task-status § One label).
  if (ask && !(live.status === 'waiting' && wait?.kind === 'human')) {
    const resumes = live.status === 'waiting' && typeof wait?.until === 'number'
      ? `resumes by itself ${new Date(wait.until).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
    return [live.stage, live.status, `needs you: ${ask}`, resumes].filter(Boolean).join(' · ');
  }
  return [live.stage, live.status, wait?.kind ? `waiting for ${wait.kind}` : ''].filter(Boolean).join(' · ');
};

/** The Computer `task new` asks for: --computer any|none|<provider> (any: tavya
 * picks a computer that fits and has room; none: no computer, the agent uses
 * tavya itself only, wiki features/computerless-tasks), --cpu, --memory and --disk in GB,
 * --region eu|us, --network full|basic (basic: registries, Git hosts, AI and
 * cloud APIs are enough, so Any may also use computers limited to those).
 * The server validates it like the task form. */
export function computerFlags(flags: Record<string, any>): Record<string, unknown> | undefined {
  const number = (name: string, value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) throw new CliError(`--${name} must be a positive number`, EXIT.usage);
    return parsed;
  };
  const memory = number('memory', flags.memory);
  if (flags.computer === 'none' && ['cpu', 'memory', 'disk', 'region', 'network'].some((name) => flags[name] !== undefined))
    throw new CliError('--computer none has no machine: leave out --cpu, --memory, --disk, --region and --network', EXIT.usage);
  if (flags.network !== undefined && !['full', 'basic'].includes(flags.network))
    throw new CliError('--network must be full or basic', EXIT.usage);
  // --max-price 0.12 (dollars an hour of compute credit, "$" and "/h" allowed): the task's price ceiling.
  let maxPriceMicrosPerHour: number | undefined;
  if (flags['max-price'] !== undefined) {
    const dollars = Number(String(flags['max-price']).replace(/^\$/, '').replace(/\/h$/, ''));
    if (!Number.isFinite(dollars) || dollars < 0) throw new CliError('--max-price must be dollars an hour, e.g. 0.12', EXIT.usage);
    maxPriceMicrosPerHour = Math.round(dollars * 1e6);
  }
  const computer = Object.fromEntries(Object.entries({
    provider: flags.computer, cpu: number('cpu', flags.cpu), memoryMb: memory === undefined ? undefined : Math.round(memory * 1024),
    diskGb: number('disk', flags.disk), region: flags.region,
    network: flags.network === undefined ? undefined : flags.network === 'basic' ? { unrestricted: true, basic: true } : { unrestricted: true },
    maxPriceMicrosPerHour,
  }).filter(([, value]) => value !== undefined));
  return Object.keys(computer).length ? computer : undefined;
}

/** The computer quote (GET …/computer-route), as `task new --dry-run` prints it. */
interface ComputerQuote { provider: string; funding?: string; machine?: { cpu: number; memoryMb: number; diskGb: number };
  priceMicrosPerHour?: number; listMicrosPerHour?: number; reason: string; waits?: boolean; next?: Array<{ provider: string; priceMicrosPerHour?: number }> }

const PROVIDER_NAMES: Record<string, string> = { e2b: 'E2B', daytona: 'Daytona', fly: 'Fly.io', hetzner: 'Hetzner', aws: 'AWS', gcp: 'Google Cloud',
  agent37: 'Agent37', any: 'Any', none: 'No computer', worktree: 'This machine', container: 'This machine (container)' };
const dollarsAnHour = (micros: number) => `$${(micros / 1e6).toFixed(3).replace(/0$/, '')}/h`;

/** "Hetzner · 2 CPU · 4 GB · 20 GB disk · $0.084/h of credits — cheapest that fits". */
export function quoteLine(route: ComputerQuote): string {
  const name = PROVIDER_NAMES[route.provider] ?? route.provider;
  if (route.waits || !route.machine) return `${route.waits ? 'Waits for a computer' : name}${route.priceMicrosPerHour ? ` · up to ${dollarsAnHour(route.priceMicrosPerHour)} of credits` : ''} — ${route.reason}`;
  const { cpu, memoryMb, diskGb } = route.machine;
  // Your own account at what its bill grows by: what "cheapest" weighed it at.
  const cost = route.funding === 'own' ? `your account${route.listMicrosPerHour ? `, ~${dollarsAnHour(route.listMicrosPerHour)}` : ''}`
    : `${dollarsAnHour(route.priceMicrosPerHour ?? 0)} of credits`;
  return `${name} · ${cpu} CPU · ${Math.round(memoryMb / 102.4) / 10} GB · ${diskGb} GB disk · ${cost} — ${route.reason}`;
}

function computerQuery(computer: Record<string, unknown> | undefined): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(computer ?? {})) {
    if (key === 'network') query.set('network', (value as { basic?: boolean }).basic ? 'basic' : 'full');
    else if (value != null) query.set(key, String(value));
  }
  const text = query.toString();
  return text ? `?${text}` : '';
}

export async function task(api: Api, args: string[], out: Output, flags: Record<string, any>, workspace?: Workspace): Promise<number> {
  const [action, ...rest] = args;
  switch (action) {
    // The task's Status card (`tavya todo` is the same).
    case 'status': return todo(api, rest, out, flags, workspace);
    case 'new': case 'create': {
      const words = rest.join(' ').trim();
      const target = await resolveNewTaskProject(api, flags.project, workspace);
      const template = flags.template ? await resolveTemplate(api, target.project.id, flags.template) : undefined;
      const separate: string | undefined = flags.prompt ?? (flags['prompt-file'] ? fs.readFileSync(flags['prompt-file'], 'utf8')
        : process.stdin.isTTY ? undefined : (await readStdin()).trim() || undefined);
      // The words name the task when its prompt comes from elsewhere (--prompt, a
      // file, stdin, a template's own); else they are its prompt, and without
      // --title tavya names it by them (wiki features/task-titles).
      const promptElsewhere = separate !== undefined || !!template;
      const title: string | undefined = flags.title ?? (promptElsewhere ? words || undefined : undefined);
      const prompt = separate ?? (!promptElsewhere || flags.title !== undefined ? words || undefined : undefined);
      if (!title && !prompt && !template) throw new CliError('usage: tavya task new <prompt> [--title <title>] [--template <number|name>] [--prompt <text> | --prompt-file <file> | stdin] [--computer any|none|<provider>] [--cpu N] [--memory GB] [--disk GB] [--region eu|us] [--network full|basic] [--max-price <$/h>] [--dry-run]', EXIT.usage);
      const computer = computerFlags(flags);
      // --dry-run: where it would run and what an hour costs; nothing is made or reserved.
      if (flags['dry-run']) {
        const route = await api.get<ComputerQuote>(`/api/projects/${encodeURIComponent(target.project.id)}/computer-route${computerQuery(computer)}`);
        out.result(route, quoteLine(route));
        return 0;
      }
      const created = await api.post<{ id: string; num?: number; title?: string }>(`/api/projects/${encodeURIComponent(target.project.id)}/tasks`,
        { ...(title !== undefined ? { title } : {}), ...(prompt !== undefined ? { prompt } : {}), ...(template ? { templateId: template.id } : {}),
          ...(flags.workflow ? { workflow: flags.workflow } : {}), ...(flags.draft ? { draft: true } : {}),
          ...(computer ? { params: { computer } } : {}) });
      const url = taskUrl(api.server, { ...target, taskId: created.id, ...(created.num != null ? { taskNumber: created.num } : {}) }, workspace?.manifest.organization);
      out.result({ ...created, url }, `${created.num != null ? `#${created.num} ` : ''}${created.title ?? title ?? prompt ?? ''}\n${url}`);
      return 0;
    }
    // A title someone gives stays; none gives the task back its automatic one.
    case 'rename': {
      const [ref, ...words] = rest.length > 1 || namesTask(rest[0]) ? rest : [undefined, ...rest];
      const target = await resolveTask(api, ref, workspace);
      const given = flags.title ?? words.join(' ');
      const renamed = await api.request<{ title: string; titleManual: boolean }>('PATCH', `/api/tasks/${encodeURIComponent(target.taskId)}/title`, { title: given });
      out.result(renamed, renamed.titleManual ? `Renamed: ${renamed.title}` : `Named automatically: ${renamed.title}`);
      return 0;
    }
    case 'templates': {
      const target = await resolveProject(api, flags.project, workspace);
      const templates = await api.get<TaskTemplate[]>(`/api/projects/${encodeURIComponent(target.project.id)}/templates`);
      out.result(templates, table([['0', 'Default', ''], ...templates.map((entry, i) => [String(i + 1), entry.name, entry.projectId ? '' : 'organization'])]));
      return 0;
    }
    case 'list': case 'ls': {
      const target = await resolveProject(api, flags.project, workspace);
      const tasks = await api.get<TaskView[]>(`/api/projects/${encodeURIComponent(target.project.id)}/tasks`);
      const shown = flags.all ? tasks : tasks.filter((entry) => !['done', 'cancelled'].includes((entry.lastView ?? entry).status ?? ''));
      out.result(shown, table(shown.map((entry) => [entry.num != null ? `#${entry.num}` : (entry.id ?? ''), describeStatus(entry), entry.title])) || 'No open tasks.');
      return 0;
    }
    case 'show': case 'view': {
      const target = await resolveTask(api, rest[0], workspace);
      const view = await api.get<TaskView>(`/api/tasks/${encodeURIComponent(target.taskId)}`);
      const url = taskUrl(api.server, target, workspace?.manifest.organization);
      out.result({ ...view, url }, [`${target.taskNumber != null ? `#${target.taskNumber} ` : ''}${view.title}`, describeStatus(view),
        ...((view.lastView ?? view).waitingFor?.summary ? [(view.lastView ?? view).waitingFor!.summary!] : []), url].join('\n'));
      return 0;
    }
    case 'open': {
      const target = await resolveTask(api, rest[0], workspace);
      const url = taskUrl(api.server, target, workspace?.manifest.organization);
      openUrl(url);
      out.result({ url }, url);
      return 0;
    }
    case 'logs': case 'events': {
      const target = await resolveTask(api, rest[0], workspace);
      let since = 0;
      for (;;) {
        const events = await api.get<Array<{ seq?: number; ts: number; type: string; payload?: Record<string, unknown> }>>(
          `/api/tasks/${encodeURIComponent(target.taskId)}/events?since=${since}`);
        for (const event of events) {
          since = Math.max(since, Number(event.seq ?? since));
          if (out.json) process.stdout.write(`${JSON.stringify(event)}\n`);
          else process.stdout.write(`${new Date(event.ts).toISOString().slice(11, 19)}  ${event.type}${summary(event.payload)}\n`);
        }
        if (!flags.follow) return 0;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    case 'say': case 'message': {
      const [ref, ...words] = rest.length > 1 || /^#?\d+$|\//.test(rest[0] ?? '') ? rest : [undefined, ...rest];
      const target = await resolveTask(api, ref, workspace);
      const text = words.join(' ').trim() || (process.stdin.isTTY ? '' : (await readStdin()).trim());
      if (!text) throw new CliError('usage: tavya task say [<task>] <message>', EXIT.usage);
      await api.post(`/api/tasks/${encodeURIComponent(target.taskId)}/signal`, { signal: 'followUp', text, ...((flags.agent ?? flags.role) ? { role: flags.agent ?? flags.role } : {}) });
      out.result({ sent: true }, 'Sent.');
      return 0;
    }
    case 'confirm': case 'cancel': case 'retry': {
      const target = await resolveTask(api, rest[0], workspace);
      // A Confirm lands one attempt. A number names the task, so it goes as
      // the number: the server confirms the attempt in Review, or names them
      // when several are (SPEC §13.1); --attempt picks one.
      const attempt = flags.attempt ? Number(flags.attempt) : undefined;
      if (attempt !== undefined && !(Number.isInteger(attempt) && attempt > 0)) throw new CliError('--attempt takes an attempt number', EXIT.usage);
      if (attempt && target.taskNumber == null) throw new CliError('--attempt needs the task by its number (#<number>)', EXIT.usage);
      // An id, a link with ?attempt= or the workspace's own task is one attempt already.
      const numbered = attempt !== undefined || (action === 'confirm' && target.taskNumber != null && !target.taskAttempt
        && rest[0] !== undefined && !/^task[_-]/.test(rest[0]));
      const query = new URLSearchParams({ projectId: target.project.id, ...(attempt ? { attempt: String(attempt) } : {}) });
      await api.post(numbered ? `/api/tasks/${target.taskNumber}/signal?${query}`
        : `/api/tasks/${encodeURIComponent(target.taskId)}/signal`, { signal: action });
      out.result({ signal: action }, `${action[0]!.toUpperCase()}${action.slice(1)} sent.`);
      return 0;
    }
    // A permanent co-ordinator (a CEO) has no Cancel: a person retires it (wiki features/coordinator § Retiring).
    case 'retire': {
      const target = await resolveTask(api, rest[0], workspace);
      await api.post(`/api/tasks/${encodeURIComponent(target.taskId)}/stage`, { target: 'cancelled' });
      out.result({ retired: true }, 'Retired.');
      return 0;
    }
    // Another task's files, read-only (wiki features/task-files).
    case 'files': case 'cat': case 'grep': {
      const [ref, ...words] = namesTask(rest[0]) ? rest : [undefined, ...rest];
      const target = await resolveTask(api, ref, workspace);
      const query = new URLSearchParams();
      const set = (name: string, value: unknown) => { if (value !== undefined && value !== null && value !== '' && value !== true) query.set(name, String(value)); };
      set('attempt', flags.attempt);
      const route = (suffix: string) => `/api/tasks/${encodeURIComponent(target.taskId)}/files${suffix}${query.size ? `?${query}` : ''}`;
      if (action === 'files') {
        set('path', words[0]);
        const listing = await api.get(route(''));
        out.result(listing, taskFileToolAnswer('list', listing));
      } else if (action === 'cat') {
        if (!words[0]) throw new CliError('usage: tavya task cat [<task>] <path> [--offset <line>] [--limit <lines>] [--attempt <n>]', EXIT.usage);
        set('path', words[0]); set('offset', flags.offset); set('limit', flags.limit);
        const read = await api.get<{ content?: string }>(route('/read'));
        // Plain output is the file itself; what was read goes to stderr.
        if (out.json) out.result(read, '');
        else {
          const [head, ...body] = taskFileToolAnswer('read', read).split('\n');
          out.info(head!);
          process.stdout.write(`${read.content !== undefined ? body.join('\n') : head}\n`);
        }
      } else {
        if (!words[0]) throw new CliError('usage: tavya task grep [<task>] <pattern> [path] [--attempt <n>]', EXIT.usage);
        set('q', words[0]); set('path', words[1]);
        const found = await api.get(route('/search'));
        out.result(found, taskFileToolAnswer('search', found));
      }
      return 0;
    }
    // A task's whole history: searched with words, else its newest entries or those around --at (wiki features/history-search).
    case 'history': {
      const [ref, ...words] = namesTask(rest[0]) ? rest : [undefined, ...rest];
      const target = await resolveTask(api, ref, workspace);
      const kind = flags.type === undefined ? undefined : String(flags.type);
      if (kind !== undefined && kind !== 'message' && kind !== 'step') throw new CliError('--type is message or step', EXIT.usage);
      if (words.length) {
        const found = await api.get(historyRoute(target.taskId, '/search', { q: words.join(' '), kind, limit: flags.limit }));
        out.result(found, historyToolAnswer('search', found));
      } else {
        const read = await api.get(historyRoute(target.taskId, '', flags.at ? { around: flags.at, kind } : { last: flags.limit ?? 20, kind }));
        out.result(read, historyToolAnswer('read', read));
      }
      return 0;
    }
    default:
      throw new CliError('usage: tavya task new|list|show|open|logs|say|confirm|cancel|retry|retire|files|cat|grep|status|history', EXIT.usage);
  }
}

interface TodoItem {
  id: string; title: string; body?: string; section?: 'you' | 'answers' | 'info' | 'work'; owner: 'you' | 'agent'; done: boolean; doneByLabel?: string;
  status?: string; note?: string; waitsOn?: string; group?: string; unseen?: boolean; updated?: boolean; archived?: boolean;
  /** What the task waits on from people, listed read-only (wiki features/task-status § Needs you). */
  kind?: string; path?: string; waitingOn?: string; dismissed?: { byLabel?: string };
  dismissRoute?: { method: string; path: string; body?: Record<string, unknown> };
  /** What the agent attached as evidence (wiki features/task-status § Attachments). */
  attachments?: Array<{ kind: 'open' | 'run'; label: string; target?: string; command?: string }>;
}

const SECTION_NAMES: Record<string, string> = { you: 'Needs you', answers: 'Answers', info: 'Info', work: "Agent's work" };
const STATUS_NAMES: Record<string, string> = { todo: 'Not started', working: 'Working', blocked: 'Blocked', done: 'Done', dropped: 'Dropped' };

/** `tavya task status` (`tavya todo` is its name from before; `tavya status` is the workspace's): a task's Status card
 * (wiki features/task-status) — what it needs from you, its answers, what to
 * know, and the agent's work; as in the console. */
export async function todo(api: Api, args: string[], out: Output, flags: Record<string, any>, workspace?: Workspace): Promise<number> {
  const actions = new Set(['list', 'ls', 'show', 'add', 'edit', 'done', 'undo', 'rm', 'order', 'dismiss', 'seen', 'unseen', 'set', 'now']);
  const [action, ...rest] = actions.has(args[0] ?? '') ? args : ['list', ...args];
  // A task named first (#12, org/project#12), else the workspace's own.
  const [ref, ...words] = /^#?\d+$|[/#]/.test(rest[0] ?? '') && (action === 'list' || action === 'ls' || action === 'now' || rest.length > 1 || (flags.all && (action ?? '').endsWith('seen'))) ? rest : [undefined, ...rest];
  const target = await resolveTask(api, ref, workspace);
  const base = `/api/tasks/${encodeURIComponent(target.taskId)}/status`;
  const read = () => api.get<{ items: TodoItem[]; now?: { text: string } }>(base);
  const list = async () => (await read()).items;
  const body = async (): Promise<string | undefined> => flags['body-file']
    ? (await import('node:fs/promises')).readFile(String(flags['body-file']), 'utf8') : flags.body;
  const sectionOf = (item: TodoItem) => item.section ?? (item.owner === 'you' ? 'you' : 'work');
  const state = (item: TodoItem) => sectionOf(item) === 'work' ? STATUS_NAMES[item.status ?? 'todo'] ?? item.status
    : sectionOf(item) === 'you' ? (item.done ? '[x]' : item.dismissed || item.status === 'dropped' ? '[-]' : '[ ]')
    : item.unseen ? (item.updated ? 'Updated' : 'New') : '';
  const asked = (item: TodoItem) => [item.kind, item.waitingOn && `waiting on ${item.waitingOn}`].filter(Boolean).join(', ');
  const needId = (verb: string) => {
    if (!words[0]) throw new CliError(`usage: tavya task status ${verb} [<task>] <id>`, EXIT.usage);
    return words[0];
  };
  switch (action) {
    case 'list': case 'ls': {
      const card = await read();
      const shown = card.items.filter((item) => flags.all || !item.archived);
      const line = (item: TodoItem) => [SECTION_NAMES[sectionOf(item)]!, state(item) ?? '', item.id,
        item.kind ? `${item.title} (${asked(item)})${item.path ? ` ${api.server}${item.path}` : ''}`
          : `${item.title}${item.note ? ` — ${item.note}` : ''}${item.body ? ' …' : ''}${item.attachments?.length ? ` (${item.attachments.length} attached)` : ''}`];
      const text = [card.now?.text ? `Now: ${card.now.text}` : '', table(shown.map(line)) || 'Nothing on the Status card.'].filter(Boolean).join('\n');
      out.result(card.items, text);
      return 0;
    }
    case 'show': {
      const id = needId('show');
      const item = (await list()).find((candidate) => candidate.id === id);
      if (!item) throw new CliError(`no Status item ${id}`, EXIT.usage);
      const head = `${SECTION_NAMES[sectionOf(item)]} · ${state(item) ? `${state(item)} ` : ''}${item.title}${item.kind ? `  (${asked(item)})` : ''}${item.note ? `\n${item.note}` : ''}`;
      // Attachments open in the console (their saved copies); here, what each is.
      const attached = (item.attachments ?? []).map((a) => `- ${a.label}: ${a.kind === 'run' ? `$ ${a.command ?? ''}` : a.target ?? ''}`).join('\n');
      out.result(item, [head, item.body, attached && `Attached:\n${attached}`, item.kind && item.path ? `Answer it: ${api.server}${item.path}` : ''].filter(Boolean).join('\n\n'));
      return 0;
    }
    case 'add': {
      const title = words.join(' ').trim();
      if (!title) throw new CliError('usage: tavya task status add [<task>] <title> [--you|--info|--section <s>] [--body <markdown>]', EXIT.usage);
      const text = await body();
      const section = flags.section ?? (flags.you ? 'you' : flags.info ? 'info' : 'work');
      const item = await api.post<TodoItem>(base, { title, section, ...(text !== undefined ? { body: text } : {}) });
      out.result(item, `Added ${item.id}.`);
      return 0;
    }
    case 'edit': {
      const id = needId('edit');
      const text = await body();
      const change = { ...(flags.title !== undefined ? { title: flags.title } : {}), ...(text !== undefined ? { body: text } : {}) };
      if (!Object.keys(change).length) throw new CliError('usage: tavya task status edit [<task>] <id> [--title <title>] [--body <markdown>]', EXIT.usage);
      const item = await api.request<TodoItem>('PATCH', `${base}/${encodeURIComponent(id)}`, change);
      out.result(item, `Changed ${id}.`);
      return 0;
    }
    case 'set': {
      // tavya status set <id> working|blocked|done|dropped|todo [--note <line>] [--waits-on <id|#N>] [--by <task>]
      const [id, status] = words;
      if (!id || !status) throw new CliError('usage: tavya task status set [<task>] <id> todo|working|blocked|done|dropped [--note <line>] [--waits-on <id|#N>] [--by <#N|task id>]', EXIT.usage);
      const item = await api.request<TodoItem>('PATCH', `${base}/${encodeURIComponent(id)}`, { status,
        ...(flags.note !== undefined ? { note: flags.note } : {}), ...(flags['waits-on'] !== undefined ? { waits_on: flags['waits-on'] } : {}),
        ...(flags.by !== undefined ? { task: flags.by } : {}) });
      out.result(item, `${id}: ${STATUS_NAMES[item.status ?? ''] ?? status}.`);
      return 0;
    }
    case 'done': case 'undo': case 'rm': {
      const id = needId(action);
      const at = `${base}/${encodeURIComponent(id)}`;
      if (action === 'rm') { await api.request('DELETE', at); out.result({ deleted: id }, `Deleted ${id}.`); return 0; }
      const item = await api.request<TodoItem>('PATCH', at, { done: action === 'done' });
      out.result(item, `${action === 'done' ? 'Done' : 'Not done'}: ${id}.`);
      return 0;
    }
    case 'seen': case 'unseen': {
      // Every item named, or with --all every item new to you.
      const ids = flags.all ? (await list()).filter((item) => item.unseen).map((item) => item.id) : words;
      if (!ids.length) {
        if (flags.all) { out.result({ seen: [] }, 'Nothing new.'); return 0; }
        throw new CliError(`usage: tavya task status ${action} [<task>] <id>… | --all`, EXIT.usage);
      }
      await api.post(`${base}/seen`, { ids, seen: action === 'seen' });
      out.result({ [action]: ids }, `Marked ${ids.length} ${action === 'seen' ? 'seen' : 'new'}.`);
      return 0;
    }
    case 'now': {
      const text = words.join(' ');
      const result = await api.request<{ now: { text: string } | null }>('PUT', `${base}/now`, { text });
      out.result(result, result.now ? `Now: ${result.now.text}` : 'Now line cleared.');
      return 0;
    }
    case 'order': {
      if (!words.length) throw new CliError('usage: tavya task status order [<task>] <id>…', EXIT.usage);
      const result = await api.request<{ items: TodoItem[] }>('PUT', base, { order: words });
      out.result(result, `Reordered ${words.length} item${words.length === 1 ? '' : 's'}.`);
      return 0;
    }
    case 'dismiss': {
      // An ask through its own route (a request's Ignore, a question's Not now); a card item through the card's.
      const id = needId('dismiss');
      const item = (await list()).find((candidate) => candidate.id === id);
      if (!item) throw new CliError(`no Status item ${id}`, EXIT.usage);
      if (!item.kind) {
        await api.post(`${base}/${encodeURIComponent(id)}/dismiss`, {});
        out.result({ dismissed: id }, sectionOf(item) === 'you' ? `Dismissed ${id}.` : `Put away ${id} (for you).`);
        return 0;
      }
      if (!item.dismissRoute) throw new CliError(item.waitingOn ? `This waits on ${item.waitingOn}.` : `${id} cannot be put aside.`, EXIT.usage);
      await api.request(item.dismissRoute.method, item.dismissRoute.path, item.dismissRoute.body ?? {});
      out.result({ dismissed: id }, `${item.kind === 'question' || item.kind === 'attention' ? 'Put aside' : 'Ignored'} ${id}.`);
      return 0;
    }
    default: throw new CliError('usage: tavya task status [list|show|add|edit|set|done|undo|rm|seen|unseen|now|order|dismiss]', EXIT.usage);
  }
}

interface Bookmark { messageId: string; role: string; authorLabel: string; at: number; excerpt: string; text?: string; createdByLabel?: string; path?: string }

/** `tavya bookmark`: a task's bookmarked messages (wiki features/bookmarks) —
 * shared pins, as the console's conversation and Files show them. */
export async function bookmark(api: Api, args: string[], out: Output, flags: Record<string, any>, workspace?: Workspace): Promise<number> {
  const actions = new Set(['list', 'ls', 'show', 'add', 'rm']);
  const [action, ...rest] = actions.has(args[0] ?? '') ? args : ['list', ...args];
  // A task named first (#12, org/project#12), else the workspace's own.
  const [ref, ...words] = /^#?\d+$|[/#]/.test(rest[0] ?? '') && (action === 'list' || action === 'ls' || rest.length > 1) ? rest : [undefined, ...rest];
  const target = await resolveTask(api, ref, workspace);
  const base = `/api/tasks/${encodeURIComponent(target.taskId)}/bookmarks`;
  const named = flags.agent ?? flags.role; // `--agent`, or `--role` (its former name)
  const role = typeof named === 'string' && named ? named : 'do';
  const at = (id: string) => `${base}/${encodeURIComponent(id)}${role === 'do' ? '' : `?role=${encodeURIComponent(role)}`}`;
  const needId = (verb: string) => {
    if (!words[0]) throw new CliError(`usage: tavya bookmark ${verb} [<task>] <message-id> [--agent <name>]`, EXIT.usage);
    return words[0];
  };
  const when = (ms: number) => ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '';
  switch (action) {
    case 'list': case 'ls': {
      const { bookmarks } = await api.get<{ bookmarks: Bookmark[] }>(base);
      out.result(bookmarks, table(bookmarks.map((item) => [item.messageId, when(item.at), item.authorLabel, item.excerpt])) || 'No bookmarks.');
      return 0;
    }
    case 'show': {
      const item = await api.get<Bookmark>(at(needId('show')));
      out.result(item, [`${item.authorLabel} · ${when(item.at)}`, item.text ?? item.excerpt, item.path ? `Open: ${api.server}${item.path}` : ''].filter(Boolean).join('\n\n'));
      return 0;
    }
    case 'add': {
      const id = needId('add');
      const item = await api.post<Bookmark>(base, { messageId: id, role });
      out.result(item, `Bookmarked ${id}.`);
      return 0;
    }
    case 'rm': {
      const id = needId('rm');
      const result = await api.request<{ removed: boolean }>('DELETE', at(id));
      out.result(result, result.removed ? `Removed the bookmark on ${id}.` : `${id} was not bookmarked.`);
      return 0;
    }
    default: throw new CliError('usage: tavya bookmark [list|show|add|rm]', EXIT.usage);
  }
}

function summary(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '';
  const text = payload.text ?? payload.message ?? payload.summary ?? payload.title ?? payload.error;
  return typeof text === 'string' && text ? `  ${text.replace(/\s+/g, ' ').slice(0, 160)}` : '';
}

export function openUrl(url: string): void {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { spawn(command as string, args as string[], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref(); } catch { /* printed */ }
}

/** A terminal in the task's world (`/ws/terminal`). A signed-in CLI sends its
 * bearer; `--ticket` takes a one-time ticket copied from the console. */
export async function attach(server: string, taskId: string, credential: { token?: string; ticket?: string }): Promise<number> {
  const url = new URL('/ws/terminal', server);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('taskId', taskId);
  if (credential.ticket) url.searchParams.set('ticket', credential.ticket);
  const ws = new WebSocket(url, credential.ticket ? undefined : { headers: { authorization: `Bearer ${credential.token}` } });
  let raw = false;
  const restore = () => { if (raw && process.stdin.isTTY) process.stdin.setRawMode(false); raw = false; };
  const resize = () => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols: process.stdout.columns ?? 80, rows: process.stdout.rows ?? 24 })); };
  return new Promise((resolve) => {
    ws.addEventListener('open', () => {
      if (process.stdin.isTTY) { process.stdin.setRawMode(true); raw = true; }
      process.stdin.resume();
      process.stdin.on('data', (data) => ws.send(JSON.stringify({ type: 'input', data: data.toString() })));
      process.stdout.on('resize', resize);
      resize();
    });
    ws.addEventListener('message', (event) => {
      try { const message = JSON.parse(String(event.data)); if (message.type === 'data') process.stdout.write(message.data); } catch { /* ignore */ }
    });
    ws.addEventListener('close', (event) => {
      restore();
      process.stdout.off('resize', resize);
      process.stdin.pause();
      if (event.code !== 1000 && event.reason) process.stderr.write(`\ntavya attach: ${event.reason}\n`);
      resolve(event.code === 1000 || event.code === 1005 ? 0 : 1);
    });
    ws.addEventListener('error', (event) => { restore(); process.stderr.write(`tavya attach: ${(event as Event & { message?: string }).message ?? 'connection failed'}\n`); });
    process.on('SIGINT', () => ws.close());
    process.on('SIGTERM', () => ws.close());
    process.on('exit', restore);
  });
}

interface Forked { id: string; num?: number; fork?: { after?: string; skipped?: string[]; files?: { kind: string; at?: number; exact: boolean } } }

/** A new task whose agent remembers another's conversation: whole, or as it
 * was at one message. Starting it needs something to say, so a bare
 * `tavya fork` does not set an agent to work. `attempt`: a new attempt of
 * that task instead of a new task. */
export async function fork(api: Api, taskId: string, out: Output, options: { role?: string; at?: string; prompt?: string; draft: boolean; attempt?: boolean }): Promise<void> {
  if (!options.draft && !options.at && !options.prompt?.trim())
    throw new CliError('say what the fork should do with --prompt, or save it with --draft', EXIT.usage);
  const made = await api.post<Forked & { attemptNumber?: number }>(`/api/tasks/${encodeURIComponent(taskId)}/fork-agent`, {
    ...(options.role ? { role: options.role } : {}), ...(options.at ? { at: options.at } : {}),
    ...(options.prompt !== undefined ? { message: options.prompt } : {}), ...(options.draft ? { draft: true } : {}),
    ...(options.attempt ? { attempt: true } : {}) });
  const { fork: point } = made;
  const notes = [
    ...(point?.skipped?.length ? [`It starts after ${point.after ? `message ${point.after}` : 'nothing'}: ${point.skipped.join(', ')} left out, read in the same turn.`] : []),
    ...(point?.files && !point.files.exact ? [`Files are from ${point.files.at ? new Date(point.files.at).toLocaleString() : 'when it starts'}, after this message.`] : []),
  ];
  const what = `${made.num != null ? `#${made.num} ` : ''}${options.attempt && made.attemptNumber ? `attempt ${made.attemptNumber} ` : ''}(${made.id})`;
  out.result(made, [`${options.draft ? 'Saved draft' : 'Started'} ${what}`, ...notes].join('\n'));
}

interface Session { id?: string; exportId?: string; provider?: string; downloadable?: boolean; requiredCodexVersion?: string; filename?: string }

/** Continue one of the task's agents on this machine (or a copy of its session, `--copy`): its native
 * history goes where the provider's CLI finds sessions, then that CLI starts
 * in the workspace. The cloud conversation is never changed. */
export async function resume(api: Api, target: { taskId: string }, cwd: string, out: Output, options: { role?: string; fork: boolean; print?: boolean }): Promise<number> {
  const sessions = await api.get<Record<string, Session>>(`/api/tasks/${encodeURIComponent(target.taskId)}/sessions`);
  const entries = Object.entries(sessions).filter(([, session]) => session?.id && session.downloadable && ['claude', 'codex'].includes(session.provider ?? ''));
  const chosen = options.role ? entries.find(([role]) => role === options.role) : entries.find(([role]) => role === 'do') ?? entries[0];
  if (!chosen) throw new CliError(options.role ? `no ${options.role} conversation to resume` : 'this task has no Claude or Codex conversation to resume', EXIT.notFound);
  const [role, session] = chosen;
  const response = await api.request<Response>('GET', `/api/tasks/${encodeURIComponent(target.taskId)}/conversation.jsonl?role=${encodeURIComponent(role)}`, undefined, { raw: true });
  const history = Buffer.from(await response.arrayBuffer());
  const sessionId = session.exportId ?? session.id!;
  const real = fs.realpathSync(cwd);
  let command: string; let args: string[]; let env: NodeJS.ProcessEnv = process.env;
  if (session.provider === 'claude') {
    const home = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
    const dir = path.join(home, 'projects', real.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), history);
    command = 'claude'; args = ['--resume', sessionId, ...(options.fork ? ['--fork-session'] : [])];
  } else {
    const home = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
    const dir = path.join(home, 'sessions', 'tavya');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, (session.filename ?? `codex-${sessionId}.jsonl`).replace(/[^a-zA-Z0-9_.-]/g, '_')), history);
    command = 'npx'; args = ['--yes', '--no-audit', '--no-fund', `@openai/codex@${session.requiredCodexVersion ?? 'latest'}`, options.fork ? 'fork' : 'resume', sessionId];
    env = { ...process.env, CODEX_HOME: home };
  }
  if (options.print) { out.result({ provider: session.provider, role, sessionId, command: [command, ...args], cwd: real }, `cd ${real} && ${[command, ...args].join(' ')}`); return 0; }
  out.info(`${options.fork ? 'Continuing a copy of' : 'Resuming'} the ${role} agent's ${session.provider} conversation in ${real}`);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: real, stdio: 'inherit', env });
    child.on('error', (error) => reject((error as NodeJS.ErrnoException).code === 'ENOENT'
      ? new CliError(`${command} is not installed${session.provider === 'claude' ? ' (npm i -g @anthropic-ai/claude-code)' : ''}`) : error));
    child.on('close', (code) => resolve(code ?? 1));
  });
}
