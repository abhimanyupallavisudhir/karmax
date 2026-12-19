#!/usr/bin/env node
// The version the next @tavya/cli release gets, computed when master changes,
// so pull requests never edit a version number. Every pull request that touched
// the CLI used to bump cli/package.json itself; two of them in flight always
// conflicted on that one line, and a merged neighbour turned the other's CI red
// (wiki reviews/2026-10-12-github-landing, GL-5).
//
// cli/package.json's version is the floor: a change that warrants a minor or
// major release raises it there (1.4.0 → 1.5.0). Otherwise a master change to
// what the CLI ships releases the next patch after the newest released version.
//
// "Released" is what npm has, plus every cli-v* tag. npm is the record of what
// users get: each version there carries the commit it was built from
// (`gitHead`), and that commit is what "changed since" compares against. Tags
// alone were not enough: 1.4.9 reached npm on 2026-11-07, but its GitHub
// release (which makes the tag) never ran, so every later release computed
// 1.4.9 again, found it on npm and published nothing for a month (wiki
// incidents/lessons, "CLI stuck at 1.4.9").
//
//   node scripts/cli-release-version.mjs              report: {"version","tag","release","published"}
//   node scripts/cli-release-version.mjs --write      also write the version into cli/package.json and its lock
//   node scripts/cli-release-version.mjs --tag cli-v1.2.3 --write   republish that tag's version
//   node scripts/cli-release-version.mjs --set 1.2.3  only write that version (release jobs building one commit)
//   node scripts/cli-release-version.mjs --check [--max-age-hours 24]
//       fail when master has had unreleased CLI changes, or the newest npm
//       version has had no complete GitHub release, for longer than that
//       (.github/workflows/cli-release-check.yml)
// With GITHUB_OUTPUT set, the result is appended there as key=value lines.
// "What it ships" is every input of the bundle (esbuild's own list), its build
// script and its locked build tools.
// --write and --check need npm's answer; a plain report falls back to tags.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
export const PACKAGE = '@tavya/cli';
export const REPOSITORY = 'abhimanyupallavisudhir/karmax';
/** The single executables every release carries (cli-release.yml's matrix, web/cli/install.sh). */
export const PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'windows-x64'];
/** How long unreleased CLI changes, or an incomplete release, may wait before --check fails. */
export const MAX_AGE_HOURS = 24;

/** Every file a complete GitHub release `cli-v<version>` has. */
export function releaseAssets() {
  return [...PLATFORMS.map((target) => `tavya-${target}${target.startsWith('windows') ? '.exe' : ''}`), 'tavya.mjs', 'SHA256SUMS'];
}

/**
 * A release's notes: its section of cli/CHANGELOG.md (`## <version>`), or ''
 * for a release without one (fixes only).
 * @param {string} changelog @param {string} version
 */
export function releaseNotes(changelog, version) {
  const lines = changelog.split('\n');
  const start = lines.findIndex((line) => line.trim() === `## ${version}`);
  if (start < 0) return '';
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim();
}

/** @param {string} version */
export function parseVersion(version) {
  const match = SEMVER.exec(version.trim());
  if (!match) throw new Error(`not a release version: ${version}`);
  return match.slice(1, 4).map(Number);
}

/** @param {string} a @param {string} b */
export function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** @param {string[]} versions */
export function newestVersion(versions) {
  return versions.filter((version) => SEMVER.test(version)).sort(compareVersions).at(-1);
}

/**
 * @param {{ floor: string, released: string[], shippedChanged: boolean }} input
 * @returns {{ version: string, release: boolean }}
 */
export function nextCliVersion({ floor, released, shippedChanged }) {
  const newest = newestVersion(released);
  if (!newest) return { version: floor, release: true };
  if (compareVersions(floor, newest) > 0) return { version: floor, release: true };
  if (!shippedChanged) return { version: newest, release: false };
  const [major, minor, patch] = parseVersion(newest);
  return { version: `${major}.${minor}.${patch + 1}`, release: true };
}

/**
 * What is wrong with the CLI's releases now, in words for the operator: changes
 * on master that no npm version has, or the newest npm version without a
 * complete GitHub release, each once it is older than `maxAgeHours`.
 * @param {{
 *   now: number, maxAgeHours?: number,
 *   latest: { version: string, publishedAt: number, gitHead?: string },
 *   unreleased: { sha: string, at: number, subject: string }[],
 *   releaseAssets: string[] | null,
 * }} input
 * @returns {string[]}
 */
export function releaseProblems({ now, maxAgeHours = MAX_AGE_HOURS, latest, unreleased, releaseAssets: present }) {
  const hours = (ms) => Math.floor(ms / 3_600_000);
  const limit = maxAgeHours * 3_600_000;
  const problems = [];
  const oldest = unreleased.reduce((first, change) => (!first || change.at < first.at ? change : first), undefined);
  if (oldest && now - oldest.at > limit) {
    problems.push(`master has had CLI changes no npm release carries for ${hours(now - oldest.at)} h: ${unreleased.length} merge(s) since `
      + `${PACKAGE}@${latest.version} (published ${new Date(latest.publishedAt).toISOString()}${latest.gitHead ? ` from ${latest.gitHead.slice(0, 8)}` : ''}), `
      + `the first ${oldest.sha.slice(0, 8)} "${oldest.subject}". The CLI release workflow (cli-release.yml) is not publishing: read its latest master runs.`);
  }
  if (now - latest.publishedAt > limit) {
    const missing = present ? releaseAssets().filter((name) => !present.includes(name)) : null;
    if (!missing) problems.push(`${PACKAGE}@${latest.version} has been on npm for ${hours(now - latest.publishedAt)} h, but GitHub has no release cli-v${latest.version}: install.sh and Windows users stay on an older version.`);
    else if (missing.length) problems.push(`GitHub release cli-v${latest.version} lacks ${missing.join(', ')} ${hours(now - latest.publishedAt)} h after npm got it: install.sh cannot install it there.`);
  }
  return problems;
}

/** @param {string} root @param {string} version */
export function writeCliVersion(root, version) {
  parseVersion(version);
  const pkgFile = path.join(root, 'cli', 'package.json');
  const lockFile = path.join(root, 'cli', 'package-lock.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  pkg.version = version;
  fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  lock.version = version;
  if (lock.packages?.['']) lock.packages[''].version = version;
  fs.writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
}

/**
 * npm's record of the package: each version with the commit it was built from
 * and when it was published. An unpublished package is an empty record.
 * @returns {Promise<{ version: string, gitHead?: string, publishedAt: number }[]>}
 */
export async function npmVersions(fetcher = fetch) {
  const response = await fetcher(`https://registry.npmjs.org/${PACKAGE.replace('/', '%2f')}`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`npm answered ${response.status} for ${PACKAGE}`);
  const body = await response.json();
  return Object.entries(body.versions ?? {}).map(([version, manifest]) => ({
    version, gitHead: typeof manifest?.gitHead === 'string' ? manifest.gitHead : undefined,
    publishedAt: Date.parse(body.time?.[version] ?? '') || 0,
  }));
}

/** The asset names of GitHub release `tag`, or null when there is none. */
async function githubReleaseAssets(tag, fetcher = fetch) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY || REPOSITORY;
  const response = await fetcher(`https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, {
    headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(20_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for release ${tag}`);
  return ((await response.json()).assets ?? []).map((asset) => String(asset.name));
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  const option = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  const set = option('--set');
  if (set) { writeCliVersion(root, set); console.log(`${PACKAGE} ${set}`); return; }
  const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8' });
  const commitExists = (sha) => { try { git('cat-file', '-e', `${sha}^{commit}`); return true; } catch { return false; } };
  const check = args.includes('--check');
  const strict = check || args.includes('--write');

  let npm;
  try {
    npm = await npmVersions();
  } catch (error) {
    if (strict) throw new Error(`cannot read ${PACKAGE} from npm, so the version could collide with a published one: ${error.message}`);
    console.error(`warning: cannot read ${PACKAGE} from npm (${error.message}); computing from cli-v* tags only`);
    npm = null;
  }
  const published = new Set((npm ?? []).map((entry) => entry.version));
  const floor = JSON.parse(fs.readFileSync(path.join(root, 'cli/package.json'), 'utf8')).version;

  // The files the bundle is made of now, and the commit the newest release was built from.
  const shippedFiles = () => {
    execFileSync(process.execPath, [path.join(root, 'scripts/build-cli.mjs')], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
    const meta = JSON.parse(fs.readFileSync(path.join(root, 'cli/dist/meta.json'), 'utf8'));
    return [...Object.keys(meta.inputs), 'scripts/build-cli.mjs', 'cli/package-lock.json'];
  };
  const tags = git('tag', '--list', 'cli-v*', '--merged', 'HEAD').split('\n').map((tag) => tag.trim()).filter(Boolean);
  const tagged = tags.map((tag) => tag.slice('cli-v'.length)).filter((version) => SEMVER.test(version));
  const released = [...new Set([...tagged, ...published])];
  const newest = newestVersion(released);
  /** The commit `version` was built from: npm's gitHead, else its tag; undefined when unknown here. */
  const builtFrom = (version) => {
    const head = npm?.find((entry) => entry.version === version)?.gitHead;
    if (head && commitExists(head)) return head;
    return tagged.includes(version) ? `cli-v${version}` : undefined;
  };

  const requested = option('--tag');
  let result;
  let shipped;
  if (requested) {
    if (!requested.startsWith('cli-v')) throw new Error(`not a CLI release tag: ${requested}`);
    result = { version: requested.slice('cli-v'.length), release: true };
  } else {
    let shippedChanged = true;
    const base = newest && builtFrom(newest);
    if (base) {
      shipped = shippedFiles();
      shippedChanged = git('diff', '--name-only', base, 'HEAD', '--', ...shipped).trim().length > 0;
    } else if (newest) {
      console.error(`warning: cannot tell which commit ${newest} was built from; releasing`);
    }
    result = nextCliVersion({ floor, released, shippedChanged });
  }

  if (check) {
    const latest = newestVersion([...published]);
    if (!latest) throw new Error(`${PACKAGE} has no version on npm`);
    const record = npm.find((entry) => entry.version === latest);
    const base = builtFrom(latest);
    if (!base) throw new Error(`cannot tell which commit ${PACKAGE}@${latest} was built from (gitHead ${record?.gitHead ?? 'missing'})`);
    // Merges on master's first-parent line since that commit that changed what ships (or raised the floor).
    const paths = [...(shipped ?? shippedFiles()), ...(compareVersions(floor, latest) > 0 ? ['cli/package.json'] : [])];
    const unreleased = git('log', '--first-parent', '--format=%H%x09%ct%x09%s', `${base}..HEAD`, '--', ...paths)
      .split('\n').filter(Boolean).map((line) => {
        const [sha, at, ...subject] = line.split('\t');
        return { sha, at: Number(at) * 1000, subject: subject.join('\t') };
      });
    const problems = releaseProblems({ now: Date.now(), maxAgeHours: Number(option('--max-age-hours') ?? MAX_AGE_HOURS),
      latest: record, unreleased, releaseAssets: await githubReleaseAssets(`cli-v${latest}`) });
    for (const problem of problems) console.log(`::error title=CLI release stalled::${problem}`);
    if (!problems.length) console.log(`${PACKAGE}@${latest} is current: ${unreleased.length ? `${unreleased.length} merge(s) waiting, the first ${Math.floor((Date.now() - Math.min(...unreleased.map((change) => change.at))) / 3_600_000)} h old` : 'nothing waiting'}.`);
    process.exitCode = problems.length ? 1 : 0;
    return;
  }

  if (args.includes('--write')) writeCliVersion(root, result.version);
  const output = { ...result, tag: `cli-v${result.version}`, published: published.has(result.version) };
  console.log(JSON.stringify(output));
  if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(process.env.GITHUB_OUTPUT,
      `version=${output.version}\ntag=${output.tag}\nrelease=${output.release}\npublished=${output.published}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`::error::${error.message}`); process.exit(1); });
}
