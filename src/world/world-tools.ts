import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PLATFORM_DIR } from '../domain/changed-files.js';
import { karmaxHome } from '../config/paths.js';
import type { World } from './types.js';

/**
 * Small static programs tavya runs inside a world (src/world/tools/*.c):
 * `share-guard` (the shared-data guard) and `agent-ns` (an agent's own mount
 * namespace). Built once per source version (its hash is in the file name),
 * on the host when it has a C compiler or the release image built them
 * (`scripts/build-world-tools.mjs`, $KARMAX_WORLD_TOOLS_DIR), else in the
 * world itself; a world with neither simply goes without them (fail-open).
 */
export type WorldToolName = 'share-guard' | 'agent-ns';

/** Kept in step with scripts/build-world-tools.mjs. */
export const WORLD_TOOL_CFLAGS = ['-O2', '-static', '-pthread'];
const TOOLS_DIR = fileURLToPath(new URL('./tools/', import.meta.url));

function source(name: WorldToolName): string { return fs.readFileSync(path.join(TOOLS_DIR, `${name}.c`), 'utf8'); }

/** `<name>-<hash of flags and source>`: a new source is a new file everywhere. */
export function worldToolFile(name: WorldToolName): string {
  const hash = crypto.createHash('sha256').update(WORLD_TOOL_CFLAGS.join(' ')).update('\0').update(source(name)).digest('hex').slice(0, 12);
  return `${name}-${hash}`;
}

const MACHINE: Record<string, string> = { x64: 'x86_64', arm64: 'aarch64' };

/** The host's build of a tool for `machine` (uname -m), compiled now when the host can. */
function hostBinary(name: WorldToolName, machine: string): Buffer | undefined {
  if (process.platform !== 'linux' || MACHINE[process.arch] !== machine) return undefined;
  const file = worldToolFile(name);
  const dirs = [process.env.KARMAX_WORLD_TOOLS_DIR, fileURLToPath(new URL('../../world-tools/', import.meta.url)),
    path.join(karmaxHome(), 'world-tools')].filter((dir): dir is string => !!dir);
  for (const dir of dirs) {
    try { return fs.readFileSync(path.join(dir, file)); } catch { /* not built there */ }
  }
  const cache = path.join(karmaxHome(), 'world-tools');
  try {
    fs.mkdirSync(cache, { recursive: true });
    const out = path.join(cache, file);
    const tmp = `${out}.${process.pid}.tmp`;
    const built = spawnSync('cc', [...WORLD_TOOL_CFLAGS, '-o', tmp, path.join(TOOLS_DIR, `${name}.c`)], { encoding: 'utf8', timeout: 120_000 });
    if (built.status !== 0) { fs.rmSync(tmp, { force: true }); return undefined; }
    fs.renameSync(tmp, out);
    return fs.readFileSync(out);
  } catch { return undefined; }
}

/** Where a world keeps its copy of the tool. */
export function worldToolPath(world: World, name: WorldToolName): string {
  return path.posix.join(world.handle.root.replace(/\\/g, '/'), PLATFORM_DIR, 'bin', worldToolFile(name));
}

/**
 * The tool in the world (its absolute path), put there now if it is not:
 * the host's build when the world's machine matches the host's, else built
 * in the world with its own `cc`. Undefined when neither can be had.
 */
export async function ensureWorldTool(world: World, name: WorldToolName): Promise<string | undefined> {
  const target = worldToolPath(world, name);
  const have = await world.exec('sh', ['-c', 'test -x "$1" && uname -m || { uname -m; exit 1; }', 'tavya-tool', target],
    { cwd: world.handle.root, timeoutMs: 30_000 }).catch(() => undefined);
  if (!have) return undefined;
  if (have.code === 0) return target;
  const machine = have.stdout.trim();
  const relative = path.posix.relative(world.handle.root.replace(/\\/g, '/'), target);
  const binary = hostBinary(name, machine);
  if (binary) {
    try {
      const staged = `${relative}.${crypto.randomUUID()}`;
      if (world.writeFileBuffer) await world.writeFileBuffer(staged, binary);
      else {
        await world.writeFile(`${staged}.b64`, binary.toString('base64'));
        const decoded = await world.exec('sh', ['-c', 'base64 -d "$1.b64" > "$1" && rm -f "$1.b64"', 'tavya-tool', staged], { cwd: world.handle.root });
        if (decoded.code !== 0) throw new Error(decoded.stderr);
      }
      const placed = await world.exec('sh', ['-c', 'chmod 755 "$1" && mv -f "$1" "$2"', 'tavya-tool', staged, target], { cwd: world.handle.root });
      if (placed.code === 0) return target;
    } catch { /* built in the world instead */ }
  }
  const src = `${relative}.c`;
  try {
    await world.writeFile(src, source(name));
    const built = await world.exec('sh', ['-c', 'command -v cc >/dev/null || exit 127; cc "$@" -o "$T.tmp" "$S" && mv -f "$T.tmp" "$T"; rc=$?; rm -f "$S"; exit $rc', 'tavya-tool',
      ...WORLD_TOOL_CFLAGS], { cwd: world.handle.root, env: { T: target, S: path.posix.join(world.handle.root, src) }, timeoutMs: 120_000 });
    return built.code === 0 ? target : undefined;
  } catch { return undefined; }
}

/** Tests: where a host build of a tool is (compiled if need be). */
export function hostWorldTool(name: WorldToolName): string | undefined {
  const machine = MACHINE[process.arch];
  if (!machine || !hostBinary(name, machine)) return undefined;
  for (const dir of [process.env.KARMAX_WORLD_TOOLS_DIR, fileURLToPath(new URL('../../world-tools/', import.meta.url)), path.join(karmaxHome(), 'world-tools')]) {
    if (dir && fs.existsSync(path.join(dir, worldToolFile(name)))) return path.join(dir, worldToolFile(name));
  }
  return undefined;
}
