/**
 * Environment changes an agent proposes (wiki features/project-environment):
 * the exact Setup / Install / Boot edit to the project's recipe, with each new
 * command's run in the proposing task's world (exit code, duration). An agent
 * never edits the recipe itself, even one holding project:settings:write: the
 * recipe runs in every future task, often as `curl | sh`, so a person (or
 * whoever confirms the Review) always sees it first.
 *
 * Two ways it is decided, one record:
 * - `review`: it rides with the task's Review, beside the code that needs it,
 *   and is applied when the Review is confirmed (the settleResourceReview
 *   activity), unless excluded there. A cancelled task never applies it.
 * - `approval`: a task that will not reach Review soon (long-running or
 *   coordinating work, or its workflow has no Review that applies it) asks its
 *   Authorizer (wiki features/task-authorizer): Apply or Decline on the request.
 *
 * Kept in kv under `environment-change:<taskId>:<id>`. A task has at most one
 * pending change: proposing again replaces it (superseded).
 */
import { randomUUID } from 'node:crypto';
import type { Store } from '../store/db.js';
import type { ProjectEnvironmentSpec } from '../domain/types.js';
import { ProjectEnvironment } from '../store/project-environment.js';
import { ValidationError } from './errors.js';
import { BUILDING_PROVIDERS, buildProvider, startEnvironmentBuild, type BuildConnections } from '../world/environment-build-start.js';

export type EnvironmentField = 'setup' | 'install' | 'boot';

/** The fields an edit names, with their whole new value (PATCH semantics: unnamed fields stay as they are;
 *  `install` per repository, an empty list removes that repository's commands). */
export interface EnvironmentEdit { setup?: string[]; install?: Record<string, string[]>; boot?: string[] }

/** One new command, run in the proposing task's world before it was proposed. */
export interface EnvironmentCheck { field: EnvironmentField; repository?: string; command: string; exitCode: number; durationMs: number; ranAt: number }

export interface EnvironmentChange {
  id: string;
  taskId: string;
  projectId: string;
  organizationId: string;
  change: EnvironmentEdit;
  /** The named fields as the recipe had them when proposed: the diff's left side. */
  before: EnvironmentEdit;
  checks: EnvironmentCheck[];
  why?: string;
  via: 'review' | 'approval';
  status: 'pending' | 'applied' | 'declined' | 'superseded' | 'withdrawn';
  /** Review: left out of this Confirm. */
  excluded?: boolean;
  /** Approval: ignored (asks nobody, still answerable). */
  dismissed?: boolean;
  /** Approval: who was asked (the task's Authorizer, else the project's maintainers). */
  audience?: string[];
  authorizerRoute?: unknown;
  createdAt: number;
  updatedAt: number;
  resolution?: { action: 'apply' | 'decline'; by: string; at: number };
  /** What applying did: the recipe's new build digest, the build it started (or why none), and
   *  whether the recipe had changed since and the edit was merged into it. */
  applied?: { merged?: boolean; build?: { provider: string; digest: string }; buildError?: string };
  withdrawn?: { by: string; reason: string };
}

export const ENVIRONMENT_CHANGE_PREFIX = 'environment-change:';
const key = (taskId: string, id: string) => `${ENVIRONMENT_CHANGE_PREFIX}${taskId}:${id}`;

type Kv = Pick<Store, 'kvGet' | 'kvSet' | 'kvEntries'>;

export const MAX_COMMANDS = 40;
export const MAX_COMMAND_LENGTH = 4000;

/** The edit as asked: each named field a list of commands (a string is one command per line), trimmed. */
export function normalizeEdit(input: { setup?: unknown; install?: unknown; boot?: unknown }): EnvironmentEdit {
  const list = (value: unknown, what: string): string[] => {
    const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split('\n') : undefined;
    if (!raw) throw new ValidationError(`${what} is a list of commands`);
    const commands = raw.map((command) => String(command ?? '').trim()).filter(Boolean);
    if (commands.length > MAX_COMMANDS) throw new ValidationError(`${what}: at most ${MAX_COMMANDS} commands`);
    const long = commands.find((command) => command.length > MAX_COMMAND_LENGTH);
    if (long) throw new ValidationError(`${what}: a command is longer than ${MAX_COMMAND_LENGTH} characters; put it in a script in the repository`);
    return commands;
  };
  const edit: EnvironmentEdit = {};
  if (input.setup !== undefined && input.setup !== null) edit.setup = list(input.setup, 'setup');
  if (input.boot !== undefined && input.boot !== null) edit.boot = list(input.boot, 'boot');
  if (input.install !== undefined && input.install !== null) {
    if (typeof input.install !== 'object' || Array.isArray(input.install))
      throw new ValidationError('install maps each repository to its commands: {"<repository>": ["npm ci"]}');
    edit.install = Object.fromEntries(Object.entries(input.install as Record<string, unknown>)
      .map(([repository, commands]) => [repository.trim(), list(commands, `install in ${repository}`)]));
    if (!Object.keys(edit.install).length) delete edit.install;
  }
  return edit;
}

/** The named fields as `spec` has them. */
export function editedFields(spec: ProjectEnvironmentSpec | undefined, edit: EnvironmentEdit): EnvironmentEdit {
  return {
    ...(edit.setup ? { setup: [...(spec?.setup ?? [])] } : {}),
    ...(edit.install ? { install: Object.fromEntries(Object.keys(edit.install).map((name) => [name, [...(spec?.install?.[name] ?? [])]])) } : {}),
    ...(edit.boot ? { boot: [...(spec?.boot ?? [])] } : {}),
  };
}

const same = (a: readonly string[] = [], b: readonly string[] = []) => a.length === b.length && a.every((value, index) => value === b[index]);

/** Whether the edit changes nothing the recipe has now. */
export function changesNothing(spec: ProjectEnvironmentSpec | undefined, edit: EnvironmentEdit): boolean {
  const now = editedFields(spec, edit);
  return same(now.setup, edit.setup) && same(now.boot, edit.boot)
    && Object.entries(edit.install ?? {}).every(([name, commands]) => same(now.install?.[name], commands));
}

/** The commands an edit adds (not in that field now): what the proposing task must have run. */
export function newCommands(spec: ProjectEnvironmentSpec | undefined, edit: EnvironmentEdit): Array<{ field: EnvironmentField; repository?: string; command: string }> {
  const out: Array<{ field: EnvironmentField; repository?: string; command: string }> = [];
  const added = (now: readonly string[] = [], next: readonly string[] = []) => next.filter((command) => !now.includes(command));
  for (const command of added(spec?.setup, edit.setup)) out.push({ field: 'setup', command });
  for (const [repository, commands] of Object.entries(edit.install ?? {}))
    for (const command of added(spec?.install?.[repository], commands)) out.push({ field: 'install', repository, command });
  for (const command of added(spec?.boot, edit.boot)) out.push({ field: 'boot', command });
  return out;
}

/**
 * The value a field takes when the change is applied to `current`: the
 * proposed one when nobody changed the field since it was proposed; else the
 * proposal's own additions and removals applied to what it is now, so a
 * person's later edit to the same field is kept rather than overwritten.
 */
export function mergedField(before: readonly string[], proposed: readonly string[], current: readonly string[]): string[] {
  if (same(before, current)) return [...proposed];
  const removed = new Set(before.filter((command) => !proposed.includes(command)));
  const kept = current.filter((command) => !removed.has(command));
  return [...kept, ...proposed.filter((command) => !before.includes(command) && !kept.includes(command))];
}

/** The PATCH a change makes to the recipe as it is now, and whether that differs from its proposed values. */
export function patchFor(change: Pick<EnvironmentChange, 'change' | 'before'>, current: ProjectEnvironmentSpec | undefined): { patch: ProjectEnvironmentSpec; merged: boolean } {
  let merged = false;
  const field = (before: readonly string[] = [], proposed: readonly string[], now: readonly string[] = []) => {
    if (!same(before, now)) merged = true;
    return mergedField(before, proposed, now);
  };
  const patch: ProjectEnvironmentSpec = {};
  if (change.change.setup) patch.setup = field(change.before.setup, change.change.setup, current?.setup);
  if (change.change.boot) patch.boot = field(change.before.boot, change.change.boot, current?.boot);
  if (change.change.install) patch.install = Object.fromEntries(Object.entries(change.change.install)
    .map(([name, commands]) => [name, field(change.before.install?.[name], commands, current?.install?.[name])]));
  return { patch, merged };
}

// ── records ──

export async function environmentChange(store: Pick<Store, 'kvGet'>, taskId: string, id: string): Promise<EnvironmentChange | undefined> {
  try { const raw = await store.kvGet(key(taskId, id)); return raw ? JSON.parse(raw) as EnvironmentChange : undefined; }
  catch { return undefined; }
}

/** A task's environment changes, oldest first. */
export async function taskEnvironmentChanges(store: Pick<Store, 'kvEntries'>, taskId: string): Promise<EnvironmentChange[]> {
  const out: EnvironmentChange[] = [];
  for (const { value } of await store.kvEntries(`${ENVIRONMENT_CHANGE_PREFIX}${taskId}:`)) {
    try { out.push(JSON.parse(value) as EnvironmentChange); } catch { /* unreadable: skip */ }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export async function saveEnvironmentChange(store: Pick<Store, 'kvSet'>, change: EnvironmentChange): Promise<EnvironmentChange> {
  await store.kvSet(key(change.taskId, change.id), JSON.stringify(change));
  return change;
}

/** Record a new pending change; the task's earlier pending one is superseded by it. */
export async function recordEnvironmentChange(store: Kv, input: Omit<EnvironmentChange, 'id' | 'status' | 'createdAt' | 'updatedAt'>)
  : Promise<{ change: EnvironmentChange; superseded: EnvironmentChange[] }> {
  const now = Date.now();
  const superseded: EnvironmentChange[] = [];
  for (const prior of await taskEnvironmentChanges(store, input.taskId)) {
    if (prior.status !== 'pending') continue;
    superseded.push(await saveEnvironmentChange(store, { ...prior, status: 'superseded', updatedAt: now }));
  }
  const change: EnvironmentChange = { ...input, id: `env_${randomUUID().replace(/-/g, '').slice(0, 20)}`, status: 'pending', createdAt: now, updatedAt: now };
  return { change: await saveEnvironmentChange(store, change), superseded };
}

// ── applying ──

/**
 * Apply a pending change: PATCH the recipe (only the fields it names), and
 * start a build where the project's computer bakes setup into an image and
 * the build's recipe changed. A build that cannot start is recorded, never
 * thrown: the recipe is applied, and Build now retries it.
 */
export async function applyEnvironmentChange(store: Store, change: EnvironmentChange, by: string,
  connections?: BuildConnections): Promise<EnvironmentChange> {
  if (change.status !== 'pending') return change;
  const environments = new ProjectEnvironment(store);
  const before = await environments.spec(change.projectId);
  const { patch, merged } = patchFor(change, before);
  const after = await environments.patchSpec(change.projectId, patch);
  const applied: EnvironmentChange['applied'] = merged ? { merged } : {};
  const project = await store.getProject(change.projectId);
  if (project && environments.digest(after) !== environments.digest(before ?? {}) && (after.setup?.length || after.image || after.includeDocker)) {
    try {
      const provider = await buildProvider(store, project, connections);
      if (BUILDING_PROVIDERS.has(provider)) applied.build = await startEnvironmentBuild(store, project, connections, provider);
    } catch (error) { applied.buildError = error instanceof Error ? error.message : String(error); }
  }
  const now = Date.now();
  const next = await saveEnvironmentChange(store, { ...change, status: 'applied', updatedAt: now,
    resolution: { action: 'apply', by, at: now }, applied });
  await store.appendAudit({ principalId: by, action: 'environment:change-apply', scopeKey: `project:${change.projectId}`,
    detail: { changeId: change.id, taskId: change.taskId, patch, ...applied } });
  return next;
}

/** On a confirmed Review: apply the task's pending Review change unless it was excluded. */
export async function settleReviewedEnvironmentChanges(store: Store, taskId: string, connections?: BuildConnections): Promise<EnvironmentChange[]> {
  const applied: EnvironmentChange[] = [];
  for (const change of await taskEnvironmentChanges(store, taskId)) {
    if (change.status !== 'pending' || change.via !== 'review' || change.excluded) continue;
    applied.push(await applyEnvironmentChange(store, change, `task:${taskId}:review`, connections));
  }
  return applied;
}

// ── words ──

const FIELD_NAMES: Record<EnvironmentField, string> = { setup: 'Setup', install: 'Install', boot: 'Boot' };

/** "Setup and Install in app": the fields a change names. */
export function changedFieldsWords(change: Pick<EnvironmentChange, 'change'>): string {
  const names = [
    ...(change.change.setup ? ['Setup'] : []),
    ...Object.keys(change.change.install ?? {}).map((name) => `Install in ${name}`),
    ...(change.change.boot ? ['Boot'] : []),
  ];
  return names.length <= 1 ? names[0] ?? 'the environment' : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** The change as a diff per field ("- " removed, "+ " added, "  " kept), and each new command's run. */
export function environmentDiffMarkdown(change: Pick<EnvironmentChange, 'change' | 'before' | 'checks'>): string {
  const blocks: string[] = [];
  const diff = (title: string, before: readonly string[] = [], after: readonly string[] = []) => {
    const lines = [...before.filter((command) => !after.includes(command)).map((command) => `- ${command}`),
      ...after.map((command) => `${before.includes(command) ? ' ' : '+'} ${command}`)];
    blocks.push(`**${title}**\n\n\`\`\`diff\n${lines.length ? lines.join('\n') : '(empty)'}\n\`\`\``);
  };
  if (change.change.setup) diff(FIELD_NAMES.setup, change.before.setup, change.change.setup);
  for (const [name, commands] of Object.entries(change.change.install ?? {})) diff(`Install in ${name}`, change.before.install?.[name], commands);
  if (change.change.boot) diff(FIELD_NAMES.boot, change.before.boot, change.change.boot);
  if (change.checks.length) blocks.push(`Ran in the task's computer:\n${change.checks.map((check) =>
    `- ${check.exitCode === 0 ? '✓' : '✗'} \`${check.command.length > 120 ? `${check.command.slice(0, 117)}…` : check.command}\` · ${formatDuration(check.durationMs)}`).join('\n')}`);
  return blocks.join('\n\n');
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const seconds = Math.round(ms / 1000);
  return seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}
