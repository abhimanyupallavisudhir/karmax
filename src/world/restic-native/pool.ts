import { NativeRepository } from './repository.js';

/**
 * Open repositories, kept across reads so each opens (key, config, index)
 * once. Their indexes together stay under a byte budget
 * (`KARMAX_RESTIC_NATIVE_INDEX_MB`, default 256): past it, the repositories
 * used longest ago are closed (they open again on their next read). Only
 * repositories already open count, and trimming never waits: a read of an
 * open repository never waits on another one still opening.
 */
export class RepositoryPool {
  private open = new Map<string, { pending: Promise<NativeRepository>; repository?: NativeRepository }>();
  constructor(private readonly budget = () => Number(process.env.KARMAX_RESTIC_NATIVE_INDEX_MB || 256) * 1024 * 1024) {}

  /** The repository `name`, opened by `open` the first time. */
  async get(name: string, open: () => Promise<NativeRepository>): Promise<NativeRepository> {
    let slot = this.open.get(name);
    if (slot) { this.open.delete(name); this.open.set(name, slot); }
    else {
      const pending = open();
      const opened: { pending: Promise<NativeRepository>; repository?: NativeRepository } = { pending };
      slot = opened;
      this.open.set(name, opened);
      pending.then((repository) => { opened.repository = repository; },
        () => { if (this.open.get(name) === opened) this.open.delete(name); });
    }
    const repository = await slot.pending;
    slot.repository = repository;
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

  private trim(keep: string): void {
    let total = this.bytes();
    const budget = this.budget();
    for (const [name, { repository }] of this.open) {
      if (total <= budget) break;
      if (name === keep || !repository) continue;
      total -= repository.indexBytes();
      this.open.delete(name);
    }
  }
}
