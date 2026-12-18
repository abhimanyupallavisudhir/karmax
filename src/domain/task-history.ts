/**
 * What the search_history and read_history tools take and say (wiki
 * features/history-search), shared by the agent's tools, the MCP server and
 * the CLI. Pure: no server imports.
 */

const NOTES = 'For the task\'s working memory (its agent\'s plan and decisions), use read_working_memory or search_memory.';
export const SEARCH_HISTORY = 'Search a task\'s whole history — its conversation, its agents\' steps and tool output, every attempt, and what a fork inherited — including everything before your current session. Web-search syntax: words, "a phrase", OR, -word. Each hit has a ref for read_history. ' + NOTES;
export const READ_HISTORY = 'Read a task\'s whole history in time order (its conversation, its agents\' steps and tool output, every attempt, what a fork inherited), including everything before your current session: around a ref from search_history, from/to a time, or the last N entries. A long entry ends with the ref and offset to read on. ' + NOTES;
export const HISTORY_TASK = 'The task: its id, its number in your project ("5" or "#5"), or another project\'s as "<project>#5"; omit for your own.';
export const HISTORY_KIND = 'Only messages (the conversation) or steps (the agents\' commands, tools and their output).';

/** The route of a task's history; without a task, the caller's own. */
export function historyRoute(task: unknown, suffix: '' | '/search', query: Record<string, unknown>): string {
  const named = String(task ?? '').trim();
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  const text = params.toString();
  return `${named ? `/api/tasks/${encodeURIComponent(named)}` : '/api/agent'}/history${suffix}${text ? `?${text}` : ''}`;
}

interface Hit { ref: string; taskId: string; num?: number; attempt?: number; ts: number; kind: string; who: string; snippet: string }
interface Entry { ref: string; taskId: string; ts: number; kind: string; who: string; text: string }

const when = (ts: number) => ts > 100_000_000_000 ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : `#${ts}`;
/** Which task, for a hit of another attempt or a fork's source (its ref names the task). */
const where = (hit: Hit) => /^[me]:/.test(hit.ref) ? ''
  : hit.num != null ? ` · #${hit.num}${hit.attempt ? ` attempt ${hit.attempt}` : ''}` : ` · ${hit.taskId}`;

/** A tool's answer, as text an agent reads at a glance. */
export function historyToolAnswer(kind: 'search' | 'read', answer: unknown): string {
  if (kind === 'search') {
    const { hits, total } = (answer ?? {}) as { hits?: Hit[]; total?: number };
    if (!Array.isArray(hits)) return JSON.stringify(answer);
    if (!hits.length) return 'No matches in this history.';
    return [`${total ?? hits.length} match${(total ?? hits.length) === 1 ? '' : 'es'}${(total ?? 0) > hits.length ? `, best ${hits.length}` : ''}; read one in context with read_history(around: ref):`,
      ...hits.map((hit) => `${hit.ref} · ${when(hit.ts)}${where(hit)} · ${hit.kind === 'step' ? `step ${hit.who}` : hit.who}\n  ${hit.snippet.replace(/\s*\n\s*/g, ' ')}`)].join('\n');
  }
  const { entries, more } = (answer ?? {}) as { entries?: Entry[]; more?: { before?: boolean; after?: boolean } };
  if (!Array.isArray(entries)) return JSON.stringify(answer);
  if (!entries.length) return 'Nothing in this history there.';
  return [
    ...(more?.before ? [`[earlier entries: read_history(around: "${entries[0]!.ref}", after: 0)]`] : []),
    ...entries.map((entry) => `── ${entry.ref} · ${when(entry.ts)} · ${entry.kind === 'step' ? `step ${entry.who}` : entry.who}\n${entry.text}`),
    ...(more?.after ? [`[later entries: read_history(around: "${entries[entries.length - 1]!.ref}", before: 0)]`] : []),
  ].join('\n');
}
