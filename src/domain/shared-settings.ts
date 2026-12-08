/** Shared settings are declared once and consumed by every workflow that has a
 * field with the same name; Task defaults save them in this row. */
export const COMMON_SETTINGS_WORKFLOW = '__common__';

/** The settings Task defaults save in the shared row. Only that row holds them:
 * Task defaults store a field only when it differs from what it inherits, so a
 * copy left in a workflow row (from before the field moved to Task defaults)
 * would win forever and the saved value would revert on reload. Reads ignore
 * such copies, writes to a workflow row route them into the shared row, and a
 * boot migration moved the old ones there. */
export const SHARED_SETTING_NAMES: ReadonlySet<string> = new Set([
  'base', 'target', 'repoBranches', 'multiPr', 'copyGlobs', 'remote', 'landingAuthority', 'otherAttempts', 'responder', 'confirm',
]);

/** Settings rows that are not a workflow's: their keys are never shared fields. */
const NON_WORKFLOW_SETTINGS = new Set([COMMON_SETTINGS_WORKFLOW, 'agent-queue', 'appearance', 'authorization', 'explanation',
  'github-deployment-monitor', 'mcp', 'payments', 'timing', 'vault']);

export const isWorkflowSettings = (workflow: string): boolean => !NON_WORKFLOW_SETTINGS.has(workflow);

/** A workflow row's values split into its own and the shared ones. */
export function splitSharedSettings(workflow: string, values: Record<string, unknown>): { own: Record<string, unknown>; shared: Record<string, unknown> } {
  if (!isWorkflowSettings(workflow)) return { own: values, shared: {} };
  const own: Record<string, unknown> = {};
  const shared: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) (SHARED_SETTING_NAMES.has(key) ? shared : own)[key] = value;
  return { own, shared };
}

/** Task defaults the project API also takes as fields of a project's config
 * (`PATCH /api/projects/:id {config: {multiPr}}`, project creation). Their one
 * home is the project's shared row, the one Task defaults show: a write to the
 * config lands there (null: back to what the project inherits), the stored
 * config never holds them, and the project API reads them back from the row.
 * Before 2026-12-07 `multiPr` had two homes. Task defaults and new tasks used
 * the row, sub-tasks used the config copy, and a config write changed only
 * the sub-tasks (wiki features/several-branches § One setting). */
export const SETTINGS_OWNED_PROJECT_CONFIG = ['multiPr'] as const;
export type SettingsOwnedProjectConfig = typeof SETTINGS_OWNED_PROJECT_CONFIG[number];

/** A project config split into the fields stored with the project and those
 * stored in its shared settings row (SETTINGS_OWNED_PROJECT_CONFIG). */
export function splitSettingsOwnedConfig<T extends Record<string, unknown>>(config: T): { rest: T; owned: Partial<Record<SettingsOwnedProjectConfig, unknown>> } {
  const rest = { ...config };
  const owned: Partial<Record<SettingsOwnedProjectConfig, unknown>> = {};
  for (const key of SETTINGS_OWNED_PROJECT_CONFIG) {
    if (!Object.prototype.hasOwnProperty.call(rest, key)) continue;
    owned[key] = rest[key];
    delete rest[key];
  }
  return { rest, owned };
}

/** Checks a settings-owned config value: a boolean, or null/undefined for "inherit". */
export function settingsOwnedConfigValue(key: SettingsOwnedProjectConfig, value: unknown): boolean | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${key} must be true or false (or null to inherit)`);
  return value;
}
