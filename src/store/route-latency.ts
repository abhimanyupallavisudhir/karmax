// Per-route latency rollups of the gateway (wiki ops/diagnostics § Route
// latency; src/platform/route-latency.ts counts them). One row per 5-minute
// bucket and route template, added to by every gateway process's flush, so
// the table grows with the routes in use, never with the requests:
//
//   bucket      start of the 5-minute bucket (epoch ms, UTC)
//   route       the template (`GET /api/tasks/:id`): no id, name, path or query
//   kind        api | transfer | web | preview | page (src/domain/route-template.ts; page: src/domain/page-timings.ts)
//   count       requests answered or given up in the bucket
//   errors      answered 5xx; aborted: closed before an answer (499);
//   rejected    answered 4xx
//   totalMs     sum of the times to first byte, whole ms; maxMs the slowest
//   le5ms…      how many took at most that long (and more than the bound
//   gt30000ms   before it); the bounds are ROUTE_LATENCY_BOUNDS_MS
//
// Kept ROUTE_LATENCY_RETENTION_DAYS; nothing else refers to it, so it is
// neither exported with an organization nor deleted with one.

export const ROUTE_LATENCY_BUCKET_MS = 5 * 60_000;
export const ROUTE_LATENCY_RETENTION_DAYS = 30;
/** Upper bounds (ms) of the histogram's buckets; one more counts what is slower. */
export const ROUTE_LATENCY_BOUNDS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000] as const;
export const ROUTE_LATENCY_HISTOGRAM_COLUMNS = [...ROUTE_LATENCY_BOUNDS_MS.map((bound) => `le${bound}ms`),
  `gt${ROUTE_LATENCY_BOUNDS_MS.at(-1)}ms`] as const;

export const ROUTE_LATENCY_TABLE = 'route_latency';
export const ROUTE_LATENCY_TABLES = `
  CREATE TABLE IF NOT EXISTS route_latency (
    bucket INTEGER NOT NULL, route TEXT NOT NULL, kind TEXT NOT NULL,
    count INTEGER NOT NULL, errors INTEGER NOT NULL DEFAULT 0, aborted INTEGER NOT NULL DEFAULT 0, rejected INTEGER NOT NULL DEFAULT 0,
    totalMs INTEGER NOT NULL DEFAULT 0, maxMs INTEGER NOT NULL DEFAULT 0,
    ${ROUTE_LATENCY_HISTOGRAM_COLUMNS.map((column) => `${column} INTEGER NOT NULL DEFAULT 0`).join(', ')},
    PRIMARY KEY (bucket, route)
  );
  CREATE INDEX IF NOT EXISTS idx_route_latency_route ON route_latency(route, bucket);
`;

/** One bucket of one route, as counted in memory or read back. */
export interface RouteLatencyRow {
  bucket: number; route: string; kind: string;
  count: number; errors: number; aborted: number; rejected: number;
  totalMs: number; maxMs: number;
  /** Per histogram bucket, as ROUTE_LATENCY_HISTOGRAM_COLUMNS. */
  histogram: number[];
}

interface Statement { run(...params: unknown[]): unknown; all(...params: unknown[]): unknown }
export interface RouteLatencyDb { prepare(sql: string): Statement }

const COUNTERS = ['count', 'errors', 'aborted', 'rejected', 'totalMs', ...ROUTE_LATENCY_HISTOGRAM_COLUMNS] as const;
const COLUMNS = ['bucket', 'route', 'kind', ...COUNTERS, 'maxMs'] as const;
/** Rows a statement inserts at most: 24 parameters each, well under either database's limit. */
const CHUNK = 200;

/** Add `rows` to what is stored (call inside a transaction): counts add up, the maximum is the larger. */
export async function addRouteLatency(db: RouteLatencyDb, rows: readonly RouteLatencyRow[]): Promise<void> {
  // A stable order, so two processes flushing at once take the rows' locks in the same order.
  const sorted = [...rows].sort((a, b) => a.bucket - b.bucket || (a.route < b.route ? -1 : a.route > b.route ? 1 : 0));
  for (let at = 0; at < sorted.length; at += CHUNK) {
    const chunk = sorted.slice(at, at + CHUNK);
    await db.prepare(`INSERT INTO route_latency (${COLUMNS.join(', ')})
      VALUES ${chunk.map(() => `(${COLUMNS.map(() => '?').join(', ')})`).join(', ')}
      ON CONFLICT (bucket, route) DO UPDATE SET
        ${COUNTERS.map((column) => `${column} = route_latency.${column} + excluded.${column}`).join(', ')},
        maxMs = CASE WHEN excluded.maxMs > route_latency.maxMs THEN excluded.maxMs ELSE route_latency.maxMs END`)
      .run(...chunk.flatMap((row) => [row.bucket, row.route, row.kind, row.count, row.errors, row.aborted, row.rejected,
        Math.round(row.totalMs), ...row.histogram, Math.ceil(row.maxMs)]));
  }
}

/** Delete the buckets that started before `before` (epoch ms). */
export async function pruneRouteLatency(db: RouteLatencyDb, before: number): Promise<void> {
  await db.prepare('DELETE FROM route_latency WHERE bucket < ?').run(before);
}

/**
 * The rollup of [from, to), optionally of one route or one kind, summed by
 * the database: per route, or with `step` (a multiple of the bucket, counted
 * from `from`) per step over every route matched (`route` is then '').
 */
export async function readRouteLatency(db: RouteLatencyDb, options: { from: number; to: number; step?: number; route?: string; kind?: string }): Promise<RouteLatencyRow[]> {
  const step = options.step ? Math.max(1, Math.round(options.step / ROUTE_LATENCY_BUCKET_MS)) * ROUTE_LATENCY_BUCKET_MS : 0;
  const where = ['bucket >= ?', 'bucket < ?', ...(options.route ? ['route = ?'] : []), ...(options.kind ? ['kind = ?'] : [])];
  const params = [options.from, options.to, ...(options.route ? [options.route] : []), ...(options.kind ? [options.kind] : [])];
  // Whole numbers, checked here: written into the statement so both databases see one expression to group by.
  if (!Number.isSafeInteger(options.from) || !Number.isSafeInteger(options.to)) throw new Error('from and to are epoch milliseconds');
  const at = `(bucket - ((bucket - ${options.from}) % ${step}))`;
  const sums = `${COUNTERS.map((column) => `SUM(${column}) AS ${column}`).join(', ')}, MAX(maxMs) AS maxMs`;
  const rows = (step
    ? await db.prepare(`SELECT ${at} AS at, MIN(kind) AS kind, ${sums}
        FROM route_latency WHERE ${where.join(' AND ')} GROUP BY ${at} ORDER BY ${at}`).all(...params)
    : await db.prepare(`SELECT route, MIN(kind) AS kind, ${sums} FROM route_latency WHERE ${where.join(' AND ')} GROUP BY route ORDER BY route`)
      .all(...params)) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    bucket: step ? Number(row.at) : options.from, route: step ? '' : String(row.route), kind: String(row.kind),
    count: Number(row.count), errors: Number(row.errors), aborted: Number(row.aborted), rejected: Number(row.rejected),
    totalMs: Number(row.totalMs), maxMs: Number(row.maxMs),
    histogram: ROUTE_LATENCY_HISTOGRAM_COLUMNS.map((column) => Number(row[column] ?? 0)),
  }));
}
