/**
 * An MCP server's questions to people (`elicitation/create`), as approval
 * cards in the task that made the call (wiki features/mcp-elicitation).
 *
 * The person whose connection it is decides — never an agent: the answer
 * route takes only a person's live session, and the request is never handed
 * to the agent's harness. The tool call waits for the answer for a while
 * (`ELICITATION_WAIT_MS`); if nobody has answered by then the call returns
 * "not done yet" to the agent, the card stays, and the agent is told when the
 * person answers. A form answer given after the call stopped waiting is kept
 * (in the vault: it may hold secrets) for exactly that call: when the agent
 * repeats it and the server asks the same question again, the answer is sent
 * without asking again (`elicitationFingerprint`), once.
 *
 * Records live in kv under `mcp-elicitation:<taskId>:<id>` (no values);
 * answers in the vault as `mcp-elicitation:<id>` until used or stale. Every
 * answer is audit-logged with the names of the fields, never their values.
 */
import crypto from 'node:crypto';
import type { Store } from '../store/db.js';
import type { CredentialBroker } from '../autonomy/broker.js';
import { organizationScope } from '../autonomy/vault-keys.js';
import { allows, type Capability } from './capabilities.js';
import {
  checkElicitation, elicitationContent, elicitationFields, elicitationFingerprint, elicitationFormSource, secretProperty,
  ElicitationRefused, type ElicitAction, type ElicitAnswer, type ElicitContent, type Elicitation,
} from '../mcp/elicitation.js';

export const ELICITATION_PREFIX = 'mcp-elicitation:';
/** How long a tool call waits for the person before telling the agent "not done yet". */
export const ELICITATION_WAIT_MS = 120_000;
/** How long an answer given after its call stopped waiting stays usable by a repeat of that call. */
const ANSWER_KEPT_MS = 24 * 3600_000;
/** An open card nobody answered in this long asks nobody any more. */
const OPEN_FOR_MS = 7 * 24 * 3600_000;
/** At most this many open cards per task: a server (or a loop) cannot flood a person. */
const OPEN_PER_TASK = 10;

const recordKey = (taskId: string, id: string) => `${ELICITATION_PREFIX}${taskId}:${id}`;
const answerHandle = (id: string) => `${ELICITATION_PREFIX}${id}`;

/** Where the question comes from: the connection, as the person knows it. */
export interface ElicitationSource {
  /** `account`: a Connected app (gateway); `tools`: a Tools connection running in the task's computer. */
  kind: 'account' | 'tools';
  connectionId: string;
  label: string;
  /** The server's host (or command, for a local process). */
  server: string;
}
/** Who may answer: the person whose account it is, or whoever holds `capability` where the connection is kept. */
export type ElicitationDeciders = { userId: string } | { capability: Capability; projectId?: string };

export interface McpElicitation {
  id: string;
  organizationId: string;
  projectId: string;
  taskId: string;
  role: string;
  source: ElicitationSource;
  deciders: ElicitationDeciders;
  tool?: string;
  request: Elicitation;
  fingerprint: string;
  status: 'open' | 'accepted' | 'declined' | 'cancelled' | 'expired';
  /** The call stopped waiting: the agent is told when the person answers. */
  waiting?: boolean;
  /** The answer was sent to the server (by the waiting call, or a repeat of it). */
  used?: boolean;
  /** URL mode: the server said the person finished on its page. */
  completed?: boolean;
  /** Ignored: it notifies nobody any more, and stays answerable (the call keeps waiting). */
  dismissed?: { by: string; at: number };
  decidedBy?: string;
  decidedAt?: number;
  createdAt: number;
}

/** What people (and the agent's own task) read of a card: never an answer's values. */
export interface McpElicitationView {
  id: string; taskId: string; status: McpElicitation['status']; createdAt: number;
  source: ElicitationSource; tool?: string; mode: 'form' | 'url'; message: string;
  /** Form mode: the message-form source the console draws. */
  form?: string;
  /** URL mode: where the person is sent, and that page's host. */
  url?: string; host?: string;
  waiting?: boolean; completed?: boolean; dismissed?: boolean; decidedBy?: string; decidedAt?: number;
  /** For the reader: whether they may answer, else whom it waits on. */
  mayDecide?: boolean; waitingOn?: string;
}

export interface ElicitationDeps {
  store: Store;
  broker: CredentialBroker;
  /** Whom a card asks (For me, notifications) and whether one person may answer it. */
  authorization?: { capabilities(principalId: string, projectId?: string, organizationId?: string): Promise<Capability[]> };
  /** Record a task event (and fan it out to open consoles). */
  emit?(event: { taskId: string; type: string; ts: number; payload: Record<string, unknown> }): Promise<unknown>;
  /** Tell a task's agent something (wakes it): an answer that came after its call stopped waiting. */
  tell?(taskId: string, role: string, text: string): Promise<unknown>;
  pollMs?: number;
  /** How long a call waits for the person (default ELICITATION_WAIT_MS). */
  waitMs?: number;
}

export interface AskInput {
  organizationId: string; projectId: string; taskId: string; role: string;
  source: ElicitationSource; deciders: ElicitationDeciders;
  /** The tool call it belongs to: its name and exact arguments. */
  tool?: string; args?: unknown;
  /** `elicitation/create` params as the server sent them. */
  params: unknown;
  waitMs?: number; signal?: AbortSignal;
}
/** The server's answer, or "not done yet" for the agent (`text`, which names the card and whom it waits on). */
export type AskOutcome = { answer: ElicitAnswer } | { waiting: { id: string; text: string } };

const actionOf = (status: McpElicitation['status']): ElicitAction => status === 'accepted' ? 'accept' : status === 'declined' ? 'decline' : 'cancel';
const quoted = (text: string) => `“${text.length > 300 ? `${text.slice(0, 299)}…` : text}”`;
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

export class McpElicitations {
  constructor(private deps: ElicitationDeps) {}

  /**
   * A server's `elicitation/create`, during a tool call of a task: answered
   * from a kept answer to exactly this call, else asked on a card (one per
   * question: a repeat finds the open one), waited for, and either answered or
   * left "not done yet" for the agent.
   */
  async ask(input: AskInput): Promise<AskOutcome> {
    let request: Elicitation;
    try { request = checkElicitation(input.params); }
    // A request tavya cannot show is declined for the person, who never saw it.
    catch (error) { if (error instanceof ElicitationRefused) return { answer: { action: 'decline' } }; throw error; }
    const fingerprint = elicitationFingerprint({ taskId: input.taskId, connectionId: input.source.connectionId, tool: input.tool, args: input.args, request });
    const records = await this.records(input.taskId);
    // A form answer given after its call stopped waiting: sent once, to a repeat of that call.
    if (request.mode === 'form' && input.tool) {
      const kept = records.find((r) => r.fingerprint === fingerprint && r.status !== 'open' && r.status !== 'expired' && !r.used
        && (r.decidedAt ?? 0) > Date.now() - ANSWER_KEPT_MS);
      if (kept) { const answer = await this.use(kept); if (answer) return { answer }; }
    }
    let record = records.find((r) => r.fingerprint === fingerprint && r.status === 'open');
    // A repeat of a call that stopped waiting waits again: its answer goes to this call, not to a message.
    if (record?.waiting) record = (await this.update(record, (r) => r.status === 'open' ? { ...r, waiting: false } : undefined)) ?? record;
    if (!record) {
      if (records.filter((r) => r.status === 'open').length >= OPEN_PER_TASK) return { answer: { action: 'cancel' } };
      record = { id: `el_${crypto.randomBytes(9).toString('hex')}`, organizationId: input.organizationId, projectId: input.projectId,
        taskId: input.taskId, role: input.role, source: input.source, deciders: input.deciders, ...(input.tool ? { tool: input.tool } : {}),
        request, fingerprint, status: 'open', createdAt: Date.now() };
      await this.deps.store.kvSet(recordKey(record.taskId, record.id), JSON.stringify(record));
      const recipients = await this.recipients(record).catch(() => [] as string[]);
      await this.deps.emit?.({ taskId: record.taskId, type: 'mcp.elicitation-requested', ts: Date.now(), payload: {
        requestId: record.id, recipients, urgency: 'high', mode: request.mode, connectionId: input.source.connectionId,
        ask: `${input.source.label} asks: ${request.message.slice(0, 200)}` } });
    }
    return this.wait(record, input.waitMs ?? this.deps.waitMs ?? ELICITATION_WAIT_MS, input.signal);
  }

  /**
   * Wait for the card's answer; at the end, either use it or mark the call as
   * no longer waiting (atomically). `signal`: the call is over (the server gave
   * up on its question, or the agent hung up) — an answer is then never sent
   * to it, but kept for the repeat of the call.
   */
  private async wait(record: McpElicitation, waitMs: number, signal?: AbortSignal): Promise<AskOutcome> {
    const until = Date.now() + waitMs;
    const poll = this.deps.pollMs ?? 500;
    for (;;) {
      const current = await this.get(record.taskId, record.id);
      if (!current || current.status === 'expired') return { answer: { action: 'cancel' } };
      if (current.status !== 'open' && !signal?.aborted) {
        const answer = await this.use(current);
        // Another call already sent it (two identical calls at once): this one is not answered.
        return { answer: answer ?? { action: 'cancel' } };
      }
      if (current.status !== 'open') {
        // Answered just as its call ended: the agent repeats the call, which gets the answer.
        if (current.used) return { answer: { action: 'cancel' } };
        return { waiting: { id: current.id, text: await this.answeredText(current, actionOf(current.status), current.decidedBy?.replace(/^user:/, '') ?? '') } };
      }
      if (Date.now() >= until || signal?.aborted) {
        const marked = await this.update(current, (r) => r.status === 'open' ? { ...r, waiting: true } : undefined);
        if (!marked) continue; // answered meanwhile
        return { waiting: { id: current.id, text: await this.waitingText(current) } };
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(poll, Math.max(0, until - Date.now())));
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
  }

  /** Claim an answered card's answer for the server: once, then its values are deleted. */
  private async use(record: McpElicitation): Promise<ElicitAnswer | undefined> {
    const claimed = await this.update(record, (r) => r.used || r.status === 'open' || r.status === 'expired' ? undefined : { ...r, used: true });
    if (!claimed) return undefined;
    const action = actionOf(claimed.status);
    if (action !== 'accept' || claimed.request.mode === 'url') { await this.forget(claimed.id); return { action }; }
    const handle = answerHandle(claimed.id);
    const raw = await this.deps.broker.hasHandle(handle) ? await this.deps.broker.resolve(handle, { caps: [`use-credential:${handle}`] }) : '{}';
    await this.forget(claimed.id);
    return { action, content: JSON.parse(raw) as ElicitContent };
  }

  private async forget(id: string) { await this.deps.broker.deleteHandle(answerHandle(id)).catch(() => {}); }

  /** Compare-and-set one record: `change` returns the next record, or undefined to leave it. */
  private async update(record: McpElicitation, change: (r: McpElicitation) => McpElicitation | undefined): Promise<McpElicitation | undefined> {
    const key = recordKey(record.taskId, record.id);
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await this.deps.store.kvGet(key);
      if (!raw) return undefined;
      const next = change(JSON.parse(raw));
      if (!next) return undefined;
      if (await this.deps.store.kvCompareAndSet(key, raw, JSON.stringify(next))) return next;
    }
    throw new Error('This request changed while it was being answered; try again');
  }

  async get(taskId: string, id: string): Promise<McpElicitation | undefined> {
    const raw = await this.deps.store.kvGet(recordKey(taskId, id));
    return raw ? this.expire(JSON.parse(raw)) : undefined;
  }

  /** A task's cards, oldest first; stale ones are expired and stale answers forgotten as they are read. */
  async records(taskId: string): Promise<McpElicitation[]> {
    const rows = await this.deps.store.kvEntries(`${ELICITATION_PREFIX}${taskId}:`);
    const records: McpElicitation[] = [];
    for (const row of rows) {
      try { records.push(await this.expire(JSON.parse(row.value))); } catch { /* unreadable: skipped */ }
    }
    return records.sort((a, b) => a.createdAt - b.createdAt);
  }

  private async expire(record: McpElicitation): Promise<McpElicitation> {
    if (record.status === 'open' && record.createdAt < Date.now() - OPEN_FOR_MS) {
      const next = await this.update(record, (r) => r.status === 'open' ? { ...r, status: 'expired' } : undefined);
      if (next) await this.resolved(next, 'expired');
      return next ?? record;
    }
    if (record.status === 'accepted' && !record.used && (record.decidedAt ?? 0) < Date.now() - ANSWER_KEPT_MS) await this.forget(record.id);
    return record;
  }

  /**
   * The card as `reader` sees it: never an answer's values. `reader` is the
   * person reading from their own live session; `null` is any other reader (an
   * agent, also one acting for a decider), who may never answer it (SPEC §8);
   * undefined leaves `mayDecide` out.
   */
  async view(record: McpElicitation, readerUserId?: string | null): Promise<McpElicitationView> {
    const open = record.status === 'open';
    const may = !open || readerUserId === undefined ? undefined : readerUserId === null ? false : await this.mayDecide(readerUserId, record);
    return {
      id: record.id, taskId: record.taskId, status: record.status, createdAt: record.createdAt, source: record.source,
      ...(record.tool ? { tool: record.tool } : {}), mode: record.request.mode, message: record.request.message,
      ...(record.request.mode === 'form' ? { form: elicitationFormSource(record.request.requestedSchema,
        `/api/tasks/${encodeURIComponent(record.taskId)}/elicitations/${encodeURIComponent(record.id)}`) }
        : { url: record.request.url, host: hostOf(record.request.url) }),
      ...(record.waiting ? { waiting: true } : {}), ...(record.completed ? { completed: true } : {}), ...(record.dismissed ? { dismissed: true } : {}),
      ...(record.decidedBy ? { decidedBy: record.decidedBy } : {}), ...(record.decidedAt ? { decidedAt: record.decidedAt } : {}),
      ...(may !== undefined ? { mayDecide: may } : {}), ...(open && may === false ? { waitingOn: await this.decidersText(record) } : {}),
    };
  }

  /** Whether this person may answer: the account's owner, or a holder of the connection's settings authority. */
  async mayDecide(userId: string, record: McpElicitation): Promise<boolean> {
    if ('userId' in record.deciders) return record.deciders.userId === userId;
    if (!this.deps.authorization) return false;
    const held = await this.deps.authorization.capabilities(`user:${userId}`, record.deciders.projectId, record.organizationId);
    return allows(held, record.deciders.capability);
  }

  /** The people a card asks (For me, notifications). */
  async recipients(record: McpElicitation): Promise<string[]> {
    if ('userId' in record.deciders) return [record.deciders.userId];
    const members = (await this.deps.store.listOrganizationMemberships(record.organizationId)).map((m) => m.userId);
    const out: string[] = [];
    for (const userId of members) if (await this.mayDecide(userId, record).catch(() => false)) out.push(userId);
    return out;
  }

  private async decidersText(record: McpElicitation): Promise<string> {
    if ('userId' in record.deciders) return (await this.deps.store.userDisplayName(record.deciders.userId)) ?? 'the account’s owner';
    const names = (await Promise.all((await this.recipients(record).catch(() => [] as string[])).slice(0, 3)
      .map((id) => this.deps.store.userDisplayName(id)))).filter(Boolean) as string[];
    return names.length ? names.join(' or ') : record.deciders.projectId ? 'a project maintainer' : 'an organization admin';
  }

  private async waitingText(record: McpElicitation): Promise<string> {
    const who = await this.decidersText(record);
    const what = record.request.mode === 'url'
      ? `asked ${who} to finish something on ${hostOf(record.request.url)} (${quoted(record.request.message)})`
      : `asked ${who} to confirm: ${quoted(record.request.message)}`;
    return `Not done yet: ${record.source.label} ${what}. It waits in this task's approval card ${record.id}. Do not repeat the call now, and never answer it yourself: `
      + `continue other work or end your turn with pause; you will be told when ${who} answers. Then make the same call again with the same arguments`
      + (record.request.mode === 'form' ? ': their answer is applied without asking them again.' : '.');
  }

  /**
   * A person's answer (POST /api/tasks/:id/elicitations/:elicitationId). Only
   * those who may decide; a form's values are checked against its schema and
   * kept in the vault until the server gets them. The agent is told if its
   * call already stopped waiting.
   */
  async answer(taskId: string, id: string, userId: string, action: ElicitAction, values?: Record<string, unknown>): Promise<McpElicitationView> {
    const record = await this.get(taskId, id);
    if (!record) throw Object.assign(new Error('Request not found'), { status: 404 });
    if (record.status !== 'open') throw Object.assign(new Error(record.status === 'expired' ? 'This request expired' : 'This request was already answered'), { status: 409 });
    if (!await this.mayDecide(userId, record))
      throw Object.assign(new Error(`Only ${await this.decidersText(record)} can answer ${record.source.label}'s request`), { status: 403 });
    if (!['accept', 'decline', 'cancel'].includes(action)) throw Object.assign(new Error('action must be accept, decline or cancel'), { status: 400 });
    let content: ElicitContent | undefined;
    if (action === 'accept' && record.request.mode === 'form') {
      try { content = elicitationContent(record.request.requestedSchema, values ?? {}); }
      catch (error) { if (error instanceof ElicitationRefused) throw Object.assign(new Error(error.message), { status: 400 }); throw error; }
      await this.deps.broker.registerHandle(answerHandle(record.id), JSON.stringify(content), organizationScope(record.organizationId));
    }
    const status = action === 'accept' ? 'accepted' as const : action === 'decline' ? 'declined' as const : 'cancelled' as const;
    const next = await this.update(record, (r) => r.status === 'open' ? { ...r, status, decidedBy: `user:${userId}`, decidedAt: Date.now() } : undefined);
    if (!next) { await this.forget(record.id); throw Object.assign(new Error('This request was already answered'), { status: 409 }); }
    const schema = record.request.mode === 'form' ? record.request.requestedSchema : undefined;
    await this.deps.store.appendAudit({ principalId: `user:${userId}`, action: `mcp.elicitation.${action}`, scopeKey: record.organizationId,
      detail: { taskId, elicitationId: id, connectionId: record.source.connectionId, server: record.source.server, ...(record.tool ? { tool: record.tool } : {}),
        mode: record.request.mode, ...(content ? { fields: Object.keys(content),
          secretFields: Object.entries(schema!.properties).filter(([name, prop]) => secretProperty(name, prop)).map(([name]) => name) } : {}) } });
    await this.resolved(next, action);
    if (next.waiting) await this.deps.tell?.(taskId, next.role, await this.answeredText(next, action, userId)).catch(() => undefined);
    return this.view(next, userId);
  }

  private async answeredText(record: McpElicitation, action: ElicitAction, userId: string): Promise<string> {
    const who = (await this.deps.store.userDisplayName(userId)) ?? 'The person';
    const call = record.tool ? `${record.tool} on ${record.source.label}` : `the ${record.source.label} call`;
    const asked = quoted(record.request.message);
    if (action === 'accept') return record.request.mode === 'url'
      ? `${who} opened ${hostOf((record.request as { url: string }).url)} for ${record.source.label} (${asked}). Once they have finished there, make ${call} again with the same arguments.`
      : `${who} accepted ${record.source.label}'s request (${asked}). Make ${call} again now with exactly the same arguments: their answer is applied without asking again.`;
    return `${who} ${action === 'decline' ? 'declined' : 'dismissed'} ${record.source.label}'s request (${asked}), so ${call} was not done. Do not repeat it unless they ask you to; continue without it or tell them what it needed.`;
  }

  private async resolved(record: McpElicitation, action: string) {
    await this.deps.emit?.({ taskId: record.taskId, type: 'mcp.elicitation-resolved', ts: Date.now(), payload: { requestId: record.id, action } });
  }

  /** Ignore: stop notifying anyone; the card stays answerable, and the call keeps waiting. */
  async dismiss(taskId: string, id: string, userId: string): Promise<McpElicitationView> {
    const record = await this.get(taskId, id);
    if (!record) throw Object.assign(new Error('Request not found'), { status: 404 });
    if (record.status !== 'open') throw Object.assign(new Error('This request was already answered'), { status: 409 });
    if (!await this.mayDecide(userId, record))
      throw Object.assign(new Error(`Only ${await this.decidersText(record)} can ignore ${record.source.label}'s request`), { status: 403 });
    const next = await this.update(record, (r) => r.status === 'open' && !r.dismissed ? { ...r, dismissed: { by: `user:${userId}`, at: Date.now() } } : undefined);
    if (next) await this.deps.emit?.({ taskId, type: 'mcp.elicitation-dismissed', ts: Date.now(), payload: { requestId: id } });
    return this.view(next ?? record, userId);
  }

  /** URL mode: the server's `notifications/elicitation/complete`. */
  async completed(taskId: string, connectionId: string, elicitationId: string): Promise<void> {
    for (const record of await this.records(taskId)) {
      if (record.request.mode !== 'url' || record.request.elicitationId !== elicitationId || record.source.connectionId !== connectionId) continue;
      await this.update(record, (r) => r.completed ? undefined : { ...r, completed: true });
    }
  }

  /** A task that ended asks nobody: its open cards expire. */
  async settle(taskId: string): Promise<void> {
    for (const record of await this.records(taskId)) {
      if (record.status !== 'open') continue;
      const next = await this.update(record, (r) => r.status === 'open' ? { ...r, status: 'expired' } : undefined);
      if (next) await this.resolved(next, 'expired');
    }
  }
}

/** Open cards of a task, without a service (settled-requests counts them). */
export async function openElicitations(store: Pick<Store, 'kvEntries'>, taskId: string): Promise<number> {
  let open = 0;
  for (const row of await store.kvEntries(`${ELICITATION_PREFIX}${taskId}:`)) {
    try { const r = JSON.parse(row.value) as McpElicitation; if (r.status === 'open' && !r.dismissed && r.createdAt > Date.now() - OPEN_FOR_MS) open++; } catch { /* skipped */ }
  }
  return open;
}

export { elicitationFields };
