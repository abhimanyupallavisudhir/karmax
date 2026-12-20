/**
 * Renewing a subscription login's sign-in in a person's own browser (task
 * #1624; wiki features/model-logins § Renewing in the person's browser):
 * the `renew_model_login` tool of the store automation "Sign back in to Claude
 * before it expires".
 *
 * Every safety check is the server's, so the agent only clicks:
 * - the login must be one whose claude.ai account tavya knows (account id and
 *   claude.ai organization, `model_login_accounts`), renewed in the browser of
 *   the person who signed it in (else the task's person, and the card says so);
 * - that person allows it on one card naming the account; Deny changes nothing;
 * - the sign-in is tavya's own (`LoginManager.connect`, the same start and code
 *   exchange a person uses), with `expect`: a sign-in naming any other account,
 *   or one whose account cannot be read, is thrown away and the login keeps its
 *   credential (`LoginManager.checkedAdopt`);
 * - the code Claude returns is read by tavya from the page's address
 *   (`capture`, called by PersonBrowser), never shown to the agent, logged or
 *   put in an event (`scrubSignInCodes` on everything the browser returns).
 */
import type { Store } from '../store/db.js';
import type { McpElicitations } from './mcp-elicitations.js';
import type { LoginResult, LoginOptions, SignInOutcome } from '../autonomy/login.js';
import type { Provider } from '../domain/types.js';
import type { PersonBrowser, BrowserAnswer } from './person-browser.js';
import { access } from './person-browser.js';
import { possessive } from '../domain/personal-items.js';
import { MODEL_LOGIN_PREFIX } from '../autonomy/model-logins.js';
import { RENEWAL_MS, RENEWAL_SITES, claudeAccountLabel, parseRenewal, renewalKey, signInCodeFrom, type RenewalState } from '../domain/model-login-sign-in.js';

/** What the renewal needs of the login manager (src/autonomy/login.ts). */
export interface RenewalLogins {
  connect(provider: Provider, account: string, opts: LoginOptions, organizationId: string): Promise<LoginResult>;
  submitAuthorizationCode(provider: Provider, account: string, code: string, organizationId: string, by?: string): Promise<LoginResult>;
  lastOutcome(provider: Provider, account: string, organizationId: string): (SignInOutcome & { at: number }) | undefined;
  isPending(provider: Provider, account: string, organizationId: string): boolean;
  renewable(): boolean;
  cancel(provider: Provider, account: string, organizationId: string): boolean;
}

export interface RenewalDeps {
  store: Store;
  login: RenewalLogins;
  browser: PersonBrowser;
  elicitations(): McpElicitations | undefined;
  /** Is this person's browser connected to tavya? */
  online(userId: string): boolean;
  consoleHosts(): string[];
}

export type RenewAnswer = BrowserAnswer
  | { status: 'opened'; page_id?: number; account: string; next: string }
  | { status: 'authorize'; page_id?: number; reason: string }
  | { status: 'renewed'; account: string };

/** Providers whose sign-in can be renewed this way (the event and tool are provider-neutral). */
const RENEWABLE = new Set(['claude']);

const refused = (code: string, reason: string): RenewAnswer => ({ status: 'refused', code, reason });

/** A login handle's parts: `model-login:<organization>:<provider>:<account>`. */
export function parseLoginHandle(handle: string): { organizationId: string; provider: string; account: string } | undefined {
  if (!handle.startsWith(MODEL_LOGIN_PREFIX)) return undefined;
  const [organizationId, provider, ...rest] = handle.slice(MODEL_LOGIN_PREFIX.length).split(':');
  const account = rest.join(':');
  return organizationId && provider && account ? { organizationId, provider, account } : undefined;
}

export class ModelLoginRenewals {
  constructor(private deps: RenewalDeps) {}

  /** The task's renewal in progress, if any (PersonBrowser's hook). */
  async active(taskId: string): Promise<RenewalState | undefined> {
    return parseRenewal(await this.deps.store.kvGet(renewalKey(taskId)));
  }

  /**
   * `renew_model_login` for a task's agent: the first call asks the card, then
   * opens the sign-in; later calls report where it stands.
   */
  async renew(input: { taskId: string; role: string; token: string; login: string; signal?: AbortSignal }): Promise<RenewAnswer> {
    const { store } = this.deps;
    const task = await store.getTask(input.taskId);
    if (!task) return refused('bad_request', 'No such task');
    const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    const handle = input.login.trim();
    const parts = parseLoginHandle(handle);
    if (!parts || parts.organizationId !== organizationId) return refused('not_found', `No login ${handle} in this organization (pass the event's subject, model-login:…).`);
    if (!RENEWABLE.has(parts.provider)) return refused('unavailable', `Only Claude sign-ins can be renewed this way so far; ${parts.provider} needs a person to sign it in again in Settings → Agents.`);
    const provider = parts.provider as Provider;
    if (!this.deps.login.renewable())
      return refused('unavailable', 'This installation keeps logins outside the vault, so a wrong account could not be thrown away: a person signs it in again in Settings → Agents.');
    const record = await store.modelLoginAccount(handle);
    const account = record?.accountId && record.accountOrganizationId
      ? { accountId: record.accountId, organizationId: record.accountOrganizationId, email: record.accountEmail, organizationName: record.accountOrganizationName }
      : undefined;
    if (!account) return refused('unknown_account', `tavya does not know which claude.ai account ${parts.account} belongs to, so it cannot check a new sign-in. `
      + 'A person must sign it in again in Settings → Agents (then it can be renewed automatically).');
    const label = claudeAccountLabel(account);

    const current = await this.active(task.id);
    if (current && current.handle !== handle) return refused('busy', `This task is renewing ${current.account}; finish that first.`);
    if (current) return this.progress(current, label, input, (await store.userDisplayName(current.owner)) ?? 'The person');
    await this.abandonStale(task.id);

    const person = await store.taskPersonUserId(task.id);
    const signer = record?.signedInBy?.replace(/^user:/, '');
    const owner = signer && (await store.hasOrganizationMembershipAsync(organizationId, signer)) ? signer : person;
    if (!owner) return refused('no_person', 'Nobody signed this login in that is still in the organization, and this task acts for nobody.');
    const ownerName = (await store.userDisplayName(owner)) ?? 'The person';
    if (!this.deps.online(owner))
      return refused('offline', await this.deps.browser.offlineText(owner, ownerName, task.id));
    if (this.deps.login.isPending(provider, parts.account, organizationId))
      return refused('busy', `Someone is signing ${parts.account} in right now; nothing to do.`);

    // The one card: the person whose browser it is allows it (never their Authorizer).
    const elicitations = this.deps.elicitations();
    if (!elicitations) return refused('unavailable', 'tavya cannot ask the person here (no vault).');
    const message = owner === signer
      ? `Sign back in to Claude as **${label}**? Opens claude.ai in your browser.`
      : `Sign back in to Claude as **${label}**, in your browser? Who signed it in isn’t recorded.`;
    const outcome = await elicitations.ask({
      organizationId, projectId: task.projectId, taskId: task.id, role: input.role,
      source: { kind: 'browser', connectionId: `browser-signin:${owner}`, label: `${possessive(ownerName)} browser`, server: 'claude.ai',
        accountId: `browser:${owner}:claude.ai` },
      deciders: { userId: owner }, tool: 'renew_model_login', args: { kind: 'signin', login: handle, account: account.accountId },
      params: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
      policy: 'ask',
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if ('waiting' in outcome) return { status: 'waiting', card: outcome.waiting.id, reason: outcome.waiting.text };
    if (outcome.answer.action !== 'accept')
      return refused('declined', `${ownerName} said no. Nothing changed: end this run without retrying.`);
    return this.start({ task: { id: task.id }, organizationId, handle, provider, account: parts.account, owner, ownerName,
      expect: { accountId: account.accountId, organizationId: account.organizationId }, email: account.email, label, input });
  }

  /** Allowed: tavya's own sign-in, opened in the person's browser. */
  private async start(s: { task: { id: string }; organizationId: string; handle: string; provider: Provider; account: string; owner: string; ownerName: string;
    expect: { accountId: string; organizationId: string }; email?: string; label: string; input: { taskId: string; role: string; token: string; signal?: AbortSignal } }): Promise<RenewAnswer> {
    const { store, browser } = this.deps;
    // The consent page's site, for this renewal's pages only: put back when it ends.
    const settings = await browser.settings(s.owner);
    const allowed: string[] = [];
    for (const site of RENEWAL_SITES) {
      const verdict = access(settings, `https://${site}/`, this.deps.consoleHosts());
      if (verdict.access === 'blocked')
        return refused('blocked', `${s.ownerName} blocked ${site} for agents in their browser: they can sign ${s.account} in themselves in Settings → Agents.`);
      // Allowed already or not: a sign-in site may ask on its own row, and the card stands for that too.
      allowed.push(site);
    }
    const started = await this.deps.login.connect(s.provider, s.account,
      { force: true, expect: s.expect, by: `user:${s.owner}`, ...(s.email ? { email: s.email } : {}) }, s.organizationId);
    if (started.status !== 'awaiting_oauth' || !started.loginUrl) {
      this.deps.login.cancel(s.provider, s.account, s.organizationId);
      return refused('failed', `Claude’s sign-in did not start${started.detail ? ` (${started.detail})` : ''}. Try again later.`);
    }
    // Allow once for this task, as a site card's: the person's own settings are not changed.
    const granted = await browser.grantRenewalSites(s.owner, s.task.id, allowed);
    const state: RenewalState = { handle: s.handle, organizationId: s.organizationId, provider: s.provider, account: s.account, owner: s.owner,
      startedAt: Date.now(), allowed: granted, loginUrl: started.loginUrl };
    await store.kvSet(renewalKey(s.task.id), JSON.stringify(state));
    return this.openPage(state, s.label, s.ownerName, s.input);
  }

  /**
   * The renewal's page, opened in the person's browser. A browser that dropped before it opened keeps the renewal (its
   * Allow stands, up to RENEWAL_MS): the task waits for that browser, and the next call opens it without a second card.
   */
  private async openPage(state: RenewalState, label: string, ownerName: string,
    input: { taskId: string; role: string; token: string; signal?: AbortSignal }, retried = false): Promise<RenewAnswer> {
    const { store, browser } = this.deps;
    const opened = await browser.openRenewalPage({ taskId: input.taskId, role: input.role, token: input.token, url: state.loginUrl!,
      owner: state.owner, ...(input.signal ? { signal: input.signal } : {}) });
    // Dropped while it opened and back already: opened once more (a page, nothing done on it; at worst a second tab).
    if (opened.status === 'refused' && opened.code === 'reconnected' && !retried) return this.openPage(state, label, ownerName, input, true);
    if (opened.status === 'refused' && (opened.code === 'offline' || opened.code === 'reconnected')) return this.waitForBrowser(state, ownerName, input.taskId);
    if (opened.status !== 'done') {
      await this.end(input.taskId, state);
      return opened.status === 'refused' ? refused(String(opened.code), String(opened.reason)) : refused('failed', 'The sign-in page did not open.');
    }
    const pageId = typeof opened.page_id === 'number' ? opened.page_id : undefined;
    const { loginUrl: _opened, ...kept } = state;
    await store.kvSet(renewalKey(input.taskId), JSON.stringify({ ...kept, ...(pageId !== undefined ? { pageId } : {}) }));
    return { status: 'opened', ...(pageId !== undefined ? { page_id: pageId } : {}), account: label,
      next: `In ${possessive(ownerName)} browser (person_browser with page_id ${pageId ?? '(just opened)'} on every call): take_snapshot. If it shows Claude’s consent page for ${label}, click its Authorize button, `
        + 'then call renew_model_login again. If it shows another account, a sign-in form, or anything else, stop: do not type or click anything there.' };
  }

  /** The signer's browser dropped mid-renewal: truthful (last seen, likely cause), the task woken when it is back, nothing asked again. */
  private async waitForBrowser(state: RenewalState, ownerName: string, taskId: string): Promise<RenewAnswer> {
    const offline = await this.deps.browser.offlineText(state.owner, ownerName, taskId);
    const left = Math.max(1, Math.round((state.startedAt + RENEWAL_MS - Date.now()) / 60_000));
    return refused('offline', `${offline} The renewal stays open for ${left} more min and ${ownerName}’s Allow stands: when you are woken, call renew_model_login again `
      + '(no second card). Do not ask them in a message.');
  }

  /** A renewal under way: its outcome, or what it waits for. */
  private async progress(state: RenewalState, label: string, input: { taskId: string; role: string; token: string; signal?: AbortSignal },
    ownerName: string): Promise<RenewAnswer> {
    const provider = state.provider as Provider;
    const finished = this.deps.login.lastOutcome(provider, state.account, state.organizationId);
    if (finished && finished.at >= state.startedAt) return this.finish(input.taskId, state, finished, label);
    // Its browser away before the code came back: said as it is (not "Waiting for Authorize"), the task woken when it is back.
    if (!state.submittedAt && !this.deps.online(state.owner) && this.deps.login.isPending(provider, state.account, state.organizationId))
      return this.waitForBrowser(state, ownerName, input.taskId);
    // Allowed, but the browser dropped before its page opened: open it now.
    if (state.pageId === undefined && state.loginUrl && this.deps.login.isPending(provider, state.account, state.organizationId))
      return this.openPage(state, label, ownerName, input);
    if (!state.submittedAt) {
      // The page may be on Claude's code page already (its address carries the code).
      for (const url of await this.deps.browser.pageUrls(state.owner, input.taskId)) if (await this.capture(input.taskId, url)) break;
    }
    const after = this.deps.login.lastOutcome(provider, state.account, state.organizationId);
    if (after && after.at >= state.startedAt) return this.finish(input.taskId, state, after, label);
    if (!this.deps.login.isPending(provider, state.account, state.organizationId)) {
      // Kept while tavya restarted (the outcome is in memory only): the record says so.
      const record = await this.deps.store.modelLoginAccount(state.handle);
      await this.end(input.taskId, state);
      if (record?.signedInAt && record.signedInAt >= state.startedAt) return { status: 'renewed', account: label };
      return refused('failed', 'Claude’s sign-in stopped before it finished. Nothing changed; try again later.');
    }
    const fresh = await this.active(input.taskId);
    if (fresh?.submittedAt) return { status: 'authorize', ...(state.pageId !== undefined ? { page_id: state.pageId } : {}), reason: 'Claude is checking the sign-in: call again in a minute.' };
    return { status: 'authorize', ...(state.pageId !== undefined ? { page_id: state.pageId } : {}),
      reason: `Waiting for Authorize on Claude’s consent page (page ${state.pageId ?? '?'}): take_snapshot, check it names ${label}, click Authorize, then call again.` };
  }

  private async finish(taskId: string, state: RenewalState, outcome: SignInOutcome, label: string): Promise<RenewAnswer> {
    await this.end(taskId, state);
    if (outcome.status === 'adopted') return { status: 'renewed', account: label };
    if (outcome.status === 'refused' && outcome.code === 'mismatch')
      return refused('mismatch', `${outcome.reason}. Stop: tell the person which account their browser is signed in to; never sign in another one.`);
    if (outcome.status === 'refused') return refused('unverified', `${outcome.reason}. Nothing changed; try again later.`);
    return refused('failed', `${outcome.reason}. Nothing changed; try again later.`);
  }

  /**
   * A page of the task's renewal reached `url`: when it is Claude's code page,
   * tavya hands its code to the sign-in (once) and closes the page. True if it
   * was. Called by PersonBrowser with what the browser reported, before the
   * agent sees anything.
   */
  async capture(taskId: string, url: unknown): Promise<boolean> {
    const code = signInCodeFrom(url);
    if (!code) return false;
    const { store } = this.deps;
    const raw = await store.kvGet(renewalKey(taskId));
    const state = parseRenewal(raw);
    if (!state || state.submittedAt) return !!state;
    if (!(await store.kvCompareAndSet(renewalKey(taskId), raw, JSON.stringify({ ...state, submittedAt: Date.now() })))) return true;
    await this.deps.login.submitAuthorizationCode(state.provider as Provider, state.account, code, state.organizationId, `user:${state.owner}`)
      .catch(() => undefined);
    if (state.pageId !== undefined) await this.deps.browser.closePage(state.owner, taskId, state.pageId).catch(() => undefined);
    return true;
  }

  /** A renewal over: its sign-in stopped if still waiting, its sites put back, its record gone. */
  private async end(taskId: string, state: RenewalState): Promise<void> {
    const provider = state.provider as Provider;
    if (this.deps.login.isPending(provider, state.account, state.organizationId)) this.deps.login.cancel(provider, state.account, state.organizationId);
    if (state.allowed.length) await this.deps.browser.revokeRenewalSites(state.owner, taskId, state.allowed).catch(() => undefined);
    await this.deps.store.kvDelete(renewalKey(taskId));
  }

  private async abandonStale(taskId: string): Promise<void> {
    const raw = await this.deps.store.kvGet(renewalKey(taskId));
    if (!raw) return;
    try { await this.end(taskId, JSON.parse(raw) as RenewalState); } catch { await this.deps.store.kvDelete(renewalKey(taskId)); }
  }

  /** Renewals left open longer than RENEWAL_MS (a run that stopped): ended, sites put back. */
  async sweep(now = Date.now()): Promise<number> {
    let ended = 0;
    for (const row of await this.deps.store.kvEntries('model-login-renewal:')) {
      let state: RenewalState | undefined;
      try { state = JSON.parse(row.value) as RenewalState; } catch { /* unreadable */ }
      if (state && now - state.startedAt < RENEWAL_MS) continue;
      const taskId = row.key.slice('model-login-renewal:'.length);
      if (state) await this.end(taskId, state).catch(() => undefined);
      else await this.deps.store.kvDelete(row.key);
      ended++;
    }
    return ended;
  }
}
