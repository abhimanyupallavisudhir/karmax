import { NativeRepository } from './repository.js';

/**
 * Open repositories, kept across reads so each opens (key, config, index)
 * once. Their indexes together stay under a byte budget
 * (`KARMAX_RESTIC_NATIVE_INDEX_MB`, default 256): past it, the repositories
 * used longest ago are closed (they open again on their next read).
 */
export class RepositoryPool {
  private open = new Map<string, Promise<NativeRepository>>();
  constructor(private readonly budget = () => Number(process.env.KARMAX_RESTIC_NATIVE_INDEX_MB || 256) * 1024 * 1024) {}

  /** The repository `name`, opened by `open` the first time. */
  async get(name: string, open: () => Promise<NativeRepository>): Promise<NativeRepository> {
    let pending = this.open.get(name);
    if (pending) { this.open.delete(name); this.open.set(name, pending); }
    else {
      pending = open();
      this.open.set(name, pending);
      pending.catch(() => { if (this.open.get(name) === pending) this.open.delete(name); });
    }
    const repository = await pending;
    await this.trim(name);
    return repository;
  }

  /** Forget a repository (deleted, or its key changed). */
  evict(name: string): void { this.open.delete(name); }

  /** Index bytes of every open repository. */
  async bytes(): Promise<number> {
    let total = 0;
    for (const pending of this.open.values()) total += await pending.then((repository) => repository.indexBytes(), () => 0);
    return total;
  }

  get size(): number { return this.open.size; }

  private async trim(keep: string): Promise<void> {
    let total = await this.bytes();
    const budget = this.budget();
    for (const [name, pending] of this.open) {
      if (total <= budget) break;
      if (name === keep) continue;
      total -= await pending.then((repository) => repository.indexBytes(), () => 0);
      this.open.delete(name);
    }
  }
}
