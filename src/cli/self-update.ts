/**
 * The tavya CLI keeps itself current (wiki features/browsing-relay § Updates): browser and relay fixes reach
 * people's computers without anyone running `npm install` (#1786: the owner updated by hand at 1.11.1 and 1.11.2).
 *
 * - `tavya relay`, which runs for days, fetches each newer release once it is out (`stage`): the exact version,
 *   checked twice over independent channels before it is kept — the npm package's own sha512 (`dist.integrity`,
 *   what `npm install` checks) and the SHA256SUMS of the GitHub release `cli-v<version>` that the same release
 *   run made. The tavya server only says which version is newest; it cannot hand over code. A copy that does not
 *   answer `--version` with its own version is never kept.
 * - Only a newer version of the same major is taken (a major may change what a person agreed to).
 * - It is kept in the person's own data folder, never in npm's global folder (no privileges): `versionsDir()`.
 * - Every later `tavya` command runs the newest kept copy instead of itself (`delegate`), so the shell's `tavya`,
 *   the relay's service and npx all agree; a copy run from a checkout never does any of this.
 * - The relay itself moves to it only while no agent uses it (`idleFor`), as it would after a reboot; tavya's
 *   browser closes and opens again with its profile, so sign-ins stay.
 *
 * Off with TAVYA_NO_AUTO_UPDATE=1 (then it only says a newer one is out, as before).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import { olderVersion } from '../domain/cli-version.js';

export const RELEASES = 'https://github.com/abhimanyupallavisudhir/karmax/releases/download';
const REGISTRY = 'https://registry.npmjs.org/@tavya/cli';
/** A package or executable larger than this is not tavya's (the bundle is ~3 MB, an executable ~120 MB). */
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
/** The relay moves to a kept version after this long with no agent using it. */
export const IDLE_BEFORE_RESTART_MS = 15 * 60_000;
/** What a relay under a service exits with to be started again (systemd Restart=on-failure, launchd KeepAlive). */
export const RESTART_EXIT = 75;

export type Packaging = 'npm' | 'binary';

/** Does this copy keep itself current? Released copies only (a checkout has no packaging), unless turned off. */
export function autoUpdates(how: string | undefined, env: NodeJS.ProcessEnv = process.env): how is Packaging {
  return (how === 'npm' || how === 'binary') && !env.TAVYA_NO_AUTO_UPDATE;
}

/** Where kept versions live: the person's own data folder, shared by the shell, the service and the desktop's terminal. */
export function versionsDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform, home = os.homedir()): string {
  if (env.TAVYA_VERSIONS_DIR) return env.TAVYA_VERSIONS_DIR;
  const base = platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : platform === 'win32' ? env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
      : env.XDG_DATA_HOME ?? path.join(home, '.local', 'share');
  return path.join(base, 'tavya', 'versions');
}

/** The release asset this computer runs: the bundle for npm, else its platform's executable. */
export function assetName(how: Packaging, platform = process.platform, arch = process.arch): string {
  if (how === 'npm') return 'tavya.mjs';
  const os = platform === 'win32' ? 'windows' : platform;
  return `tavya-${os}-${arch}${platform === 'win32' ? '.exe' : ''}`;
}

export interface Kept { version: string; file: string; sha256: string; packaging: Packaging }

const manifestOf = (dir: string) => path.join(dir, 'current.json');
const sha256 = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

/** The newest kept version, checked again (a half-written or altered file is not run). */
export function kept(how: Packaging, dir = versionsDir()): Kept | undefined {
  try {
    const entry = JSON.parse(fs.readFileSync(manifestOf(dir), 'utf8')) as Kept;
    if (entry.packaging !== how || !/^\d+\.\d+\.\d+$/.test(entry.version)) return undefined;
    const file = path.join(dir, entry.version, path.basename(entry.file));
    if (sha256(fs.readFileSync(file)) !== entry.sha256) return undefined;
    return { ...entry, file };
  } catch { return undefined; }
}

/** Is `next` one to move to from `current`: newer, same major. */
export function takes(current: string, next: string): boolean {
  return olderVersion(current, next) && current.split('.')[0] === next.split('.')[0];
}

type Fetch = typeof fetch;

async function download(url: string, fetcher: Fetch): Promise<Buffer> {
  const response = await fetcher(url, { redirect: 'follow', signal: AbortSignal.timeout(5 * 60_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  if (Number(response.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) throw new Error(`${url}: too large`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) throw new Error(`${url}: too large`);
  return bytes;
}

/** One file of a (gzipped) npm tarball. */
export function fileOfTarball(tgz: Buffer, wanted: string): Buffer | undefined {
  const tar = zlib.gunzipSync(tgz);
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) return undefined;
    const field = (start: number, length: number) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const name = [field(345, 155), field(0, 100)].filter(Boolean).join('/');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const body = at + 512;
    if (name === wanted && (field(156, 1) === '0' || field(156, 1) === '')) return tar.subarray(body, body + size);
    at = body + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

/**
 * Fetch `version` and keep it if both channels agree on it (see the header); the kept entry, or why not.
 * `check` runs the copy (`--version`) before it is kept.
 */
export async function stage(how: Packaging, version: string, options: { fetch?: Fetch; dir?: string; check?: (file: string) => string } = {}): Promise<Kept | { refused: string }> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return { refused: `not a version: ${version}` };
  const fetcher = options.fetch ?? fetch;
  const dir = options.dir ?? versionsDir();
  const asset = assetName(how);
  try {
    const sums = (await download(`${RELEASES}/cli-v${version}/SHA256SUMS`, fetcher)).toString('utf8');
    const listed = sums.split('\n').map((line) => line.trim().split(/\s+\*?/)).find(([, name]) => name === asset)?.[0];
    if (!listed || !/^[0-9a-f]{64}$/.test(listed)) return { refused: `the release cli-v${version} lists no ${asset}` };
    let bytes: Buffer;
    if (how === 'npm') {
      const meta = JSON.parse((await download(`${REGISTRY}/${version}`, fetcher)).toString('utf8')) as { version?: string; dist?: { tarball?: string; integrity?: string } };
      const tarball = meta.dist?.tarball ?? '';
      const integrity = meta.dist?.integrity ?? '';
      if (meta.version !== version || !tarball.startsWith(`${REGISTRY}/-/`) || !integrity.startsWith('sha512-')) return { refused: `npm has no @tavya/cli@${version}` };
      const tgz = await download(tarball, fetcher);
      if (crypto.createHash('sha512').update(tgz).digest('base64') !== integrity.slice(7)) return { refused: `@tavya/cli@${version} from npm does not match its integrity` };
      const file = fileOfTarball(tgz, 'package/dist/tavya.mjs');
      if (!file) return { refused: `@tavya/cli@${version} has no dist/tavya.mjs` };
      bytes = file;
    } else bytes = await download(`${RELEASES}/cli-v${version}/${asset}`, fetcher);
    const digest = sha256(bytes);
    if (digest !== listed) return { refused: `${asset} of ${version} does not match the release’s SHA256SUMS` };
    const folder = path.join(dir, version);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, asset);
    fs.writeFileSync(`${file}.part`, bytes, { mode: 0o700 });
    fs.renameSync(`${file}.part`, file);
    const said = (options.check ?? ((at) => versionOf(how, at)))(file).trim();
    if (said !== version) { fs.rmSync(folder, { recursive: true, force: true }); return { refused: `${version} answered “${said.slice(0, 80)}” to --version` }; }
    const entry: Kept = { version, file, sha256: digest, packaging: how };
    fs.writeFileSync(`${manifestOf(dir)}.part`, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    fs.renameSync(`${manifestOf(dir)}.part`, manifestOf(dir));
    // Older kept versions go (the running one may still use its file: only those before it).
    for (const name of fs.readdirSync(dir)) if (/^\d+\.\d+\.\d+$/.test(name) && olderVersion(name, version) && name !== process.env.TAVYA_RUNNING_KEPT) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    return entry;
  } catch (error) {
    return { refused: String((error as Error)?.message ?? error) };
  }
}

const command = (how: Packaging, file: string): [string, string[]] => how === 'npm' ? [process.execPath, [file]] : [file, []];

function versionOf(how: Packaging, file: string): string {
  const [bin, args] = command(how, file);
  const run = spawnSync(bin, [...args, '--version'], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, TAVYA_NO_DELEGATE: '1' } });
  return String(run.stdout ?? '').trim().split(/\s+/).find((word) => /^\d+\.\d+\.\d+$/.test(word)) ?? String(run.stderr ?? run.error ?? '');
}

/**
 * Run the newest kept version instead of this one when it is newer (every command; never twice: the copy it
 * runs is told so). Resolves with the exit code it ended with, or undefined when this copy should run itself.
 */
export function delegate(current: string, how: string | undefined, argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> | undefined {
  if (!autoUpdates(how, env) || env.TAVYA_NO_DELEGATE) return undefined;
  const next = kept(how);
  if (!next || !takes(current, next.version)) return undefined;
  return run(how, next, argv);
}

/**
 * Run a kept copy with this process's arguments and terminal; its exit code. Signals the service manager sends reach
 * it. A relay it runs that moves to a newer kept version ends with RESTART_EXIT, and the newer one runs in its place.
 */
export async function run(how: Packaging, next: Kept, argv: string[]): Promise<number> {
  for (let current = next; ;) {
    const code = await runOnce(how, current, argv);
    const newer = code === RESTART_EXIT ? kept(how) : undefined;
    if (!newer || !takes(current.version, newer.version)) return code;
    current = newer;
  }
}

function runOnce(how: Packaging, next: Kept, argv: string[]): Promise<number> {
  const [bin, args] = command(how, next.file);
  const child = spawn(bin, [...args, ...argv], { stdio: 'inherit', env: { ...process.env, TAVYA_NO_DELEGATE: '1', TAVYA_RUNNING_KEPT: next.version, TAVYA_KEPT_PARENT: '1' } });
  // Ctrl-C reaches the whole terminal group, the child too; a service manager's TERM only this process: passed on.
  const pass = (signal: NodeJS.Signals) => () => { child.kill(signal); };
  const handlers = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((signal) => [signal, pass(signal)] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  return new Promise((resolve) => {
    child.on('error', () => resolve(1));
    child.on('exit', (code, signal) => {
      for (const [name, handler] of handlers) process.off(name, handler);
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 1) : 1));
    });
  });
}

/**
 * The relay's side: every `everyMs` (and once at start), stage the newest version if it is newer; once one is
 * kept and the relay has been idle for IDLE_BEFORE_RESTART_MS, call `restart` (once). `latest` names the newest
 * version (the server's /api/cli/latest or npm); `idleFor` says how long no agent has used this relay.
 */
export function keepCurrent(options: { current: string; how: Packaging; latest: () => Promise<string | undefined>; idleFor: () => number;
  restart: (next: Kept) => void; say: (line: string) => void; everyMs?: number; stageWith?: typeof stage }): () => void {
  let next: Kept | undefined;
  let busy = false;
  let restarted = false;
  let refused = { version: '', at: 0 };
  const tick = async () => {
    if (busy || restarted) return;
    busy = true;
    try {
      const have = kept(options.how);
      if (have && takes(options.current, have.version)) next = have;
      const latest = await options.latest().catch(() => undefined);
      if (latest && takes(next?.version ?? options.current, latest) && !(latest === refused.version && Date.now() - refused.at < 60 * 60_000)) {
        const got = await (options.stageWith ?? stage)(options.how, latest);
        if ('refused' in got) { refused = { version: latest, at: Date.now() }; options.say(`tavya ${latest} is out; not updating to it: ${got.refused}.`); }
        else { next = got; options.say(`tavya ${got.version} is ready: this relay moves to it when no agent is using it.`); }
      }
      if (next && options.idleFor() >= IDLE_BEFORE_RESTART_MS) {
        restarted = true;
        options.say(`Updating to tavya ${next.version}…`);
        options.restart(next);
      }
    } finally { busy = false; }
  };
  void tick();
  // Idle is checked every minute; npm and GitHub are asked at most every `everyMs` (an hour) by `latest`'s cache.
  const timer = setInterval(() => void tick(), Math.min(options.everyMs ?? 60_000, 60_000));
  timer.unref?.();
  return () => clearInterval(timer);
}
