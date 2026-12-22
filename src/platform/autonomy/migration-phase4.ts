/**
 * Phase 4 migration of Autonomy (wiki features/autonomy § Migration): every organization and every autonomous project
 * gets a table that does exactly what it did, cell for cell, once, at boot.
 *
 * - An organization: Full (Read, Act, Sensitive and Money Do — Money within the task's budget, as in-budget spends
 *   were automatic; Security and Lending the judge's, Authorizer — which, with no live judge, asks its people, as
 *   before). Its old switch off (kv auto-approve:organization:<org>, “members' Approve all I hold does not apply
 *   here”): Lending Ask, Custom. That is stricter where the organization also has a live judge (it decided what no
 *   member lent; now people do): the report counts those (`switchOffWithJudge`).
 * - An autonomous project (kv autonomy:project:<id>): its table's Full preset. A project that is not gets none
 *   (“Same as organization”: it adds nothing).
 *
 * Never wider (tests/autonomy-migration-phase4.test.ts proves it for every old setting): it only writes what the
 * tables would read anyway, or stricter. One organization's failure never stops the rest: it is retried at the next
 * boot (the marker waits for it), and only it: each organization migrated has a marker of its own.
 */
import { AUTONOMY_KEY } from '../../domain/autonomous-projects.js';
import { autoApproveOrganizationKey } from '../../domain/task-authorizer.js';
import { defaultSettings, ORG_PRESETS, ROWS, tableOf, type AutonomySettings } from '../../domain/autonomy.js';
import type { AutonomyTables } from './tables.js';

export const AUTONOMY_PHASE4_KEY = 'migration:autonomy:phase4:v1';
/** One organization migrated (written right after its tables): a later boot, retrying another, never touches it again. */
export const phase4OrganizationKey = (organizationId: string) => `${AUTONOMY_PHASE4_KEY}:${organizationId}`;

export interface Phase4Store {
  kvGet(key: string): Promise<string | undefined | null>;
  kvSet?(key: string, value: string): Promise<unknown>;
  listOrganizations(): Promise<Array<{ id: string }>>;
  listOrganizationProjects(organizationId: string): Promise<Array<{ id: string }>>;
}

export interface Phase4Report {
  at: number;
  organizations: number;
  byPreset: { full: number; custom: number };
  /** Organizations whose switch was off: Lending Ask. */
  lendingAsk: number;
  /** …of them, with a live judge: stricter than before (people decide what the judge decided). */
  switchOffWithJudge: number;
  /** Autonomous projects given their table's Full. */
  projectsFull: number;
  byOrganization: Record<string, { preset: 'full' | 'custom'; switchOff: boolean; judge: boolean; projectsFull: number }>;
  /** Organizations retried at the next boot. */
  failed: string[];
  /** Organizations an earlier boot migrated. */
  done: number;
}

/** An organization's table as its old switch left it (pure: the never-widen test reads it). */
export function phase4Organization(before: AutonomySettings, switchOff: boolean): AutonomySettings {
  if (!switchOff || tableOf(before).lending === 'ask') return before;
  return { ...before, cells: { ...before.cells, lending: 'ask' } };
}

/** An autonomous project's table: Full, unless it already has a table of its own (then that, as it is). */
export function phase4Project(before: AutonomySettings, stored: boolean): AutonomySettings {
  if (stored && !before.inherit) return before;
  const { inherit: _inherit, ...rest } = before;
  return { ...rest, preset: 'full', cells: {}, exceptions: [] };
}

const customized = (settings: AutonomySettings) => {
  const table = tableOf(settings);
  return ROWS.some((row) => table[row] !== ORG_PRESETS[settings.preset][row]) || settings.exceptions.length > 0 || settings.preset !== 'full';
};

export async function migrateAutonomyPhase4(store: Phase4Store, tables: AutonomyTables | undefined,
  { dryRun = false, judge = async () => false }: {
    dryRun?: boolean;
    /** Whether the organization has a live judge (one that approves requests), for the report. */
    judge?: (organizationId: string) => Promise<boolean>;
  } = {}): Promise<Phase4Report | undefined> {
  if (!dryRun && await store.kvGet(AUTONOMY_PHASE4_KEY)) return undefined;
  if (!dryRun && (!tables || !store.kvSet)) throw new Error('the migration writes through the tables');
  const report: Phase4Report = { at: Date.now(), organizations: 0, byPreset: { full: 0, custom: 0 }, lendingAsk: 0, switchOffWithJudge: 0, projectsFull: 0,
    byOrganization: {}, failed: [], done: 0 };
  for (const { id: organizationId } of await store.listOrganizations()) {
    if (!dryRun && await store.kvGet(phase4OrganizationKey(organizationId))) { report.done++; continue; }
    const switchOff = (await store.kvGet(autoApproveOrganizationKey(organizationId))) === 'disabled';
    const scope = { kind: 'organization' as const, id: organizationId };
    let organization: AutonomySettings | undefined, projectsFull = 0;
    try {
      const projects = (await store.listOrganizationProjects(organizationId)).map((p) => p.id);
      const autonomous: string[] = [];
      for (const projectId of projects) if (await store.kvGet(AUTONOMY_KEY(projectId))) autonomous.push(projectId);
      if (dryRun) {
        const stored = tables ? await tables.getStored(scope) : undefined;
        organization = phase4Organization(stored ?? defaultSettings(scope), switchOff);
        for (const projectId of autonomous) {
          const own = tables ? await tables.getStored({ kind: 'project', id: projectId }) : undefined;
          if (!own) projectsFull++;
        }
      } else {
        // Written even where it changes nothing: stored, the table is what every reader reads (not the old switch).
        ({ after: organization } = await tables!.change(scope, (before) => phase4Organization(before, switchOff),
          { by: 'migration', via: 'migration', mayLoosen: false, force: true }));
        for (const projectId of autonomous) {
          const project = { kind: 'project' as const, id: projectId };
          const stored = !!(await tables!.getStored(project));
          if (stored) continue;
          // Full is a project running itself, which its record already made it: the same behaviour, now in its table.
          await tables!.change(project, (before) => phase4Project(before, false), { by: 'migration', via: 'migration', mayLoosen: true, force: true });
          projectsFull++;
        }
        // (A crash between the two re-runs this one organization at the next boot, against the tables just written.)
        await store.kvSet!(phase4OrganizationKey(organizationId), JSON.stringify({ at: report.at }));
      }
    } catch (error) {
      report.failed.push(organizationId);
      console.error(`  • Autonomy phase 4: ${organizationId}'s tables not written (retried at the next boot): ${(error as Error).message}`);
      continue;
    }
    const preset = customized(organization!) ? 'custom' : 'full';
    const live = await judge(organizationId).catch(() => false);
    report.organizations++;
    report.byPreset[preset]++;
    if (switchOff) report.lendingAsk++;
    if (switchOff && live) report.switchOffWithJudge++;
    report.projectsFull += projectsFull;
    report.byOrganization[organizationId] = { preset, switchOff, judge: live, projectsFull };
  }
  if (!dryRun && !report.failed.length) await store.kvSet!(AUTONOMY_PHASE4_KEY, JSON.stringify(report));
  return report;
}

