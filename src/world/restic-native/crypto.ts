import crypto from 'node:crypto';
import { poly1305 } from '@noble/ciphers/_poly1305.js';

/**
 * restic's authenticated encryption (design doc, "Keys, Encryption and MAC"):
 * AES-256 in counter mode, then Poly1305-AES over the ciphertext. Every
 * encrypted file and blob is `IV (16) ‖ ciphertext ‖ MAC (16)`, the MAC keyed
 * by the master key's (k, r) and the IV as nonce: s = AES-128_k(IV), tag =
 * Poly1305_r(ciphertext) + s. Shared by the key files (restic-keys.ts), the
 * reader and (B1) the writer.
 */

export const IV_BYTES = 16;
export const MAC_BYTES = 16;
/** What encryption adds to a plaintext. */
export const CRYPTO_OVERHEAD = IV_BYTES + MAC_BYTES;

/** A repository's master key, or a key derived from a password: AES-256 plus Poly1305-AES (k, r). */
export interface CipherKey { encryption: Buffer; macK: Buffer; macR: Buffer }

/** The master key a key file holds, as restic stores it: `{"mac":{"k","r"},"encrypt"}`, base64. */
export function masterKeyOf(json: Buffer | string): CipherKey {
  const parsed = JSON.parse(typeof json === 'string' ? json : json.toString('utf8')) as { mac?: { k?: string; r?: string }; encrypt?: string };
  const encryption = Buffer.from(parsed.encrypt ?? '', 'base64');
  const macK = Buffer.from(parsed.mac?.k ?? '', 'base64');
  const macR = Buffer.from(parsed.mac?.r ?? '', 'base64');
  if (encryption.length !== 32 || macK.length !== 16 || macR.length !== 16) throw new Error('not a restic master key');
  return { encryption, macK, macR };
}

/** Poly1305-AES of `message` under nonce `iv`. */
export function mac(message: Uint8Array, iv: Uint8Array, k: Uint8Array, r: Uint8Array): Buffer {
  const aes = crypto.createCipheriv('aes-128-ecb', k, null);
  aes.setAutoPadding(false);
  const s = Buffer.concat([aes.update(iv), aes.final()]);
  return Buffer.from(poly1305(message, Buffer.concat([r, s])));
}

/** The plaintext of `IV ‖ ciphertext ‖ MAC`, or undefined when the MAC does
 * not match (a wrong key, or the bytes were changed). */
export function decrypt(key: CipherKey, data: Uint8Array): Buffer | undefined {
  if (data.length < CRYPTO_OVERHEAD) return undefined;
  const iv = data.subarray(0, IV_BYTES);
  const ciphertext = data.subarray(IV_BYTES, data.length - MAC_BYTES);
  const expected = mac(ciphertext, iv, key.macK, key.macR);
  if (!crypto.timingSafeEqual(expected, data.subarray(data.length - MAC_BYTES))) return undefined;
  const decipher = crypto.createDecipheriv('aes-256-ctr', key.encryption, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** `IV ‖ ciphertext ‖ MAC` of `plaintext`, with a random IV. */
export function encrypt(key: CipherKey, plaintext: Uint8Array, iv: Buffer = crypto.randomBytes(IV_BYTES)): Buffer {
  const cipher = crypto.createCipheriv('aes-256-ctr', key.encryption, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, ciphertext, mac(ciphertext, iv, key.macK, key.macR)]);
}

/** restic's ids: SHA-256, hex. */
export function sha256(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}
