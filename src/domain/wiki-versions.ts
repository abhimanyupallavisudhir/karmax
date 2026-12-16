/**
 * Reading another task's version of the project wiki (Memory) from the agent tools
 * (read_memory, search_memory; formerly read_wiki, search_wiki): the same `task` / `attempt` the wiki API takes
 * (`?task=` — a task's number or an attempt's id — and `?attempt=`), resolved
 * by the shared rule in src/platform/task-branch-views.ts.
 *
 * Pure (no Node imports): the in-world tools and the MCP servers share it.
 */

export const WIKI_TASK_DESCRIPTION = 'Another task\'s version of the project Memory, with its unmerged edits (live while it runs, else as last saved or as published): '
  + 'its number ("1099") or id. Omit for your own task\'s version.';
export const WIKI_ATTEMPT_DESCRIPTION = 'With task: which of its attempts (1, 2, …); default its principal attempt.';

/** The query string a tool call's `task` / `attempt` add to a wiki request (with its leading `&`). */
export function wikiVersionQuery(args: { task?: unknown; attempt?: unknown } | undefined): string {
  const task = args?.task === undefined || args.task === null ? '' : String(args.task).trim();
  if (!task) return '';
  const attempt = Number(args?.attempt);
  return `&task=${encodeURIComponent(task)}${Number.isInteger(attempt) && attempt > 0 ? `&attempt=${attempt}` : ''}`;
}

/** A wiki answer as a tool gives it: a task's version that is gone is said
 * first, in plain words, so the agent cannot take the default branch for it. */
export function wikiToolAnswer(answer: unknown): string {
  const notice = (answer as { view?: { gone?: unknown; notice?: unknown } } | undefined)?.view;
  // An agent reads a stored `memory` entry as what it is called now: a fact.
  const text = JSON.stringify(answer, (key, value) => (key === 'kind' && value === 'memory' ? 'fact' : value));
  return notice?.gone && typeof notice.notice === 'string' ? `${notice.notice}.\n${text}` : text;
}
