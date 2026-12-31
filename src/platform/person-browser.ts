/**
 * Agents in a person's own browser (wiki features/browser-extension, features/simple-permissions): who may use
 * whose browser, which sites of it are lent to agents, and the log of what each task did where.
 *
 * Agents act freely there: nothing they do asks. Only borrowing the person's identity asks, once per site — a site
 * their Chrome holds sign-in data for, or a "Sign in with…" into a site agents have not used (the extension looks:
 * `needs_site`) — through the one identity request (the vault's, Authorizer first); a yes lends the site to every
 * task acting for them until they revoke it. tavya's browser on their computer never asks. The browser is a
 * person's own item (wiki features/personal-items): their own tasks use it; another person's tasks ask them.
 *
 * Settings and the log live in kv per person; the sockets in `BrowserHub`.
 */
import { randomUUID } from 'node:crypto';
import { getDomain } from 'tldts';
import { siteMatches } from '../domain/site-domains.js';
import type { Store } from '../store/db.js';
import type { BrowserConnection, BrowserHub, BrowserKind, BrowserResult } from '../gateway/browser-hub.js';
import { siteAccess } from '../../browser-extension/lib/policy.js';
import { siteCame, type SiteCame } from '../domain/site-came.js';
import { normalizeSharing, possessive, sharingAllows, sharingShows, widensSharing, type PersonalSharing } from '../domain/personal-items.js';
import { lentSites, siteLent } from './lent.js';
import { recordOnce } from './agent-actions.js';
import type { CredentialAccessRequest } from '../autonomy/vault-items.js';
import type { DropdownOption } from '../autonomy/card-option.mjs';
import { untrustedBlock } from '../domain/untrusted.js';
import { ValidationError } from './errors.js';
import { featureEnabled } from './early-access.js';
import { PERSON_BROWSER_ACTIONS, PERSON_BROWSER_INPUT_ACTIONS, PERSON_BROWSER_NEWER_ACTIONS, PERSON_BROWSER_UPLOAD_MAX_FILES } from '../domain/person-browser-tool.js';
import { RENEWAL_SITES, namesSignInCallback, scrubSignInCodes, signInCodeFrom, type RenewalState } from '../domain/model-login-sign-in.js';
import { AGENT_INPUT_CAPABILITY, CAPABILITY_FROM, agentInputMinimum, deviceAsideText, extensionCopyOf, versionAtLeast, type DeviceKind } from '../domain/person-devices.js';
import { browserCloseOf, browserLogLine, browserOfflineText, browserReconnectedText, lastDrop, lastSeenAt,
  type BrowserEvent } from '../domain/browser-connections.js';
import { appendBrowserEvents, browserEvents } from './browser-connections.js';
import { consoleOrigin, tabAnchor, taskPath } from '../domain/console-links.js';
import { tabLabel } from '../domain/tab-links.js';
import { slug } from '../cli/ref-syntax.js';
import type { PersonDevices } from './person-devices.js';
import { UploadRefused, type PersonBrowserUploads, type ReceivableFile } from './person-browser-uploads.js';

export const PERSON_BROWSER_FLAG = 'person-browser';
export const BROWSER_CLIENT_ID = 'tavya-browser';
export const BROWSER_ACTIONS = PERSON_BROWSER_ACTIONS;
export type BrowserAction = typeof BROWSER_ACTIONS[number];

const SETTINGS_PREFIX = 'person-browser:settings:';
const settingsKey = (userId: string) => `${SETTINGS_PREFIX}${userId}`;
/** The browser's stored record (unreadable: nothing stored). */
function parseStored(raw: string | undefined): Partial<StoredBrowser> {
  try { return raw ? JSON.parse(raw) as Partial<StoredBrowser> : {}; } catch { return {}; }
}
export const taskOwnerKey = (taskId: string) => `person-browser:task-owner:${taskId}`;
const logPrefix = (userId: string) => `person-browser:log:${userId}:`;
/** A renewal of a model login its owner allowed: its sites, for that task alone, until it ends. */
export const renewalSiteKey = (owner: string, taskId: string, site: string) => `person-browser:renewal:${owner}:${taskId}:${site}`;
const deviceKey = (grantId: string) => `person-browser:device:${grantId}`;
export const organizationSettingKey = (organizationId: string) => `person-browser:organization:${organizationId}`;
const LOG_KEPT = 500;
/** How long one command may take in the browser (a page load, wait_for's longest wait). */
const COMMAND_MS = 75_000;
/** How long upload_file waits for a large file to reach the person's computer before it answers `transferring`
 *  (the transfer goes on, and the task is told when it is there). */
export const TRANSFER_WAIT_MS = 120_000;
/** A task stays attached to a browser this long after its last command (its pages keep it attached anyway). */
const ATTACHED_MS = 30 * 60_000;
/** How long a command waits for a browser that dropped lately to reconnect before it is refused (the extension's backoff and heartbeat fit inside). */
export const RECONNECT_WAIT_MS = 60_000;
/** A browser that dropped this recently may be on its way back (a network or VPN change): a command waits for it. Longer gone: asleep or closed. */
const RECENT_DROP_MS = 10 * 60_000;
/** Commands that change nothing: sent again on the browser that came back after a drop cut them off. */
const READS = new Set(['list_pages', 'select_page', 'take_snapshot', 'take_screenshot', 'list_console_messages', 'wait_for']);
export interface BrowserSettings { sharing: PersonalSharing }
type StoredBrowser = { sharing: PersonalSharing } & Record<string, unknown>;

export interface BrowserLogEntry {
  ts: number; taskId: string; taskNum?: number; projectId?: string; organizationId?: string;
  /** Whose task it was (when not the browser's owner's own). */
  personUserId?: string;
  site: string; action: string;
  /** Older rows: what an action card named, and its kind. */
  target?: string; kind?: string;
  /** `asked`: a site to lend (its identity request); `approved`/`breach`: older rows. */
  outcome: 'done' | 'approved' | 'asked' | 'refused' | 'failed' | 'declined' | 'breach' | 'no_effect';
}

/** What the agent is told. */
export type BrowserAnswer = { status: 'done' } & Record<string, unknown>
  /** A click that reached nothing, or that nothing followed (clickFollowed). */
  | { status: 'no_effect'; note: string } & Record<string, unknown>
  | { status: 'refused'; code: string; reason: string } & Record<string, unknown>
  | { status: 'waiting'; card: string; reason: string }
  /** Large files still on their way to the person's computer (upload_file: wiki features/browser-capabilities § Large files). */
  | { status: 'transferring'; files: Array<{ name: string; state: string; received: number; size: number }>; note: string };

export interface PersonBrowserDeps {
  store: Store;
  hub: BrowserHub;
  /** tavya's own hosts: never open to agents. */
  consoleHosts(): string[];
  /**
   * Borrow a site of the owner's Chrome (site `*`: the browser itself, for another person's tasks): the one identity
   * request (VaultItems.requestSite, routed Authorizer first). Lent already: granted.
   */
  borrow(input: { token: string; taskId: string; projectId: string; organizationId: string; owner: string; site: NonNullable<CredentialAccessRequest['site']> }):
    Promise<{ status: 'granted' } | { status: 'denied' } | { status: 'needs_approval'; requestId: string }>;
  /** Tests: how long a command waits for a browser to reconnect (default RECONNECT_WAIT_MS). */
  reconnectWaitMs?: number;
  /** Tell a task's agent (mid-turn at once; else woken with it when `wake`): api.relayNotice. */
  tell?(taskId: string, text: string, opts: { wake: boolean }): Promise<void>;
  /** The one mechanism that wakes work waiting on a person's device (wiki features/person-devices): the only one that wakes. */
  devices: PersonDevices;
  /** Large uploads, staged here and streamed to the person's computer (wiki features/browser-capabilities § Large files). */
  uploads?: PersonBrowserUploads;
  /** Tests: how long upload_file waits for a large file to arrive before it answers `transferring` (default TRANSFER_WAIT_MS). */
  transferWaitMs?: number;
}

/** The public suffix list's registrable domain; the host for anything else. */
export const siteOf = (host: string) => getDomain(host, { allowPrivateDomains: true }) ?? host;

/** A renewal of a model login in progress (src/platform/model-login-renewal.ts): its card covers its own page. */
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

/** What an agent is told for tavya's own pages. */
const TAVYA_ITSELF = 'tavya itself is never open to agents in a person’s browser: use tavya’s own tools for it.';

export class PersonBrowser {
  /** Large uploads staged here (the routes' /api/person-browser/uploads and the relay's chunks). */
  get uploads(): PersonBrowserUploads | undefined { return this.deps.uploads; }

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

  /** A renewal its owner allowed may use these sites, for this task alone, until it ends. The sites newly let in, for revokeRenewalSites. */
  async grantRenewalSites(owner: string, taskId: string, sites: readonly string[]): Promise<string[]> {
    const granted: string[] = [];
    for (const site of sites) {
      if (await this.deps.store.kvGet(renewalSiteKey(owner, taskId, site))) continue;
      await this.deps.store.kvSet(renewalSiteKey(owner, taskId, site), String(Date.now()));
      granted.push(site);
    }
    if (granted.length) await this.pushPolicies(owner);
    return granted;
  }

  /** Take back what grantRenewalSites let in. */
  async revokeRenewalSites(owner: string, taskId: string, sites: readonly string[]): Promise<void> {
    for (const site of sites) await this.deps.store.kvDelete(renewalSiteKey(owner, taskId, site));
    await this.pushPolicies(owner);
  }

  // ── settings ─────────────────────────────────────────────────────────────
  /** Who sees a person's browser (wiki features/personal-items): their own tasks always use it. */
  async settings(userId: string): Promise<BrowserSettings> {
    return { sharing: normalizeSharing(parseStored(await this.deps.store.kvGet(settingsKey(userId))).sharing) };
  }

  /** Who sees it; only the person loosens it (`mayLoosen`). */
  async setSharing(userId: string, sharing: unknown, who: { by: string; mayLoosen: boolean } = { by: `user:${userId}`, mayLoosen: true }): Promise<BrowserSettings> {
    const key = settingsKey(userId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await this.deps.store.kvGet(key);
      const stored = parseStored(raw);
      const before = normalizeSharing(stored.sharing);
      const next = normalizeSharing(sharing, before);
      const widened = widensSharing(before, next);
      if (!who.mayLoosen && widened) throw new ValidationError(`Only the person can ${widened}`);
      if (await this.deps.store.kvCompareAndSet(key, raw, JSON.stringify({ ...stored, sharing: next }))) {
        await this.pushPolicies(userId);
        return { sharing: next };
      }
    }
    throw new Error('Your browser settings changed meanwhile; try again');
  }

  async organizationEnabled(organizationId: string): Promise<boolean> {
    return (await this.deps.store.kvGet(organizationSettingKey(organizationId))) !== 'disabled';
  }

  // ── what each browser holds ──────────────────────────────────────────────
  /**
   * The policy a browser holds. tavya's browser on a computer opens every site: what is signed in there came from
   * the vault or from the person signing in there for agents. The person's own Chrome (the extension) opens the
   * sites lent to agents (and a renewal's own sites, for its task); any other site opens unasked unless Chrome
   * holds sign-in data for it, or it is the target of a "Sign in with…" (the extension looks: needs_site).
   */
  async policyFor(connection: Pick<BrowserConnection, 'userId' | 'attached' | 'pages' | 'kind' | 'named'>): Promise<Record<string, unknown>> {
    // An older one (before simple permissions) still refuses its own sensitive categories unless the policy names the
    // site: each it refused is named here (runCommand), so it opens what tavya opens; a newer one reads them the same.
    if (connection.kind === 'computer') return { free: 1, sites: Object.fromEntries([...connection.named ?? []].map((site) => [site, { access: 'allowed' }])),
      otherSites: 'allow', ordinaryActions: 'allow', downloads: 'allow' };
    const owner = connection.userId;
    const now = Date.now();
    for (const [taskId, info] of connection.attached)
      if (now - info.at > ATTACHED_MS && ![...connection.pages].some((page) => page.startsWith(`${taskId}:`))) connection.attached.delete(taskId);
    const sites: Record<string, { access: 'allowed' }> = {};
    for (const { site } of await lentSites(this.deps.store, owner)) sites[site] = { access: 'allowed' };
    for (const taskId of connection.attached.keys())
      for (const { key } of await this.deps.store.kvEntries(renewalSiteKey(owner, taskId, ''))) sites[key.slice(renewalSiteKey(owner, taskId, '').length)] = { access: 'allowed' };
    // Older extensions (≤ 1.4.0) read `otherSites` and ask the server before acting (answered at once: runCommand).
    return { identity: 1, sites, otherSites: 'ask', ordinaryActions: 'allow', downloads: 'allow' };
  }

  /** Bring one browser's policy up to date (sent when it changed). */
  async syncPolicy(connection: BrowserConnection): Promise<void> {
    this.deps.hub.pushPolicy(connection, await this.policyFor(connection));
  }

  /**
   * tavya's browser on a computer refused `site` (`needs_site`): one from before simple permissions judges payments,
   * banking, accounts and password sites by categories of its own, and opens one only when its policy names it
   * (tavya-error df96fe87b088163d). Named now, for this connection, and sent: true when the caller may send its command
   * again. Never a lending: this browser holds no identity of the person's. Any other browser: false (lending decides).
   */
  async nameRefused(connection: BrowserConnection, site: string): Promise<boolean> {
    if (connection.kind !== 'computer' || !site) return false;
    (connection.named ??= new Set()).add(site);
    await this.syncPolicy(connection);
    return true;
  }

  /** A newly connected browser: who, its policy, tavya's own hosts. */
  async welcome(connection: BrowserConnection, user: { id: string; name: string }): Promise<void> {
    this.deps.hub.pushPolicy(connection, await this.policyFor(connection), 'welcome', { user, consoleHosts: this.deps.consoleHosts() });
  }

  /** Every browser of a person gets its policy again (a site lent or revoked, sharing changed). */
  async pushPolicies(userId: string): Promise<void> {
    for (const connection of this.deps.hub.servingPerson(userId)) await this.syncPolicy(connection).catch(() => undefined);
  }

  // ── devices and the log ──────────────────────────────────────────────────
  async rememberDevice(grantId: string, device: StoredDevice): Promise<void> {
    await this.deps.store.kvSet(deviceKey(grantId), JSON.stringify({ ...device, lastSeenAt: Date.now() }));
  }
  /** What a browser last said of itself (Profile → Browser & computer's row while it is away). */
  async device(grantId: string): Promise<(StoredDevice & { lastSeenAt: number }) | undefined> {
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
    await this.deps.store.kvSet(key, JSON.stringify(entry));
    if (++this.appended % 25 !== 0) return;
    const rows = await this.deps.store.kvEntries(logPrefix(userId));
    for (const row of rows.sort((a, b) => b.key.localeCompare(a.key)).slice(LOG_KEPT)) await this.deps.store.kvDelete(row.key);
  }

  // ── an agent's command ───────────────────────────────────────────────────
  /**
   * fill_credential with a uid (the gateway's /api/vault/fill): a vault value typed into a field of the person's
   * browser without the agent holding it. Who may (`mayFillFor`: the person can see the item themselves), the
   * extension's version, the vault's own policy (`access`); the extension checks the field's own frame against
   * `domains` as it writes. The value is resolved only once the extension found the field fillable, and it is in
   * no answer, log or error.
   */
  async fillCredential(input: Omit<RunInput, 'action'>, fill: CredentialFill): Promise<Record<string, unknown>> {
    let value: string | undefined;
    // A value the field cannot take (a dropdown with no option for it, a position past its end) is the agent's answer.
    const credential: CredentialFill = { ...fill, resolve: async (checked) => value ??= await fill.resolve(checked).catch((error: unknown) => {
      throw error instanceof Refused ? error : new Refused('bad_request', error instanceof Error ? error.message : String(error));
    }) };
    const answered = scrubSignInCodes(await this.runCommand({ ...input, action: 'fill_credential' }, { credential }));
    return value ? withoutValue(answered, value) : answered;
  }

  /**
   * fill_payment_card with uids (the gateway's POST /api/payments/requests/:id/fill): a reserved card typed into a
   * checkout in the person's browser, field by field, through the same blind write as fill_credential. Each field:
   * the checkout tab's page is on the spend's merchant (read with the field's check), and the field's own frame is
   * checked as it is written — the merchant's, or, for a card form of another site inside that page (Stripe,
   * Braintree, Adyen…), that frame's own https origin, learned from the first check. A frame that navigates or is
   * swapped between check and write is refused by the browser; a page that leaves the merchant takes its frames with
   * it. The granted spend is the only yes it needs; its Pay is a click like any other. The values are in no
   * answer, log or error.
   */
  async fillCard(input: Omit<RunInput, 'action'>, card: CardFill): Promise<Record<string, unknown>> {
    const values: string[] = [];
    const scrub = (out: Record<string, unknown>) => values.reduce((answer, value) => withoutValue(answer, value), out);
    let top = '';
    let last: Record<string, unknown> | undefined;
    const done: string[] = [];
    // The agent's last snapshot of the checkout shows a dropdown among the card's fields (Tello's Month and Year): a
    // browser that cannot write one is told to update before anything is typed, not after the number, which would hold
    // the spend until a person checked the statement (admin-docs #12).
    const dropdown = card.fields.some((field) => this.isDropdown(input.taskId, field.uid));
    for (const field of card.fields) {
      let domains = [card.merchant];
      let answered: BrowserAnswer;
      for (let pass = 0; ; pass++) {
        const credential: CredentialFill = { domains, secret: field.secret, mayFillFor: card.mayFillFor, access: async () => undefined,
          resolve: async (checked) => {
            const url = String(checked?.url ?? '');
            if (!onMerchant(url, card.merchant))
              throw new Refused('not_merchant', `Refused: the checkout tab is on ${siteFromUrl(url) || 'another page'}, not ${card.merchant} (the payment's merchant). Nothing was typed.`, { site: siteFromUrl(url) });
            top = new URL(url).origin;
            const options = Array.isArray(checked?.options) ? checked.options as DropdownOption[] : undefined;
            // A detail the card lacks, or a dropdown with no option for it: the agent's answer, with what was typed before.
            const value = await field.value(options ? { options } : {}).catch((error: unknown) => {
              throw error instanceof Refused ? error : new Refused('bad_request', error instanceof Error ? error.message : String(error));
            });
            values.push(value);
            return value;
          }, dropdowns: true, ...(dropdown ? { dropdownShown: true } : {}) };
        answered = await this.runCommand({ ...input, action: 'fill_credential', args: { ...input.args, uid: field.uid } }, { credential });
        // The field is in another site's frame (a payment form): checked again against that frame's own origin.
        const origin = answered.status === 'refused' && answered.code === 'origin_mismatch' ? httpsOrigin(answered.origin) : undefined;
        if (pass === 0 && origin && !domains.includes(origin.hostname)) { domains = [origin.hostname]; continue; }
        break;
      }
      if (answered.status !== 'done')
        return scrub({ ...answered, field: field.name, ...(done.length ? { filled_fields: done, note: `${done.join(', ')} ${done.length === 1 ? 'was' : 'were'} typed before this; the rest were not.` } : {}) });
      done.push(field.name);
      last = answered;
    }
    return scrub({ status: 'done', filled: true, origin: top, fields: done, masked: true,
      ...(last && typeof last.page_id === 'number' ? { page_id: last.page_id } : {}), ...(last?.link ? { link: last.link } : {}),
      ...(last?.show_tab ? { show_tab: last.show_tab } : {}) });
  }

  /** The page each task's agent used last, and the tasks whose pages their person looked at (Show tab's live view). */
  private agentPage = new Map<string, number>();
  private looked = new Set<string>();
  /** Its person is looking at a page of this task: from now on its agent's commands name their page. */
  viewed(taskId: string): void {
    this.looked.add(taskId);
    while (this.looked.size > 1000) this.looked.delete(this.looked.values().next().value!);
    while (this.agentPage.size > 5000) this.agentPage.delete(this.agentPage.keys().next().value!);
  }

  /** The last snapshot of each task's page an agent read (memory only, bounded): a field's name by its uid. */
  private snapshots = new Map<string, { page: unknown; text: string }>();
  private rememberSnapshot(taskId: string, page: unknown, text: string): void {
    this.snapshots.delete(taskId);
    this.snapshots.set(taskId, { page, text: text.slice(0, 400_000) });
    while (this.snapshots.size > 500) this.snapshots.delete(this.snapshots.keys().next().value!);
  }
  /** What the agent's last snapshot of this task called the field `uid` ("YY", "Expiration year"), if it showed it. */
  fieldLabel(taskId: string, uid: string): string | undefined {
    const text = this.snapshots.get(taskId)?.text;
    if (!text || !uid) return undefined;
    const line = text.split('\n').find((row) => row.trimStart().startsWith(`uid=${uid} `));
    return line?.match(/^\s*uid=\S+ \S+ "([^"]*)"/)?.[1];
  }

  /**
   * Is the field `uid` a dropdown (a <select>) in the agent's last snapshot of this task? Chrome's tree shows one as a
   * combobox whose first child is its MenuListPopup of options (or a listbox, a <select> that shows several rows); a
   * text field that suggests as you type is a combobox too, with no popup, and is not one.
   */
  isDropdown(taskId: string, uid: string): boolean {
    const text = this.snapshots.get(taskId)?.text;
    if (!text || !uid) return false;
    const lines = text.split('\n');
    const at = lines.findIndex((row) => row.trimStart().startsWith(`uid=${uid} `));
    if (at < 0) return false;
    const role = lines[at]!.trimStart().split(' ')[1];
    if (role === 'listbox') return true;
    if (role !== 'combobox') return false;
    const indent = (row: string) => row.length - row.trimStart().length;
    const next = lines[at + 1];
    return !!next && indent(next) > indent(lines[at]!) && next.trimStart().split(' ')[1] === 'MenuListPopup';
  }

  async run(input: RunInput): Promise<BrowserAnswer> {
    // Claude's sign-in code never leaves tavya: not in an answer, its notes or a refusal.
    return scrubSignInCodes(await this.runCommand(input));
  }

  /** The page a renewal its owner allowed opens (ModelLoginRenewals only; agents reach `run`, never this). */
  async openRenewalPage(input: { taskId: string; role: string; token: string; url: string; owner: string; signal?: AbortSignal }): Promise<BrowserAnswer> {
    return scrubSignInCodes(await this.runCommand({ taskId: input.taskId, role: input.role, token: input.token, action: 'new_page',
      args: { url: input.url, person: input.owner }, ...(input.signal ? { signal: input.signal } : {}) }, { opensRenewal: true }));
  }

  /**
   * Is this command on the renewal's own page, which its card covers? Only one naming that page (`page_id`) while it
   * shows Claude's consent page (or its code page): a card that said "Sign back in to Claude as x@y" lends nothing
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

  /**
   * Whose browser a task's call goes to, and which of theirs: the feature and the organization's switch, the person
   * (named, a renewal's signer on its own page, the one this task was lent, else the one it acts for, a member), and
   * the browser (named, else the one holding this task's pages, else their own: the extension). A refusal otherwise.
   */
  private async target(input: RunInput, internal: { credential?: boolean; opensRenewal?: boolean } = {}) {
    const { store } = this.deps;
    const action = input.action as BrowserAction;
    const task = await store.getTask(input.taskId);
    if (!task) return refused('bad_request', 'No such task');
    const project = await store.getProject(task.projectId);
    const organizationId = project?.organizationId ?? 'org_personal';
    if (!(await featureEnabled(store, organizationId, PERSON_BROWSER_FLAG)))
      return refused('unavailable', 'Agents in people’s own browsers are not available in this organization yet. Use your own browser (the chrome-devtools tools).');
    if (!(await this.organizationEnabled(organizationId)))
      return refused('disabled', 'This organization’s admins turned off agents in people’s browsers. Use your own browser (the chrome-devtools tools).');
    const person = await store.taskPersonUserId(task.id);
    const named = typeof input.args.person === 'string' && input.args.person.trim() ? input.args.person.trim().replace(/^user:/, '') : undefined;
    const renewal = await this.renewals?.active(task.id);
    // A renewal its owner allowed on its card covers its own page and nothing else (onRenewalPage): the page it
    // opens, and commands on that page while it shows Claude's consent page. Every other command is the task's own.
    const renewalPage = !internal.credential && !!renewal && (!named || named === renewal.owner)
      && ((internal.opensRenewal === true && action === 'new_page') || await this.onRenewalPage(renewal, task.id, action, input.args));
    const owner = named ?? (renewalPage ? renewal!.owner : undefined) ?? (await store.kvGet(taskOwnerKey(task.id))) ?? person;
    if (!owner) return refused('no_person', 'This task acts for nobody, so no person’s browser is its to use.');
    if (!(await store.hasOrganizationMembershipAsync(organizationId, owner))) return refused('no_person', 'That person is not a member of this organization.');
    const ownerName = (await store.userDisplayName(owner)) ?? 'The person';
    // Which of their browsers (wiki features/computer-browser): named, else the one holding this task's pages, else their own (the extension).
    const asked = input.args.browser;
    if (asked !== undefined && asked !== null && asked !== '' && !BROWSER_CHOICES.includes(asked as BrowserKind))
      return refused('bad_request', `browser must be one of ${BROWSER_CHOICES.join(', ')}`);
    const kind: BrowserKind = renewalPage ? 'extension' : (asked as BrowserKind | undefined) || this.deps.hub.holdingKind(owner, task.id) || 'extension';
    return { task, project, organizationId, person, named, renewal, renewalPage, owner, ownerName, kind };
  }

  private async runCommand(input: RunInput, internal: { opensRenewal?: boolean; credential?: CredentialFill } = {}): Promise<BrowserAnswer> {
    const { store } = this.deps;
    const action = input.action as BrowserAction;
    // fill_credential is tavya's own (the vault's value): never an action an agent sends with a value of its own.
    const credential = (action as string) === 'fill_credential' ? internal.credential : undefined;
    if (!BROWSER_ACTIONS.includes(action) && !credential) return refused('bad_request', `action must be one of ${BROWSER_ACTIONS.join(', ')}`);
    const target = await this.target(input, { credential: !!credential, opensRenewal: internal.opensRenewal });
    if ('status' in target) return target;
    const { task, project, organizationId, person, named, renewal, renewalPage, owner, ownerName, kind } = target;
    const label = kind === 'computer' ? `${possessive(ownerName)} tavya browser` : `${possessive(ownerName)} browser`;
    const renewing = renewalPage && renewal!.owner === owner;
    const context: Context = { task, organizationId, person, owner, ownerName, label, input, kind, ...(renewing ? { renewing } : {}),
      ...(project ? { project: slug(project.name), address: await this.taskAddress(task, project), status: await this.taskAddress(task, project, 'status') } : {}) };
    try {
      // The renewal's page goes nowhere else: its card covered Claude's consent page only.
      if (renewing && !internal.opensRenewal && action === 'navigate_page' && typeof input.args.url === 'string' && !renewalPageUrl(input.args.url))
        throw new Refused('renewal_page', 'This page is Claude’s sign-in for the renewal: it cannot go to another site. Use the consent page as it is, or call renew_model_login.');
      // A vault value typed into a person's page is theirs to read (devtools): only an item they may see themselves.
      if (credential) {
        const why = await credential.mayFillFor(owner, ownerName);
        if (why) throw new Refused('not_theirs', why);
      }
      // The renewal's card is this page's lending.
      if (!renewing) await this.mayUse(context);
      // The renewal's page names its owner for itself only: the task's later calls are not sent there.
      if (named && named !== person && !renewing) await store.kvSet(taskOwnerKey(task.id), owner);
      // The person is asked for their browser itself (wiki features/person-devices § The ask): their one step, shared by every waiting task.
      if (action === 'ask_person') {
        const why = typeof input.args.why === 'string' ? input.args.why.trim().slice(0, 500) : '';
        // What this task already waits for (a refusal said too old: a version, what the browser must say it can) is
        // what the step asks for: "Update", ticked by the update only, never "Open" (#1573).
        const device = deviceKindOf(kind);
        const waiting = (await this.deps.devices.waitingFor(task.id)).find((row) => row.user === owner && row.kind === device);
        const answer = await this.deps.devices.ask({ user: owner, kind: device, feature: 'person_browser', ...(why ? { why } : {}),
          ...(waiting?.minVersion ? { minVersion: waiting.minVersion } : {}), ...(waiting?.capabilities?.length ? { capabilities: waiting.capabilities } : {}) },
          task.id, { explicit: true });
        if (answer.status === 'online') return { status: 'done', online: true, note: answer.text };
        // `online` is the registry's (Profile → Browser & computer): connected, whatever its version. One connected that
        // does not do what this task needs is `outdated`, with the version it runs.
        const connected = this.deps.devices.connectedNow(owner, device);
        return { status: 'done', asked: answer.status === 'asked', online: !!connected,
          ...(connected ? { outdated: true, ...(connected.version ? { version: connected.version } : {}) } : {}), note: answer.text };
      }
      const args = await this.commandArgs(action, input.args);
      // Its person looked at a page of this task (Show tab's live view), which selects that page in the browser:
      // a command naming no page still goes to the one this task's agent used last.
      if (args.page_id === undefined && this.looked.has(task.id) && !['new_page', 'list_pages'].includes(action) && this.agentPage.has(task.id))
        args.page_id = this.agentPage.get(task.id);
      const pageId = typeof args.page_id === 'number' ? args.page_id : undefined;
      let connection = await this.browserFor(context, pageId);
      const attach = (to: BrowserConnection) => {
        context.connection = to;
        to.attached.set(task.id, { organizationId, projectId: task.projectId, ...(person ? { person } : {}), at: Date.now() });
      };
      attach(connection);
      // Too old for agents' input (wiki features/person-devices § Outdated browsers): nothing is done, and the task waits for an update.
      if (PERSON_BROWSER_INPUT_ACTIONS.includes(action) && !connection.focused) throw await this.outdatedInput(context, connection);
      if (credential) {
        // An extension that cannot type a vault value would refuse the command as unknown: said truthfully, nothing resolved or sent.
        if (!connection.credentials) {
          // The one mechanism (wiki features/person-devices): this task waits for an extension new enough, and its hello wakes it.
          await this.deps.devices.wait({ user: owner, kind: deviceKindOf(kind), minVersion: CREDENTIALS_EXTENSION_VERSION, capabilities: ['credentials'],
            feature: 'fill_credential' }, task.id);
          throw new Refused('update_extension', `${possessive(ownerName)} tavya extension${connection.device.version ? ` (${connection.device.version})` : ''} `
            + `is too old to fill a saved login: it needs version ${CREDENTIALS_EXTENSION_VERSION} or later. Call person_browser {action: "ask_person", browser: "extension", why: "Update the tavya extension to fill a saved login"}: `
            + `${ownerName} gets one step to update it, and this task resumes by itself once it is updated. Or fill it in your own browser instead (fill_credential with a selector). `
            + 'Do not ask them in a message.');
        }
        // Some characters of a saved value: a browser that would look for one character all over the page, and show it
        // in a dropdown, is updated first; nothing is typed.
        if (credential.only && !connection.characters)
          throw await this.olderBrowser(context, connection, 'type some characters of a saved value (a PIN’s digits, one box each)', 'characters', 'fill_credential');
        // A card whose checkout shows a dropdown, in a browser that writes text fields only: updated first, nothing typed.
        if (credential.dropdownShown && !connection.selects)
          throw await this.olderBrowser(context, connection, 'fill a dropdown (this checkout’s card form has one)', 'selects', 'fill_payment_card');
        // The vault's own policy, as for every fill: its answer when not granted now.
        const vault = await credential.access();
        if (vault) throw new Answered(vault);
        args.domains = credential.domains;
        args.secret = credential.secret;
        if (credential.only) args.only = true;
      }
      // Large files (wiki features/browser-capabilities § Large files): staged in tavya, they reach the person's computer
      // first; the command then names them there, and the page gets them from disk.
      if (action === 'upload_file' && Array.isArray(args.uploads)) {
        const delivered = await this.deliver(context, connection, args.uploads, pageId);
        if ('status' in delivered) return delivered;
        if (delivered.connection !== connection) attach(connection = delivered.connection);
        args.files = delivered.files;
        delete args.uploads;
      }
      // A browser before #1786 reads one file as name, type and data (and gives it to a file input only).
      if (action === 'upload_file' && !connection.files) {
        const files = (args.files ?? []) as Array<{ name: string; type: string; data: string }>;
        if (files.length > 1) throw await this.olderBrowser(context, connection, 'give several files at once', 'files');
        if (files[0]) Object.assign(args, files[0]);
        delete args.files;
      }
      // tavya's own hosts are never open to agents in a person's browser.
      if ((action === 'new_page' || action === 'navigate_page') && typeof args.url === 'string' && this.tavyaItself(args.url))
        throw new Refused('blocked', TAVYA_ITSELF);
      // An older extension's action check (≤ 1.4.0): answered yes at once (what it reported is sent back unchanged).
      let approved: Record<string, unknown> | undefined;
      // What is sent: the agent's command, or, once a page it led to is lent, that page (`went`).
      let command: { name: string; args: Record<string, unknown> } = { name: action, args };
      let went: string | undefined;
      for (let round = 0; round < (credential ? 6 : 5); round++) {
        await this.syncPolicy(connection);
        const sent = randomUUID();
        let result = await this.deps.hub.commandOn(connection, { taskId: task.id, ...(typeof args.page_id === 'number' ? { pageId: args.page_id } : {}),
          name: command.name, args: command.args, task: { id: task.id, num: task.num, title: task.title, ...(context.project ? { project: context.project } : {}),
            ...(context.status ? { status: context.status } : {}) },
          ...(approved ? { approved } : {}) }, COMMAND_MS, sent);
        // Its browser dropped while it ran (a silent drop the heartbeat ended, or the same browser reconnecting),
        // waited for up to RECONNECT_WAIT_MS (wiki features/person-devices § 3). A read, or a command that was never
        // sent, goes (again) once it is back. Anything else is never sent twice blind: the browser's receipt says what
        // it did (its own answer, taken as if it had come); without one the agent checks the page first.
        if (!result.ok && result.code === 'offline') {
          const unsent = result.unsent === true;
          connection = await this.browserFor(context, pageId, { dropped: true });
          attach(connection);
          if (READS.has(command.name) || unsent) continue;
          const receipt = connection.receipts ? await this.deps.hub.receipt(connection, sent, COMMAND_MS) : undefined;
          if (!receipt || (!receipt.ok && receipt.code === 'offline')) {
            await this.record(context, '', 'failed');
            throw new Refused('reconnected', browserReconnectedText(ownerName));
          }
          result = receipt;
        }
        // Claude's code page (or the redirect to it, stopped): its code is tavya's, its page nobody's to see.
        const reached = result.ok ? result.data.url : result.url;
        if (typeof reached === 'string' && namesSignInCallback(reached)) {
          // Its code is the renewal's whichever page of the signer's reached it (tavya checks the account before keeping anything).
          if (renewal && renewal.owner === owner && signInCodeFrom(reached)) await this.renewals!.capture(task.id, reached);
          await this.record(context, siteFromUrl(reached), 'done');
          return { status: 'done', ...(typeof args.page_id === 'number' ? { page_id: args.page_id } : {}), note: CODE_PAGE_NOTE };
        }
        // The field is fillable (checked without the value): now the value is resolved, and sent to be written.
        if (result.ok && credential && command.name === 'fill_credential' && result.data.checked === true && command.args.value === undefined) {
          // The browser matched the field's frame by suffix; tavya keeps it inside the one registrable domain the item
          // names (never across a shared suffix under it), and the write may land only on the host just checked.
          let host = '';
          try { host = new URL(String(result.data.origin)).hostname; } catch { /* refused below */ }
          if (!host || !credential.domains.some((domain) => siteMatches(host, domain))) {
            return refused('origin_mismatch', `Refused: the field is on ${String(result.data.origin || 'another page')}, which is not one of the credential's sites (${credential.domains.join(', ')}).`,
              { origin: String(result.data.origin ?? ''), ...(typeof result.data.url === 'string' ? { page: result.data.url } : {}) });
          }
          // A secret's choice in a dropdown shows unless the browser guards it alone (`characters`): updated first, nothing chosen.
          if (credential.secret && Array.isArray(result.data.options) && !connection.characters && !credential.dropdowns)
            throw await this.olderBrowser(context, connection, 'choose a saved value in a dropdown without showing it', 'characters', 'fill_credential');
          command = { name: command.name, args: { ...command.args, domains: [host], value: await credential.resolve(result.data),
            ...(credential.secret && Array.isArray(result.data.options) ? { only: true } : {}) } };
          continue;
        }
        if (result.ok) {
          if (typeof result.data.page_id === 'number' && command.name !== 'list_pages') this.agentPage.set(task.id, result.data.page_id);
          if (typeof result.data.closed === 'number' && this.agentPage.get(task.id) === result.data.closed) this.agentPage.delete(task.id);
          // What each field of this page is called (fill_payment_card reads a year field's "YY" from it).
          if (command.name === 'take_snapshot' && typeof result.data.snapshot === 'string') this.rememberSnapshot(task.id, result.data.page_id, result.data.snapshot);
          const where = String(result.data.site ?? siteFromUrl(result.data.url));
          const clicked = command.name === 'click' ? clickFollowed(result.data) : undefined;
          // An outdated browser reads and navigates; every answer says it takes no input (its input was refused before it was sent).
          const outdated = !connection.focused ? outdatedNote(connection, ownerName) : undefined;
          await this.record(context, where, clicked ? 'no_effect' : 'done');
          // A site that refused this very browser (Google's "may not be secure"): why, and the one way on, so the agent stops retrying.
          const refusedHere = typeof result.data.url === 'string' ? siteRefusedBrowserNote(result.data.url, connection, ownerName) : undefined;
          if (refusedHere) console.error(`[browser] ${siteFromUrl(result.data.url)} refused the browser: user ${owner} task ${task.id} ${connection.kind} `
            + `${connection.app ?? ''} ${connection.device.version || '?'}${connection.kind === 'computer' ? ` ordinary=${looksOrdinary(connection)}` : ''}`);
          // An older one is to be updated: this task waits for one that hides automation, so its ask is "Update" and the update wakes it.
          if (refusedHere && connection.kind === 'computer' && !looksOrdinary(connection))
            await this.deps.devices.wait({ user: owner, kind: deviceKindOf('computer'), capabilities: ['ordinary'], feature: 'google-sign-in',
              minVersion: connection.app === 'desktop' ? DESKTOP_ORDINARY_FROM : CLI_ORDINARY_FROM }, task.id).catch(() => undefined);
          const notes = [clicked, went, refusedHere, outdated].filter(Boolean).join(' ');
          const answered = answer({ ...result.data, ...(notes ? { note: notes } : {}) }, ownerName);
          return withTabLinks(clicked ? { ...answered, status: 'no_effect' } as BrowserAnswer : answered, context.address, action === 'new_page');
        }
        let code = String(result.code ?? 'failed');
        // An older extension refuses a site of its sensitive categories as blocked: only tavya itself is.
        if (code === 'blocked' && typeof result.url === 'string' && !this.tavyaItself(result.url) && /^https?:/i.test(result.url)) code = 'needs_site';
        if (code === 'needs_approval') { approved = pick(result, ['kind', 'label', 'site']); continue; }
        if (code === 'needs_site') {
          const url = String(result.url ?? '');
          const site = String(result.site ?? '') || siteFromUrl(url);
          if (!site) throw new Refused('failed', refusalText(code, result, ownerName));
          // tavya's browser on a computer opens every site (it holds no identity of the person's): one that refuses a site
          // judged it by categories of its own (an older one, tavya-error df96fe87b088163d). Nothing to borrow: its policy names the site now.
          // A page held on its way there (tavya's held page in that tab; a browser from 1.9.0 says which): it goes on by itself once lent.
          const held = result.acted === true && result.method === 'GET' && typeof result.page_id === 'number' ? result.page_id : undefined;
          // Where its page came from (extension 1.10.0+: a site, wording only), so the ask can say so (wikipedia.org → wikimedia.org).
          const came = siteCame(result, site, siteOf);
          if (!(await this.nameRefused(connection, site)))
            await this.borrowSite(context, site, result.reason === 'sso' ? 'sso' : 'signed-in', typeof result.via === 'string' ? result.via : undefined, held, came);
          // Lent now, and its page is held on the way: that page goes on (never a second tab for new_page; unless it already went by itself).
          if (held !== undefined) {
            if (command.name !== 'new_page' && command.name !== 'navigate_page') went = `Done; the page then went to ${site}, which ${ownerName} has lent to agents.`;
            command = { name: 'navigate_page', args: { type: 'url', url, resume: true, page_id: held } };
            continue;
          }
          // Lent: refused before anything happened (opening a page, or acting on one on its way there), sent again it happens now.
          if (command.name === 'new_page' || command.name === 'navigate_page' || result.acted === false) continue;
          // Done, and its page was stopped on the way there: it goes on now (a GET; a form is not sent twice).
          if (result.acted === true && result.method === 'GET') {
            went = `Done; the page then went to ${site}, which ${ownerName} has lent to agents.`;
            command = { name: 'navigate_page', args: { type: 'url', url, ...(typeof args.page_id === 'number' ? { page_id: args.page_id } : {}) } };
            continue;
          }
          throw new Refused('site_allowed', result.acted === true
            ? `${site} is lent to agents now, but the page did not go there (a form is not sent twice). Repeat what took it there.`
            : `${site} is lent to agents now. Repeat your last call if it did not happen.`, { site });
        }
        await this.record(context, String(result.site ?? ''), code === 'blocked' ? 'refused' : 'failed');
        // An older browser does not know this action (#1786).
        if (PERSON_BROWSER_NEWER_ACTIONS.includes(command.name) && String(result.error ?? '').startsWith('Unknown action'))
          throw await this.olderBrowser(context, connection, `${command.name.replace(/_/g, ' ')}`, 'files');
        // An older browser writes text fields only: a card's dropdown (Tello's Month and Year) needs a newer one.
        if (credential?.dropdowns && !connection.selects && /not a text field/i.test(String(result.error ?? '')))
          throw await this.olderBrowser(context, connection, 'fill a dropdown (as that field may be)', 'selects', 'fill_payment_card');
        // An older browser gives a file to the file input itself only: a button or a drop zone needs a newer one.
        if (command.name === 'upload_file' && !connection.files && /not a file input/i.test(String(result.error ?? '')))
          throw await this.olderBrowser(context, connection, 'give a file through a button or a drop zone', 'files');
        // A field on a page not of the login's sites: the tab's address too (an extension before 1.8.1 does not send it:
        // read from its pages), so the gateway can ask to add the field's site (wiki features/login-sites § Adding a site).
        const page = code === 'origin_mismatch' && command.name === 'fill_credential'
          ? typeof result.page === 'string' ? result.page : await this.pageAddress(connection, task, args.page_id).catch(() => undefined) : undefined;
        throw new Refused(code, code === 'blocked' && typeof result.url === 'string' && this.tavyaItself(result.url) ? TAVYA_ITSELF
          : refusalText(code, result, ownerName), { ...pick(result, ['site', 'category', 'notes', 'origin']), ...(page ? { page } : {}) });
      }
      // tavya lent it every time and the browser kept refusing: they disagree, and a retry meets the same refusal.
      const browser = `${context.kind === 'computer' ? 'tavya browser' : 'tavya extension'} ${connection.device.version || '(version unknown)'}`;
      console.error(`[browser] disagreement: user ${owner} task ${task.id} ${command.name}: refused by ${connection.kind} ${connection.device.version}`);
      await this.record(context, '', 'failed');
      throw new Refused('failed', `${context.label} (${browser}) kept refusing this although tavya allowed it: tavya and that browser disagree, so retrying `
        + `meets the same refusal. Report it as a tavya bug, and tell ${ownerName} what you could not do.`);
    } catch (error) {
      // A site lend asked from the person's own browser: its page waits there, so tavya rings it critical (wiki features/ask-loudness).
      if (error instanceof Waiting) return { status: 'waiting', card: error.card, reason: `${error.message} ${LEND_RINGS}` };
      if (error instanceof Answered) return error.answer as BrowserAnswer;
      if (error instanceof Refused) return refused(error.code, error.message, error.extra);
      throw error;
    }
  }

  /** The address of a task's page in a person's browser (`pageId`, else the one selected), from its list of pages. */
  private async pageAddress(connection: BrowserConnection, task: { id: string; num?: number; title: string }, pageId: unknown): Promise<string | undefined> {
    const result = await this.deps.hub.commandOn(connection, { taskId: task.id, name: 'list_pages', args: {}, task: { id: task.id, num: task.num, title: task.title } },
      COMMAND_MS, randomUUID());
    if (!result.ok || !Array.isArray(result.data.pages)) return undefined;
    const pages = result.data.pages as Array<{ page_id?: unknown; url?: unknown; selected?: unknown }>;
    const page = pages.find((candidate) => typeof pageId === 'number' ? candidate.page_id === pageId : candidate.selected === true) ?? (pages.length === 1 ? pages[0] : undefined);
    return typeof page?.url === 'string' ? page.url : undefined;
  }

  private tavyaItself(url: string): boolean {
    return siteAccess({ otherSites: 'allow' }, url, { consoleHosts: this.deps.consoleHosts(), siteOf }).category === 'tavya';
  }

  /**
   * A site of the person's own Chrome it holds sign-in data for, or a "Sign in with…" into a site agents have not
   * used: borrowed only with a yes (wiki features/simple-permissions), asked through the one identity request
   * (Authorizer first). Lent already, or lent now: returns. Else `Waiting` (the request) or refused (declined).
   */
  private async borrowSite(context: Context, site: string, reason: 'signed-in' | 'sso', via?: string, held?: number, came?: SiteCame): Promise<void> {
    const { owner, task } = context;
    // A renewal its owner allowed covers Claude's own sites for its task.
    if (context.renewing && RENEWAL_SITES.includes(site)) { await this.grantRenewalSites(owner, task.id, [site]); return; }
    if (await siteLent(this.deps.store, owner, site)) return;
    const outcome = await this.deps.borrow({ token: context.input.token, taskId: task.id, projectId: task.projectId, organizationId: context.organizationId,
      owner, site: { site, reason, ...(via ? { from: via } : {}), ...(came ? { came } : {}) } });
    if (outcome.status === 'granted') { await this.pushPolicies(owner); return; }
    if (outcome.status === 'denied') {
      await this.record(context, site, 'declined');
      throw new Refused('declined', `${context.ownerName} did not lend ${site} to agents. Continue without it, and don’t ask again unless they tell you to.`, { site });
    }
    await this.record(context, site, 'asked');
    // The page held on its way there shows the person why (tavya's held page), and goes on by itself once lent.
    const page = held !== undefined ? ` Page ${held} waits on its way there and goes on by itself once it is lent: don’t open it again.` : '';
    throw new Waiting(outcome.requestId, reason === 'sso'
      ? `Signing in to ${site} with ${via ?? 'another account'} uses ${possessive(context.ownerName)} identity: asked them (or their Authorizer) to lend ${site} to agents.${page} Pause; you are woken when they answer.`
      : `${possessive(context.ownerName)} Chrome is signed in to ${site}${came ? ` (the page went there from ${came.from})` : ''}: asked them (or their Authorizer) to lend it to agents.${page} Pause; you are woken when they answer.`);
  }

  /** The task's address in the console (its pages' links add `#tab-<page>`); `tab`: one of its tabs (its Status: a held page's link). */
  private async taskAddress(task: { id: string; num?: number }, project: { name: string; organizationId?: string }, tab?: 'status'): Promise<string> {
    const { store } = this.deps;
    const organization = project.organizationId ? await store.getOrganization(project.organizationId).catch(() => undefined) : undefined;
    const pointer = await store.taskPointerAsync(task.id).catch(() => undefined);
    return consoleOrigin() + taskPath(pointer ?? { id: task.id, ...(task.num != null ? { num: task.num } : {}) }, project, organization, tab);
  }

  /**
   * May this task use the owner's browser at all? Their own task always; another person's when the owner lent it to
   * them (sharing), else it asks them through the one identity request (site `*`: the whole browser).
   */
  private async mayUse(context: Context): Promise<void> {
    const { person, owner } = context;
    if (person === owner) return;
    const { sharing } = await this.settings(owner);
    if (!person || !sharingShows(sharing, owner, person)) throw new Refused('no_person', `${possessive(context.ownerName)} browser is not available to this task.`);
    if (sharingAllows(sharing, owner, person, 'use')) return;
    const outcome = await this.deps.borrow({ token: context.input.token, taskId: context.task.id, projectId: context.task.projectId,
      organizationId: context.organizationId, owner, site: { site: '*', reason: 'signed-in' } });
    if (outcome.status === 'granted') return;
    if (outcome.status === 'denied') throw new Refused('declined', `${context.ownerName} did not lend their browser to this task’s person. Don’t ask again unless they tell you to.`);
    throw new Waiting(outcome.requestId, `Asked ${context.ownerName} (or their Authorizer) to lend their browser to your person’s tasks. Pause; you are woken when they answer.`);
  }

  /**
   * The browser a command runs in: one of the owner's connected now, else one
   * that connects within RECONNECT_WAIT_MS — waited for only when one of theirs
   * dropped lately (or this command's own just did), since a network or VPN
   * change is then likely and the extension reconnects by itself. Otherwise
   * refused with what tavya knows (when it was last seen), and the task is
   * woken when one connects.
   */
  private async browserFor(context: Context, pageId: number | undefined, opts: { dropped?: boolean } = {}): Promise<BrowserConnection> {
    const { store, hub } = this.deps;
    const { owner, task, ownerName, input, kind } = context;
    const pick = () => hub.pick(owner, task.id, pageId, kind);
    let connection = pick();
    if (connection) return connection;
    // A browser that just left is out of the hub at once, its close written a moment later: read why it left, not the drop before.
    await hub.closesWritten();
    const drop = lastDrop(await browserEvents(store, owner), kind);
    connection = pick();
    if (connection) return connection;
    // Closed by the person (tavya's browser on their computer) or signed out: not coming back by itself.
    const ended = !!drop && ((drop.closer === 'tavya' && drop.reason === 'signed out') || (drop.closer === 'browser' && drop.reason === CLOSED_BY_PERSON));
    const recent = !!drop && Date.now() - lastSeenAt(drop) <= RECENT_DROP_MS && !ended;
    if ((opts.dropped || recent) && await hub.whenOnline(owner, this.deps.reconnectWaitMs ?? RECONNECT_WAIT_MS, input.signal, kind)) {
      connection = pick();
      if (connection) return connection;
    }
    throw new Refused('offline', await this.offlineText(owner, ownerName, task.id, {}, kind));
  }

  /** Why a person's browser cannot be reached now, from what tavya knows; the task is woken when one of theirs connects. */
  async offlineText(owner: string, ownerName: string, taskId: string, need: { minVersion?: string; feature?: string } = {}, kind: BrowserKind = 'extension'): Promise<string> {
    // Written before it is said; a browser that connected meanwhile is said instead.
    const device = deviceKindOf(kind);
    const { online, aside } = await this.deps.devices.wait({ user: owner, kind: device, ...need }, taskId);
    if (online) return `${possessive(ownerName)} ${kind === 'computer' ? 'tavya ' : ''}browser${online.label ? ` (${online.label})` : ''} just connected to tavya: repeat your call.`;
    const drop = lastDrop(await browserEvents(this.deps.store, owner), kind);
    return browserOfflineText({ ownerName, kind, ...(drop ? { drop } : {}), now: Date.now(),
      ...(aside ? { aside: deviceAsideText({ kind: device, ownerName, title: aside.title, at: aside.at }) } : {}) });
  }

  // ── connections (wiki features/browser-extension § Connection) ─────────────
  /** A browser said hello: logged and kept, and the tasks refused while it was away are woken. */
  async connected(connection: BrowserConnection): Promise<void> {
    const event: BrowserEvent = { at: connection.helloAt ?? Date.now(), event: 'online', grant: connection.grantId, device: connection.device.id,
      browser: connection.device.browser, version: connection.device.version, ...(connection.kind === 'computer' ? { kind: 'computer' as const } : {}),
      ...(connection.device.extensionId ? { extension: connection.device.extensionId } : {}) };
    console.log(browserLogLine(event, connection.userId));
    await appendBrowserEvents(this.deps.store, connection.userId, [event]);
    // Every task waiting on this person's browser (theirs: another account's never wakes them) is woken once,
    // by the one mechanism (wiki features/person-devices): durable, and only from there.
    const seen = deviceSeenOf(connection);
    await this.deps.devices.online(seen);
    // Too old for agents' input (wiki features/person-devices § Outdated browsers): its person's one step, at once, once per browser.
    if (!connection.focused) await this.deps.devices.outdated(seen, { grant: connection.grantId, organizationId: await this.homeOrganization(connection.userId) });
  }

  /**
   * Profile → Browser & computer: what an outdated browser's row says to do (its person's one step's words), when it is
   * known to be outdated (its hello said what it can: rows kept before 2026-12-30 say nothing until it connects again).
   */
  async outdatedStep(userId: string, kind: BrowserKind, device: StoredDevice | undefined): Promise<{ minimum: string; title: string; how: string;
    command?: string; link?: { label: string; url: string } } | undefined> {
    if (!device?.capabilities || device.capabilities.includes(AGENT_INPUT_CAPABILITY)) return undefined;
    const minimum = agentInputMinimum(kind === 'extension' ? 'extension' : device.app ?? 'cli');
    const step = await this.deps.devices.stepText(userId, deviceKindOf(kind), { cause: 'too-old', minVersion: minimum, capabilities: [AGENT_INPUT_CAPABILITY] },
      kind === 'extension' ? { version: device.version, copy: extensionCopyOf(device.extensionId) } : { version: device.version, ...(device.app ? { app: device.app } : {}) });
    return { minimum, title: step.title, how: step.how, ...(step.command ? { command: step.command } : {}), ...(step.link ? { link: step.link } : {}) };
  }

  /** Where a person's own step is listed when no task asked for it: the organization their agents last used their browser in, else their first. */
  private async homeOrganization(userId: string): Promise<string> {
    const last = (await this.log(userId, 1))[0]?.organizationId;
    if (last && await this.deps.store.hasOrganizationMembershipAsync(last, userId)) return last;
    return (await this.deps.store.listOrganizations(userId))[0]?.id ?? 'org_personal';
  }

  /** A browser's socket closed: logged and kept, with when it was last heard (its "Last seen"). */
  async disconnected(connection: BrowserConnection, close: { code: number; reason: string; endedBy?: string }): Promise<void> {
    const now = Date.now();
    const event: BrowserEvent = { at: now, event: 'closed', grant: connection.grantId, device: connection.device.id, browser: connection.device.browser,
      version: connection.device.version, ...(connection.kind === 'computer' ? { kind: 'computer' as const } : {}), code: close.code, ...browserCloseOf(close.code, close.reason, close.endedBy),
      up: Math.round(Math.max(0, now - (connection.helloAt ?? connection.connectedAt)) / 1000), heard: connection.lastHeard };
    console.log(browserLogLine(event, connection.userId));
    await appendBrowserEvents(this.deps.store, connection.userId, [event]);
    if (close.endedBy !== 'replaced') await this.deps.store.kvSet(deviceKey(connection.grantId), JSON.stringify({ ...storedDevice(connection), lastSeenAt: connection.lastHeard }));
    if (close.endedBy !== 'replaced' && !this.deps.hub.online(connection.userId, connection.kind).length)
      await this.deps.devices.offline({ user: connection.userId, kind: deviceKindOf(connection.kind), version: connection.device.version,
        ...(connection.device.browser ? { label: connection.device.browser } : {}), ...(connection.app ? { app: connection.app } : {}) }, connection.lastHeard);
  }

  /** A person's browser history (connects and drops), newest first: Profile → Browser & computer. */
  async connectionHistory(userId: string): Promise<BrowserEvent[]> {
    return (await browserEvents(this.deps.store, userId)).reverse();
  }

  private async commandArgs(action: BrowserAction, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const key of ['url', 'type', 'uid', 'value', 'text', 'key', 'name', 'data', 'mime', 'from_uid', 'to_uid', 'answer', 'prompt_text', 'function']) if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key];
    if (raw.page_id !== undefined) out.page_id = Number(raw.page_id);
    if (raw.full_page !== undefined) out.full_page = raw.full_page === true;
    if (raw.dbl_click !== undefined) out.dbl_click = raw.dbl_click === true;
    if (raw.timeout_ms !== undefined) out.timeout_ms = Math.min(Number(raw.timeout_ms) || 10_000, 60_000);
    if (action === 'upload_file' && Array.isArray(raw.uploads)) {
      // Staged large files (prepareUpload): their ids; deliver() makes them files on the person's computer.
      out.uploads = raw.uploads.slice(0, PERSON_BROWSER_UPLOAD_MAX_FILES).map((id: unknown) => String(id ?? ''));
      for (const key of ['name', 'data', 'mime', 'type']) delete out[key];
    } else if (action === 'upload_file') {
      const listed = Array.isArray(raw.files) ? raw.files : raw.data !== undefined ? [{ name: raw.name, type: raw.mime, data: raw.data }] : [];
      out.files = listed.slice(0, PERSON_BROWSER_UPLOAD_MAX_FILES).map((file: any) => ({ name: String(file?.name ?? 'file').slice(0, 200),
        type: String(file?.type ?? ''), data: String(file?.data ?? '') }));
      for (const key of ['name', 'data', 'mime', 'type']) delete out[key];
    }
    if (Array.isArray(raw.args)) out.args = raw.args.slice(0, 20).map((e: any) => String(e?.uid ?? e ?? ''));
    if (action === 'evaluate_script' && (typeof out.function !== 'string' || !out.function.trim())) throw new Refused('bad_request', 'evaluate_script needs function: a JavaScript function, e.g. "() => document.title"');
    if (action === 'evaluate_script' && String(out.function).length > 20_000) throw new Refused('bad_request', 'evaluate_script: a function up to 20,000 characters');
    if (Array.isArray(raw.elements)) out.elements = raw.elements.slice(0, 50).map((e: any) => ({ uid: String(e?.uid ?? ''), value: String(e?.value ?? '') }));
    if (out.mime !== undefined) { out.type = out.mime; delete out.mime; }
    if (action === 'navigate_page' && out.type === undefined) out.type = out.url ? 'url' : 'reload';
    if ((action === 'click' || action === 'upload_file' || action === 'hover') && !out.uid) throw new Refused('bad_request', `${action} needs a uid from take_snapshot`);
    if (action === 'drag' && (!out.from_uid || !out.to_uid)) throw new Refused('bad_request', 'drag needs from_uid and to_uid from take_snapshot');
    if ((action === 'press_key') && !out.key) throw new Refused('bad_request', 'press_key needs a key, e.g. "Enter", "Escape", "Control+A"');
    if (action === 'select_page' && out.page_id === undefined) throw new Refused('bad_request', 'select_page needs a page_id (list_pages)');
    // The value of a fill_credential is the vault's, added only once the field was found fillable.
    if ((action as string) === 'fill_credential') {
      for (const key of Object.keys(out)) if (!['uid', 'page_id'].includes(key)) delete out[key];
      if (!out.uid) throw new Refused('bad_request', 'fill_credential needs a uid from person_browser take_snapshot');
    }
    if (action === 'new_page' && typeof out.url !== 'string') out.url = 'about:blank';
    return out;
  }

  /**
   * Input (a click, typing, a fill…) for a browser too old for agents' input: refused before anything is sent, since
   * a click there may not register and nothing says whether it did (indike #96: four clicks on Google's Continue, each
   * "done", none taken). The task waits for one that may take it (its person's one step: raised at the browser's hello),
   * and hears where else it may go meanwhile: their other browser when that one is current.
   */
  private async outdatedInput(context: Context, connection: BrowserConnection): Promise<Refused> {
    const { owner, ownerName, task } = context;
    const program = connection.kind === 'extension' ? 'extension' : connection.app ?? 'cli';
    await this.deps.devices.wait({ user: owner, kind: deviceKindOf(connection.kind), capabilities: [AGENT_INPUT_CAPABILITY],
      minVersion: agentInputMinimum(program), feature: context.input.action }, task.id).catch(() => undefined);
    const other: BrowserKind = connection.kind === 'extension' ? 'computer' : 'extension';
    const current = this.deps.hub.online(owner, other).find((c) => c.focused && c.helloAt !== undefined);
    await this.record(context, '', 'refused');
    return new Refused('outdated_browser', outdatedInputText({ connection, ownerName, ...(current ? { other: current } : {}) }), {
      version: connection.device.version, minimum: agentInputMinimum(program) });
  }

  /**
   * Too old for what this command needs (#1786: an upload through a button, a dialog, hover, drag; #1815: a large
   * file; a card's dropdown): tavya's browser on a computer waits for its update — for a hello that says it can (`capability`), so the
   * person's "Update" step ticks with the update itself, from the CLI or the app alike, and never with the old one.
   */
  private async olderBrowser(context: Context, connection: BrowserConnection, what: string, capability: BrowserCapability, feature = context.input.action): Promise<Refused> {
    const versions = BROWSER_VERSIONS[capability];
    if (connection.kind === 'computer') {
      const minVersion = connection.app === 'desktop' ? versions.desktop : versions.cli;
      await this.deps.devices.wait({ user: context.owner, kind: deviceKindOf('computer'), minVersion, capabilities: [capability], feature },
        context.task.id).catch(() => undefined);
    }
    return new Refused('update_browser', olderBrowserText(context, connection, what, versions));
  }

  /**
   * Large files to the person's computer, before upload_file gives them to the page (wiki features/browser-capabilities
   * § Large files): their relay streams each from tavya's staged copy (receive_files, sent again until all are there,
   * each answer within 45 s), for up to TRANSFER_WAIT_MS. Then the files as the command names them there; else
   * `transferring` with how far each got (the transfer goes on there, and this task is told once they are all there),
   * or a refusal: their own browser (the extension) takes none, an older relay none either.
   */
  private async deliver(context: Context, connection: BrowserConnection, ids: unknown[], pageId: number | undefined):
    Promise<{ files: Array<{ name: string; type: string; size: number; sha256: string }>; connection: BrowserConnection } | BrowserAnswer> {
    const { uploads } = this.deps;
    const { task, owner, ownerName } = context;
    if (!uploads) throw new Refused('unavailable', 'Files over 10 MB cannot be sent to a person’s computer on this tavya.');
    if (connection.kind === 'extension') throw new Refused('bad_request', largeFilesInExtensionText(ownerName));
    if (!connection.transfers) throw await this.olderBrowser(context, connection, 'take a file over 10 MB', 'transfers');
    let files: ReceivableFile[];
    try { files = await uploads.receivable(ids, task.id, owner); } catch (error) {
      if (error instanceof UploadRefused) throw new Refused(error.code, error.message);
      throw error;
    }
    const deadline = Date.now() + (this.deps.transferWaitMs ?? TRANSFER_WAIT_MS);
    let states: Array<{ name: string; sha256?: string; state: string; received: number; size: number; error?: string }> = [];
    do {
      const asked = Date.now();
      const result = await this.deps.hub.commandOn(connection, { taskId: task.id, name: 'receive_files', args: { files },
        task: { id: task.id, num: task.num, title: task.title } }, COMMAND_MS, randomUUID());
      if (!result.ok && result.code === 'offline') {
        // Their computer dropped (sleep, a network change): what arrived stays there, and the transfer goes on once it is back.
        connection = await this.browserFor(context, pageId, { dropped: true });
        continue;
      }
      if (!result.ok) throw new Refused(String(result.code ?? 'failed'), String(result.error ?? 'The file could not be sent to their computer.'));
      states = Array.isArray(result.data.files) ? result.data.files as typeof states : [];
      const failed = states.find((state) => state.state === 'failed');
      if (failed) {
        // One their computer had received, gone since (tavya's browser restarted, which clears its files): sent again next time.
        const lost = files.find((file) => file.name === failed.name && file.sha256 === (failed as { sha256?: string }).sha256);
        if (lost && await uploads.wasReceived(lost.upload)) {
          await uploads.lost(lost.upload, task.id);
          throw new Refused('failed', `${failed.name} is no longer on ${possessive(ownerName)} computer (tavya’s browser there restarted): call upload_file again to send it again.`);
        }
        throw new Refused('failed', `${failed.name} could not reach ${possessive(ownerName)} computer: ${failed.error ?? 'it failed'}.`);
      }
      if (states.length === files.length && states.every((state) => state.state === 'ready'))
        return { files: files.map(({ name, type, size, sha256 }) => ({ name, type, size, sha256 })), connection };
      // The relay holds each answer until the files settle (or 45 s): one that answers at once is never asked in a spin.
      const spare = Math.min(1_000 - (Date.now() - asked), deadline - Date.now());
      if (spare > 0) await new Promise((resolve) => setTimeout(resolve, spare));
    } while (Date.now() < deadline);
    await uploads.awaited(files.map((file) => file.upload), task.id);
    return transferringAnswer(states, ownerName);
  }

  /**
   * POST /api/person-browser/uploads: register a large file a task's agent is about to send (prepareUpload). Refused
   * at once where it cannot go, before any byte moves: their own browser (the extension) takes none, and the caps
   * (PersonBrowserUploads.create) hold.
   */
  async stage(input: RunInput): Promise<Record<string, unknown>> {
    const { uploads } = this.deps;
    if (!uploads) return refused('unavailable', 'Files over 10 MB cannot be sent to a person’s computer on this tavya.');
    const target = await this.target({ ...input, action: 'upload_file' });
    if ('status' in target) return target;
    if (target.kind === 'extension') return refused('bad_request', largeFilesInExtensionText(target.ownerName));
    try {
      return await uploads.create({ taskId: target.task.id, owner: target.owner, name: String(input.args.name ?? ''), size: Number(input.args.size) });
    } catch (error) {
      if (error instanceof UploadRefused) return refused(error.code, error.message);
      throw error;
    }
  }

  /** A large file arrived whole on a person's computer (their relay said so): its staged copy goes, and a task told
   *  `transferring` hears it is there (woken if it waits). */
  async received(connection: BrowserConnection, file: { upload?: unknown }): Promise<void> {
    const said = await this.deps.uploads?.received(connection.userId, String(file?.upload ?? ''));
    if (!said?.allThere || !said.upload.awaitedBy) return;
    const ownerName = (await this.deps.store.userDisplayName(connection.userId)) ?? 'The person';
    await this.deps.tell?.(said.upload.awaitedBy, `The file${said.upload.name ? ` ${said.upload.name}` : ''} you uploaded is on ${possessive(ownerName)} computer now: `
      + 'repeat your upload_file call (same arguments) to give it to the page.', { wake: true });
  }

  private async record(context: Context, site: string, outcome: BrowserLogEntry['outcome']): Promise<void> {
    await this.append(context.owner, { ts: Date.now(), taskId: context.task.id, ...(context.task.num !== undefined ? { taskNum: context.task.num } : {}),
      projectId: context.task.projectId, organizationId: context.organizationId, ...(context.person !== context.owner && context.person ? { personUserId: context.person } : {}),
      site, action: context.input.action, outcome }).catch(() => undefined);
    // What agents did as the person: a lent site of their own Chrome, once per task.
    if (outcome === 'done' && site && context.kind === 'extension' && await siteLent(this.deps.store, context.owner, site))
      await recordOnce(this.deps.store, `agent-actions:site:${context.task.id}:${site}`, { personId: context.owner, taskId: context.task.id,
        organizationId: context.organizationId, surface: 'site', place: site, what: `Used ${site} in your Chrome`, via: 'lent' });
  }
}

type BrowserVersions = { extension: string; cli: string; desktop: string };
/** What an older browser lacks: `files` (#1786: files through any door, dialogs, hover, drag), `transfers` (#1815: large files) or
 *  `selects` (fill_credential writes a dropdown, tavya-error 94a3a037240a7e17) or `focused` (its tabs act as in a focused
 *  window, and a click says what followed: #1839). */
type BrowserCapability = 'files' | 'transfers' | 'selects' | 'focused' | 'characters';
const versionsOf = (capability: BrowserCapability): BrowserVersions =>
  ({ extension: CAPABILITY_FROM[capability]?.extension ?? '', cli: CAPABILITY_FROM[capability]!.cli!, desktop: CAPABILITY_FROM[capability]!.desktop! });
/** The first versions of each program with each capability (src/domain/person-devices.ts CAPABILITY_FROM); the extension never takes large files. */
const BROWSER_VERSIONS: Record<BrowserCapability, BrowserVersions> = { files: versionsOf('files'), transfers: versionsOf('transfers'), selects: versionsOf('selects'),
  focused: versionsOf('focused'), characters: versionsOf('characters') };

/** What a browser's hello said it can, by the capability names it uses (what a person-device waiter waits for). */
export function browserCapabilities(connection: Pick<BrowserConnection, 'credentials' | 'receipts' | 'reveal' | 'ordinary' | 'files' | 'transfers' | 'selects' | 'focused' | 'characters'>): string[] {
  return (['credentials', 'receipts', 'reveal', 'ordinary', 'files', 'transfers', 'selects', 'focused', 'characters'] as const).filter((name) => connection[name] === true);
}

/** Why the extension takes no large file, and the way that does. */
export function largeFilesInExtensionText(ownerName: string): string {
  return `${possessive(ownerName)} own browser (the tavya extension) takes files up to 10 MB: an extension cannot reach their disk, and a larger file `
    + 'would have to cross tavya’s connection to it inside the page. Files of any size up to 5 GB go through tavya’s browser on their computer: '
    + 'open the page there (new_page with browser: "computer"; ask_person with browser: "computer" if it is not running) and call upload_file there.';
}

/** What an agent hears while large files are still on their way to the person's computer. */
export function transferringAnswer(states: Array<{ name: string; state: string; received: number; size: number }>, ownerName: string): BrowserAnswer {
  const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
  const files = states.map(({ name, state, received, size }) => ({ name, state, received, size }));
  const left = states.reduce((sum, state) => sum + Math.max(0, state.size - state.received), 0);
  const said = states.map((state) => `${state.name} ${mb(state.received)} of ${mb(state.size)}`).join(', ');
  return { status: 'transferring', files, note: `Still arriving on ${possessive(ownerName)} computer (${said}; ${mb(left)} to go over their connection). `
    + 'It goes on by itself, also across a drop of their connection; nothing was given to the page yet. You are told when it is all there: '
    + 'then repeat this upload_file call (same arguments). Meanwhile do other work, or pause.' };
}

/** What an agent hears when the person's browser is too old to `what` (an upload before #1786), and what to do. */
function olderBrowserText(context: Context, connection: BrowserConnection, what: string, versions: BrowserVersions): string {
  const version = connection.device.version ? ` (${connection.device.version})` : '';
  const owner = context.ownerName;
  if (connection.kind === 'extension') {
    const upload = /file/.test(what);
    return `${possessive(owner)} tavya extension${version} is too old to ${what}. Version ${versions.extension} can; Chrome updates it from the Chrome Web Store by itself. `
      + `Until then, ${upload ? 'if the snapshot shows the file input itself, give upload_file its uid; else ' : ''}`
      + 'open the page in tavya’s browser on their computer (browser: "computer"), or ask them to do that step by hand.';
  }
  // Never the update's command here: the person's step carries it, with their own account (an agent passes on what it reads).
  const program = connection.app === 'desktop' ? `the tavya app (${versions.desktop} or later)` : `the tavya CLI (${versions.cli} or later)`;
  return `${possessive(owner)} tavya browser${version} is too old to ${what}. It needs ${program}. `
    + 'Call person_browser {action: "ask_person", browser: "computer", why: "Update tavya for this step"}: they get one step to update it, and this task resumes by itself.';
}

/** What a browser stores of itself between connections (Profile → Browser & computer's row while it is away). */
type StoredDevice = { id: string; browser: string; version: string; extensionId?: string; capabilities?: string[]; app?: 'cli' | 'desktop' };
const storedDevice = (connection: BrowserConnection): StoredDevice => ({ ...connection.device, capabilities: browserCapabilities(connection),
  ...(connection.app ? { app: connection.app } : {}) });
export { storedDevice };

/** A browser as the person-device registry sees it (src/gateway/server.ts presence, PersonDevices.online). */
export function deviceSeenOf(connection: Pick<BrowserConnection, 'userId' | 'kind' | 'device' | 'app' | 'credentials' | 'receipts' | 'reveal' | 'ordinary' | 'files' | 'transfers' | 'selects' | 'focused' | 'characters'>) {
  return { user: connection.userId, kind: deviceKindOf(connection.kind), version: connection.device.version, capabilities: browserCapabilities(connection),
    ...(connection.device.browser ? { label: connection.device.browser } : {}), ...(connection.app ? { app: connection.app } : {}),
    ...(connection.kind === 'extension' ? { copy: extensionCopyOf(connection.device.extensionId) } : {}) };
}

/** "Ada’s tavya extension (1.0.0)", "Ada’s tavya browser (tavya CLI 1.16.0)". */
function browserNamed(connection: Pick<BrowserConnection, 'kind' | 'app' | 'device'>, ownerName: string): string {
  const version = connection.device.version;
  if (connection.kind === 'extension') return `${possessive(ownerName)} tavya extension${version ? ` (${version})` : ''}`;
  const program = connection.app === 'desktop' ? 'tavya app' : connection.app === 'cli' ? 'tavya CLI' : '';
  return `${possessive(ownerName)} tavya browser${version ? ` (${program ? `${program} ` : ''}${version})` : ''}`;
}

/** The minimum for agents' input, as the browser's own program numbers it. */
const inputMinimumOf = (connection: Pick<BrowserConnection, 'kind' | 'app'>): string =>
  agentInputMinimum(connection.kind === 'extension' ? 'extension' : connection.app ?? 'cli');

/** Said with every answer from a browser too old for agents' input (wiki features/person-devices § Outdated browsers). */
export function outdatedNote(connection: Pick<BrowserConnection, 'kind' | 'app' | 'device'>, ownerName: string): string {
  return `${browserNamed(connection, ownerName)} is outdated: agents’ clicks and typing there are refused (they may not register; `
    + `${inputMinimumOf(connection)} or later takes them). ${ownerName} has a step to update it.`;
}

/**
 * Why input was refused in an outdated browser, and the way on: their other browser when it is current and the work
 * needs nothing of this one's (its sign-ins); else wait for the update, which wakes the task. Never clicking blind.
 */
export function outdatedInputText(args: { connection: Pick<BrowserConnection, 'kind' | 'app' | 'device'>; ownerName: string;
  other?: Pick<BrowserConnection, 'kind' | 'app' | 'device'> }): string {
  const { connection, ownerName, other } = args;
  const minimum = inputMinimumOf(connection);
  const mine = connection.kind === 'extension' ? 'their own Chrome' : 'tavya’s browser on their computer';
  const meanwhile = other
    ? `If this work does not need what only ${mine} has (their sign-in to this site, e.g. their Google account), do it in `
      + `${other.kind === 'computer' ? `tavya’s browser on their computer (browser: "computer"; ${browserNamed(other, ownerName)} is connected and current)`
        : `their own Chrome (browser: "extension"; ${browserNamed(other, ownerName)} is connected and current)`}. If it does, `
    : 'If this work does not need their sign-ins, use your own browser (chrome-devtools) meanwhile; if it does, ';
  return `Refused, nothing was done: ${browserNamed(connection, ownerName)} is too old for agents’ input (it needs ${minimum} or later): `
    + 'a click there may not register, and it cannot say whether one did. '
    + `${ownerName} has a step to update it, and this task is woken when an updated one connects. ${meanwhile}`
    + `wait for it: pause (e.g. pause {minutes: 240}); call ${connection.kind === 'extension' ? 'person_browser {action: "ask_person", why: "…"}' : 'person_browser {action: "ask_person", browser: "computer", why: "…"}'} `
    + 'first if they should know this task waits on it. Do not retry here, and do not ask them in a message.';
}

/** What an agent may name as `browser`: their own (the extension), or tavya's browser on their computer. */
export const BROWSER_CHOICES: readonly BrowserKind[] = ['extension', 'computer'];
/** The person-device kind a browser kind waits on (wiki features/person-devices). */
export const deviceKindOf = (kind: BrowserKind): DeviceKind => kind === 'computer' ? 'computer-browser' : 'browser';
/** What tavya's browser on a computer says when the person closed its window (src/relay/local-browser.mjs). */
export const CLOSED_BY_PERSON = 'closed by the person';

type RunInput = { taskId: string; role: string; participant?: string; token: string; action: string; args: Record<string, unknown>; signal?: AbortSignal };

type Context = { task: NonNullable<Awaited<ReturnType<Store['getTask']>>>; organizationId: string; person?: string; owner: string; ownerName: string; label: string;
  input: RunInput;
  /** Which of the owner's browsers it runs in: their own (the extension) or tavya's on their computer. */
  kind: BrowserKind;
  /** A renewal this owner allowed is under way on this command's page (its card covers it). */
  renewing?: boolean;
  /** The project's short name (the browser's tab group names it with the task's number when it fits). */
  project?: string;
  /** The task's address in the console: its pages' links (withTabLinks). */
  address?: string;
  /** The task's Status in the console, where its requests are decided: the link of a page held on its way to a site (lib/held-page.js). */
  status?: string;
  /** The browser it runs in (once picked). */
  connection?: BrowserConnection };

/** What a waiting site lend adds: tavya alerts the person itself, as loudly as the waiting page needs. */
export const LEND_RINGS = 'tavya alerts them itself, as urgently as a waiting page needs: don’t escalate it too.';
class Waiting extends Error { constructor(readonly card: string, message: string) { super(message); } }
/** The vault's own answer to a fill (needs_approval, denied…): the agent gets it as fill_credential's answer. */
class Answered extends Error { constructor(readonly answer: Record<string, unknown>) { super('answered'); } }

/** The extension that types vault values (its hello says `capabilities: {credentials: 1}`). */
export const CREDENTIALS_EXTENSION_VERSION = CAPABILITY_FROM.credentials!.extension!;

/** Google's sign-in refusing the browser itself (“Couldn’t sign you in — This browser or app may not be secure”). */
const GOOGLE_REFUSED = /^https:\/\/accounts\.google\.com\/(?:v\d+\/)?signin\/rejected(?:[/?#]|$)/;

/**
 * The first releases whose tavya's browser hides automation (#1759: desktop-v1.2.1, cli-v1.10.2); their hello may
 * still lack `ordinary` (#1761 came after).
 */
export const DESKTOP_ORDINARY_FROM = CAPABILITY_FROM.ordinary!.desktop!;
export const CLI_ORDINARY_FROM = CAPABILITY_FROM.ordinary!.cli!;

/**
 * Whether tavya's browser on a computer looks to sites like ordinary Chrome (no `navigator.webdriver`): its hello says
 * `ordinary`, or it is a release from DESKTOP_ORDINARY_FROM (the app) or CLI_ORDINARY_FROM (`tavya relay`).
 */
export function looksOrdinary(connection: Pick<BrowserConnection, 'app' | 'ordinary' | 'device'>): boolean {
  if (connection.ordinary === true) return true;
  const from = connection.app === 'desktop' ? DESKTOP_ORDINARY_FROM : connection.app === 'cli' ? CLI_ORDINARY_FROM : undefined;
  return !!from && versionAtLeast(connection.device?.version, from);
}

/**
 * What an agent is told when a page it reached says the site refused this browser itself, not the account or the
 * address (wiki features/computer-browser § Sites that still refuse). Google's sign-in refuses a browser whose
 * `navigator.webdriver` is true: tavya's browser said so before CLI 1.10.2 and app 1.2.1 (looksOrdinary;
 * tavya-error 4bfde3fb1a535f1c), so an older one is to be updated, and retrying never helps.
 * A current one looks to sites like ordinary Chrome, so a refusal there is Google's judgement of that attempt: the
 * person signs in by hand, else the work moves to their everyday Chrome (the extension). Undefined for any other page.
 */
export function siteRefusedBrowserNote(url: string, connection: Pick<BrowserConnection, 'kind' | 'app' | 'ordinary' | 'device'>, ownerName: string): string | undefined {
  if (!GOOGLE_REFUSED.test(url)) return undefined;
  const refused = 'Google refused to sign in in this browser (“This browser or app may not be secure”): retrying here meets the same answer.';
  if (connection.kind === 'computer' && !looksOrdinary(connection)) {
    const version = connection.device?.version ? ` (${connection.app === 'desktop' ? 'tavya app' : 'tavya CLI'} ${connection.device.version})` : '';
    // The update is the person's one step (wiki features/person-devices § The ask), worded with their own account: never a message.
    return `${refused} ${possessive(ownerName)} tavya browser${version} is an older version that tells sites it is automated, which Google refuses. `
      + 'Updating it fixes this. Call person_browser {action: "ask_person", browser: "computer", why: "Update tavya so Google accepts the sign-in"}: '
      + `${ownerName} gets one step to update it, and this task resumes by itself once it is updated. Don’t retry here meanwhile, and don’t ask them in a message.`;
  }
  const own = connection.kind === 'computer'
    ? 'This tavya browser looks to sites like ordinary Chrome, so this is Google’s judgement of this sign-in. '
      + `Ask ${ownerName} to click Try again on that page and sign in there by hand (Google refused the browser, not the account: fill_credential cannot help). `
      + `If Google refuses them too, the work needs their everyday Chrome: person_browser with browser: "extension" (it cannot open Chrome Web Store pages, which they then do by hand).`
    : `Ask ${ownerName} to sign in by hand in their own Chrome, outside this task's tabs, then carry on.`;
  return `${refused} ${own}`;
}

/** A vault value to type into a person's browser: fill_credential with a uid (the gateway's /api/vault/fill). */
export interface CredentialFill {
  /** The item's domains: the field's own frame must be on one of them (the extension checks as it writes). */
  domains: string[];
  /** A secret (password, one-time code, key): masked in the browser once written. A username is not. */
  secret: boolean;
  /** Whether the browser's person may see this item themselves; the refusal's words when not. */
  mayFillFor(owner: string, ownerName: string): Promise<string | undefined>;
  /** The vault's answer when the item may not be used now (needs_approval, denied…), else undefined. */
  access(): Promise<Record<string, unknown> | undefined>;
  /** The value (a once approval spent), only when it is about to be sent; `checked` is the browser's answer to the check (its page). */
  resolve(checked?: Record<string, unknown>): Promise<string>;
  /** A card's field, which may be a dropdown (an older browser that refuses one is told to update). */
  dropdowns?: boolean;
  /** The agent's last snapshot shows a dropdown among the card's fields: a browser that cannot write one is refused before anything is typed. */
  dropdownShown?: boolean;
  /** With `secret`: guard the field alone (keep-masked.js `only`): some characters of a value, one box or dropdown each
   *  (wiki features/blind-use § Bank sign-ins). A dropdown a secret chooses is always guarded so. Needs `characters`. */
  only?: boolean;
}

/** A card to type into a person's browser: fill_payment_card with uids (the gateway's POST /api/payments/requests/:id/fill). */
export interface CardFill {
  /** The spend it pays. */
  requestId: string;
  /** The spend's merchant: the checkout tab's own page must be on it (or a subdomain). */
  merchant: string;
  /** Whether the browser's person may see this card themselves; the refusal's words when not. */
  mayFillFor(owner: string, ownerName: string): Promise<string | undefined>;
  /**
   * In order: each field's uid, whether it is masked, and its value, resolved only when it is about to be written,
   * from what the browser's check read of the field: a dropdown's options, of which the value must be one.
   */
  fields: Array<{ name: string; uid: string; secret: boolean; value(field: { options?: DropdownOption[] }): Promise<string> }>;
}

/** A URL's page is on the merchant (its host, or a subdomain of it), over https. */
function onMerchant(url: string, merchant: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    const domain = merchant.toLowerCase().replace(/\.$/, '');
    return parsed.protocol === 'https:' && !!domain && (host === domain || host.endsWith(`.${domain}`));
  } catch { return false; }
}

/** An https origin (a frame's, as the browser reported it), else undefined. */
function httpsOrigin(origin: unknown): URL | undefined {
  try { const url = new URL(String(origin ?? '')); return url.protocol === 'https:' ? url : undefined; } catch { return undefined; }
}

/** An answer with the value nowhere in it (a page that echoed it into its title, say). */
function withoutValue<T>(answer: T, value: string): T {
  if (value.length < 4) return answer;
  const scrub = (item: unknown): unknown => typeof item === 'string' ? item.split(value).join('••••')
    : Array.isArray(item) ? item.map(scrub)
    : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, scrub(inner)])) : item;
  return scrub(answer) as T;
}

const refused = (code: string, reason: string, extra: Record<string, unknown> = {}): BrowserAnswer => ({ status: 'refused', code, reason, ...extra });
const pick = (from: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));
export const siteFromUrl = (url: unknown) => { try { return siteOf(new URL(String(url)).hostname); } catch { return ''; } };

/** A site as the person names it: a host (a URL is reduced to its host), lower-case, with a port only for an address or localhost. */
export function normalizeSite(value: string): string {
  let text = String(value ?? '').trim().toLowerCase();
  if (!text) throw new ValidationError('Name a site, e.g. shop.example.com');
  if (/^[a-z]+:\/\//.test(text)) { try { const url = new URL(text); text = url.port ? `${url.hostname}:${url.port}` : url.hostname; } catch { /* checked below */ } }
  text = text.replace(/\/.*$/, '').replace(/\.$/, '');
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(text) && !/^\[[0-9a-f:]+\](:\d{1,5})?$/.test(text)) throw new ValidationError(`${value} is not a site`);
  return text;
}

/**
 * A click that did not take (browser-extension/driver.js § What followed a click): what the agent is told, or undefined
 * when it reached its element and something followed (or the browser is older and does not say). Its answer's status is
 * then `no_effect`, never `done`: an agent that took "done" for a Pay button that did nothing could press it twice.
 */
export function clickFollowed(data: Record<string, unknown>): string | undefined {
  const after = data.after;
  if (!after || typeof after !== 'object') return undefined;
  const what = typeof data.clicked === 'string' && data.clicked ? `“${data.clicked.slice(0, 80)}”` : 'the element';
  if (data.pressed === false) {
    const over = typeof data.landed_on === 'string' && data.landed_on ? data.landed_on.slice(0, 120) : 'something';
    return `Not pressed: ${over} is over ${what} (a banner, a dialog, an overlay), so nothing was clicked. `
      + 'take_snapshot, close or move what is in the way, and click it again.';
  }
  if (data.reached === false) {
    const landed = typeof data.landed_on === 'string' && data.landed_on ? data.landed_on.slice(0, 120) : '';
    return `The click did not reach ${what}${landed ? `: it landed on ${landed} instead (the page moved, or something came over it)` : ''}. `
      + 'take_snapshot, clear what is in the way, and click it again.';
  }
  if (Object.keys(after).length) return undefined;
  return `Nothing followed the click on ${what} within 2 s: no navigation, no new tab, no request, no change on the page. `
    + 'It did not take, or the page is still deciding: take_snapshot to see it as it is (a button may wait for a field to be filled or valid). '
    + 'Never press a pay, order or send button again before you know the first press did nothing (an order list, an email).';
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

/**
 * Each page's Show tab link (wiki features/browser-extension § Show tab, § Tab links): `show_tab` is the markdown
 * to paste in a message, an ask or a Status item, where the person gets a Show tab button that brings that very
 * tab to the front on their computer (or shows it live in tavya). `link` is its bare address.
 */
export function withTabLinks(out: BrowserAnswer, address: string | undefined, opened = false): BrowserAnswer {
  if (!address) return out;
  const result = out as Record<string, unknown>;
  const label = (page: Record<string, unknown>) => tabLabel({ page: Number(page.page_id),
    ...(typeof page.title === 'string' ? { title: page.title } : {}), site: String(page.site || siteFromUrl(page.url) || '') || undefined });
  if (typeof result.page_id === 'number') {
    result.link = address + tabAnchor(result.page_id);
    result.show_tab = `[${label(result)}](${String(result.link)})`;
    if (opened) result.link_note = 'To hand the person this tab (live, they click and type on it from any device), paste show_tab in your message, ask or Status; never describe where the tab is.';
  }
  if (Array.isArray(result.pages)) result.pages = (result.pages as Array<Record<string, unknown>>)
    .map((page) => typeof page.page_id === 'number' ? { ...page, link: address + tabAnchor(page.page_id), show_tab: `[${label(page)}](${address + tabAnchor(page.page_id)})` } : page);
  return out;
}

function refusalText(code: string, result: BrowserResult & { ok: false }, ownerName: string): string {
  if (code === 'stopped') return `${ownerName} stopped agents in this browser (the extension’s Stop). Don’t retry: tell them, or pause until they resume it.`;
  if (code === 'offline' || code === 'timeout') return `${possessive(ownerName)} browser did not answer (${result.error}). Pause and try again later, or use your own browser (chrome-devtools).`;
  if (code === 'blocked') return `${result.error} Agents may not use it in ${possessive(ownerName)} browser.`;
  return result.error;
}
