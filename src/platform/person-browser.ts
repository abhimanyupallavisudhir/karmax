/**
 * Agents in a person's own browser (wiki features/browser-extension): who may
 * use whose browser, on which sites, which actions ask first, the person's
 * Stop, and the log of what each task did where.
 *
 * The browser is a person's own item (wiki features/personal-items): their own
 * tasks use it as its sharing says; anyone else's task asks them (or the Authorizer
 * they chose), and organization admins never decide — they can only turn the
 * feature off for their organization. Sites are open unless the person chose
 * otherwise; sensitive ones are asked about even under a broader allow. The
 * step that commits money and security or identity changes ask on a card in
 * the task; sending, posting, deleting and uploading ask on sensitive sites,
 * and elsewhere only if the person chose so (`ordinaryActions`). Who answers the cards is the person's own choice (`answeredBy`: they,
 * their Authorizer except on sensitive sites, or their Authorizer everywhere;
 * spending always them), each card keeping the route it was given; the
 * Authorizer's decisions are listed for the person. The same cards an app's questions use
 * (`McpElicitations`, source kind `browser`), so they reach the person's
 * to-do list, For me and push, wait for them, and wake the agent.
 *
 * Settings and the log live in kv per person; the sockets in `BrowserHub`.
 */
import { getDomain } from 'tldts';
import type { Store } from '../store/db.js';
import type { BrowserHub, BrowserResult } from '../gateway/browser-hub.js';
import type { McpElicitation, McpElicitations } from './mcp-elicitations.js';
import type { ElicitAction } from '../mcp/elicitation.js';
import { actionAsks, sensitive, siteAccess, siteRule, type SiteAccess, type SitePolicyRule } from '../../browser-extension/lib/policy.js';
import { CONSEQUENCES, RULES, judgeReported, reportedWhy } from '../../browser-extension/lib/classify.js';
import sites from '../../browser-extension/lib/sites.json' with { type: 'json' };
import { DEFAULT_SHARING, normalizeSharing, possessive, sharingShows, type PersonalSharing } from '../domain/personal-items.js';
import { untrustedBlock } from '../domain/untrusted.js';
import { ValidationError } from './errors.js';
import { featureEnabled } from './early-access.js';
import { readAvatarCall } from './avatar-decisions.js';
import { PERSON_BROWSER_ACTIONS } from '../domain/person-browser-tool.js';
import { RENEWAL_SITES, namesSignInCallback, scrubSignInCodes, signInCodeFrom, type RenewalState } from '../domain/model-login-sign-in.js';

export const PERSON_BROWSER_FLAG = 'person-browser';
export const BROWSER_CLIENT_ID = 'tavya-browser';
export const BROWSER_ACTIONS = PERSON_BROWSER_ACTIONS;
export type BrowserAction = typeof BROWSER_ACTIONS[number];
export type Consequence = keyof typeof CONSEQUENCES;
export const CONSEQUENCE_KINDS = Object.keys(CONSEQUENCES) as Consequence[];

const settingsKey = (userId: string) => `person-browser:settings:${userId}`;
const grantKey = (owner: string, taskId: string) => `person-browser:grant:${owner}:${taskId}`;
const taskOwnerKey = (taskId: string) => `person-browser:task-owner:${taskId}`;
const logPrefix = (userId: string) => `person-browser:log:${userId}:`;
/** A task's last unanswered ask in the log: its answer's row replaces it, so one action is one row. */
const askedKey = (userId: string, taskId: string) => `person-browser:asked:${userId}:${taskId}`;
const deviceKey = (grantId: string) => `person-browser:device:${grantId}`;
export const organizationSettingKey = (organizationId: string) => `person-browser:organization:${organizationId}`;
/** The Authorizer's decisions on a person's browser cards, newest last by key. */
const decisionPrefix = (userId: string) => `person-browser:authorizer:${userId}:`;
const LOG_KEPT = 500;
/** How long one command may take in the browser (a page load, wait_for's longest wait). */
const COMMAND_MS = 75_000;

/**
 * Who answers agents' requests in a person's browser (to use it, a site, an
 * action): `me` (default), `authorizer-except-sensitive` (their Authorizer,
 * but sites.json's sensitive categories stay theirs: email, banking, payments,
 * password managers, government, sign-in, tax, health), `authorizer` (every site).
 * Spending is theirs whatever it says. Only the person widens it.
 */
export const BROWSER_ANSWERERS = ['me', 'authorizer-except-sensitive', 'authorizer'] as const;
export type BrowserAnsweredBy = typeof BROWSER_ANSWERERS[number];

export interface BrowserSettings {
  sharing: PersonalSharing;
  /** Who answers its cards (absent: `me`). The per-site `approvals: 'avatar'` still gives that site's actions to the Authorizer. */
  answeredBy?: BrowserAnsweredBy;
  /** Sites nobody decided on: allow (default since 2026-12-17; person-browser-migration.ts kept earlier users on ask), or ask first.
   *  Sensitive sites ask either way, until allowed per site. */
  otherSites: 'ask' | 'allow';
  /** Sending, posting, deleting and uploading on ordinary sites: run without a card (default since 2026-12-18;
   *  person-browser-migration.ts kept earlier users on ask), or ask first. Money and security changes ask either
   *  way, and these four on sensitive sites. A plain per-person value: one migration maps it. */
  ordinaryActions: 'ask' | 'allow';
  sites: Record<string, SitePolicyRule>;
  /** One click stopped every agent in every one of their browsers. */
  stopped?: { by: string; at: number };
}
const DEFAULT_SETTINGS: BrowserSettings = { sharing: { ...DEFAULT_SHARING }, otherSites: 'allow', ordinaryActions: 'allow', sites: {} };
/** A payment card's approval covers the rest of that checkout (its other card fields, its Pay) for this long. */
const CHECKOUT_MS = 15 * 60_000;
/** A spend the person approved covers one click that pays on its site within this long of being asked. */
const SPEND_COVERS_MS = 2 * 60 * 60_000;
/** …when the page's total is at most this much above it. */
const SPEND_MARGIN = 1.1;
/** An intent the person already approved in a task on a site (today only `checkout`: one card per checkout). */
const intentKey = (owner: string, taskId: string, site: string, intent: 'checkout') => `person-browser:intent:${owner}:${taskId}:${site}:${intent}`;
const spendUsedKey = (spendId: string) => `person-browser:spend-used:${spendId}`;

/** One decision the person's Authorizer made on a card of their browser: who, when, what, in which task. */
export interface BrowserAuthorizerDecision {
  ts: number; cardId: string; taskId: string; taskNum?: number; projectId?: string; organizationId?: string;
  kind: 'share' | 'site' | 'action'; site: string;
  /** The card's question, as it asked (plain text, ≤ 300 characters). */
  question: string;
  answer: 'allowed' | 'declined';
  /** The Authorizer (its id), and the task it decided in, with its one-sentence reason. */
  avatarId: string; decisionTaskId?: string; reason?: string;
}

export interface BrowserLogEntry {
  ts: number; taskId: string; taskNum?: number; projectId?: string; organizationId?: string;
  /** Whose task it was (when not the browser's owner's own). */
  personUserId?: string;
  site: string; action: string; kind?: Consequence;
  /** An action the person was asked about: what its card named (“Place order”, ≤ 80 characters). Never other page text. */
  target?: string;
  /** The spend the person approved that this payment used instead of a card (its id). */
  spend?: string;
  outcome: 'done' | 'approved' | 'asked' | 'refused' | 'failed' | 'declined';
}

/** What the agent is told. */
export type BrowserAnswer = { status: 'done' } & Record<string, unknown>
  | { status: 'refused'; code: string; reason: string } & Record<string, unknown>
  | { status: 'waiting'; card: string; reason: string };

export interface PersonBrowserDeps {
  store: Store;
  hub: BrowserHub;
  elicitations(): McpElicitations | undefined;
  /** The Authorizer a person chose, for a card routed to it (api.elicitationAvatar). */
  avatar?(token: string, taskId: string, account: { ownerId: string; label: string }): { judge(): Promise<string | undefined>; call(record: McpElicitation): Promise<boolean> };
  /** tavya's own hosts: never open to agents. */
  consoleHosts(): string[];
}

/** The public suffix list's registrable domain; the host for anything else. */
export const siteOf = (host: string) => getDomain(host, { allowPrivateDomains: true }) ?? host;

export function access(settings: Pick<BrowserSettings, 'sites' | 'otherSites'>, url: string, consoleHosts: string[]): SiteAccess {
  return siteAccess(sites, settings, url, { consoleHosts, siteOf });
}

/** A renewal of a model login in progress (src/platform/model-login-renewal.ts): its card covers its own pages. */
export interface RenewalHooks {
  active(taskId: string): Promise<RenewalState | undefined>;
  /** Claude's code page reached: tavya takes the code (true when `url` was it). */
  capture(taskId: string, url: unknown): Promise<boolean>;
}

/** Claude's consent page (RENEWAL_SITES) or its code page: what a renewal's page may show. */
function renewalPageUrl(url: string): boolean {
  if (namesSignInCallback(url)) return true;
  try { return RENEWAL_SITES.includes(siteOf(new URL(url).hostname)); } catch { return false; }
}

/** What an agent is told instead of Claude's code page, which it never sees. */
const CODE_PAGE_NOTE = 'That page is Claude’s sign-in code page: tavya took the code itself, and agents never see it. Call renew_model_login for the result.';

class Refused extends Error {
  constructor(readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

export class PersonBrowser {
  constructor(private deps: PersonBrowserDeps) {}

  private renewals?: RenewalHooks;
  setRenewals(hooks: RenewalHooks | undefined): void { this.renewals = hooks; }

  /** The addresses of a task's pages in a person's browser (server-side only: never shown as they are). */
  async pageUrls(userId: string, taskId: string): Promise<string[]> {
    const result = await this.deps.hub.command(userId, { taskId, name: 'list_pages', args: {}, task: { id: taskId } }, COMMAND_MS);
    const pages = result.ok && Array.isArray(result.data.pages) ? result.data.pages as Array<{ url?: unknown }> : [];
    return pages.map((page) => String(page.url ?? '')).filter(Boolean);
  }

  async closePage(userId: string, taskId: string, pageId: number): Promise<void> {
    await this.deps.hub.command(userId, { taskId, pageId, name: 'close_page', args: { page_id: pageId }, task: { id: taskId } }, COMMAND_MS);
  }

  /** Forget a site's rule if `by` set it (a renewal putting back what it allowed). */
  async unsetSite(userId: string, siteInput: string, by: string): Promise<void> {
    const site = normalizeSite(siteInput);
    if ((await this.settings(userId)).sites[site]?.by !== by) return;
    await this.change(userId, (settings) => { if (settings.sites[site]?.by === by) delete settings.sites[site]; });
  }

  // ── settings ─────────────────────────────────────────────────────────────
  async settings(userId: string): Promise<BrowserSettings> {
    const raw = await this.deps.store.kvGet(settingsKey(userId));
    if (!raw) return structuredClone(DEFAULT_SETTINGS);
    try {
      const value = JSON.parse(raw) as Partial<BrowserSettings>;
      return { sharing: normalizeSharing(value.sharing), otherSites: value.otherSites === 'ask' ? 'ask' : 'allow',
        ordinaryActions: value.ordinaryActions === 'ask' ? 'ask' : 'allow', sites: value.sites ?? {},
        ...(value.answeredBy && value.answeredBy !== 'me' && BROWSER_ANSWERERS.includes(value.answeredBy) ? { answeredBy: value.answeredBy } : {}),
        ...(value.stopped ? { stopped: value.stopped } : {}) };
    } catch { return structuredClone(DEFAULT_SETTINGS); }
  }

  private async change(userId: string, edit: (settings: BrowserSettings) => void): Promise<BrowserSettings> {
    const key = settingsKey(userId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await this.deps.store.kvGet(key);
      const settings = await this.settings(userId);
      edit(settings);
      if (await this.deps.store.kvCompareAndSet(key, raw, JSON.stringify(settings))) {
        this.deps.hub.broadcast(userId, { type: 'policy', policy: this.policyFor(settings) });
        return settings;
      }
    }
    throw new Error('Your browser settings changed meanwhile; try again');
  }

  /** What an extension enforces: the sites, other sites, and whether agents are stopped. */
  policyFor(settings: BrowserSettings) {
    return { sites: settings.sites, otherSites: settings.otherSites, ordinaryActions: settings.ordinaryActions, stopped: !!settings.stopped };
  }

  /**
   * A site's rule, set by the person (their session, CLI, or their extension).
   * `access: 'ask'` forgets the rule. `by`: who, for the log of who allowed what.
   * An agent acting for them may only block (`narrowOnly`).
   */
  async setSite(userId: string, siteInput: string, rule: Omit<Partial<SitePolicyRule>, 'access'> & { access: 'allowed' | 'blocked' | 'ask' }, by: string,
    { narrowOnly = false }: { narrowOnly?: boolean } = {}): Promise<BrowserSettings> {
    const site = normalizeSite(siteInput);
    if (access({ sites: {}, otherSites: 'ask' }, `https://${site.replace(/:\d+$/, '')}/`, this.deps.consoleHosts()).category === 'tavya')
      throw new ValidationError(`${site} is tavya itself: agents never use it`);
    if (!['allowed', 'blocked', 'ask'].includes(rule.access)) throw new ValidationError('access must be allowed, blocked or ask');
    if (rule.approvals !== undefined && rule.approvals !== 'me' && rule.approvals !== 'avatar') throw new ValidationError('approvals must be me or avatar');
    return this.change(userId, (settings) => {
      const prior = settings.sites[site];
      if (narrowOnly) {
        const widens = rule.access === 'allowed' && prior?.access !== 'allowed'
          || (rule.approvals === 'avatar' && prior?.approvals !== 'avatar') || (rule.downloads && !prior?.downloads) || (rule.uploads && !prior?.uploads)
          || (rule.access === 'ask' && prior?.access === 'blocked');
        if (widens) throw new ValidationError('Only the person can allow a site, or let it do more');
      }
      if (rule.access === 'ask') { delete settings.sites[site]; return; }
      settings.sites[site] = { access: rule.access, ...(rule.approvals === 'avatar' ? { approvals: 'avatar' } : {}),
        ...(rule.downloads ?? prior?.downloads ? { downloads: true } : {}), ...(rule.uploads ?? prior?.uploads ? { uploads: true } : {}), by, at: Date.now() };
      if (rule.downloads === false) delete settings.sites[site]!.downloads;
      if (rule.uploads === false) delete settings.sites[site]!.uploads;
    });
  }

  async setOtherSites(userId: string, value: 'ask' | 'allow', { narrowOnly = false } = {}): Promise<BrowserSettings> {
    if (value !== 'ask' && value !== 'allow') throw new ValidationError('otherSites must be ask or allow');
    if (narrowOnly && value === 'allow') throw new ValidationError('Only the person can allow sites they have not decided on');
    return this.change(userId, (settings) => { settings.otherSites = value; });
  }

  /** Sending, posting, deleting and uploading on ordinary sites: `allow` (no card) or `ask`. An agent acting for them may only choose ask. */
  async setOrdinaryActions(userId: string, value: unknown, { narrowOnly = false } = {}): Promise<BrowserSettings> {
    if (value !== 'ask' && value !== 'allow') throw new ValidationError('ordinaryActions must be ask or allow');
    if (narrowOnly && value === 'allow') throw new ValidationError('Only the person can let agents act on ordinary sites without asking');
    return this.change(userId, (settings) => { settings.ordinaryActions = value; });
  }

  /**
   * Who answers the person's browser cards from now on (`BROWSER_ANSWERERS`).
   * Cards already asked keep their route. An agent acting for them may only
   * narrow it (`narrowOnly`): back towards `me`.
   */
  async setAnsweredBy(userId: string, value: unknown, { narrowOnly = false }: { narrowOnly?: boolean } = {}): Promise<BrowserSettings> {
    const next = BROWSER_ANSWERERS.find((choice) => choice === value);
    if (!next) throw new ValidationError(`answeredBy must be one of ${BROWSER_ANSWERERS.join(', ')}`);
    return this.change(userId, (settings) => {
      const prior = settings.answeredBy ?? 'me';
      if (narrowOnly && BROWSER_ANSWERERS.indexOf(next) > BROWSER_ANSWERERS.indexOf(prior))
        throw new ValidationError('Only the person can let their Authorizer answer more of their browser’s requests');
      if (next === 'me') delete settings.answeredBy; else settings.answeredBy = next;
    });
  }

  async setSharing(userId: string, sharing: unknown): Promise<BrowserSettings> {
    return this.change(userId, (settings) => { settings.sharing = normalizeSharing(sharing, settings.sharing); });
  }

  /** Stop every agent in all of a person's browsers at once (or let them back in). */
  async setStopped(userId: string, stopped: boolean, by: string): Promise<BrowserSettings> {
    return this.change(userId, (settings) => { if (stopped) settings.stopped = { by, at: Date.now() }; else delete settings.stopped; });
  }

  async organizationEnabled(organizationId: string): Promise<boolean> {
    return (await this.deps.store.kvGet(organizationSettingKey(organizationId))) !== 'disabled';
  }

  // ── devices and the log ──────────────────────────────────────────────────
  async rememberDevice(grantId: string, device: { id: string; browser: string; version: string }): Promise<void> {
    await this.deps.store.kvSet(deviceKey(grantId), JSON.stringify({ ...device, lastSeenAt: Date.now() }));
  }
  async device(grantId: string): Promise<{ id: string; browser: string; version: string; lastSeenAt: number } | undefined> {
    const raw = await this.deps.store.kvGet(deviceKey(grantId));
    return raw ? JSON.parse(raw) : undefined;
  }

  async log(userId: string, limit = 100): Promise<BrowserLogEntry[]> {
    const rows = await this.deps.store.kvEntries(logPrefix(userId));
    // Newest first; rows of one millisecond in the order they were written (the key's sequence after its time).
    return rows.sort((a, b) => b.key.localeCompare(a.key))
      .map((row) => { try { return JSON.parse(row.value) as BrowserLogEntry; } catch { return undefined; } })
      .filter((entry): entry is BrowserLogEntry => !!entry).sort((a, b) => b.ts - a.ts).slice(0, limit);
  }

  private appended = 0;
  /** Orders rows written in the same millisecond by this process (a random suffix alone would not). */
  private written = 0;
  async append(userId: string, entry: BrowserLogEntry): Promise<void> {
    const key = `${logPrefix(userId)}${String(entry.ts).padStart(15, '0')}-${String(++this.written).padStart(12, '0')}-${Math.random().toString(36).slice(2, 8)}`;
    // An ask and what came of it (asked again, done, approved, declined) are one action: the newer row replaces the ask's.
    const pending = await this.deps.store.kvGet(askedKey(userId, entry.taskId));
    if (pending) {
      const asked = JSON.parse(pending) as { key: string; action: string; site: string; target?: string };
      if (asked.action === entry.action && asked.site === entry.site && (!asked.target || asked.target === entry.target)) {
        await this.deps.store.kvDelete(asked.key);
        await this.deps.store.kvDelete(askedKey(userId, entry.taskId));
      }
    }
    await this.deps.store.kvSet(key, JSON.stringify(entry));
    if (entry.outcome === 'asked')
      await this.deps.store.kvSet(askedKey(userId, entry.taskId), JSON.stringify({ key, action: entry.action, site: entry.site, ...(entry.target ? { target: entry.target } : {}) }));
    if (++this.appended % 25 !== 0) return;
    const rows = await this.deps.store.kvEntries(logPrefix(userId));
    for (const row of rows.sort((a, b) => b.key.localeCompare(a.key)).slice(LOG_KEPT)) await this.deps.store.kvDelete(row.key);
  }

  // ── an agent's command ───────────────────────────────────────────────────
  /**
   * `person_browser` for a task (`taskId`, its agent `role`, `token` for the Authorizer's call):
   * checks who and where, asks the person when needed, and runs `action` in their browser.
   */
  async run(input: { taskId: string; role: string; token: string; action: string; args: Record<string, unknown>; signal?: AbortSignal }): Promise<BrowserAnswer> {
    // Claude's sign-in code never leaves tavya: not in an answer, its notes or a refusal.
    return scrubSignInCodes(await this.runCommand(input));
  }

  /** The page a renewal its owner allowed opens (ModelLoginRenewals only; agents
   * reach `run`, never this): its card stands for this page, nothing else. */
  async openRenewalPage(input: { taskId: string; role: string; token: string; url: string; owner: string; signal?: AbortSignal }): Promise<BrowserAnswer> {
    return scrubSignInCodes(await this.runCommand({ taskId: input.taskId, role: input.role, token: input.token, action: 'new_page',
      args: { url: input.url, person: input.owner }, ...(input.signal ? { signal: input.signal } : {}) }, { opensRenewal: true }));
  }

  /**
   * Is this command on the renewal's own page, which its card covers? Only one
   * naming that page (`page_id`) while it shows Claude's consent page (or its
   * code page): a card that said "Sign back in to Claude as x@y" lends nothing
   * else of the person's browser — not another page, not another site.
   */
  private async onRenewalPage(renewal: RenewalState, taskId: string, action: BrowserAction, args: Record<string, unknown>): Promise<boolean> {
    if (renewal.pageId === undefined || args.page_id !== renewal.pageId || action === 'new_page') return false;
    if (!this.deps.hub.online(renewal.owner).length) return false;
    const result = await this.deps.hub.command(renewal.owner, { taskId, name: 'list_pages', args: {}, task: { id: taskId } }, COMMAND_MS);
    const pages = result.ok && Array.isArray(result.data.pages) ? result.data.pages as Array<{ page_id?: unknown; url?: unknown }> : [];
    const url = String(pages.find((page) => page.page_id === renewal.pageId)?.url ?? '');
    return renewalPageUrl(url);
  }

  private async runCommand(input: { taskId: string; role: string; token: string; action: string; args: Record<string, unknown>; signal?: AbortSignal },
    internal: { opensRenewal?: boolean } = {}): Promise<BrowserAnswer> {
    const { store } = this.deps;
    const action = input.action as BrowserAction;
    if (!BROWSER_ACTIONS.includes(action)) return refused('bad_request', `action must be one of ${BROWSER_ACTIONS.join(', ')}`);
    const task = await store.getTask(input.taskId);
    if (!task) return refused('bad_request', 'No such task');
    const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    if (!(await featureEnabled(store, organizationId, PERSON_BROWSER_FLAG)))
      return refused('unavailable', 'Agents in people’s own browsers are not available in this organization yet. Use your own browser (the chrome-devtools tools).');
    if (!(await this.organizationEnabled(organizationId)))
      return refused('disabled', 'This organization’s admins turned off agents in people’s browsers. Use your own browser (the chrome-devtools tools).');
    const person = await store.taskPersonUserId(task.id);
    const named = typeof input.args.person === 'string' && input.args.person.trim() ? input.args.person.trim().replace(/^user:/, '') : undefined;
    const renewal = await this.renewals?.active(task.id);
    // A renewal its owner allowed on its card covers its own page and nothing else
    // (onRenewalPage): the page it opens, and commands on that page while it shows
    // Claude's consent page. Every other command is the task's own, as without one.
    const renewalPage = !!renewal && (!named || named === renewal.owner)
      && ((internal.opensRenewal === true && action === 'new_page') || await this.onRenewalPage(renewal, task.id, action, input.args));
    const owner = named ?? (renewalPage ? renewal!.owner : undefined) ?? (await store.kvGet(taskOwnerKey(task.id))) ?? person;
    if (!owner) return refused('no_person', 'This task acts for nobody, so no person’s browser is its to use.');
    if (!(await store.hasOrganizationMembershipAsync(organizationId, owner))) return refused('no_person', 'That person is not a member of this organization.');
    const ownerName = (await store.userDisplayName(owner)) ?? 'The person';
    const label = `${possessive(ownerName)} browser`;
    const renewing = renewalPage && renewal!.owner === owner;
    const context = { task, organizationId, person, owner, ownerName, label, input, renewing };
    try {
      // The renewal's page goes nowhere else: its card covered Claude's consent page only.
      if (renewing && !internal.opensRenewal && action === 'navigate_page' && typeof input.args.url === 'string' && !renewalPageUrl(input.args.url))
        throw new Refused('renewal_page', 'This page is Claude’s sign-in for the renewal: it cannot go to another site. Use the consent page as it is, or call renew_model_login.');
      let settings = await this.settings(owner);
      if (!renewing) await this.mayUse(context, settings);
      // The renewal's page names its owner for itself only: the task's later calls are not sent there.
      if (named && named !== person && !renewing) await store.kvSet(taskOwnerKey(task.id), owner);
      if (settings.stopped) throw new Refused('stopped', `${ownerName} stopped agents in their browser. Don’t retry: tell them, or pause until they let agents back in from the tavya extension.`);
      if (!this.deps.hub.online(owner).length) throw new Refused('offline', `${possessive(ownerName)} browser isn’t connected to tavya (its tavya extension is signed out, or the browser is closed). Use your own browser (chrome-devtools), or pause and try again later.`);
      const args = await this.commandArgs(action, input.args);
      // A page to open: the site must be allowed before anything is sent.
      if ((action === 'new_page' && args.url && args.url !== 'about:blank') || (action === 'navigate_page' && args.url)) {
        settings = await this.siteAllowed(context, String(args.url), settings);
      }
      let approved: Record<string, unknown> | undefined;
      // Sent without a card: what it was (logged as done, with its kind), and the spend that stood for one.
      let unasked: { kind?: Consequence; label: string; spend?: string } | undefined;
      // What is sent: the agent's command, or, once a page it led to is allowed, that page (`went`).
      let command: { name: string; args: Record<string, unknown> } = { name: action, args };
      let went: string | undefined;
      for (let round = 0; round < 4; round++) {
        const result = await this.deps.hub.command(owner, { taskId: task.id, ...(typeof args.page_id === 'number' ? { pageId: args.page_id } : {}),
          name: command.name, args: command.args, task: { id: task.id, num: task.num, title: task.title }, ...(approved ? { approved } : {}) }, COMMAND_MS);
        // Claude's code page (or the redirect to it, stopped): its code is tavya's, its page nobody's to see.
        const reached = result.ok ? result.data.url : result.url;
        if (typeof reached === 'string' && namesSignInCallback(reached)) {
          // Its code is the renewal's whichever page of the signer's reached it (tavya checks the account before keeping anything).
          if (renewal && renewal.owner === owner && signInCodeFrom(reached)) await this.renewals!.capture(task.id, reached);
          await this.record(context, siteFromUrl(reached), 'done');
          return { status: 'done', ...(typeof args.page_id === 'number' ? { page_id: args.page_id } : {}), note: CODE_PAGE_NOTE };
        }
        if (result.ok) {
          const where = String(result.data.site ?? siteFromUrl(result.data.url));
          if (unasked) await this.record(context, where, unasked.spend ? 'approved' : 'done', unasked.kind, unasked.label, unasked.spend);
          else await this.record(context, where, approved ? 'approved' : 'done', approved?.kind as Consequence | undefined, approved ? String(approved.label) : undefined);
          return answer({ ...result.data, ...(went ? { note: went } : {}) }, ownerName);
        }
        let code = String(result.code ?? 'failed');
        // The extension decides from the same policy (browser-extension/lib/policy.js), but one
        // published before sensitive sites were asked about refuses them as blocked: tavya's own
        // verdict decides, so only a site the person blocked (or tavya itself) is refused.
        if (code === 'blocked' && typeof result.url === 'string' && access(settings, result.url, this.deps.consoleHosts()).access !== 'blocked') code = 'needs_site';
        if (code === 'needs_site') {
          const url = String(result.url ?? '');
          settings = await this.siteAllowed(context, url, settings);
          // Refused before anything happened (opening a page, or acting on one that was on its way
          // there): sent again, it happens now.
          if (command.name === 'new_page' || command.name === 'navigate_page' || result.acted === false) continue;
          // Done, and its page was stopped on the way there: it goes on now (a GET; a form is not sent twice).
          if (result.acted === true && result.method === 'GET') {
            went = `Done; the page then went to ${siteFromUrl(url) || url}, which ${ownerName} allowed when asked.`;
            command = { name: 'navigate_page', args: { type: 'url', url, ...(typeof args.page_id === 'number' ? { page_id: args.page_id } : {}) } };
            continue;
          }
          // A form sent there (POST) is not sent twice; and an extension too old to say whether it acted is not second-guessed.
          throw new Refused('site_allowed', result.acted === true
            ? `${String(result.site)} is allowed now, but the page did not go there (a form is not sent twice). Repeat what took it there.`
            : `${String(result.site)} is allowed now. Repeat your last call if it did not happen.`, { site: String(result.site) });
        }
        if (code === 'needs_approval') {
          const reported = { kind: String(result.kind) as Consequence, label: String(result.label ?? ''), site: String(result.site ?? '') };
          const judged = renewing && RENEWAL_SITES.includes(siteOf(reported.site)) && reported.kind !== 'purchase'
            ? { ask: false, kind: reported.kind } : await this.judgeAction(context, reported, result, settings);
          if (judged.ask) {
            await this.approve(context, action, reported, settings);
            // A payment card's fields approved: the rest of this checkout (its Pay) is the same card's.
            if (judged.kind === 'purchase' && !judged.commits)
              await store.kvSet(intentKey(owner, task.id, reported.site, 'checkout'), JSON.stringify({ at: Date.now() }));
          } else unasked = { ...(judged.kind ? { kind: judged.kind } : {}), label: reported.label, ...(judged.spend ? { spend: judged.spend } : {}) };
          // The extension gets exactly what it reported: it re-checks the same verdict.
          approved = reported;
          continue;
        }
        await this.record(context, String(result.site ?? ''), code === 'blocked' ? 'refused' : 'failed');
        const blocked = code === 'blocked' && typeof result.url === 'string' ? access(settings, result.url, this.deps.consoleHosts()) : undefined;
        throw new Refused(code, blocked ? blockedText(blocked, ownerName) : refusalText(code, result, ownerName), pick(result, ['site', 'category', 'notes']));
      }
      throw new Refused('failed', 'The browser kept asking; try again.');
    } catch (error) {
      if (error instanceof Waiting) return { status: 'waiting', card: error.card, reason: error.message };
      if (error instanceof Refused) return refused(error.code, error.message, error.extra);
      throw error;
    }
  }

  /** May this task use the owner's browser at all? Their own task as its sharing says; anyone else's asks them. */
  private async mayUse(context: Context, settings: BrowserSettings): Promise<void> {
    const { person, owner, task } = context;
    const own = person === owner;
    if (!own && !sharingShows(settings.sharing, owner, person))
      throw new Refused('no_person', `${possessive(context.ownerName)} browser is not available to this task.`);
    if (own && settings.sharing.ownTasks === 'allow') return;
    if (!own && person && settings.sharing.people?.[person]) return;
    if (await this.deps.store.kvGet(grantKey(owner, task.id))) return;
    const requester = person ? (await this.deps.store.userDisplayName(person)) ?? 'Someone' : 'Someone';
    const message = own ? `Let your task #${task.num ?? task.id} use your browser?`
      : `Let ${possessive(requester)} task #${task.num ?? task.id} use your browser?`;
    await this.ask(context, 'share', message, {}, cardDecider(settings, { kind: 'share' }));
    await this.deps.store.kvSet(grantKey(owner, task.id), JSON.stringify({ by: `user:${owner}`, at: Date.now() }));
  }

  /** The site of `url` is allowed (asking the person when they have not decided); refused if blocked. */
  private async siteAllowed(context: Context, url: string, settings: BrowserSettings): Promise<BrowserSettings> {
    const verdict = access(settings, url, this.deps.consoleHosts());
    if (verdict.access === 'allowed') return settings;
    if (verdict.access === 'blocked') {
      await this.record(context, verdict.site, 'refused');
      throw new Refused('blocked', verdict.site ? blockedText(verdict, context.ownerName) : `Not a web page: ${verdict.why ?? url}.`, { site: verdict.site });
    }
    // Not decided yet, a sensitive site (sign-in, email, banking…) included: they decide on a card.
    const warning = verdict.category ? ` It is ${article(verdict.label!)} ${verdict.label!.toLowerCase()} site: agents could act as you there.` : '';
    const by = await this.ask(context, 'site', `Let agents use **${verdict.site}** in your browser?${warning}`, { site: verdict.site },
      cardDecider(settings, { kind: 'site', site: verdict.site, sensitive: !!verdict.category }), verdict.site);
    // Allowed from now on, for every agent in their browser, by whoever answered (the person, or the Authorizer their setting sent it to).
    return this.setSite(context.owner, verdict.site, { access: 'allowed' }, by);
  }

  /**
   * Does what the extension reported ask the person (policy.js `actionAsks`, as the extension
   * applies it)? An extension with these rules (`RULES`) judged it already; an older one's
   * verdict is judged again by them, so it stops asking for what no longer asks. A payment
   * asks once per checkout: after its card fields were approved (15 minutes), or when the
   * person approved a spend on that site for this task (`coveringSpend`), the click that pays
   * runs without a second card.
   */
  private async judgeAction(context: Context, reported: { kind: Consequence; label: string; site: string }, result: Record<string, unknown>,
    settings: BrowserSettings): Promise<{ ask: boolean; kind?: Consequence; commits?: boolean; spend?: string }> {
    const why = reportedWhy(result.error);
    const current = result.rules === RULES;
    const verdict = current ? { kind: reported.kind, label: reported.label, why } : judgeReported({ kind: reported.kind, label: reported.label, why });
    if (!actionAsks(sites, this.policyFor(settings), verdict, reported.site, siteOf)) return { ask: false, ...(verdict ? { kind: verdict.kind } : {}) };
    if (verdict!.kind !== 'purchase') return { ask: true, kind: verdict!.kind };
    const commits = why !== 'a payment card field';
    const { store } = this.deps;
    const checkout = intentKey(context.owner, context.task.id, reported.site, 'checkout');
    const open = await store.kvGet(checkout);
    if (open && Date.now() - Number(JSON.parse(open).at ?? 0) < CHECKOUT_MS) {
      if (commits) await store.kvDelete(checkout);
      return { ask: false, kind: 'purchase' };
    }
    // Only an extension that reads the page's total can show a spend covers it.
    const spend = commits && current && Array.isArray(result.totals) ? await this.coveringSpend(context, reported.site, result.totals as PageTotal[]) : undefined;
    return spend ? { ask: false, kind: 'purchase', spend } : { ask: true, kind: 'purchase', commits };
  }

  /**
   * A spend the browser's person approved themselves (not their Authorizer, not automatically)
   * for this task, on this registrable site, asked within 2 hours and not used by a click yet,
   * when the page shows a total that does not pass its amount by more than 10% (in its
   * currency; no total shown asks): used now, once. Its id, else undefined.
   */
  private async coveringSpend(context: Context, site: string, totals: PageTotal[]): Promise<string | undefined> {
    const { store } = this.deps;
    const here = registrable(site);
    if (!here) return undefined;
    const spends = await store.taskSpendRequests(context.task.id);
    for (const spend of spends.reverse()) {
      if (!['approved', 'authorized', 'settled'].includes(spend.status) || spend.resolvedBy !== `user:${context.owner}`) continue;
      if (Date.now() - spend.createdAt > SPEND_COVERS_MS || registrable(spend.merchant ?? '') !== here) continue;
      if (!totalsFit(totals, spend)) return undefined;
      if (!(await store.kvCompareAndSet(spendUsedKey(spend.id), undefined, JSON.stringify({ taskId: context.task.id, at: Date.now() })))) continue;
      return spend.id;
    }
    return undefined;
  }

  /** A consequential action: the person (or the Authorizer their setting names) agrees first. */
  private async approve(context: Context, action: string, what: { kind: Consequence; label: string; site: string }, settings: BrowserSettings): Promise<void> {
    const verb = action === 'type_text' ? 'Press' : action === 'upload_file' ? 'Upload' : action === 'fill' ? 'Fill' : 'Click';
    const thing = action === 'upload_file' ? `**${what.label}** to` : `**“${what.label}”** on`;
    const message = `${verb} ${thing} **${what.site}** in your browser? It ${CONSEQUENCES[what.kind]}.`;
    await this.ask(context, 'action', message, what, cardDecider(settings, { kind: 'action', site: what.site, consequence: what.kind }), what.site);
  }

  /** A card on the task; returns who accepted it, else throws (declined) or `Waiting` (not answered yet). */
  private async ask(context: Context, kind: 'share' | 'site' | 'action', message: string, args: Record<string, unknown>,
    decider: 'person' | 'avatar', site = ''): Promise<string> {
    const elicitations = this.deps.elicitations();
    if (!elicitations) throw new Refused('unavailable', 'tavya cannot ask the person here (no vault).');
    const { task, owner, organizationId, input } = context;
    const target = kind === 'action' ? String(args.label ?? '') || undefined : undefined;
    await this.record(context, site, 'asked', kind === 'action' ? args.kind as Consequence : undefined, target);
    const outcome = await elicitations.ask({
      organizationId, projectId: task.projectId, taskId: task.id, role: input.role,
      source: { kind: 'browser', connectionId: `browser-${kind}:${owner}`, label: context.label, server: site || 'your browser',
        accountId: `browser:${owner}:${site}` },
      deciders: { userId: owner }, tool: 'person_browser', args: { kind, ...args },
      params: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
      // The route is the card's own from now on: a later change of the setting never moves it.
      policy: decider === 'avatar' ? 'avatar' : 'ask',
      ...(decider === 'avatar' && this.deps.avatar ? { avatar: this.deps.avatar(input.token, task.id, { ownerId: owner, label: context.label }) } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if ('waiting' in outcome) throw new Waiting(outcome.waiting.id, outcome.waiting.text);
    if (outcome.answer.action === 'accept') return outcome.by ?? `user:${owner}`;
    await this.record(context, site, 'declined', kind === 'action' ? args.kind as Consequence : undefined, target);
    const who = outcome.by?.startsWith('avatar:') ? `${possessive(context.ownerName)} Authorizer` : context.ownerName;
    throw new Refused('declined', `${who} said no${kind === 'site' ? ` to ${site}` : ''}. Continue without it, and don’t ask again unless ${context.ownerName} tells you to: `
      + 'if they change their mind, make the same call and they get the card again.');
  }

  /**
   * What an answer grants, once it is recorded (McpElicitations' `decided`):
   * a site allowed, a task let in. The person's own answer, or the Authorizer's
   * on a card routed to it (McpElicitations checked that it was), which is
   * also listed for the person (`authorizerDecisions`).
   */
  async decided(record: McpElicitation, action: ElicitAction, by: string): Promise<void> {
    if (record.source.kind !== 'browser') return;
    const [kind, owner] = record.source.connectionId.replace(/^browser-/, '').split(':') as ['share' | 'site' | 'action', string];
    const authorizer = by.startsWith('avatar:') && record.policy === 'avatar' && record.route?.avatar === by.slice('avatar:'.length);
    if (authorizer && action !== 'cancel') await this.noteDecision(owner, kind, record, action === 'accept' ? 'allowed' : 'declined', by.slice('avatar:'.length));
    if (action !== 'accept' || (by !== `user:${owner}` && !authorizer)) return;
    if (kind === 'site') await this.setSite(owner, record.source.server, { access: 'allowed' }, by);
    if (kind === 'share') await this.deps.store.kvSet(grantKey(owner, record.taskId), JSON.stringify({ by, at: Date.now() }));
  }

  private async noteDecision(owner: string, kind: BrowserAuthorizerDecision['kind'], record: McpElicitation, answer: BrowserAuthorizerDecision['answer'], avatarId: string) {
    const task = await this.deps.store.getTask(record.taskId).catch(() => undefined);
    const call = await readAvatarCall(this.deps.store, { taskId: record.taskId, requestId: record.id });
    const question = record.request.message.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const entry: BrowserAuthorizerDecision = { ts: record.decidedAt ?? Date.now(), cardId: record.id, taskId: record.taskId,
      ...(task?.num != null ? { taskNum: task.num } : {}), projectId: record.projectId, organizationId: record.organizationId,
      kind, site: kind === 'share' ? '' : record.source.server, question, answer, avatarId,
      ...(call?.avatarId === avatarId && call.taskId ? { decisionTaskId: call.taskId } : {}),
      ...(call?.avatarId === avatarId && call.decided?.reason ? { reason: call.decided.reason } : {}) };
    await this.deps.store.kvSet(`${decisionPrefix(owner)}${String(entry.ts).padStart(15, '0')}-${record.id}`, JSON.stringify(entry));
    const rows = await this.deps.store.kvEntries(decisionPrefix(owner));
    for (const row of rows.sort((a, b) => b.key.localeCompare(a.key)).slice(LOG_KEPT)) await this.deps.store.kvDelete(row.key);
  }

  /** What the person's Authorizer decided for them in their browser, newest first. */
  async authorizerDecisions(userId: string, limit = 100): Promise<BrowserAuthorizerDecision[]> {
    const rows = await this.deps.store.kvEntries(decisionPrefix(userId));
    return rows.map((row) => { try { return JSON.parse(row.value) as BrowserAuthorizerDecision; } catch { return undefined; } })
      .filter((entry): entry is BrowserAuthorizerDecision => !!entry).sort((a, b) => b.ts - a.ts).slice(0, limit);
  }

  private async commandArgs(action: BrowserAction, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const key of ['url', 'type', 'uid', 'value', 'text', 'key', 'consequence', 'name', 'data', 'mime']) if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key];
    if (raw.page_id !== undefined) out.page_id = Number(raw.page_id);
    if (raw.full_page !== undefined) out.full_page = raw.full_page === true;
    if (raw.dbl_click !== undefined) out.dbl_click = raw.dbl_click === true;
    if (raw.timeout_ms !== undefined) out.timeout_ms = Math.min(Number(raw.timeout_ms) || 10_000, 60_000);
    if (Array.isArray(raw.elements)) out.elements = raw.elements.slice(0, 50).map((e: any) => ({ uid: String(e?.uid ?? ''), value: String(e?.value ?? '') }));
    if (out.consequence !== undefined && !CONSEQUENCE_KINDS.includes(out.consequence as Consequence))
      throw new Refused('bad_request', `consequence must be one of ${CONSEQUENCE_KINDS.join(', ')}`);
    if (out.mime !== undefined) { out.type = out.mime; delete out.mime; }
    if (action === 'navigate_page' && out.type === undefined) out.type = out.url ? 'url' : 'reload';
    if ((action === 'click' || action === 'upload_file') && !out.uid) throw new Refused('bad_request', `${action} needs a uid from take_snapshot`);
    if (action === 'new_page' && typeof out.url !== 'string') out.url = 'about:blank';
    return out;
  }

  private async record(context: Context, site: string, outcome: BrowserLogEntry['outcome'], kind?: Consequence, target?: string, spend?: string): Promise<void> {
    const named = target?.replace(/\s+/g, ' ').trim().slice(0, 80);
    await this.append(context.owner, { ts: Date.now(), taskId: context.task.id, ...(context.task.num !== undefined ? { taskNum: context.task.num } : {}),
      projectId: context.task.projectId, organizationId: context.organizationId, ...(context.person !== context.owner && context.person ? { personUserId: context.person } : {}),
      site, action: context.input.action, ...(kind ? { kind } : {}), ...(named ? { target: named } : {}), ...(spend ? { spend } : {}), outcome }).catch(() => undefined);
  }
}

/**
 * Who answers a card of a person's browser, by their setting: the person, or
 * their Authorizer. Spending (a purchase, a payment card's field) is always
 * the person's; a site where they let their Authorizer approve actions
 * (`approvals: 'avatar'`) gives it that site's other actions whatever the
 * setting; `authorizer-except-sensitive` keeps sensitive sites (sites.json's
 * categories) with the person.
 */
export function cardDecider(settings: Pick<BrowserSettings, 'answeredBy' | 'sites'>,
  card: { kind: 'share' } | { kind: 'site'; site: string; sensitive: boolean } | { kind: 'action'; site: string; consequence: Consequence }): 'person' | 'avatar' {
  if (card.kind === 'action' && card.consequence === 'purchase') return 'person';
  if (card.kind === 'action' && siteRule(settings, card.site).approvals === 'avatar') return 'avatar';
  const by = settings.answeredBy ?? 'me';
  if (by === 'me') return 'person';
  if (by === 'authorizer-except-sensitive' && card.kind !== 'share'
    && (card.kind === 'site' ? card.sensitive : !!sensitive(sites, card.site.replace(/:\d+$/, ''), siteOf))) return 'person';
  return 'avatar';
}

type Context = { task: NonNullable<Awaited<ReturnType<Store['getTask']>>>; organizationId: string; person?: string; owner: string; ownerName: string; label: string;
  /** A renewal this owner allowed is under way (its pages need no other card). */
  renewing?: boolean;
  input: { taskId: string; role: string; token: string; action: string; args: Record<string, unknown>; signal?: AbortSignal } };

class Waiting extends Error { constructor(readonly card: string, message: string) { super(message); } }

/** A total a checkout page shows, as the extension read it (driver.js PAGE_TOTAL). */
type PageTotal = { currency?: unknown; value?: unknown };
const DOLLARS = ['usd', 'cad', 'aud', 'nzd', 'sgd', 'hkd', 'mxn'];
const SYMBOLS: Record<string, string[]> = { '$': DOLLARS, 'us$': ['usd'], 'ca$': ['cad'], 'au$': ['aud'], 'nz$': ['nzd'], 's$': ['sgd'], 'hk$': ['hkd'], 'mx$': ['mxn'], 'r$': ['brl'],
  '€': ['eur'], '£': ['gbp'], '₹': ['inr'], '¥': ['jpy', 'cny'] };
const NO_MINOR_UNITS = ['jpy', 'krw'];
/**
 * The page shows a total, and every total it shows is in the spend's currency and passes its
 * amount by at most 10%. No total read (a page that hides it, a label the extension misses) is
 * an unknown amount: it does not fit, so the card asks.
 */
export function totalsFit(totals: PageTotal[], spend: { amount: number; currency: string }): boolean {
  if (!totals.length) return false;
  const currency = spend.currency.toLowerCase();
  for (const total of totals) {
    const written = String(total.currency ?? '').trim().toLowerCase();
    const means = SYMBOLS[written] ?? [written];
    const value = Number(total.value);
    if (!means.includes(currency) || !Number.isFinite(value)) return false;
    if (Math.round(value * (NO_MINOR_UNITS.includes(currency) ? 1 : 100)) > spend.amount * SPEND_MARGIN) return false;
  }
  return true;
}
/** The registrable domain of a site key, host or URL (a merchant as an agent wrote it); '' for a name that is none. */
function registrable(value: string): string {
  let host = String(value ?? '').trim().toLowerCase();
  if (/^[a-z]+:\/\//.test(host)) { try { host = new URL(host).hostname; } catch { return ''; } }
  host = host.replace(/[/:].*$/, '').replace(/\.$/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? siteOf(host) : '';
}

const refused = (code: string, reason: string, extra: Record<string, unknown> = {}): BrowserAnswer => ({ status: 'refused', code, reason, ...extra });
const pick = (from: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));
const article = (word: string) => /^[aeiou]/i.test(word) ? 'an' : 'a';
const siteFromUrl = (url: unknown) => { try { return siteOf(new URL(String(url)).hostname); } catch { return ''; } };

/** A site as the person names it: a host (a URL is reduced to its host), lower-case, with a port only for an address or localhost. */
export function normalizeSite(value: string): string {
  let text = String(value ?? '').trim().toLowerCase();
  if (!text) throw new ValidationError('Name a site, e.g. shop.example.com');
  if (/^[a-z]+:\/\//.test(text)) { try { const url = new URL(text); text = url.port ? `${url.hostname}:${url.port}` : url.hostname; } catch { /* checked below */ } }
  text = text.replace(/\/.*$/, '').replace(/\.$/, '');
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(text) && !/^\[[0-9a-f:]+\](:\d{1,5})?$/.test(text)) throw new ValidationError(`${value} is not a site`);
  return text;
}

/** What the agent reads: page text marked as the site's (never instructions), a screenshot as data for the tool to save. */
function answer(data: Record<string, unknown>, ownerName: string): BrowserAnswer {
  const site = String(data.site ?? siteFromUrl(data.url));
  const out: Record<string, unknown> = { status: 'done', ...data };
  if (typeof data.snapshot === 'string') out.snapshot = untrustedBlock(`page of ${site || 'a site'} in ${possessive(ownerName)} browser`, data.snapshot || '(empty page)');
  if (Array.isArray(data.messages)) out.messages = untrustedBlock(`console of ${site || 'a page'}`,
    (data.messages as Array<{ type: string; text: string }>).map((m) => `[${m.type}] ${m.text}`).join('\n') || '(none)');
  if (typeof data.title === 'string' && data.title) out.title = data.title.slice(0, 200);
  return out as BrowserAnswer;
}

/** Why a site is refused, and who can change that: only the person's own block (or tavya itself) refuses. */
function blockedText(verdict: SiteAccess, ownerName: string): string {
  if (verdict.category === 'tavya') return 'tavya itself is never open to agents in a person’s browser: use tavya’s own tools for it.';
  return `${ownerName} blocked ${verdict.rule ?? verdict.site} for agents in their browser. Only they can allow it again (in the tavya extension, or Profile → Browser); `
    + 'don’t retry unless they tell you they have. Never tell them tavya forbids it.';
}

function refusalText(code: string, result: BrowserResult & { ok: false }, ownerName: string): string {
  if (code === 'stopped') return `${ownerName} stopped agents in their browser. Don’t retry: tell them, or pause until they let agents back in.`;
  if (code === 'offline' || code === 'timeout') return `${possessive(ownerName)} browser did not answer (${result.error}). Pause and try again later, or use your own browser (chrome-devtools).`;
  if (code === 'blocked') return `${result.error} Agents may not use it in ${possessive(ownerName)} browser.`;
  return result.error;
}
