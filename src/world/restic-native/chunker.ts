/**
 * restic's content-defined chunker (github.com/restic/chunker, the version
 * restic 0.19 uses), in TypeScript: a Rabin fingerprint over a 64-byte window,
 * modulo the repository's own polynomial (its config's `chunker_polynomial`),
 * cutting where the fingerprint's low 20 bits are zero, between 512 KiB and
 * 8 MiB. The same bytes chunked with the same polynomial cut where restic
 * cuts, so a file Files writes and the same file a world saves are the same
 * blobs (wiki planned/files-drive D1).
 *
 * The fingerprint is a polynomial of degree < 53 over GF(2), held as two
 * 32-bit halves (`hi`, `lo`): shifting it left by a byte stays under 2^61.
 */

const WINDOW = 64;
export const MIN_CHUNK = 512 * 1024;
export const MAX_CHUNK = 8 * 1024 * 1024;
const SPLIT_MASK = (1 << 20) - 1;

/** A polynomial over GF(2) as a BigInt: only the tables use it. */
function degree(p: bigint): number { return p === 0n ? -1 : p.toString(2).length - 1; }
function mod(x: bigint, d: bigint): bigint {
  const dd = degree(d);
  for (let dx = degree(x); dx >= dd; dx = degree(x)) x ^= d << BigInt(dx - dd);
  return x;
}

interface Tables { outHi: Int32Array; outLo: Int32Array; modHi: Int32Array; modLo: Int32Array; shift: number }
const tablesByPolynomial = new Map<string, Tables>();

/** restic's tables for a polynomial (cached: a repository's never changes). */
function tablesOf(polynomial: string): Tables {
  const known = tablesByPolynomial.get(polynomial);
  if (known) return known;
  if (!/^[0-9a-f]{1,16}$/i.test(polynomial)) throw new Error('not a chunker polynomial');
  const pol = BigInt(`0x${polynomial}`);
  const k = degree(pol);
  // The fingerprint (< 2^k) shifted by a byte must fit 64 bits, and its top byte sit in the high half.
  if (k < 40 || k > 56) throw new Error(`a chunker polynomial of degree ${k} is not supported`);
  const outHi = new Int32Array(256), outLo = new Int32Array(256), modHi = new Int32Array(256), modLo = new Int32Array(256);
  const split = (value: bigint, hi: Int32Array, lo: Int32Array, at: number) => {
    hi[at] = Number(BigInt.asIntN(32, value >> 32n)); lo[at] = Number(BigInt.asIntN(32, value));
  };
  for (let b = 0; b < 256; b++) {
    // out[b] = Hash(b ‖ 0 … 0), the window's length: sliding b out of the window is adding this.
    let h = mod(BigInt(b), pol);
    for (let i = 0; i < WINDOW - 1; i++) h = mod(h << 8n, pol);
    split(h, outHi, outLo, b);
    // mod[b] = (b·x^k mod pol) | b·x^k: one XOR reduces and clears the top byte.
    split(mod(BigInt(b) << BigInt(k), pol) | (BigInt(b) << BigInt(k)), modHi, modLo, b);
  }
  const tables = { outHi, outLo, modHi, modLo, shift: k - 8 - 32 };
  tablesByPolynomial.set(polynomial, tables);
  return tables;
}

/**
 * Cut a stream of bytes into chunks as restic does. Feed it pieces of any size
 * (`push`), then `end`; each returns the chunks completed by then. Holds at
 * most one chunk (≤ 8 MiB) of bytes, so a file of any size streams through.
 */
export class Chunker {
  private readonly t: Tables;
  private window = new Uint8Array(WINDOW);
  private wpos = 0;
  private hi = 0;
  private lo = 0;
  /** Bytes of the chunk being cut: pieces received, not yet joined. */
  private pieces: Buffer[] = [];
  private count = 0;

  constructor(polynomial: string) {
    this.t = tablesOf(polynomial);
    this.reset();
  }

  private reset(): void {
    this.window.fill(0);
    this.wpos = 0;
    this.hi = 0; this.lo = 0;
    this.count = 0;
    // restic starts each chunk's fingerprint by sliding in a 1.
    this.slide(1);
  }

  private slide(b: number): void {
    const t = this.t;
    const out = this.window[this.wpos]!;
    this.window[this.wpos] = b;
    this.wpos = (this.wpos + 1) % WINDOW;
    let hi = (this.hi ^ t.outHi[out]!) >>> 0, lo = (this.lo ^ t.outLo[out]!) >>> 0;
    const index = (hi >>> t.shift) & 0xff;
    hi = ((hi << 8) | (lo >>> 24)) >>> 0;
    lo = ((lo << 8) | b) >>> 0;
    this.hi = (hi ^ t.modHi[index]!) >>> 0; this.lo = (lo ^ t.modLo[index]!) >>> 0;
  }

  /** The chunks `data` completes. */
  push(data: Uint8Array): Buffer[] {
    const chunks: Buffer[] = [];
    const t = this.t;
    const outHi = t.outHi, outLo = t.outLo, modHi = t.modHi, modLo = t.modLo, shift = t.shift;
    let at = 0;
    while (at < data.length) {
      // Until MIN_CHUNK - WINDOW bytes, restic does not look at them.
      const skip = MIN_CHUNK - WINDOW - this.count;
      if (skip > 0) {
        const take = Math.min(skip, data.length - at);
        this.keep(data, at, at + take);
        this.count += take;
        at += take;
        continue;
      }
      const win = this.window;
      let wpos = this.wpos, hi = this.hi, lo = this.lo, count = this.count;
      const start = at;
      let cut = -1;
      for (; at < data.length; at++) {
        const b = data[at]!;
        const out = win[wpos]!;
        win[wpos] = b;
        wpos = wpos === WINDOW - 1 ? 0 : wpos + 1;
        hi ^= outHi[out]!; lo ^= outLo[out]!;
        const index = (hi >>> shift) & 0xff;
        hi = (hi << 8) | (lo >>> 24);
        lo = (lo << 8) | b;
        hi ^= modHi[index]!; lo ^= modLo[index]!;
        count++;
        if (count >= MIN_CHUNK && ((lo & SPLIT_MASK) === 0 || count >= MAX_CHUNK)) { cut = at + 1; break; }
      }
      this.wpos = wpos; this.hi = hi; this.lo = lo;
      this.count = count;
      if (cut < 0) { this.keep(data, start, at); continue; }
      this.keep(data, start, cut);
      chunks.push(this.take());
      at = cut;
      this.reset();
    }
    return chunks;
  }

  /** The last chunk, if any bytes are left. */
  end(): Buffer[] {
    if (!this.count) return [];
    const last = this.take();
    this.reset();
    return [last];
  }

  /** The bytes after the last cut, given back uncut (the chunker starts
   * afresh). restic's chunker resets at every cut, so a stream resumed from
   * a cut — these bytes, then what follows them — cuts exactly where it
   * would have (a resumable upload's parts, wiki features/project-files). */
  rest(): Buffer {
    const rest = this.pieces.length === 1 ? this.pieces[0]! : Buffer.concat(this.pieces);
    this.pieces = [];
    this.reset();
    return rest;
  }

  private keep(data: Uint8Array, from: number, to: number): void {
    if (to <= from) return;
    // A copy: the caller may reuse its buffer.
    this.pieces.push(Buffer.from(data.subarray(from, to)));
  }

  private take(): Buffer {
    const chunk = this.pieces.length === 1 ? this.pieces[0]! : Buffer.concat(this.pieces);
    this.pieces = [];
    return chunk;
  }
}
