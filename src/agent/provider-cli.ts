import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { karmaxHome } from '../config/paths.js';
import { ANTIGRAVITY_BUILDS, ANTIGRAVITY_VERSION } from './acp-packages.js';
import { hostUsesMusl } from '../runtime/process-report.js';

const require = createRequire(import.meta.url);

/**
 * Resolve the provider executables Karmax ships in its production dependencies.
 * Falling back to the command name preserves globally installed CLIs for source
 * checkouts whose dependencies have not been installed yet.
 */
export function localProviderCli(provider: 'claude' | 'codex' | 'opencode' | 'kimi' | 'antigravity'): string {
  if (provider === 'opencode') return openCodeExecutable() ?? 'opencode';
  if (provider === 'kimi') return packageBin('@moonshot-ai/kimi-code', 'kimi') ?? 'kimi';
  if (provider === 'antigravity') return antigravityExecutable();
  return provider === 'claude' ? claudeCodeExecutable() ?? 'claude' : packageBin('@openai/codex', 'codex') ?? 'codex';
}

/** OpenCode's native binary for this platform, the release remote worlds run
 * (`OPENCODE_VERSION`): package.json pins `opencode-<os>-<arch>` as optional
 * dependencies rather than `opencode-ai`, which installs two x64 builds. The
 * host runs it only to sign in (`opencode auth login`) and to list a login's
 * models; turns run it in their world. */
function openCodeExecutable(): string | undefined {
  const os = process.platform === 'win32' ? 'windows' : process.platform;
  try {
    const packageFile = require.resolve(`opencode-${os}-${process.arch}/package.json`);
    const executable = path.join(path.dirname(packageFile), 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    return fs.existsSync(executable) ? executable : undefined;
  } catch {
    return undefined;
  }
}

function packageBin(packageName: string, binName: string): string | undefined {
  try {
    const packageFile = require.resolve(`${packageName}/package.json`);
    const metadata = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    const relative = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.[binName];
    if (!relative) return undefined;
    const executable = path.resolve(path.dirname(packageFile), relative);
    return fs.existsSync(executable) ? executable : undefined;
  } catch {
    return undefined;
  }
}

/** The Claude Code binary the Agent SDK is paired with (it ships it), resolved
 * once. Every SDK `query()` names it (`pathToClaudeCodeExecutable`): left to
 * itself the SDK finds it again on each call, asking `process.report` for the C
 * library on the caller's event loop (tavya-error e009eba06ae68e7e). */
export function claudeCodeExecutable(): string | undefined {
  if (!claudeExecutableResolved) {
    claudeExecutable = claudeSdkExecutable();
    claudeExecutableResolved = true;
  }
  return claudeExecutable;
}
let claudeExecutable: string | undefined;
let claudeExecutableResolved = false;

function claudeSdkExecutable(): string | undefined {
  const platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : process.platform;
  const base = `@anthropic-ai/claude-agent-sdk-${platform}-${process.arch}`;
  const preferred = process.platform === 'linux' && hostUsesMusl() ? `${base}-musl` : base;
  const candidates = process.platform === 'linux' ? [preferred, preferred === base ? `${base}-musl` : base] : [preferred];
  for (const packageName of candidates) {
    try {
      const packageFile = require.resolve(`${packageName}/package.json`);
      const executable = path.join(path.dirname(packageFile), process.platform === 'win32' ? 'claude.exe' : 'claude');
      if (fs.existsSync(executable)) return executable;
    } catch {
      /* Try the other libc build, then the global command fallback. */
    }
  }
  return undefined;
}

/** Google's build of the pinned Antigravity CLI for a platform, by the names
 * of its release manifests (`linux-x64`, `linux-arm64-musl`, `darwin-arm64`). */
export function antigravityBuild(platform = process.platform, arch = process.arch, musl = platform === 'linux' && hostUsesMusl()) {
  const name = `${platform}-${arch}${musl ? '-musl' : ''}`;
  return Object.hasOwn(ANTIGRAVITY_BUILDS, name) ? { name, ...ANTIGRAVITY_BUILDS[name]! } : undefined;
}

/** Where the host keeps the pinned Antigravity CLI (it is not on npm). */
export function antigravityExecutable(home = karmaxHome()): string {
  return process.env.KARMAX_ANTIGRAVITY_CMD ?? path.join(home, 'tools', 'antigravity', ANTIGRAVITY_VERSION, 'antigravity');
}

/** Fetch the pinned Antigravity CLI for this host once, refusing an archive
 * whose sha512 is not the one Google's release manifest gave. The host runs
 * it only to sign in and to list a login's models; turns run it in their world. */
export async function ensureAntigravityCli(opts: { home?: string; fetch?: typeof fetch } = {}): Promise<string> {
  const executable = antigravityExecutable(opts.home);
  if (process.env.KARMAX_ANTIGRAVITY_CMD || fs.existsSync(executable)) return executable;
  const build = antigravityBuild();
  if (!build) throw new Error(`Antigravity CLI ${ANTIGRAVITY_VERSION} has no build for ${process.platform}-${process.arch}`);
  const response = await (opts.fetch ?? fetch)(build.url);
  if (!response.ok) throw new Error(`could not download the Antigravity CLI (${response.status})`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (crypto.createHash('sha512').update(archive).digest('hex') !== build.sha512)
    throw new Error('the downloaded Antigravity CLI does not match its published checksum; not installed');
  const directory = path.dirname(executable);
  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(path.dirname(directory), `.staging-${ANTIGRAVITY_VERSION}-`));
  try {
    fs.writeFileSync(path.join(staging, 'cli.tar.gz'), archive);
    const untar = spawnSync('tar', ['-xzf', 'cli.tar.gz', 'antigravity'], { cwd: staging, encoding: 'utf8' });
    if (untar.status !== 0) throw new Error(`could not unpack the Antigravity CLI: ${untar.stderr || untar.error?.message}`);
    fs.chmodSync(path.join(staging, 'antigravity'), 0o755);
    fs.rmSync(path.join(staging, 'cli.tar.gz'));
    try { fs.renameSync(staging, directory); } catch (error) {
      // Another request installed it first: theirs is the same verified build.
      if (!fs.existsSync(executable)) throw error;
    }
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  return executable;
}

/** The `query()` option naming the Claude Code binary, when this host has it. */
export function claudeCodeExecutableOption(): { pathToClaudeCodeExecutable?: string } {
  const executable = claudeCodeExecutable();
  return executable ? { pathToClaudeCodeExecutable: executable } : {};
}
