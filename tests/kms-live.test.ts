// OB-2 against the real AWS KMS (wiki features/vault-encryption § KMS).
// Runs only with KARMAX_RUN_LIVE=1 and:
//   KARMAX_LIVE_KMS_KEY_ARN      the KMS key (arn:aws:kms:<region>:<account>:key/<id>)
//   KARMAX_LIVE_KMS_CREDENTIALS  an access key ID:SECRET allowed kms:Encrypt and kms:Decrypt on it
// It encrypts and decrypts a random value; nothing is stored.
import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { awsCredentials } from '../src/util/aws-sigv4.js';
import { parseSealed, sealSecret, unsealSecret, unsealSecrets } from '../src/config/sealed-secrets.js';

const keyId = process.env.KARMAX_LIVE_KMS_KEY_ARN;
const credentialsText = process.env.KARMAX_LIVE_KMS_CREDENTIALS;
const live = process.env.KARMAX_RUN_LIVE === '1' && !!keyId && !!credentialsText;

describe.skipIf(!live)('AWS KMS sealing (live)', () => {
  it('seals and opens a secret, bound to its name', async () => {
    const credentials = awsCredentials(credentialsText!);
    const region = /^arn:aws[\w-]*:kms:([a-z0-9-]+):/.exec(keyId!)![1]!;
    const value = crypto.randomBytes(48).toString('hex');
    const sealed = await sealSecret('KARMAX_VAULT_KEY', value, { keyId: keyId!, region, installation: 'live-test' }, { credentials });
    expect(sealed).not.toContain(value);
    const parsed = parseSealed(sealed)!;
    expect(await unsealSecret('KARMAX_VAULT_KEY', parsed, { credentials })).toBe(value);
    // The encryption context is part of the ciphertext: changing it is refused by KMS itself.
    const tampered = { ...parsed, context: { ...parsed.context, 'karmax-installation': 'elsewhere' } };
    await expect(unsealSecret('KARMAX_VAULT_KEY', tampered, { credentials })).rejects.toThrow(/InvalidCiphertextException|AccessDenied/);
    const env: NodeJS.ProcessEnv = { KARMAX_VAULT_KEY: sealed, KARMAX_KMS_CREDENTIALS: credentialsText };
    expect(await unsealSecrets(env, ['KARMAX_VAULT_KEY'])).toEqual(['KARMAX_VAULT_KEY']);
    expect(env.KARMAX_VAULT_KEY).toBe(value);
  }, 60_000);
});
