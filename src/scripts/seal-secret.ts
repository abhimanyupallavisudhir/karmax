import fs from 'node:fs';
import { hydrateEnvFile, loadSecretFiles } from '../config/deployment.js';
import { installationName, kmsCredentials, parseSealed, sealSecret, unsealSecret } from '../config/sealed-secrets.js';

// Seal a deployment secret with AWS KMS, or check that a sealed one opens
// (OB-2, wiki features/vault-encryption § KMS). The KMS access key is
// KARMAX_KMS_CREDENTIALS (or KARMAX_KMS_CREDENTIALS_FILE), as the app reads it.
//
//   npm run seal-secret -- seal --key ARN NAME < SECRET_FILE > SEALED_FILE
//       [--installation HOST] (default: KARMAX_PUBLIC_URL's host); needs kms:Encrypt
//   npm run seal-secret -- check NAME FILE
//       exits 0 when FILE is NAME sealed and this machine can open it (kms:Decrypt);
//       prints nothing secret
//   npm run seal-secret -- same NAME FILE OTHER_FILE
//       exits 0 when FILE and OTHER_FILE hold the same secret, either sealed or plain
//
// The secret travels on stdin and stdout, never in arguments.
hydrateEnvFile(process.env, (filename) => fs.readFileSync(filename, 'utf8'));
await loadSecretFiles(process.env, (filename) => fs.readFileSync(filename, 'utf8'), []);
const usage = 'usage: npm run seal-secret -- seal --key ARN [--installation HOST] NAME | check NAME FILE | same NAME FILE OTHER_FILE';
const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const [, value] = args.splice(at, 2);
  if (!value) throw new Error(usage);
  return value;
};
const NAME = /^[A-Z][A-Z0-9_]{2,80}$/;
const credentials = kmsCredentials();
const open = async (name: string, file: string) => {
  const text = fs.readFileSync(file, 'utf8').trimEnd();
  const sealed = parseSealed(text);
  return sealed ? unsealSecret(name, sealed, { credentials }) : text;
};
try {
  const keyId = option('--key');
  const installation = option('--installation') ?? installationName();
  const [command, name, file, other] = args;
  if (!command || !name || !NAME.test(name)) throw new Error(usage);
  if (command === 'seal') {
    if (!keyId) throw new Error(usage);
    const region = /^arn:aws[\w-]*:kms:([a-z0-9-]+):/.exec(keyId)?.[1];
    if (!region) throw new Error('--key must be a KMS key ARN (arn:aws:kms:<region>:<account>:key/<id>, or an alias ARN)');
    const secret = fs.readFileSync(0, 'utf8').trimEnd();
    if (parseSealed(secret)) throw new Error(`${name} is already sealed`);
    process.stdout.write(`${await sealSecret(name, secret, { keyId, region, installation }, { credentials })}\n`);
  } else if (command === 'check') {
    if (!file) throw new Error(usage);
    const sealed = parseSealed(fs.readFileSync(file, 'utf8'));
    if (!sealed) throw new Error(`${file} is not sealed`);
    await unsealSecret(name, sealed, { credentials });
    console.log(`${name} opens with ${sealed.keyId} (installation ${sealed.context['karmax-installation']})`);
  } else if (command === 'same') {
    if (!file || !other) throw new Error(usage);
    if (await open(name, file) !== await open(name, other)) throw new Error(`${file} and ${other} hold different secrets`);
    console.log(`${file} and ${other} hold the same ${name}`);
  } else throw new Error(usage);
} catch (error) {
  console.error(`seal-secret: ${(error as Error).message}`);
  process.exit(1);
}
