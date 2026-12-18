import type { Store } from '../store/db.js';
import { PermissionRequests, type PermissionRequest } from './permission-requests.js';
import { AuthorizationRequests, type AuthorizationRequest } from './authorization-requests.js';
import { VaultItems, type CredentialAccessRequest } from '../autonomy/vault-items.js';
import { CONNECTION_PREFIX, OPEN_CONNECTION } from '../integrations/connection-requests.js';
import type { ServiceConnection } from '../integrations/service-connections.js';
import { taskRepositoryAccessRequests, type RepositoryAccessRequest } from '../integrations/repository-access.js';
import type { RequestRecord } from '../domain/task-asks.js';
import type { RequestKind } from '../domain/decision-kinds.js';
import { ELICITATION_PREFIX, type McpElicitation } from './mcp-elicitations.js';
import { personalAskText } from '../domain/personal-items.js';
import { personalSpendAsk } from './personal-owner.js';
import { fillReportOf } from '../domain/fill-reports.js';
import { avatarDecision } from './avatar-decisions.js';
import { relayRequests, type RelayRequest } from './relays.js';
import { changedFieldsWords, environmentDiffMarkdown, taskEnvironmentChanges, type EnvironmentChange } from './environment-changes.js';
import { RELAY_TURN_ON_HOW, relayOnlineTitle } from '../domain/browsing-relay.js';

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
export type DecideRequest = (raw: RawRequest) => Promise<Pick<RequestRecord, 'mayDecide' | 'waitingOn' | 'dismissRoute' | 'actions'>>;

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
  authorizationTitle?: (request: AuthorizationRequest) => Promise<string>): Promise<RequestRecord[]> {
  const records: RequestRecord[] = [];
  const actor = (by?: string) => !by ? undefined : by.includes(':') ? by : `user:${by}`;
  const decided = (resolution?: { action: string; by: string; at: number }) => resolution
    ? { decidedBy: actor(resolution.by), decidedAt: resolution.at, ...(resolution.action === 'deny' ? { declined: true } : {}) } : {};
  const read = async <T>(load: () => Promise<T[]>): Promise<T[]> => load().catch(() => []);
  const push = async (record: RequestRecord, raw: RawRequest) => {
    // An Authorizer called in to decide it: its chip on the item (avatar-decisions.ts, task #1205).
    const avatar = record.state === 'closed' ? undefined : await avatarDecision(store, { taskId, requestId: record.id },
      { open: record.state === 'open', ...(record.decidedBy ? { by: record.decidedBy } : {}), ...(record.declined ? { declined: true } : {}) }).catch(() => undefined);
    const shown = avatar ? { ...record, avatarDecision: avatar } : record;
    // Decided, a payment may still offer its decider something: a settled one's Not charged (wiki features/payments § Payments that didn't go through).
    const after = record.state === 'done' && raw.kind === 'spend' && decide
      ? ((await decide(raw).catch(() => ({}))) as Pick<RequestRecord, 'afterActions'>).afterActions : undefined;
    records.push(record.state === 'open' && decide ? { ...shown, ...(await decide(raw).catch(() => ({}))) }
      : after?.length ? { ...shown, afterActions: after } : shown);
  };

  for (const request of await read(() => new PermissionRequests(store, organizationId).requests({ taskId }))) {
    await push({ kind: 'permission', id: request.id, title: `Allow ${capabilityWords(request.capabilities)}`, why: request.reason,
      state: request.status === 'pending' ? (request.dismissed ? 'closed' : 'open') : request.status === 'withdrawn' ? 'closed' : 'done',
      ...decided(request.resolution), createdAt: request.createdAt }, { kind: 'permission', request });
  }
  const vault = new VaultItems(store, undefined, undefined, organizationId);
  for (const request of await read(() => vault.requests({ taskId }))) {
    const what = request.name || request.domain || request.itemId || 'a vault item';
    // A person's item says whose it is: "Let Jane's task #42 use Abhimanyu's GitHub login?"
    const personal = request.ownerUserId && request.itemId ? await vault.decisionItem(request.itemId).catch(() => undefined) : undefined;
    const title = personal?.ownerUserId ? await personalRequestTitle(store, taskId, request.mode, personal.ownerUserId, personal.label, personal.type)
      : `${request.mode === 'reveal' ? 'Reveal' : 'Use'} ${what}`;
    await push({ kind: 'credential', id: request.id, title,
      ...(request.why ? { why: request.why } : {}),
      state: request.status === 'pending' ? (request.dismissed ? 'closed' : 'open') : request.status === 'withdrawn' ? 'closed' : 'done',
      ...decided(request.resolution), createdAt: Number((request as { createdAt?: number }).createdAt ?? 0) }, { kind: 'credential', request });
  }
  for (const request of await read(() => new AuthorizationRequests(store, organizationId).requests({ taskId }))) {
    if (request.target.kind !== 'task') continue;
    const fallback = `Authorize this task as ${request.authorization.level}`;
    const title = (await authorizationTitle?.(request).catch(() => undefined)) ?? fallback;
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
  for (const { value } of await read(() => store.kvEntries(CONNECTION_PREFIX))) {
    let c: ServiceConnection;
    try { c = JSON.parse(value); } catch { continue; }
    if (c.taskId !== taskId || c.organizationId !== organizationId) continue;
    const kind = connectionKind(c);
    const open = OPEN_CONNECTION.includes(c.status);
    // A request for a person's own account says whose: "Let Jane's task #42 use Abhimanyu's Gmail account?"
    const offered = kind === 'connection' && c.offers?.length ? (await offeredOwners(store, c))[0] : undefined;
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
    const open = r.status === 'open';
    const question = r.request.message.replace(/\s+/g, ' ').trim();
    // A person's browser asks in its own words ("Click “Send” on … in your browser?", wiki features/browser-extension);
    // what follows the question (what the action does, a sensitive site's warning) is its why.
    const browser = r.source.kind === 'browser' ? question.replace(/\*\*/g, '') : undefined;
    const then = browser ? /^[^?]*\?\s+(\S[\s\S]*)$/.exec(browser)?.[1] : undefined;
    await push({ kind: 'elicitation', id: r.id, title: browser ?? `${r.source.label}: ${question}`,
      ...(r.request.mode === 'url' ? { why: `Opens ${hostOf(r.request.url)}` } : then ? { why: then } : {}),
      state: open ? (r.dismissed ? 'closed' : 'open') : r.status === 'expired' ? 'closed' : 'done',
      ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}), ...(r.decidedAt ? { decidedAt: r.decidedAt } : {}),
      ...(r.status === 'declined' || r.status === 'cancelled' ? { declined: true } : {}), createdAt: r.createdAt }, { kind: 'elicitation', request: r });
  }
  for (const request of await read(() => store.taskSpendRequests(taskId))) {
    // A payment its agent reported the merchant never charged asks whoever decides payments on the card to release it
    // (wiki features/payments § Payments that didn't go through): open until they answer or put it aside.
    const report = request.status === 'settled' ? await fillReportOf(store, request.id) : undefined;
    const asked = SPEND_ASKING.has(request.status) || !!report;
    // A spend within its policy asked nobody: only one a person decided was an ask.
    const person = request.resolvedBy && !String(request.resolvedBy).startsWith('system');
    if (!asked && !person) continue;
    const amount = money(request.amount, request.currency) + (request.merchant ? ` at ${request.merchant}` : '');
    // A person's card: whose it is, in the ask (wiki features/personal-items § Cards).
    const card = request.cardId ? await store.getCard(request.cardId).catch(() => undefined) : undefined;
    // A card it may not use yet asks for the card too (wiki features/payments § Asking for a card).
    const cardAsk = card && asked && request.status !== 'needs_funding' && !!(await store.kvGet(`spend-card-ask:${request.id}`).catch(() => undefined));
    const title = report ? `Never charged: release ${amount}${card ? ` with “${card.label}”` : ''}?`
      : cardAsk && card.scope !== 'user' ? `Let it use “${card.label}” to pay ${amount}`
      : card?.scope === 'user' && request.status !== 'needs_funding' ? await personalSpendAsk(store, { ...request, taskId }, card)
      : request.status === 'needs_funding' ? `Fund the card for ${amount}` : `Approve ${amount}`;
    // Whoever decides reads the card owner's note beside the agent's reason; a payment that
    // the merchant never charged says so (reversed: released, wiki features/payments § Payments that didn't go through).
    const why = [report ? `The agent reports: “${report.reason}”. It still counts until it is released; check the statement first.` : '',
      card?.note ? `Card note: “${card.note}”` : '', request.status === 'reversed' ? String(request.reason ?? '') : '', request.why ?? '']
      .filter(Boolean).join(' — ');
    await push({ kind: 'spend', id: request.id, title,
      ...(why ? { why } : {}),
      state: asked ? 'open' : ['expired', 'canceled', 'reversed'].includes(request.status) ? 'closed' : 'done',
      ...(!asked && person ? { decidedBy: actor(request.resolvedBy), decidedAt: request.updatedAt } : {}),
      ...(request.status === 'denied' ? { declined: true } : {}), createdAt: request.createdAt }, { kind: 'spend', request });
  }
  // Browsing through another person's computer (wiki features/browsing-relay): its owner decides.
  for (const request of await read(() => relayRequests(store, { taskId }))) {
    if (request.organizationId !== organizationId) continue;
    // Turning it on (the relay is allowed but offline): the owner's step on their computer, its how in the body.
    const online = request.want === 'online';
    const ownerName = online ? (await store.userDisplayName(request.owner)) ?? undefined : undefined;
    const title = online ? relayOnlineTitle({ ...(ownerName ? { name: ownerName } : {}), yours: request.owner === request.requester })
      : await personalRequestTitle(store, taskId, 'use', request.owner, 'computer to browse');
    const why = online ? [request.why, RELAY_TURN_ON_HOW].filter(Boolean).join('\n\n') : request.why;
    await push({ kind: 'relay', id: request.id, title, ...(why ? { why } : {}),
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

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

/** Spend requests a person still has to approve or fund. */
const SPEND_ASKING = new Set(['pending_approval', 'needs_funding']);

function money(amount: number, currency: string): string {
  try { return new Intl.NumberFormat('en', { style: 'currency', currency }).format(amount / 100); } catch { return `${amount / 100} ${currency}`; }
}

/** What a permission request asks for, in a few words. */
function capabilityWords(capabilities: readonly string[]): string {
  const shown = capabilities.slice(0, 2).join(', ');
  return capabilities.length > 2 ? `${shown} and ${capabilities.length - 2} more` : shown || 'a permission';
}

/** "Let Jane's task #42 use Abhimanyu's GitHub login?" (wiki features/personal-items). */
export async function personalRequestTitle(store: Pick<Store, 'taskPersonUserId' | 'userDisplayName' | 'getTask'>, taskId: string,
  mode: 'use' | 'reveal', owner: string, label: string, type?: string): Promise<string> {
  const person = await store.taskPersonUserId(taskId);
  const task = await store.getTask(taskId);
  return personalAskText({ requester: person ? (await store.userDisplayName(person)) ?? undefined : undefined, taskNum: task?.num ?? undefined,
    owner: (await store.userDisplayName(owner)) ?? 'a member', label, what: type === 'login' || type === 'account' ? type : undefined, mode, ownTask: person === owner });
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
