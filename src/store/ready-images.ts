import crypto from 'node:crypto';
import type { MachineShape } from '../domain/computer.js';
import type { ReadyImageRepo, ReadyImageResource } from '../domain/ready-image.js';

// Ready images (wiki features/ready-images): one row per build of a project's
// image on a provider, and one plan per project and provider — what a task
// world of that project looked like when it was last made (its repositories,
// at which paths and branches), what the next build copies, and whether one is
// due. Keys are short ids; nothing long is indexed. At most one build per
// project and provider is `building` at a time (the partial unique index).

export const READY_IMAGE_TABLES = `
  CREATE TABLE IF NOT EXISTS ready_images (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, organizationId TEXT NOT NULL, provider TEXT NOT NULL,
    state TEXT NOT NULL, ref TEXT, reason TEXT, error TEXT,
    cpu INTEGER, memoryMb INTEGER, diskGb INTEGER, inputs TEXT, detail TEXT,
    createdAt INTEGER NOT NULL, heartbeatAt INTEGER NOT NULL, readyAt INTEGER, endedAt INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_ready_images_project ON ready_images(projectId, provider, state);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_ready_images_building ON ready_images(projectId, provider) WHERE state = 'building';
  CREATE TABLE IF NOT EXISTS ready_image_plans (
    projectId TEXT NOT NULL, provider TEXT NOT NULL, organizationId TEXT NOT NULL,
    plan TEXT NOT NULL, recordedAt INTEGER NOT NULL, dueReason TEXT, dueAt INTEGER,
    PRIMARY KEY (projectId, provider)
  );
`;
export const READY_IMAGE_TABLE_NAMES = ['ready_images', 'ready_image_plans'] as const;

interface Statement { run(...params: unknown[]): unknown; get(...params: unknown[]): unknown; all(...params: unknown[]): unknown }
export interface ReadyImageDb { prepare(sql: string): Statement }

export type ReadyImageState = 'building' | 'ready' | 'failed' | 'deleted';

/** What a build learned, beside its row's columns. */
export interface ReadyImageDetail {
  repos: ReadyImageRepo[];
  resources: Record<string, ReadyImageResource>;
  /** The world's root, and whether its repositories sit in folders under it. */
  root?: string;
  /** Seconds each phase took (create, setup, installs, data, capture). */
  timings?: Record<string, number>;
  /** Bytes the image's data and dependencies take (`du` of the workspace). */
  bytes?: number;
  builderId?: string;
  /** The plan it was built from: its sources in order, and their layout. */
  sources?: string[];
  nested?: boolean;
  /** What did not work but left a usable image (an install that failed). */
  warnings?: string[];
}

export interface ReadyImage {
  id: string;
  projectId: string;
  organizationId: string;
  provider: string;
  state: ReadyImageState;
  /** The provider's id of the snapshot (E2B: what Sandbox.create takes). */
  ref?: string;
  /** Why it was built ("first image", "nightly", "dependencies changed on main"). */
  reason?: string;
  error?: string;
  shape: MachineShape;
  /** imageInputsDigest of the environment it ran. */
  inputs?: string;
  detail: ReadyImageDetail;
  createdAt: number;
  heartbeatAt: number;
  readyAt?: number;
  endedAt?: number;
}

/** What a task world of the project looked like: the next build makes one the same. */
export interface ReadyImagePlan {
  /** Clone URLs, in the order the world had them (the wiki last, as a task's). */
  sources: string[];
  /** Base branch per source. */
  bases: Record<string, string>;
  /** Folders under the root even for one repository (a task with several branches). */
  nested?: boolean;
  /** The project's wiki among `sources`. */
  wiki?: string;
}

export interface ReadyImagePlanRow {
  projectId: string; provider: string; organizationId: string; plan: ReadyImagePlan; recordedAt: number;
  dueReason?: string; dueAt?: number;
}

const COLUMNS = 'id, projectId, organizationId, provider, state, ref, reason, error, cpu, memoryMb, diskGb, inputs, detail, createdAt, heartbeatAt, readyAt, endedAt';

/** A new build, or undefined when one is already building for this project and provider. */
export async function startReadyImage(db: ReadyImageDb, build: { projectId: string; organizationId: string; provider: string;
  reason: string; shape: MachineShape; inputs: string; now?: number; id?: string }): Promise<ReadyImage | undefined> {
  const now = build.now ?? Date.now();
  const id = build.id ?? `rimg_${crypto.randomBytes(8).toString('hex')}`;
  try {
    await db.prepare(`INSERT INTO ready_images (${COLUMNS}) VALUES (?, ?, ?, ?, 'building', NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`)
      .run(id, build.projectId, build.organizationId, build.provider, build.reason, int(build.shape.cpu), int(build.shape.memoryMb),
        int(build.shape.diskGb), build.inputs, JSON.stringify({ repos: [], resources: {} } satisfies ReadyImageDetail), now, now);
  } catch (error) {
    if (/unique|constraint/i.test(String((error as Error)?.message ?? error))) return undefined;
    throw error;
  }
  return getReadyImage(db, id);
}

export async function heartbeatReadyImage(db: ReadyImageDb, id: string, detail?: Partial<ReadyImageDetail>, now = Date.now()): Promise<void> {
  if (!detail) { await db.prepare(`UPDATE ready_images SET heartbeatAt = ? WHERE id = ? AND state = 'building'`).run(now, id); return; }
  const current = await getReadyImage(db, id);
  if (!current) return;
  await db.prepare(`UPDATE ready_images SET heartbeatAt = ?, detail = ? WHERE id = ? AND state = 'building'`)
    .run(now, JSON.stringify({ ...current.detail, ...detail }), id);
}

/** The build made its snapshot: it is the project's image now. False when it was given up meanwhile. */
export async function finishReadyImage(db: ReadyImageDb, id: string, ref: string, detail: ReadyImageDetail, now = Date.now()): Promise<boolean> {
  const result = await db.prepare(`UPDATE ready_images SET state = 'ready', ref = ?, detail = ?, readyAt = ?, heartbeatAt = ? WHERE id = ? AND state = 'building'`)
    .run(ref, JSON.stringify(detail), now, now, id) as { changes?: number };
  return Number(result?.changes ?? 1) > 0;
}

export async function failReadyImage(db: ReadyImageDb, id: string, error: string, now = Date.now()): Promise<void> {
  await db.prepare(`UPDATE ready_images SET state = 'failed', error = ?, endedAt = ? WHERE id = ? AND state = 'building'`)
    .run(error.slice(0, 2000), now, id);
}

/** Its snapshot is gone at the provider (or was never made). */
export async function deletedReadyImage(db: ReadyImageDb, id: string, now = Date.now()): Promise<void> {
  await db.prepare(`UPDATE ready_images SET state = 'deleted', endedAt = COALESCE(endedAt, ?) WHERE id = ?`).run(now, id);
}

export async function getReadyImage(db: ReadyImageDb, id: string): Promise<ReadyImage | undefined> {
  const row = await db.prepare(`SELECT ${COLUMNS} FROM ready_images WHERE id = ?`).get(id) as Row | undefined;
  return row ? toImage(row) : undefined;
}

/** The project's builds on `provider` (all providers without), newest first. */
export async function listReadyImages(db: ReadyImageDb, projectId: string, provider?: string): Promise<ReadyImage[]> {
  const rows = (provider
    ? await db.prepare(`SELECT ${COLUMNS} FROM ready_images WHERE projectId = ? AND provider = ? ORDER BY createdAt DESC, id DESC`).all(projectId, provider)
    : await db.prepare(`SELECT ${COLUMNS} FROM ready_images WHERE projectId = ? ORDER BY createdAt DESC, id DESC`).all(projectId)) as Row[];
  return rows.map(toImage);
}

/** Every build in a state, across projects (the sweep's work list). */
export async function readyImagesIn(db: ReadyImageDb, state: ReadyImageState): Promise<ReadyImage[]> {
  return ((await db.prepare(`SELECT ${COLUMNS} FROM ready_images WHERE state = ? ORDER BY createdAt`).all(state)) as Row[]).map(toImage);
}

/** The newest ready image of the project on `provider`. */
export async function newestReadyImage(db: ReadyImageDb, projectId: string, provider: string): Promise<ReadyImage | undefined> {
  const row = await db.prepare(`SELECT ${COLUMNS} FROM ready_images WHERE projectId = ? AND provider = ? AND state = 'ready'
    ORDER BY readyAt DESC, id DESC LIMIT 1`).get(projectId, provider) as Row | undefined;
  return row ? toImage(row) : undefined;
}

/** Forget the oldest ended builds beyond `keep` per project and provider. */
export async function pruneReadyImages(db: ReadyImageDb, projectId: string, provider: string, keep: number): Promise<void> {
  const rows = (await db.prepare(`SELECT id FROM ready_images WHERE projectId = ? AND provider = ? AND state IN ('failed', 'deleted')
    ORDER BY createdAt DESC, id DESC`).all(projectId, provider)) as Array<{ id: string }>;
  for (const row of rows.slice(keep)) await db.prepare('DELETE FROM ready_images WHERE id = ?').run(row.id);
}

export async function recordReadyImagePlan(db: ReadyImageDb, row: { projectId: string; provider: string; organizationId: string;
  plan: ReadyImagePlan; now?: number }): Promise<void> {
  const now = row.now ?? Date.now();
  await db.prepare(`INSERT INTO ready_image_plans (projectId, provider, organizationId, plan, recordedAt) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (projectId, provider) DO UPDATE SET organizationId = excluded.organizationId, plan = excluded.plan, recordedAt = excluded.recordedAt`)
    .run(row.projectId, row.provider, row.organizationId, JSON.stringify(row.plan), now);
}

export async function readyImagePlan(db: ReadyImageDb, projectId: string, provider: string): Promise<ReadyImagePlanRow | undefined> {
  const row = await db.prepare(`SELECT projectId, provider, organizationId, plan, recordedAt, dueReason, dueAt FROM ready_image_plans
    WHERE projectId = ? AND provider = ?`).get(projectId, provider) as PlanRow | undefined;
  return row ? toPlan(row) : undefined;
}

export async function readyImagePlans(db: ReadyImageDb): Promise<ReadyImagePlanRow[]> {
  return ((await db.prepare(`SELECT projectId, provider, organizationId, plan, recordedAt, dueReason, dueAt FROM ready_image_plans
    ORDER BY recordedAt DESC`).all()) as PlanRow[]).map(toPlan);
}

/** Ask for a build at the next sweep (a task saw its dependencies change, a person pressed Rebuild). Keeps the first reason. */
export async function markReadyImageDue(db: ReadyImageDb, projectId: string, provider: string, reason: string, now = Date.now()): Promise<boolean> {
  const result = await db.prepare(`UPDATE ready_image_plans SET dueReason = ?, dueAt = ? WHERE projectId = ? AND provider = ? AND dueReason IS NULL`)
    .run(reason.slice(0, 300), now, projectId, provider) as { changes?: number };
  return Number(result?.changes ?? 1) > 0;
}

export async function clearReadyImageDue(db: ReadyImageDb, projectId: string, provider: string): Promise<void> {
  await db.prepare('UPDATE ready_image_plans SET dueReason = NULL, dueAt = NULL WHERE projectId = ? AND provider = ?').run(projectId, provider);
}

interface Row {
  id: string; projectId: string; organizationId: string; provider: string; state: string; ref: string | null; reason: string | null;
  error: string | null; cpu: number | null; memoryMb: number | null; diskGb: number | null; inputs: string | null; detail: string | null;
  createdAt: number; heartbeatAt: number; readyAt: number | null; endedAt: number | null;
}
interface PlanRow { projectId: string; provider: string; organizationId: string; plan: string; recordedAt: number; dueReason: string | null; dueAt: number | null }

function toImage(row: Row): ReadyImage {
  const shape: MachineShape = {};
  if (row.cpu != null) shape.cpu = Number(row.cpu);
  if (row.memoryMb != null) shape.memoryMb = Number(row.memoryMb);
  if (row.diskGb != null) shape.diskGb = Number(row.diskGb);
  let detail: ReadyImageDetail = { repos: [], resources: {} };
  try { detail = { ...detail, ...JSON.parse(row.detail ?? '{}') }; } catch { /* kept empty */ }
  return { id: row.id, projectId: row.projectId, organizationId: row.organizationId, provider: row.provider,
    state: row.state as ReadyImageState, ...(row.ref ? { ref: row.ref } : {}), ...(row.reason ? { reason: row.reason } : {}),
    ...(row.error ? { error: row.error } : {}), shape, ...(row.inputs ? { inputs: row.inputs } : {}), detail,
    createdAt: Number(row.createdAt), heartbeatAt: Number(row.heartbeatAt),
    ...(row.readyAt != null ? { readyAt: Number(row.readyAt) } : {}), ...(row.endedAt != null ? { endedAt: Number(row.endedAt) } : {}) };
}

function toPlan(row: PlanRow): ReadyImagePlanRow {
  let plan: ReadyImagePlan = { sources: [], bases: {} };
  try { plan = JSON.parse(row.plan) as ReadyImagePlan; } catch { /* an empty plan builds nothing */ }
  return { projectId: row.projectId, provider: row.provider, organizationId: row.organizationId, plan, recordedAt: Number(row.recordedAt),
    ...(row.dueReason ? { dueReason: row.dueReason } : {}), ...(row.dueAt != null ? { dueAt: Number(row.dueAt) } : {}) };
}

const int = (value: number | undefined) => value == null || !Number.isFinite(value) ? null : Math.round(value);
