import process from 'node:process';
import { Credentials, DEFAULT_SERVER, normalizeServer, type StoredCredential } from './config.js';
import { CliError, EXIT } from './util.js';
import { CLI_USER_AGENT } from '../domain/cli-version.js';
import { updateCommand } from './update.js';
import { VERSION } from './version.js';

export const CLI_CLIENT_ID = 'tavya-cli';
/** Lets a server refuse a CLI older than it speaks to (426) instead of misreading it. */
const USER_AGENT = `${CLI_USER_AGENT}/${VERSION}`;

/** The server ended this sign-in (its renewal was refused): `reason` in the server's words. */
export class SignedOutError extends CliError {
  constructor(message: string, readonly reason: string) { super(message, EXIT.auth); }
}

export class HttpError extends CliError {
  constructor(readonly status: number, message: string, readonly body: Record<string, unknown> = {}) {
    super(message, status === 401 ? EXIT.auth : status === 409 ? EXIT.conflict : status === 404 ? EXIT.notFound : EXIT.failed);
  }
}

/** Which server, and the token for it: flags, then the environment (inside a
 * task world `KARMAX_GATEWAY_URL` and `KARMAX_TOKEN` are already set), then
 * the stored sign-in. */
export function resolveServer(flag?: string, credentials = new Credentials()): string {
  const value = flag ?? process.env.TAVYA_URL ?? process.env.KARMAX_GATEWAY_URL ?? credentials.defaultServer() ?? DEFAULT_SERVER;
  return normalizeServer(value);
}

export class Api {
  private credential: StoredCredential | undefined;
  private readonly fromEnvironment: boolean;
  private renewing: Promise<void> | undefined;

  constructor(readonly server: string, private credentials = new Credentials(), token = process.env.TAVYA_TOKEN ?? process.env.KARMAX_TOKEN) {
    this.fromEnvironment = Boolean(token);
    this.credential = token ? { accessToken: token } : credentials.get(server);
  }

  get signedIn(): boolean { return Boolean(this.credential); }

  /** The bearer for a request, renewed first when it is about to expire. */
  async token(): Promise<string> {
    const credential = this.credential;
    if (!credential) throw new CliError(`not signed in to ${this.server}; run \`tavya login\``, EXIT.auth);
    if (expiring(credential)) await this.renew(credential);
    return this.credential!.accessToken;
  }

  /**
   * A fresh access token now, whatever the clock says: the server refused the
   * current one (a long-lived connection's sign-in re-check, say). A token that
   * cannot be renewed (a personal token, one from the environment) is returned as it is.
   */
  async renewToken(): Promise<string> {
    const credential = this.credential;
    if (!credential) throw new CliError(`not signed in to ${this.server}; run \`tavya login\``, EXIT.auth);
    if (credential.refreshToken) await this.renew(credential);
    return this.credential!.accessToken;
  }

  /**
   * Replace `stale` with a fresh access token. Each refresh token works once
   * and the server revokes the sign-in when one is presented twice, so a
   * process renews at most once at a time, and processes take turns: whoever
   * comes second picks up the token the first one saved.
   */
  private renew(stale: StoredCredential): Promise<void> {
    if (this.credential !== stale) return Promise.resolve();
    this.renewing ??= this.credentials.exclusive(this.server, async () => {
      const saved = this.credentials.get(this.server);
      if (saved?.refreshToken && saved.refreshToken !== stale.refreshToken) {
        this.credential = saved;
        if (!expiring(saved)) return;
      }
      await this.refresh(this.credential!);
    }).finally(() => { this.renewing = undefined; });
    return this.renewing;
  }

  private async refresh(credential: StoredCredential): Promise<void> {
    if (!credential.refreshToken) throw new CliError(`your sign-in to ${this.server} expired; run \`tavya login\``, EXIT.auth);
    const clientId = credential.clientId ?? CLI_CLIENT_ID;
    let response: Response;
    try {
      response = await fetch(new URL('/oauth/token', this.server), { method: 'POST', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': USER_AGENT },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credential.refreshToken, client_id: clientId }) });
    } catch (error) {
      throw new CliError(`cannot reach ${this.server} to renew your sign-in: ${(error as Error & { cause?: Error }).cause?.message ?? (error as Error).message}`);
    }
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (response.ok && typeof body.access_token === 'string') {
      this.credential = tokenCredential(body, clientId);
      if (!this.fromEnvironment) this.credentials.save(this.server, this.credential);
      return;
    }
    // Only the server saying no ends the sign-in; an outage or a rate limit keeps it for the next try.
    if (response.status !== 400 && response.status !== 401)
      throw new CliError(`could not renew your sign-in to ${this.server}: ${statusWords(response.status, response.headers)}`);
    if (!this.fromEnvironment) this.credentials.remove(this.server);
    const reason = typeof body.error_description === 'string' ? body.error_description : 'it expired';
    throw new SignedOutError(`signed out of ${this.server}: ${reason}; run \`tavya login\``, reason);
  }

  async request<T = any>(method: string, path: string, body?: unknown, options: { raw?: boolean; retried?: boolean } = {}): Promise<T> {
    const { response, credential } = await this.send(method, path, body);
    if (response.status === 401 && !options.retried && credential?.refreshToken) {
      await this.renew(credential);
      return this.request(method, path, body, { ...options, retried: true });
    }
    if (options.raw) {
      if (!response.ok) throw await httpError(response);
      return response as T;
    }
    const text = await response.text();
    let parsed: unknown = undefined;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
    if (!response.ok) throw errorFrom(response.status, parsed, response.headers);
    return parsed as T;
  }

  async fetch(method: string, path: string, body?: unknown): Promise<Response> {
    return (await this.send(method, path, body)).response;
  }

  /** The response, and the sign-in it was sent with (a 401 renews that one, unless another request already did). */
  private async send(method: string, path: string, body?: unknown): Promise<{ response: Response; credential: StoredCredential | undefined }> {
    const token = await this.token();
    const credential = this.credential;
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': USER_AGENT };
    if (body !== undefined) headers['content-type'] = 'application/json';
    try {
      // A limit refuses before anything is done, so any request may go again once it lifts.
      for (let attempt = 0; ; attempt++) {
        const response = await fetch(new URL(path, this.server), { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
        const seconds = response.status === 429 ? retryAfterSeconds(response.headers) : undefined;
        if (!seconds || seconds > MAX_LIMIT_WAIT_S || attempt >= 3) return { response, credential };
        await response.body?.cancel().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000 + Math.random() * 500));
      }
    } catch (error) {
      throw new CliError(`cannot reach ${this.server}: ${(error as Error & { cause?: Error }).cause?.message ?? (error as Error).message}`);
    }
  }

  get<T = any>(path: string): Promise<T> { return this.request<T>('GET', path); }
  post<T = any>(path: string, body: unknown = {}): Promise<T> { return this.request<T>('POST', path, body); }
}

/** Expires within a minute (a personal token, with no expiry, never does). */
function expiring(credential: StoredCredential): boolean {
  return Boolean(credential.refreshToken && credential.expiresAt && credential.expiresAt - Date.now() < 60_000);
}

export function tokenCredential(body: Record<string, unknown>, clientId: string): StoredCredential {
  return { accessToken: String(body.access_token),
    ...(typeof body.refresh_token === 'string' ? { refreshToken: body.refresh_token } : {}),
    ...(typeof body.expires_in === 'number' ? { expiresAt: Date.now() + body.expires_in * 1000 } : {}), clientId };
}

async function httpError(response: Response): Promise<HttpError> {
  const text = await response.text().catch(() => '');
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* plain text */ }
  return errorFrom(response.status, parsed, response.headers);
}

/** The longest a command waits for a limit by itself; beyond, it says when to try again. */
const MAX_LIMIT_WAIT_S = 60;

export function retryAfterSeconds(headers: Headers): number | undefined {
  const value = headers.get('retry-after') ?? '';
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return seconds > 0 ? seconds : undefined;
}

/** What a status means for the person, when the server said nothing more. */
export function statusWords(status: number, headers: Headers, said?: string): string {
  if (status === 429) {
    const seconds = retryAfterSeconds(headers);
    if (said && !seconds) return said;
    const wait = !seconds ? 'a minute' : seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`;
    return `${(said ?? 'Too many requests from this network').replace(/[.;]$/, '')}. Try again in ${wait}.`;
  }
  if (said) return said;
  if (status >= 500) return 'the server is busy or restarting; try again in a moment';
  return status === 404 ? 'not found, or you cannot see it' : status === 403 ? 'you do not have permission to do that' : 'the server refused the request';
}

function errorFrom(status: number, body: unknown, headers = new Headers()): HttpError {
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const said = typeof record.error === 'string' ? record.error : typeof body === 'string' && body && !/^\s*</.test(body) ? body.slice(0, 300) : undefined;
  const message = statusWords(status, headers, said);
  return new HttpError(status, status === 401 ? `${message}; run \`tavya login\``
    : status === 426 ? `${message}\nUpdate: ${updateCommand()}` : message, record);
}
