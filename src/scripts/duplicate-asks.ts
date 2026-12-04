/**
 * Read-only: how many open questions on this installation are copies of a
 * later open one, which the to-do list now folds as Replaced (task #1203,
 * wiki features/task-todos § One copy of a question). Nothing is written:
 * "Replaced" is read from each task's conversation whenever its list is
 * read, so the same copies fold by themselves once this release is deployed.
 *
 *   npx tsx src/scripts/duplicate-asks.ts            (KARMAX_DATABASE_URL, else $KARMAX_HOME's SQLite, read-only)
 *
 * Prints the tasks with any, and the totals, as JSON.
 */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, hydrateSecretFiles } from '../config/deployment.js';
import { openSqlDatabase } from '../store/sql.js';
import { conversationAsks } from '../domain/task-asks.js';
import type { TaskView } from '../domain/types.js';

hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
const p = paths();
try { hydrateSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']); } catch { /* SQLite */ }
const db = openSqlDatabase(process.env.KARMAX_DATABASE_URL ?? path.join(p.state, 'karmax.db'), { readOnly: !process.env.KARMAX_DATABASE_URL });

// The rule before this release, where an installation still runs it (copied next to this one as task-asks-before.ts).
const before = await import('../domain/task-asks-before.js' as string).then((m) => m.conversationAsks as typeof conversationAsks, () => undefined);
const rows = await db.prepare('SELECT id, num, projectId, lastView, conversation FROM tasks WHERE lastView IS NOT NULL').all() as
  Array<{ id: string; num?: number; projectId: string; lastView: string; conversation?: string }>;
const tasks: Array<{ id: string; num?: number; projectId: string; replaced: number; openNow: number; openBefore?: number }> = [];
let replaced = 0;
let fewer = 0;
for (const row of rows) {
  let view: TaskView;
  try { view = { ...(row.conversation ? JSON.parse(row.conversation) : {}), ...JSON.parse(row.lastView) }; } catch { continue; }
  if (view.status === 'done' || view.status === 'cancelled') continue;
  const asks = conversationAsks({ messages: view.messages ?? [], waitingFor: view.waitingFor, status: view.status ?? 'active' });
  const copies = asks.filter((ask) => ask.replaced && !ask.done).length;
  if (!copies) continue;
  const openNow = asks.filter((ask) => !ask.done && !ask.replaced && !ask.withdrawn).length;
  const openBefore = before?.({ messages: view.messages ?? [], waitingFor: view.waitingFor, status: view.status ?? 'active' }).filter((ask) => !ask.done).length;
  replaced += copies;
  if (openBefore !== undefined) fewer += openBefore - openNow;
  tasks.push({ id: row.id, ...(row.num != null ? { num: row.num } : {}), projectId: row.projectId, replaced: copies, openNow,
    ...(openBefore !== undefined ? { openBefore } : {}) });
}
tasks.sort((a, b) => b.replaced - a.replaced);
console.log(JSON.stringify({ tasksRead: rows.length, tasksWithCopies: tasks.length, copiesReplaced: replaced,
  ...(before ? { openItemsFewer: fewer } : {}), tasks }, null, 2));
await db.close?.();
