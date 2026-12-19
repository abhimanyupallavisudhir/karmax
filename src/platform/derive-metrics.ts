import { mirrorCache, mirrorCounters } from '../world/git-mirror.js';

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

interface Histogram { count: number; sum: number; buckets: number[] }
interface DeriverTotals { jobs: number; failed: number; steps: Record<DeriveStep, Histogram> }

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

  prometheus(): string[] {
    const lines = ['# TYPE karmax_derive_step_seconds histogram'];
    for (const [deriver, totals] of this.totals)
      for (const step of DERIVE_STEPS) {
        const histogram = totals.steps[step];
        for (let i = 0; i < BOUNDS.length; i++) lines.push(`karmax_derive_step_seconds_bucket{deriver="${deriver}",step="${step}",le="${BOUNDS[i]}"} ${histogram.buckets[i]}`);
        lines.push(`karmax_derive_step_seconds_bucket{deriver="${deriver}",step="${step}",le="+Inf"} ${histogram.count}`,
          `karmax_derive_step_seconds_count{deriver="${deriver}",step="${step}"} ${histogram.count}`,
          `karmax_derive_step_seconds_sum{deriver="${deriver}",step="${step}"} ${histogram.sum}`);
      }
    lines.push('# TYPE karmax_derive_jobs_total counter');
    for (const [deriver, totals] of this.totals)
      lines.push(`karmax_derive_jobs_total{deriver="${deriver}",outcome="ok"} ${totals.jobs - totals.failed}`,
        `karmax_derive_jobs_total{deriver="${deriver}",outcome="failed"} ${totals.failed}`);
    const cache = mirrorCache();
    lines.push('# TYPE karmax_git_mirrors gauge', `karmax_git_mirrors ${cache.count}`,
      '# TYPE karmax_git_mirror_bytes gauge', `karmax_git_mirror_bytes ${cache.bytes}`,
      '# TYPE karmax_git_mirror_clones_total counter', `karmax_git_mirror_clones_total ${mirrorCounters.clones}`,
      '# TYPE karmax_git_mirror_fetches_total counter', `karmax_git_mirror_fetches_total ${mirrorCounters.fetches}`,
      '# TYPE karmax_git_mirror_fetched_bytes_total counter', `karmax_git_mirror_fetched_bytes_total ${mirrorCounters.fetchedBytes}`,
      '# TYPE karmax_git_mirror_evictions_total counter',
      ...Object.entries(mirrorCounters.evictions).map(([reason, count]) => `karmax_git_mirror_evictions_total{reason="${reason}"} ${count}`));
    return lines;
  }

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

/** This process's (the gateway's: derivations run there). */
export const deriveMetrics = new DeriveMetrics();
