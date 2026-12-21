import type http from 'node:http';
import { performance } from 'node:perf_hooks';
import { routeTemplate, type RouteKind } from '../domain/route-template.js';
import { ROUTE_LATENCY_BOUNDS_MS, ROUTE_LATENCY_BUCKET_MS, ROUTE_LATENCY_HISTOGRAM_COLUMNS, ROUTE_LATENCY_RETENTION_DAYS,
  type RouteLatencyRow } from '../store/route-latency.js';

/**
 * Per-route latency history of the gateway (wiki ops/diagnostics § Route
 * latency). Each request adds to its route's 5-minute bucket in memory: its
 * time to first byte (the answer's head), so a download, an upload or a
 * model's streamed answer is timed to when it started to answer, and those
 * routes are kinds of their own (`transfer`). Once a minute the buckets go to
 * the database in one transaction, added to what any other process wrote; no
 * request ever waits on a write. Nothing of the request is kept but its
 * route's template (src/domain/route-template.ts), its status class and its
 * time.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Distinct (bucket, route) rows held between flushes; beyond, a request counts under `(other <kind>)`. */
const MAX_ROWS = 4000;

export interface RouteLatencyStore {
  addRouteLatency(rows: readonly RouteLatencyRow[]): Promise<void>;
  pruneRouteLatency(before: number): Promise<void>;
}

/** One request being timed; ends once, at its response's finish or close. */
export interface RequestTiming {
  /** It came to a preview's own host: a repository's application, not the gateway's. */
  preview(): void;
  /** Its answer's head was written: what is timed. */
  firstByte(): void;
  /** It ended with `status` (499: closed before it was answered). */
  end(status: number): void;
}

export class RouteLatency {
  private rows = new Map<string, RouteLatencyRow>();
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private prunedAt = 0;
  private readonly now: () => number;
  private readonly flushEveryMs: number;
  private readonly clock: () => number;

  constructor(private store: RouteLatencyStore, options: { now?: () => number; flushEveryMs?: number; clock?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    this.flushEveryMs = options.flushEveryMs ?? 60_000;
    this.clock = options.clock ?? (() => performance.now());
  }

  /** Start timing a request for `pathname` (no query). */
  begin(method: string | undefined, pathname: string): RequestTiming {
    const started = this.clock();
    let headAt: number | undefined;
    let preview = false;
    let ended = false;
    return {
      preview: () => { preview = true; },
      firstByte: () => { headAt ??= this.clock(); },
      end: (status) => {
        if (ended) return;
        ended = true;
        const { route, kind } = routeTemplate(method, pathname, { preview });
        this.record(route, kind, status, (headAt ?? this.clock()) - started);
      },
    };
  }

  /** Count one request of `route` that took `ms` to its first byte. Memory only. */
  record(route: string, kind: RouteKind, status: number, ms: number): void {
    const bucket = Math.floor(this.now() / ROUTE_LATENCY_BUCKET_MS) * ROUTE_LATENCY_BUCKET_MS;
    let key = `${bucket} ${route}`;
    let row = this.rows.get(key);
    if (!row && this.rows.size >= MAX_ROWS) {
      route = `(other ${kind})`;
      key = `${bucket} ${route}`;
      row = this.rows.get(key);
    }
    if (!row) this.rows.set(key, row = emptyRow(bucket, route, kind));
    const time = Math.max(0, ms);
    row.count++;
    if (status === 499) row.aborted++;
    else if (status >= 500) row.errors++;
    else if (status >= 400) row.rejected++;
    row.totalMs += time;
    if (time > row.maxMs) row.maxMs = time;
    row.histogram[histogramIndex(time)]!++;
  }

  /** Write what was counted (one transaction), and once an hour delete what is older than the retention. */
  flush(): Promise<void> {
    this.writing = this.writing.then(() => this.write()).catch((error) => {
      console.warn(`[route-latency] write failed; kept for the next one: ${error instanceof Error ? error.message : String(error)}`);
    });
    return this.writing;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.flushEveryMs);
    this.timer.unref();
  }

  /** Stop the timer and write what is left, waiting at most `waitMs` (shutdown is bounded; a stuck database loses a minute). */
  async stop(waitMs = 3000): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([this.flush(), new Promise<void>((resolve) => { timeout = setTimeout(resolve, waitMs); timeout.unref(); })]);
    clearTimeout(timeout);
  }

  private async write(): Promise<void> {
    const now = this.now();
    if (now - this.prunedAt >= HOUR_MS) {
      await this.store.pruneRouteLatency(now - ROUTE_LATENCY_RETENTION_DAYS * DAY_MS);
      this.prunedAt = now;
    }
    if (!this.rows.size) return;
    const rows = this.rows;
    this.rows = new Map();
    try {
      await this.store.addRouteLatency([...rows.values()]);
    } catch (error) {
      // Put the batch back under anything counted meanwhile.
      for (const [key, row] of rows) {
        const later = this.rows.get(key);
        if (later) mergeInto(later, row);
        else if (this.rows.size < MAX_ROWS) this.rows.set(key, row);
      }
      throw error;
    }
  }
}

/** Time `res` to its head: Node writes every head through writeHead, an implicit one too. */
export function timeFirstByte(res: http.ServerResponse, timing: RequestTiming): void {
  const writeHead = res.writeHead;
  res.writeHead = function (this: http.ServerResponse, ...args: unknown[]) {
    timing.firstByte();
    return (writeHead as (...a: unknown[]) => http.ServerResponse).apply(this, args);
  } as typeof res.writeHead;
}

function emptyRow(bucket: number, route: string, kind: string): RouteLatencyRow {
  return { bucket, route, kind, count: 0, errors: 0, aborted: 0, rejected: 0, totalMs: 0, maxMs: 0,
    histogram: ROUTE_LATENCY_HISTOGRAM_COLUMNS.map(() => 0) };
}

function mergeInto(into: RouteLatencyRow, row: RouteLatencyRow): void {
  into.count += row.count; into.errors += row.errors; into.aborted += row.aborted; into.rejected += row.rejected;
  into.totalMs += row.totalMs; into.maxMs = Math.max(into.maxMs, row.maxMs);
  row.histogram.forEach((n, i) => { into.histogram[i]! += n; });
}

function histogramIndex(ms: number): number {
  for (let i = 0; i < ROUTE_LATENCY_BOUNDS_MS.length; i++) if (ms <= ROUTE_LATENCY_BOUNDS_MS[i]!) return i;
  return ROUTE_LATENCY_BOUNDS_MS.length;
}

// ── Reading ──────────────────────────────────────────────────────────────────

export interface RouteLatencyReadStore {
  routeLatency(options: { from: number; to: number; step?: number; route?: string; kind?: string }): Promise<RouteLatencyRow[]>;
}

/** What a set of requests took: counts and estimated percentiles, in ms. */
export interface LatencySummary {
  count: number; errors: number; aborted: number; rejected: number;
  meanMs: number | null; p50Ms: number | null; p95Ms: number | null; p99Ms: number | null; maxMs: number | null;
}
export interface RouteLatencyReport {
  from: number; to: number; bucketMs: number; stepMs: number;
  /** The histogram's upper bounds (ms); `histogram` has one more entry, for what is slower. */
  boundsMs: readonly number[];
  /** Every request of the range matched (all its routes together). */
  total: LatencySummary;
  /** Every route with requests in the range (or the one asked for), the busiest first. */
  routes: Array<{ route: string; kind: string; histogram: number[] } & LatencySummary>;
  /** The range per step, summed over those routes. */
  series: Array<{ at: number } & LatencySummary>;
}

export const ROUTE_LATENCY_MAX_RANGE_MS = (ROUTE_LATENCY_RETENTION_DAYS + 1) * DAY_MS;
const MAX_POINTS = 300;

/** The `q` quantile of a histogram (linear within its bucket, as Prometheus estimates), ms. */
export function histogramQuantile(histogram: readonly number[], q: number, maxMs: number): number | null {
  const total = histogram.reduce((sum, n) => sum + n, 0);
  if (!total) return null;
  const rank = q * total;
  let seen = 0;
  for (let i = 0; i < histogram.length; i++) {
    const n = histogram[i]!;
    if (!n || seen + n < rank) { seen += n; continue; }
    const lower = i === 0 ? 0 : ROUTE_LATENCY_BOUNDS_MS[i - 1]!;
    const upper = Math.min(i < ROUTE_LATENCY_BOUNDS_MS.length ? ROUTE_LATENCY_BOUNDS_MS[i]! : maxMs, maxMs);
    return Math.round(Math.max(lower, Math.min(upper, lower + (upper - lower) * ((rank - seen) / n))) * 10) / 10;
  }
  return maxMs;
}

function summary(row: RouteLatencyRow): LatencySummary {
  const some = row.count > 0;
  return { count: row.count, errors: row.errors, aborted: row.aborted, rejected: row.rejected,
    meanMs: some ? Math.round((row.totalMs / row.count) * 10) / 10 : null,
    p50Ms: histogramQuantile(row.histogram, 0.5, row.maxMs), p95Ms: histogramQuantile(row.histogram, 0.95, row.maxMs),
    p99Ms: histogramQuantile(row.histogram, 0.99, row.maxMs), maxMs: some ? row.maxMs : null };
}

/** A step of whole buckets giving at most MAX_POINTS points over `range`. */
export function defaultStep(range: number): number {
  const buckets = Math.max(1, Math.ceil(range / ROUTE_LATENCY_BUCKET_MS / MAX_POINTS));
  // Round up to a step a person reads at a glance: 5, 10, 15, 30 minutes, 1, 2, 3, 6, 12 hours, a day.
  const nice = [1, 2, 3, 6, 12, 24, 36, 72, 144, 288].find((n) => n >= buckets) ?? buckets;
  return nice * ROUTE_LATENCY_BUCKET_MS;
}

/** The rollups of [from, to): per route, and per step. `to` and `from` snap to buckets. */
export async function routeLatencyReport(store: RouteLatencyReadStore, options: {
  from: number; to: number; route?: string; kind?: string; step?: number; limit?: number;
}): Promise<RouteLatencyReport> {
  const snap = (at: number) => Math.floor(at / ROUTE_LATENCY_BUCKET_MS) * ROUTE_LATENCY_BUCKET_MS;
  const from = snap(options.from);
  const to = snap(options.to + ROUTE_LATENCY_BUCKET_MS - 1);
  if (!(to > from)) throw new RangeError('from must be before to');
  if (to - from > ROUTE_LATENCY_MAX_RANGE_MS) throw new RangeError(`at most ${ROUTE_LATENCY_RETENTION_DAYS} days are kept: ask for a shorter range`);
  const stepMs = Math.max(options.step ? Math.round(options.step / ROUTE_LATENCY_BUCKET_MS) * ROUTE_LATENCY_BUCKET_MS : defaultStep(to - from),
    ROUTE_LATENCY_BUCKET_MS, Math.ceil((to - from) / ROUTE_LATENCY_BUCKET_MS / 2000) * ROUTE_LATENCY_BUCKET_MS);
  const filter = { from, to, ...(options.route ? { route: options.route } : {}), ...(options.kind ? { kind: options.kind } : {}) };
  const [routes, steps] = await Promise.all([store.routeLatency(filter), store.routeLatency({ ...filter, step: stepMs })]);
  const total = emptyRow(from, '', options.kind ?? '');
  for (const row of routes) mergeInto(total, row);
  return {
    from, to, bucketMs: ROUTE_LATENCY_BUCKET_MS, stepMs, boundsMs: ROUTE_LATENCY_BOUNDS_MS, total: summary(total),
    routes: routes.sort((a, b) => b.count - a.count || a.route.localeCompare(b.route)).slice(0, options.limit ?? 200)
      .map((row) => ({ route: row.route, kind: row.kind, ...summary(row), histogram: row.histogram })),
    series: steps.map((row) => ({ at: row.bucket, ...summary(row) })),
  };
}
