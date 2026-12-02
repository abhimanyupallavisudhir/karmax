import fs from 'node:fs';
import path from 'node:path';

/**
 * The host's restic cache (`$KARMAX_HOME/cache/restic`, one directory per
 * repository) has no size limit of its own: restic drops a repository's cache
 * only once it goes unused for 30 days (`--cleanup-cache`), and keeps every
 * tree pack it ever read for a repository still in use. On tavya.io one large
 * resource's cache reached 10 GB and grew ~0.25 GB a day (task #1179).
 *
 * The cache is only a copy: restic reads a pack it no longer finds from the
 * repository again, and caches it anew. So past the cap, the packs written
 * longest ago go first, down to a margin below it so that trimming is rare.
 * Index and snapshot files (small, needed to open a repository) stay.
 */
export const RESTIC_CACHE_DEFAULT_GB = 4;
const TRIM_TO = 0.8;
const TRIM_EVERY_MS = 10 * 60_000;

export function resticCacheCapBytes(env: NodeJS.ProcessEnv = process.env): number {
  const gb = Number(env.KARMAX_RESTIC_CACHE_MAX_GB);
  return Math.floor((Number.isFinite(gb) && gb > 0 ? gb : RESTIC_CACHE_DEFAULT_GB) * 1024 ** 3);
}

interface CachedFile { file: string; bytes: number; mtimeMs: number; evictable: boolean }

async function cachedFiles(dir: string): Promise<CachedFile[]> {
  const files: CachedFile[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) { await walk(file); continue; }
      if (!entry.isFile()) continue;
      let stat: fs.Stats;
      try { stat = await fs.promises.stat(file); } catch { continue; } // restic removed it meanwhile
      // <cache>/<repository id>/data/<2 hex>/<pack>: only packs are evicted.
      const evictable = path.relative(dir, file).split(path.sep)[1] === 'data';
      files.push({ file, bytes: stat.size, mtimeMs: stat.mtimeMs, evictable });
    }
  };
  await walk(dir);
  return files;
}

/** Bring the cache under `capBytes`, oldest packs first. */
export async function trimResticCache(dir: string, capBytes: number): Promise<{ beforeBytes: number; afterBytes: number; removed: number }> {
  const files = await cachedFiles(dir);
  const beforeBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  let afterBytes = beforeBytes;
  let removed = 0;
  if (beforeBytes <= capBytes) return { beforeBytes, afterBytes, removed };
  const target = Math.floor(capBytes * TRIM_TO);
  for (const file of files.filter((candidate) => candidate.evictable).sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (afterBytes <= target) break;
    try { await fs.promises.unlink(file.file); } catch { continue; }
    afterBytes -= file.bytes;
    removed++;
  }
  return { beforeBytes, afterBytes, removed };
}

const lastTrim = new Map<string, number>();
const trimming = new Map<string, Promise<unknown>>();

/** Trim at most every ten minutes per cache, in the background: a host
 *  restic run calls it when it ends and never waits for it. */
export function scheduleResticCacheTrim(dir: string, capBytes = resticCacheCapBytes(), now = Date.now()): Promise<unknown> | undefined {
  if (trimming.has(dir) || now - (lastTrim.get(dir) ?? -Infinity) < TRIM_EVERY_MS) return undefined;
  lastTrim.set(dir, now);
  const run = trimResticCache(dir, capBytes)
    .then((result) => {
      if (result.removed) console.log(`[restic-cache] trimmed ${dir} from ${gb(result.beforeBytes)} to ${gb(result.afterBytes)} GB (${result.removed} packs; cap ${gb(capBytes)} GB)`);
      return result;
    })
    .catch((error) => console.warn(`[restic-cache] could not trim ${dir}: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => trimming.delete(dir));
  trimming.set(dir, run);
  return run;
}

function gb(bytes: number): string { return (bytes / 1024 ** 3).toFixed(1); }

/** Tests only. */
export function resetResticCacheTrims(): void { lastTrim.clear(); trimming.clear(); }
