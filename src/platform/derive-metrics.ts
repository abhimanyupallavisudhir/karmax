import { mirrorCache, mirrorCounters } from '../world/git-mirror.js';
import { repositoryPoolMetrics } from '../world/restic-native/pool.js';

/**
 * Where a derivation job's time goes (wiki ops/deriver § Where a job's time
 * goes): opening its file (finding it, and for Git the mirror's sync or
 * clone), extracting (the converter), and writing back (objects and record).
 * Kept per deriver since the process started for `/api/metrics`, and per
 * window for the summary line the deriver logs every 10 minutes. Labels are
 * deriver and step names only: fixed cardinality, no paths or ids.
 */
export const DERIVE_STEPS = ['open', 'extract', 'write'] as const;
export type DeriveStep = typeof DERIVE_STEPS[number];
export type DeriveStepTimes = Partial<Record<DeriveStep, number>>;

const BOUNDS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300];
const WINDOW_MAX = 20_000;

export interface Histogram { count: number; sum: number; buckets: number[] }
export interface DeriverTotals { jobs: number; failed: number; steps: Record<DeriveStep, Histogram> }

export class DeriveMetrics {
  private readonly totals = new Map<string, DeriverTotals>();
  private window: Array<{ deriver: string; steps: DeriveStepTimes; ok: boolean }> = [];
  private mirrorsAtWindow = snapshotMirrors();

  /** One job ended: `steps` in milliseconds (a step it never reached is absent). */
  record(deriver: string, steps: DeriveStepTimes, ok: boolean): void {
    let totals = this.totals.get(deriver);
    if (!totals) this.totals.set(deriver, totals = { jobs: 0, failed: 0,
      steps: Object.fromEntries(DERIVE_STEPS.map((step) => [step, { count: 0, sum: 0, buckets: BOUNDS.map(() => 0) }])) as Record<DeriveStep, Histogram> });
    totals.jobs++;
    if (!ok) totals.failed++;
    for (const step of DERIVE_STEPS) {
      const ms = steps[step];
      if (ms === undefined) continue;
      const seconds = ms / 1000;
      const histogram = totals.steps[step];
      histogram.count++;
      histogram.sum += seconds;
      for (let i = 0; i < BOUNDS.length; i++) if (seconds <= BOUNDS[i]!) histogram.buckets[i]!++;
    }
    if (this.window.length < WINDOW_MAX) this.window.push({ deriver, steps, ok });
  }

  /** The totals since this process started, as plain data (what a worker child sends its supervisor). */
  snapshot(): DeriveJobsSnapshot {
    return { derivers: Object.fromEntries([...this.totals].map(([deriver, totals]) => [deriver, structuredClone(totals)])) };
  }

  /** `karmax_derive_*` of this process's jobs. */
  prometheus(): string[] { return deriveJobLines(this.snapshot()); }

  /**
   * What happened since the last summary, one line, or undefined when nothing
   * did: per deriver its jobs and each step's p50/p95, then the Git mirrors'
   * clones, bytes fetched and evictions in this process. Starts a new window.
   */
  summary(): string | undefined {
    const window = this.window;
    this.window = [];
    const before = this.mirrorsAtWindow;
    const now = this.mirrorsAtWindow = snapshotMirrors();
    const clones = now.clones - before.clones;
    const fetches = now.fetches - before.fetches;
    const evictions = Object.fromEntries(Object.entries(now.evictions).map(([reason, count]) => [reason, count - before.evictions[reason as keyof typeof before.evictions]]));
    const evicted = Object.values(evictions).reduce((sum, count) => sum + count, 0);
    if (!window.length && !clones && !fetches && !evicted) return undefined;
    const parts: string[] = [];
    for (const deriver of new Set(window.map((job) => job.deriver))) {
      const jobs = window.filter((job) => job.deriver === deriver);
      const failed = jobs.filter((job) => !job.ok).length;
      const steps = DERIVE_STEPS.flatMap((step) => {
        const times = jobs.flatMap((job) => job.steps[step] === undefined ? [] : [job.steps[step]!]).sort((a, b) => a - b);
        return times.length ? [`${step} ${seconds(quantile(times, 0.5))}/${seconds(quantile(times, 0.95))}`] : [];
      });
      parts.push(`${deriver} ${jobs.length}${failed ? ` (${failed} failed)` : ''}: ${steps.join(', ')}`);
    }
    const cache = mirrorCache();
    parts.push(`git mirrors: ${clones} cloned, ${fetches} fetched into, ${((now.fetchedBytes - before.fetchedBytes) / 1024 ** 2).toFixed(0)} MiB fetched, `
      + `${evicted} evicted${evicted ? ` (${Object.entries(evictions).filter(([, count]) => count).map(([reason, count]) => `${reason} ${count}`).join(', ')})` : ''}; `
      + `${cache.count} kept, ${(cache.bytes / 1024 ** 2).toFixed(0)} MiB`);
    return `jobs and p50/p95 s per step: ${parts.join('; ')}`;
  }
}

function snapshotMirrors(): typeof mirrorCounters {
  return { ...mirrorCounters, evictions: { ...mirrorCounters.evictions } };
}

/** The value at quantile `q` of sorted `values` (nearest rank). */
export function quantile(values: readonly number[], q: number): number {
  return values[Math.min(values.length - 1, Math.max(0, Math.ceil(q * values.length) - 1))]!;
}

function seconds(ms: number): string { return (ms / 1000).toFixed(ms < 10_000 ? 2 : 0); }

/** Job totals per deriver since a process started: numbers only, so they cross a process boundary. */
export interface DeriveJobsSnapshot { derivers: Record<string, DeriverTotals> }

/**
 * What one process's derivations and readers did, for `/api/metrics`: its
 * jobs (only the process that runs the queue has any), its Git mirror
 * counters and its restic reader's open repositories. A worker child sends
 * its own with every heartbeat (src/temporal/worker-process.ts).
 */
export interface DeriveProcessSnapshot {
  jobs: DeriveJobsSnapshot;
  mirrors: { clones: number; fetches: number; fetchedBytes: number; evictions: Record<string, number> };
  pools: { indexBytes: number; repositories: number; forcedEvictions: number };
}

export function deriveProcessSnapshot(metrics: DeriveMetrics = deriveMetrics): DeriveProcessSnapshot {
  return { jobs: metrics.snapshot(), mirrors: { ...mirrorCounters, evictions: { ...mirrorCounters.evictions } }, pools: repositoryPoolMetrics() };
}

/** A snapshot another process sent, numbers only (a malformed one reads as nothing). */
export function deriveProcessSnapshotFrom(value: unknown): DeriveProcessSnapshot | undefined {
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!value || typeof value !== 'object') return undefined;
  const { jobs, mirrors, pools } = value as Partial<DeriveProcessSnapshot>;
  if (!jobs || typeof jobs.derivers !== 'object' || !mirrors || !pools) return undefined;
  if (![mirrors.clones, mirrors.fetches, mirrors.fetchedBytes, pools.indexBytes, pools.repositories, pools.forcedEvictions].every(finite)) return undefined;
  const derivers: Record<string, DeriverTotals> = {};
  for (const [deriver, totals] of Object.entries(jobs.derivers ?? {})) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(deriver) || !totals || !finite(totals.jobs) || !finite(totals.failed)) continue;
    const steps = {} as Record<DeriveStep, Histogram>;
    let ok = true;
    for (const step of DERIVE_STEPS) {
      const histogram = totals.steps?.[step];
      if (!histogram || !finite(histogram.count) || !finite(histogram.sum) || !Array.isArray(histogram.buckets)
        || histogram.buckets.length !== BOUNDS.length || !histogram.buckets.every(finite)) { ok = false; break; }
      steps[step] = { count: histogram.count, sum: histogram.sum, buckets: [...histogram.buckets] };
    }
    if (ok) derivers[deriver] = { jobs: totals.jobs, failed: totals.failed, steps };
  }
  const evictions = Object.fromEntries(Object.entries(mirrors.evictions ?? {}).filter(([reason, count]) => /^[a-z]{1,16}$/.test(reason) && finite(count)));
  return { jobs: { derivers }, mirrors: { clones: mirrors.clones, fetches: mirrors.fetches, fetchedBytes: mirrors.fetchedBytes, evictions },
    pools: { indexBytes: pools.indexBytes, repositories: pools.repositories, forcedEvictions: pools.forcedEvictions } };
}

/** `karmax_derive_step_seconds` and `karmax_derive_jobs_total` of the process that runs the queue. */
export function deriveJobLines(snapshot: DeriveJobsSnapshot): string[] {
  const derivers = Object.entries(snapshot.derivers);
  const lines = ['# TYPE karmax_derive_step_seconds histogram'];
  for (const [deriver, totals] of derivers)
    for (const step of DERIVE_STEPS) {
      const histogram = totals.steps[step];
      for (let i = 0; i < BOUNDS.length; i++) lines.push(`karmax_derive_step_seconds_bucket{deriver="${deriver}",step="${step}",le="${BOUNDS[i]}"} ${histogram.buckets[i]}`);
      lines.push(`karmax_derive_step_seconds_bucket{deriver="${deriver}",step="${step}",le="+Inf"} ${histogram.count}`,
        `karmax_derive_step_seconds_count{deriver="${deriver}",step="${step}"} ${histogram.count}`,
        `karmax_derive_step_seconds_sum{deriver="${deriver}",step="${step}"} ${histogram.sum}`);
    }
  lines.push('# TYPE karmax_derive_jobs_total counter');
  for (const [deriver, totals] of derivers)
    lines.push(`karmax_derive_jobs_total{deriver="${deriver}",outcome="ok"} ${totals.jobs - totals.failed}`,
      `karmax_derive_jobs_total{deriver="${deriver}",outcome="failed"} ${totals.failed}`);
  return lines;
}

/**
 * The Git mirror cache (one directory per installation: its gauges once) and
 * each process's mirror counters and restic pools, labelled `process`
 * (`gateway`, `worker`): Files reads in the gateway, derivations, publishes
 * and merges in the worker.
 */
export function readerLines(processes: Record<string, Pick<DeriveProcessSnapshot, 'mirrors' | 'pools'>>): string[] {
  const cache = mirrorCache();
  const each = (render: (process: string, snapshot: Pick<DeriveProcessSnapshot, 'mirrors' | 'pools'>) => string[]) =>
    Object.entries(processes).flatMap(([process, snapshot]) => render(process, snapshot));
  return ['# TYPE karmax_git_mirrors gauge', `karmax_git_mirrors ${cache.count}`,
    '# TYPE karmax_git_mirror_bytes gauge', `karmax_git_mirror_bytes ${cache.bytes}`,
    '# TYPE karmax_git_mirror_clones_total counter', ...each((process, s) => [`karmax_git_mirror_clones_total{process="${process}"} ${s.mirrors.clones}`]),
    '# TYPE karmax_git_mirror_fetches_total counter', ...each((process, s) => [`karmax_git_mirror_fetches_total{process="${process}"} ${s.mirrors.fetches}`]),
    '# TYPE karmax_git_mirror_fetched_bytes_total counter', ...each((process, s) => [`karmax_git_mirror_fetched_bytes_total{process="${process}"} ${s.mirrors.fetchedBytes}`]),
    '# TYPE karmax_git_mirror_evictions_total counter',
    ...each((process, s) => Object.entries(s.mirrors.evictions).map(([reason, count]) => `karmax_git_mirror_evictions_total{process="${process}",reason="${reason}"} ${count}`)),
    // The native restic reader's open repositories (src/world/restic-native/pool.ts, #1666): each process has its own pool.
    '# TYPE karmax_restic_pool_index_bytes gauge', ...each((process, s) => [`karmax_restic_pool_index_bytes{process="${process}"} ${s.pools.indexBytes}`]),
    '# TYPE karmax_restic_pool_repositories gauge', ...each((process, s) => [`karmax_restic_pool_repositories{process="${process}"} ${s.pools.repositories}`]),
    '# TYPE karmax_restic_pool_forced_evictions_total counter', ...each((process, s) => [`karmax_restic_pool_forced_evictions_total{process="${process}"} ${s.pools.forcedEvictions}`])];
}

/** This process's: the queue's jobs where it runs (the worker child in process mode, else the one process), and every process's readers. */
export const deriveMetrics = new DeriveMetrics();
