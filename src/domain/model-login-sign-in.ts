/**
 * When a subscription login's sign-in needs a person (wiki ops/providers §
 * Model logins; features/events-and-automations § Model logins): one rule for
 * the critical inbox notice, the `model_login.*` project events and the `!` the
 * console shows beside a login, so none of them starts at a different moment.
 *
 * A Claude sign-in ends at a fixed moment set when a person signs in
 * (`refreshTokenExpiresAt`, 27–30 days later): refreshes rotate its tokens but
 * never move it (measured on tavya.io, task #1624). Past it the login cannot
 * run, whether or not Claude Code has blanked its tokens yet (tavya attempts no
 * refresh past it, so it never does), so past the deadline is signed out.
 */

/** How early people are told: Claude Code tells interactive users to `/login` at the same point. */
export const SIGN_IN_WARNING_MS = 3 * 86_400_000;

export type SignInPhase = 'ok' | 'expiring' | 'signed-out';

/** When the warning starts for a sign-in that ends at `expiresAt`. */
export function signInWarningAt(expiresAt: number): number {
  return expiresAt - SIGN_IN_WARNING_MS;
}

/** Where a sign-in stands at `now`: its tokens blanked or its deadline passed is signed out. */
export function signInPhase(state: { expiresAt: number; signedOut?: boolean }, now: number): SignInPhase {
  if (state.signedOut || now >= state.expiresAt) return 'signed-out';
  return now >= signInWarningAt(state.expiresAt) ? 'expiring' : 'ok';
}

/** The next moment its phase changes (the warning, then the deadline), if any. */
export function nextSignInChange(state: { expiresAt: number; signedOut?: boolean }, now: number): number | undefined {
  if (state.signedOut) return undefined;
  const warning = signInWarningAt(state.expiresAt);
  if (now < warning) return warning;
  if (now < state.expiresAt) return state.expiresAt;
  return undefined;
}

/** The project events a login's sign-in sends to its organization's CEO project. */
export const MODEL_LOGIN_EXPIRING = 'model_login.expiring';
export const MODEL_LOGIN_SIGNED_OUT = 'model_login.signed_out';
export const MODEL_LOGIN_EVENT_SOURCE = 'tavya:model-logins';

/** One event per login, phase and sign-in: the deadline names the sign-in, so a
 * new sign-in (a new deadline) can warn again, and nothing else can. */
export function modelLoginEventKey(handle: string, phase: Exclude<SignInPhase, 'ok'>, expiresAt: number): string {
  return `${handle}:${phase}:${expiresAt}`;
}

/** Which claude.ai account a login is signed in to (Anthropic's OAuth profile). */
export interface ClaudeAccount {
  /** The claude.ai account's id (`account.uuid`). */
  accountId: string;
  email?: string;
  /** The claude.ai organization the sign-in acts in (`organization.uuid`): one
   * person can be in several (their own plan, a team's). */
  organizationId: string;
  organizationName?: string;
}

/** The same claude.ai account in the same claude.ai organization: nothing less is a match. */
export function sameClaudeAccount(expected: Pick<ClaudeAccount, 'accountId' | 'organizationId'>,
  actual: Pick<ClaudeAccount, 'accountId' | 'organizationId'> | undefined): boolean {
  return !!actual && !!expected.accountId && !!expected.organizationId
    && actual.accountId === expected.accountId && actual.organizationId === expected.organizationId;
}

/** How people read an account: `x@y (Org)`, falling back to what is known. */
export function claudeAccountLabel(account: Partial<ClaudeAccount> | undefined): string {
  if (!account) return 'an unknown Claude account';
  const who = account.email || (account.accountId ? `account ${account.accountId.slice(0, 8)}…` : 'an unknown Claude account');
  return account.organizationName ? `${who} (${account.organizationName})` : who;
}

// ── Renewing a sign-in in a person's browser (renew_model_login) ─────────────

/** The sites of Claude's consent page that a renewal's card covers for the
 * renewal's own pages (registrable domains). Its callback page's site
 * (platform.claude.com → claude.com) is deliberately not among them: the
 * extension stops the redirect there, so the code it carries reaches tavya and
 * is never shown in the browser. */
export const RENEWAL_SITES: readonly string[] = ['claude.ai'];

/** Where Claude's sign-in sends the code (Claude Code's manual flow). */
const CALLBACK = /https?:\/\/(?:platform\.claude\.com|console\.anthropic\.com|claude\.ai)\/oauth\/code\/callback\b[^\s"'<>)]*/gi;

/** The code a Claude Code sign-in asks for (`code#state`), from its callback URL. */
export function signInCodeFrom(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  CALLBACK.lastIndex = 0;
  const match = CALLBACK.exec(url);
  if (!match) return undefined;
  try {
    const parsed = new URL(match[0]);
    const code = parsed.searchParams.get('code');
    const state = parsed.searchParams.get('state');
    if (!code) return undefined;
    return state ? `${code}#${state}` : code;
  } catch { return undefined; }
}

/** Does this text name Claude's sign-in callback (with or without its code)? */
export function namesSignInCallback(text: string): boolean {
  CALLBACK.lastIndex = 0;
  return CALLBACK.test(text);
}

/** `value` with every callback URL's query hidden: what an agent, a log or an
 * event may see of a sign-in. Strings anywhere in objects and arrays. */
export function scrubSignInCodes<T>(value: T): T {
  if (typeof value === 'string') return value.replace(CALLBACK, (url) => url.replace(/\?.*$/, '?(code hidden)')) as T;
  if (Array.isArray(value)) return value.map((item) => scrubSignInCodes(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubSignInCodes(item);
    return out as T;
  }
  return value;
}

/** The kv key of a task's renewal in progress (one per task at a time). */
export const renewalKey = (taskId: string) => `model-login-renewal:${taskId}`;

/** A renewal in progress: which login, in whose browser, since when. */
export interface RenewalState {
  handle: string;
  organizationId: string;
  provider: string;
  account: string;
  /** Whose browser (a user id): the login's signer, else the task's person. */
  owner: string;
  /** The page it opened in that browser. */
  pageId?: number;
  /** The sign-in's address, kept until its page opens: a browser that dropped before it did opens it when back, without a second card. */
  loginUrl?: string;
  startedAt: number;
  /** Sites the renewal allowed for its pages, to be put back when it ends. */
  allowed: string[];
  /** Set once the code was handed to the sign-in. */
  submittedAt?: number;
}

/** How long a renewal may stay open before it is abandoned (its sign-in cancelled). */
export const RENEWAL_MS = 30 * 60_000;

export function parseRenewal(raw: string | undefined, now = Date.now()): RenewalState | undefined {
  if (!raw) return undefined;
  try {
    const state = JSON.parse(raw) as RenewalState;
    return state && typeof state.handle === 'string' && now - state.startedAt < RENEWAL_MS ? state : undefined;
  } catch { return undefined; }
}

/** The `renew_model_login` tool as agents see it (turn tools and the platform MCP server). */
export const RENEW_MODEL_LOGIN_DESCRIPTION =
  'Renew a model login’s sign-in in the browser of the person who signed it in (the store automation “Sign back in to Claude before it expires”). '
  + 'login: the handle (model-login:…, a model_login.* event’s subject). The first call asks that person on one card, then opens Claude’s consent page '
  + 'in their browser (status "opened", page_id): check it with person_browser take_snapshot, click Authorize, then call again. tavya reads Claude’s code itself '
  + 'and keeps the new sign-in only if it is exactly the same claude.ai account and organization. status: waiting {card} (pause; repeat when told they answered), '
  + 'opened, authorize (still waiting for the click), renewed, refused {code: declined | offline | mismatch | unverified | unknown_account | blocked | busy | failed …, reason}.';

export const RENEW_MODEL_LOGIN_PARAMETERS = {
  type: 'object' as const,
  properties: { login: { type: 'string', description: 'The login’s handle: model-login:<organization>:<provider>:<account>.' } },
  required: ['login'],
};

/** A provider's own address in its refusal ("Pay or renew at https://claude.ai/settings/billing"). */
const PROVIDER_PAGE = /https:\/\/(?:claude\.ai|console\.anthropic\.com|chatgpt\.com|platform\.openai\.com)\/[^\s)"'<>]*[^\s)"'<>.,;]/;
/** Codes of a refused subscription whose fix is its plan or billing, not a new sign-in. */
const PLAN_REFUSALS: Record<string, string> = {
  oauth_org_not_allowed: 'https://claude.ai/settings/billing',
  billing_error: 'https://claude.ai/settings/billing',
};

/** The page that fixes a login its provider refused (#1803): the one the
 * provider named, else its billing page for a refused plan; none for a
 * sign-in to redo (Settings → Agents does that). */
export function refusalLink(message?: string, code?: string): string | undefined {
  return PROVIDER_PAGE.exec(String(message ?? ''))?.[0] ?? (code ? PLAN_REFUSALS[code] : undefined);
}

/** The task event a login flagged as needing a person records, on the task
 * whose turn its provider refused: it wakes the owners' notice at once (#1803). */
export const LOGIN_NEEDS_ATTENTION_EVENT = 'login.needs-attention';
