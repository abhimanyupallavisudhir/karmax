/**
 * The one-time pass for Status cards from before task #1303 (wiki
 * features/task-status § Work that ends by itself): finished tasks whose card
 * still lists work as Not started, Working or Blocked. Since #1303 a task's end
 * closes its own open work (Dropped: "Cancelled" or "Not done when the task
 * ended", never Done), but only on the transition to done or cancelled, so a
 * task that ended before it keeps its old card.
 *
 *   npx tsx src/scripts/stale-status-items.ts            dry run: what the pass would change (read-only)
 *   npx tsx src/scripts/stale-status-items.ts --apply    apply the same rule (Store.settleStatusOnTaskEnd) to each
 *
 * KARMAX_DATABASE_URL, else $KARMAX_HOME's SQLite. Prints JSON. Each change is
 * audited as the rule's own (`todo.updated` by system:task-end); nothing else is
 * touched: open work of live tasks is the agent's to keep (its tracked items
 * close when their task ends from now on).
 */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config/paths.js';
import { hydrateEnvFile, hydrateSecretFiles } from '../config/deployment.js';
import { openSqlDatabase } from '../store/sql.js';
import { Store } from '../store/db.js';

hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
try { hydrateSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), ['KARMAX_DATABASE_URL']); } catch { /* SQLite */ }
const target = process.env.KARMAX_DATABASE_URL ?? path.join(paths().state, 'karmax.db');
const apply = process.argv.includes('--apply');

const db = openSqlDatabase(target, { readOnly: !apply && !process.env.KARMAX_DATABASE_URL });
const rows = await db.prepare(`SELECT t.id AS id, t.num AS num, t.projectId AS projectId, json_extract(t.lastView, '$.status') AS status,
    td.id AS itemId, td.text AS title, td.status AS itemStatus
  FROM task_todos td JOIN tasks t ON t.id = td.taskId
  WHERE td.deletedAt IS NULL AND td.section = 'work' AND (td.status IS NULL OR td.status NOT IN ('done', 'dropped'))
    AND json_extract(t.lastView, '$.status') IN ('done', 'cancelled')
  ORDER BY t.projectId, t.num, td.createdAt`).all() as Array<Record<string, string | number | null>>;
await db.close();

const tasks = new Map<string, { id: string; num?: number; projectId: string; status: 'done' | 'cancelled'; items: Array<{ id: string; title: string; status: string }> }>();
for (const row of rows) {
  const id = String(row.id);
  const task = tasks.get(id) ?? { id, ...(row.num != null ? { num: Number(row.num) } : {}), projectId: String(row.projectId), status: row.status as 'done' | 'cancelled', items: [] };
  task.items.push({ id: String(row.itemId), title: String(row.title), status: String(row.itemStatus ?? 'working') });
  tasks.set(id, task);
}

let changed = 0;
if (apply) {
  const store = await Store.create(target, process.env.KARMAX_DATABASE_URL ? { hosted: true } : {});
  try {
    for (const task of tasks.values())
      if ((await store.settleStatusOnTaskEnd(task.id, task.status, { ownCard: true })).length) changed++;
  } finally { await store.close(); }
}
console.log(JSON.stringify({ mode: apply ? 'applied' : 'dry run', tasks: tasks.size, items: rows.length, ...(apply ? { cardsChanged: changed } : {}),
  list: [...tasks.values()] }, null, 1));
