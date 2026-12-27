import process from 'node:process';
import { remember } from './completion-cache.js';
import { accountName, Credentials, fold, matchAccounts, DEFAULT_SERVER, normalizeServer, type Account, type StoredCredential } from './config.js';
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

/** How a command tells its person which account it acts as (`as Niṣāda`), once. */
export type Announce = (account: Account, why?: string) => void;

/**
 * The API as one account (wiki features/cli-multi-account). A token from the
 * environment (`TAVYA_TOKEN`, `KARMAX_TOKEN`) is that token's account and
 * nothing else. Otherwise the account is the one asked for, else the server's
 * active one; `switchTo` may change it only before anything was written (the
 * account a reference resolves to is chosen with reads alone).
 */
export class Api {
  private credential: StoredCredential | undefined;
  private readonly fromEnvironment: boolean;
  private renewing: Promise<void> | undefined;
  private accountId: string | undefined;
  /** A request that may have changed something was sent: the account is fixed from then on. */
  private wrote = false;
  private announced = false;

  constructor(readonly server: string, private credentials = new Credentials(), token = process.env.TAVYA_TOKEN ?? process.env.KARMAX_TOKEN,
    account?: string, private options: { pinned?: boolean; announce?: Announce } = {}) {
    this.fromEnvironment = Boolean(token);
    this.accountId = token ? undefined : account ?? credentials.active(server)?.id;
    this.credential = token ? { accessToken: token } : this.accountId ? credentials.get(server, this.accountId) : undefined;
  }

  get signedIn(): boolean { return Boolean(this.credential); }

  /** The stored account this acts as (none for a token from the environment). */
  get account(): Account | undefined { return this.accountId ? this.credentials.account(this.server, this.accountId) : undefined; }

  /** Whether the account may still be chosen by what a reference resolves to: not named by the person, nor a token's. */
  get switchable(): boolean { return !this.fromEnvironment && !this.options.pinned && !this.wrote; }

  get store(): Credentials { return this.credentials; }

  /** The same client as another of the server's accounts (reads only, to see who can see something). */
  as(account: string): Api { return new Api(this.server, this.credentials, '', account, { pinned: true }); }

  /** Act as another account from now on. Only before anything was written. */
  switchTo(account: string, why?: string): void {
    if (this.fromEnvironment || this.wrote) throw new CliError('internal: an account changes only before anything is written', EXIT.failed);
    if (account === this.accountId) return;
    this.accountId = account;
    this.credential = this.credentials.get(this.server, account);
    this.renewing = undefined;
    const chosen = this.account;
    if (chosen) { this.announced = true; this.options.announce?.(chosen, why); }
  }

  /** "as Abhimanyu on tavya.io" (with the email when two accounts share a name). */
  who(): string {
    const account = this.account;
    if (!account) return this.server;
    return `as ${accountName(account, this.credentials.accounts(this.server))} on ${this.server}`;
  }

  private notSignedIn(): CliError {
    const account = this.accountId ? this.credentials.account(this.server, this.accountId) : undefined;
    if (account?.signedOut)
      return new CliError(`${accountName(account, this.credentials.accounts(this.server))}’s sign-in to ${this.server} ended (${account.signedOut.reason.replace(/[.;]+$/, '')}); `
        + `run \`tavya login --account ${selectorFor(account, this.credentials.accounts(this.server))}\``, EXIT.auth);
    const others = this.credentials.signedIn(this.server);
    if (!this.accountId && others.length > 1)
      return new CliError(`no account is active on ${this.server}; choose one: ${others.map((a) => `\`tavya use ${selectorFor(a, others)}\``).join(', ')}`, EXIT.auth);
    return new CliError(`not signed in to ${this.server}; run \`tavya login\``, EXIT.auth);
  }

  /** The bearer for a request, renewed first when it is about to expire. */
  async token(): Promise<string> {
    const credential = this.credential;
    if (!credential) throw this.notSignedIn();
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
    if (!credential) throw this.notSignedIn();
    if (credential.refreshToken) await this.renew(credential);
    return this.credential!.accessToken;
  }

  /** The account's stored sign-in changed (signed in again, another process renewed it): use that one. */
  reload(): void {
    if (this.fromEnvironment || !this.accountId) return;
    this.credential = this.credentials.get(this.server, this.accountId);
  }

  /**
   * Replace `stale` with a fresh access token. Each refresh token works once
   * and the server revokes the sign-in when one is presented twice, so a
   * process renews at most once at a time, and processes (commands, the relay)
   * take turns on the account's lock: whoever comes second re-reads the store
   * and picks up the token the first one saved.
   */
  private renew(stale: StoredCredential): Promise<void> {
    if (this.credential !== stale) return Promise.resolve();
    const id = this.accountId;
    if (this.fromEnvironment || !id) return this.refresh(stale);
    this.renewing ??= this.credentials.exclusive(this.server, id, async () => {
      const saved = this.credentials.get(this.server, id);
      if (!saved) throw this.notSignedIn();
      if (saved.refreshToken !== stale.refreshToken || saved.accessToken !== stale.accessToken) {
        this.credential = saved;
        if (!expiring(saved) && saved.accessToken !== stale.accessToken) return;
      }
      await this.refresh(this.credential!);
    }).finally(() => { this.renewing = undefined; });
    return this.renewing;
  }

  private async refresh(credential: StoredCredential): Promise<void> {
    const named = this.account ? `${accountName(this.account, this.credentials.accounts(this.server))}’s sign-in to ${this.server}` : `your sign-in to ${this.server}`;
    if (!credential.refreshToken) throw new CliError(`${named} expired; run \`tavya login\``, EXIT.auth);
    const clientId = credential.clientId ?? CLI_CLIENT_ID;
    let response: Response;
    try {
      response = await fetch(new URL('/oauth/token', this.server), { method: 'POST', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': USER_AGENT },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credential.refreshToken, client_id: clientId }) });
    } catch (error) {
      throw new CliError(`cannot reach ${this.server} to renew ${named}: ${(error as Error & { cause?: Error }).cause?.message ?? (error as Error).message}`);
    }
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (response.ok && typeof body.access_token === 'string') {
      this.credential = tokenCredential(body, clientId);
      if (!this.fromEnvironment && this.accountId) await this.credentials.renewed(this.server, this.accountId, this.credential);
      return;
    }
    // Only the server saying no ends the sign-in; an outage or a rate limit keeps it for the next try.
    if (response.status !== 400 && response.status !== 401)
      throw new CliError(`could not renew ${named}: ${statusWords(response.status, response.headers)}`);
    const reason = typeof body.error_description === 'string' ? body.error_description : 'it expired';
    // Only this account is signed out: the others keep working.
    const account = this.account;
    if (!this.fromEnvironment && this.accountId) await this.credentials.signOut(this.server, this.accountId, reason);
    const again = account ? `tavya login --account ${selectorFor(account, this.credentials.accounts(this.server))}` : 'tavya login';
    throw new SignedOutError(`${account ? `${accountName(account, this.credentials.accounts(this.server))} was signed out of` : 'signed out of'} ${this.server}: ${reason}; run \`${again}\``, reason);
  }

  async request<T = any>(method: string, path: string, body?: unknown, options: { raw?: boolean; retried?: boolean } = {}): Promise<T> {
    const { response, credential } = await this.send(method, path, body);
    if (response.status === 401 && !options.retried && credential?.refreshToken) {
      await this.renew(credential);
      return this.request(method, path, body, { ...options, retried: true });
    }
    if (options.raw) {
      if (!response.ok) throw this.named(await httpError(response, path));
      return response as T;
    }
    const text = await response.text();
    let parsed: unknown = undefined;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
    if (!response.ok) throw this.named(errorFrom(response.status, parsed, response.headers, path));
    // Lists read anyway are what Tab offers later (src/cli/completion-cache.ts).
    if (method.toUpperCase() === 'GET' && this.accountId && !this.fromEnvironment) remember(this.server, this.accountId, path, parsed);
    return parsed as T;
  }

  /**
   * A refusal says which account was refused when several are signed in here,
   * and how to act as another: it is never tried again as another account by
   * itself (an account sees the thing but may not do this; another might, and
   * that is the person's call).
   */
  private named(error: HttpError): HttpError {
    const account = this.account;
    if ((error.status !== 403 && error.status !== 404) || !account) return error;
    const all = this.credentials.accounts(this.server);
    const others = all.filter((other) => other.id !== account.id && !other.signedOut);
    if (!others.length) return error;
    return new HttpError(error.status, `${error.message.replace(/[.;]+$/, '')} (as ${accountName(account, all)}; another account: ${others
      .map((other) => `--account ${selectorFor(other, all)}`).join(' or ')})`, error.body);
  }

  async fetch(method: string, path: string, body?: unknown): Promise<Response> {
    return (await this.send(method, path, body)).response;
  }

  /** The response, and the sign-in it was sent with (a 401 renews that one, unless another request already did). */
  private async send(method: string, path: string, body?: unknown): Promise<{ response: Response; credential: StoredCredential | undefined }> {
    const token = await this.token();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
      this.wrote = true;
      // A write says once which account it is made as, when the server has several.
      const account = this.account;
      if (account && !this.announced) { this.announced = true; this.options.announce?.(account); }
    }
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

async function httpError(response: Response, path?: string): Promise<HttpError> {
  const text = await response.text().catch(() => '');
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* plain text */ }
  return errorFrom(response.status, parsed, response.headers, path);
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

function errorFrom(status: number, body: unknown, headers = new Headers(), path?: string): HttpError {
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  let said = typeof record.error === 'string' ? record.error : typeof body === 'string' && body && !/^\s*</.test(body) ? body.slice(0, 300) : undefined;
  // The server's bare "Not found" says nothing a person can act on: say what was asked for.
  if (status === 404 && (!said || /^not found\.?$/i.test(said.trim()))) said = `${path ? `${path.split('?')[0]}: ` : ''}not found, or you cannot see it`;
  const message = statusWords(status, headers, said);
  return new HttpError(status, status === 401 ? `${message}; run \`tavya login\``
    : status === 426 ? `${message}\nUpdate: ${updateCommand()}` : message, record);
}

/** A word that names this account alone among others (for `tavya use …`, `--account …`): its name's first word (without accents), else its email, else its id. */
export function selectorFor(account: { id: string; name?: string; email?: string }, among: Array<{ id: string; name?: string; email?: string }>): string {
  const first = fold((account.name ?? '').trim().split(/\s+/)[0] ?? '');
  for (const word of [first, account.email, account.id]) {
    if (!word) continue;
    const matches = matchAccounts(among.some((other) => other.id === account.id) ? among : [...among, account], word);
    if (matches.length === 1 && matches[0]!.id === account.id) return /^[\w.@+-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
  }
  return account.id;
}
