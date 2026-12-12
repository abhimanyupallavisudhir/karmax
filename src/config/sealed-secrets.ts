import { awsCredentials, signAws, type AwsCredentials } from '../util/aws-sigv4.js';

/**
 * Deployment secrets sealed by a cloud KMS (OB-2, wiki
 * planned/operator-blind-secrets and features/vault-encryption § KMS).
 *
 * A secret file (`KARMAX_VAULT_KEY_FILE`, `KARMAX_AUTH_SECRET_FILE`, …) may
 * hold, instead of the secret, a *sealed* copy: the secret encrypted by an AWS
 * KMS key, bound to the secret's name and the installation. The process asks
 * KMS to decrypt it once, at start, before any subsystem reads its
 * environment. The host's disk, its snapshots and its backups then hold only
 * ciphertext. What decrypts it is an IAM access key (`KARMAX_KMS_CREDENTIALS`)
 * whose policy lets it decrypt only from the production host's address, so a
 * copy of the disk opens nothing elsewhere; and AWS logs every decrypt
 * (CloudTrail) where the host cannot erase it.
 *
 * This is HashiCorp Vault's "auto-unseal" pattern: the key-encryption key
 * itself never changes, so no stored entry is re-encrypted and every vault
 * command keeps working; the key just stops lying on the disk in the clear.
 */

export const SEALED_FORMAT = 'karmax-sealed';

export interface SealedSecret {
  [SEALED_FORMAT]: 1;
  kms: 'aws';
  region: string;
  keyId: string;
  /** KMS encryption context: binds the ciphertext to what it is, so a sealed
   * secret cannot be swapped in for another, and IAM policy can name it. */
  context: Record<string, string>;
  ciphertext: string;
}

export interface KmsOptions {
  credentials?: AwsCredentials;
  fetch?: typeof fetch;
  /** For tests: a KMS-compatible endpoint instead of kms.<region>.amazonaws.com. */
  endpoint?: string;
  now?: () => Date;
}

/** The sealed secret a file or variable holds, or undefined for a plain one. */
export function parseSealed(text: string | undefined): SealedSecret | undefined {
  const trimmed = text?.trim();
  if (!trimmed?.startsWith('{') || !trimmed.includes(SEALED_FORMAT)) return undefined;
  let value: any;
  try { value = JSON.parse(trimmed); } catch { throw new Error('a sealed secret is not valid JSON'); }
  if (value?.[SEALED_FORMAT] !== 1) return undefined;
  if (value.kms !== 'aws' || typeof value.region !== 'string' || typeof value.keyId !== 'string'
    || typeof value.ciphertext !== 'string' || !value.context || typeof value.context !== 'object')
    throw new Error('a sealed secret needs kms "aws", region, keyId, context and ciphertext');
  return value as SealedSecret;
}

/** What a secret's ciphertext is bound to: its variable and the installation. */
export function sealContext(name: string, installation: string): Record<string, string> {
  return { 'karmax-secret': name, 'karmax-installation': installation };
}

/** The installation a sealed secret names: the public URL's host, else `local`. */
export function installationName(env: NodeJS.ProcessEnv = process.env): string {
  try { return new URL(env.KARMAX_PUBLIC_URL ?? '').hostname || 'local'; } catch { return 'local'; }
}

export class KmsError extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); this.name = 'KmsError'; }
}

/** The fields of a KMS answer this module reads (Encrypt, Decrypt, or an error). */
interface KmsAnswer { CiphertextBlob?: unknown; Plaintext?: unknown; KeyId?: unknown; __type?: unknown; message?: unknown }

async function kms(region: string, target: 'Encrypt' | 'Decrypt', body: Record<string, unknown>, options: KmsOptions): Promise<KmsAnswer> {
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new KmsError(`not an AWS region: ${JSON.stringify(region)}`, false);
  if (!options.credentials) throw new KmsError('KMS needs credentials: set KARMAX_KMS_CREDENTIALS (or KARMAX_KMS_CREDENTIALS_FILE) to an access key ID and secret', false);
  const url = new URL(options.endpoint ?? `https://kms.${region}.amazonaws.com/`);
  const text = JSON.stringify(body);
  const headers = signAws({ method: 'POST', url, body: text,
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `TrentService.${target}` } },
  options.credentials, region, 'kms', options.now?.());
  let response: Response;
  try { response = await (options.fetch ?? fetch)(url, { method: 'POST', headers, body: text, signal: AbortSignal.timeout(15_000) }); }
  catch (error) { throw new KmsError(`AWS KMS could not be reached (${(error as Error).message})`, true); }
  const answer: KmsAnswer = await response.json().then((value: unknown) => value && typeof value === 'object' ? value as KmsAnswer : {}, () => ({}));
  if (!response.ok) {
    // Never echo a request: its body holds the plaintext (Encrypt) or ciphertext.
    const kind = String(answer.__type ?? '').split('#').pop() || `HTTP ${response.status}`;
    throw new KmsError(`AWS KMS refused ${target}: ${kind}${answer.message ? ` (${String(answer.message).slice(0, 300)})` : ''}`,
      response.status >= 500 || response.status === 429 || kind === 'ThrottlingException');
  }
  return answer;
}

/** Seal `value` (the secret `name` of `installation`) under a KMS key. Needs kms:Encrypt. */
export async function sealSecret(name: string, value: string, key: { keyId: string; region: string; installation: string },
  options: KmsOptions): Promise<string> {
  if (!value) throw new Error(`${name} is empty: nothing to seal`);
  const context = sealContext(name, key.installation);
  const answer = await kms(key.region, 'Encrypt', { KeyId: key.keyId, Plaintext: Buffer.from(value, 'utf8').toString('base64'),
    EncryptionContext: context }, options);
  if (typeof answer.CiphertextBlob !== 'string') throw new KmsError('AWS KMS returned no ciphertext', false);
  const sealed: SealedSecret = { [SEALED_FORMAT]: 1, kms: 'aws', region: key.region, keyId: String(answer.KeyId ?? key.keyId),
    context, ciphertext: answer.CiphertextBlob };
  return JSON.stringify(sealed);
}

/** Open a sealed secret. It must be sealed as `name`, so one cannot stand in for another. Needs kms:Decrypt. */
export async function unsealSecret(name: string, sealed: SealedSecret, options: KmsOptions): Promise<string> {
  if (sealed.context['karmax-secret'] !== name)
    throw new Error(`${name} holds a secret sealed as ${JSON.stringify(sealed.context['karmax-secret'])}`);
  const answer = await kms(sealed.region, 'Decrypt', { CiphertextBlob: sealed.ciphertext, KeyId: sealed.keyId,
    EncryptionContext: sealed.context }, options);
  if (typeof answer.Plaintext !== 'string') throw new KmsError('AWS KMS returned no plaintext', false);
  return Buffer.from(answer.Plaintext, 'base64').toString('utf8');
}

/** The KMS access key from `KARMAX_KMS_CREDENTIALS` (`ID:SECRET`, the console's CSV row, or JSON). */
export function kmsCredentials(env: NodeJS.ProcessEnv = process.env): AwsCredentials | undefined {
  const text = env.KARMAX_KMS_CREDENTIALS?.trim();
  return text ? awsCredentials(text) : undefined;
}

/**
 * Replace every sealed value among `names` in `env` with its plaintext, asking
 * KMS once per value (transient failures are retried for about half a minute).
 * A process must call this before reading those variables; a sealed value it
 * misses would read as a wrong key, which the vault's canary refuses.
 * Returns the names it unsealed.
 */
export async function unsealSecrets(env: NodeJS.ProcessEnv, names: readonly string[], options: KmsOptions = {}): Promise<string[]> {
  const unsealed: string[] = [];
  const credentials = options.credentials ?? kmsCredentials(env);
  for (const name of names) {
    const sealed = parseSealed(env[name]);
    if (!sealed) continue;
    for (let attempt = 1; ; attempt++) {
      try {
        env[name] = await unsealSecret(name, sealed, { ...options, credentials });
        break;
      } catch (error) {
        if (!(error instanceof KmsError && error.retryable) || attempt >= 5)
          throw new Error(`could not unseal ${name}: ${(error as Error).message}`);
        await new Promise((resolve) => setTimeout(resolve, Math.min(8_000, 500 * 2 ** attempt)));
      }
    }
    unsealed.push(name);
  }
  return unsealed;
}
