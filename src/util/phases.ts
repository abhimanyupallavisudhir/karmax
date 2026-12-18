import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Where one request's time goes, step by step (task #1579: a Files save on
 * tavya.io took 2–5 s and nobody could say where). A request opens a
 * {@link Phases} with {@link withPhases}; code on its way wraps a step in
 * {@link phase}, which adds the step's wall time and count to it, and costs
 * nothing when no request is being measured. Steps may nest (a write's lock
 * holds a database read) and may overlap (two packs uploading at once), so
 * steps are not meant to add up to the total: each says how long it took.
 *
 * The gateway answers with them as a `Server-Timing` header, so a client (or
 * scripts/bench-files-save.ts) reads the steps of every save it makes.
 */
export interface PhaseTotal { ms: number; count: number }

export class Phases {
  readonly started = performance.now();
  readonly totals = new Map<string, PhaseTotal>();

  add(name: string, ms: number): void {
    const total = this.totals.get(name);
    if (total) { total.ms += ms; total.count++; } else this.totals.set(name, { ms, count: 1 });
  }

  /** Milliseconds since the request began. */
  elapsed(): number { return performance.now() - this.started; }

  /** The steps as a Server-Timing header (`name;dur=12.3;desc="3"`, desc the count), the whole as `total`. */
  serverTiming(): string {
    const entries = [...this.totals].map(([name, total]) => `${name.replace(/[^\w.-]/g, '_')};dur=${total.ms.toFixed(1)};desc="${total.count}"`);
    return [...entries, `total;dur=${this.elapsed().toFixed(1)}`].join(', ');
  }

  summary(): Record<string, PhaseTotal> {
    return Object.fromEntries([...this.totals].map(([name, total]) => [name, { ms: Math.round(total.ms * 10) / 10, count: total.count }]));
  }
}

const local = new AsyncLocalStorage<Phases>();

/** Run `work` measuring its steps into `phases`. */
export function withPhases<T>(phases: Phases, work: () => T): T { return local.run(phases, work); }

/** The steps of the request being measured, if any. */
export function currentPhases(): Phases | undefined { return local.getStore(); }

/** `work`, its time added to step `name` of the request being measured. */
export async function phase<T>(name: string, work: () => Promise<T>): Promise<T> {
  const phases = local.getStore();
  if (!phases) return work();
  const start = performance.now();
  try { return await work(); } finally { phases.add(name, performance.now() - start); }
}

/** Parse a Server-Timing header back into steps (the benchmark's side). */
export function parseServerTiming(header: string | null | undefined): Record<string, PhaseTotal> {
  const steps: Record<string, PhaseTotal> = {};
  for (const entry of (header ?? '').split(',')) {
    const [name, ...params] = entry.trim().split(';');
    if (!name) continue;
    const dur = Number(/^dur=(.+)$/.exec(params.find((param) => param.startsWith('dur=')) ?? '')?.[1] ?? NaN);
    const count = Number(/^desc="?(\d+)"?$/.exec(params.find((param) => param.startsWith('desc=')) ?? '')?.[1] ?? 1);
    if (Number.isFinite(dur)) steps[name] = { ms: dur, count };
  }
  return steps;
}
