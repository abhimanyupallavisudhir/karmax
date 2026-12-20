/**
 * Questions the earlier rule hid from people (task #1361, wiki
 * features/task-status § One copy of a question): before
 * ASKS_STAY_OPEN_FROM, a question closed as *superseded* once anyone spoke
 * after it and an agent answered — and the copies it had replaced stayed
 * Replaced by it, an ask no list showed. Per organization and live task:
 *
 * - `danglingReplaced`: asks Replaced by an ask the card does not list;
 * - `hidden`: forms nobody answered that no list shows (superseded);
 * - `reopened`: what the repair would list open (the same rule as asks from
 *   ASKS_STAY_OPEN_FROM on, applied from `--since`): each question's latest
 *   copy, its earlier copies Replaced by it.
 *
 *   npx tsx src/scripts/hidden-asks.ts [--days 60] [--tasks id,id]            (read-only)
 *   npx tsx src/scripts/hidden-asks.ts --days 60 --tasks id,id --apply        (the repair)
 *
 * `--apply` writes `openFrom` (now − days) into each listed task's record
 * (kv `todo-asks-closed:<task>`, its closures kept): from then on its card
 * reads those questions open. Nothing else changes, and deleting `openFrom`
 * undoes it. Without `--tasks` it applies to every task that would reopen one.
 * KARMAX_DATABASE_URL, else $KARMAX_HOME's SQLite (read-only unless --apply).
 */
import { creatorChain, type CreatorLink } from '../domain/creator-chain.js';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, loadSecretFiles } from '../config/deployment.js';
import { openSqlDatabase } from '../store/sql.js';
import { answersForm, askClosuresKey, askOpen, conversationAsks, messageOrigin, readAskClosures, readAsksOpenFrom, type TodoAsk } from '../domain/task-asks.js';
import { formFences, parseForm } from '../domain/message-forms.js';
import type { TaskView } from '../domain/types.js';

const { values: args } = parseArgs({ options: { days: { type: 'string', default: '60' }, tasks: { type: 'string' }, apply: { type: 'boolean', default: false } } });
const since = Date.now() - Number(args.days) * 86_400_000;
const only = args.tasks ? new Set(args.tasks.split(',').map((id) => id.trim()).filter(Boolean)) : undefined;

hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
const p = paths();
try { await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']); } catch { /* SQLite */ }
const db = openSqlDatabase(process.env.KARMAX_DATABASE_URL ?? path.join(p.state, 'karmax.db'), { readOnly: !args.apply && !process.env.KARMAX_DATABASE_URL });

interface TaskHidden { id: string; task: string; danglingReplaced: string[]; hidden: string[]; reopened: string[] }

const rows = await db.prepare(`SELECT t.id AS id, t.num AS num, t.lastView AS lastView, t.conversation AS conversation, t.parentTaskId AS parentTaskId, t.createdBy AS createdBy,
    p.name AS projectName, o.slug AS organizationSlug FROM tasks t LEFT JOIN projects p ON p.id = t.projectId
    LEFT JOIN organizations o ON o.id = p.organizationId WHERE t.lastView IS NOT NULL`).all() as Array<{ id: string; num?: number | null; lastView: string;
      conversation?: string | null; parentTaskId?: string | null; createdBy?: string | null; projectName?: string | null; organizationSlug?: string | null }>;
const organizations = new Map<string, TaskHidden[]>();
const applied: string[] = [];
for (const row of rows) {
  if (only && !only.has(row.id)) continue;
  let view: TaskView;
  try { view = { ...(row.conversation ? JSON.parse(row.conversation) : {}), ...JSON.parse(row.lastView) }; } catch { continue; }
  if (view.status === 'done' || view.status === 'cancelled') continue;
  const raw = await db.prepare('SELECT v FROM kv WHERE k = ?').get(askClosuresKey(row.id)) as { v?: string } | undefined;
  const record = raw?.v ? JSON.parse(raw.v) as Record<string, unknown> : undefined;
  const closed = readAskClosures(record);
  const input = { messages: view.messages ?? [], waitingFor: view.waitingFor, status: view.status ?? 'active' };
  // As KarmaxApi.todoAsks: its parent and the tasks above it by who created it answer its questions.
  let creator: { kind?: string; taskId?: string } = {};
  try { creator = row.createdBy ? JSON.parse(row.createdBy) : {}; } catch { /* none */ }
  const chain = await creatorChain({ id: row.id, createdBy: creator as CreatorLink['createdBy'] }, async (id) => {
    const above = await db.prepare('SELECT id, createdBy FROM tasks WHERE id = ?').get(id) as { id: string; createdBy?: string | null } | undefined;
    return above ? { id: above.id, createdBy: above.createdBy ? JSON.parse(above.createdBy) as CreatorLink['createdBy'] : undefined } : undefined;
  });
  const answeringTasks = [row.parentTaskId, ...chain.map((above) => above.id)].filter((id): id is string => !!id && id !== row.id);
  const now = conversationAsks(input, { closed, answeringTasks, ...(readAsksOpenFrom(record) !== undefined ? { openFrom: readAsksOpenFrom(record) } : {}) });
  const listed = new Map(now.map((ask) => [ask.id, ask]));
  const recent = (ask: Pick<TodoAsk, 'createdAt'>) => ask.createdAt >= since;
  const danglingReplaced = now.filter((ask) => recent(ask) && !ask.done && ask.replaced?.by && !listed.has(ask.replaced.by)).map((ask) => ask.id);
  // Forms no list shows that no later message answers (one answered while superseded is not listed either).
  const messages = view.messages ?? [];
  const hidden = messages.flatMap((m, at) => m.role !== 'agent' || typeof m.text !== 'string' || m.ts < since ? []
    : formFences(m.text.replace(/\r\n?/g, '\n')).flatMap((fence, index) => {
      const form = parseForm(fence.source).form;
      const id = `form:${m.id}:${index}`;
      if (!form || listed.has(id)) return [];
      return messages.slice(at + 1).some((later) => messageOrigin(later) === 'person' && answersForm(form, later.text ?? '')) ? [] : [id];
    }));
  const repaired = conversationAsks(input, { closed, answeringTasks, openFrom: Math.min(since, readAsksOpenFrom(record) ?? Infinity) });
  const reopened = repaired.filter((ask) => askOpen(ask) && !(listed.get(ask.id) && askOpen(listed.get(ask.id)!))).map((ask) => ask.id);
  if (!danglingReplaced.length && !hidden.length && !reopened.length) continue;
  const organization = row.organizationSlug ?? '(none)';
  const list = organizations.get(organization) ?? organizations.set(organization, []).get(organization)!;
  list.push({ id: row.id, task: `${row.projectName ?? '?'} #${row.num ?? '?'}`, danglingReplaced, hidden, reopened });
  if (args.apply && reopened.length) {
    const next = JSON.stringify({ ...record, items: record?.items ?? {}, openFrom: since });
    if (raw) await db.prepare('UPDATE kv SET v = ? WHERE k = ?').run(next, askClosuresKey(row.id));
    else await db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(askClosuresKey(row.id), next);
    applied.push(row.id);
  }
}
const all = [...organizations.values()].flat();
const total = (key: 'danglingReplaced' | 'hidden' | 'reopened') => all.reduce((sum, task) => sum + task[key].length, 0);
console.log(JSON.stringify({ since: new Date(since).toISOString(), tasksRead: rows.length,
  danglingReplaced: total('danglingReplaced'), hidden: total('hidden'), reopened: total('reopened'),
  tasks: all.length, ...(args.apply ? { applied } : {}),
  organizations: [...organizations].map(([organization, tasks]) => ({ organization,
    tasks: tasks.map((task) => ({ ...task, counts: [task.danglingReplaced.length, task.hidden.length, task.reopened.length] })) })) }, null, 2));
await db.close?.();
