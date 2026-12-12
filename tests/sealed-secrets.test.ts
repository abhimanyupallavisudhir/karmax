// OB-2 (wiki planned/operator-blind-secrets, features/vault-encryption § KMS):
// deployment secrets may be stored sealed by AWS KMS and are opened once at
// start. A fake KMS stands in for AWS here; tests/kms-live.test.ts uses the real one.
import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSecretFiles } from '../src/config/deployment.js';
import { parseSealed, sealSecret, unsealSecrets } from '../src/config/sealed-secrets.js';
import { kekFromEnvironment } from '../src/autonomy/vault-keys.js';
import { Vault } from '../src/autonomy/vault.js';

const KEY_ID = 'arn:aws:kms:eu-central-1:111122223333:key/11111111-2222-3333-4444-555555555555';
const CREDENTIALS = { accessKeyId: 'AKIAEXAMPLEKMSUNSEAL', secretAccessKey: 'kms-test-secret-access-key' };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

/** A KMS that keeps its key to itself, checks the request is signed for kms in
 * the key's region, and decrypts only under the context it encrypted with. */
function fakeKms(options: { failures?: number[]; deny?: boolean } = {}) {
  const key = crypto.randomBytes(32);
  const calls: Array<{ target: string; body: any; authorization: string; url: string }> = [];
  const failures = [...(options.failures ?? [])];
  const fetch: typeof globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const body = JSON.parse(String(init.body));
    const target = headers['x-amz-target']!;
    calls.push({ target, body, authorization: headers.authorization ?? '', url: String(url) });
    const status = failures.shift();
    if (status) return new Response(JSON.stringify({ __type: 'KMSInternalException', message: 'try again' }), { status });
    if (options.deny) return new Response(JSON.stringify({ __type: 'com.amazonaws.kms#AccessDeniedException',
      message: 'User is not authorized to perform: kms:Decrypt because no identity-based policy allows it' }), { status: 400 });
    const aad = Buffer.from(JSON.stringify(Object.entries(body.EncryptionContext ?? {}).sort()));
    if (target === 'TrentService.Encrypt') {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv).setAAD(aad);
      const ct = Buffer.concat([cipher.update(Buffer.from(body.Plaintext, 'base64')), cipher.final()]);
      return Response.json({ KeyId: body.KeyId, CiphertextBlob: Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64') });
    }
    const blob = Buffer.from(body.CiphertextBlob, 'base64');
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12)).setAAD(aad);
      decipher.setAuthTag(blob.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
      return Response.json({ KeyId: body.KeyId, Plaintext: plain.toString('base64') });
    } catch {
      return new Response(JSON.stringify({ __type: 'InvalidCiphertextException' }), { status: 400 });
    }
  }) as unknown as typeof fetch;
  return { fetch, calls };
}

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-sealed-'));
  dirs.push(dir);
  return dir;
}
const key = { keyId: KEY_ID, region: 'eu-central-1', installation: 'tavya.io' };
const read = (filename: string) => fs.readFileSync(filename, 'utf8');

describe('KMS-sealed deployment secrets', () => {
  it('opens a sealed vault key at start; the disk holds only ciphertext', async () => {
    const kms = fakeKms();
    const dir = tmp();
    const vaultKey = crypto.randomBytes(48).toString('hex');
    const sealed = await sealSecret('KARMAX_VAULT_KEY', vaultKey, key, { credentials: CREDENTIALS, fetch: kms.fetch });
    expect(sealed).not.toContain(vaultKey);
    expect(parseSealed(sealed)).toMatchObject({ kms: 'aws', region: 'eu-central-1', keyId: KEY_ID,
      context: { 'karmax-secret': 'KARMAX_VAULT_KEY', 'karmax-installation': 'tavya.io' } });
    fs.writeFileSync(path.join(dir, 'vault_key'), `${sealed}\n`);
    fs.writeFileSync(path.join(dir, 'auth_secret'), 'plain-auth-secret-that-is-not-sealed-xxxxxxxx\n');
    fs.writeFileSync(path.join(dir, 'kms_credentials'), `${CREDENTIALS.accessKeyId}:${CREDENTIALS.secretAccessKey}\n`);

    const env: NodeJS.ProcessEnv = { KARMAX_VAULT_KEY_FILE: path.join(dir, 'vault_key'),
      KARMAX_AUTH_SECRET_FILE: path.join(dir, 'auth_secret'), KARMAX_KMS_CREDENTIALS_FILE: path.join(dir, 'kms_credentials') };
    await loadSecretFiles(env, read, undefined, { fetch: kms.fetch });
    expect(env.KARMAX_VAULT_KEY).toBe(vaultKey);
    expect(env.KARMAX_AUTH_SECRET).toBe('plain-auth-secret-that-is-not-sealed-xxxxxxxx');
    // One decrypt, signed for KMS in the key's region with the configured key, bound to the name.
    const decrypts = kms.calls.filter((call) => call.target === 'TrentService.Decrypt');
    expect(decrypts).toHaveLength(1);
    expect(decrypts[0]!.url).toBe('https://kms.eu-central-1.amazonaws.com/');
    expect(decrypts[0]!.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEKMSUNSEAL\/\d{8}\/eu-central-1\/kms\/aws4_request, /);
    expect(decrypts[0]!.body).toMatchObject({ KeyId: KEY_ID, EncryptionContext: { 'karmax-secret': 'KARMAX_VAULT_KEY' } });

    // The vault opens with it exactly as with the plain key: nothing re-encrypted.
    const vaultDir = path.join(dir, 'vault');
    const plain = new Vault(vaultDir, { kek: kekFromEnvironment(vaultDir, { env: { KARMAX_VAULT_KEY: vaultKey } }) });
    await plain.put('item:1:password', 'hunter2-hunter2', 'installation');
    const reopened = new Vault(vaultDir, { kek: kekFromEnvironment(vaultDir, { env }) });
    expect(await reopened.reveal('item:1:password')).toBe('hunter2-hunter2');
  });

  it('refuses a sealed value nobody opened, one sealed as another secret, and says why KMS refused', async () => {
    const kms = fakeKms();
    const dir = tmp();
    const sealedAuth = await sealSecret('KARMAX_AUTH_SECRET', 'the-auth-secret-value-0123456789abcdef', key, { credentials: CREDENTIALS, fetch: kms.fetch });
    const sealedVault = await sealSecret('KARMAX_VAULT_KEY', 'the-vault-key-value-0123456789abcdef', key, { credentials: CREDENTIALS, fetch: kms.fetch });

    // Read as a key without unsealing, it is refused rather than used as key material.
    expect(() => kekFromEnvironment(path.join(dir, 'vault'), { env: { KARMAX_VAULT_KEY: sealedVault } }))
      .toThrow(/sealed by KMS/);
    // A sealed secret cannot stand in for another.
    await expect(unsealSecrets({ KARMAX_VAULT_KEY: sealedAuth }, ['KARMAX_VAULT_KEY'], { credentials: CREDENTIALS, fetch: kms.fetch }))
      .rejects.toThrow(/KARMAX_VAULT_KEY holds a secret sealed as "KARMAX_AUTH_SECRET"/);
    // Without the access key.
    await expect(unsealSecrets({ KARMAX_VAULT_KEY: sealedVault }, ['KARMAX_VAULT_KEY'], { fetch: kms.fetch }))
      .rejects.toThrow(/KARMAX_KMS_CREDENTIALS/);
    // From a machine the key's policy does not admit (a copy of the disk elsewhere).
    const denied = fakeKms({ deny: true });
    const refused = unsealSecrets({ KARMAX_VAULT_KEY: sealedVault }, ['KARMAX_VAULT_KEY'], { credentials: CREDENTIALS, fetch: denied.fetch });
    await expect(refused).rejects.toThrow(/could not unseal KARMAX_VAULT_KEY: AWS KMS refused Decrypt: AccessDeniedException/);
    await expect(refused).rejects.not.toThrow(new RegExp(parseSealed(sealedVault)!.ciphertext.slice(0, 20).replace(/[+/]/g, '.')));
    expect(denied.calls).toHaveLength(1); // a refusal is not retried
  });

  it('retries KMS while it is briefly unavailable', async () => {
    const kms = fakeKms();
    const sealed = await sealSecret('KARMAX_AUTH_SECRET', 'the-auth-secret-value-0123456789abcdef', key, { credentials: CREDENTIALS, fetch: kms.fetch });
    // The same KMS, unavailable once.
    const once = [503];
    const fetchOnce = (async (url: URL | string, init: RequestInit) => {
      const status = once.shift();
      if (status) return new Response(JSON.stringify({ __type: 'KMSInternalException' }), { status });
      return kms.fetch(url as any, init);
    }) as unknown as typeof fetch;
    const env: NodeJS.ProcessEnv = { KARMAX_AUTH_SECRET: sealed };
    expect(await unsealSecrets(env, ['KARMAX_AUTH_SECRET'], { credentials: CREDENTIALS, fetch: fetchOnce })).toEqual(['KARMAX_AUTH_SECRET']);
    expect(env.KARMAX_AUTH_SECRET).toBe('the-auth-secret-value-0123456789abcdef');
  });

  it('leaves plain secrets alone without asking KMS', async () => {
    const kms = fakeKms();
    const env: NodeJS.ProcessEnv = { KARMAX_VAULT_KEY: 'a-plain-vault-key-0123456789abcdef0123' };
    expect(await unsealSecrets(env, ['KARMAX_VAULT_KEY', 'KARMAX_AUTH_SECRET'], { fetch: kms.fetch })).toEqual([]);
    expect(env.KARMAX_VAULT_KEY).toBe('a-plain-vault-key-0123456789abcdef0123');
    expect(kms.calls).toHaveLength(0);
  });
});
