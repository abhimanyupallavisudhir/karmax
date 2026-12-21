import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { RESTIC_CACHE_DEFAULT_GB, resetResticCacheTrims, resticCacheCapBytes, scheduleResticCacheTrim, trimResticCache } from '../src/world/restic-cache.js';

// The host's restic cache kept every tree pack of a repository in use: one
// resource's cache reached 10 GB on tavya.io, growing ~0.25 GB a day (#1179).
const roots: string[] = [];
afterEach(() => { resetResticCacheTrims(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function cache() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restic-cache-')); roots.push(dir);
  fs.writeFileSync(path.join(dir, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
  const put = (relative: string, bytes: number, ageHours: number) => {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes));
    const when = new Date(Date.now() - ageHours * 3_600_000);
    fs.utimesSync(file, when, when);
    return file;
  };
  return { dir, put, exists: (relative: string) => fs.existsSync(path.join(dir, relative)) };
}

it('evicts the packs written longest ago, across repositories, down to a margin below the cap', async () => {
  const c = cache();
  c.put('repoA/index/i1', 100, 500);
  c.put('repoA/snapshots/s1', 10, 500);
  c.put('repoA/data/aa/old', 400, 300);
  c.put('repoB/data/bb/older', 400, 400);
  c.put('repoA/data/cc/recent', 400, 1);
  c.put('repoB/data/dd/newest', 400, 0);
  const result = await trimResticCache(c.dir, 1500);
  // 1710+ bytes against a cap of 1500: down to at most 1200, oldest packs first.
  expect(result.beforeBytes).toBeGreaterThan(1500);
  expect(result.afterBytes).toBeLessThanOrEqual(1200);
  expect(result.removed).toBe(2);
  expect(c.exists('repoB/data/bb/older')).toBe(false);
  expect(c.exists('repoA/data/aa/old')).toBe(false);
  expect(c.exists('repoA/data/cc/recent')).toBe(true);
  expect(c.exists('repoB/data/dd/newest')).toBe(true);
  // What restic needs to open a repository is never evicted, however old.
  expect(c.exists('repoA/index/i1')).toBe(true);
  expect(c.exists('repoA/snapshots/s1')).toBe(true);
  expect(c.exists('CACHEDIR.TAG')).toBe(true);
});

it('leaves a cache within its cap untouched', async () => {
  const c = cache();
  c.put('repoA/data/aa/pack', 400, 1000);
  const result = await trimResticCache(c.dir, 1000);
  expect(result.removed).toBe(0);
  expect(c.exists('repoA/data/aa/pack')).toBe(true);
});

it('tolerates a cache that does not exist yet', async () => {
  expect(await trimResticCache(path.join(os.tmpdir(), 'karmax-no-such-restic-cache'), 10)).toEqual({ beforeBytes: 0, afterBytes: 0, removed: 0 });
});

it('trims at most every ten minutes per cache', async () => {
  const c = cache();
  c.put('repoA/data/aa/one', 400, 2);
  const now = Date.now();
  await scheduleResticCacheTrim(c.dir, 100, now);
  expect(c.exists('repoA/data/aa/one')).toBe(false);
  c.put('repoA/data/aa/two', 400, 1);
  expect(scheduleResticCacheTrim(c.dir, 100, now + 60_000)).toBeUndefined();
  expect(c.exists('repoA/data/aa/two')).toBe(true);
  await scheduleResticCacheTrim(c.dir, 100, now + 11 * 60_000);
  expect(c.exists('repoA/data/aa/two')).toBe(false);
});

it('caps at 4 GB unless KARMAX_RESTIC_CACHE_MAX_GB says otherwise', () => {
  expect(RESTIC_CACHE_DEFAULT_GB).toBe(4);
  expect(resticCacheCapBytes({})).toBe(4 * 1024 ** 3);
  expect(resticCacheCapBytes({ KARMAX_RESTIC_CACHE_MAX_GB: '1.5' })).toBe(1.5 * 1024 ** 3);
  expect(resticCacheCapBytes({ KARMAX_RESTIC_CACHE_MAX_GB: 'nonsense' })).toBe(4 * 1024 ** 3);
  expect(resticCacheCapBytes({ KARMAX_RESTIC_CACHE_MAX_GB: '0' })).toBe(4 * 1024 ** 3);
});

// The cap is an operator setting in `.turnkey.env`: Compose passes only the
// variables a service names, so one it does not name never reaches the app
// (KARMAX_RESTIC_NATIVE_INDEX_MB on 2026-12-20). Task #1677 raised it to fit a
// repository's trees, so a prune reads them from disk instead of R2.
it('reaches the app container from .turnkey.env in both Compose files', () => {
  for (const file of ['compose.turnkey.yml', 'compose.hosted.yml']) {
    const compose = fs.readFileSync(path.join(import.meta.dirname, '..', 'deploy', file), 'utf8');
    // The app service's own block: up to the next service.
    const start = compose.indexOf('\n  app:');
    const next = compose.slice(start + 1).search(/\n  [a-z][\w-]*:\n/);
    const app = compose.slice(start, next < 0 ? undefined : start + 1 + next);
    expect(app, file).toMatch(/\n {6}KARMAX_RESTIC_CACHE_MAX_GB: \$\{KARMAX_RESTIC_CACHE_MAX_GB:-\}\n/);
  }
  // Empty (unset in .turnkey.env) keeps the default.
  expect(resticCacheCapBytes({ KARMAX_RESTIC_CACHE_MAX_GB: '' })).toBe(RESTIC_CACHE_DEFAULT_GB * 1024 ** 3);
  expect(resticCacheCapBytes({ KARMAX_RESTIC_CACHE_MAX_GB: '20' })).toBe(20 * 1024 ** 3);
});
