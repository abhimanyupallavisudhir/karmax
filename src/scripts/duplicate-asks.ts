/**
 * Read-only: the copies of a question every organization's tasks fold as
 * Replaced (wiki features/task-status § One copy of a question), per
 * organization, project and task — and, with the rule an installation still
 * runs copied beside this one as `src/domain/task-asks-before.ts`, how many of
 * them that rule drew as live forms instead.
 *
 * Nothing is written, and nothing needs to be: "Replaced" is read from each
 * task's conversation whenever its card is read (a new re-ask stores nothing
 * either), so applying the rule to old copies is deploying it. This is its
 * dry run, and its check afterwards. It also checks what the rule must never
 * do: replace an answered copy, replace by a copy that is not later, or close
 * the last copy of a question.
 *
 *   npx tsx src/scripts/duplicate-asks.ts            (KARMAX_DATABASE_URL, else $KARMAX_HOME's SQLite, read-only)
 *
 * Prints JSON: totals, then each organization with its tasks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, hydrateSecretFiles } from '../config/deployment.js';
import { openSqlDatabase } from '../store/sql.js';
import { askClosuresKey, conversationAsks, readAskClosures, type TodoAsk } from '../domain/task-asks.js';
import { formFences, parseForm } from '../domain/message-forms.js';
import type { Message, TaskView } from '../domain/types.js';

hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
const p = paths();
try { hydrateSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']); } catch { /* SQLite */ }
const db = openSqlDatabase(process.env.KARMAX_DATABASE_URL ?? path.join(p.state, 'karmax.db'), { readOnly: !process.env.KARMAX_DATABASE_URL });

type Rule = typeof conversationAsks;
// The rule before this release, where an installation still runs it.
const before = await import('../domain/task-asks-before.js' as string).then((m) => m.conversationAsks as Rule, () => undefined);

interface TaskCopies { id: string; task: string; replaced: number; newlyReplaced?: number; openNow: number; problems: string[] }
interface OrganizationCopies { organization: string; tasks: number; copiesReplaced: number; newlyReplaced?: number; list: TaskCopies[] }

/** One task's copies under `rule`, and under `previous` if given. */
function taskCopies(view: Pick<TaskView, 'messages' | 'waitingFor' | 'status'>, closed: ReturnType<typeof readAskClosures>,
  rule: Rule, previous?: Rule): Omit<TaskCopies, 'id' | 'task'> | undefined {
  const input = { messages: view.messages ?? [], waitingFor: view.waitingFor, status: view.status ?? 'active' };
  const asks = rule(input, { closed });
  const copies = asks.filter((ask) => ask.replaced && !ask.done);
  if (!copies.length) return undefined;
  const earlier = previous ? new Set(previous(input, { closed }).filter((ask) => ask.replaced).map((ask) => ask.id)) : undefined;
  return { replaced: copies.length, ...(earlier ? { newlyReplaced: copies.filter((ask) => !earlier.has(ask.id)).length } : {}),
    openNow: asks.filter((ask) => !ask.done && !ask.replaced && !ask.withdrawn && !ask.dismissed).length, problems: problems(view.messages ?? [], asks) };
}

/** What must never happen: an answered copy replaced, a copy replaced by one not after it, the last copy closed. */
function problems(messages: readonly Message[], asks: readonly TodoAsk[]): string[] {
  const when = new Map<string, number>();
  for (const m of messages) {
    if (m.role !== 'agent' || typeof m.text !== 'string') continue;
    formFences(m.text.replace(/\r\n?/g, '\n')).forEach((fence, index) => { if (parseForm(fence.source).form) when.set(`form:${m.id}:${index}`, m.ts); });
    if (m.asks) when.set(`question:${m.id}`, m.ts);
  }
  const byId = new Map(asks.map((ask) => [ask.id, ask]));
  const found: string[] = [];
  for (const ask of asks) {
    if (!ask.replaced) continue;
    if (ask.done) found.push(`${ask.id}: answered, and Replaced`);
    // Its asker's own `replaces`/withdraw_ask has no `by` to check.
    const by = ask.replaced.by;
    if (!by) continue;
    if (!when.has(by) || when.get(by)! < (when.get(ask.id) ?? 0)) found.push(`${ask.id}: replaced by ${by}, which is not a later ask`);
    if (byId.get(by)?.replaced) found.push(`${ask.id}: replaced by ${by}, itself Replaced (no current copy)`);
  }
  return found;
}

/** Every organization's copies (a task whose view is unreadable or settled has none open). */
async function duplicateAsks(rule: Rule = conversationAsks, previous: Rule | undefined = before) {
  const rows = await db.prepare(`SELECT t.id AS id, t.num AS num, t.lastView AS lastView, t.conversation AS conversation,
      p.name AS projectName, o.slug AS organizationSlug, o.name AS organizationName
    FROM tasks t LEFT JOIN projects p ON p.id = t.projectId LEFT JOIN organizations o ON o.id = p.organizationId
    WHERE t.lastView IS NOT NULL`).all() as Array<{ id: string; num?: number | null; lastView: string; conversation?: string | null;
      projectName?: string | null; organizationSlug?: string | null; organizationName?: string | null }>;
  const organizations = new Map<string, OrganizationCopies>();
  for (const row of rows) {
    let view: TaskView;
    try { view = { ...(row.conversation ? JSON.parse(row.conversation) : {}), ...JSON.parse(row.lastView) }; } catch { continue; }
    if (view.status === 'done' || view.status === 'cancelled') continue;
    const closedRaw = await db.prepare('SELECT v FROM kv WHERE k = ?').get(askClosuresKey(row.id)) as { v?: string } | undefined;
    const closed = readAskClosures(closedRaw?.v ? JSON.parse(closedRaw.v) : undefined);
    const copies = taskCopies(view, closed, rule, previous);
    if (!copies) continue;
    const organization = row.organizationSlug ?? row.organizationName ?? '(none)';
    const entry = organizations.get(organization) ?? { organization, tasks: 0, copiesReplaced: 0, ...(previous ? { newlyReplaced: 0 } : {}), list: [] };
    entry.tasks++;
    entry.copiesReplaced += copies.replaced;
    if (entry.newlyReplaced !== undefined) entry.newlyReplaced += copies.newlyReplaced ?? 0;
    entry.list.push({ id: row.id, task: `${row.projectName ?? '?'} #${row.num ?? '?'}`, ...copies });
    organizations.set(organization, entry);
  }
  const list = [...organizations.values()].sort((a, b) => b.copiesReplaced - a.copiesReplaced);
  for (const entry of list) entry.list.sort((a, b) => b.replaced - a.replaced);
  const sum = (key: 'tasks' | 'copiesReplaced' | 'newlyReplaced') => list.reduce((total, entry) => total + (entry[key] ?? 0), 0);
  return { tasksRead: rows.length, tasksWithCopies: sum('tasks'), copiesReplaced: sum('copiesReplaced'),
    ...(previous ? { newlyReplaced: sum('newlyReplaced') } : {}),
    problems: list.flatMap((entry) => entry.list.flatMap((task) => task.problems.map((problem) => `${entry.organization} ${task.task}: ${problem}`))),
    organizations: list };
}

console.log(JSON.stringify(await duplicateAsks(), null, 2));
await db.close?.();
