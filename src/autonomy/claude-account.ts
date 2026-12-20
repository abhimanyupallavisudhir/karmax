import fs from 'node:fs';
import path from 'node:path';
import type { ClaudeAccount } from '../domain/model-login-sign-in.js';
import { claudeAccessToken, claudeAccessTokenExpiresAt } from './config-homes.js';

/**
 * Which claude.ai account a Claude login is signed in to (task #1624): the
 * account and organization Anthropic's OAuth profile names for its access
 * token, which is how Claude Code itself learns them. The token goes to
 * Anthropic and nowhere else; what comes back holds no secret.
 *
 * Newer sign-ins no longer write `oauthAccount` into `.claude.json`, so the
 * profile is the only source for them; an older home's `oauthAccount` serves a
 * login whose access token has lapsed (a signed-out one, which can no longer
 * ask).
 */
export const CLAUDE_PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class ClaudeProfileError extends Error {}

/** The account and organization of an access token; throws ClaudeProfileError
 * (never naming the token) when Anthropic does not answer with both. */
export async function fetchClaudeAccount(accessToken: string, opts: { fetch?: FetchLike; timeoutMs?: number } = {}): Promise<ClaudeAccount> {
  const get = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await get(process.env.KARMAX_CLAUDE_PROFILE_URL || CLAUDE_PROFILE_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
  } catch (error) {
    throw new ClaudeProfileError(`Anthropic's account profile did not answer (${error instanceof Error ? error.name : 'error'})`);
  }
  if (!response.ok) throw new ClaudeProfileError(`Anthropic's account profile answered ${response.status}`);
  const body = await response.json().catch(() => undefined) as { account?: Record<string, unknown>; organization?: Record<string, unknown> } | undefined;
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : undefined;
  const accountId = text(body?.account?.uuid);
  const organizationId = text(body?.organization?.uuid);
  if (!accountId || !organizationId) throw new ClaudeProfileError('Anthropic\'s account profile named no account and organization');
  const email = text(body?.account?.email) ?? text(body?.account?.email_address);
  const organizationName = text(body?.organization?.name);
  return { accountId, organizationId, ...(email ? { email } : {}), ...(organizationName ? { organizationName } : {}) };
}

/** What an older sign-in's `.claude.json` recorded about its account, if anything. */
export function claudeAccountFromConfig(home: string): ClaudeAccount | undefined {
  for (const rel of ['.claude.json', '.claude/.claude.json']) {
    try {
      const account = JSON.parse(fs.readFileSync(path.join(home, rel), 'utf8'))?.oauthAccount;
      const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : undefined;
      const accountId = text(account?.accountUuid);
      const organizationId = text(account?.organizationUuid);
      if (!accountId || !organizationId) continue;
      const email = text(account?.emailAddress);
      const organizationName = text(account?.organizationName);
      return { accountId, organizationId, ...(email ? { email } : {}), ...(organizationName ? { organizationName } : {}) };
    } catch {
      /* none here */
    }
  }
  return undefined;
}

/** A home's account: from Anthropic while its access token is valid, else what
 * its `.claude.json` recorded. `undefined` when neither can say. */
export async function identifyClaudeHome(home: string, opts: { fetch?: FetchLike; now?: number } = {}): Promise<ClaudeAccount | undefined> {
  const token = claudeAccessToken(home);
  const expiresAt = claudeAccessTokenExpiresAt(home);
  if (token && (expiresAt === undefined || expiresAt > (opts.now ?? Date.now()))) {
    try { return await fetchClaudeAccount(token, opts); } catch { /* fall back to the record */ }
  }
  return claudeAccountFromConfig(home);
}
