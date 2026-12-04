// Sealing a sign-in to one task's computer (wiki features/browser-extension
// § Sign-in handover): the person's browser encrypts it to a public key that
// the task's computer generated and keeps (its private half never leaves that
// computer), so tavya's servers carry and store only ciphertext.
//
// ECIES on WebCrypto, available alike in the extension's service worker, in
// Node (the task's computer) and in tests: an ephemeral ECDH P-256 key agrees
// a secret with the recipient's key; HKDF-SHA-256 turns it into an AES-256-GCM
// key, bound to both public keys and to the context (task, site, key id),
// which is also the cipher's additional data. So an envelope opens only on that
// task's computer, for that site, and any change to it (or a swap between
// tasks or sites) fails authentication. The JSON is deflated first, so a
// session at the vault's size limit still fits in one item once encrypted.
// No dependencies: the extension has no build step.

export const SEAL_VERSION = 1;
export const SEAL_ALG = 'ECDH-P256+HKDF-SHA256+A256GCM';
const EC = { name: 'ECDH', namedCurve: 'P-256' };

const b64url = (bytes) => {
  let s = '';
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i += 32768) s += String.fromCharCode.apply(null, view.subarray(i, i + 32768));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64url = (text) => Uint8Array.from(atob(String(text).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const utf8 = (text) => new TextEncoder().encode(text);
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };

async function through(stream, bytes) {
  const piped = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(piped).arrayBuffer());
}

/** A public key's raw point, from its JWK (only P-256 public keys pass). */
async function rawPoint(publicJwk) {
  if (!publicJwk || publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256' || typeof publicJwk.x !== 'string' || typeof publicJwk.y !== 'string' || publicJwk.d !== undefined)
    throw new Error('not a P-256 public key');
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: publicJwk.x, y: publicJwk.y, ext: true }, EC, true, []);
  return new Uint8Array(await crypto.subtle.exportKey('raw', key));
}

/** The key's id: its point's SHA-256, shortened (128 bits). */
export async function keyId(publicJwk) {
  return b64url((await crypto.subtle.digest('SHA-256', await rawPoint(publicJwk))).slice(0, 16));
}

/** A new recipient key pair for a task's computer. */
export async function newRecipientKey() {
  const pair = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const publicJwk = { kty, crv, x, y };
  return { privateJwk, publicJwk, kid: await keyId(publicJwk) };
}

/** What the envelope is for, as bytes: bound into the key and authenticated with the ciphertext. */
export function sealContext({ taskId, site, kid }) {
  if (!taskId || !site || !kid) throw new Error('a sealed sign-in names its task, site and key');
  return utf8(JSON.stringify(['tavya-handover/v1', String(taskId), String(site), String(kid)]));
}

async function aesKey(shared, salt, info, usage) {
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info }, material, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

/** Encrypt `value` (JSON) to `publicJwk` for `context` ({taskId, site, kid}). */
export async function seal(publicJwk, value, context) {
  const recipient = await rawPoint(publicJwk);
  const kid = await keyId(publicJwk);
  if (context.kid !== kid) throw new Error('the key does not match its id');
  const info = sealContext(context);
  const recipientKey = await crypto.subtle.importKey('raw', recipient, EC, false, []);
  const ephemeral = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: recipientKey }, ephemeral.privateKey, 256));
  const key = await aesKey(shared, concat(epk, recipient), info, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const packed = await through(new CompressionStream('deflate'), utf8(JSON.stringify(value)));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: info }, key, packed));
  return { v: SEAL_VERSION, alg: SEAL_ALG, kid, epk: b64url(epk), iv: b64url(iv), ct: b64url(ct) };
}

/** Is this an envelope's shape (not whether it opens)? */
export function isEnvelope(value) {
  return !!value && typeof value === 'object' && value.v === SEAL_VERSION && value.alg === SEAL_ALG
    && ['kid', 'epk', 'iv', 'ct'].every((k) => typeof value[k] === 'string' && /^[A-Za-z0-9_-]+$/.test(value[k]));
}

/** Decrypt an envelope with the recipient's private JWK, for `context`; throws on any mismatch. */
export async function open(privateJwk, envelope, context) {
  if (!isEnvelope(envelope)) throw new Error('not a sealed sign-in');
  if (envelope.kid !== context.kid) throw new Error('sealed to another key');
  const info = sealContext(context);
  const recipient = await rawPoint({ kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y });
  const privateKey = await crypto.subtle.importKey('jwk', privateJwk, EC, false, ['deriveBits']);
  const epk = unb64url(envelope.epk);
  const ephemeral = await crypto.subtle.importKey('raw', epk, EC, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ephemeral }, privateKey, 256));
  const key = await aesKey(shared, concat(epk, recipient), info, 'decrypt');
  let packed;
  try { packed = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64url(envelope.iv), additionalData: info }, key, unb64url(envelope.ct))); }
  catch { throw new Error('the sealed sign-in does not open here (another task, site or key, or it was changed)'); }
  return JSON.parse(new TextDecoder().decode(await through(new DecompressionStream('deflate'), packed)));
}
