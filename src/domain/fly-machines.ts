/**
 * What a Fly.io machine of a Computer is and what it costs: one table for
 * ranking it (computer-limits.ts), holding credit for it (managed-compute.ts)
 * and booking its usage (world/fly.ts), so the three cannot disagree. Until
 * 2026-12-02 the ranking line priced Fly at shared CPUs (~$0.0037 per vCPU-hour)
 * while every machine ran on performance CPUs (~$0.053 in fra), so "Any" ranked
 * Fly second-cheapest when it is the dearest VM provider tavya has (task #1164:
 * a $460.96 November Fly bill, mostly 8- and 16-CPU machines).
 */

/** docs.fly.io/about/pricing (checked 2026-12-02: performance-1x with 2 GB is
 * $33/month, extra memory $6 per GB-month, a volume $0.15 per GB-month): per
 * second, in the cheapest regions (iad, ewr), before the region's multiplier. */
export const FLY_PRICE_PER_VCPU_SECOND = { shared: 0.0000008465, performance: 0.000012732 } as const;
export const FLY_INCLUDED_RAM_GB_PER_VCPU = { shared: 0.25, performance: 2 } as const;
export const FLY_RAM_PRICE_PER_GB_SECOND = 0.000002316;
export const FLY_VOLUME_PRICE_PER_GB_MONTH = 0.15;
export const FLY_REGION_MULTIPLIER: Record<string, number> = {
  iad: 1, ewr: 1, ams: 1.038461538, arn: 1.038461538, fra: 1.153846154, lhr: 1.134615385, cdg: 1.134615385,
};
/** A region not in the table is priced as at least this dear. */
const UNKNOWN_REGION_MULTIPLIER = 1.2;
export const FLY_DEFAULT_REGION = 'fra';

export interface FlyGuest { cpu_kind: 'shared' | 'performance'; cpus: number; memory_mb: number }

/**
 * The smallest Fly guest that covers a shape, always of performance CPUs
 * (2–8 GB each; memory in 1 GB steps): a Computer's CPUs are whole CPUs on
 * every provider. A shared vCPU is not one: Fly guarantees it 6.25% of a core
 * (docs.fly.io/machines/cpu-performance), and sizes a volume's bandwidth by the
 * guest (docs.fly.io/volumes/overview): shared-cpu-2x 16 MiB/s, which wrote
 * 11.4 MiB/s when measured, against performance-2x's 64 MiB/s. Restoring
 * pramana's 31 GB of data on a "2 CPU" shared-cpu-2x took longer than setup's
 * 30 minutes (#191/#192, 2026-11-09), a 500 MB restore 3.2× as long as on
 * performance-2x (wiki incidents/lessons).
 */
export function flyGuest(shape: { cpu: number; memoryMb: number }): FlyGuest {
  const memory = Math.ceil(shape.memoryMb / 1024) * 1024;
  for (const cpus of [1, 2, 4, 8, 16].filter((value) => value >= shape.cpu))
    if (memory <= cpus * 8192) return { cpu_kind: 'performance', cpus, memory_mb: Math.max(memory, cpus * 2048) };
  throw new Error(`Fly machines have at most 16 CPUs and 128 GB of memory, not ${shape.cpu} CPU · ${Math.round(shape.memoryMb / 1024)} GB`);
}

/** US dollars per second for a started machine of `guest` in `region`. */
export function flyComputeDollarsPerSecond(guest: FlyGuest, region?: string): number {
  const extra = Math.max(0, guest.memory_mb / 1024 - guest.cpus * FLY_INCLUDED_RAM_GB_PER_VCPU[guest.cpu_kind]);
  return (guest.cpus * FLY_PRICE_PER_VCPU_SECOND[guest.cpu_kind] + extra * FLY_RAM_PRICE_PER_GB_SECOND)
    * (FLY_REGION_MULTIPLIER[region ?? ''] ?? UNKNOWN_REGION_MULTIPLIER);
}

export function flyVolumeDollarsPerSecond(sizeGb: number): number { return sizeGb * FLY_VOLUME_PRICE_PER_GB_MONTH / (30 * 86_400); }
