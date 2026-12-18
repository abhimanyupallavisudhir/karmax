/**
 * The installed relay service's own sign-ins (wiki planned/cli-multi-account
 * § Relay): one per account it serves, in its own directory (a file only its
 * owner reads, never the keychain, which is locked while nobody is logged in),
 * each revocable on its own. They are minted without a browser by OAuth token
 * exchange (RFC 8693) from the person's CLI sign-in of that account, and they
 * follow the person: `tavya login` adds the account to an installed service,
 * `tavya logout` takes it away. A running service picks either up by itself.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { CLI_CLIENT_ID, tokenCredential } from './api.js';
import { configDir, Credentials, type AccountUser, type StoredCredential } from './config.js';
import { CLI_USER_AGENT } from '../domain/cli-version.js';
import { VERSION } from './version.js';
import { CliError, EXIT } from './util.js';

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

/** The service's directory, beside the person's own sign-ins. */
export const serviceConfigDir = (base = configDir()) => path.join(base, 'relay-service');

interface ServiceSettings {
  /** Serve every account the person signs in to here (the default), or only `accounts`. */
  follow: boolean;
  accounts?: string[];
}

const settingsFile = (dir: string) => path.join(dir, 'service.json');

export function serviceSettings(dir = serviceConfigDir()): ServiceSettings | undefined {
  try { return JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8')) as ServiceSettings; } catch { return undefined; }
}

export function writeServiceSettings(settings: ServiceSettings, dir = serviceConfigDir()): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(settingsFile(dir), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

/** The service's sign-ins (its own store: never the keychain). */
export function serviceCredentials(dir = serviceConfigDir()): Credentials {
  return new Credentials(dir, { keychain: false });
}

/** Whether this server can mint a service sign-in without a browser (an older tavya cannot). */
export async function exchangeSupported(server: string): Promise<boolean> {
  try {
    const response = await fetch(new URL('/.well-known/oauth-authorization-server', server), { signal: AbortSignal.timeout(10_000),
      headers: { accept: 'application/json', 'user-agent': `${CLI_USER_AGENT}/${VERSION}` } });
    if (!response.ok) return false;
    const body = await response.json() as { grant_types_supported?: string[] };
    return Boolean(body.grant_types_supported?.includes(TOKEN_EXCHANGE_GRANT));
  } catch { return false; }
}

/** A new sign-in for the relay service on this computer, from the account's own CLI access token. */
export async function exchangeForService(server: string, accessToken: string, host = os.hostname()): Promise<StoredCredential> {
  let response: Response;
  try {
    response = await fetch(new URL('/oauth/token', server), { method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': `${CLI_USER_AGENT}/${VERSION}` },
      body: new URLSearchParams({ grant_type: TOKEN_EXCHANGE_GRANT, client_id: CLI_CLIENT_ID, subject_token: accessToken,
        subject_token_type: ACCESS_TOKEN_TYPE, host: host.slice(0, 60) }) });
  } catch (error) {
    throw new CliError(`cannot reach ${server}: ${(error as Error & { cause?: Error }).cause?.message ?? (error as Error).message}`);
  }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (response.ok && typeof body.access_token === 'string') return tokenCredential(body, CLI_CLIENT_ID);
  if (body.error === 'unsupported_grant_type')
    throw new CliError(`${server} cannot give the relay service a sign-in of its own yet (it needs a newer tavya)`, EXIT.failed);
  throw new CliError(`could not sign the relay service in: ${String(body.error_description ?? body.error ?? response.status)}`, EXIT.auth);
}

/** End a sign-in on the server (both its tokens); quietly, whatever the answer. */
export async function revokeCredential(server: string, credential: StoredCredential): Promise<void> {
  for (const token of [credential.refreshToken, credential.accessToken].filter(Boolean) as string[])
    await fetch(new URL('/oauth/revoke', server), { method: 'POST', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, client_id: credential.clientId ?? CLI_CLIENT_ID }) }).catch(() => undefined);
}

/** Whether a relay service is installed here (it has settings, or sign-ins from before settings existed). */
export function serviceInstalled(dir = serviceConfigDir()): boolean {
  return fs.existsSync(settingsFile(dir)) || fs.existsSync(path.join(dir, 'accounts.json')) || fs.existsSync(path.join(dir, 'hosts.json'));
}

/**
 * The person signed in to an account here: an installed service that follows
 * them serves it too (a sign-in of its own). Returns what to tell them, if anything.
 */
export async function followLogin(server: string, user: AccountUser, accessToken: string, dir = serviceConfigDir()): Promise<string | undefined> {
  const settings = serviceSettings(dir);
  if (!settings?.follow) return undefined;
  const store = serviceCredentials(dir);
  if (store.get(server, user.id)) return undefined;
  try {
    const credential = await exchangeForService(server, accessToken);
    await store.save(server, user, credential);
    return 'The relay service on this computer serves it too.';
  } catch (error) {
    return `The relay service could not add it (${(error as Error).message}); \`tavya relay --install\` tries again.`;
  }
}

/** The person signed out of an account here: the service stops serving it, and its sign-in is revoked. */
export async function followLogout(server: string, id: string, dir = serviceConfigDir()): Promise<boolean> {
  if (!serviceInstalled(dir)) return false;
  const store = serviceCredentials(dir);
  const credential = store.get(server, id);
  if (!store.account(server, id)) return false;
  if (credential) await revokeCredential(server, credential);
  await store.remove(server, id);
  return true;
}
