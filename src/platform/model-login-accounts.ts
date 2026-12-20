import type { Store } from '../store/db.js';
import type { ConfigHomeManager } from '../autonomy/config-homes.js';
import { claudeAccessToken } from '../autonomy/config-homes.js';
import { modelLoginHandle } from '../autonomy/model-logins.js';
import { fetchClaudeAccount, identifyClaudeHome, type FetchLike } from '../autonomy/claude-account.js';
import type { SignInCheck, LoginStateListener } from '../autonomy/login.js';
import { claudeAccountLabel, sameClaudeAccount } from '../domain/model-login-sign-in.js';

/**
 * Which claude.ai account each Claude login is, and who signed it in (task
 * #1624; wiki ops/providers § Model logins): recorded when a sign-in finishes,
 * filled in once for logins signed in before, and the check that keeps a
 * renewal from ever signing a login in as another account.
 */
export const ACCOUNTS_FILLED_MARKER = 'migration:model-login-accounts:v1';
/** Sign-ins older than this are past every Claude lifetime: the audit is not searched further back. */
const SIGNER_LOOKBACK_MS = 120 * 86_400_000;

export class ModelLoginAccounts {
  constructor(private deps: { store: Store; configHomes?: ConfigHomeManager; fetch?: FetchLike }) {}

  /**
   * Before a finished sign-in replaces a login: the account its new token
   * names. A renewal (`expect`) is kept only for exactly the same account in
   * the same claude.ai organization; if Anthropic cannot say which account it
   * is, it is not kept either. A person's own sign-in is kept whatever it names
   * (they chose it), and its account is recorded when Anthropic says.
   */
  readonly check: SignInCheck = async ({ provider, home, expect }) => {
    if (provider !== 'claude') return expect ? { keep: false, code: 'unverified', reason: `tavya can check only Claude sign-ins' accounts, so it kept nothing` } : { keep: true };
    const token = claudeAccessToken(home);
    let identity;
    try {
      if (!token) throw new Error('the sign-in left no access token');
      identity = await fetchClaudeAccount(token, this.deps.fetch ? { fetch: this.deps.fetch } : {});
    } catch (error) {
      if (!expect) return { keep: true };
      return { keep: false, code: 'unverified', reason: `${error instanceof Error ? error.message : String(error)}, so tavya could not check which account the new sign-in is: it kept nothing, and the login is unchanged` };
    }
    if (expect && !sameClaudeAccount(expect, identity))
      return { keep: false, code: 'mismatch', identity, reason: `claude.ai signed in as ${claudeAccountLabel(identity)}, not the account this login belongs to: tavya kept nothing, and the login is unchanged` };
    return { keep: true, identity };
  };

  /** A sign-in kept: its account (when known) and its signer replace the login's record. */
  readonly signedIn: LoginStateListener = async (state) => {
    if (state.outcome?.status !== 'adopted') return;
    const handle = modelLoginHandle(state.organizationId, state.provider, state.account);
    const by = state.by?.replace(/^user:/, '');
    await this.deps.store.recordModelLoginAccount({ handle, organizationId: state.organizationId, provider: state.provider,
      account: state.account, ...(state.outcome.identity ? { identity: state.outcome.identity } : {}),
      ...(by ? { signedInBy: by } : {}), signedInAt: Date.now(), replace: true });
  };

  /**
   * Fill in what is still unknown about every Claude login: its account (from
   * Anthropic while its access token is valid, else an older `.claude.json`)
   * and — when the audit shows exactly one person ever signed in a Claude
   * login of its organization — its signer. Never overwrites, so running it
   * again changes nothing. Answers the counts.
   */
  async fill(organizationIds?: string[], { signers = true, now = Date.now() }: { signers?: boolean; now?: number } = {}): Promise<{ logins: number; accounts: number; signers: number }> {
    const counts = { logins: 0, accounts: 0, signers: 0 };
    if (!this.deps.configHomes) return counts;
    const ids = organizationIds ?? (await this.deps.store.listOrganizations()).map((organization) => organization.id);
    for (const organizationId of ids) {
      const logins = this.deps.configHomes.list(organizationId).filter((login) => login.provider === 'claude' && login.account);
      if (!logins.length) continue;
      const known = new Map((await this.deps.store.modelLoginAccounts(organizationId)).map((record) => [record.handle, record]));
      const signer = signers ? await this.soleSigner(organizationId, now) : undefined;
      for (const login of logins) {
        counts.logins++;
        const handle = modelLoginHandle(organizationId, login.provider, login.account);
        const record = known.get(handle);
        const identity = record?.accountId && record.accountOrganizationId ? undefined
          : await identifyClaudeHome(login.path, { ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}), now });
        const fillSigner = signer && !record?.signedInBy ? signer : undefined;
        if (!identity && !fillSigner) continue;
        await this.deps.store.recordModelLoginAccount({ handle, organizationId, provider: login.provider, account: login.account,
          ...(identity ? { identity } : {}), ...(fillSigner ? { signedInBy: fillSigner } : {}) }, now);
        if (identity) counts.accounts++;
        if (fillSigner) counts.signers++;
      }
    }
    return counts;
  }

  /** The one person the audit shows completing model sign-ins in an organization
   * (the code step of Settings → Agents), else none: with several, which one
   * signed in which login is not recorded, and guessing would open the wrong browser. */
  private async soleSigner(organizationId: string, now: number): Promise<string | undefined> {
    const scopes = [`organization:${organizationId}`, ...(organizationId === 'org_personal' ? ['global'] : [])];
    const rows = await this.deps.store.db.prepare(`SELECT DISTINCT principalId FROM audit_log
      WHERE ts > ? AND action = 'http.post.credential:write' AND scopeKey IN (${scopes.map(() => '?').join(', ')})
      AND detail LIKE '%/accounts/connect/code%' AND principalId LIKE 'user:%'`).all(now - SIGNER_LOOKBACK_MS, ...scopes) as Array<{ principalId: string }>;
    const people = [...new Set(rows.map((row) => String(row.principalId).slice('user:'.length)))];
    if (people.length !== 1) return undefined;
    return await this.deps.store.hasOrganizationMembershipAsync(organizationId, people[0]!) ? people[0] : undefined;
  }

  /** The one-time fill-in at boot: its counts are kept with its marker and logged. */
  async fillOnce(): Promise<{ logins: number; accounts: number; signers: number } | undefined> {
    if (await this.deps.store.kvGet(ACCOUNTS_FILLED_MARKER)) return undefined;
    const counts = await this.fill();
    await this.deps.store.kvSet(ACCOUNTS_FILLED_MARKER, JSON.stringify({ ...counts, at: Date.now() }));
    return counts;
  }
}
