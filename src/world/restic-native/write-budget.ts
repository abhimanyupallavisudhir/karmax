/**
 * Bytes the native writer holds in this process, under one cap shared by
 * every writer (`KARMAX_RESTIC_NATIVE_WRITE_MB`, default 256; at least three
 * packs): the bytes of blobs being sealed (compressed and encrypted, in a
 * worker) until they are in a pack, and each closed pack from just before its
 * bytes are joined until it is stored. So ten large uploads at once hold the
 * cap, not ten times restic's five connections of 16 MiB packs; what each
 * writer holds outside it is its open packs (at most one of each blob type,
 * each under PACK_BYTES) — wiki planned/files-drive § Native writer memory.
 *
 * Granted first-fit: a waiter that fits now goes ahead of one that does not,
 * so a small edit's pack of a few kilobytes is not queued behind 16 MiB packs.
 * Only for a while (AGE_MS): a waiter that has waited that long is passed by
 * nothing of its kind or of a kind its grant frees — a closed pack by nothing,
 * a blob to seal by no other blob — so a steady stream of small edits cannot
 * keep a 16 MiB pack waiting for ever; it goes as soon as what is held before
 * it ends (each upload is bounded: writer.ts STALL_MS). A blob to seal never
 * holds back a closed pack: sealed blobs wait for their packs, and a pack is
 * what frees them.
 * Sealing may fill the cap only up to two packs short of it, so a closed pack
 * always finds room once the uploads in flight end: a writer that waits to
 * close holds sealed blobs that wait for that pack, and they could otherwise
 * fill the cap between them (a deadlock). Uploads end without needing room,
 * so every lease is released.
 */
// Used only inside methods, so the import cycle with writer.ts is harmless.
import { PACK_BYTES } from './writer.js';

const MiB = 1024 * 1024;

/** How long a waiter may be passed by others that fit before it. */
const AGE_MS = 2_000;

type Kind = 'seal' | 'pack';
interface Waiter { kind: Kind; weight: number; limit: () => number; since: number; grant: () => void }

export class WriteBudget {
  private used = 0;
  private waiting: Waiter[] = [];
  /** The most ever held at once (tests, benchmarks). */
  peak = 0;
  private readonly now: () => number;
  private readonly ageMs: number;
  constructor(private readonly capOf = () => Number(process.env.KARMAX_RESTIC_NATIVE_WRITE_MB || 256) * MiB,
    options: { now?: () => number; ageMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.ageMs = options.ageMs ?? AGE_MS;
  }

  /** The cap now (at least three packs). */
  cap(): number { return Math.max(3 * PACK_BYTES, this.capOf() || 0); }
  get held(): number { return this.used; }
  /** Waiters not yet granted (tests). */
  get queued(): number { return this.waiting.length; }

  /** `weight` bytes of a blob to seal, within the cap less two packs; resolves to its release. */
  sealing(weight: number): Promise<() => void> { return this.take('seal', weight, () => this.cap() - 2 * PACK_BYTES); }

  /** A closed pack of `weight` bytes until it is stored; resolves to its release. */
  pack(weight: number): Promise<() => void> { return this.take('pack', weight, () => this.cap()); }

  private take(kind: Kind, asked: number, limit: () => number): Promise<() => void> {
    const weight = Math.max(0, Math.min(asked, limit()));
    return new Promise((resolve) => {
      this.waiting.push({ kind, weight, limit, since: this.now(), grant: () => resolve(this.hold(weight)) });
      this.drain();
    });
  }

  private hold(weight: number): () => void {
    this.used += weight;
    if (this.used > this.peak) this.peak = this.used;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used -= weight;
      this.drain();
    };
  }

  /** Grant every waiter that fits now, in turn, but none an aged waiter before it holds back. */
  private drain(): void {
    const now = this.now();
    const held = { seal: false, pack: false };
    for (let at = 0; at < this.waiting.length;) {
      const next = this.waiting[at]!;
      if (!held[next.kind] && this.used + next.weight <= next.limit()) {
        this.waiting.splice(at, 1);
        next.grant();
        continue;
      }
      // Waited long enough: nothing it would wait for may pass it (a pack holds back both kinds, a blob only blobs).
      if (now - next.since >= this.ageMs) { held.seal = true; if (next.kind === 'pack') held.pack = true; }
      at++;
    }
  }
}

/** The process's budget for native writes. */
export const writeBudget = new WriteBudget();
