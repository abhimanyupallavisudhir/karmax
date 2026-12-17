/**
 * What agents are told about Memory (an organization's or project's shared
 * skills & facts, stored as its wiki) and an agent's working memory (its
 * Notes page, tasks/<num>/notes): one wording for every surface — the
 * function tools (src/agent/tools.ts) and the MCP servers (src/platform/mcp.ts).
 *
 * "Memory" alone always means the shared store; "working memory" always means
 * one agent's own. The tools' former names stay callable for ever (running
 * sessions and saved prompts know them) but no prompt names them.
 *
 * Pure (no Node imports): the in-world tools and the MCP servers share it.
 */

/** Each former tool name and the name it now has. */
export const MEMORY_TOOL_ALIASES = {
  read_wiki: 'read_memory',
  search_wiki: 'search_memory',
  read_notes: 'read_working_memory',
  update_notes: 'update_working_memory',
} as const;

export type FormerMemoryTool = keyof typeof MEMORY_TOOL_ALIASES;

/** A former name's whole description where a surface must list it (MCP): one line. */
export const formerNameDescription = (former: FormerMemoryTool): string => `Former name of ${MEMORY_TOOL_ALIASES[former]}.`;

export const READ_MEMORY_DESCRIPTION = 'Navigate an organization\'s or project\'s Memory (skills, facts, prompts). No path → the full table of contents (this also expands any [more…] fold); a section path → that section listed in full; a skill or fact path → its complete markdown plus attached files. Your prompt names the scope ids that apply to your task. A project\'s Memory is read as your task has it; pass task to read another task\'s unmerged pages (e.g. a task you review).';

export const SEARCH_MEMORY_DESCRIPTION = 'Grep every page of an organization\'s or project\'s Memory with a case-insensitive regular expression; returns file:line matches. Works from any world, including cloud sandboxes. Pass task to search another task\'s version of the project Memory.';

export const MEMORY_PATH_DESCRIPTION = 'Folder path of a section, skill or fact; omit for the full table of contents.';

export const READ_WORKING_MEMORY_DESCRIPTION = 'Read a task\'s working memory: one agent\'s own plan, open threads, decisions and how-tos (not the shared skills and facts of Memory). It is kept as the page tasks/<num>/notes of the project\'s Memory (an agent called in with @ keeps its own, tasks/<num>/notes-agent-N), always as the main branch has it. Returns the markdown, its revision (what a whole rewrite names) and the task\'s pages. Defaults to your own task and your own working memory.';

export const UPDATE_WORKING_MEMORY_DESCRIPTION = 'Write your working memory, saved at once to the main branch of the project\'s Memory (no pull request; every version kept in its history; people read and can edit it too). Prefer edits: [{old, new}], each replacing text found exactly once in it as it is now. To replace it whole, send content with base_revision (the revision you read; "" when it is empty): refused if someone changed it since. Keep in it what a fresh session would otherwise lose (at most 64000 characters): instructions, preferences and promises from people (who, when), facts to act on, the plan, open threads and why they wait.';

export const WORKING_MEMORY_AGENT_DESCRIPTION = 'Whose working memory: do (the main agent) or agent-1, …; omit for your own.';

export const WORKING_MEMORY_CONTENT_DESCRIPTION = 'The whole working memory (markdown, no frontmatter).';

export const LONG_RUNNING_DESCRIPTION = 'Switch your task to (or from) long-running mode: you then work from your working memory and the Status card, and when your session grows large or sits idle past its cache your next turn starts a fresh session given your working memory, the Status card, the last few exchanges word for word and the new messages, instead of one ever-growing session. Use it when the work spans days or many turns, or your context was compacted. Pass working_memory when switching on, written from everything you know now (instructions, preferences and promises from people, facts to act on, the plan, open threads and why they wait), unless you already keep it.';

export const LONG_RUNNING_WORKING_MEMORY_DESCRIPTION = 'Your working memory in full (markdown); replaces what is there.';

export const MEMORY_CONTEXT_DESCRIPTION = 'Memory pages to inline into the new task\'s context, as `[[proj:…]]`/`[[org:…]]` references — a page ([[proj:guides/deploy]]), a whole label ([[proj:tag:security]]), or a folder ([[proj:runbooks/*]]). Omit to inherit the `default`-labelled pages; pass [] for none.';

/** The pages a create_task call names, whichever name it used (`wiki_context` / `wikiContext` are the former ones). */
export function memoryContextOf(args: Record<string, unknown> | undefined): unknown {
  return args?.memory_context ?? args?.memoryContext ?? args?.wiki_context ?? args?.wikiContext;
}

/** long_running's working memory, whichever name it used (`notes` is the former one). */
export function workingMemoryArg(args: Record<string, unknown> | undefined): unknown {
  return args?.working_memory ?? args?.notes;
}

/**
 * The API's Memory routes are its wiki routes under their new name:
 * `/api/{organizations|projects}/:id/memory[/…]` is `/api/…/:id/wiki[/…]` and
 * `/api/tasks/:id/working-memory` is `/api/tasks/:id/agent-notes`. The gateway
 * routes every request (and every path my_authorization explains) by this one
 * rewrite, so both names reach the same handler under the same capability.
 */
export function canonicalApiPath(pathname: string): string {
  const memory = /^\/api\/(organizations|projects)\/([^/]+)\/memory(\/.*)?$/.exec(pathname);
  if (memory) return `/api/${memory[1]}/${memory[2]}/wiki${memory[3] ?? ''}`;
  const working = /^\/api\/tasks\/([^/]+)\/working-memory$/.exec(pathname);
  if (working) return `/api/tasks/${working[1]}/agent-notes`;
  return pathname;
}

/**
 * The kind an entry is stored as, from what a write names. A fact is stored as
 * it always was — a MEMORY.md page, `kind: "memory"` in the API's answers — so
 * every `*-wiki` repository, older release and client reads it unchanged;
 * only what people and agents read calls it a fact. Writes accept both names.
 */
export function storedEntryKind(kind: unknown): 'skill' | 'memory' {
  return kind === 'fact' || kind === 'memory' ? 'memory' : 'skill';
}

/** What people and agents call a stored kind: a MEMORY.md page is a fact. */
export const entryKindLabel = (kind: string | undefined): string => (kind === 'memory' ? 'fact' : kind ?? '');

/**
 * Default texts written into stored prompts and pages (the autonomy page, a
 * judge's prompt) as they read before Memory was named: what an untouched copy
 * still says, so the checks that upgrade untouched copies recognise it. Each
 * pair is [as it reads now, as it read].
 */
const BEFORE_MEMORY: ReadonlyArray<[RegExp, string]> = [
  [/the goals in Memory and/g, 'the goals in this wiki and'],
  [/record the ones that matter in Memory\./g, 'record the ones that matter in the wiki.'],
  [/record it in Memory for the co-ordinator/g, 'record it in the wiki for the co-ordinator'],
  [/Leave what the next agent needs in Memory,/g, 'Leave what the next agent needs in the wiki,'],
  [/\(its Memory, the co-ordinator's plan\)/g, "(the wiki, the co-ordinator's plan)"],
  [/Follow the "Autonomous (\w+)" page of Memory\./g, 'Follow the wiki\'s "Autonomous $1" page.'],
  [/\(its Memory, its plan\)/g, '(its wiki, its plan)'],
];
export const beforeMemoryWording = (text: string): string => BEFORE_MEMORY.reduce((out, [now, before]) => out.replace(now, before), text);
