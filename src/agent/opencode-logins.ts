import fs from 'node:fs';
import path from 'node:path';
import { modelLoginsFor, type ModelLogins } from '../autonomy/model-logins.js';
import { replaceFileSync } from '../util/replace-file.js';
import { providerFailure } from './limits.js';

/**
 * OpenCode subscription logins on the host (wiki features/remote-acp-agents §
 * Subscriptions through OpenCode).
 *
 * `opencode auth login` writes `data/opencode/auth.json`: one entry per model
 * vendor, `{ type: 'oauth', refresh, access, expires }` for a subscription.
 * A cloud world receives the access token only (remote-process.ts
 * `remoteAuthProjection`): a sandbox holding a single-use refresh token could
 * spend it and sign the login out everywhere. So the host renews the access
 * token before each remote turn, under the login's refresh lease
 * (model-logins.ts), exactly as OpenCode itself would: the same token endpoint,
 * grant and public client the login was issued to (opencode-ai 1.18.35).
 *
 * A vendor whose `refresh` field is the bearer credential itself (GitHub
 * Copilot: a non-expiring GitHub OAuth token, `expires: 0`) has nothing to
 * renew, and the sandbox must receive it as it is (`bearerRefresh`).
 */

export interface OpenCodeOAuthEntry {
  type: 'oauth';
  refresh: string;
  access: string;
  expires: number;
  [key: string]: unknown;
}

interface Refresher {
  /** Human name for messages. */
  label: string;
  /** Exchange a refresh token for a new entry (the refresh token may rotate). */
  refresh(entry: OpenCodeOAuthEntry, fetcher: typeof fetch): Promise<OpenCodeOAuthEntry>;
}

const form = (body: Record<string, string>) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
  body: new URLSearchParams(body).toString(),
});

async function tokenResponse(response: Response, label: string): Promise<{ access_token: string; refresh_token?: string; expires_in?: number; id_token?: string }> {
  if (!response.ok) {
    const text = (await response.text().catch(() => '')).slice(0, 300);
    const message = `${label} sign-in could not be renewed (${response.status})${text ? `: ${text}` : ''}`;
    // 400/401 from a token endpoint: the refresh token was revoked, expired or
    // already spent. Anything else (5xx, 429) is the provider's moment.
    if (response.status === 400 || response.status === 401)
      throw providerFailure(`${message}; sign in again in Settings → Agents`, { kind: 'credential', permanence: 'hard', provider: 'opencode',
        diagnostic: { message, operation: 'oauth refresh' } });
    throw new Error(message);
  }
  const json = await response.json() as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; id_token?: unknown };
  if (typeof json.access_token !== 'string' || !json.access_token) throw new Error(`${label} sign-in renewal returned no access token`);
  return {
    access_token: json.access_token,
    ...(typeof json.refresh_token === 'string' && json.refresh_token ? { refresh_token: json.refresh_token } : {}),
    ...(typeof json.expires_in === 'number' ? { expires_in: json.expires_in } : {}),
    ...(typeof json.id_token === 'string' && json.id_token ? { id_token: json.id_token } : {}),
  };
}

/** The ChatGPT account a token belongs to, read as OpenCode reads it (its
 * `accountId`: the id token's, else the access token's, claims). */
export function chatGptAccountId(...tokens: Array<string | undefined>): string | undefined {
  for (const token of tokens) {
    const payload = token?.split('.')[1];
    if (!payload) continue;
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const id = claims.chatgpt_account_id ?? claims['https://api.openai.com/auth']?.chatgpt_account_id ?? claims.organizations?.[0]?.id;
      if (typeof id === 'string' && id) return id;
    } catch { /* not a JWT */ }
  }
  return undefined;
}

/** The vendors whose OpenCode sign-in tavya renews, keyed by auth.json entry. */
export const OPENCODE_OAUTH_REFRESHERS: Record<string, Refresher> = {
  // xAI's own device flow in OpenCode ("SuperGrok Subscription"): public
  // client, rotating refresh token, ~1 h access token.
  xai: {
    label: 'SuperGrok',
    async refresh(entry, fetcher) {
      const token = await tokenResponse(await fetcher('https://auth.x.ai/oauth2/token', form({
        grant_type: 'refresh_token', refresh_token: entry.refresh, client_id: 'b1a00492-073a-47ea-816f-4c329264a828',
      })), 'SuperGrok');
      return { ...entry, access: token.access_token, refresh: token.refresh_token ?? entry.refresh,
        expires: Date.now() + (token.expires_in ?? 3600) * 1000 };
    },
  },
  // OpenCode's own ChatGPT sign-in ("ChatGPT Pro/Plus"): its token endpoint,
  // grant and client (the Codex client OpenAI issued the token to, which a
  // refresh must name; OpenCode identifies itself as `originator: opencode`
  // when signing in). The refresh token rotates and is single-use.
  openai: {
    label: 'ChatGPT',
    async refresh(entry, fetcher) {
      const token = await tokenResponse(await fetcher('https://auth.openai.com/oauth/token', form({
        grant_type: 'refresh_token', refresh_token: entry.refresh, client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      })), 'ChatGPT');
      const accountId = chatGptAccountId(token.id_token, token.access_token) ?? entry.accountId;
      return { ...entry, access: token.access_token, refresh: token.refresh_token ?? entry.refresh,
        expires: Date.now() + (token.expires_in ?? 3600) * 1000, ...(accountId ? { accountId } : {}) };
    },
  },
};

/** The renewal for an auth.json entry's vendor, if tavya renews it. */
export const openCodeRefresher = (vendor: string): Refresher | undefined =>
  Object.hasOwn(OPENCODE_OAUTH_REFRESHERS, vendor) ? OPENCODE_OAUTH_REFRESHERS[vendor] : undefined;

/** Entries whose `refresh` is the credential the vendor's API is called with. */
export function bearerRefresh(vendor: string, entry: { refresh?: unknown; access?: unknown; expires?: unknown }): boolean {
  return vendor === 'github-copilot' || (typeof entry.refresh === 'string' && entry.refresh === entry.access && !entry.expires);
}

const authFile = (home: string) => path.join(home, 'data', 'opencode', 'auth.json');

function readAuth(home: string): Record<string, any> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(authFile(home), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch { return undefined; }
}

/** The OAuth entries of a login that will lapse within `minValidityMs`. */
export function staleOpenCodeEntries(home: string, now = Date.now(), minValidityMs = OPENCODE_REMOTE_ACCESS_TOKEN_SAFETY_MS): string[] {
  const auth = readAuth(home);
  if (!auth) return [];
  return Object.entries(auth)
    .filter(([vendor, entry]) => entry?.type === 'oauth' && !bearerRefresh(vendor, entry)
      && typeof entry.expires === 'number' && entry.expires > 0 && entry.expires - now < minValidityMs)
    .map(([vendor]) => vendor);
}

/** A turn starts only on an access token with at least this long to live. An
 * xAI token lives an hour; a turn that outlives it fails on the expired token,
 * and its retry starts on a renewed one (the session continues). */
export const OPENCODE_REMOTE_ACCESS_TOKEN_SAFETY_MS = 20 * 60_000;
/** OpenCode refreshes a token this close to its expiry (xAI: 120 s), which in
 * a sandbox fails on the withheld refresh token. */
export const OPENCODE_SANDBOX_REFRESH_MARGIN_MS = 2 * 60_000;

/** Renew a login's lapsing OpenCode access tokens (all of them, in one write).
 * Returns the vendors renewed. A vendor tavya cannot renew keeps its token: the
 * turn tries it, and its own error says what happened. */
export async function ensureOpenCodeLoginFresh(opts: { configHome: string; now?: number; minValidityMs?: number;
  fetch?: typeof fetch; logins?: ModelLogins; onRefresh?: () => void }): Promise<string[]> {
  const logins = modelLoginsFor(opts.configHome, opts.logins);
  await logins?.sync(opts.configHome);
  const now = opts.now ?? Date.now();
  const minValidityMs = opts.minValidityMs ?? OPENCODE_REMOTE_ACCESS_TOKEN_SAFETY_MS;
  const due = staleOpenCodeEntries(opts.configHome, now, minValidityMs).filter((vendor) => openCodeRefresher(vendor));
  if (!due.length) return [];
  opts.onRefresh?.();
  const fetcher = opts.fetch ?? fetch;
  const renew = async (home: string) => {
    const auth = readAuth(home) ?? {};
    // Under the lease: what is still due on the newest credential.
    const renewed: string[] = [];
    for (const vendor of staleOpenCodeEntries(home, now, minValidityMs)) {
      const refresher = openCodeRefresher(vendor);
      if (!refresher) continue;
      auth[vendor] = await refresher.refresh(auth[vendor] as OpenCodeOAuthEntry, fetcher);
      renewed.push(vendor);
    }
    if (renewed.length) {
      fs.mkdirSync(path.dirname(authFile(home)), { recursive: true, mode: 0o700 });
      replaceFileSync(authFile(home), JSON.stringify(auth, null, 2));
    }
    return renewed;
  };
  if (!logins) return await renew(opts.configHome);
  const { result } = await logins.refresh(opts.configHome, renew, { skipIfChanged: true });
  return result ?? due;
}
