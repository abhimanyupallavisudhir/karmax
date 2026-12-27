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
import { randomUUID } from 'node:crypto';
import { getDomain } from 'tldts';
import { siteMatches } from '../domain/site-domains.js';
import type { Store } from '../store/db.js';
import type { BrowserConnection, BrowserHub, BrowserKind, BrowserResult } from '../gateway/browser-hub.js';
import type { AutonomyCard, McpElicitation, McpElicitations } from './mcp-elicitations.js';
import type { ElicitAction } from '../mcp/elicitation.js';
import { actionRow, siteAccess, type SiteAccess, type SitePolicyRule } from '../../browser-extension/lib/policy.js';
import { CONSEQUENCES, RULES, classifyAction, judgeReported, reportedWhy } from '../../browser-extension/lib/classify.js';
import sites from '../../browser-extension/lib/sites.json' with { type: 'json' };
import { normalizeSharing, possessive, sharingShows, type PersonalSharing } from '../domain/personal-items.js';
import { applyLegacySharing, legacySharing, storedSharing, viewedAt } from './autonomy/items.js';

/** A person's browser on their table (one per person). */
const BROWSER_PLACE = { kind: 'item', key: 'browser' } as const;
/** Its own tasks' use where no exception there says otherwise: its sites ask as Read says, one card each (`viewedAt`). */
const BROWSER_BASE = 'do' as const;
import { untrustedBlock } from '../domain/untrusted.js';
import { ValidationError } from './errors.js';
import { featureEnabled } from './early-access.js';
import { readAvatarCall } from './avatar-decisions.js';
import { PERSON_BROWSER_ACTIONS, PERSON_BROWSER_NEWER_ACTIONS, PERSON_BROWSER_UPLOAD_MAX_FILES } from '../domain/person-browser-tool.js';
import { RENEWAL_SITES, namesSignInCallback, scrubSignInCodes, signInCodeFrom, type RenewalState } from '../domain/model-login-sign-in.js';
import { cellAt, PRESETS, tableOf, UNNAMED_SITE, type ActionKind, type AutonomySettings, type Cell, type Place, type Row } from '../domain/autonomy.js';
import type { Action, Actor, Autonomy, JudgeInput, Verdict } from './autonomy/decide.js';
import { LooseningRefused, type AutonomyTables } from './autonomy/tables.js';
import { approvedAccountFlow, approvedIntent, FLOW_GAP_MS, FLOW_MAX_MS, openAccountFlow, markSpendFilled, openCheckout } from './autonomy/intents.js';
import { legacySettings } from './autonomy/migration.js';
import { CLI_UPDATE, deviceAsideText, versionAtLeast, type DeviceKind } from '../domain/person-devices.js';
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
export type Consequence = keyof typeof CONSEQUENCES;
export const CONSEQUENCE_KINDS = Object.keys(CONSEQUENCES) as Consequence[];

const SETTINGS_PREFIX = 'person-browser:settings:';
/** Another person's task was lent the owner's browser (decided, logged and counted once): judged again on each command without effect. */
const lentKey = (owner: string, taskId: string) => `${LENT_PREFIX}${owner}:${taskId}`;
const LENT_PREFIX = 'person-browser:lent:';

/** A person's lending markers go: their sharing changed (every grant is new), or their account is erased. */
export async function forgetLending(store: Pick<Store, 'kvEntries' | 'kvDelete'>, owner: string): Promise<void> {
  for (const { key } of await store.kvEntries(`${LENT_PREFIX}${owner}:`)) await store.kvDelete(key);
}

/** A task ended: what it was lent is forgotten (a task continued later is decided, and logged, again). */
export async function forgetTaskLending(store: Pick<Store, 'kvEntries' | 'kvDelete'>, taskId: string): Promise<void> {
  for (const { key } of await store.kvEntries(LENT_PREFIX)) if (key.endsWith(`:${taskId}`)) await store.kvDelete(key);
}
const settingsKey = (userId: string) => `${SETTINGS_PREFIX}${userId}`;
/** The browser's stored record (unreadable: nothing stored). */
function parseStored(raw: string | undefined): Partial<StoredBrowser> {
  try { return raw ? JSON.parse(raw) as Partial<StoredBrowser> : {}; } catch { return {}; }
}
const grantKey = (owner: string, taskId: string) => `person-browser:grant:${owner}:${taskId}`;
export const taskOwnerKey = (taskId: string) => `person-browser:task-owner:${taskId}`;
const logPrefix = (userId: string) => `person-browser:log:${userId}:`;
/** A task's last unanswered ask in the log: its answer's row replaces it, so one action is one row. */
const askedKey = (userId: string, taskId: string) => `person-browser:asked:${userId}:${taskId}`;
const deviceKey = (grantId: string) => `person-browser:device:${grantId}`;
export const organizationSettingKey = (organizationId: string) => `person-browser:organization:${organizationId}`;
/** The Authorizer's decisions on a person's browser cards, newest last by key. */
const decisionPrefix = (userId: string) => `person-browser:authorizer:${userId}:`;
/** A site card answered Allow once: this task may use the site until it ends (decide()'s intent step). */
export const siteOkKey = (owner: string, taskId: string, site: string) => `person-browser:site-ok:${owner}:${taskId}:${site}`;
/** A task's agents paused in a person's browser (a policy breach; phase 3's burst brake): one ask to resume. */
export const pausedKey = (owner: string, taskId: string) => `autonomy:paused:browser:${owner}:${taskId}`;
/** Policy breaches counted (features/autonomy § Browser), per organization and in all. */
export const breachKey = (organizationId?: string) => organizationId ? `autonomy:breaches:${organizationId}` : 'autonomy:breaches';
/** A person's own count (Profile → Autonomy shows it). */
export const personBreachKey = (userId: string) => `autonomy:breaches:user:${userId}`;
const LOG_KEPT = 500;
/** How long one command may take in the browser (a page load, wait_for's longest wait). */
const COMMAND_MS = 75_000;
/** How long upload_file waits for a large file to reach the person's computer before it answers `transferring`
 *  (the transfer goes on, and the task is told when it is there). */
export const TRANSFER_WAIT_MS = 120_000;
/** How long a command waits for a browser to confirm a newer, stricter policy before what it does is judged ask. */
const ACK_WAIT_MS = 3_000;
/** A task stays attached to a browser this long after its last command (its pages keep it attached anyway). */
const ATTACHED_MS = 30 * 60_000;
const POLICY_CACHE_MS = 60_000;
/** How long a command waits for a browser that dropped lately to reconnect before it is refused (the extension's backoff and heartbeat fit inside). */
export const RECONNECT_WAIT_MS = 60_000;
/** A browser that dropped this recently may be on its way back (a network or VPN change): a command waits for it. Longer gone: asleep or closed. */
const RECENT_DROP_MS = 10 * 60_000;
/** Commands that change nothing: sent again on the browser that came back after a drop cut them off. */
const READS = new Set(['list_pages', 'select_page', 'take_snapshot', 'take_screenshot', 'list_console_messages', 'wait_for']);
/** Commands that may act (the rest only read): while a browser's policy is unconfirmed, they ask. */
/** What a browser may still do while it holds a stale policy: listing its pages reads nothing of them. Everything else asks (CEO condition (a)). */
const STALE_SAFE = new Set(['list_pages']);
const judgedStale = (name: string) => !STALE_SAFE.has(name);

/**
 * Who answered agents' requests in a person's browser before Autonomy (wiki
 * features/autonomy): kept readable for older clients, derived from the table
 * (`sensitive: authorizer` → `authorizer`, `act: authorizer` → except sensitive).
 */
export const BROWSER_ANSWERERS = ['me', 'authorizer-except-sensitive', 'authorizer'] as const;
export type BrowserAnsweredBy = typeof BROWSER_ANSWERERS[number];

export interface BrowserSettings {
  sharing: PersonalSharing;
  /** Derived from the Autonomy table for older clients (wiki features/autonomy § Old fields). */
  answeredBy?: BrowserAnsweredBy;
  /** Read: Do → allow, else ask (derived). */
  otherSites: 'ask' | 'allow';
  /** Act: Do → allow, else ask (derived). */
  ordinaryActions: 'ask' | 'allow';
  /** The table's site exceptions as the old per-site rules (derived). */
  sites: Record<string, SitePolicyRule>;
  /** One click stopped every agent in every one of their browsers. */
  stopped?: { by: string; at: number };
}
/** What is stored per person: sharing and Stop (sites and who answers are the Autonomy table's now). */
type StoredBrowser = { sharing: PersonalSharing; stopped?: { by: string; at: number } } & Record<string, unknown>;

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
  outcome: 'done' | 'approved' | 'asked' | 'refused' | 'failed' | 'declined' | 'breach';
}

/** What the agent is told. */
export type BrowserAnswer = { status: 'done' } & Record<string, unknown>
  | { status: 'refused'; code: string; reason: string } & Record<string, unknown>
  | { status: 'waiting'; card: string; reason: string }
  /** Large files still on their way to the person's computer (upload_file: wiki features/browser-capabilities § Large files). */
  | { status: 'transferring'; files: Array<{ name: string; state: string; received: number; size: number }>; note: string };

export interface PersonBrowserDeps {
  store: Store;
  hub: BrowserHub;
  elicitations(): McpElicitations | undefined;
  /** The Authorizer a person chose, for a card routed to it (api.elicitationAvatar). */
  avatar?(token: string, taskId: string, account: { ownerId: string; label: string }): { judge(): Promise<string | undefined>; call(record: McpElicitation): Promise<boolean> };
  /** tavya's own hosts: never open to agents. */
  consoleHosts(): string[];
  /** decide() and the tables (wiki features/autonomy). */
  autonomy: Autonomy;
  /** Tests: how long a command waits for a stricter policy's acknowledgement (default 3 s). */
  ackWaitMs?: number;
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

/** The old site check (sites.json, a per-site policy): the extension's, and the server's for texts. */
export function access(settings: Pick<BrowserSettings, 'sites' | 'otherSites'>, url: string, consoleHosts: string[]): SiteAccess {
  return siteAccess(sites, settings, url, { consoleHosts, siteOf });
}

/** The old fields an older client reads, from a person's table. */
export function legacyFields(settings: AutonomySettings): Pick<BrowserSettings, 'otherSites' | 'ordinaryActions' | 'answeredBy' | 'sites'> {
  const table = tableOf(settings);
  const out: Record<string, SitePolicyRule> = {};
  for (const exception of settings.exceptions) {
    if (exception.place.kind !== 'site' || exception.place.key === '*') continue;
    const key = exception.place.key;
    const rule = (out[key] ??= { access: 'ask' } as unknown as SitePolicyRule) as SitePolicyRule & Record<string, unknown>;
    rule.by = exception.by; rule.at = exception.at;
    const covers = (row: Row) => exception.rows === '*' || exception.rows.includes(row);
    const kinds = exception.kinds;
    if (exception.cell === 'block') { rule.access = 'blocked'; continue; }
    if (rule.access === 'blocked') continue;
    if (exception.cell === 'do' && (covers('read') || covers('sensitive')) && (!kinds || kinds.includes('open'))) rule.access = 'allowed';
    if (exception.cell === 'do' && covers('act') && (!kinds || kinds.includes('download'))) rule.downloads = true;
    if (exception.cell === 'do' && covers('act') && (!kinds || kinds.includes('upload'))) rule.uploads = true;
    if (exception.cell === 'authorizer') rule.approvals = 'avatar';
  }
  // The old shape has no per-site "ask": a site that is neither allowed nor blocked is left out (an older reader would take it as blocked).
  for (const [key, rule] of Object.entries(out)) if ((rule.access as string) === 'ask') delete out[key];
  return { otherSites: table.read === 'do' ? 'allow' : 'ask', ordinaryActions: table.act === 'do' ? 'allow' : 'ask',
    answeredBy: table.sensitive === 'authorizer' ? 'authorizer' : table.act === 'authorizer' ? 'authorizer-except-sensitive' : 'me', sites: out };
}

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

/** Where a URL is, for decide(): its row (a sensitive site's, or reading), its place, and the site key cards name. */
export interface SitePlace { blank?: true; row: Row; site: string; place?: Place & { category?: string; specific?: string }; category?: string; label?: string }

export class PersonBrowser {
  /** Large uploads staged here (the routes' /api/person-browser/uploads and the relay's chunks). */
  get uploads(): PersonBrowserUploads | undefined { return this.deps.uploads; }

  constructor(private deps: PersonBrowserDeps) {
    // A table that changes reaches every browser of its person at once (a stricter one asks until acknowledged).
    deps.autonomy.deps.tables.onChange(async (scope, before, after) => {
      if (scope.kind !== 'user') return;
      // A site the person now asks about or blocks: what a task was allowed there once is taken back too.
      const strict = (settings: AutonomySettings | undefined) => new Map((settings?.exceptions ?? [])
        .filter((e) => e.place.kind === 'site' && (e.cell === 'ask' || e.cell === 'block') && (e.rows === '*' || e.rows.includes('read')) && !e.kinds?.length)
        .map((e) => [e.place.key, e.cell]));
      const was = strict(before);
      for (const [site, cell] of strict(after)) if (was.get(site) !== cell) await this.revokeSiteGrants(scope.id, site);
      // Their browsers, and any browser where a task of theirs is at work (their own limits apply there too).
      void this.pushPolicies(scope.id);
    });
  }

  /**
   * The browser's policy, recomputed only when one of its inputs changed (decide() runs for every
   * attached task and named site, so not per command): the owner's table and stored settings, each
   * attached task (its person's table), the sites learned, and an epoch every task-field change and
   * every Allow once given or taken back bumps.
   */
  private policies = new WeakMap<object, { key: string; at: number; policy: Record<string, unknown> }>();
  private epoch = 0;
  /** How often policyFor ran (tests: the cache holds). */
  policyComputations = 0;
  private async cachedPolicy(connection: BrowserConnection): Promise<Record<string, unknown>> {
    const now = Date.now();
    for (const [taskId, info] of connection.attached)
      if (now - info.at > ATTACHED_MS && ![...connection.pages].some((page) => page.startsWith(`${taskId}:`))) connection.attached.delete(taskId);
    const people = new Set<string>([connection.userId]);
    for (const info of connection.attached.values()) if (info.person) people.add(info.person);
    const versions = await Promise.all([...people].sort().map(async (id) => `${id}@${(await this.tables.get({ kind: 'user', id })).version}`));
    const key = JSON.stringify([this.epoch, versions, (await this.deps.store.kvGet(settingsKey(connection.userId))) ?? '',
      [...connection.attached.entries()].map(([id, info]) => [id, info.person ?? '']).sort(), [...connection.learned].sort()]);
    const held = this.policies.get(connection);
    // A safety net for what no key names (a grant kept in kv only): recomputed at least every minute.
    if (held && held.key === key && now - held.at < POLICY_CACHE_MS) return held.policy;
    this.policyComputations++;
    const policy = await this.policyFor(connection);
    this.policies.set(connection, { key, at: now, policy });
    return policy;
  }

  /** Forget every task's Allow once for a site of this person's (they now ask about it, or block it). */
  private async revokeSiteGrants(owner: string, site: string): Promise<void> {
    const prefix = `person-browser:site-ok:${owner}:`;
    for (const { key } of await this.deps.store.kvEntries(prefix).catch(() => [])) if (key.endsWith(`:${site}`)) await this.deps.store.kvDelete(key);
    this.epoch++;
  }

  private get tables() { return this.deps.autonomy.deps.tables; }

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

  /**
   * A renewal its owner allowed may use these sites for this task (Allow once, as a site card's:
   * the person's own table is not changed). The sites newly let in, for revokeRenewalSites.
   */
  async grantRenewalSites(owner: string, taskId: string, sites: readonly string[]): Promise<string[]> {
    const granted: string[] = [];
    for (const site of sites) {
      if (await this.deps.store.kvGet(siteOkKey(owner, taskId, site))) continue;
      await this.deps.store.kvSet(siteOkKey(owner, taskId, site), JSON.stringify({ by: `renewal:${taskId}`, at: Date.now() }));
      granted.push(site);
    }
    if (granted.length) this.epoch++;
    return granted;
  }

  /** Take back what grantRenewalSites let in (only its own grants). */
  async revokeRenewalSites(owner: string, taskId: string, sites: readonly string[]): Promise<void> {
    for (const site of sites) {
      const raw = await this.deps.store.kvGet(siteOkKey(owner, taskId, site));
      try { if (raw && (JSON.parse(raw) as { by?: unknown }).by === `renewal:${taskId}`) await this.deps.store.kvDelete(siteOkKey(owner, taskId, site)); } catch { /* not ours */ }
    }
    this.epoch++;
  }

  // ── settings ─────────────────────────────────────────────────────────────
  /**
   * What is stored per person, with Stop all from their Autonomy table: the one place it lives (a Stop stored
   * here before Autonomy was moved there once, migrateLegacyStops; this record never holds one again).
   */
  private async stored(userId: string): Promise<StoredBrowser> {
    const [raw, table] = await Promise.all([this.deps.store.kvGet(settingsKey(userId)), this.tables.get({ kind: 'user', id: userId })]);
    const { stopped: _legacy, ...value } = parseStored(raw);
    return { ...value, sharing: normalizeSharing(value.sharing), ...(table.stopped ? { stopped: table.stopped } : {}) } as StoredBrowser;
  }

  /** A Stop stored in the browser's record before Autonomy becomes the table's (migrateLegacyStops); how many moved. */
  async migrateLegacyStops(): Promise<number> {
    const moved = await migrateLegacyStops(this.deps.store, this.tables);
    if (moved) this.epoch++;
    return moved;
  }

  /** A person's browser settings: who sees it and Stop as stored; sites and the rest (its old ownTasks / decides too) from their Autonomy table. */
  async settings(userId: string): Promise<BrowserSettings> {
    const stored = await this.stored(userId);
    const table = await this.tables.get({ kind: 'user', id: userId });
    const legacy = legacyFields(table);
    return { sharing: legacySharing(table, BROWSER_PLACE, 'read', stored.sharing, BROWSER_BASE), ...legacy, ...(legacy.answeredBy === 'me' ? { answeredBy: undefined } : {}), ...(stored.stopped ? { stopped: stored.stopped } : {}) };
  }

  /** The stored browser record as it was before Autonomy (for the migration and the read path's fallback). */
  async legacy(userId: string): Promise<Record<string, unknown> | undefined> {
    const raw = await this.deps.store.kvGet(settingsKey(userId));
    try { return raw ? JSON.parse(raw) : undefined; } catch { return { otherSites: 'ask', ordinaryActions: 'ask' }; }
  }

  private async change(userId: string, edit: (settings: StoredBrowser) => void): Promise<BrowserSettings> {
    const key = settingsKey(userId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await this.deps.store.kvGet(key);
      const stored = await this.stored(userId);
      const sharingWas = JSON.stringify(stored.sharing);
      edit(stored);
      // Stop all is the table's (setStopped): never copied into this record, so an Undo of it there is the browser's too.
      const { stopped: _table, ...record } = stored;
      const sharingChanged = JSON.stringify(record.sharing) !== sharingWas;
      if (await this.deps.store.kvCompareAndSet(key, raw, JSON.stringify(record))) {
        // What another person's task was lent was lent under the sharing that was: a changed one grants anew.
        if (sharingChanged) await forgetLending(this.deps.store, userId);
        await this.pushPolicies(userId);
        return this.settings(userId);
      }
    }
    throw new Error('Your browser settings changed meanwhile; try again');
  }

  /** Change the person's table (`mayLoosen`: their own session; else only tighter, LooseningRefused). */
  private async changeTable(userId: string, edit: (settings: AutonomySettings) => void, who: { by: string; mayLoosen: boolean; via?: string }): Promise<BrowserSettings> {
    try {
      await this.tables.change({ kind: 'user', id: userId }, (settings) => { edit(settings); }, { by: who.by, via: who.via ?? 'api', mayLoosen: who.mayLoosen });
    } catch (error) {
      if (error instanceof LooseningRefused) throw new ValidationError(error.message);
      throw error;
    }
    return this.settings(userId);
  }

  /**
   * A site's rule, as older clients and the extension's popup set it: mapped onto the table's
   * exceptions for that site (the same mapping as the migration's). `access: 'ask'` forgets the
   * site's rules. An agent acting for the person may only tighten (`narrowOnly`).
   */
  async setSite(userId: string, siteInput: string, rule: Omit<Partial<SitePolicyRule>, 'access'> & { access: 'allowed' | 'blocked' | 'ask' }, by: string,
    { narrowOnly = false }: { narrowOnly?: boolean } = {}): Promise<BrowserSettings> {
    const site = normalizeSite(siteInput);
    if (access({ sites: {}, otherSites: 'ask' }, `https://${site.replace(/:\d+$/, '')}/`, this.deps.consoleHosts()).category === 'tavya')
      throw new ValidationError(`${site} is tavya itself: agents never use it`);
    if (!['allowed', 'blocked', 'ask'].includes(rule.access)) throw new ValidationError('access must be allowed, blocked or ask');
    if (rule.approvals !== undefined && rule.approvals !== 'me' && rule.approvals !== 'avatar') throw new ValidationError('approvals must be me or avatar');
    try {
      return await this.changeTable(userId, (settings) => {
        const prior = legacyFields(settings).sites[site];
        const merged = { access: rule.access, approvals: rule.approvals ?? prior?.approvals, downloads: rule.downloads ?? prior?.downloads, uploads: rule.uploads ?? prior?.uploads };
        settings.exceptions = settings.exceptions.filter((exception) => !(exception.place.kind === 'site' && exception.place.key === site));
        if (rule.access === 'ask') return;
        const mapped = legacySettings(userId, { sites: { [site]: merged as never } }, { table: tableOf(settings) }).settings.exceptions;
        for (const exception of mapped) settings.exceptions.push({ ...exception, id: `site_${Math.random().toString(36).slice(2, 10)}`, by, via: 'extension' });
      }, { by, mayLoosen: !narrowOnly }).then(async (settings) => {
        // “Ask” for a site: what a task was allowed there once is taken back (blocked: the exception says it).
        if (rule.access === 'ask') await this.revokeSiteGrants(userId, site);
        return settings;
      });
    } catch (error) {
      if (error instanceof ValidationError && narrowOnly) throw new ValidationError('Only the person can allow a site, or let it do more');
      throw error;
    }
  }

  /** Read: Do (`allow`) or Ask me (`ask`). An agent acting for them may only choose ask. */
  async setOtherSites(userId: string, value: 'ask' | 'allow', { narrowOnly = false } = {}): Promise<BrowserSettings> {
    if (value !== 'ask' && value !== 'allow') throw new ValidationError('otherSites must be ask or allow');
    if (narrowOnly && value === 'allow') throw new ValidationError('Only the person can allow sites they have not decided on');
    return this.setCell(userId, 'read', value === 'allow' ? 'do' : 'ask', { by: `user:${userId}`, mayLoosen: !narrowOnly });
  }

  /** Act: Do (`allow`) or Ask me (`ask`). An agent acting for them may only choose ask. */
  async setOrdinaryActions(userId: string, value: unknown, { narrowOnly = false } = {}): Promise<BrowserSettings> {
    if (value !== 'ask' && value !== 'allow') throw new ValidationError('ordinaryActions must be ask or allow');
    if (narrowOnly && value === 'allow') throw new ValidationError('Only the person can let agents act on ordinary sites without asking');
    return this.setCell(userId, 'act', value === 'allow' ? 'do' : 'ask', { by: `user:${userId}`, mayLoosen: !narrowOnly });
  }

  /**
   * The old “answered by” setting, mapped onto the table: `me` takes every row their Authorizer
   * decided back to Ask me; `authorizer-except-sensitive` lets it decide Act, `authorizer` Act and
   * Sensitive (where those asked). An agent acting for them may only take it back (`narrowOnly`).
   */
  async setAnsweredBy(userId: string, value: unknown, { narrowOnly = false }: { narrowOnly?: boolean } = {}): Promise<BrowserSettings> {
    const next = BROWSER_ANSWERERS.find((choice) => choice === value);
    if (!next) throw new ValidationError(`answeredBy must be one of ${BROWSER_ANSWERERS.join(', ')}`);
    if (narrowOnly && next !== 'me') throw new ValidationError('Only the person can let their Authorizer answer more of their browser’s requests');
    try {
      return await this.changeTable(userId, (settings) => {
        const table = tableOf(settings);
        const set = (row: Row, cell: Cell) => { if (cell === PRESETS[settings.preset][row]) delete settings.cells[row]; else settings.cells[row] = cell; };
        if (next === 'me') { for (const row of ['act', 'sensitive', 'security'] as Row[]) if (table[row] === 'authorizer') set(row, 'ask'); return; }
        if (table.act === 'ask') set('act', 'authorizer');
        if (next === 'authorizer' && table.sensitive === 'ask') set('sensitive', 'authorizer');
      }, { by: `user:${userId}`, mayLoosen: !narrowOnly });
    } catch (error) {
      if (error instanceof ValidationError && narrowOnly) throw new ValidationError('Only the person can let their Authorizer answer more of their browser’s requests');
      throw error;
    }
  }

  private setCell(userId: string, row: Row, cell: Cell, who: { by: string; mayLoosen: boolean }) {
    return this.changeTable(userId, (settings) => {
      if (cell === PRESETS[settings.preset][row]) delete settings.cells[row]; else settings.cells[row] = cell;
    }, who);
  }

  /** Who sees it (stored) and its old ownTasks / decides (the owner's table at their browser: loosening needs them, `mayLoosen`). */
  async setSharing(userId: string, sharing: unknown, who: { by: string; mayLoosen: boolean } = { by: `user:${userId}`, mayLoosen: true }): Promise<BrowserSettings> {
    await applyLegacySharing(this.tables, userId, BROWSER_PLACE, 'read', sharing, { ...who, label: 'Your browser', base: BROWSER_BASE });
    const settings = await this.settings(userId);
    const stored = await storedSharing(this.tables, userId, BROWSER_PLACE, 'read', normalizeSharing(sharing, settings.sharing), BROWSER_BASE);
    return this.change(userId, (settings) => { settings.sharing = stored; });
  }

  /**
   * The browser's Stop is Stop all (wiki features/autonomy § Stop all): every agent acting for the person, on every
   * surface, in every browser of theirs. Resume loosens, so only the person (`mayLoosen`); the table's change
   * reaches every browser of theirs (its policy says `stopped`).
   */
  async setStopped(userId: string, stopped: boolean, by: string, { mayLoosen }: { mayLoosen: boolean }): Promise<BrowserSettings> {
    // Resume loosens: refused before anything is touched, whatever holds the Stop.
    if (!stopped && !mayLoosen) throw new LooseningRefused('let agents act for you again');
    await this.tables.change({ kind: 'user', id: userId }, (settings) => {
      if (stopped) settings.stopped = settings.stopped ?? { by, at: Date.now() }; else delete settings.stopped;
    }, { by, via: 'browser', mayLoosen });
    await this.pushPolicies(userId);
    return this.settings(userId);
  }

  async organizationEnabled(organizationId: string): Promise<boolean> {
    return (await this.deps.store.kvGet(organizationSettingKey(organizationId))) !== 'disabled';
  }

  // ── what each browser holds ──────────────────────────────────────────────
  /**
   * The policy a browser holds (wiki features/autonomy § Old extensions): the strictest of what
   * decide() says for every task attached to it, in the old shape every extension reads, and
   * `ask` wherever that shape cannot say what the table does. Every consequential action asks the
   * server (`ordinaryActions: 'ask'`, no uploads), so its verdict is decide()'s; sites open and
   * downloads run locally only where decide() allows them for every attached task. One task's own site
   * goes in `tasks`, or, for a browser that reads no per-task rules, opens there for all its tabs (the
   * server then checks each page it returns: runCommand).
   */
  async policyFor(connection: Pick<BrowserConnection, 'userId' | 'attached' | 'learned' | 'pages' | 'kind' | 'device'>): Promise<Record<string, unknown>> {
    const owner = connection.userId;
    const stored = await this.stored(owner);
    const settings = await this.tables.get({ kind: 'user', id: owner });
    const now = Date.now();
    for (const [taskId, info] of connection.attached)
      if (now - info.at > ATTACHED_MS && ![...connection.pages].some((page) => page.startsWith(`${taskId}:`))) connection.attached.delete(taskId);
    const judges = connection.attached.size ? [...connection.attached].map(([taskId, info]) => ({ taskId, ...info }))
      : [{ taskId: '', organizationId: '', projectId: '', person: owner }];
    /**
     * decide() for every attached task, strictest wins: allow only if each allows; block if each blocks (one
     * task's block, another's allow: ask, so the extension asks the server, which answers per task); else ask.
     */
    type Judge = (typeof judges)[number];
    const verdictOf = async (task: Judge, action: Omit<Action, 'what' | 'outward' | 'surface'>, site?: string): Promise<Verdict['verdict']> => {
      const full: Action = { surface: 'browser', what: '', outward: false, ...action, owner: { kind: 'user', userId: owner } };
      const sharing = await this.sharingFor(owner, task.person, stored.sharing);
      // What decide() would say, as a policy (nothing happens yet: nothing logged or counted).
      let verdict = await this.deps.autonomy.evaluate(this.actor(task, owner), full, sharing);
      // A site this task was let use (Allow once): decide()'s intent step.
      if (verdict.verdict === 'ask' && verdict.cause === 'cell' && site && task.taskId && action.kind === 'open'
        && await this.deps.store.kvGet(siteOkKey(owner, task.taskId, site)))
        verdict = await this.deps.autonomy.evaluate(this.actor(task, owner), full, { ...sharing, intent: {} });
      return verdict.verdict;
    };
    const strictestFor = async (action: Omit<Action, 'what' | 'outward' | 'surface'>, site?: string): Promise<'allow' | 'ask' | 'block'> => {
      let allowAll = true, blockAll = true;
      for (const task of judges) {
        const verdict = await verdictOf(task, action, site);
        if (verdict !== 'allow') allowAll = false;
        if (verdict !== 'block') blockAll = false;
      }
      return allowAll ? 'allow' : blockAll ? 'block' : 'ask';
    };
    // What one task alone may use where the browser's shared rule does not open it (its Allow once, its person's
    // exception): said for that task's own tabs (`tasks`), so another task sharing the browser never holds it back
    // (the browser judges a tab by its task's rules first). A browser that reads no per-task rules (readsTaskRules)
    // holds one rule for all its tabs: there the site is open, so the task allowed it is never refused by its own
    // browser, and runCommand checks every page such a browser returns against the task that asked.
    const perTask = readsTaskRules(connection);
    const tasks: Record<string, { sites: Record<string, SitePolicyRule> }> = {};
    // Every person whose settings judge a task here: the owner, and each attached task's person (their own table, exceptions and blocks).
    const people = new Set<string>([owner]);
    for (const task of judges) if (task.person) people.add(task.person);
    const exceptions = (await Promise.all([...people].map(async (id) => id === owner ? settings : this.tables.get({ kind: 'user', id }))))
      .flatMap((each) => each.exceptions.filter((e) => e.place.kind === 'site'));
    const out: Record<string, SitePolicyRule> = {};
    const keys = new Set<string>(connection.learned);
    for (const exception of exceptions) if (exception.place.key !== '*') keys.add(exception.place.key);
    for (const key of [...keys].sort()) {
      const where = this.sitePlaceOfKey(key);
      if (!where.place) continue;
      // Not open to every attached task: said (blocked or ask), so a shorter allowed key does not reach it (the longest key decides a host).
      const open = await strictestFor({ row: where.row, place: where.place, kind: 'open' }, where.site);
      if (open !== 'allow') {
        out[key] = { access: open === 'block' ? 'blocked' : 'ask' };
        if (open === 'ask' && judges.length > 1) for (const task of judges)
          if (task.taskId && await verdictOf(task, { row: where.row, place: where.place, kind: 'open' }, where.site) === 'allow') {
            if (perTask) (tasks[task.taskId] ??= { sites: {} }).sites[key] = { access: 'allowed' };
            else out[key] = { access: 'allowed' };
          }
        continue;
      }
      out[key] = { access: 'allowed', ...(await strictestFor({ row: where.row === 'sensitive' ? 'sensitive' : 'act', place: where.place, kind: 'download' })) === 'allow' ? { downloads: true } : {} };
    }
    // Sites nobody named: open everywhere only if every attached task may, and no one's exception reads stricter somewhere.
    const readTighter = exceptions.some((e) => (e.rows === '*' || e.rows.includes('read')) && e.cell !== 'do');
    const otherSites = !readTighter && (await strictestFor({ row: 'read', place: UNNAMED_SITE, kind: 'open' })) === 'allow' ? 'allow' : 'ask';
    const downloadTighter = exceptions.some((e) => e.place.key !== '*' && (e.rows === '*' || e.rows.includes('act')) && e.cell !== 'do');
    const downloads = !downloadTighter && (await strictestFor({ row: 'act', place: UNNAMED_SITE, kind: 'download' })) === 'allow';
    return { sites: out, otherSites, ordinaryActions: 'ask', stopped: !!stored.stopped, ...(stored.stopped ? { stoppedAt: stored.stopped.at } : {}), decide: 1, ...(downloads ? { downloads: 'allow' } : {}),
      ...(Object.keys(tasks).length ? { tasks } : {}) };
  }

  /** Bring one browser's policy up to date (pushed when it changed); its version. */
  async syncPolicy(connection: BrowserConnection): Promise<number> {
    return this.deps.hub.pushPolicy(connection, await this.cachedPolicy(connection));
  }

  /** A newly connected extension: who, its policy, tavya's own hosts. */
  async welcome(connection: BrowserConnection, user: { id: string; name: string }): Promise<void> {
    this.deps.hub.pushPolicy(connection, await this.cachedPolicy(connection), 'welcome', { user, consoleHosts: this.deps.consoleHosts() });
  }

  /** Every browser of a person gets its policy again (a table, Stop or sharing changed). */
  /** A task's Autonomy field changed (only ever stricter once started): every browser it is attached to gets its new policy at once. */
  async taskChanged(taskId: string): Promise<void> {
    this.deps.autonomy.forgetTask();
    this.epoch++;
    for (const connection of this.deps.hub.attachedTo(taskId)) await this.syncPolicy(connection).catch(() => undefined);
  }

  async pushPolicies(userId: string): Promise<void> {
    for (const connection of this.deps.hub.servingPerson(userId)) await this.syncPolicy(connection).catch(() => undefined);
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

  /** Policy breaches counted so far (an organization's, or all). */
  async breaches(organizationId?: string): Promise<number> { return Number(await this.deps.store.kvGet(breachKey(organizationId))) || 0; }
  /** Breaches by old extensions in this person's browser. */
  async personBreaches(userId: string): Promise<number> { return Number(await this.deps.store.kvGet(personBreachKey(userId))) || 0; }

  // ── an agent's command ───────────────────────────────────────────────────
  /**
   * `person_browser` for a task (`taskId`, its agent `role`, `token` for the Authorizer's call):
   * checks who and where with decide(), asks when it says so, and runs `action` in their browser.
   */
  /**
   * fill_credential with a uid (the gateway's /api/vault/fill): a vault value typed into a field of the person's
   * browser without the agent holding it. Who may (`mayFillFor`: the person can see the item themselves), the
   * extension's version, the vault's own policy (`access`), then the same checks and cards as `fill`; the extension
   * checks the field's own frame against `domains` as it writes. The value is resolved only once the extension found
   * the field fillable, and it is in no answer, log or error.
   */
  async fillCredential(input: Omit<RunInput, 'action'>, fill: CredentialFill): Promise<Record<string, unknown>> {
    let value: string | undefined;
    const credential: CredentialFill = { ...fill, resolve: async (checked) => value ??= await fill.resolve(checked) };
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
   * it. The card fields' purchase ask is the granted spend's (no card for the person); the Pay click is judged as
   * every click is. The values are in no answer, log or error.
   */
  async fillCard(input: Omit<RunInput, 'action'>, card: CardFill): Promise<Record<string, unknown>> {
    const values: string[] = [];
    const scrub = (out: Record<string, unknown>) => values.reduce((answer, value) => withoutValue(answer, value), out);
    let top = '';
    let last: Record<string, unknown> | undefined;
    const done: string[] = [];
    for (const field of card.fields) {
      let domains = [card.merchant];
      let answered: BrowserAnswer;
      for (let pass = 0; ; pass++) {
        const credential: CredentialFill = { domains, secret: field.secret, mayFillFor: card.mayFillFor, access: async () => undefined, payment: card.requestId,
          resolve: async (checked) => {
            const url = String(checked?.url ?? '');
            if (!onMerchant(url, card.merchant))
              throw new Refused('not_merchant', `Refused: the checkout tab is on ${siteFromUrl(url) || 'another page'}, not ${card.merchant} (the payment's merchant). Nothing was typed.`, { site: siteFromUrl(url) });
            top = new URL(url).origin;
            const value = await field.value();
            values.push(value);
            return value;
          } };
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
    // Its Pay may now go under this spend, when the page's totals fit it (intents.ts coveringSpend).
    await markSpendFilled(this.deps.store, card.requestId, input.taskId, top);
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

  async run(input: RunInput): Promise<BrowserAnswer> {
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
    // A renewal its owner allowed on its card covers its own page and nothing else
    // (onRenewalPage): the page it opens, and commands on that page while it shows
    // Claude's consent page. Every other command is the task's own, as without one.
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
      ...(project ? { project: slug(project.name), address: await this.taskAddress(task, project) } : {}) };
    try {
      // The renewal's page goes nowhere else: its card covered Claude's consent page only.
      if (renewing && !internal.opensRenewal && action === 'navigate_page' && typeof input.args.url === 'string' && !renewalPageUrl(input.args.url))
        throw new Refused('renewal_page', 'This page is Claude’s sign-in for the renewal: it cannot go to another site. Use the consent page as it is, or call renew_model_login.');
      // A vault value typed into a person's page is theirs to read (devtools): only an item they may see themselves.
      if (credential) {
        const why = await credential.mayFillFor(owner, ownerName);
        if (why) throw new Refused('not_theirs', why);
      }
      const stored = await this.stored(owner);
      // The renewal's card is this page's lending: no other card for it.
      if (!renewing) await this.mayUse(context, stored);
      // The renewal's page names its owner for itself only: the task's later calls are not sent there.
      if (named && named !== person && !renewing) await store.kvSet(taskOwnerKey(task.id), owner);
      if (stored.stopped) throw new Refused('stopped', stoppedText(ownerName));
      // The person is asked for their browser itself (wiki features/person-devices § The ask): their one step, shared by every waiting task.
      if (action === 'ask_person') {
        const why = typeof input.args.why === 'string' ? input.args.why.trim().slice(0, 500) : '';
        // A version this task already waits for (a refusal said too old) is what the step asks for: "Update", not "Open Chrome".
        const device = deviceKindOf(kind);
        const minVersion = (await this.deps.devices.waitingFor(task.id)).find((row) => row.user === owner && row.kind === device)?.minVersion;
        const answer = await this.deps.devices.ask({ user: owner, kind: device, feature: 'person_browser', ...(why ? { why } : {}),
          ...(minVersion ? { minVersion } : {}) }, task.id, { explicit: true });
        return answer.status === 'online' ? { status: 'done', online: true, note: answer.text }
          : { status: 'done', asked: answer.status === 'asked', online: false, note: answer.text };
      }
      await this.resumed(context);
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
      if (credential) {
        // An extension that cannot type a vault value would refuse the command as unknown: said truthfully, nothing resolved or sent.
        if (!connection.credentials) {
          // The one mechanism (wiki features/person-devices): this task waits for an extension new enough, and its hello wakes it.
          await this.deps.devices.wait({ user: owner, kind: deviceKindOf(kind), minVersion: CREDENTIALS_EXTENSION_VERSION, feature: 'fill_credential' }, task.id);
          throw new Refused('update_extension', `${possessive(ownerName)} tavya extension${connection.device.version ? ` (${connection.device.version})` : ''} `
            + `is too old to fill a saved login: it needs version ${CREDENTIALS_EXTENSION_VERSION} or later. Call person_browser {action: "ask_person", why: "Update the tavya extension to fill a saved login"}: `
            + `${ownerName} gets one step to update it, and this task resumes by itself once it is updated. Or fill it in your own browser instead (fill_credential with a selector). `
            + 'Do not ask them in a message.');
        }
        // The vault's own policy, as for every fill (approvals, Autonomy, audit): its answer when not granted now.
        const vault = await credential.access();
        if (vault) throw new Answered(vault);
        args.domains = credential.domains;
        args.secret = credential.secret;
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
        if (files.length > 1) throw await this.olderBrowser(context, connection, 'give several files at once');
        if (files[0]) Object.assign(args, files[0]);
        delete args.files;
      }
      // A page to open: decide() first, before anything is sent.
      if ((action === 'new_page' && args.url && args.url !== 'about:blank') || (action === 'navigate_page' && args.url)) await this.siteAllowed(context, String(args.url));
      let approved: Record<string, unknown> | undefined;
      // Sent without a card: what it was (logged as done, with its kind), and the spend that stood for one.
      let unasked: { kind?: Consequence; label: string; spend?: string } | undefined;
      // What is sent: the agent's command, or, once a page it led to is allowed, that page (`went`).
      let command: { name: string; args: Record<string, unknown> } = { name: action, args };
      let went: string | undefined;
      // The person (or their Authorizer) let this command go on while the browser held an older policy: what it does is theirs.
      let letGoOn = false;
      // What the browser asked about last (a site, an action), allowed each time: said if it never stops asking.
      let lastAsked: { site?: string; label?: string } = {};
      for (let round = 0; round < (credential ? 6 : 4); round++) {
        // The browser holds this task's policy before it acts: a stricter one it has not confirmed makes this ask (a stale policy is never looser).
        await this.syncPolicy(connection);
        // (A socket that closed meanwhile is not asked about: the command finds it closed and goes to the browser that is back.)
        if (!approved && judgedStale(command.name) && !(await this.deps.hub.policyHeld(connection, this.deps.ackWaitMs ?? ACK_WAIT_MS))
          && !(connection.ws?.readyState >= 2))
          letGoOn = await this.askStale(context, command.name) || letGoOn;
        const sent = randomUUID();
        let result = await this.deps.hub.commandOn(connection, { taskId: task.id, ...(typeof args.page_id === 'number' ? { pageId: args.page_id } : {}),
          name: command.name, args: command.args, task: { id: task.id, num: task.num, title: task.title, ...(context.project ? { project: context.project } : {}) },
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
              { origin: String(result.data.origin ?? '') });
          }
          command = { name: command.name, args: { ...command.args, domains: [host], value: await credential.resolve(result.data) } };
          continue;
        }
        if (result.ok) {
          if (typeof result.data.page_id === 'number' && command.name !== 'list_pages') this.agentPage.set(task.id, result.data.page_id);
          if (typeof result.data.closed === 'number' && this.agentPage.get(task.id) === result.data.closed) this.agentPage.delete(task.id);
          // What each field of this page is called (fill_payment_card reads a year field's "YY" from it).
          if (command.name === 'take_snapshot' && typeof result.data.snapshot === 'string') this.rememberSnapshot(task.id, result.data.page_id, result.data.snapshot);
          // A browser that reads no per-task rules opens what any of its tasks may use (policyFor): the page it
          // returns is checked here for the task that asked, before anything of it reaches that task's agent.
          if (!readsTaskRules(connection) && typeof result.data.url === 'string' && /^https?:/i.test(result.data.url)) await this.siteAllowed(context, result.data.url);
          const where = String(result.data.site ?? siteFromUrl(result.data.url));
          const breach = !approved && !unasked && !letGoOn ? await this.audit(context, command, result.data, where) : undefined;
          if (breach) return answer({ ...result.data, note: breach }, ownerName);
          if (unasked) await this.record(context, where, unasked.spend ? 'approved' : 'done', unasked.kind, unasked.label, unasked.spend);
          else await this.record(context, where, approved || letGoOn ? 'approved' : 'done', approved?.kind as Consequence | undefined, approved ? String(approved.label) : undefined);
          // A site that refused this very browser (Google's "may not be secure"): why, and the one way on, so the agent stops retrying.
          const refusedHere = typeof result.data.url === 'string' ? siteRefusedBrowserNote(result.data.url, connection, ownerName) : undefined;
          if (refusedHere) console.error(`[browser] ${siteFromUrl(result.data.url)} refused the browser: user ${owner} task ${task.id} ${connection.kind} `
            + `${connection.app ?? ''} ${connection.device.version || '?'}${connection.kind === 'computer' ? ` ordinary=${looksOrdinary(connection)}` : ''}`);
          const notes = [went, refusedHere].filter(Boolean).join(' ');
          return withTabLinks(answer({ ...result.data, ...(notes ? { note: notes } : {}) }, ownerName), context.address, command.name === 'new_page');
        }
        let code = String(result.code ?? 'failed');
        // An extension published before sensitive sites were asked about refuses them as blocked: decide() says
        // whether it is (only a person's block, or tavya itself, refuses).
        if (code === 'blocked' && typeof result.url === 'string' && (await this.siteVerdict(context, result.url)).verdict.verdict !== 'block') code = 'needs_site';
        if (code === 'needs_site') {
          const url = String(result.url ?? '');
          lastAsked = { site: String(result.site ?? '') || siteFromUrl(url) };
          await this.siteAllowed(context, url);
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
          lastAsked = { site: String(result.site ?? ''), label: String(result.label ?? '') };
          const reported = { kind: String(result.kind) as Consequence, label: String(result.label ?? ''), site: String(result.site ?? '') };
          // A card field fill_payment_card types: the granted spend is its approval (its Pay is still judged on its own).
          if (credential?.payment && reported.kind === 'purchase') {
            unasked = { kind: 'purchase', label: reported.label, spend: credential.payment };
            approved = reported;
            continue;
          }
          // On the renewal's own consent page, its Authorize is what the card allowed (never a purchase).
          const judged = renewing && RENEWAL_SITES.includes(siteOf(reported.site)) && reported.kind !== 'purchase'
            ? { verdict: { verdict: 'allow', row: 'act', via: 'table' } as Verdict, kind: reported.kind } : await this.judgeAction(context, reported, result);
          if (judged.verdict.verdict === 'block') {
            await this.record(context, reported.site, 'refused', judged.kind, reported.label);
            if (judged.verdict.cause === 'brake') throw new Refused('paused', `${ownerName} kept this task paused after a burst of actions (${judged.verdict.reason}). Don’t retry: tell them what you need; only they can let it go on (Profile → Autonomy).`);
            throw new Refused('blocked', blockedText({ access: 'blocked', site: reported.site, rule: judged.verdict.reason.replace(/^blocked /, '') }, ownerName), { site: reported.site });
          }
          if (judged.verdict.verdict === 'ask') {
            const by = await this.approve(context, action, reported, judged.verdict, judged.place);
            // A payment card's fields approved: the rest of this checkout (its Pay) is the same card's.
            if (judged.kind === 'purchase' && !judged.commits) await openCheckout(store, owner, task.id, reported.site);
            // An account step the person allowed themselves (never their Authorizer): its next steps are the same card's.
            if (judged.kind === 'account' && reported.site && by === `user:${owner}`) await openAccountFlow(store, owner, task.id, reported.site);
          } else unasked = { ...(judged.kind ? { kind: judged.kind } : {}), label: reported.label, ...(judged.verdict.spend ? { spend: judged.verdict.spend } : {}) };
          // The extension gets exactly what it reported: it re-checks the same verdict.
          approved = reported;
          continue;
        }
        await this.record(context, String(result.site ?? ''), code === 'blocked' ? 'refused' : 'failed');
        // An older browser does not know this action (#1786).
        if (PERSON_BROWSER_NEWER_ACTIONS.includes(command.name) && String(result.error ?? '').startsWith('Unknown action'))
          throw await this.olderBrowser(context, connection, `${command.name.replace(/_/g, ' ')}`);
        // An older browser gives a file to the file input itself only: a button or a drop zone needs a newer one.
        if (command.name === 'upload_file' && !connection.files && /not a file input/i.test(String(result.error ?? '')))
          throw await this.olderBrowser(context, connection, 'give a file through a button or a drop zone');
        const blocked = code === 'blocked' && typeof result.url === 'string' ? await this.siteVerdict(context, result.url) : undefined;
        throw new Refused(code, blocked ? blockedText({ access: 'blocked', site: blocked.where.site, category: blocked.where.category,
          rule: blocked.verdict.verdict === 'block' ? blocked.verdict.reason.replace(/^blocked /, '') : undefined }, ownerName)
          : refusalText(code, result, ownerName), pick(result, ['site', 'category', 'notes', 'origin']));
      }
      // tavya allowed it every time and the browser kept refusing: they disagree, and a retry meets the same refusal.
      const browser = `${context.kind === 'computer' ? 'tavya browser' : 'tavya extension'} ${connection.device.version || '(version unknown)'}`;
      console.error(`[browser] disagreement: user ${owner} task ${task.id} ${command.name} ${lastAsked.label ? `"${lastAsked.label}" on ` : ''}${lastAsked.site || '?'}: `
        + `allowed by tavya, refused by ${connection.kind} ${connection.device.version} (policy ${connection.policy.acked}/${connection.policy.version}, attached ${connection.attached.size})`);
      await this.record(context, lastAsked.site ?? '', 'failed');
      throw new Refused('failed', `${context.label} (${browser}) kept refusing ${lastAsked.label ? `“${lastAsked.label}” on ` : ''}${lastAsked.site || 'this page'} `
        + 'although tavya allowed it for this task: tavya and that browser disagree, so retrying meets the same refusal. '
        + `Report it as a tavya bug, and tell ${ownerName} what you could not do.`, lastAsked.site ? { site: lastAsked.site } : undefined);
    } catch (error) {
      if (error instanceof Waiting) return { status: 'waiting', card: error.card, reason: error.message };
      if (error instanceof Answered) return error.answer as BrowserAnswer;
      if (error instanceof Refused) return refused(error.code, error.message, error.extra);
      throw error;
    }
  }

  /** The task's address in the console (its pages' links add `#tab-<page>`). */
  private async taskAddress(task: { id: string; num?: number }, project: { name: string; organizationId?: string }): Promise<string> {
    const { store } = this.deps;
    const organization = project.organizationId ? await store.getOrganization(project.organizationId).catch(() => undefined) : undefined;
    const pointer = await store.taskPointerAsync(task.id).catch(() => undefined);
    return consoleOrigin() + taskPath(pointer ?? { id: task.id, ...(task.num != null ? { num: task.num } : {}) }, project, organization);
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
      browser: connection.device.browser, version: connection.device.version, ...(connection.kind === 'computer' ? { kind: 'computer' as const } : {}) };
    console.log(browserLogLine(event, connection.userId));
    await appendBrowserEvents(this.deps.store, connection.userId, [event]);
    // Every task waiting on this person's browser (theirs: another account's never wakes them) is woken once,
    // by the one mechanism (wiki features/person-devices): durable, and only from there.
    await this.deps.devices.online({ user: connection.userId, kind: deviceKindOf(connection.kind), version: connection.device.version,
      ...(connection.device.browser ? { label: connection.device.browser } : {}), ...(connection.app ? { app: connection.app } : {}) });
  }

  /** A browser's socket closed: logged and kept, with when it was last heard (its "Last seen"). */
  async disconnected(connection: BrowserConnection, close: { code: number; reason: string; endedBy?: string }): Promise<void> {
    const now = Date.now();
    const event: BrowserEvent = { at: now, event: 'closed', grant: connection.grantId, device: connection.device.id, browser: connection.device.browser,
      version: connection.device.version, ...(connection.kind === 'computer' ? { kind: 'computer' as const } : {}), code: close.code, ...browserCloseOf(close.code, close.reason, close.endedBy),
      up: Math.round(Math.max(0, now - (connection.helloAt ?? connection.connectedAt)) / 1000), heard: connection.lastHeard };
    console.log(browserLogLine(event, connection.userId));
    await appendBrowserEvents(this.deps.store, connection.userId, [event]);
    if (close.endedBy !== 'replaced') await this.deps.store.kvSet(deviceKey(connection.grantId), JSON.stringify({ ...connection.device, lastSeenAt: connection.lastHeard }));
    if (close.endedBy !== 'replaced' && !this.deps.hub.online(connection.userId, connection.kind).length)
      await this.deps.devices.offline({ user: connection.userId, kind: deviceKindOf(connection.kind), version: connection.device.version,
        ...(connection.device.browser ? { label: connection.device.browser } : {}), ...(connection.app ? { app: connection.app } : {}) }, connection.lastHeard);
  }

  /** A person's browser history (connects and drops), newest first: Profile → Browser & computer. */
  async connectionHistory(userId: string): Promise<BrowserEvent[]> {
    return (await browserEvents(this.deps.store, userId)).reverse();
  }

  private actor(task: { taskId: string; organizationId: string; projectId: string; person?: string; participant?: string }, owner: string): Actor {
    return { taskId: task.taskId, ...(task.person ? { personUserId: task.person } : {}), organizationId: task.organizationId, projectId: task.projectId,
      principal: task.taskId ? `task:${task.taskId}` : `user:${owner}`, ...(task.participant ? { participant: task.participant } : {}) };
  }

  /** When someone else's task uses the owner's browser: their own table still limits it (decide() reads it), and it was let in. */
  private async sharingFor(owner: string, person: string | undefined, sharing: PersonalSharing): Promise<Pick<JudgeInput, 'sharing'>> {
    if (!person || person === owner) return {};
    const theirs = await this.tables.get({ kind: 'user', id: person });
    return { sharing: { otherPerson: person, visible: sharingShows(sharing, owner, person), always: !!sharing.people?.[person], settings: theirs } };
  }

  /** What decide() is asked about a command of this context: who acts, the action in full, and Sharing for someone else's task. */
  private async judged(context: Context, action: Omit<Action, 'surface' | 'owner'>) {
    const { task, organizationId, person, owner } = context;
    const actor = this.actor({ taskId: task.id, organizationId, projectId: task.projectId, ...(person ? { person } : {}),
      ...(context.input.participant ? { participant: context.input.participant } : {}) }, owner);
    const sharing = await this.sharingFor(owner, person, (await this.stored(owner)).sharing);
    const stale = !!context.connection && context.connection.policy.acked < context.connection.policy.version && judgedStale(context.input.action);
    const full: Action = { surface: 'browser', owner: { kind: 'user', userId: owner }, ...action, ...(stale ? { stale: true } : {}) };
    return { actor, full, sharing };
  }

  private async decide(context: Context, action: Omit<Action, 'surface' | 'owner'>, extra: Pick<JudgeInput, 'intent' | 'paused'> = {}, findIntent?: () => Promise<{ spend?: string } | undefined>): Promise<Verdict> {
    const { actor, full, sharing } = await this.judged(context, action);
    const verdict = await this.deps.autonomy.decide(actor, full, { ...sharing, ...extra });
    // decide()'s intent step: only an ask looks for an intent already approved.
    if (verdict.verdict === 'ask' && verdict.cause === 'cell' && findIntent) {
      const intent = await findIntent();
      if (intent) return this.deps.autonomy.decide(actor, full, { ...sharing, ...extra, intent });
    }
    return verdict;
  }

  /** decide()'s verdict with no effect (nothing logged or counted): is what was decided once still so? */
  private async evaluate(context: Context, action: Omit<Action, 'surface' | 'owner'>): Promise<Verdict> {
    const { actor, full, sharing } = await this.judged(context, action);
    return this.deps.autonomy.evaluate(actor, full, sharing);
  }

  /** May this task use the owner's browser at all? Their own task as its sharing says; anyone else's: decide() (Lending, through Sharing). */
  private async mayUse(context: Context, stored: StoredBrowser): Promise<void> {
    const { person, owner, task } = context;
    const own = person === owner;
    if (!own && !sharingShows(stored.sharing, owner, person))
      throw new Refused('no_person', `${possessive(context.ownerName)} browser is not available to this task.`);
    const requester = person ? (await this.deps.store.userDisplayName(person)) ?? 'Someone' : 'Someone';
    const message = own ? `Let your task #${task.num ?? task.id} use your browser?`
      : `Let ${possessive(requester)} task #${task.num ?? task.id} use your browser?`;
    // Their own task: only an exception at their browser makes it ask (its old "My tasks: ask"); its sites ask as Read says, one card
    // each, never a second one for the browser. Another person's task: Lending, one action per grant, not per command: decided
    // (logged, counted by the brake) at the first use, then only judged again (evaluate: still lent?) until it is taken back.
    if (own && cellAt(viewedAt(await this.tables.get({ kind: 'user', id: owner }), 'read', BROWSER_BASE), 'read', BROWSER_PLACE, 'share') === 'do') return;
    const use = { kind: 'share' as const, place: BROWSER_PLACE, resource: { id: 'browser', label: 'Your browser' }, what: message };
    const lending = { ...use, row: 'lending' as const, outward: true };
    const lent = own ? undefined : await this.deps.store.kvGet(lentKey(owner, task.id));
    const verdict: Verdict = own ? await this.decide(context, { ...use, row: 'read', outward: false })
      : lent ? await this.evaluate(context, lending) : await this.decide(context, lending);
    if (lent && verdict.verdict !== 'allow') await this.deps.store.kvDelete(lentKey(owner, task.id));
    if (verdict.verdict === 'block') throw new Refused('no_person', `${possessive(context.ownerName)} browser is not available to this task.`);
    if (verdict.verdict === 'allow') {
      if (!own && !lent) await this.deps.store.kvSet(lentKey(owner, task.id), JSON.stringify({ at: Date.now(), ...(verdict.logged ? { logged: verdict.logged } : {}) }));
      return;
    }
    // Asked and answered for this task already.
    if (await this.deps.store.kvGet(grantKey(owner, task.id))) return;
    await this.ask(context, 'share', message, {}, verdict);
    await this.deps.store.kvSet(grantKey(owner, task.id), JSON.stringify({ by: `user:${owner}`, at: Date.now() }));
  }

  /** A task paused in this browser (a breach): one card to the person; their Resume lets it go on. */
  private async resumed(context: Context): Promise<void> {
    const raw = await this.deps.store.kvGet(pausedKey(context.owner, context.task.id));
    if (!raw) return;
    const paused = JSON.parse(raw) as { what?: string; at: number };
    const verdict = await this.decide(context, { row: 'act', what: 'Resume', outward: false }, { paused: true });
    if (verdict.verdict !== 'ask') return;
    await this.ask(context, 'resume', `Let task #${context.task.num ?? context.task.id} go on in your browser? It was paused: it ${paused.what ?? 'did something your settings ask about'} without asking first.`, {}, verdict);
    await this.deps.store.kvDelete(pausedKey(context.owner, context.task.id));
  }

  /** Where a URL is, for decide(). */
  sitePlace(url: string): SitePlace {
    if (url === 'about:blank') return { blank: true, row: 'read', site: '' };
    const old = access({ sites: {}, otherSites: 'allow' }, url, this.deps.consoleHosts());
    if (old.category === 'tavya') return { row: 'read', site: old.site, place: { kind: 'site', key: old.site, category: 'tavya' }, category: 'tavya', label: 'tavya' };
    if (old.access === 'blocked') return { row: 'read', site: '', place: { kind: 'site', key: url.slice(0, 100), category: 'not-web' }, category: 'not-web' };
    let host = '';
    let port = '';
    try { const parsed = new URL(url); host = parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, ''); port = parsed.port; } catch { /* checked above */ }
    const key = port && (/^[\d.]+$/.test(host) || host === 'localhost' || host.includes(':')) ? `${host}:${port}` : host;
    if (old.category) return { row: 'sensitive', site: old.site, place: { kind: 'site', key, category: old.category, specific: old.site }, category: old.category, ...(old.label ? { label: old.label } : {}) };
    return { row: 'read', site: old.site, place: { kind: 'site', key } };
  }

  /** The place of a site key (a rule's or a learned one), as sitePlace sees its own host. */
  private sitePlaceOfKey(key: string): SitePlace {
    return this.sitePlace(`https://${key.replace(/:\d+$/, '')}${/:\d+$/.test(key) ? key.match(/:\d+$/)![0] : ''}/`);
  }

  private async siteVerdict(context: Context, url: string): Promise<{ where: SitePlace; verdict: Verdict }> {
    const where = this.sitePlace(url);
    if (where.blank) return { where, verdict: { verdict: 'allow', row: 'read', via: 'table' } };
    const verdict = await this.decide(context, { row: where.row, kind: 'open', place: where.place!, what: `Use ${where.site}`, outward: false }, {},
      async () => (await this.deps.store.kvGet(siteOkKey(context.owner, context.task.id, where.site))) ? {} : undefined);
    return { where, verdict };
  }

  /** The site of `url` may be used now (asking when decide() says so); refused if blocked. Learned for the browser's policy. */
  private async siteAllowed(context: Context, url: string): Promise<void> {
    const { where, verdict } = await this.siteVerdict(context, url);
    if (verdict.verdict === 'allow') { if (where.site) context.connection?.learned.add(where.site); return; }
    if (verdict.verdict === 'block') {
      await this.record(context, where.site, 'refused');
      throw new Refused('blocked', where.site || where.category === 'tavya' ? blockedText({ access: 'blocked', site: where.site, category: where.category,
        rule: verdict.reason.replace(/^blocked /, '') || where.site }, context.ownerName) : `Not a web page: ${verdict.reason}.`, { site: where.site });
    }
    // Not decided yet, a sensitive site (sign-in, email, banking…) included: a card.
    const warning = where.category && where.label ? ` It is ${article(where.label)} ${where.label.toLowerCase()} site: agents could act as you there.` : '';
    await this.ask(context, 'site', `Let agents use **${where.site}** in your browser?${warning}`, { site: where.site }, verdict, where.site, { ...where.place!, key: where.site });
    // Allow once: this task may use it until it ends (decided() stores it for an answer that comes later too).
    await this.deps.store.kvSet(siteOkKey(context.owner, context.task.id, where.site), JSON.stringify({ at: Date.now() }));
    this.epoch++;
    context.connection?.learned.add(where.site);
  }

  /**
   * What the extension reported, judged by decide(): its classification (an extension with these rules,
   * `RULES`, judged it already; an older one's is judged again), the row #1597's `actionRow` names
   * (money, security, sensitive, ordinary = act), and the intent step (one card per checkout, a spend
   * that stands for the card).
   */
  private async judgeAction(context: Context, reported: { kind: Consequence; label: string; site: string }, result: Record<string, unknown>):
    Promise<{ verdict: Verdict; kind?: Consequence; commits?: boolean; place?: Place }> {
    const why = reportedWhy(result.error);
    const current = result.rules === RULES;
    const verdict = current ? { kind: reported.kind, label: reported.label, why } : judgeReported({ kind: reported.kind, label: reported.label, why });
    if (!verdict) return { verdict: { verdict: 'allow', row: 'act', via: 'table' } };
    const row = actionRowOf(reported.site, verdict);
    const commits = why !== 'a payment card field';
    const where = reported.site ? this.sitePlaceOfKey(reported.site) : undefined;
    const place: Place & { category?: string } = { kind: 'site', key: reported.site, ...(where?.category && where.category !== 'tavya' && where.category !== 'not-web' ? { category: where.category } : {}) };
    const intent = row === 'money' ? { key: `checkout:${reported.site}`, commits, ...(Array.isArray(result.totals) ? { totals: result.totals as unknown[] } : {}), site: reported.site, current } : undefined;
    const judged = await this.decide(context, { row, kind: verdict.kind as ActionKind, place, what: reported.label, outward: true, ...(intent ? { intent } : {}) }, {},
      row === 'money' ? () => approvedIntent(this.deps.store, context.owner, context.task.id, { site: reported.site, commits, ...(intent?.totals ? { totals: intent.totals } : {}), current })
      // The next step of an account flow the person allowed (a verification dialog): one card per flow.
      : verdict.kind === 'account' && reported.site ? () => approvedAccountFlow(this.deps.store, context.owner, context.task.id, reported.site) : undefined);
    return { verdict: judged, kind: verdict.kind as Consequence, ...(verdict.kind === 'purchase' ? { commits } : {}), place };
  }

  /**
   * After the fact (an audit, not a gate): a command that ran without an approval, which decide()
   * would not have allowed, is a policy breach — logged, counted, and this task's agents paused in
   * the browser (the burst brake's path: one ask to resume). An extension speaking the decide
   * protocol says what it did (`did`); an older one's click names its target, classified again.
   */
  private async audit(context: Context, command: { name: string; args: Record<string, unknown> }, data: Record<string, unknown>, site: string): Promise<string | undefined> {
    let what: { kind: string; label: string; site: string } | undefined;
    const did = data.did as { kind?: unknown; label?: unknown; site?: unknown } | undefined;
    if (did && typeof did.kind === 'string') what = { kind: did.kind, label: String(did.label ?? ''), site: String(did.site ?? site) };
    else if (command.name === 'upload_file') what = { kind: 'upload', label: uploadLabel(command.args), site };
    else if (command.name === 'click' && typeof data.clicked === 'string') {
      const verdict = classifyAction('click', { tag: 'button', label: data.clicked }, command.args.consequence as string | undefined);
      if (verdict) what = { kind: verdict.kind, label: data.clicked, site };
    }
    if (!what || !(what.kind in CONSEQUENCES)) return undefined;
    const row = actionRowOf(what.site, { kind: what.kind });
    const verdict = await this.decide(context, { row, kind: what.kind as ActionKind, place: { kind: 'site', key: what.site }, what: what.label, outward: true });
    // Allowed (logged as done without asking); or allowed by the table but a spike now: the burst brake pauses what follows,
    // not this — which happened, so it is logged and counted all the same.
    if (verdict.verdict === 'allow') return undefined;
    if (verdict.cause === 'brake') {
      const { actor, full, sharing } = await this.judged(context, { row, kind: what.kind as ActionKind, place: { kind: 'site', key: what.site }, what: what.label, outward: true });
      await this.deps.autonomy.happened(actor, full, sharing);
      return undefined;
    }
    await this.breach(context, `${CONSEQUENCES[what.kind as Consequence].replace(/^it /, '')} (“${what.label.slice(0, 60)}” on ${what.site})`, what);
    return `${possessive(context.ownerName)} tavya extension did this without asking first, which their settings require: this task is paused in their browser until they let it go on (they get one card).`;
  }

  private async breach(context: Context, what: string, detail: Record<string, unknown>): Promise<void> {
    const { store } = this.deps;
    await store.kvSet(pausedKey(context.owner, context.task.id), JSON.stringify({ what, at: Date.now() }));
    for (const key of [breachKey(context.organizationId), breachKey(), personBreachKey(context.owner)]) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const raw = await store.kvGet(key);
        if (await store.kvCompareAndSet(key, raw, String((Number(raw) || 0) + 1))) break;
      }
    }
    await store.appendAudit({ principalId: `task:${context.task.id}`, action: 'autonomy.policy-breach', scopeKey: `organization:${context.organizationId}`,
      detail: { owner: context.owner, taskId: context.task.id, ...detail, extension: context.connection?.device.version ?? '' } }).catch(() => undefined);
    await this.record(context, String(detail.site ?? ''), 'breach', detail.kind as Consequence, String(detail.label ?? ''));
  }

  /** A consequential action decide() asks about: the card names what, where and what it does. Returns who allowed it. */
  private async approve(context: Context, action: string, what: { kind: Consequence; label: string; site: string }, verdict: Extract<Verdict, { verdict: 'ask' }>, place?: Place): Promise<string> {
    const verb = action === 'type_text' || action === 'press_key' ? 'Press' : action === 'upload_file' ? 'Upload' : action === 'handle_dialog' ? 'Answer OK to'
      : action === 'evaluate_script' ? 'Run this script' : action === 'fill' || action === 'fill_form' || action === 'fill_credential' ? 'Fill' : 'Click';
    const thing = action === 'upload_file' ? `**${what.label}** to` : action === 'evaluate_script' ? `\n\n\`\`\`js\n${what.label}\n\`\`\`\n\non` : `**“${what.label}”** on`;
    const message = `${verb} ${thing} **${what.site}** in your browser? It ${CONSEQUENCES[what.kind]}.`;
    // An account step's Allow (yours, not an Authorizer's) covers the rest of its flow there: said on the card,
    // as its note (the question itself is the card's identity, which a change of who decides must not change).
    const flow = what.kind === 'account' && verdict.decider.kind === 'person' && !verdict.card.note
      ? { ...verdict, card: { ...verdict.card, note: `Allow also covers its next such steps here, each within ${FLOW_GAP_MS / 60_000} min (${FLOW_MAX_MS / 3_600_000} h at most)` } } : verdict;
    return this.ask(context, 'action', message, what, flow, what.site, place);
  }

  /** A command sent while the browser has not confirmed its newer, stricter policy: it asks (CEO condition (a)). */
  /** Asks whether a task may go on while its browser holds an older policy; true when someone let it (that command is theirs, never a breach). */
  private async askStale(context: Context, name: string): Promise<boolean> {
    // A gate, not an action: what the command does is judged (and logged) on its own.
    const verdict = await this.decide(context, { row: 'act', what: name, outward: false });
    if (verdict.verdict !== 'ask') return false;
    return !!await this.ask(context, 'action', `Let task #${context.task.num ?? context.task.id} go on in your browser (${name.replace(/_/g, ' ')})? Your browser hasn’t confirmed your latest settings yet.`, { kind: 'stale', label: name }, verdict);
  }

  /** A card on the task, routed as decide() said; returns who accepted it, else throws (declined) or `Waiting` (not answered yet). */
  private async ask(context: Context, kind: 'share' | 'site' | 'action' | 'resume', message: string, args: Record<string, unknown>,
    verdict: Extract<Verdict, { verdict: 'ask' }>, site = '', place?: Place): Promise<string> {
    // Already asked (the burst brake's one card for this spike): this waits on it too.
    if (verdict.asked) throw new Waiting(verdict.asked.card, verdict.asked.text);
    const elicitations = this.deps.elicitations();
    if (!elicitations) throw new Refused('unavailable', 'tavya cannot ask the person here (no vault).');
    const { task, owner, organizationId, input } = context;
    const target = kind === 'action' ? String(args.label ?? '') || undefined : undefined;
    const toAuthorizer = verdict.decider.kind === 'authorizer';
    await this.record(context, site, 'asked', kind === 'action' ? args.kind as Consequence : undefined, target);
    const autonomy: AutonomyCard = { row: verdict.row, ...(args.kind && typeof args.kind === 'string' ? { kind: args.kind } : kind === 'site' ? { kind: 'open' } : {}),
      ...(place ? { place: { kind: place.kind, key: place.key } } : {}), ...verdict.card, shortcuts: toAuthorizer ? [] : verdict.shortcuts,
      ...(verdict.noAuthorizer ? { noAuthorizer: true } : {}) };
    const outcome = await elicitations.ask({
      organizationId, projectId: task.projectId, taskId: task.id, role: input.role,
      source: { kind: 'browser', connectionId: `browser-${kind}:${owner}`, label: context.label, server: site || 'your browser',
        accountId: `browser:${owner}:${site}` },
      deciders: { userId: owner }, tool: 'person_browser', args: { kind, ...args },
      params: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
      // The route is the card's own from now on: a later change of the setting never moves it.
      policy: toAuthorizer ? 'avatar' : 'ask',
      ...(toAuthorizer && this.deps.avatar ? { avatar: this.deps.avatar(input.token, task.id, { ownerId: owner, label: context.label }) } : {}),
      autonomy,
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
   * What an answer grants, once it is recorded (McpElicitations' `decided`): a site for this task,
   * a task let in, a paused task resumed. The person's own answer, or the Authorizer's on a card
   * routed to it (McpElicitations checked that it was), which is also listed for the person.
   */
  async decided(record: McpElicitation, action: ElicitAction, by: string): Promise<void> {
    if (record.source.kind !== 'browser') return;
    const [kind, owner] = record.source.connectionId.replace(/^browser-/, '').split(':') as ['share' | 'site' | 'action' | 'resume', string];
    const authorizer = by.startsWith('avatar:') && record.policy === 'avatar' && record.route?.avatar === by.slice('avatar:'.length);
    if (authorizer && action !== 'cancel' && kind !== 'resume') await this.noteDecision(owner, kind, record, action === 'accept' ? 'allowed' : 'declined', by.slice('avatar:'.length));
    if (action !== 'accept' || (by !== `user:${owner}` && !authorizer)) return;
    if (kind === 'site') { await this.deps.store.kvSet(siteOkKey(owner, record.taskId, record.source.server), JSON.stringify({ by, at: Date.now() })); this.epoch++; }
    if (kind === 'share') await this.deps.store.kvSet(grantKey(owner, record.taskId), JSON.stringify({ by, at: Date.now() }));
    if (kind === 'resume' && by === `user:${owner}`) await this.deps.store.kvDelete(pausedKey(owner, record.taskId));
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
    for (const key of ['url', 'type', 'uid', 'value', 'text', 'key', 'consequence', 'name', 'data', 'mime', 'from_uid', 'to_uid', 'answer', 'prompt_text', 'function']) if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key];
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
    if (out.consequence !== undefined && !CONSEQUENCE_KINDS.includes(out.consequence as Consequence))
      throw new Refused('bad_request', `consequence must be one of ${CONSEQUENCE_KINDS.join(', ')}`);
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

  /** Too old for what this command needs (#1786: an upload through a button, a dialog, hover, drag): tavya's browser on a computer waits for its update (its step says so). */
  private async olderBrowser(context: Context, connection: BrowserConnection, what: string, versions: BrowserVersions = FILES_VERSIONS): Promise<Refused> {
    if (connection.kind === 'computer') {
      const minVersion = connection.app === 'desktop' ? versions.desktop : versions.cli;
      await this.deps.devices.wait({ user: context.owner, kind: deviceKindOf('computer'), minVersion, feature: 'upload_file' }, context.task.id).catch(() => undefined);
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
    if (!connection.transfers) throw await this.olderBrowser(context, connection, 'take a file over 10 MB', TRANSFERS_VERSIONS);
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

  private async record(context: Context, site: string, outcome: BrowserLogEntry['outcome'], kind?: Consequence, target?: string, spend?: string): Promise<void> {
    const named = target?.replace(/\s+/g, ' ').trim().slice(0, 80);
    await this.append(context.owner, { ts: Date.now(), taskId: context.task.id, ...(context.task.num !== undefined ? { taskNum: context.task.num } : {}),
      projectId: context.task.projectId, organizationId: context.organizationId, ...(context.person !== context.owner && context.person ? { personUserId: context.person } : {}),
      site, action: context.input.action, ...(kind ? { kind } : {}), ...(named ? { target: named } : {}), ...(spend ? { spend } : {}), outcome }).catch(() => undefined);
  }
}

/** An upload's files as its card and the log name them. */
export function uploadLabel(args: Record<string, unknown>): string {
  const files = Array.isArray(args.files) ? args.files as Array<{ name?: unknown }> : [];
  return (files.length ? files.map((file) => String(file?.name ?? 'file')).join(', ') : String(args.name ?? 'a file')).slice(0, 200);
}

type BrowserVersions = { extension: string; cli: string; desktop: string };
/** The first versions with #1786: files through any door (a button, a drop zone, showOpenFilePicker), dialogs, hover, drag. */
export const FILES_VERSIONS: BrowserVersions = { extension: '1.5.0', cli: '1.12.0', desktop: '1.4.0' };
/** The first versions of tavya's browser on a computer that receive large files (#1815); the extension never does. */
export const TRANSFERS_VERSIONS: BrowserVersions = { extension: '', cli: '1.13.0', desktop: '1.5.0' };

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
function olderBrowserText(context: Context, connection: BrowserConnection, what: string, versions: BrowserVersions = FILES_VERSIONS): string {
  const version = connection.device.version ? ` (${connection.device.version})` : '';
  const owner = context.ownerName;
  if (connection.kind === 'extension') {
    const upload = /file/.test(what);
    return `${possessive(owner)} tavya extension${version} is too old to ${what}. Version ${versions.extension} can; Chrome updates it from the Chrome Web Store by itself. `
      + `Until then, ${upload ? 'if the snapshot shows the file input itself, give upload_file its uid; else ' : ''}`
      + 'open the page in tavya’s browser on their computer (browser: "computer"), or ask them to do that step by hand.';
  }
  const program = connection.app === 'desktop' ? `the tavya app (${versions.desktop} or later)` : `the tavya CLI (${versions.cli} or later: ${CLI_UPDATE}, then restart \`tavya relay\`)`;
  return `${possessive(owner)} tavya browser${version} is too old to ${what}. It needs ${program}. `
    + 'Call person_browser {action: "ask_person", browser: "computer", why: "Update tavya for this step"}: they get one step to update it, and this task resumes by itself.';
}

/** What an agent may name as `browser`: their own (the extension), or tavya's browser on their computer. */
export const BROWSER_CHOICES: readonly BrowserKind[] = ['extension', 'computer'];
/** The person-device kind a browser kind waits on (wiki features/person-devices). */
export const deviceKindOf = (kind: BrowserKind): DeviceKind => kind === 'computer' ? 'computer-browser' : 'browser';
/** What tavya's browser on a computer says when the person closed its window (src/relay/local-browser.mjs). */
export const CLOSED_BY_PERSON = 'closed by the person';

/** #1597's `actionRow` (money, security, sensitive, ordinary) as a table row: ordinary is Act. */
export function actionRowOf(site: string, verdict: { kind: string }): Row {
  const row = actionRow(sites, verdict, site, siteOf);
  return row === 'ordinary' || !row ? 'act' : row;
}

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
  /** The browser it runs in (once picked). */
  connection?: BrowserConnection };

class Waiting extends Error { constructor(readonly card: string, message: string) { super(message); } }
/** The vault's own answer to a fill (needs_approval, denied…): the agent gets it as fill_credential's answer. */
class Answered extends Error { constructor(readonly answer: Record<string, unknown>) { super('answered'); } }

/** The extension that types vault values (its hello says `capabilities: {credentials: 1}`). */
export const CREDENTIALS_EXTENSION_VERSION = '1.3.0';

/** The first extension that judges a tab by its own task's rules first (`policy.tasks`, commands.js access()). */
export const TASK_RULES_EXTENSION_VERSION = '1.3.2';

/**
 * Whether a browser reads per-task rules (`policy.tasks`): tavya's browser on a computer always has (it came with
 * them); an extension from 1.3.2. Older ones, the Chrome Web Store's 1.0.0 among them, hold one rule per site for
 * all their tabs, and take a site's `ask` for blocked (tavya-error 0021d4809ec23835).
 */
export function readsTaskRules(connection: Pick<BrowserConnection, 'kind' | 'device'>): boolean {
  return connection.kind === 'computer' || versionAtLeast(connection.device?.version, TASK_RULES_EXTENSION_VERSION);
}

/** Google's sign-in refusing the browser itself (“Couldn’t sign you in — This browser or app may not be secure”). */
const GOOGLE_REFUSED = /^https:\/\/accounts\.google\.com\/(?:v\d+\/)?signin\/rejected(?:[/?#]|$)/;

/**
 * The first releases whose tavya's browser hides automation (#1759: desktop-v1.2.1, cli-v1.10.2); their hello may
 * still lack `ordinary` (#1761 came after).
 */
export const DESKTOP_ORDINARY_FROM = '1.2.1';
export const CLI_ORDINARY_FROM = '1.10.2';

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
    const how = connection.app === 'desktop' ? 'the tavya app’s menu → Check for updates…'
      : connection.app === 'cli' ? `\`${CLI_UPDATE}\`, then \`tavya relay\` again` : `the tavya app’s menu → Check for updates…, or \`${CLI_UPDATE}\` for \`tavya relay\``;
    return `${refused} ${possessive(ownerName)} tavya browser${version} is an older version that tells sites it is automated, which Google refuses. `
      + `Updating it fixes this (${how}). Tell ${ownerName} that once, and wait for them to update before trying again.`;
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
  /** A card fill_payment_card types: the granted spend standing for its fields' purchase ask. */
  payment?: string;
}

/** A card to type into a person's browser: fill_payment_card with uids (the gateway's POST /api/payments/requests/:id/fill). */
export interface CardFill {
  /** The spend it pays (its approval stands for the card fields' ask). */
  requestId: string;
  /** The spend's merchant: the checkout tab's own page must be on it (or a subdomain). */
  merchant: string;
  /** Whether the browser's person may see this card themselves; the refusal's words when not. */
  mayFillFor(owner: string, ownerName: string): Promise<string | undefined>;
  /** In order: each field's uid, whether it is masked, and its value, resolved only when it is about to be written. */
  fields: Array<{ name: string; uid: string; secret: boolean; value(): Promise<string> }>;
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

export { totalsFit } from './autonomy/intents.js';

const refused = (code: string, reason: string, extra: Record<string, unknown> = {}): BrowserAnswer => ({ status: 'refused', code, reason, ...extra });
const pick = (from: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));
const article = (word: string) => /^[aeiou]/i.test(word) ? 'an' : 'a';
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
    if (opened) result.link_note = 'To send the person to this tab, paste show_tab in your message, ask or Status; never describe where the tab is.';
  }
  if (Array.isArray(result.pages)) result.pages = (result.pages as Array<Record<string, unknown>>)
    .map((page) => typeof page.page_id === 'number' ? { ...page, link: address + tabAnchor(page.page_id), show_tab: `[${label(page)}](${address + tabAnchor(page.page_id)})` } : page);
  return out;
}

/** Why a site is refused, and who can change that: only the person's own block (or tavya itself) refuses. */
function blockedText(verdict: SiteAccess, ownerName: string): string {
  if (verdict.category === 'tavya') return 'tavya itself is never open to agents in a person’s browser: use tavya’s own tools for it.';
  return `${ownerName} blocked ${verdict.rule ?? verdict.site} for agents in their browser. Only they can allow it again (in the tavya extension, or Profile → Browser & computer); `
    + 'don’t retry unless they tell you they have. Never tell them tavya forbids it.';
}

/** Stop all (the person's, from Profile → Autonomy, the extension or an agent's Stop): what the agent is told. */
/**
 * A Stop stored in a person's browser record before Autonomy becomes their table's Stop all (never widening: a
 * table already stopped keeps its own), and leaves the record, which never holds one again. Every boot (a release
 * draining beside this one may still write one there); how many moved.
 */
export async function migrateLegacyStops(store: Pick<Store, 'kvEntries' | 'kvGet' | 'kvCompareAndSet'>, tables: AutonomyTables): Promise<number> {
  let moved = 0;
  for (const { key, value } of await store.kvEntries(SETTINGS_PREFIX)) {
    const legacy = parseStored(value).stopped;
    if (!legacy) continue;
    const userId = key.slice(SETTINGS_PREFIX.length);
    await tables.change({ kind: 'user', id: userId }, (settings) => {
      settings.stopped = settings.stopped ?? { by: legacy.by || `user:${userId}`, at: Number(legacy.at) || Date.now() };
    }, { by: 'migration', via: 'migration', mayLoosen: false });
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await store.kvGet(key);
      const { stopped, ...rest } = parseStored(raw);
      if (!stopped || await store.kvCompareAndSet(key, raw, JSON.stringify(rest))) break;
    }
    moved++;
  }
  return moved;
}

function stoppedText(ownerName: string): string {
  return `${ownerName} stopped every agent acting as them (Stop all). Don’t retry: tell them, or pause until they let agents act again (only they can).`;
}

function refusalText(code: string, result: BrowserResult & { ok: false }, ownerName: string): string {
  if (code === 'stopped') return stoppedText(ownerName);
  if (code === 'offline' || code === 'timeout') return `${possessive(ownerName)} browser did not answer (${result.error}). Pause and try again later, or use your own browser (chrome-devtools).`;
  if (code === 'blocked') return `${result.error} Agents may not use it in ${possessive(ownerName)} browser.`;
  return result.error;
}
