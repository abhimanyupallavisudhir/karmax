/**
 * The one-time pass for Status cards from before task #1303 (wiki
 * features/task-status § Work that ends by itself): finished tasks whose card
 * still lists work as Not started, Working or Blocked. Since #1303 a task's end
 * closes its own open work (Dropped: "Cancelled" or "Still open when the task
 * ended", never Done), but only on the transition to done or cancelled, so a
 * task that ended before it keeps its old card.
 *
 *   npx tsx src/scripts/stale-status-items.ts            dry run: what the pass would change (read-only)
 *   npx tsx src/scripts/stale-status-items.ts --apply    apply the same rule (Store.settleStatusOnTaskEnd) to each
 *
 * KARMAX_DATABASE_URL, else $KARMAX_HOME's SQLite. Prints JSON: the totals and,
 * per task, how many items are open (`open`) and, with --apply, how many it
 * closed (`closed`) and how many are still open after (`left`: must be 0).
 * Work another task does follows that task and is not listed. Idempotent: a
 * second run finds nothing and changes nothing. Each change is
 * audited as the rule's own (`todo.updated` by system:task-end); nothing else is
 * touched: open work of live tasks is the agent's to keep (its tracked items
 * close when their task ends from now on).
 */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, loadSecretFiles } from '../config/deployment.js';
import { openSqlDatabase } from '../store/sql.js';
import { Store } from '../store/db.js';

hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
try { await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']); } catch { /* SQLite */ }
const target = process.env.KARMAX_DATABASE_URL ?? path.join(paths().state, 'karmax.db');
const apply = process.argv.includes('--apply');

interface FinishedTask { id: string; num?: number; projectId: string; status: 'done' | 'cancelled'; open: number; items: Array<{ id: string; title: string; status: string }> }

/** Finished tasks whose card still has open work, with those items. */
async function finishedWithOpenWork(): Promise<Map<string, FinishedTask>> {
  const db = openSqlDatabase(target, { readOnly: !process.env.KARMAX_DATABASE_URL });
  try {
    const rows = await db.prepare(`SELECT t.id AS id, t.num AS num, t.projectId AS projectId, json_extract(t.lastView, '$.status') AS status,
        td.id AS itemId, td.text AS title, td.status AS itemStatus
      FROM task_todos td JOIN tasks t ON t.id = td.taskId
      WHERE td.deletedAt IS NULL AND td.section = 'work' AND (td.status IS NULL OR td.status NOT IN ('done', 'dropped')) AND td.task IS NULL
        AND json_extract(t.lastView, '$.status') IN ('done', 'cancelled')
      ORDER BY t.projectId, t.num, td.createdAt`).all() as Array<Record<string, string | number | null>>;
    const tasks = new Map<string, FinishedTask>();
    for (const row of rows) {
      const id = String(row.id);
      const task = tasks.get(id) ?? { id, ...(row.num != null ? { num: Number(row.num) } : {}), projectId: String(row.projectId), status: row.status as 'done' | 'cancelled', open: 0, items: [] };
      task.open++;
      task.items.push({ id: String(row.itemId), title: String(row.title), status: String(row.itemStatus ?? 'working') });
      tasks.set(id, task);
    }
    return tasks;
  } finally { await db.close(); }
}

const before = await finishedWithOpenWork();
const total = (tasks: Map<string, FinishedTask>) => [...tasks.values()].reduce((sum, task) => sum + task.open, 0);
if (!apply) {
  console.log(JSON.stringify({ mode: 'dry run', tasks: before.size, items: total(before), list: [...before.values()] }, null, 1));
} else {
  const store = await Store.create(target, process.env.KARMAX_DATABASE_URL ? { hosted: true } : {});
  try {
    for (const task of before.values()) await store.settleStatusOnTaskEnd(task.id, task.status, { ownCard: true });
  } finally { await store.close(); }
  const after = await finishedWithOpenWork();
  const list = [...before.values()].map(({ items, ...task }) => {
    const left = after.get(task.id)?.open ?? 0;
    return { ...task, closed: task.open - left, left, items };
  });
  console.log(JSON.stringify({ mode: 'applied', tasks: before.size, items: total(before), closed: total(before) - total(after), left: total(after), list }, null, 1));
}
