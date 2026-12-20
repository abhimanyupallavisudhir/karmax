import { NativeRepository } from './repository.js';

/** A repository read this recently is never closed to make room. */
export const POOL_IDLE_MS = 2 * 60_000;

/**
 * Open repositories, kept across reads so each opens (key, config, index)
 * once. Their indexes together stay under a byte budget
 * (`KARMAX_RESTIC_NATIVE_INDEX_MB`, default 256) once they are idle: past it,
 * the repositories used longest ago are closed (they open again on their next
 * read). Only repositories already open count, and trimming never waits: a
 * read of an open repository never waits on another one still opening.
 *
 * The budget bounds what idle repositories keep, never the working set. A
 * repository read in the last {@link POOL_IDLE_MS} stays open whatever the
 * budget says: closing it to make room for another that is read in turn with
 * it only means reading its whole index again a moment later. On tavya.io
 * (2026-12-20, #1666) the deriver alternated jobs of a 163 GB resource (231 MB
 * of compressed index files) with another organization's; each job closed the
 * other's repository, and the gateway re-read that index every ~18 s (12.5 MB/s
 * from R2, 39 MB/s of JSON parsed), which held its event loop and made every
 * request seconds slow. So while repositories in use exceed the budget, the
 * pool holds more than it, and trims once they fall idle.
 */
export class RepositoryPool {
  private open = new Map<string, { pending: Promise<NativeRepository>; repository?: NativeRepository; usedAt: number }>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly budget: () => number;
  private readonly idleMs: number;
  private readonly now: () => number;

  constructor(budget = () => Number(process.env.KARMAX_RESTIC_NATIVE_INDEX_MB || 256) * 1024 * 1024,
    options: { idleMs?: number; now?: () => number } = {}) {
    this.budget = budget;
    this.idleMs = options.idleMs ?? POOL_IDLE_MS;
    this.now = options.now ?? Date.now;
  }

  /** The repository `name`, opened by `open` the first time. */
  async get(name: string, open: () => Promise<NativeRepository>): Promise<NativeRepository> {
    let slot = this.open.get(name);
    if (slot) { this.open.delete(name); this.open.set(name, slot); slot.usedAt = this.now(); }
    else {
      const pending = open();
      const opened: { pending: Promise<NativeRepository>; repository?: NativeRepository; usedAt: number } = { pending, usedAt: this.now() };
      slot = opened;
      this.open.set(name, opened);
      pending.then((repository) => { opened.repository = repository; },
        () => { if (this.open.get(name) === opened) this.open.delete(name); });
    }
    const repository = await slot.pending;
    slot.repository = repository;
    slot.usedAt = this.now();
    this.trim(name);
    return repository;
  }

  /** Forget a repository (deleted, or its key changed). */
  evict(name: string): void { this.open.delete(name); }

  /** Index bytes of every open repository (those still opening count 0). */
  bytes(): number {
    let total = 0;
    for (const { repository } of this.open.values()) total += repository?.indexBytes() ?? 0;
    return total;
  }

  get size(): number { return this.open.size; }

  /** Close idle repositories, least recently used first, until the open ones fit the budget. */
  trim(keep?: string): void {
    let total = this.bytes();
    const budget = this.budget();
    const now = this.now();
    let nextIdle = Infinity;
    for (const [name, { repository, usedAt }] of this.open) {
      if (total <= budget) break;
      if (name === keep || !repository) continue;
      if (now - usedAt < this.idleMs) { nextIdle = Math.min(nextIdle, usedAt + this.idleMs); continue; }
      total -= repository.indexBytes();
      this.open.delete(name);
    }
    // Still over it because of repositories in use: look again once the first of them falls idle.
    if (total > budget && nextIdle < Infinity && !this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.trim(); }, Math.max(0, nextIdle - now) + 1);
      this.timer.unref?.();
    }
  }
}
