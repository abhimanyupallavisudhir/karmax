/**
 * A task's own version of the wiki and of Files (wiki features/project-files
 * § Views, features/agent-links § Task links): one rule, shared by every place
 * tavya names a task's branch — the Wiki and Files branch pickers, their API
 * (`GET …/wiki/refs`, `GET …/files/views`), and a link an agent wrote without
 * naming a branch (`?from=<task>`), which opens on the writer's branch while
 * that branch can still be opened and has not landed.
 *
 * Every attempt of a task (retries and parallel attempts: task_intents, each
 * attempt a task row with its own world and branch) is its own view, labelled
 * `#123 · attempt 2` when the task has several, the principal attempt first.
 * An attempt whose world was released (deleted, or merged and cleaned up) is
 * left out: a view listed here always opens.
 */
import fs from 'node:fs';
import type { Store } from '../store/db.js';
import type { TaskRecord } from '../domain/types.js';
import { worldRepos, type WorldHandle } from '../world/types.js';

export type TaskViewSurface = 'wiki' | 'files';

export interface TaskBranchView {
  /** The attempt's own task id. */
  id: string;
  num?: number;
  /** Its attempt number, when its task has several attempts. */
  attempt?: number;
  /** Whether it is its task's principal attempt (the one the task list shows). */
  principal: boolean;
  /** What `?task=` (and `?from=`) takes for it: the number for the principal, the id for another attempt. */
  key: string;
  /** `#123`, or `#123 · attempt 2`. */
  label: string;
  title: string;
  /** Its world's branch. */
  branch: string;
  status: string;
  /** Its world's state (`ready` while it runs). */
  state?: string;
  /** It has landed: its links open on the default branch. */
  merged: boolean;
}

/** What one attempt's view is read from: its world, if it has one, and that world's state. */
export interface TaskWorld { task: TaskRecord; handle: WorldHandle; state?: string }

/** Whether an attempt's view opens on a surface. A list asks it of every
 * attempt, so the lists' rules answer from what the server already holds; a
 * single view may also look further (the wiki: its repository's remote). */
export type ViewOpens = (world: TaskWorld) => boolean | Promise<boolean>;

/** Files reads a task's world live while it runs, else as it was last saved:
 *  either way only until the world is released. */
export const filesViewOpens: ViewOpens = ({ state }) => state !== undefined && state !== 'released';

/** The wiki reads a task's wiki checkout (live, or from its last save) until
 *  its world is released, and after that its branch while the wiki repository
 *  still has it: the canonical one (`branches`: projectWikiBranches), or, for
 *  one view, its remote (`remoteHas`: a cloud task's branch reaches only
 *  GitHub, or tavya's own Git host, when it is published). */
export function wikiViewOpens(branches: readonly string[], remoteHas?: (branch: string) => Promise<boolean>): ViewOpens {
  return ({ handle, state }) => {
    const repo = worldRepos(handle).find((candidate) => candidate.role === 'project-wiki');
    if (repo && (fs.existsSync(repo.root) || (state !== undefined && state !== 'released'))) return true;
    const branch = wikiBranchOf(handle);
    if (branches.includes(branch)) return true;
    return remoteHas ? remoteHas(branch) : false;
  };
}

/** The branch a task's world keeps its project-wiki checkout on. */
export function wikiBranchOf(handle: WorldHandle): string {
  return worldRepos(handle).find((candidate) => candidate.role === 'project-wiki')?.branch ?? handle.branch;
}

export function taskViewLabel(num: number | undefined, attempt?: number): string {
  return `#${num ?? '–'}${attempt ? ` · attempt ${attempt}` : ''}`;
}

/** The task has landed (done, or its pull request merged): links to its pages open on the default branch. */
export function taskLanded(task: Pick<TaskRecord, 'lastView'>): boolean {
  return task.lastView?.status === 'done' || task.lastView?.pr?.merged === true;
}

async function taskWorld(store: Store, task: TaskRecord): Promise<TaskWorld | undefined> {
  const handle = ((await store.currentWorld(task.id)) ?? task.lastView?.world) as WorldHandle | undefined;
  if (!handle?.branch) return undefined;
  return { task, handle, state: await store.worldState(handle.id) };
}

function viewOf(world: TaskWorld, principal: boolean, attempts: number): TaskBranchView {
  const { task, handle, state } = world;
  const attempt = attempts > 1 ? task.attemptNumber ?? 1 : undefined;
  return {
    id: task.id, ...(task.num != null ? { num: task.num } : {}), ...(attempt ? { attempt } : {}), principal,
    key: principal && task.num != null ? String(task.num) : task.id,
    label: taskViewLabel(task.num, attempt), title: task.title, branch: handle.branch,
    status: task.lastView?.status ?? (task.params.draft ? 'draft' : 'queued'),
    ...(state ? { state } : {}), merged: taskLanded(task),
  };
}

/**
 * Every attempt of the project's tasks whose view opens on a surface: newest
 * task first, each task's principal attempt first, then its others in the
 * order they were made. At most `limit` views.
 */
export async function listTaskBranchViews(store: Store, projectId: string, opens: ViewOpens,
  { limit = Infinity }: { limit?: number } = {}): Promise<TaskBranchView[]> {
  const groups = new Map<string, Array<TaskRecord & { otherAttempt?: boolean }>>();
  for await (const page of store.taskReadPages(projectId, { attempts: true, includeArchived: true }))
    for (const task of page) {
      const intent = task.intentId ?? task.id;
      groups.set(intent, [...(groups.get(intent) ?? []), task]);
    }
  const ordered = [...groups.values()]
    .map((attempts) => attempts.sort((a, b) => Number(!!a.otherAttempt) - Number(!!b.otherAttempt) || (a.attemptNumber ?? 1) - (b.attemptNumber ?? 1)))
    .sort((a, b) => (b[0]!.num ?? 0) - (a[0]!.num ?? 0));
  const views: TaskBranchView[] = [];
  for (const attempts of ordered) {
    for (const task of attempts) {
      if (views.length >= limit) return views;
      const world = await taskWorld(store, task);
      if (world && await opens(world)) views.push(viewOf(world, !task.otherAttempt, attempts.length));
    }
  }
  return views;
}

/** One attempt's view, by its task record; undefined when it does not open. */
export async function taskBranchView(store: Store, task: TaskRecord, opens: ViewOpens): Promise<TaskBranchView | undefined> {
  const world = await taskWorld(store, task);
  if (!world || !(await opens(world))) return undefined;
  const [group, summary] = await Promise.all([store.attemptPrincipalState(task.id), store.attemptSummary(task.id)]);
  return viewOf(world, !group || group.principalAttemptId === task.id, summary?.attempts ?? 1);
}

/** How `?task=` / `?from=` name an attempt: its task's number when it is the principal, else its own id. */
export async function attemptKey(store: Store, task: TaskRecord): Promise<string> {
  if (task.num == null) return task.id;
  const group = await store.attemptPrincipalState(task.id);
  return !group || group.principalAttemptId === task.id ? String(task.num) : task.id;
}

/** The task a `?task=` / `?from=` key names in a project: a number is the
 * task (its principal attempt), an id that attempt; `#123` reads as 123.
 * `attempt` picks another attempt of the same task by its number. */
export async function projectTaskByKey(store: Store, projectId: string, key: string, attempt?: number): Promise<TaskRecord | undefined> {
  const named = String(key).trim().replace(/^#/, '');
  const task = /^\d+$/.test(named) ? await store.getTaskByNum(projectId, Number(named)) : await store.getTask(named);
  if (!task || task.projectId !== projectId) return undefined;
  if (attempt === undefined || (task.attemptNumber ?? 1) === attempt) return task;
  const other = (await store.attemptsOf(task.id)).find((candidate) => (candidate.attemptNumber ?? 1) === attempt);
  return other && other.projectId === projectId ? other : undefined;
}

/**
 * Where a link written by task `key` without a branch opens: that attempt's
 * view while it opens and the task has not landed, else nothing (the default
 * branch). Resolved whenever the link is followed, never stored.
 */
export async function linkedTaskView(store: Store, projectId: string, key: string, opens: ViewOpens): Promise<TaskBranchView | undefined> {
  const task = await projectTaskByKey(store, projectId, key);
  if (!task || taskLanded(task)) return undefined;
  const view = await taskBranchView(store, task, opens);
  return view && !view.merged ? view : undefined;
}
