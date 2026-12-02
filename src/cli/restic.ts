import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import release from '../world/restic-release.json' with { type: 'json' };
import { statusWords } from './api.js';
import { cacheDir } from './config.js';
import { CliError } from './util.js';

export const RESTIC_VERSION: string = release.version;

/** restic's options for a save, identical to a world's (src/world/restic-engine.ts),
 * so a laptop's snapshot and a world's deduplicate against each other. */
export function backupArgs(parent?: string): string[] {
  return ['backup', '--json', '--host', 'tavya', '--ignore-inode', '--exclude', '.git', '--exclude', '.karmax-injection',
    // A save waits for a lock tavya's upkeep holds, as a world's does.
    '-o', 'rest.connections=32', '--retry-lock', '1h', ...(parent ? ['--parent', parent] : [])];
}

/**
 * The pinned restic: `TAVYA_RESTIC`, else a cached copy, else downloaded from
 * restic's GitHub release and checked against the digest tavya pins.
 * Unpacking uses the system's `bzip2` (macOS, Linux) or `tar` (Windows 10+).
 */
export async function resticBinary(log?: (message: string) => void): Promise<string> {
  if (process.env.TAVYA_RESTIC) return process.env.TAVYA_RESTIC;
  const arch = ({ x64: 'amd64', arm64: 'arm64' } as Record<string, string>)[process.arch];
  const platform = arch ? `${process.platform === 'win32' ? 'windows' : process.platform}-${arch}` : undefined;
  const pinned = platform ? (release.binaries as Record<string, { archive: string; binary?: string }>)[platform] : undefined;
  if (!platform || !pinned) throw new CliError(`restic is not available for ${process.platform}-${process.arch}; set TAVYA_RESTIC to a restic ${RESTIC_VERSION} binary`);
  const windows = platform.startsWith('windows');
  const dir = path.join(cacheDir(), 'restic', RESTIC_VERSION);
  const binary = path.join(dir, windows ? 'restic.exe' : 'restic');
  if (fs.existsSync(binary)) return binary;
  fs.mkdirSync(dir, { recursive: true });
  const name = `restic_${RESTIC_VERSION}_${platform.replace('-', '_')}.${windows ? 'zip' : 'bz2'}`;
  const url = `https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/${name}`;
  log?.(`Downloading restic ${RESTIC_VERSION}…`);
  const response = await fetch(url).catch((error) => { throw new CliError(`downloading restic: ${(error as Error).message}`); });
  if (!response.ok) throw new CliError(`could not download ${url}: ${statusWords(response.status, response.headers, response.status === 429 ? 'GitHub is getting too many requests' : undefined)}`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (crypto.createHash('sha256').update(archive).digest('hex') !== pinned.archive) throw new CliError(`${url} does not match its pinned digest`);
  const temporary = path.join(dir, `.${name}.${process.pid}`);
  fs.writeFileSync(temporary, archive);
  try {
    if (windows) {
      const unpacked = spawnSync('tar', ['-xf', temporary, '-C', dir], { stdio: 'ignore' });
      if (unpacked.status !== 0) throw new CliError('could not unpack restic (needs tar, built into Windows 10 and later)');
      const exe = fs.readdirSync(dir).find((file) => /^restic.*\.exe$/.test(file));
      if (!exe) throw new CliError('the restic archive held no restic.exe');
      if (exe !== 'restic.exe') fs.renameSync(path.join(dir, exe), binary);
    } else {
      const unpacked = spawnSync('bzip2', ['-dc', temporary], { maxBuffer: 256 * 1024 * 1024 });
      if (unpacked.status !== 0 || !unpacked.stdout?.length)
        throw new CliError(`could not unpack restic: install bzip2, or set TAVYA_RESTIC to a restic ${RESTIC_VERSION} binary`);
      if (pinned.binary && crypto.createHash('sha256').update(unpacked.stdout).digest('hex') !== pinned.binary)
        throw new CliError('the unpacked restic does not match its pinned digest');
      fs.writeFileSync(`${binary}.tmp`, unpacked.stdout, { mode: 0o755 });
      fs.renameSync(`${binary}.tmp`, binary);
    }
  } finally { fs.rmSync(temporary, { force: true }); }
  return binary;
}

export interface ResticResult { code: number; stdout: string; stderr: string }

/** How far a restore or backup has got, from restic's status lines (restored and skipped count alike). */
export interface ResticStatus { percent: number; bytesDone: number; totalBytes: number; filesDone: number; totalFiles: number }

/** One file restic touched (`-vv`): restored, updated or deleted by a restore; new or changed in a backup. */
export interface ResticItem { action: string; item: string; size?: number }

/** Actions worth a line with --verbose; restic also reports every unchanged file. */
const VERBOSE_ACTIONS = new Set(['restored', 'updated', 'deleted', 'new', 'changed']);

/** restic's cache (index and directory listings), kept between runs: without it, restic reads every
 * directory of a snapshot from the server one round trip at a time (a 176,902-file folder in ~11,000
 * directories took ~40 minutes through tavya's storage, 9 s with a cache). */
export function resticCacheDir(): string { return path.join(cacheDir(), 'restic-cache'); }

export function parseStatus(status: Record<string, unknown>): ResticStatus {
  const n = (key: string) => Number(status[key] ?? 0) || 0;
  return { percent: n('percent_done'), bytesDone: n('bytes_done') + n('bytes_restored') + n('bytes_skipped'),
    totalBytes: n('total_bytes'), filesDone: n('files_done') + n('files_restored') + n('files_skipped'), totalFiles: n('total_files') };
}

/** Run restic with a grant's environment; `progress` gets restic's status lines, `onItem` (with `-vv`) each file it touched. */
export async function restic(args: string[], env: Record<string, string>, options: { cwd?: string;
  progress?: (status: ResticStatus) => void; onItem?: (item: ResticItem) => void } = {}): Promise<ResticResult> {
  const binary = await resticBinary();
  return new Promise((resolve, reject) => {
    // --cleanup-cache drops the caches of repositories unused for 30 days.
    const child = spawn(binary, ['--cache-dir', resticCacheDir(), '--cleanup-cache', ...(options.onItem ? ['-vv'] : []), ...args], { cwd: options.cwd,
      env: { ...process.env, ...env, RESTIC_PROGRESS_FPS: '4' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let pending = '';
    child.stdout.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      const lines = pending.split('\n'); pending = lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('{"message_type":"status"')) {
          try { options.progress?.(parseStatus(JSON.parse(line))); } catch { /* partial */ }
        } else if (line.startsWith('{"message_type":"verbose_status"')) {
          try {
            const record = JSON.parse(line) as ResticItem;
            if (VERBOSE_ACTIONS.has(record.action) && record.item) options.onItem?.(record);
          } catch { /* partial */ }
        } else stdout += `${line}\n`;
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout: stdout + pending, stderr }));
  });
}

export function summaryOf(stdout: string): Record<string, unknown> {
  for (const line of stdout.split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try { const value = JSON.parse(line); if (value.message_type === 'summary') return value; } catch { /* partial */ }
  }
  throw new CliError('restic did not report a summary');
}

export function resticError(result: ResticResult, what: string): CliError {
  const detail = (result.stderr || result.stdout).trim().split('\n').filter(Boolean).slice(-3).join('; ');
  return new CliError(`${what} failed (restic exit ${result.code})${detail ? `: ${detail}` : ''}`);
}
