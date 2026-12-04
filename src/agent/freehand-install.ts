import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { karmaxHome } from '../config/paths.js';
import type { World } from '../world/types.js';

/**
 * The pinned Freehand (freehand.ts) as the rest of tavya needs it without the
 * adapter: installing it in a cloud world or on this host (the sandbox
 * launcher, remote-process.ts) and the vendors it runs (the model picker).
 */

export const FREEHAND_VERSION = '0.1.1';
/** Freehand gives an MCP call this long (tavya's patch, freehand/patch.py):
 * as Codex's `tool_timeout_sec` for the same tools. */
export const FREEHAND_MCP_TIMEOUT_S = 420;
const ASSETS = ['requirements.txt', 'patch.py', 'entry.py'] as const;
const assetFile = (name: string) => fileURLToPath(new URL(`./freehand/${name}`, import.meta.url));
const assetContent = (name: string) => fs.readFileSync(assetFile(name));

/** The installed build: the version and what tavya installs with it. */
export function freehandBuild(): string {
  const hash = crypto.createHash('sha256');
  for (const name of ASSETS) hash.update(name).update(assetContent(name));
  return `${FREEHAND_VERSION}-${hash.digest('hex').slice(0, 12)}`;
}

/** The files a world receives to install Freehand. */
export function freehandAssets(): Array<{ name: string; content: Buffer }> {
  return ASSETS.map((name) => ({ name, content: assetContent(name) }));
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Shell that leaves the pinned Freehand's command at "$bin", installing it
 * once into `dir` from `assets` (freehandAssets): a virtual environment of a
 * Python 3.10+ the machine has, every package checked against its hash
 * (requirements.txt), tavya's patch applied (patch.py), and tavya's entry as
 * `bin/freehand`. Built aside and moved into place, so a half-made install is
 * never used. Exits `unavailable` when it cannot be had.
 */
export function freehandInstall(dir: string, assets: string, unavailable: number): string {
  const fail = (what: string) => `{ rm -rf "$tmp"; echo ${quote(`could not install Freehand ${FREEHAND_VERSION}: ${what}`)} >&2; exit ${unavailable}; }`;
  return [
    `dir=${quote(dir)}; assets=${quote(assets)}; bin="$dir/bin/freehand"`,
    'if [ ! -x "$bin" ]; then',
    'py=; for c in python3.13 python3.12 python3.11 python3.10 python3; do p=$(command -v "$c" 2>/dev/null) || continue; '
      + `"$p" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null && { py=$p; break; }; done`,
    `[ -n "$py" ] || { echo 'Freehand needs Python 3.10 or later on this computer' >&2; exit ${unavailable}; }`,
    `mkdir -p "$(dirname "$dir")" && tmp=$(mktemp -d "$dir.XXXXXX") || exit ${unavailable}`,
    // A Python without ensurepip (Debian's python3 without python3-venv) still
    // installs into the environment through its own pip.
    '{ "$py" -m venv "$tmp" >/dev/null 2>&1 && pip="$tmp/bin/python -m pip"; } '
      + `|| { rm -rf "$tmp" && mkdir -p "$tmp" && "$py" -m venv --without-pip "$tmp" && pip="$py -m pip --python $tmp/bin/python"; } || ${fail('no venv')}`,
    `$pip install --disable-pip-version-check --no-input -q --require-hashes -r "$assets/requirements.txt" >&2 || ${fail('pip install failed')}`,
    `"$tmp/bin/python" "$assets/patch.py" || ${fail('patch failed')}`,
    // The entry runs the environment's Python where it will be once moved.
    `{ printf '#!%s\\n' "$dir/bin/python"; tail -n +2 "$assets/entry.py"; } > "$tmp/bin/freehand.new" && chmod 755 "$tmp/bin/freehand.new" `
      + `&& mv -f "$tmp/bin/freehand.new" "$tmp/bin/freehand" || ${fail('entry')}`,
    // A turn beside this one may have installed it meanwhile: the same build.
    'if [ -e "$dir" ]; then rm -rf "$tmp"; else mv "$tmp" "$dir"; fi',
    'fi',
  ].join('\n');
}

/** Where a cloud world keeps the installed build (never checkpointed). */
export const freehandRemoteDirectory = (world: World) =>
  path.posix.join(world.handle.root, '.karmax-injection/agent/tools/freehand', freehandBuild());
/** Where a cloud world receives the install's files (remote-acp.ts uploads them). */
export const FREEHAND_REMOTE_ASSETS = '.karmax-injection/agent/acp/freehand';

let localCli: Promise<string> | undefined;
/** The pinned Freehand on this host, installed once under `$KARMAX_HOME/tools`. */
export function ensureLocalFreehand(): Promise<string> {
  if (process.env.KARMAX_FREEHAND_CMD) return Promise.resolve(process.env.KARMAX_FREEHAND_CMD);
  localCli ??= (async () => {
    const dir = path.join(karmaxHome(), 'tools', 'freehand', freehandBuild());
    const script = `${freehandInstall(dir, path.dirname(assetFile('entry.py')), 69)}\nprintf '%s' "$bin"`;
    const { stdout } = await promisify(execFile)('bash', ['-c', script], { maxBuffer: 4 * 1024 * 1024, timeout: 10 * 60_000 });
    return stdout.trim();
  })();
  localCli.catch(() => { localCli = undefined; });
  return localCli;
}


/** How Freehand reaches a model vendor: its API, endpoint and key variable.
 * The vendors whose API keys tavya holds and Freehand speaks to directly. */
export const FREEHAND_VENDORS: Readonly<Record<string, { api: 'anthropic' | 'openai-responses' | 'openai-chat'; base?: string; key: string }>> = {
  anthropic: { api: 'anthropic', key: 'ANTHROPIC_API_KEY' },
  openai: { api: 'openai-responses', key: 'OPENAI_API_KEY' },
  openrouter: { api: 'openai-chat', base: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY' },
  google: { api: 'openai-chat', base: 'https://generativelanguage.googleapis.com/v1beta/openai', key: 'GEMINI_API_KEY' },
  deepseek: { api: 'openai-chat', base: 'https://api.deepseek.com/v1', key: 'DEEPSEEK_API_KEY' },
  xai: { api: 'openai-chat', base: 'https://api.x.ai/v1', key: 'XAI_API_KEY' },
  mistral: { api: 'openai-chat', base: 'https://api.mistral.ai/v1', key: 'MISTRAL_API_KEY' },
  groq: { api: 'openai-chat', base: 'https://api.groq.com/openai/v1', key: 'GROQ_API_KEY' },
  moonshotai: { api: 'openai-chat', base: 'https://api.moonshot.ai/v1', key: 'MOONSHOT_API_KEY' },
};

