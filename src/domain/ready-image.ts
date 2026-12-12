import crypto from 'node:crypto';
import type { ProjectEnvironmentSpec } from './types.js';
import { describeMachine, sameMachine, type MachineShape } from './computer.js';
import { providerDefaults, readyImageFit } from './computer-limits.js';

/**
 * Ready images (wiki features/ready-images): a snapshot of a set-up computer
 * per project and provider — repositories cloned at the paths a task world
 * uses, setup and install commands run, project data restored — that a new
 * task starts from, fetching only what changed since. The rules here are pure;
 * src/world/ready-images.ts applies them.
 */

/**
 * The files whose contents decide what a repository's install commands
 * install: lockfiles and manifests. One list, used to hash a repository at a
 * commit both when an image is built and when a task starts from it. A file
 * matches by its name, in any folder (monorepos keep one per package).
 */
export const DEPENDENCY_FILES: readonly string[] = [
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock',
  '.nvmrc', '.node-version', '.python-version', '.tool-versions',
  'requirements*.txt', 'constraints*.txt', 'Pipfile', 'Pipfile.lock', 'poetry.lock', 'pyproject.toml', 'uv.lock', 'setup.py', 'setup.cfg',
  'environment.yml', 'conda-lock.yml',
  'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', 'Gemfile', 'Gemfile.lock', 'composer.json', 'composer.lock',
  'mix.exs', 'mix.lock', 'pubspec.yaml', 'pubspec.lock', 'Package.swift', 'Package.resolved', 'Podfile.lock',
  'build.gradle', 'build.gradle.kts', 'gradle.lockfile', 'pom.xml', 'packages.lock.json', 'Directory.Packages.props',
  'flake.lock', 'deno.lock', 'renv.lock', 'DESCRIPTION',
];

/** An extended regular expression matching a path whose last component is one of {@link DEPENDENCY_FILES}. */
export function dependencyFilePattern(files: readonly string[] = DEPENDENCY_FILES): string {
  // Bracket classes, not backslashes: the pattern travels through awk -v, which reads escapes.
  const alternatives = files.map((name) => name.replace(/[^A-Za-z0-9_*-]/g, (char) => `[${char}]`).replace(/\*/g, '[^/]*'));
  return `(^|/)(${alternatives.join('|')})$`;
}

/**
 * A shell command printing the dependency hash of the checkout at `root` at
 * `ref`: the sha256 of the sorted `<blob id> <path>` lines of its dependency
 * files, read from Git's objects (so the working tree does not matter, and a
 * file that moved changes it). Prints `none` for a commit with none of them.
 */
export function dependencyHashCommand(root: string, ref = 'HEAD'): string {
  return `git -C ${quote(root)} ls-tree -r --full-tree ${quote(ref)} `
    + `| awk -F'\\t' -v re=${quote(dependencyFilePattern())} '$2 ~ re { split($1, f, " "); print f[3] " " $2 }' `
    + `| LC_ALL=C sort | { h=$(sha256sum | cut -c1-16); `
    + `if [ "$h" = "${EMPTY_HASH}" ]; then echo none; else echo "$h"; fi; }`;
}
/** sha256 of nothing, as {@link dependencyHashCommand} cuts it. */
export const EMPTY_HASH = crypto.createHash('sha256').update('').digest('hex').slice(0, 16);

/**
 * What an image is built from, as one digest: a change rebuilds it. The setup
 * commands, base image and Docker switch (what an environment build bakes),
 * and the install commands (which the image ran). Boot commands run in every
 * world anyway, so they are left out.
 */
export function imageInputsDigest(spec: ProjectEnvironmentSpec | undefined): string {
  const install = Object.fromEntries(Object.entries(spec?.install ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  return crypto.createHash('sha256').update(JSON.stringify({
    image: spec?.image ?? '', setup: spec?.setup ?? [], docker: Boolean(spec?.includeDocker), install,
  })).digest('hex').slice(0, 16);
}

/** One repository of an image: where it is, what it was built at. */
export interface ReadyImageRepo {
  name: string;
  /** The clone URL the world used (its `origin`). */
  source: string;
  /** Absolute path in the world. */
  root: string;
  base: string;
  sha: string;
  /** {@link dependencyHashCommand}'s answer at `sha`. */
  dependencies: string;
  /** Install commands ran in it. */
  installed: boolean;
}

/** One project resource an image holds, restored at its current version. */
export interface ReadyImageResource { revisionId: string; target: string; bytes: number }

/**
 * Why a task's machine cannot start from an image of `provider` taken on a
 * machine of shape `image`, for `world.ready-image`; undefined when it can.
 * The provider says how they must match (`readyImageFit`): exactly, or (Agent37)
 * only by a disk at least the image's, a disk nobody chose being the provider's default.
 */
export function shapeMismatch(image: MachineShape, task: MachineShape, provider?: string): string | undefined {
  if (provider && readyImageFit(provider) === 'disk-floor') {
    const fallback = providerDefaults(provider)?.diskGb ?? 0;
    const imageDisk = image.diskGb ?? fallback, taskDisk = task.diskGb ?? fallback;
    return taskDisk >= imageDisk ? undefined : `ready image's disk is ${imageDisk} GB; this task's computer has ${taskDisk} GB`;
  }
  if (sameMachine(image, task)) return undefined;
  const memory = (shape: MachineShape) => describeMachine({ memoryMb: shape.memoryMb, cpu: shape.cpu, diskGb: shape.diskGb });
  return `ready image is ${memory(image)}; this task's computer is ${memory(task)}`;
}

/** An image older than this is rebuilt (nightly), if its project still starts tasks. */
export const READY_IMAGE_MAX_AGE_MS = 24 * 60 * 60_000;
/** A project whose last task started longer ago than this gets no new image. */
export const READY_IMAGE_ACTIVE_MS = 7 * 24 * 60 * 60_000;
/** A build that has not reported for this long is lost (its process died). */
export const READY_IMAGE_BUILD_STALE_MS = 10 * 60_000;
/** Whatever happens, a build gives up after this long. */
export const READY_IMAGE_BUILD_LIMIT_MS = 50 * 60_000;
/** Builds kept per project and provider in the record (failed and deleted ones too). */
export const READY_IMAGE_HISTORY = 10;

/**
 * Whether the data a task restores differs from what an image holds enough to
 * build a new one: bytes of resources added or at another version, against
 * 256 MiB or a tenth of what the image holds, whichever is larger. Below that
 * a task's restore on top of the image (only what changed) is cheap; above,
 * every task would pay it again until the next nightly build.
 */
export function materialDataChange(image: Record<string, ReadyImageResource>,
  current: Array<{ attachmentId: string; revisionId?: string; target?: string; bytes: number }>): string | undefined {
  const held = Object.values(image).reduce((sum, entry) => sum + Math.max(0, entry.bytes), 0);
  let changed = 0, names = 0;
  for (const resource of current) {
    const was = image[resource.attachmentId];
    if (!resource.revisionId || (was && was.revisionId === resource.revisionId && was.target === resource.target)) continue;
    changed += Math.max(0, resource.bytes);
    names++;
  }
  const threshold = Math.max(256 * 1024 ** 2, held / 10);
  return changed >= threshold ? `${names} data resource${names === 1 ? '' : 's'} changed (${gib(changed)})` : undefined;
}

function gib(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

/** Provider names of image snapshots: `<brand>-ready-<home label>-<build id>`. The home
 * label scopes cleanup to this deployment (several share one provider account). */
export function readyImageName(home: string, buildId: string): string {
  return `tavya-ready-${home.replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase()}-${buildId.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
}
/** The build id of a snapshot this deployment named, if it is one. */
export function readyImageBuildOf(name: string, home: string): string | undefined {
  const prefix = readyImageName(home, '');
  const plain = name.replace(/^.*\//, '').replace(/:.*$/, '');
  return plain.startsWith(prefix) && plain.length > prefix.length ? plain.slice(prefix.length) : undefined;
}

/** The task id an image builder's machine carries, so the orphan reaper knows it. */
export const READY_IMAGE_BUILDER_PREFIX = 'ready-image-';
export function builderTaskId(buildId: string): string { return `${READY_IMAGE_BUILDER_PREFIX}${buildId}`; }
export function buildOfBuilder(taskId: string): string | undefined {
  return taskId.startsWith(READY_IMAGE_BUILDER_PREFIX) ? taskId.slice(READY_IMAGE_BUILDER_PREFIX.length) : undefined;
}

/** "3 h" — an image's age, as the settings row and events say it. */
export function describeAge(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

function quote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'`; }
