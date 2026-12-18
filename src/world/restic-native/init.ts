import crypto from 'node:crypto';
import { fastKeyFile } from '../restic-keys.js';
import { encrypt, masterKeyOf } from './crypto.js';
import type { RepositoryConfig } from './repository.js';

/**
 * A new restic repository's files, made as `restic init` makes them (restic
 * 0.19, design doc "Repository Format", "Keys, Encryption and MAC"): a random
 * master key (Poly1305's r masked as restic masks it), held by one key file
 * opened with the password, and the config — format version 2, a random id and
 * a random irreducible chunker polynomial of degree 53 — encrypted with the
 * master key and never compressed (restic reads the version from it).
 *
 * The one key is a fast key (restic-keys.ts says why it protects the master key
 * as well as restic's calibrated scrypt for a random password). Made here, a new
 * resource's repository costs no restic process and no 0.5 s scrypt, twice
 * (task #1579: 5.3 s of a new project's first save on tavya.io).
 */
export async function newRepositoryFiles(password: string, options: { version?: 1 | 2; now?: Date } = {})
  : Promise<{ key: { name: string; body: Buffer }; config: Buffer; configJson: RepositoryConfig }> {
  const r = crypto.randomBytes(16);
  for (let i = 0; i < 16; i++) r[i]! &= POLY1305_KEY_MASK[i]!;
  const master = Buffer.from(JSON.stringify({ mac: { k: crypto.randomBytes(16).toString('base64'), r: r.toString('base64') },
    encrypt: crypto.randomBytes(32).toString('base64') }));
  const configJson: RepositoryConfig = { version: options.version ?? 2, id: crypto.randomBytes(32).toString('hex'),
    chunker_polynomial: randomPolynomial().toString(16) };
  const key = await fastKeyFile(master, password, options.now);
  return { key, config: encrypt(masterKeyOf(master), Buffer.from(JSON.stringify(configJson))), configJson };
}

/** restic's mask for Poly1305's r (crypto.go `poly1305KeyMask`). */
const POLY1305_KEY_MASK = [0xff, 0xff, 0xff, 0x0f, 0xfc, 0xff, 0xff, 0x0f, 0xfc, 0xff, 0xff, 0x0f, 0xfc, 0xff, 0xff, 0x0f];

/** restic/chunker's RandomPolynomial: 64 random bits, kept to bits 0–53 with
 * bits 53 and 0 set, until one is irreducible (about one in 53 is). */
export function randomPolynomial(random: () => Buffer = () => crypto.randomBytes(8)): bigint {
  for (let tries = 0; tries < 1_000_000; tries++) {
    let f = random().readBigUInt64LE(0);
    f &= (1n << 54n) - 1n;
    f |= (1n << 53n) | 1n;
    if (irreducible(f)) return f;
  }
  throw new Error('no irreducible polynomial found');
}

/** Ben-Or's test, as restic/chunker's Pol.Irreducible: gcd(x, x^(2^i) − x mod x) = 1 for i ≤ deg/2. */
export function irreducible(x: bigint): boolean {
  const half = Math.floor(degree(x) / 2);
  for (let i = 1; i <= half; i++) if (gcd(x, qp(i, x)) !== 1n) return false;
  return true;
}

function degree(p: bigint): number { return p === 0n ? -1 : p.toString(2).length - 1; }

function mod(x: bigint, d: bigint): bigint {
  const dd = degree(d);
  for (let dx = degree(x); dx >= dd; dx = degree(x)) x ^= d << BigInt(dx - dd);
  return x;
}

function mulMod(a: bigint, b: bigint, m: bigint): bigint {
  let product = 0n;
  for (let shift = 0n; b >> shift; shift++) if ((b >> shift) & 1n) product ^= a << shift;
  return mod(product, m);
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, mod(a, b)];
  return a;
}

/** (x^(2^p) − x) mod g, as restic/chunker's qp. */
function qp(p: number, g: bigint): bigint {
  let res = 2n;
  for (let i = 1; i < 2 ** p; i *= 2) res = mulMod(res, res, g);
  return mod(res ^ 2n, g);
}
