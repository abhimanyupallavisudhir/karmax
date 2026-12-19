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
  'base', 'target', 'repoBranches', 'multiPr', 'copyGlobs', 'remote', 'landingAuthority', 'otherAttempts', 'responder', 'authorizer', 'autonomy', 'confirm',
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
 * (`PATCH /api/projects/:id {config: {multiPr, remote, landingAuthority}}`,
 * project creation). Their one home is the project's shared row, the one Task
 * defaults show: a write to the config lands there (null: back to what the
 * project inherits), the stored config never holds them, and the project API
 * reads them back from the row. Every reader resolves them the same way: the
 * project's row, its organization's, the field default (wiki
 * features/project-settings-home).
 * Before 2026-12-07 `multiPr`, and before 2026-12-08 `remote` and
 * `landingAuthority`, had two homes: Task defaults and top-level tasks used the
 * row, sub-tasks (and, for `landingAuthority`, landing steps the workflow calls
 * without one) used the config copy. */
export const SETTINGS_OWNED_PROJECT_CONFIG = ['multiPr', 'remote', 'landingAuthority'] as const;
export type SettingsOwnedProjectConfig = typeof SETTINGS_OWNED_PROJECT_CONFIG[number];

/** The deprecated config flag that once said `remote: 'pr'` (wiki plans/PLAN-git-config §5). */
const LEGACY_OPEN_GITHUB_PR = 'openGithubPr';

const REMOTE_POLICIES = ['none', 'push', 'pr'];
const LANDING_AUTHORITIES = ['auto', 'external', 'karmax'];

/** A project config split into the fields stored with the project and those
 * stored in its shared settings row (SETTINGS_OWNED_PROJECT_CONFIG). The
 * deprecated `openGithubPr: true` is read as `remote: 'pr'` when no `remote` is
 * given; it is never stored either. */
export function splitSettingsOwnedConfig<T extends Record<string, unknown>>(config: T): { rest: T; owned: Partial<Record<SettingsOwnedProjectConfig, unknown>> } {
  const rest = { ...config };
  const owned: Partial<Record<SettingsOwnedProjectConfig, unknown>> = {};
  for (const key of SETTINGS_OWNED_PROJECT_CONFIG) {
    if (!Object.prototype.hasOwnProperty.call(rest, key)) continue;
    owned[key] = rest[key];
    delete rest[key];
  }
  if (Object.prototype.hasOwnProperty.call(rest, LEGACY_OPEN_GITHUB_PR)) {
    if (rest[LEGACY_OPEN_GITHUB_PR] === true && owned.remote === undefined) owned.remote = 'pr';
    delete rest[LEGACY_OPEN_GITHUB_PR];
  }
  return { rest, owned };
}

/** Checks a settings-owned config value; null/undefined is "inherit". A hosted
 * installation refuses `remote: 'none'`: its worlds are disposable, so a merge
 * kept only in one would be lost. */
export function settingsOwnedConfigValue(key: SettingsOwnedProjectConfig, value: unknown,
  hosted = process.env.KARMAX_DEPLOYMENT === 'hosted'): boolean | string | undefined {
  if (value === null || value === undefined) return undefined;
  if (key === 'multiPr') {
    if (typeof value !== 'boolean') throw new Error('multiPr must be true or false (or null to inherit)');
    return value;
  }
  const allowed = key === 'remote' ? REMOTE_POLICIES : LANDING_AUTHORITIES;
  if (typeof value !== 'string' || !allowed.includes(value))
    throw new Error(`${key} must be ${allowed.join(', ')} (or null to inherit)`);
  if (key === 'remote' && value === 'none' && hosted)
    throw new Error('hosted GitHub projects require remote policy "pr" or the advanced direct-push policy');
  return value;
}

/** What a task gets for a settings-owned field, from the value it resolves to
 * (the project's own, else its organization's): the field default when there is
 * none, and for `remote` the hosted policy — a disposable hosted world lands by
 * pull request (`none` or nothing means `pr`), and repositories tavya hosts
 * land by push. */
export function effectiveSettingsOwnedValue(key: SettingsOwnedProjectConfig, value: unknown,
  context: { hosted: boolean; landsByPush: boolean }): unknown {
  if (key === 'multiPr') return value ?? true;
  if (key === 'landingAuthority') return value ?? 'auto';
  if (context.hosted) return context.landsByPush ? 'push' : value === undefined || value === null || value === 'none' ? 'pr' : value;
  return value ?? 'none';
}
