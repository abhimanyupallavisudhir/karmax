/**
 * A task's title is manual or automatic (wiki features/task-titles). A title
 * someone gave — a person in the title field, an agent or the API passing
 * `title` — is manual and nothing renames it. Otherwise the task is named by
 * `derivedTitle` (web/task-title.js, the console's title field runs the same
 * function): a fork "Fork of #3: Its title", a co-ordinator by its role, else
 * the first words of its prompt. An unstarted task's automatic title follows
 * every edit of its prompt (SPEC §10).
 */
import '../../web/task-title.js'; // sets globalThis.TavyaTaskTitle, as in the console
import { rolePromptMarkerFor } from './coordinator.js';
import { hasTemplate } from './project-events.js';
import { STORE_TASKS } from './task-store.js';
import { normalizeTriggers, type TaskTrigger } from './triggers.js';

/** A task whose agent a task forks, as its automatic title names it. */
export interface ForkSource { num?: number | null; title?: string | null }
interface TaskTitles {
  UNTITLED_TASK: string;
  COORDINATOR_TITLE: string;
  forkSourceId(params: Record<string, unknown> | undefined): string | undefined;
  derivedTitle(params: { prompt?: unknown; command?: unknown } | undefined, context?: { rolePrompt?: boolean; forkOf?: ForkSource }): string;
}
const shared = (globalThis as unknown as { TavyaTaskTitle: TaskTitles }).TavyaTaskTitle;
export const { UNTITLED_TASK, COORDINATOR_TITLE } = shared;
/** The task whose agent this task's main agent continues (a fork), if any. */
export const forkSourceId = (params: Record<string, unknown> | undefined): string | undefined => shared.forkSourceId(params);
const MAX_TITLE = 80;
/** The longest title kept; longer ones are cut (lists truncate far sooner). */
export const MAX_GIVEN_TITLE = 300;

type TitleSource = { prompt?: unknown; command?: unknown; coordinator?: unknown } | undefined;

/** The automatic title for these params; `forkOf` is the task its main agent forks, if any. */
export function derivedTaskTitle(params: TitleSource, forkOf?: ForkSource | null): string {
  // Its role says what it is, not what it asks.
  const rolePrompt = !!params?.coordinator && !!rolePromptMarkerFor(params.prompt);
  return shared.derivedTitle(params, { rolePrompt, ...(forkOf ? { forkOf } : {}) });
}

/** A title someone gave, as stored: whitespace collapsed, one line, at most
 *  MAX_GIVEN_TITLE characters; undefined for none (the task is then named automatically). */
export function givenTaskTitle(title: unknown): string | undefined {
  if (typeof title !== 'string') return undefined;
  const line = title.replace(/\s+/g, ' ').trim();
  return line ? line.slice(0, MAX_GIVEN_TITLE).trimEnd() : undefined;
}

/** How a task is named, and the triggers a title with `{{…}}` moved to. */
export interface TaskNaming { title: string; manual: boolean; triggers?: TaskTrigger[] }

/**
 * What a title someone gave means (task #1397). With `{{…}}` placeholders, on
 * a task an event trigger starts, it is how that trigger titles each run it
 * starts (`EventTrigger.title`, filled from the event: "Fix: {{summary}}"),
 * never a name for the task itself, which a list would show as written: the
 * task keeps a name someone gave it, else is called by its Task store item
 * ("Fix reported errors"), else automatically. Anywhere else braces are words.
 * It titles the event triggers that have no run title of their own, or with
 * `retitleRuns` (a rename says so) every one.
 */
export function taskNaming(given: string | undefined, params: TitleSource & Record<string, unknown>,
  current?: { title: string; titleManual?: boolean }, forkOf?: ForkSource | null, retitleRuns = false): TaskNaming {
  if (!given) return { title: derivedTaskTitle(params, forkOf), manual: false };
  const triggers = normalizeTriggers(params);
  if (!hasTemplate(given) || !triggers.some((trigger) => trigger.kind === 'event')) return { title: given, manual: true };
  const titled = triggers.map((trigger) => trigger.kind === 'event' && (retitleRuns || !trigger.title) ? { ...trigger, title: given } : trigger);
  if (current && current.titleManual !== false && current.title && !hasTemplate(current.title))
    return { title: current.title, manual: true, triggers: titled };
  const storeName = STORE_TASKS.find((entry) => entry.id === params.template)?.name;
  return storeName ? { title: storeName, manual: true, triggers: titled } : { title: derivedTaskTitle(params, forkOf), manual: false, triggers: titled };
}

/** The rule before 2026-11: the raw first line of the prompt (else command),
 *  "Task" when that line was empty. Titles it derived still count as derived. */
function legacyDerivedTitle(params: TitleSource): string {
  const text = String(params?.prompt ?? params?.command ?? 'Task');
  return (text.split('\n')[0] ?? 'Task').slice(0, MAX_TITLE) || 'Task';
}

/**
 * Whether `title` is the one these params name the task by, rather than one
 * given to it — how tasks stored before titles were marked manual are read
 * (`tasks.titleManual`, migrated once): today's rule, the rule before 2026-11,
 * and a fork's former "Fork of #3 do".
 */
export function isDerivedTaskTitle(title: string, params: TitleSource & Record<string, unknown>, forkOf?: ForkSource | null): boolean {
  if (title === derivedTaskTitle(params, forkOf) || title === legacyDerivedTitle(params)) return true;
  return !!forkSourceId(params) && /^Fork of #\S+ [\w-]+$/.test(title);
}

