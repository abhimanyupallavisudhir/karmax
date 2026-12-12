import fs from 'node:fs';
import path from 'node:path';
import type { Api } from './api.js';
import { HttpError } from './api.js';
import type { Phase, Progress } from './progress.js';
import { backupArgs, restic, resticError, summaryOf, type ResticItem, type ResticStatus } from './restic.js';
import { excludeFromGit } from './git.js';
import { bytes, CliError, EXIT, type Output } from './util.js';
import { compareFingerprints, fingerprint, type Manifest, type Workspace } from './workspace.js';
import { elsewhere, holdsOther, otherPlaces, type OtherPlaces } from '../domain/other-places.js';

type Resource = Manifest['resources'][number];
/** `parts`: an on-demand resource's version, one snapshot per top-level folder (`.`: the files beside them). */
interface Grant { env: Record<string, string>; snapshot?: string; parts?: Record<string, string>; revisionId?: string; parent?: string }

/** What the resource's folder holds that is another place (wiki features/project-files): a project's
 * top-level data, at the workspace's root, shares it with the checkouts, the other data and `.tavya`. */
export function othersIn(workspace: Workspace, resource: Resource): OtherPlaces {
  const manifest = workspace.manifest;
  return otherPlaces(resource.path, ['.tavya', '.karmax-injection', ...manifest.repositories.map((repository) => repository.name),
    ...manifest.resources.filter((other) => other.id !== resource.id).map((other) => other.path),
    ...manifest.secrets.flatMap((secret) => [secret.file, secret.dotenv].filter((place): place is string => Boolean(place)))]);
}

/** The resource's own files, by fingerprint. */
function own(workspace: Workspace, resource: Resource, target = workspace.path(resource.path)) {
  return fingerprint(target, othersIn(workspace, resource));
}

export interface ResourceChanges { added: string[]; modified: string[]; deleted: string[] }

/** Local edits since the last pull or push (size or mtime changed, as restic sees it). */
export function localChanges(workspace: Workspace, resource: Resource): ResourceChanges {
  const state = workspace.resource(resource.id);
  return compareFingerprints(state.fingerprint ?? {}, own(workspace, resource));
}

export function changed(changes: ResourceChanges): number {
  return changes.added.length + changes.modified.length + changes.deleted.length;
}

/** Resources transferred at once. Each restic run spends most of its time on a dozen round trips
 * to tavya's storage (~0.2 s each, ~5 s a resource), so small resources overlap well. */
export const RESOURCES_AT_ONCE = 4;
/** restic's connections per restore (its default is 5), as worlds restore. */
const RESTORE_CONNECTIONS = 16;

/** Where a transfer reports to: restic's status lines and (with --verbose) each file. */
export interface Meter { status(status: ResticStatus): void; item?(item: ResticItem): void }

/**
 * One progress phase over several resources transferring at once: each
 * resource's share is its expected size and file count (from the manifest or
 * the local files), scaled by how far restic says it has got.
 */
export class Transfers {
  private readonly shares = new Map<string, { bytes: number; files: number; expected: { bytes: number; files: number } }>();
  private readonly running = new Set<string>();

  /** `source`: what a stalled transfer waits on (tavya storage, or restic reading the files in place). */
  constructor(readonly phase: Phase, private readonly progress: Progress, private readonly verb: string,
    private readonly source = 'tavya storage') {}

  /** Start one resource's transfer; the returned meter feeds the phase. */
  start(label: string, expected: { bytes: number; files: number }, file = false): Meter & { done(): void } {
    const share = { bytes: 0, files: 0, expected };
    this.shares.set(label, share);
    this.running.add(label);
    this.refresh();
    return {
      status: (status) => {
        const scale = (done: number, total: number, want: number) =>
          Math.min(want || done, total > 0 ? Math.round(done / total * (want || total)) : done);
        share.bytes = Math.max(share.bytes, scale(status.bytesDone, status.totalBytes, expected.bytes));
        share.files = Math.max(share.files, scale(status.filesDone, status.totalFiles, expected.files));
        this.refresh();
      },
      // A file resource's one file is the resource itself (restic names it by its own name).
      item: (item) => this.progress.detail(`${item.action === 'deleted' ? '-' : item.action === 'updated' || item.action === 'changed' ? 'M' : '+'} ${file ? label : `${label}${item.item}`}`),
      done: () => {
        share.bytes = Math.max(share.bytes, expected.bytes);
        share.files = Math.max(share.files, expected.files);
        this.running.delete(label);
        this.refresh();
      },
    };
  }

  private refresh(): void {
    let bytes = 0; let files = 0;
    for (const share of this.shares.values()) { bytes += share.bytes; files += share.files; }
    this.phase.update({ bytes, files });
    const names = [...this.running];
    const shown = names.length ? `${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ''}` : undefined;
    this.phase.detail(shown);
    this.phase.waiting(shown ? `${this.source} (${this.verb} ${shown})` : this.source);
  }
}

/** `verify`: with --force, a resource that looks current is restored anyway, comparing every file's contents. */
type PullPlan = 'current' | 'empty' | 'skipped' | 'pull' | 'verify';

/** What pulling the resource needs, from local files only: one walk of its folder. */
function planPull(workspace: Workspace, resource: Resource, out: Output, force: boolean): PullPlan {
  const target = workspace.path(resource.path);
  const state = workspace.resource(resource.id);
  const repository = workspace.repositoryOf(resource.path);
  if (repository && fs.existsSync(path.join(workspace.checkout(repository.name), '.git')))
    excludeFromGit(workspace.checkout(repository.name), path.posix.relative(repository.name, resource.path));
  if (!resource.revisionId) {
    if (resource.shape === 'directory') fs.mkdirSync(target, { recursive: true });
    workspace.setResource(resource.id, { fingerprint: own(workspace, resource, target) });
    return 'empty';
  }
  const present = fs.existsSync(target);
  const edits = present ? changed(localChanges(workspace, resource)) : 0;
  const current = state.revisionId === resource.revisionId && present && !edits;
  if (current && !force) return 'current';
  if (!force && edits) {
    out.warn(`${resource.name}: ${edits} local change${edits === 1 ? '' : 's'} not pulled over; push them, or pull with --force to discard them`);
    return 'skipped';
  }
  if (!resource.transferable) {
    out.warn(`${resource.name}: still being converted to the current storage format; pull again in an hour`);
    return 'skipped';
  }
  return current ? 'verify' : 'pull';
}

/**
 * Make every resource's files the version the workspace's project or task is
 * on, a few at a time, as one "Data" phase. Results by resource name, in
 * manifest order: pulled, current, empty or skipped.
 */
export async function pullResources(api: Api, workspace: Workspace, out: Output, force: boolean): Promise<Record<string, string>> {
  const resources = workspace.manifest.resources;
  const results: Record<string, string> = {};
  if (!resources.length) return results;
  const phase = out.progress.phase('Data');
  phase.detail('checking local files');
  const wanted: Resource[] = [];
  for (const resource of resources) {
    // Each check walks a folder synchronously: let the line redraw between them.
    await new Promise((resolve) => setImmediate(resolve));
    const plan = planPull(workspace, resource, out, force);
    results[resource.name] = plan;
    if (plan === 'pull' || plan === 'verify') wanted.push(resource);
  }
  phase.setTotal({ bytes: wanted.reduce((sum, resource) => sum + (resource.bytes ?? 0), 0),
    files: wanted.reduce((sum, resource) => sum + (resource.files ?? 0), 0) });
  // --force reads every file in place before it downloads anything: a quiet spell is that, not the network.
  const transfers = force ? new Transfers(phase, out.progress, 'comparing local files of', 'restic')
    : new Transfers(phase, out.progress, 'pulling');
  let present = 0;
  try {
    await eachLimited(wanted, RESOURCES_AT_ONCE, async (resource) => {
      const meter = transfers.start(resource.path, { bytes: resource.bytes ?? 0, files: resource.files ?? 0 }, resource.shape === 'file');
      // Not `present += await …`: that reads `present` before the await, losing what the other lanes add meanwhile.
      const here = await transferResource(api, workspace, resource, meter, force);
      present += here;
      meter.done();
      results[resource.name] = results[resource.name] === 'verify' ? 'verified' : 'pulled';
    });
  } catch (error) { phase.fail(`${(error as Error).message.split('\n')[0]}`); throw error; }
  phase.finish([wanted.length ? `${bytes(phase.done.bytes)}, ${phase.done.files.toLocaleString('en-US')} files`
    + (present ? ` (${bytes(present)} of it already here)` : '') : '', tally(results)].filter(Boolean).join('; '));
  return results;
}

/** "2 pulled, 13 up to date, 1 skipped". */
export function tally(results: Record<string, string>): string {
  const names: Record<string, string> = { current: 'up to date', empty: 'empty' };
  const counts = new Map<string, number>();
  for (const value of Object.values(results)) counts.set(names[value] ?? value, (counts.get(names[value] ?? value) ?? 0) + 1);
  return [...counts].map(([name, n]) => `${n} ${name}`).join(', ');
}

/** Run `work` over `items`, `limit` at a time. After a failure nothing new starts; the first error is thrown once the rest settle. */
export async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0; let failure: { error: unknown } | undefined;
  const lane = async () => {
    while (!failure && next < items.length) {
      const item = items[next++]!;
      try { await work(item); } catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw failure.error;
}

/** Restore one resource's version into its place and record it. Returns the bytes restic found already in place. */
async function transferResource(api: Api, workspace: Workspace, resource: Resource, meter: Meter, verify: boolean): Promise<number> {
  const restoreOptions = verify ? VERIFY_OPTIONS : RESTORE_OPTIONS;
  const target = workspace.path(resource.path);
  const grant = await api.post<Grant>(`${workspace.apiBase}/resources/${encodeURIComponent(resource.id)}/read-grant`, { revisionId: resource.revisionId });
  const options = { progress: meter.status, ...(meter.item ? { onItem: meter.item } : {}) };
  let present = 0;
  const skipped = (run: { stdout: string }) => { try { present += Number(summaryOf(run.stdout).bytes_skipped ?? 0); } catch { /* no summary */ } };
  if (resource.shape === 'file') {
    const scratch = workspace.scratch('restore');
    try {
      const run = await restic(['restore', grant.snapshot!, '--target', scratch, ...restoreOptions], grant.env, options);
      if (run.code !== 0) throw resticError(run, `pulling ${resource.name}`);
      const entries = fs.readdirSync(scratch);
      if (entries.length !== 1) throw new CliError(`pulling ${resource.name}: expected one file`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(path.join(scratch, entries[0]!), target);
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  } else {
    fs.mkdirSync(target, { recursive: true });
    // --delete makes the folder exactly the version, but never inside a checkout's own .git.
    const mirror = !fs.existsSync(path.join(target, '.git'));
    if (grant.parts) await restoreParts(grant, target, mirror, resource.name, options, restoreOptions, othersIn(workspace, resource));
    else {
      const run = await restic(['restore', grant.snapshot!, '--target', target, ...restoreOptions, ...(mirror ? ['--delete'] : [])],
        grant.env, options);
      if (run.code !== 0) throw resticError(run, `pulling ${resource.name}`);
      skipped(run);
    }
  }
  workspace.setResource(resource.id, { revisionId: grant.revisionId ?? resource.revisionId, snapshot: grant.snapshot, fingerprint: own(workspace, resource, target) });
  return present;
}

/** A restore into a folder that may hold an older version: files whose size and mtime match the
 * version's are taken as current (the test `pull` already applied to find local edits) instead of
 * being read back and hashed; only the rest are downloaded. */
const RESTORE_OPTIONS = ['--no-lock', '--json', '-o', `rest.connections=${RESTORE_CONNECTIONS}`, '--overwrite', 'if-changed'];
/** pull --force: every file in place is read and compared with the version (rsync's --checksum); only
 * the parts that differ are downloaded. Repairs a corrupted file or an edit that kept size and mtime. */
const VERIFY_OPTIONS = ['--no-lock', '--json', '-o', `rest.connections=${RESTORE_CONNECTIONS}`, '--overwrite', 'always'];

/** Restore every part of an on-demand version into `target`. With `mirror`,
 * what no part holds goes: each folder is restored with --delete inside it,
 * and top-level entries of no part are removed. */
async function restoreParts(grant: Grant, target: string, mirror: boolean, name: string,
  options: { progress: (status: ResticStatus) => void; onItem?: (item: ResticItem) => void }, restoreOptions = RESTORE_OPTIONS,
  others?: OtherPlaces): Promise<void> {
  // Another place in its folder is never touched: not removed, not restored over, not emptied by --delete.
  const parts = Object.fromEntries(Object.entries(grant.parts!).filter(([part]) => part === '.' || !elsewhere(others, part)));
  // Each part is its own restic run: progress adds the parts already done.
  let base = { bytes: 0, files: 0 }; let last = base;
  const run = async (args: string[]) => {
    const result = await restic(args, grant.env, { ...options, progress: (status) => {
      last = { bytes: base.bytes + status.bytesDone, files: base.files + status.filesDone };
      options.progress({ ...status, bytesDone: last.bytes, filesDone: last.files, totalBytes: 0, totalFiles: 0 });
    } });
    if (result.code !== 0) throw resticError(result, `pulling ${name}`);
    base = last;
    return result;
  };
  let loose = new Set<string>();
  if (parts['.']) {
    const listed = await run(['ls', '--json', '--no-lock', parts['.'], '/']);
    loose = new Set(listed.stdout.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))
      .filter((node) => node.struct_type === 'node').map((node) => String(node.name)));
  }
  if (mirror) for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === '.git' || elsewhere(others, entry.name) || (entry.isDirectory() ? parts[entry.name] : loose.has(entry.name))) continue;
    fs.rmSync(path.join(target, entry.name), { recursive: true, force: true });
  }
  for (const [part, snapshot] of Object.entries(parts)) {
    if (part === '.') continue;
    fs.mkdirSync(path.join(target, part), { recursive: true });
    await run(['restore', `${snapshot}:/${part}`, '--target', path.join(target, part), ...restoreOptions, ...(mirror && !holdsOther(others, part) ? ['--delete'] : [])]);
  }
  if (parts['.']) await run(['restore', parts['.'], '--target', target, ...restoreOptions]);
}

/** Save the resource's files as a snapshot in its repository (an append grant
 * for the project, or for the task's own copy). */
export async function saveResource(api: Api, workspace: Workspace, resource: Resource, meter?: Meter): Promise<{ snapshot: string; uploaded: number }> {
  const target = workspace.path(resource.path);
  if (!fs.existsSync(target)) throw new CliError(`${resource.name}: ${resource.path} does not exist`);
  const state = workspace.resource(resource.id);
  const grant = await api.post<Grant>(`${workspace.apiBase}/resources/${encodeURIComponent(resource.id)}/append-grant`,
    state.revisionId ? { baseRevisionId: state.revisionId } : {});
  const file = resource.shape === 'file' ? fs.realpathSync(target) : undefined;
  // Never another place in its folder (a checkout beside the project's top-level data).
  const others = file ? undefined : othersIn(workspace, resource);
  const exclude = [...others?.names ?? [], ...others?.inside ?? []].flatMap((relative) =>
    ['--exclude', exactPattern(path.join(target, ...relative.split('/')))]);
  const run = await restic([...backupArgs(grant.parent), ...exclude, file ? path.basename(file) : '.'], grant.env,
    { cwd: file ? path.dirname(file) : target, ...(meter ? { progress: meter.status } : {}), ...(meter?.item ? { onItem: meter.item } : {}) });
  if (run.code !== 0) throw resticError(run, `pushing ${resource.name}`);
  const summary = summaryOf(run.stdout);
  return { snapshot: String(summary.snapshot_id), uploaded: Number(summary.data_added_packed ?? summary.data_added ?? 0) };
}

/** A restic pattern matching exactly `file`, an absolute path (on Windows a backslash is its separator, not an escape). */
function exactPattern(file: string): string {
  return process.platform === 'win32' ? file.replace(/[*?[]/g, '?') : file.replace(/[\\*?[]/g, (c) => `\\${c}`);
}

/** Push a project resource: a new current version, unless someone else's
 * version came first (then `overwrite` replaces it, else pull first). */
export async function pushProjectResource(api: Api, workspace: Workspace, resource: Resource, overwrite: boolean, meter?: Meter,
  saved?: (uploaded: number) => void): Promise<'pushed' | 'unchanged'> {
  const { snapshot, uploaded } = await saveResource(api, workspace, resource, meter);
  saved?.(uploaded);
  const state = workspace.resource(resource.id);
  const adopt = (baseRevisionId: string | null) => api.post<{ unchanged: boolean; revision?: { id: string } }>(
    `/api/projects/${encodeURIComponent(workspace.manifest.project.id)}/resources/${encodeURIComponent(resource.id)}/revisions`,
    { snapshot, baseRevisionId });
  let adopted;
  try { adopted = await adopt(state.revisionId ?? null); }
  catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409 || error.body.code !== 'resource_changed') throw error;
    if (!overwrite) throw new CliError(`${resource.name} changed on the server since you pulled it. Pull it first (your edits block that; `
      + 'move them aside), or push with --overwrite to replace the newer version', EXIT.conflict);
    adopted = await adopt((error.body.currentRevisionId as string | null) ?? null);
  }
  const target = workspace.path(resource.path);
  workspace.setResource(resource.id, { revisionId: adopted.revision?.id, snapshot, fingerprint: own(workspace, resource, target) });
  return adopted.unchanged ? 'unchanged' : 'pushed';
}

/**
 * Push resources, a few at a time, as one "Data" phase: project resources
 * become new versions (`pushed`/`unchanged`); in a task (`task`) they are only
 * saved (`saved`), and their snapshots returned for the task's world to import.
 */
export async function pushResources(api: Api, workspace: Workspace, resources: Resource[], out: Output,
  options: { task?: boolean; overwrite: boolean }): Promise<{ results: Record<string, string>; snapshots: Array<{ id: string; snapshot: string }> }> {
  const results: Record<string, string> = {};
  const snapshots: Array<{ id: string; snapshot: string }> = [];
  if (!resources.length) return { results, snapshots };
  const sizes = new Map(resources.map((resource) => {
    const local = Object.values(own(workspace, resource));
    return [resource.id, { bytes: local.reduce((sum, [size]) => sum + size, 0), files: local.length }];
  }));
  const phase = out.progress.phase('Data', { total: { bytes: [...sizes.values()].reduce((sum, size) => sum + size.bytes, 0),
    files: [...sizes.values()].reduce((sum, size) => sum + size.files, 0) } });
  const transfers = new Transfers(phase, out.progress, 'pushing');
  let uploaded = 0;
  try {
    await eachLimited(resources, RESOURCES_AT_ONCE, async (resource) => {
      const meter = transfers.start(resource.path, sizes.get(resource.id)!, resource.shape === 'file');
      if (options.task) {
        const saved = await saveResource(api, workspace, resource, meter);
        uploaded += saved.uploaded;
        snapshots.push({ id: resource.id, snapshot: saved.snapshot });
        results[resource.name] = 'saved';
      } else results[resource.name] = await pushProjectResource(api, workspace, resource, options.overwrite, meter, (added) => { uploaded += added; });
      meter.done();
    });
  } catch (error) { phase.fail(`${(error as Error).message.split('\n')[0]}`); throw error; }
  // restic reads every file but uploads only what the repository lacks.
  phase.finish(`${tally(results)}; ${bytes(uploaded)} uploaded (${bytes(phase.done.bytes)}, ${phase.done.files.toLocaleString('en-US')} files checked)`);
  return { results, snapshots };
}
