/**
 * Environment changes an agent proposes (wiki features/project-environment):
 * the exact Setup / Install / Boot edit to the project's recipe. An agent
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
 * Checked before it can be applied: proposing records it at once (`checking`),
 * and tavya re-runs the Install and Boot commands it adds in the proposing
 * task's computer in the background (src/platform/environment-change-checks.ts).
 * Only a `passed` change is ever applied. Setup is not re-run there: the
 * build that applying starts is its check, followed onto the record.
 *
 * Kept in kv under `environment-change:<taskId>:<id>`; one still needing
 * tavya's follow-up (checking, confirmed while checking, a failure to tell,
 * a build to follow) is also listed under `environment-change-open:`, which
 * the boot and the reconcile sweep read. A task has at most one pending
 * change: proposing again replaces it (superseded).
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

/** One command the change adds to Install or Boot, re-run in the proposing task's computer; no result yet while checking. */
export interface EnvironmentCheck {
  field: EnvironmentField; repository?: string; command: string;
  exitCode?: number; durationMs?: number; ranAt?: number;
  /** The end of its output, when it failed. */
  output?: string;
}

/** `checking` until every check ran; `not-checked` when they could not run (the computer gone, tavya restarted twice mid-check). */
export type EnvironmentCheckState = 'checking' | 'passed' | 'failed' | 'not-checked';

/** The image build applying a change started (Setup's check): followed from the project's build record. */
export interface EnvironmentChangeBuild {
  provider: string; digest: string; buildId?: string;
  state: 'building' | 'ready' | 'failed';
  error?: string;
  /** A failure was told to the proposing task and to whoever applied it. */
  reported?: boolean;
}

export interface EnvironmentChange {
  id: string;
  taskId: string;
  projectId: string;
  organizationId: string;
  change: EnvironmentEdit;
  /** The named fields as the recipe had them when proposed: the diff's left side. */
  before: EnvironmentEdit;
  checks: EnvironmentCheck[];
  checkState: EnvironmentCheckState;
  /** Why it failed or was not checked, in a line. */
  checkNote?: string;
  /** Check runs started: a restart mid-check runs the rest again, once. */
  checkAttempts?: number;
  /** The run that may write results (a newer one replaces it), and when it last said it is alive. */
  checkRun?: string;
  checkBeat?: number;
  /** A failed or unchecked change was told to the proposing task. */
  told?: boolean;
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
  /** Review: confirmed before its checks passed; applied when they pass. */
  confirmed?: { by: string; at: number };
  /** Why a Confirm did not apply it (yet). */
  held?: string;
  /** What applying did: whether the recipe had changed since and the edit was merged into it, and the build it started. */
  applied?: { merged?: boolean; build?: EnvironmentChangeBuild };
  withdrawn?: { by: string; reason: string };
}

export const ENVIRONMENT_CHANGE_PREFIX = 'environment-change:';
export const OPEN_ENVIRONMENT_CHANGE_PREFIX = 'environment-change-open:';
const key = (taskId: string, id: string) => `${ENVIRONMENT_CHANGE_PREFIX}${taskId}:${id}`;
const openKey = (taskId: string, id: string) => `${OPEN_ENVIRONMENT_CHANGE_PREFIX}${taskId}:${id}`;

type Kv = Pick<Store, 'kvGet' | 'kvSet' | 'kvEntries' | 'kvDelete' | 'transaction' | 'lock'>;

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

/** Whether tavya still has something to do for it: run its checks, tell of a failure, apply it once
 *  checked, or follow the build it started. */
export function needsFollowUp(change: EnvironmentChange): boolean {
  if (change.status === 'pending') return change.checkState === 'checking'
    || (change.checkState === 'passed' && !!change.confirmed && !change.excluded)
    || ((change.checkState === 'failed' || change.checkState === 'not-checked') && !change.told);
  const build = change.status === 'applied' ? change.applied?.build : undefined;
  return !!build && (build.state === 'building' || (build.state === 'failed' && !build.reported));
}

export async function saveEnvironmentChange(store: Pick<Store, 'kvSet' | 'kvDelete'>, change: EnvironmentChange): Promise<EnvironmentChange> {
  await store.kvSet(key(change.taskId, change.id), JSON.stringify(change));
  if (needsFollowUp(change)) await store.kvSet(openKey(change.taskId, change.id), '1');
  else await store.kvDelete(openKey(change.taskId, change.id));
  return change;
}

/** Read-modify-write one change under its lock; `edit` returns undefined to leave it as it is. */
export async function updateEnvironmentChange(store: Kv, taskId: string, id: string,
  edit: (change: EnvironmentChange) => EnvironmentChange | undefined): Promise<EnvironmentChange | undefined> {
  return store.transaction(async () => {
    await store.lock(key(taskId, id));
    const current = await environmentChange(store, taskId, id);
    const next = current ? edit(current) : undefined;
    return next ? saveEnvironmentChange(store, { ...next, updatedAt: Date.now() }) : undefined;
  });
}

/** Every change tavya still has something to do for (needsFollowUp). */
export async function openEnvironmentChanges(store: Pick<Store, 'kvEntries' | 'kvGet' | 'kvDelete'>): Promise<EnvironmentChange[]> {
  const out: EnvironmentChange[] = [];
  for (const { key: entry } of await store.kvEntries(OPEN_ENVIRONMENT_CHANGE_PREFIX)) {
    const [taskId, id] = entry.slice(OPEN_ENVIRONMENT_CHANGE_PREFIX.length).split(':');
    const change = taskId && id ? await environmentChange(store, taskId, id) : undefined;
    if (change && needsFollowUp(change)) out.push(change);
    else await store.kvDelete(entry);
  }
  return out;
}

/** Record a new pending change; the task's earlier pending one is superseded by it. With no Install or Boot
 *  command to re-run it is checked at once (Setup's check is its build). */
export async function recordEnvironmentChange(store: Kv, input: Omit<EnvironmentChange, 'id' | 'status' | 'createdAt' | 'updatedAt' | 'checkState'>)
  : Promise<{ change: EnvironmentChange; superseded: EnvironmentChange[] }> {
  const now = Date.now();
  const superseded: EnvironmentChange[] = [];
  for (const prior of await taskEnvironmentChanges(store, input.taskId)) {
    if (prior.status !== 'pending') continue;
    const next = await updateEnvironmentChange(store, prior.taskId, prior.id, (current) =>
      current.status === 'pending' ? { ...current, status: 'superseded' } : undefined);
    if (next) superseded.push(next);
  }
  const change: EnvironmentChange = { ...input, id: `env_${randomUUID().replace(/-/g, '').slice(0, 20)}`, status: 'pending',
    checkState: input.checks.length ? 'checking' : 'passed', createdAt: now, updatedAt: now };
  return { change: await saveEnvironmentChange(store, change), superseded };
}

// ── applying ──

/** Why a change cannot be applied yet, or undefined when it can (it is pending and its checks passed). */
export function notApplicable(change: EnvironmentChange): string | undefined {
  if (change.status !== 'pending') return `it is ${change.status}`;
  if (change.checkState === 'checking') return 'its checks are still running';
  if (change.checkState === 'failed') return `a check failed${change.checkNote ? `: ${change.checkNote}` : ''}`;
  if (change.checkState === 'not-checked') return `its commands could not be checked${change.checkNote ? ` (${change.checkNote})` : ''}`;
  return undefined;
}

/**
 * Apply a pending change whose checks passed: PATCH the recipe (only the
 * fields it names) under the change's lock, so it is applied once, then start
 * a build where the project's computer bakes setup into an image and the
 * build's recipe changed. That build is Setup's check: its outcome is followed
 * onto the record (followEnvironmentBuild), `onBuildFinished` hears when it
 * ends. A build that cannot start is recorded as failed, never thrown: the
 * recipe is applied, and Build now retries it.
 */
export async function applyEnvironmentChange(store: Store, change: EnvironmentChange, by: string,
  options: { connections?: BuildConnections; onBuildFinished?: (change: EnvironmentChange) => void } = {}): Promise<EnvironmentChange> {
  const environments = new ProjectEnvironment(store);
  const done = await store.transaction(async () => {
    await store.lock(key(change.taskId, change.id));
    const current = await environmentChange(store, change.taskId, change.id);
    if (!current || notApplicable(current)) return { change: current ?? change };
    const before = await environments.spec(current.projectId);
    const { patch, merged } = patchFor(current, before);
    const after = await environments.patchSpec(current.projectId, patch);
    const now = Date.now();
    const { held: _held, ...rest } = current;
    const next = await saveEnvironmentChange(store, { ...rest, status: 'applied', updatedAt: now,
      resolution: { action: 'apply', by, at: now }, applied: merged ? { merged } : {} });
    return { change: next, before, after, patch };
  });
  if (!done.after) return done.change;
  let next = done.change;
  const project = await store.getProject(next.projectId);
  const digest = environments.digest(done.after);
  if (project && digest !== environments.digest(done.before ?? {}) && (done.after.setup?.length || done.after.image || done.after.includeDocker)) {
    let build: EnvironmentChangeBuild | undefined;
    try {
      const provider = await buildProvider(store, project, options.connections);
      if (BUILDING_PROVIDERS.has(provider)) {
        try {
          const started = await startEnvironmentBuild(store, project, options.connections, provider, async () => {
            const followed = await followEnvironmentBuild(store, next).catch(() => undefined);
            if (followed) options.onBuildFinished?.(followed);
          });
          build = { provider, digest: started.digest, buildId: started.buildId, state: 'building' };
        } catch (error) {
          build = { provider, digest, state: 'failed', error: error instanceof Error ? error.message : String(error) };
          // Already building this recipe (Build now): follow that build instead.
          const record = (await environments.builds(project.id)).find((candidate) => candidate.provider === provider && candidate.digest === digest);
          if (record?.status === 'building') build = { provider, digest, ...(record.buildId ? { buildId: record.buildId } : {}), state: 'building' };
        }
      }
    } catch (error) {
      build = { provider: 'unknown', digest, state: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
    if (build) {
      const withBuild = build;
      next = (await updateEnvironmentChange(store, next.taskId, next.id, (current) =>
        current.applied?.build ? undefined : { ...current, applied: { ...current.applied, build: withBuild } })) ?? next;
      if (build.state === 'failed') options.onBuildFinished?.(next);
    }
  }
  await store.appendAudit({ principalId: by, action: 'environment:change-apply', scopeKey: `project:${next.projectId}`,
    detail: { changeId: next.id, taskId: next.taskId, patch: done.patch, ...next.applied } });
  return next;
}

/** An applied change's build, as the project's build record for its recipe now says (a Build now retry included). */
export async function followEnvironmentBuild(store: Store, change: EnvironmentChange): Promise<EnvironmentChange | undefined> {
  const build = change.applied?.build;
  if (!build || build.state !== 'building') return environmentChange(store, change.taskId, change.id);
  const record = (await new ProjectEnvironment(store).builds(change.projectId))
    .find((candidate) => candidate.provider === build.provider && candidate.digest === build.digest);
  if (!record || record.status === 'building') return environmentChange(store, change.taskId, change.id);
  return updateEnvironmentChange(store, change.taskId, change.id, (current) => {
    const now = current.applied?.build;
    if (!now || now.state !== 'building') return undefined;
    return { ...current, applied: { ...current.applied, build: { ...now, ...(record.buildId ? { buildId: record.buildId } : {}),
      state: record.status === 'ready' ? 'ready' : 'failed', ...(record.status === 'failed' && record.error ? { error: String(record.error) } : {}) } } };
  });
}

/** Who confirmed a task's Review: the person who pressed Confirm, else the principal that did (an agent Reviewer). */
async function reviewConfirmer(store: Store, taskId: string): Promise<string> {
  const events = await store.eventsOfType(taskId, 'task.transition-requested');
  const confirm = [...events].reverse().find((event) => event.payload?.signal === 'confirm');
  const payload = confirm?.payload as { person?: unknown; by?: unknown } | undefined;
  return String(payload?.person ?? payload?.by ?? `task:${taskId}:review`);
}

/**
 * On a confirmed Review: apply the task's pending Review change unless it was
 * excluded, once its checks passed. One still checking is confirmed: it is
 * applied when they pass (the Confirm approved its diff; only tavya's check
 * was missing). One whose checks failed, or could not run, stays pending and
 * unapplied; the proposing agent was told, and proposing again replaces it.
 */
export async function settleReviewedEnvironmentChanges(store: Store, taskId: string, connections?: BuildConnections): Promise<EnvironmentChange[]> {
  const settled: EnvironmentChange[] = [];
  for (const change of await taskEnvironmentChanges(store, taskId)) {
    if (change.status !== 'pending' || change.via !== 'review' || change.excluded) continue;
    const by = await reviewConfirmer(store, taskId);
    if (change.checkState === 'passed') { settled.push(await applyEnvironmentChange(store, change, by, { connections })); continue; }
    const held = change.checkState === 'checking' ? 'Applies once its checks pass.' : `Not applied: ${notApplicable(change)}.`;
    settled.push((await updateEnvironmentChange(store, taskId, change.id, (current) => current.status !== 'pending' ? undefined
      : { ...current, held, ...(current.checkState === 'checking' ? { confirmed: { by, at: Date.now() } } : {}) })) ?? change);
  }
  return settled;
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
export function environmentDiffMarkdown(change: Pick<EnvironmentChange, 'change' | 'before' | 'checks'> & Partial<Pick<EnvironmentChange, 'checkState'>>): string {
  const blocks: string[] = [];
  const diff = (title: string, before: readonly string[] = [], after: readonly string[] = []) => {
    const lines = [...before.filter((command) => !after.includes(command)).map((command) => `- ${command}`),
      ...after.map((command) => `${before.includes(command) ? ' ' : '+'} ${command}`)];
    blocks.push(`**${title}**\n\n\`\`\`diff\n${lines.length ? lines.join('\n') : '(empty)'}\n\`\`\``);
  };
  if (change.change.setup) diff(FIELD_NAMES.setup, change.before.setup, change.change.setup);
  for (const [name, commands] of Object.entries(change.change.install ?? {})) diff(`Install in ${name}`, change.before.install?.[name], commands);
  if (change.change.boot) diff(FIELD_NAMES.boot, change.before.boot, change.change.boot);
  if (change.checks.length) blocks.push(`Checked in the task's computer:\n${change.checks.map((check) => {
    const command = `\`${check.command.length > 120 ? `${check.command.slice(0, 117)}…` : check.command}\``;
    if (check.exitCode === undefined) return `- ${change.checkState === 'checking' ? '… ' : '– '}${command}${change.checkState === 'checking' ? '' : ' · not run'}`;
    return `- ${check.exitCode === 0 ? '✓' : '✗'} ${command} · ${check.exitCode === 0 ? '' : `exit ${check.exitCode} · `}${formatDuration(check.durationMs ?? 0)}`;
  }).join('\n')}`);
  return blocks.join('\n\n');
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const seconds = Math.round(ms / 1000);
  return seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}
