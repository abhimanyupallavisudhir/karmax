import type { UsageRecord } from '../domain/auto-size.js';
import type { MachineShape } from '../domain/computer.js';

// What each world of a task used at most (wiki features/auto-computers): its
// machine, its peak memory, disk and load, and whether it ran out of memory or
// disk. Auto sizes a project's next task from its newest rows. One row per
// world generation: a task moved to a bigger machine starts a new row, so the
// estimate sees both the size that was too small and the one that was enough.
// Keys are short ids; nothing long is indexed.

export const WORLD_USAGE_TABLES = `
  CREATE TABLE IF NOT EXISTS world_usage (
    taskId TEXT NOT NULL, generation INTEGER NOT NULL, projectId TEXT NOT NULL, provider TEXT NOT NULL,
    cpu INTEGER, memoryMb INTEGER, diskGb INTEGER, auto INTEGER NOT NULL DEFAULT 0,
    peakMemoryMb INTEGER, peakDiskMb INTEGER, peakLoadCenti INTEGER,
    memoryKills INTEGER NOT NULL DEFAULT 0, outOfMemory INTEGER NOT NULL DEFAULT 0, outOfDisk INTEGER NOT NULL DEFAULT 0,
    startedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    PRIMARY KEY (taskId, generation)
  );
  CREATE INDEX IF NOT EXISTS idx_world_usage_project ON world_usage(projectId, updatedAt);
`;
export const WORLD_USAGE_TABLE = 'world_usage';

interface Statement { run(...params: unknown[]): unknown; get(...params: unknown[]): unknown; all(...params: unknown[]): unknown }
export interface UsageDb { prepare(sql: string): Statement }

/** One reading of a world: what it is, and what it uses (or used at most). */
export interface UsageReading {
  taskId: string;
  generation: number;
  projectId: string;
  provider: string;
  machine?: MachineShape;
  /** Some size was chosen by Auto. */
  auto?: boolean;
  memoryMb?: number;
  diskMb?: number;
  load?: number;
  /** The memory guard's kills so far in this world (a running count). */
  memoryKills?: number;
  outOfMemory?: boolean;
  outOfDisk?: boolean;
  at?: number;
}

const larger = (column: string) => `${column} = CASE WHEN excluded.${column} IS NOT NULL AND (world_usage.${column} IS NULL
  OR excluded.${column} > world_usage.${column}) THEN excluded.${column} ELSE world_usage.${column} END`;
const ever = (column: string) => `${column} = CASE WHEN excluded.${column} = 1 THEN 1 ELSE world_usage.${column} END`;

/** Remember a reading: each peak only grows, an "out of" never clears. */
export async function recordWorldUsage(db: UsageDb, reading: UsageReading): Promise<void> {
  const at = reading.at ?? Date.now();
  const int = (value: number | undefined) => value == null || !Number.isFinite(value) ? null : Math.round(value);
  await db.prepare(`INSERT INTO world_usage (taskId, generation, projectId, provider, cpu, memoryMb, diskGb, auto,
      peakMemoryMb, peakDiskMb, peakLoadCenti, memoryKills, outOfMemory, outOfDisk, startedAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (taskId, generation) DO UPDATE SET
      cpu = COALESCE(excluded.cpu, world_usage.cpu), memoryMb = COALESCE(excluded.memoryMb, world_usage.memoryMb),
      diskGb = COALESCE(excluded.diskGb, world_usage.diskGb), ${ever('auto')},
      ${larger('peakMemoryMb')}, ${larger('peakDiskMb')}, ${larger('peakLoadCenti')}, ${larger('memoryKills')},
      ${ever('outOfMemory')}, ${ever('outOfDisk')}, updatedAt = excluded.updatedAt`).run(
    reading.taskId, reading.generation, reading.projectId, reading.provider,
    int(reading.machine?.cpu), int(reading.machine?.memoryMb), int(reading.machine?.diskGb), reading.auto ? 1 : 0,
    int(reading.memoryMb), int(reading.diskMb), int(reading.load == null ? undefined : reading.load * 100),
    int(reading.memoryKills) ?? 0, reading.outOfMemory || (reading.memoryKills ?? 0) > 0 ? 1 : 0, reading.outOfDisk ? 1 : 0, at, at);
}

interface UsageRow {
  taskId: string; generation: number; cpu: number | null; memoryMb: number | null; diskGb: number | null;
  peakMemoryMb: number | null; peakDiskMb: number | null; peakLoadCenti: number | null;
  outOfMemory: number; outOfDisk: number; updatedAt: number;
}

/** The newest readings of a project's worlds, as Auto reads them. */
export async function projectUsage(db: UsageDb, projectId: string, options: { since: number; limit: number; excludeTaskId?: string }): Promise<UsageRecord[]> {
  const rows = await db.prepare(`SELECT taskId, generation, cpu, memoryMb, diskGb, peakMemoryMb, peakDiskMb, peakLoadCenti,
      outOfMemory, outOfDisk, updatedAt FROM world_usage
    WHERE projectId = ? AND updatedAt >= ? AND taskId <> ? ORDER BY updatedAt DESC LIMIT ?`)
    .all(projectId, options.since, options.excludeTaskId ?? '', options.limit) as UsageRow[];
  return rows.map(toRecord);
}

/** The row of one world, if measured. */
export async function worldUsageRow(db: UsageDb, taskId: string, generation: number): Promise<UsageRecord | undefined> {
  const row = await db.prepare(`SELECT taskId, generation, cpu, memoryMb, diskGb, peakMemoryMb, peakDiskMb, peakLoadCenti,
      outOfMemory, outOfDisk, updatedAt FROM world_usage WHERE taskId = ? AND generation = ?`).get(taskId, generation) as UsageRow | undefined;
  return row ? toRecord(row) : undefined;
}

function toRecord(row: UsageRow): UsageRecord {
  const num = (value: number | null) => value == null ? undefined : Number(value);
  const machine: MachineShape = {};
  if (row.cpu != null) machine.cpu = Number(row.cpu);
  if (row.memoryMb != null) machine.memoryMb = Number(row.memoryMb);
  if (row.diskGb != null) machine.diskGb = Number(row.diskGb);
  const load = num(row.peakLoadCenti);
  return { at: Number(row.updatedAt), machine,
    ...(row.peakMemoryMb != null ? { peakMemoryMb: Number(row.peakMemoryMb) } : {}),
    ...(row.peakDiskMb != null ? { peakDiskMb: Number(row.peakDiskMb) } : {}),
    ...(load != null ? { peakLoad: load / 100 } : {}),
    ...(Number(row.outOfMemory) ? { outOfMemory: true } : {}), ...(Number(row.outOfDisk) ? { outOfDisk: true } : {}) };
}
