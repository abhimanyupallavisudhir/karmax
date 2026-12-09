import crypto from 'node:crypto';

/** AWS request signing, shared by the EC2 driver (src/world/aws.ts) and the KMS
 * key source (src/config/sealed-secrets.ts). No SDK: one signer, no dependency. */

export interface AwsCredentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string }

/** An access key as it is pasted: `ID:SECRET`, the console's CSV download, or JSON. */
export function awsCredentials(apiKey: string): AwsCredentials {
  const text = apiKey.trim();
  if (text.startsWith('{')) {
    const value = JSON.parse(text) as Record<string, string>;
    const accessKeyId = value.accessKeyId ?? value.AccessKeyId ?? value.aws_access_key_id;
    const secretAccessKey = value.secretAccessKey ?? value.SecretAccessKey ?? value.aws_secret_access_key;
    if (accessKeyId && secretAccessKey) return { accessKeyId, secretAccessKey, ...(value.sessionToken ? { sessionToken: value.sessionToken } : {}) };
  }
  const fields = text.split(/[\s,:]+/).filter((field) => field && !/^(access|secret|key|id)$/i.test(field));
  const id = fields.find((field) => /^(AKIA|ASIA)[A-Z0-9]{12,}$/.test(field));
  const secret = id ? fields[fields.indexOf(id) + 1] : undefined;
  if (!id || !secret) throw new Error('an AWS key is an access key ID and its secret access key');
  return { accessKeyId: id, secretAccessKey: secret };
}

/** SigV4 headers for one request (docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv.html). */
export function signAws(request: { method: string; url: URL; headers: Record<string, string>; body: string },
  credentials: AwsCredentials, region: string, service: string, now = new Date()): Record<string, string> {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256(request.body);
  const headers: Record<string, string> = { ...request.headers, host: request.url.host, 'x-amz-date': amzDate,
    ...(credentials.sessionToken ? { 'x-amz-security-token': credentials.sessionToken } : {}) };
  const names = Object.keys(headers).map((name) => name.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  const canonical = [request.method, request.url.pathname || '/', request.url.search.slice(1),
    names.map((name) => `${name}:${String(lower[name]).trim()}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = [date, region, service, 'aws4_request'].reduce<Buffer>((secret, part) => hmac(secret, part), Buffer.from(`AWS4${credentials.secretAccessKey}`));
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, `
    + `SignedHeaders=${names.join(';')}, Signature=${hmac(key, toSign).toString('hex')}` };
}

function sha256(value: string | Buffer): string { return crypto.createHash('sha256').update(value).digest('hex'); }
function hmac(key: Buffer, value: string): Buffer { return crypto.createHmac('sha256', key).update(value).digest(); }
