import { spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigHomeManager, scrubbedEnv, isLoggedIn, isFullyAuthed, KARMAX_TOKEN_FILE } from './config-homes.js';
import { Provider } from '../domain/types.js';
import { trackProcess } from '../util/processes.js';
import { ensureAntigravityCli, localProviderCli } from '../agent/provider-cli.js';
import { acpHomeArgs } from '../agent/provider-registry.js';
import { stripAnsi } from '../util/ansi.js';

/**
 * Provider account login (SPEC §7.6, §7.3). Mints an isolated config home per
 * (provider × account) and launches the provider's OWN login flow with that
 * home's env (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`), capturing the device/OAuth URL
 * for the user to complete. karmax never types the user's credentials — the user
 * finishes OAuth in a browser; the provider writes the token into the home.
 *
 * This gives multiple, switchable logins per provider (each its own home), which
 * the account coordinator (§6.2) then leases to dodge token limits.
 */
export interface LoginResult {
  provider: Provider;
  account: string;
  configHome: string;
  loginUrl?: string;
  verificationCode?: string;
  /** The provider shows a code after OAuth that must be returned to its CLI. */
  requiresCode?: boolean;
  status: 'awaiting_oauth' | 'logged_in' | 'failed';
  detail?: string;
}

export interface LoginOptions {
  urlTimeoutMs?: number;
  /** OpenCode model-provider id, e.g. `openai` or `xai`. */
  modelProvider?: string;
  /** Exact OpenCode auth-method label, passed through its documented CLI flag. */
  authMethod?: string;
  /** Start provider OAuth even when a native credential file already exists. */
  force?: boolean;
  /** Fill in this email on the provider's sign-in page (Claude's `--email`, its `login_hint`). */
  email?: string;
  /** A renewal (task #1624): the new sign-in is kept only if the provider
   * account it names is exactly this one; otherwise it is thrown away and the
   * login stays as it was. */
  expect?: { accountId: string; organizationId: string };
  /** The person signing in (`user:<id>` or a user id), recorded as the login's signer. */
  by?: string;
}

/** How a sign-in ended: kept (`adopted`), or thrown away (`refused`, with why). */
export type SignInOutcome = { status: 'adopted'; identity?: SignInIdentity }
  | { status: 'refused'; code: 'mismatch' | 'unverified'; reason: string; identity?: SignInIdentity }
  | { status: 'failed'; reason: string };

/** Which provider account a finished sign-in names (never a secret). */
export interface SignInIdentity { accountId: string; organizationId: string; email?: string; organizationName?: string }

/**
 * Asked before a finished sign-in replaces a login's credential: which account
 * it names (`identity`), and — for a renewal with `expect` — whether it may be
 * kept. It reads the pending home (the access token stays on this host).
 */
export type SignInCheck = (input: { provider: Provider; account: string; organizationId: string; configHome: string;
  home: string; expect?: { accountId: string; organizationId: string } }) => Promise<{ identity?: SignInIdentity; keep: boolean; code?: 'mismatch' | 'unverified'; reason?: string }>;

/** Injectable so tests don't depend on the real CLIs / OAuth. */
export type LoginCommand = (
  provider: Provider,
  configHome: string,
  opts: LoginOptions,
) => { cmd: string; args: string[]; env: Record<string, string>;
  /** A choice the CLI asks before printing its URL, answered on its stdin once. */
  answers?: Array<{ when: RegExp; input: string }> } | undefined;

export type LoginStateListener = (state: {
  provider: Provider;
  account: string;
  organizationId: string;
  loggedIn: boolean;
  /** How the sign-in ended, and who signed in (when known). */
  outcome?: SignInOutcome;
  by?: string;
}) => void | Promise<void>;

export const defaultLoginCommand: LoginCommand = (provider, home, opts) => {
  const env = scrubbedEnv({ provider, configHome: home });
  if (provider === 'claude') {
    // Full OAuth login (writes a native `.credentials.json`) — pollable for usage (#6)
    // and read directly by the Agent SDK. `setup-token` remains available via override
    // (its token can't read usage). --claudeai = subscription (vs --console = metered).
    const args = (process.env.KARMAX_CLAUDE_LOGIN_ARGS ?? 'auth login --claudeai').split(' ').filter(Boolean);
    // A renewal fills in the account it must be (the page still shows who is signed in to claude.ai).
    if (opts.email && /^[^\s@]+@[^\s@]+$/.test(opts.email)) args.push('--email', opts.email);
    return { cmd: process.env.KARMAX_CLAUDE_LOGIN_CMD ?? localProviderCli('claude'), args, env };
  }
  if (provider === 'codex') {
    // A hosted server's localhost OAuth callback points at the user's laptop,
    // not the Krmax container. Device auth is the provider's supported headless
    // flow and yields a URL + code that can safely cross the gateway.
    const defaultArgs = process.env.KARMAX_DEPLOYMENT === 'hosted' ? 'login --device-auth' : 'login';
    return { cmd: process.env.KARMAX_CODEX_LOGIN_CMD ?? localProviderCli('codex'), args: (process.env.KARMAX_CODEX_LOGIN_ARGS ?? defaultArgs).split(' ').filter(Boolean), env };
  }
  if (provider === 'opencode') {
    // OpenCode's auth command is otherwise interactive. Its official
    // --provider/--method flags make the OAuth choice deterministic and leave
    // only the browser/device-code step to the human.
    if (!opts.modelProvider || !opts.authMethod) return undefined;
    return {
      cmd: process.env.KARMAX_OPENCODE_LOGIN_CMD ?? localProviderCli('opencode'),
      args: ['auth', 'login', '--provider', opts.modelProvider, '--method', opts.authMethod],
      env,
      // GitHub Copilot's method asks for the deployment first; its default,
      // GitHub.com, is the one tavya offers (Enterprise is not offered).
      ...(opts.modelProvider === 'github-copilot' ? { answers: [{ when: /deployment type/i, input: '\r' }] } : {}),
    };
  }
  if (provider === 'kimi') {
    // Kimi Code's own device-code sign-in; it also provisions the plan's
    // models into the home's config.toml.
    return { cmd: process.env.KARMAX_KIMI_LOGIN_CMD ?? localProviderCli('kimi'), args: ['login'], env: { ...env, KIMI_CODE_NO_AUTO_UPDATE: '1' } };
  }
  if (provider === 'antigravity') {
    // Antigravity's terminal sign-in (`agy acp --login`): a Google URL, then
    // the code the person pastes back. File token storage (acpHomeEnv), so
    // it lands in the home instead of an OS keyring a server does not have.
    return { cmd: process.env.KARMAX_ANTIGRAVITY_LOGIN_CMD ?? localProviderCli('antigravity'), args: ['acp', '--login', ...acpHomeArgs('antigravity', home)], env };
  }
  return undefined;
};

interface PendingSignIn {
  child: ChildProcess;
  prompt?: ReturnType<typeof parseLoginPrompt>;
  forced?: boolean;
  expect?: { accountId: string; organizationId: string };
  by?: string;
  cancelled?: boolean;
  /** Already kept before its CLI exited (it was signed in at once). */
  settled?: SignInOutcome;
  /** How it ended, once its CLI exited and the result was checked (and kept or not). */
  done?: Promise<SignInOutcome>;
}

export class LoginManager {
  private pending = new Map<string, PendingSignIn>();
  /** How each login's last sign-in ended (a renewal reads it back). */
  private outcomes = new Map<string, SignInOutcome & { at: number }>();
  private stateListeners = new Set<LoginStateListener>();
  private check?: SignInCheck;

  constructor(
    private homes: ConfigHomeManager,
    private loginCommand: LoginCommand = defaultLoginCommand,
  ) {}

  /** Observe the asynchronous end of a provider-owned login flow. Device OAuth
   * completes after `connect()` has already returned its URL, so consumers that
   * cache runnable accounts must refresh when the CLI eventually writes auth. */
  onStateChange(listener: LoginStateListener): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** What every finished sign-in passes before it replaces a login (task #1624). */
  setSignInCheck(check: SignInCheck | undefined): void {
    this.check = check;
  }

  /** How the login's last sign-in ended, if one ended in this process. */
  lastOutcome(provider: Provider, account: string, organizationId = 'org_personal'): (SignInOutcome & { at: number }) | undefined {
    return this.outcomes.get(this.pendingKey(provider, account, organizationId));
  }

  /** Whether a sign-in for the login is waiting (its CLI still runs). */
  /** Can a sign-in be undone before it is kept (it signs in beside the login, then adopted:
   * logins in the vault)? Without that a renewal could not throw away a wrong account. */
  renewable(): boolean {
    return !!this.homes.logins;
  }

  isPending(provider: Provider, account: string, organizationId = 'org_personal'): boolean {
    const pending = this.pending.get(this.pendingKey(provider, account, organizationId));
    return !!pending && pending.child.exitCode === null && !pending.child.killed;
  }

  /** Abandon a waiting sign-in: its CLI stops and nothing it wrote is kept. */
  cancel(provider: Provider, account: string, organizationId = 'org_personal'): boolean {
    const key = this.pendingKey(provider, account, organizationId);
    const pending = this.pending.get(key);
    if (!pending) return false;
    pending.cancelled = true;
    this.pending.delete(key);
    try { pending.child.kill('SIGTERM'); } catch { /* already gone */ }
    return true;
  }

  /** Start (or report) a login for an account. Returns the device URL to open. */
  async connect(provider: Provider, account: string, opts: LoginOptions = {}, organizationId = 'org_personal'): Promise<LoginResult> {
    const configHome = this.homes.prepareLogin(provider, account, organizationId);
    await this.homes.sync(configHome);
    if (provider === 'opencode' && opts.modelProvider) {
      this.homes.setModelProvider(configHome, opts.modelProvider);
    }
    // Skip only if fully authed with a native credential. A setup-token-only home
    // re-runs login here to UPGRADE to a full, usage-pollable credential (#6).
    if (!opts.force && isFullyAuthed(provider, configHome)) return { provider, account, configHome, status: 'logged_in' };
    const pendingKey = this.pendingKey(provider, account, organizationId);
    const existing = this.pending.get(pendingKey);
    if (existing && existing.child.exitCode === null && existing.prompt?.loginUrl) {
      return { provider, account, configHome, ...existing.prompt, status: 'awaiting_oauth' };
    }
    // A login in the vault (data epoch 6) signs in beside its cache, which is
    // adopted when the CLI finishes; otherwise the CLI writes the home itself.
    const target = this.signInHome(configHome);
    if (target !== configHome) {
      fs.rmSync(target, { recursive: true, force: true });
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    }
    // Antigravity is not on npm: the host fetches its pinned build on first use.
    if (provider === 'antigravity' && this.loginCommand === defaultLoginCommand && !process.env.KARMAX_ANTIGRAVITY_LOGIN_CMD) {
      try { await ensureAntigravityCli(); } catch (error) {
        return { provider, account, configHome, status: 'failed', detail: error instanceof Error ? error.message : String(error) };
      }
    }
    const spec = this.loginCommand(provider, target, opts);
    if (!spec) {
      const detail = provider === 'opencode'
        ? 'OpenCode login requires a model provider and auth method'
        : `no login command for ${provider}`;
      return { provider, account, configHome, status: 'failed', detail };
    }

    let child: ChildProcess;
    try {
      child = spawn(spec.cmd, spec.args, { env: spec.env, stdio: ['pipe', 'pipe', 'pipe'], detached: false });
    } catch (e) {
      return { provider, account, configHome, status: 'failed', detail: `could not launch ${spec.cmd}: ${String((e as Error).message ?? e)}` };
    }
    let settle!: (outcome: SignInOutcome) => void;
    const pending: PendingSignIn = {
      child,
      forced: opts.force,
      ...(opts.expect ? { expect: opts.expect } : {}),
      ...(opts.by ? { by: opts.by } : {}),
      done: new Promise<SignInOutcome>((resolve) => { settle = resolve; }),
    };
    this.outcomes.delete(pendingKey);
    this.pending.set(pendingKey, pending);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (this.pending.get(pendingKey)?.child === child) this.pending.delete(pendingKey);
      void (async () => {
        const outcome = pending.cancelled ? { status: 'failed' as const, reason: 'the sign-in was abandoned' }
          : pending.settled ?? await this.checkedAdopt({ provider, account, organizationId, configHome, home: target, pending });
        this.outcomes.set(pendingKey, { ...outcome, at: Date.now() });
        settle(outcome);
        this.emitStateChange(provider, account, organizationId, configHome, outcome, pending.by);
      })();
    };
    child.once('exit', finish);
    child.once('error', finish);
    // Keep reading the child after the URL: `claude auth login` / `codex login`
    // write the native credential (`.credentials.json` / `auth.json`) directly, so
    // the account reads as signed-in. If someone overrides back to `setup-token`
    // (which PRINTS a token instead), persist that too so the SDK can use it.
    if (child.pid) {
      // Task-manager registry (dashboard Processes panel): the login CLI runs
      // unsupervised until the user finishes OAuth — visible there, killable if stuck.
      child.once('exit', trackProcess({ pid: child.pid, kind: 'login', label: `${provider} login (${account})`, startedAt: Date.now() }));
    }
    persistTokenWhenPrinted(child, target);
    answerLoginQuestions(child, spec.answers ?? []);
    const prompt = await captureLoginPrompt(child, opts.urlTimeoutMs ?? 8000);
    pending.prompt = parseLoginPrompt(prompt.output);
    child.unref(); // let it keep running while the user completes OAuth
    if (prompt.error) {
      return {
        provider,
        account,
        configHome,
        status: 'failed',
        detail: `could not launch ${spec.cmd}: ${prompt.error.message}`,
      };
    }
    if (pending.prompt.loginUrl) {
      return {
        provider,
        account,
        configHome,
        ...pending.prompt,
        status: 'awaiting_oauth',
      };
    }
    if (!opts.force && !opts.expect && isFullyAuthed(provider, target)) {
      const outcome = await this.checkedAdopt({ provider, account, organizationId, configHome, home: target, pending });
      pending.settled = outcome;
      this.emitStateChange(provider, account, organizationId, configHome, outcome, pending.by);
      return { provider, account, configHome, status: 'logged_in' };
    }
    return { provider, account, configHome, status: 'failed', detail: 'no login URL captured (is the CLI installed?)' };
  }

  /** Return the post-OAuth code to a provider CLI waiting on stdin (Claude). */
  async submitAuthorizationCode(
    provider: Provider,
    account: string,
    code: string,
    organizationId = 'org_personal',
    by?: string,
  ): Promise<LoginResult> {
    const configHome = this.homes.ensure(provider, account, organizationId);
    const target = this.signInHome(configHome);
    const value = code.trim();
    if (!value || value.length > 4096 || /[\r\n\0]/.test(value))
      return { provider, account, configHome, status: 'failed', detail: 'invalid authorization code' };
    const pending = this.pending.get(this.pendingKey(provider, account, organizationId));
    if (!pending?.child.stdin?.writable)
      return { provider, account, configHome, status: 'failed', detail: 'no login is waiting for an authorization code; start it again' };
    // Whoever completes the sign-in in their browser is its signer.
    if (by) pending.by = by;
    pending.child.stdin.end(`${value}\n`);
    // A renewal's account is checked before anything is kept: wait for its verdict.
    if (pending.expect || this.check) {
      const outcome = await Promise.race([pending.done, new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), 30_000).unref(); })]);
      if (!outcome) return { provider, account, configHome, status: 'awaiting_oauth', detail: 'authorization code submitted; waiting for the provider' };
      if (outcome.status === 'adopted') return { provider, account, configHome, status: 'logged_in' };
      return { provider, account, configHome, status: 'failed', detail: outcome.reason };
    }

    const deadline = Date.now() + 10_000;
    // A forced re-auth starts with an old native credential still on disk. Do
    // not mistake that predecessor for proof that the newly-submitted code was
    // accepted; wait for the provider login process to finish.
    while (Date.now() < deadline && pending.child.exitCode == null
      && (pending.forced || !isFullyAuthed(provider, target))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (pending.forced && pending.child.exitCode == null)
      return { provider, account, configHome, status: 'awaiting_oauth', detail: 'authorization code submitted; waiting for the provider' };
    if (pending.forced && pending.child.exitCode !== 0)
      return { provider, account, configHome, status: 'failed', detail: 'the provider rejected the authorization code' };
    if (isFullyAuthed(provider, target)) await this.adopt(configHome);
    if (isFullyAuthed(provider, configHome)) return { provider, account, configHome, status: 'logged_in' };
    if (pending.child.exitCode != null)
      return { provider, account, configHome, status: 'failed', detail: 'the provider rejected the authorization code' };
    return { provider, account, configHome, status: 'awaiting_oauth', detail: 'authorization code submitted; waiting for the provider' };
  }

  status(provider: Provider, account: string, organizationId = 'org_personal'): { provider: Provider; account: string; configHome: string; loggedIn: boolean } {
    const configHome = this.homes.ensure(provider, account, organizationId);
    return { provider, account, configHome, loggedIn: isLoggedIn(provider, configHome) };
  }

  private signInHome(configHome: string): string {
    return this.homes.logins?.pendingHome(configHome) ?? configHome;
  }

  /** A finished sign-in into the vault; a failure is logged, and the next sign-in repeats it. */
  private async adopt(configHome: string): Promise<void> {
    try { await this.homes.logins?.adopt(configHome); }
    catch (error) { console.error(`[login] could not store the sign-in for ${configHome} in the vault:`, error); }
  }

  /**
   * A finished sign-in, through the check (task #1624): which account it
   * names, and for a renewal whether it is the expected one. One that may not
   * be kept is deleted from the pending home before anything reads it, so the
   * login keeps its old credential. Without a pending home (no vault) a
   * renewal cannot be undone, so it is never adopted either.
   */
  private async checkedAdopt(input: { provider: Provider; account: string; organizationId: string; configHome: string; home: string; pending: PendingSignIn }): Promise<SignInOutcome> {
    const { provider, account, organizationId, configHome, home, pending } = input;
    if (!isFullyAuthed(provider, home) && home !== configHome) {
      fs.rmSync(home, { recursive: true, force: true });
      return { status: 'failed', reason: 'the provider did not complete the sign-in' };
    }
    let verdict: Awaited<ReturnType<SignInCheck>> | undefined;
    if (this.check) {
      try { verdict = await this.check({ provider, account, organizationId, configHome, home, ...(pending.expect ? { expect: pending.expect } : {}) }); }
      catch (error) { verdict = { keep: !pending.expect, code: 'unverified', reason: `could not check the account (${error instanceof Error ? error.message : String(error)})` }; }
    } else if (pending.expect) verdict = { keep: false, code: 'unverified', reason: 'this installation cannot check which account a sign-in names' };
    if (verdict && !verdict.keep) {
      if (home !== configHome) fs.rmSync(home, { recursive: true, force: true });
      return { status: 'refused', code: verdict.code ?? 'unverified', reason: verdict.reason ?? 'the sign-in was not kept',
        ...(verdict.identity ? { identity: verdict.identity } : {}) };
    }
    await this.adopt(configHome);
    return { status: 'adopted', ...(verdict?.identity ? { identity: verdict.identity } : {}) };
  }

  private pendingKey(provider: Provider, account: string, organizationId: string): string {
    return JSON.stringify([organizationId, provider, account]);
  }

  private emitStateChange(provider: Provider, account: string, organizationId: string, configHome: string,
    outcome?: SignInOutcome, by?: string): void {
    const state = { provider, account, organizationId, loggedIn: isLoggedIn(provider, configHome),
      ...(outcome ? { outcome } : {}), ...(by ? { by } : {}) };
    for (const listener of this.stateListeners) {
      try {
        void Promise.resolve(listener(state)).catch(() => undefined);
      } catch {
        // Login completion must not crash the long-lived gateway because an
        // observer is shutting down; the next pool refresh/boot reconciles it.
      }
    }
  }
}

/** A provider-issued long-lived token (e.g. Claude setup-token output). */
const TOKEN_RE = /\b(sk-ant-[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{40,}\.[A-Za-z0-9_-]{20,})\b/;

/** Watch the login process output for a printed token and persist it to the home. */
function persistTokenWhenPrinted(child: ChildProcess, home: string): void {
  let buf = '';
  let written = false;
  const onData = (b: Buffer) => {
    if (written) return;
    buf += b.toString();
    const m = buf.match(TOKEN_RE);
    if (m) {
      written = true;
      try {
        // Owner-only: this file holds a plaintext provider credential. The
        // chmod also covers rotation, where the file already exists.
        const file = path.join(home, KARMAX_TOKEN_FILE);
        fs.writeFileSync(file, JSON.stringify({ token: m[1] }), { mode: 0o600 });
        fs.chmodSync(file, 0o600);
      } catch {
        /* home vanished — ignore */
      }
    }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
}

/** Read child output until its browser URL and optional device code appear. */
function captureLoginPrompt(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ output: string; error?: Error }> {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    let spawnError: Error | undefined;
    let settleTimer: NodeJS.Timeout | undefined;
    const result = () => {
      return {
        output: buf,
        ...(spawnError ? { error: spawnError } : {}),
      };
    };
    const finish = () => {
      if (done) return;
      done = true;
      if (settleTimer) clearTimeout(settleTimer);
      resolve(result());
    };
    const onData = (b: Buffer) => {
      buf += b.toString();
      if (parseLoginPrompt(buf).loginUrl && !settleTimer) {
        // A device code may be printed immediately after the URL in another
        // chunk. Briefly settle so the browser receives both.
        settleTimer = setTimeout(finish, 150);
        settleTimer.unref();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', (error) => {
      spawnError = error;
      finish();
    });
    // 'exit' can arrive before the last output is read; 'close' means stdout
    // and stderr are drained. A helper that keeps the pipe open gets a bounded
    // grace after the login process itself has exited.
    child.once('close', finish);
    child.once('exit', () => setTimeout(finish, 1000));
    setTimeout(finish, timeoutMs).unref();
  });
}

/** Answer each of a CLI's known questions once, when it asks it. */
function answerLoginQuestions(child: ChildProcess, answers: Array<{ when: RegExp; input: string }>): void {
  if (!answers.length) return;
  let seen = '';
  let pending = answers;
  const onData = (chunk: Buffer) => {
    seen = `${seen}${stripAnsi(chunk.toString())}`.slice(-4000);
    const asked = pending.filter((answer) => answer.when.test(seen));
    if (!asked.length) return;
    pending = pending.filter((answer) => !asked.includes(answer));
    seen = '';
    for (const answer of asked) { try { child.stdin?.write(answer.input); } catch { /* the CLI exited */ } }
    if (!pending.length) { child.stdout?.off('data', onData); child.stderr?.off('data', onData); }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
}

/** Parse ANSI-decorated provider prompts without coupling the UI to CLI output. */
export function parseLoginPrompt(output: string): Pick<LoginResult, 'loginUrl' | 'verificationCode' | 'requiresCode'> {
  const text = stripAnsi(output);
  const loginUrl = text.match(/https?:\/\/[^\s'"]+/)?.[0];
  const directCode = text.match(/(?:enter|user(?:_| )?)\s*code\s*[:=]\s*([A-Z0-9][A-Z0-9-]{3,})/i)?.[1];
  const deviceCode = text.match(/(?:one-time|verification|device)\s+code[\s\S]{0,160}?\b([A-Z0-9]{4,}(?:-[A-Z0-9]{3,})+)\b/i)?.[1];
  const verificationCode = directCode ?? deviceCode;
  return {
    ...(loginUrl ? { loginUrl } : {}),
    ...(verificationCode ? { verificationCode } : {}),
    ...(/paste (?:the )?(?:authorization )?code|paste code here/i.test(text) ? { requiresCode: true } : {}),
  };
}
