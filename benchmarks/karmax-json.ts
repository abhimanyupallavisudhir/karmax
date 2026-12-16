/** PostgreSQL: the cost of karmax_json (src/store/agent-steps.ts) against a
 * plain `::jsonb` cast on the task list's hot path, and whether the planner
 * inlines it. Usage: tsx benchmarks/karmax-json.ts <postgres url> [tasks]
 *
 * One project of N tasks (default 20,000) with params and lastView sized like
 * tavya.io's (params median ~2 KB, p95 ~7 KB; lastView median ~4 KB, p95
 * ~68 KB). 5% of params hold an ANSI escape (\u001b, which jsonb reads), and in
 * a second run 0.1% hold a NUL or lone surrogate escape (which jsonb refuses:
 * the plain cast fails there, so only karmax_json is timed). Each query runs
 * 15 times after a warm-up; the median is reported. Works in a schema of its
 * own, dropped at the end. */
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

async function seedRows(store: Store, bad: number) {
  await store.claimPersonalOrganization('owner');
  const project = await store.createProject('Bench');
  const template = await store.createTask({ projectId: project.id, title: 'T', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'x' } as any });
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  const rows: unknown[][] = [];
  for (let i = 0; i < count; i++) {
    const ansi = random() < 0.05;
    let params = JSON.stringify({ prompt: prose(size(1_800, 6_000, 290_000)) + (ansi ? '\u001b[31mFAIL\u001b[0m' : ''),
      model: 'claude-opus-5-5', agent_do: { provider: 'claude', effort: 'high' }, computer: { cpu: 4, memoryMb: 8192 },
      ...(i % 10 === 0 ? { archived: true } : {}) });
    // Escapes jsonb refuses, as a row written before jsonText would hold them.
    if (i < bad) params = params.replace('"prompt":"', i % 2 ? '"prompt":"\\u0000 ' : '"prompt":"\\ud800 ');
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
  await client.query('ANALYZE');
  return { client, projectId: project.id };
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

async function median(client: pg.Client, sql: string, projectId: string) {
  await client.query(sql, [projectId]);
  const times: number[] = [];
  for (let i = 0; i < 15; i++) { const start = performance.now(); await client.query(sql, [projectId]); times.push(performance.now() - start); }
  return times.sort((a, b) => a - b)[7]!.toFixed(1);
}

const results: Record<string, string> = {};
for (const bad of [0, Math.round(count / 1_000)]) {
  const store = await Store.create(url.toString());
  const { client, projectId } = await seedRows(store, bad);
  const label = bad ? `with ${bad} rows jsonb refuses` : 'no rows jsonb refuses';
  if (!bad) {
    results[`list, ::jsonb (master), ${label}`] = await median(client, listSql(cast), projectId);
    results[`page of 200, ::jsonb (master), ${label}`] = await median(client, pageSql(cast), projectId);
    results[`scan of every task, ::jsonb (master), ${label}`] = await median(client, scanSql(cast), projectId);
  } else {
    results[`list, ::jsonb (master), ${label}`] = await client.query(listSql(cast), [projectId]).then(() => 'answered', (error: Error) => `fails: ${error.message}`);
  }
  results[`list, karmax_json, ${label}`] = await median(client, listSql(tolerant), projectId);
  results[`page of 200, karmax_json, ${label}`] = await median(client, pageSql(tolerant), projectId);
  results[`scan of every task, karmax_json, ${label}`] = await median(client, scanSql(tolerant), projectId);
  if (!bad) {
    // Inlined: the plan shows the CASE itself, never a call of karmax_json.
    const column = (await client.query(`EXPLAIN VERBOSE SELECT karmax_json(params) ->> 'archived' FROM tasks`)).rows.map((row) => row['QUERY PLAN']).join('\n');
    await client.query(`PREPARE bound(text) AS SELECT karmax_json($1) ->> 'archived'`);
    await client.query('SET plan_cache_mode = force_generic_plan');
    const bound = (await client.query(`EXPLAIN VERBOSE EXECUTE bound('{"archived":true}')`)).rows.map((row) => row['QUERY PLAN']).join('\n');
    console.log(`EXPLAIN VERBOSE, a column:\n${column}\n\nEXPLAIN VERBOSE, a bound parameter (generic plan):\n${bound}\n`);
    results['inlined (no karmax_json call in either plan)'] = String(!/karmax_json/.test(column + bound));
    if (process.env.KARMAX_BENCH_KEEP) { console.log(`kept schema ${schema}`); process.exit(0); }
  }
  await client.end();
  await store.close();
  await admin.query(`DROP SCHEMA ${schema} CASCADE; CREATE SCHEMA ${schema}`);
}
await admin.query(`DROP SCHEMA ${schema} CASCADE`);
await admin.end();
const version = await (async () => { const c = new pg.Client({ connectionString: base }); await c.connect(); const v = (await c.query('SHOW server_version')).rows[0].server_version; await c.end(); return v; })();
console.log(`PostgreSQL ${version}, ${count} tasks in one project (median of 15, ms):`);
for (const [name, value] of Object.entries(results)) console.log(`  ${name}: ${value}`);
