/** PostgreSQL: what reading tasks.params and "lastView" plainly (`::jsonb`)
 * costs against reading them through karmax_json, what the write-time check
 * (Store.migrateJsonChecks, a trigger) costs per write, and what karmax_json
 * costs on the event-payload reads that keep it (src/store/agent-steps.ts).
 * Usage: tsx benchmarks/karmax-json.ts <postgres url> [tasks]
 *
 * One project of N tasks (default 20,000) with params and lastView sized like
 * tavya.io's (params median ~2 KB, p95 ~7 KB; lastView median ~4 KB, p95
 * ~68 KB); 5% of params hold an ANSI escape (\u001b, which jsonb reads). One
 * task holds 500 agent.output events and 3 roles' latest assistant output.
 * Each query runs 15 times after a warm-up; the median is reported, in ms.
 * Works in a schema of its own, dropped at the end. */
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';

const base = process.argv[2] ?? process.env.KARMAX_TEST_POSTGRES_URL;
if (!base) throw new Error('usage: tsx benchmarks/karmax-json.ts <postgres url> [tasks]');
const count = Number(process.argv[3] ?? 20_000);
const schema = `karmax_bench_${crypto.randomBytes(4).toString('hex')}`;
const admin = new pg.Client({ connectionString: base });
await admin.connect();
await admin.query(`CREATE SCHEMA ${schema}`);
const url = new URL(base);
url.searchParams.set('options', `-c search_path=${schema}`);

// A seeded generator: the same rows every run.
let seed = 42;
const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
/** Log-normal around `median`, with p95 near `p95`, at most `max`. */
const size = (median: number, p95: number, max: number) => {
  const gauss = Math.sqrt(-2 * Math.log(random() || 1e-9)) * Math.cos(2 * Math.PI * random());
  return Math.min(max, Math.round(median * Math.exp(gauss * Math.log(p95 / median) / 1.645)));
};
const words = 'fix the failing test in the worker then open a pull request and check the deploy logs for errors'.split(' ');
const prose = (length: number) => { let out = ''; while (out.length < length) out += words[Math.floor(random() * words.length)] + ' '; return out.slice(0, length); };

async function seedRows(store: Store) {
  await store.claimPersonalOrganization('owner');
  const project = await store.createProject('Bench');
  const template = await store.createTask({ projectId: project.id, title: 'T', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'x' } as any });
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  const rows: unknown[][] = [];
  for (let i = 0; i < count; i++) {
    const ansi = random() < 0.05;
    const params = JSON.stringify({ prompt: prose(size(1_800, 6_000, 290_000)) + (ansi ? '\u001b[31mFAIL\u001b[0m' : ''),
      model: 'claude-opus-5-5', agent_do: { provider: 'claude', effort: 'high' }, computer: { cpu: 4, memoryMb: 8192 },
      ...(i % 10 === 0 ? { archived: true } : {}) });
    const view = JSON.stringify({ status: 'done', stage: 'done', messages: [{ id: 'm', role: 'agent', text: prose(size(3_500, 60_000, 800_000)) }] });
    rows.push([`task_bench${String(i).padStart(8, '0')}`, i + 2, params, view]);
  }
  for (let i = 0; i < rows.length; i += 1_000) {
    const slice = rows.slice(i, i + 1_000);
    const values = slice.map((_, j) => `($${j * 4 + 1}, $${j * 4 + 2}, $${j * 4 + 3}, $${j * 4 + 4})`).join(',');
    await client.query(`INSERT INTO tasks (id, num, "projectId", "listId", title, workflow, "executionWorkflow", "workflowVersion", params, "createdAt", ord, "lastView", "intentId", "attemptNumber", "createdBy")
      SELECT v.id, v.num::bigint, t."projectId", t."listId", t.title, t.workflow, t."executionWorkflow", t."workflowVersion", v.params, t."createdAt" + v.num::bigint, v.num::bigint, v.view, v.id, 1, t."createdBy"
      FROM (VALUES ${values}) AS v(id, num, params, view), tasks t WHERE t.id = '${template.id}'`, slice.flat());
    await client.query(`INSERT INTO task_intents (id, "principalAttemptId", "createdAt")
      SELECT id, id, "createdAt" FROM tasks WHERE id = ANY($1)`, [slice.map((row) => row[0])]);
  }
  for (let i = 0; i < 500; i++) await store.appendEvent({ type: 'agent.output', taskId: template.id, ts: i,
    payload: { source: i % 2 ? 'stdout' : 'stderr', role: 'do', text: prose(2_000) } });
  for (const role of ['do', 'reviewer', 'responder'])
    await store.appendLiveOutput({ type: 'agent.output', taskId: template.id, ts: 1_000, payload: { source: 'assistant', role, text: prose(8_000) } });
  await client.query('ANALYZE');
  return { client, projectId: project.id, taskId: template.id };
}

/** The list's identity scan (Store.taskReadPages, includeArchived: false) and a page of 200 (readTaskPage). */
const listSql = (json: (column: string) => string) => `SELECT i.id FROM tasks t
  JOIN task_intents i ON i.id=t."intentId" AND i."principalAttemptId"=t.id JOIN tasks root ON root.id=i.id
  WHERE t."projectId"=$1 AND NOT (t."parentTaskId" IS NOT NULL AND (${json('t.params')} -> '_shippedFrom' ->> 'taskId') IS NOT NULL
    AND (${json('t.params')} -> '_shippedFrom' ->> 'taskId') = t."parentTaskId")
  AND COALESCE((${json('t.params')} ->> 'archived')::boolean, false)=false
  ORDER BY root.ord, root."createdAt", root.id`;
const pageSql = (json: (column: string) => string) => `SELECT t.id, t.params,
  ((${json('t."lastView"')} #- '{messages}') #- '{transcripts}' #- '{reviewInfo}')::text AS "lastView"
  FROM tasks t JOIN task_intents i ON i.id=t."intentId" AND i."principalAttemptId"=t.id JOIN tasks root ON root.id=i.id
  WHERE t."projectId"=$1 AND t.id IN (SELECT id FROM tasks WHERE "projectId"=$1 ORDER BY ord LIMIT 200)
  ORDER BY root.ord, root."createdAt", root.id LIMIT 200`;
/** A scan of every task (Store.listArmedTasks, and the follow-up and coordinator scans). */
const scanSql = (json: (column: string) => string) => `SELECT id FROM tasks WHERE (${json('params')} #>> '{triggerState}') = 'armed' AND $1::text IS NOT NULL`;
const cast = (column: string) => `(${column})::jsonb`;
const tolerant = (column: string) => `karmax_json(${column})`;

/** The event-payload reads that keep karmax_json: Store.latestAgentOutput, and appendLiveOutput's delete (rolled back). */
const outputSql = (json: (column: string) => string) => `SELECT * FROM events WHERE seq IN (SELECT MAX(seq) FROM events
  WHERE type = 'agent.output' AND "taskId" = $1 AND seq > 0 AND (${json('payload')} #>> '{source}') = 'assistant'
  GROUP BY (${json('payload')} #>> '{role}'))`;
const liveSql = (json: (column: string) => string) => `DELETE FROM events WHERE type = 'agent.output' AND "taskId" = $1
  AND (${json('payload')} #>> '{source}') = 'assistant' AND (${json('payload')} #>> '{role}') = 'nobody'`;

async function median(client: pg.Client, sql: string, params: unknown[]) {
  const run = async () => { await client.query('BEGIN'); try { await client.query(sql, params); } finally { await client.query('ROLLBACK'); } };
  await run();
  const times: number[] = [];
  for (let i = 0; i < 15; i++) { const start = performance.now(); await run(); times.push(performance.now() - start); }
  return times.sort((a, b) => a - b)[7]!.toFixed(2);
}

const store = await Store.create(url.toString());
const { client, projectId, taskId } = await seedRows(store);
const results: Record<string, string> = {};
for (const [name, sql] of [['list', listSql], ['page of 200', pageSql], ['scan of every task', scanSql]] as const) {
  results[`${name}: ::jsonb (master, and this change)`] = await median(client, sql(cast), [projectId]);
  results[`${name}: karmax_json (the previous round)`] = await median(client, sql(tolerant), [projectId]);
}
for (const [name, sql] of [['latest agent output (event payloads)', outputSql], ['live output delete (event payloads)', liveSql]] as const) {
  results[`${name}: ::jsonb (master)`] = await median(client, sql(cast), [taskId]);
  results[`${name}: karmax_json (this change)`] = await median(client, sql(tolerant), [taskId]);
}
// Writes, one row a time, with the check (the triggers) on and off.
const sized = async (bytes: number) => {
  const id = (await client.query(`SELECT id FROM tasks WHERE id <> $1 ORDER BY abs(length("lastView") - $2) LIMIT 1`, [taskId, bytes])).rows[0].id as string;
  const view = JSON.stringify({ status: 'done', stage: 'done', error: prose(bytes) });
  await client.query('UPDATE tasks SET "lastView" = $1 WHERE id = $2', [view, id]);
  return { id, view };
};
const triggers = async (on: boolean) => { for (const name of ['tasks_params_json', 'tasks_lastview_json']) await client.query(`ALTER TABLE tasks ${on ? 'ENABLE' : 'DISABLE'} TRIGGER ${name}`); };
for (const bytes of [68_000, 800_000]) {
  const { id, view } = await sized(bytes);
  for (const on of [false, true]) {
    await triggers(on);
    const label = on ? 'checked (trigger)' : 'unchecked';
    results[`write "lastView" of ${bytes / 1000} KB: ${label}`] = await median(client, 'UPDATE tasks SET "lastView" = $1 WHERE id = $2', [view, id]);
    results[`update ord of a row with a ${bytes / 1000} KB "lastView": ${label}`] = await median(client, 'UPDATE tasks SET ord = ord + 1 WHERE id = $1', [id]);
  }
}
results['a raw write of a NUL escape'] = await client.query('UPDATE tasks SET params = $1 WHERE id = $2', ['{"prompt":"\\u0000"}', taskId])
  .then(() => 'accepted', (error: Error) => `refused: ${error.message}`);
await client.end();
await store.close();
await admin.query(`DROP SCHEMA ${schema} CASCADE`);
await admin.end();
const version = await (async () => { const c = new pg.Client({ connectionString: base }); await c.connect(); const v = (await c.query('SHOW server_version')).rows[0].server_version; await c.end(); return v; })();
console.log(`PostgreSQL ${version}, ${count} tasks in one project (median of 15, ms):`);
for (const [name, value] of Object.entries(results)) console.log(`  ${name}: ${value}`);
