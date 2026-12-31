import type { Store } from '../store/db.js';
import { siteCameWords, type SiteCame } from '../domain/site-came.js';
import { possessive } from '../domain/personal-items.js';
import { PermissionRequests, type PermissionRequest } from './permission-requests.js';
import { AuthorizationRequests, type AuthorizationRequest } from './authorization-requests.js';
import { VaultItems, type CredentialAccessRequest, type VaultItem } from '../autonomy/vault-items.js';
import { siteAskAlertText, siteRequestLine, vaultAskText, vaultItemName } from '../domain/vault-ask.js';
import { verbatimLine } from '../domain/alert-text.js';
import { ASK_TITLE_MAX } from '../domain/ask-answers.js';
import { CONNECTION_PREFIX, OPEN_CONNECTION } from '../integrations/connection-requests.js';
import type { ServiceConnection } from '../integrations/service-connections.js';
import { taskRepositoryAccessRequests, type RepositoryAccessRequest } from '../integrations/repository-access.js';
import type { RequestRecord, AskDismissals } from '../domain/task-asks.js';
import { askDismissalsKey, readAskDismissals } from '../domain/task-asks.js';
import type { RequestKind } from '../domain/decision-kinds.js';
import { ELICITATION_OPEN_FOR_MS, ELICITATION_PREFIX, type McpElicitation } from './mcp-elicitations.js';
import { personalAskText } from '../domain/personal-items.js';
import { credentialFill } from '../domain/credential-fill.js';
import { personalSpendAsk } from './personal-owner.js';
import { fillReportAsk, fillReportKey, type FillReport } from '../domain/fill-reports.js';
import { avatarDecision } from './avatar-decisions.js';
import { approverName } from './decision-maker.js';
import { relayRequests, type RelayRequest } from './relays.js';
import { changedFieldsWords, environmentDiffMarkdown, taskEnvironmentChanges, type EnvironmentChange } from './environment-changes.js';
import { relayOnlineTitle } from '../domain/browsing-relay.js';
import { formatMinorUnits, minorUnitDigits } from '../util/currency.js';
import { fundingRail, raisesInOneStep, shortfallAsk } from '../domain/card-shortfall.js';

/** A task's spend request as the to-do list reads it (Store.taskSpendRequests). */
export interface SpendRequestRow { id: string; taskId?: string; cardId?: string; amount: number; currency: string; merchant?: string; why?: string;
  status: string; resolvedBy?: string; createdAt: number; updatedAt: number }

/** Each request kind's record, for the reader's decision (KarmaxApi.decideTaskRequest). */
export type RawRequest =
  | { kind: 'permission'; request: PermissionRequest }
  | { kind: 'authorization'; request: AuthorizationRequest }
  | { kind: 'credential'; request: CredentialAccessRequest }
  | { kind: 'connection' | 'account' | 'project-account'; request: ServiceConnection }
  | { kind: 'repository-access'; request: RepositoryAccessRequest }
  | { kind: 'spend'; request: SpendRequestRow }
  | { kind: 'elicitation'; request: McpElicitation }
  | { kind: 'relay'; request: RelayRequest }
  | { kind: 'environment'; request: EnvironmentChange };

/** For an open request: whether the reader may decide it, whom it waits on otherwise, and its Ignore if theirs to use. */
export type DecideRequest = (raw: RawRequest) => Promise<Pick<RequestRecord, 'mayDecide' | 'waitingOn' | 'dismissRoute' | 'actions' | 'fillRoute' | 'line'>>;

/**
 * A task's requests of people, every kind of task #1093's catalogue
 * (src/domain/decision-kinds.ts), as its to-do list's "You" items read them
 * (wiki features/task-status § Derived "You" items). The kinds and states are
 * those #1119's openTaskRequests counts as an ask: permission requests;
 * credential, authorization and repository-access requests not ignored; open
 * app connections; spend requests waiting on approval or funding. Read from
 * each request's own record, never copied: deciding, ignoring or withdrawing
 * one changes it here. `decide` adds the reader's part to each open one;
 * `authorizationTitle` words an authorization request as everywhere else
 * (KarmaxApi.authorizationAskOf).
 */
export async function taskRequests(store: Store, organizationId: string, taskId: string, decide?: DecideRequest,
  titles: RequestTitles = {}, options: TaskRequestsOptions = {}): Promise<RequestRecord[]> {
  const records: RequestRecord[] = [];
  const { strict = false, lean = false } = options;
  const actor = (by?: string) => !by ? undefined : by.includes(':') ? by : `user:${by}`;
  const decided = (resolution?: { action: string; by: string; at: number }) => resolution
    ? { decidedBy: actor(resolution.by), decidedAt: resolution.at, ...(resolution.action === 'deny' ? { declined: true } : {}) } : {};
  // A failed read is not "nothing asked": strict readers (task_needs) fail rather than clear what a task needs.
  const read = async <T>(load: () => Promise<T[]>): Promise<T[]> => strict ? load() : load().catch(() => []);
  const push = async (record: RequestRecord, raw: RawRequest, later = false) => {
    // Put off ("Not now"/Ignore) while still pending: no longer asking, yet decidable from its folded item.
    const off = record.state === 'closed' ? putOffOf(raw) : undefined;
    if (off) record = { ...record, putOff: off };
    if (lean) { records.push(record); return; }
    // An Authorizer called in to decide it: its chip on the item (avatar-decisions.ts, task #1205) —
    // not on a later question about the same request (a reported payment): that decision is history.
    const avatar = record.state === 'closed' || later ? undefined : await avatarDecision(store, { taskId, requestId: record.id },
      { open: record.state === 'open', ...(record.decidedBy ? { by: record.decidedBy } : {}), ...(record.declined ? { declined: true } : {}) }).catch(() => undefined);
    const shown = avatar ? { ...record, avatarDecision: avatar } : record;
    // Decided, a payment may still offer its decider something: a settled one's Not charged (wiki features/payments § Payments that didn't go through).
    const after = record.state === 'done' && raw.kind === 'spend' && decide
      ? ((await decide(raw).catch(() => ({}))) as Pick<RequestRecord, 'afterActions'>).afterActions : undefined;
    records.push((record.state === 'open' || off) && decide ? { ...shown, ...(await decide(raw).catch(() => ({}))) }
      : after?.length ? { ...shown, afterActions: after } : shown);
  };

  for (const request of await read(() => new PermissionRequests(store, organizationId).requests({ taskId }))) {
    // The words every other place shows it in ("Let its agent work in indike.org too (as Developer)?").
    const title = (lean ? undefined : await titles.permission?.(request).catch(() => undefined)) ?? `Allow ${capabilityWords(request.capabilities, request.projectIds)}`;
    await push({ kind: 'permission', id: request.id, title, why: request.reason,
      state: request.status === 'pending' ? (request.dismissed ? 'closed' : 'open') : request.status === 'withdrawn' ? 'closed' : 'done',
      ...decided(request.resolution), createdAt: request.createdAt }, { kind: 'permission', request });
  }
  const vault = new VaultItems(store, undefined, undefined, organizationId);
  // Each request names its item as the Vault page does ("Use “Wise” without seeing it?"), never by its id (src/domain/vault-ask.ts).
  const items = new Map<string, Promise<VaultItem | undefined>>();
  const itemOf = (id: string) => items.get(id) ?? items.set(id, vault.decisionItem(id).catch(() => undefined)).get(id)!;
  for (const request of await read(() => vault.requests({ taskId }))) {
    const item = request.itemId && !request.site ? await itemOf(request.itemId) : undefined;
    // A person's item says whose it is: "Let Jane's task #42 use Abhimanyu's GitHub login?"
    const title = request.site ? await siteRequestTitle(store, request)
      : !lean && item?.ownerUserId && request.kind !== 'reset' && request.kind !== 'site'
        ? await personalRequestTitle(store, taskId, request.mode, item.ownerUserId, vaultItemName(item.label), item.type)
      : vaultAskText(request, item);
    const fill = credentialFill(request);
    // A site request (wiki features/login-sites § Adding a site): the login's sites under it, a new domain flagged;
    // and words a notification may show when its title names the login by a label with digits (NATWEST 9352).
    const site = request.kind === 'site' && request.addSite ? request.addSite : undefined;
    const siteWords = site && !lean ? { line: siteRequestLine(site, item?.domains),
      ...(alertTitle(item, site, title) ? { alertTitle: alertTitle(item, site, title) } : {}) }
      // A site of the person's Chrome reached from another (wiki features/simple-permissions § Where it came from): where, under
      // the question, and both on a notification, the question first ("…as you? wikipedia.org’s sign-in goes there.").
      : request.site?.came ? siteCameAsk(title, request.site.came) : {};
    await push({ kind: 'credential', id: request.id, title, ...siteWords,
      ...(request.why ? { why: request.why } : {}), ...(fill ? { fill } : {}),
      state: request.status === 'pending' ? (request.dismissed ? 'closed' : 'open') : request.status === 'withdrawn' ? 'closed' : 'done',
      ...decided(request.resolution), createdAt: Number((request as { createdAt?: number }).createdAt ?? 0) }, { kind: 'credential', request });
  }
  for (const request of await read(() => new AuthorizationRequests(store, organizationId).requests({ taskId }))) {
    if (request.target.kind !== 'task') continue;
    const fallback = `Authorize this task as ${request.authorization.level}`;
    const title = (lean ? undefined : await titles.authorization?.(request).catch(() => undefined)) ?? fallback;
    await push({ kind: 'authorization', id: request.id, title, why: request.reason,
      state: request.status === 'pending' ? (request.dismissed ? 'closed' : 'open') : request.status === 'withdrawn' ? 'closed' : 'done',
      ...decided(request.resolution), createdAt: Number((request as { createdAt?: number }).createdAt ?? 0) }, { kind: 'authorization', request });
  }
  for (const request of await read(() => taskRepositoryAccessRequests(store, organizationId, taskId))) {
    await push({ kind: 'repository-access', id: request.id, title: `Give ${request.login} access to ${request.slug}`,
      why: `On GitHub, so this task can push.`,
      state: request.status === 'pending' ? (request.dismissed ? 'closed' : 'open') : request.status === 'withdrawn' ? 'closed' : 'done',
      ...decided(request.resolution), createdAt: request.createdAt }, { kind: 'repository-access', request });
  }
  for (const c of await read(() => taskConnections(store, taskId))) {
    if (c.taskId !== taskId || c.organizationId !== organizationId) continue;
    const kind = connectionKind(c);
    const open = OPEN_CONNECTION.includes(c.status);
    // A request for a person's own account says whose: "Let Jane's task #42 use Abhimanyu's Gmail account?"
    const offered = !lean && kind === 'connection' && c.offers?.length ? (await offeredOwners(store, c))[0] : undefined;
    const title = offered ? await personalRequestTitle(store, taskId, 'use', offered, c.label || c.toolkit, 'account')
      : kind === 'account' ? `${c.reconnects ? 'Sign in again to' : 'Connect'} your ${c.label || c.toolkit} account`
      : kind === 'project-account' ? `Connect the project's ${c.label || c.toolkit} account` : `Connect ${c.label || c.toolkit}`;
    await push({ kind, id: c.id, title, ...(c.why ? { why: c.why } : {}),
      state: open ? (c.dismissed ? 'closed' : 'open') : c.status === 'active' || c.status === 'denied' ? 'done' : 'closed',
      ...(c.status === 'denied' ? { declined: true } : {}), ...(!open ? { decidedAt: c.updatedAt } : {}), createdAt: c.createdAt },
    { kind, request: c });
  }
  // An MCP server's questions (wiki features/mcp-elicitation): open until answered; an ignored one asks nobody.
  for (const { value } of await read(() => store.kvEntries(`${ELICITATION_PREFIX}${taskId}:`))) {
    let r: McpElicitation;
    try { r = JSON.parse(value); } catch { continue; }
    if (r.organizationId !== organizationId) continue;
    // Unanswered for a week, it has expired (mcp-elicitations OPEN_FOR_MS), whether or not a sweep has marked it yet.
    const open = r.status === 'open' && r.createdAt > Date.now() - ELICITATION_OPEN_FOR_MS;
    const question = r.request.message.replace(/\s+/g, ' ').trim();
    // A person's browser asks in its own words (wiki features/browser-extension): what follows the question is its why.
    const browser = r.source.kind === 'browser' ? question.replace(/\*\*/g, '') : undefined;
    const then = browser ? /^[^?]*\?\s+(\S[\s\S]*)$/.exec(browser)?.[1] : undefined;
    await push({ kind: 'elicitation', id: r.id, title: browser ?? `${r.source.label}: ${question}`,
      ...(r.request.mode === 'url' ? { why: `Opens ${hostOf(r.request.url)}` } : then ? { why: then } : {}),
      state: open ? (r.dismissed ? 'closed' : 'open') : r.status === 'expired' || r.status === 'open' ? 'closed' : 'done',
      ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}), ...(r.decidedAt ? { decidedAt: r.decidedAt } : {}),
      ...(r.status === 'declined' || r.status === 'cancelled' ? { declined: true } : {}), createdAt: r.createdAt }, { kind: 'elicitation', request: r });
  }
  // A spend has no record of its own for "Not now": it is the task's put-aside list (kv), read here
  // so a put-off spend is closed in every reader at once, as every other kind's own record makes it.
  const spends = await read(() => store.taskSpendRequests(taskId));
  const spendsOff = spends.length ? await spendDismissals(store, taskId, strict) : {};
  for (const request of spends) {
    // A payment its agent reported the merchant never charged asks whoever decides payments on the card to release it
    // (wiki features/payments § Payments that didn't go through): open until they answer or put it aside.
    const report = request.status === 'settled' ? await spendFillReport(store, request.id, strict) : undefined;
    // Approved (or within budget) and waiting only for its card (wiki features/payments § A card's limit too low): once
    // a card whose funds tavya keeps covers it, it is granted by itself (BudgetService.grantHeld), so it asks nobody.
    const heldOn = request.status === 'needs_funding' && request.cardId ? await store.getCard(request.cardId).catch(() => undefined) : undefined;
    const covered = !!heldOn && raisesInOneStep(fundingRail(heldOn.provider)) && Number(heldOn.available ?? 0) >= request.amount;
    const asking = (SPEND_ASKING.has(request.status) && !covered) || !!report;
    const off = asking ? spendsOff[`spend:${request.id}`] : undefined;
    const asked = asking && !off;
    // A spend within its policy asked nobody: only one a person decided was an ask.
    const person = request.resolvedBy && !String(request.resolvedBy).startsWith('system');
    if (!asked && !off && !person) continue;
    const amount = money(request.amount, request.currency) + (request.merchant ? ` at ${request.merchant}` : '');
    // A person's card: whose it is, in the ask (wiki features/personal-items § Cards). A card too low says which
    // card and by how much in every reader (wiki features/payments § A card's limit too low).
    const funding = request.status === 'needs_funding' && asking;
    const card = heldOn ?? ((!lean || funding) && request.cardId ? await store.getCard(request.cardId).catch(() => undefined) : undefined);
    // A card it may not use yet asks for the card too (wiki features/payments § Asking for a card).
    const cardAsk = card && asking && request.status !== 'needs_funding' && !!(await store.kvGet(`spend-card-ask:${request.id}`).catch(() => undefined));
    // A payment its agent reported failed asks about the real world: was the card charged, and where
    // (the site it paid, not the checkout's processor), the agent's words under it (domain/fill-reports.ts).
    const reported = report ? fillReportAsk({ amount: money(request.amount, request.currency), merchant: request.merchant, why: request.why,
      ...(card ? { card: card.label } : {}), reason: report.reason }) : undefined;
    const short = funding && card ? shortfallAsk({ card, amount: request.amount, currency: request.currency, merchant: request.merchant,
      shortfall: request.amount - Number(card.available ?? 0), approvedBy: await approverName(store, request.resolvedBy, { taskId, requestId: request.id }) }) : undefined;
    const title = reported ? reported.title
      : short ? short.title
      : cardAsk && card.scope !== 'user' ? `Let it use “${card.label}” to pay ${amount}`
      : covered ? `Pay ${amount}`
      : card?.scope === 'user' && request.status !== 'needs_funding' ? await personalSpendAsk(store, { ...request, taskId }, card)
      : spendAskTitle(request);
    // Whoever decides reads the card owner's note beside the agent's reason; one that was released says why
    // (reversed, wiki features/payments § Payments that didn't go through). A reported one has only its line.
    const why = reported ? '' : [card?.note ? `Card note: “${card.note}”` : '', request.status === 'reversed' ? String((request as { reason?: unknown }).reason ?? '') : '', request.why ?? '']
      .filter(Boolean).join(' — ');
    await push({ kind: 'spend', id: request.id, title,
      ...(why ? { why } : {}), ...(reported ? { line: reported.line } : short ? { line: short.line } : {}),
      state: asked ? 'open' : off || ['expired', 'canceled', 'reversed'].includes(request.status) ? 'closed' : 'done',
      ...(!asked && !off && person ? { decidedBy: actor(request.resolvedBy), decidedAt: request.updatedAt } : {}),
      ...(request.status === 'denied' ? { declined: true } : {}), createdAt: request.createdAt },
    { kind: 'spend', request: off ? { ...request, dismissed: off, ...(report ? { fillReported: true } : {}) } as typeof request : request }, !!report);
  }
  // Browsing through another person's computer (wiki features/browsing-relay): its owner decides.
  for (const request of await read(() => relayRequests(store, { taskId }))) {
    if (request.organizationId !== organizationId) continue;
    // A turn-on ask from before the one mechanism (wiki features/person-devices): history only, carried into the person's one step at boot.
    const online = request.want === 'online';
    const ownerName = online && !lean ? (await store.userDisplayName(request.owner)) ?? undefined : undefined;
    const title = online ? relayOnlineTitle({ ...(ownerName ? { name: ownerName } : {}), yours: request.owner === request.requester })
      : lean ? 'Browse through a computer' : await personalRequestTitle(store, taskId, 'use', request.owner, 'computer to browse');
    const why = request.why;
    await push({ kind: 'relay', id: request.id, title, ...(why ? { why } : {}), ...(online ? { step: true as const } : {}),
      state: request.status === 'pending' ? (request.dismissed ? 'closed' : 'open') : request.status === 'withdrawn' ? 'closed' : 'done',
      ...decided(request.resolution), createdAt: request.createdAt }, { kind: 'relay', request });
  }
  // An environment change asking for approval (wiki features/project-environment); one riding with Review is the Review's.
  const approvals = (await read(() => taskEnvironmentChanges(store, taskId)))
    .filter((change) => change.via === 'approval' && change.organizationId === organizationId);
  // Whether its task was cancelled: from the task's metadata, never its whole conversation.
  const cancelled = approvals.length > 0
    && (await store.taskMetadataAsync(taskId).catch(() => undefined))?.lastView?.status === 'cancelled';
  for (const change of approvals) {
    const open = change.status === 'pending' && !cancelled;
    await push({ kind: 'environment', id: change.id, title: `Change ${changedFieldsWords(change)} in the project's environment`,
      why: [change.why, environmentDiffMarkdown(change)].filter(Boolean).join('\n\n'),
      state: open ? (change.dismissed ? 'closed' : 'open') : change.status === 'applied' || change.status === 'declined' ? 'done' : 'closed',
      ...decided(change.resolution ? { ...change.resolution, action: change.resolution.action === 'decline' ? 'deny' : 'apply' } : undefined),
      createdAt: change.createdAt }, { kind: 'environment', request: change });
  }
  return records.sort((a, b) => a.createdAt - b.createdAt);
}

/** A request's title as everywhere else words it (KarmaxApi.permissionAskOf / authorizationAskOf); without one, a few words of its own. */
export interface RequestTitles {
  permission?: (request: PermissionRequest) => Promise<string>;
  authorization?: (request: AuthorizationRequest) => Promise<string>;
}

/** How taskRequests reads: `strict` fails on a failed read instead of reading it as none; `lean` skips the words and chips only a reader needs. */
export interface TaskRequestsOptions { strict?: boolean; lean?: boolean }

/** Who put a still-pending request off, and when (its record's `dismissed`). */
function putOffOf(raw: RawRequest): { by: string; at: number } | undefined {
  const request = raw.request as { status?: string; dismissed?: unknown; createdAt?: number };
  const pending = raw.kind === 'connection' || raw.kind === 'account' || raw.kind === 'project-account'
    ? OPEN_CONNECTION.includes((raw.request as ServiceConnection).status)
    : raw.kind === 'elicitation' ? request.status === 'open' && Number(request.createdAt ?? 0) > Date.now() - ELICITATION_OPEN_FOR_MS
    : raw.kind === 'spend' ? SPEND_ASKING.has(String(request.status)) || (raw.request as { fillReported?: boolean }).fillReported === true
    : request.status === 'pending';
  if (!pending || !request.dismissed) return undefined;
  const off = request.dismissed as { by?: unknown; at?: unknown };
  return { by: typeof off.by === 'string' ? off.by : '', at: typeof off.at === 'number' ? off.at : Number(request.createdAt ?? 0) };
}

/** The spends put aside ("Not now") on a task, by item id (`spend:<id>`). A failed read throws when strict. */
/** A settled payment's "never charged" report (domain/fill-reports.ts): under `strict` a failed read throws, never "none reported". */
async function spendFillReport(store: Store, requestId: string, strict: boolean): Promise<FillReport | undefined> {
  const raw = strict ? await store.kvGet(fillReportKey(requestId)) : await store.kvGet(fillReportKey(requestId)).catch(() => undefined);
  if (!raw) return undefined;
  try { return JSON.parse(raw) as FillReport; } catch { return undefined; }
}

async function spendDismissals(store: Store, taskId: string, strict: boolean): Promise<AskDismissals> {
  const raw = strict ? await store.kvGet(askDismissalsKey(taskId)) : await store.kvGet(askDismissalsKey(taskId)).catch(() => undefined);
  try { return readAskDismissals(raw ? JSON.parse(raw) : undefined).items; } catch { return {}; }
}

/** A task's app-connection requests (kv `connection:`, one scan of them all: a whole needs read with 2,000 of them took 7–9 ms p50 on Postgres). */
async function taskConnections(store: Store, taskId: string): Promise<ServiceConnection[]> {
  const out: ServiceConnection[] = [];
  for (const { value } of await store.kvEntries(CONNECTION_PREFIX)) {
    try { const c = JSON.parse(value) as ServiceConnection; if (c.taskId === taskId) out.push(c); } catch { /* unreadable: skipped */ }
  }
  return out;
}

/**
 * Which of task #1093's connection kinds a request is: a person's own account
 * (sign in again, or one they connect for a task as theirs) is theirs alone;
 * a project's is its maintainers'; a new connection anyone who may edit the
 * task answers with their own account.
 */
export function connectionKind(c: Pick<ServiceConnection, 'ownerId' | 'ownerProjectId' | 'reconnects'>): Extract<RequestKind, 'connection' | 'account' | 'project-account'> {
  if (c.ownerProjectId) return 'project-account';
  if (c.ownerId) return 'account';
  return 'connection';
}

/** A site request's words for a notification, when its question will not do there (src/domain/vault-ask.ts siteAskAlertText). */
const alertTitle = (item: VaultItem | undefined, site: string, title: string) => siteAskAlertText(item, site, !!verbatimLine(title, ASK_TITLE_MAX));

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

/** Spend requests a person still has to approve or fund. */
const SPEND_ASKING = new Set(['pending_approval', 'needs_funding']);

export { approverName } from './decision-maker.js';

/** A spend's Needs-you title, each amount in its own currency (1250 JPY is ¥1,250, never $12.50). */
export function spendAskTitle(request: Pick<SpendRequestRow, 'amount' | 'currency' | 'merchant' | 'status' | 'cardId'>): string {
  const amount = money(request.amount, request.currency) + (request.merchant ? ` at ${request.merchant}` : '');
  if (request.status !== 'needs_funding') return `Approve ${amount}`;
  // With its card, shortfallAsk words it (which card, by how much); without, a card is still to be chosen.
  return request.cardId ? `Make the card cover ${amount}` : `Choose a card for ${amount}`;
}

/** `amount` in minor units of `currency`, with that currency's digits (src/util/currency.ts): as every ask words it. */
export function money(amount: number, currency: string): string {
  const digits = minorUnitDigits(currency);
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount / 10 ** digits);
  } catch { return `${formatMinorUnits(amount, currency)} ${currency.toUpperCase()}`; }
}

/** What a permission request asks for, in a few words (its projects when it adds only those). */
function capabilityWords(capabilities: readonly string[], projectIds: readonly string[] = []): string {
  const shown = capabilities.slice(0, 2).join(', ');
  return capabilities.length > 2 ? `${shown} and ${capabilities.length - 2} more`
    : shown || (projectIds.length ? `access to ${projectIds.length === 1 ? 'another project' : `${projectIds.length} more projects`}` : 'a permission');
}

/** "Let Jane's task #42 use Abhimanyu's GitHub login?" (wiki features/personal-items). */
export async function personalRequestTitle(store: Pick<Store, 'taskPersonUserId' | 'userDisplayName' | 'getTask'>, taskId: string,
  mode: 'use' | 'reveal', owner: string, label: string, type?: string): Promise<string> {
  const person = await store.taskPersonUserId(taskId);
  const task = await store.getTask(taskId);
  return personalAskText({ requester: person ? (await store.userDisplayName(person)) ?? undefined : undefined, taskNum: task?.num ?? undefined,
    owner: (await store.userDisplayName(owner)) ?? 'a member', label, what: type === 'login' || type === 'account' ? type : undefined, mode, ownTask: person === owner });
}

/** A site request's question, to its owner (wiki features/simple-permissions): one site, an SSO into one, or the whole Chrome.
 * Where its page came from is the ask's line (siteCameAsk), never in its question. */
export async function siteRequestTitle(store: Pick<Store, 'taskPersonUserId' | 'userDisplayName'>, request: Pick<CredentialAccessRequest, 'taskId' | 'site'>): Promise<string> {
  const { site, reason, from } = request.site!;
  if (site === '*') {
    const requester = await store.taskPersonUserId(request.taskId);
    return `Let ${requester ? possessive((await store.userDisplayName(requester)) ?? 'a member') : 'their'} tasks use your Chrome?`;
  }
  if (reason === 'app') return `Let agents use ${from ?? site.replace(/^app:/, '')} as you?`;
  return reason === 'sso' ? `Let agents sign in to ${site}${from ? ` with your ${from}` : ''}?` : `Let agents use ${site} as you?`;
}

/** A site request's origin as its ask shows it: `line` under the question ("wikipedia.org’s sign-in goes there."), and the two
 * together as its notification's title when they may stand there verbatim (else the question alone, cut to nothing). */
export function siteCameAsk(title: string, came: SiteCame): { line: string; alertTitle?: string } {
  const line = siteCameWords(came);
  const alert = `${title} ${line}`;
  return { line, ...(verbatimLine(alert, ASK_TITLE_MAX) ? { alertTitle: alert } : {}) };
}

/** The owners of the people's accounts a connection request asks for. */
export async function offeredOwners(store: Pick<Store, 'kvGet'>, c: Pick<ServiceConnection, 'offers'>): Promise<string[]> {
  const owners = new Set<string>();
  for (const id of c.offers ?? []) {
    try { const owner = (JSON.parse((await store.kvGet(CONNECTION_PREFIX + id)) ?? '{}') as ServiceConnection).ownerId; if (owner) owners.add(owner); }
    catch { /* gone */ }
  }
  return [...owners];
}
