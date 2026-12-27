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
  automaticAnswer, checkElicitation, elicitationContent, elicitationFields, elicitationFingerprint, elicitationFormSource, personOnly, secretProperty,
  ElicitationRefused, type ElicitAction, type ElicitAnswer, type ElicitContent, type Elicitation, type PersonOnlyReason,
} from '../mcp/elicitation.js';
import { elicitationPolicy, setElicitationPolicy, type ElicitationPolicy } from './elicitation-policy.js';
import { avatarDecision, recordAvatarDecision, type AvatarDecision } from './avatar-decisions.js';
import { decisionMaker, makerWords } from './decision-maker.js';
import { elicitationDecidersText, judgeElicitation, PERSON_ONLY_TEXT, type ElicitationAnswerer, type ElicitationAudience,
  type Verb } from './authz/rules/requests.js';
import type { Decision } from './authz/decision.js';

export { PERSON_ONLY_TEXT };

export const ELICITATION_PREFIX = 'mcp-elicitation:';
/** How long a tool call waits for the person before telling the agent "not done yet". */
export const ELICITATION_WAIT_MS = 120_000;
/** How long an answer given after its call stopped waiting stays usable by a repeat of that call. */
const ANSWER_KEPT_MS = 24 * 3600_000;
/** An open card nobody answered in this long asks nobody any more. */
const OPEN_FOR_MS = 7 * 24 * 3600_000;
/** How long an MCP question stays open unanswered before it expires. */
export const ELICITATION_OPEN_FOR_MS = OPEN_FOR_MS;
/** At most this many open cards per task: a server (or a loop) cannot flood a person. */
const OPEN_PER_TASK = 10;

const recordKey = (taskId: string, id: string) => `${ELICITATION_PREFIX}${taskId}:${id}`;
const answerHandle = (id: string) => `${ELICITATION_PREFIX}${id}`;

/** Where the question comes from: the connection, as the person knows it. */
export interface ElicitationSource {
  /** `account`: a Connected app (gateway); `tools`: a Tools connection running in the task's computer;
   * `browser`: a person's own browser, asking them before an agent uses a site or acts there (wiki features/browser-extension);
   * `autonomy`: the person's Autonomy itself (the burst brake's one card per spike, wiki features/autonomy § Burst brake): theirs alone. */
  kind: 'account' | 'tools' | 'browser' | 'autonomy';
  connectionId: string;
  label: string;
  /** The server's host (or command, for a local process). */
  server: string;
  /** The app account whose answer policy applies (an app connection's own
   * account, also for a task's grant of it); absent: always the person. */
  accountId?: string;
}
/** Who may answer: the person whose account it is, or whoever holds `capability` where the connection is kept. */
export type ElicitationDeciders = { userId: string } | { capability: Capability; projectId?: string };

/** Who answers this time: one of the people it asks; the Authorizer it was routed
 * to (`avatar:<id>` agents only); or the account's policy (`auto`), when an
 * agent other than the asking task's asks for it (`requestedBy`). */
export type ElicitationDecider = { userId: string }
  /** `taskId`: the task it decides in; `reason`: its one sentence (avatar-decisions.ts). */
  | { avatarId: string; taskId?: string; reason?: unknown }
  | { auto: true; requestedBy?: string };

/** The principal recorded for an automatic answer. */
export const AUTO_DECIDER = 'system:auto-approve';

export class ElicitationError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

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
  /** The account's answer policy when it was asked. A person's browser
   * routes each card itself, and its card keeps this one (`AskInput.policy`). */
  policy?: ElicitationPolicy;
  /** Only the person may answer it, whatever the policy (`personOnly`). */
  personOnly?: { reason: PersonOnlyReason; fields?: string[] };
  /** Routed to the project's Authorizer (its task id), which may answer it; people may too. */
  route?: { avatar: string };
  /** The call stopped waiting: the agent is told when the person answers. */
  waiting?: boolean;
  /** The answer was sent to the server (by the waiting call, or a repeat of it). */
  used?: boolean;
  /** URL mode: the server said the person finished on its page. */
  completed?: boolean;
  /** Ignored: it notifies nobody any more, and stays answerable (the call keeps waiting). */
  dismissed?: { by: string; at: number };
  /** Taken back by its task (withdraw_ask): closed as `expired`, so a call still waiting on it gets "cancel". */
  withdrawn?: { by: string; at: number; reason: string };
  decidedBy?: string;
  decidedAt?: number;
  createdAt: number;
  /** A card decide() asked (wiki features/autonomy § Cards): its row, place and kind, the person's "Always ▾" shortcuts, and that no Authorizer was there to ask. */
  autonomy?: AutonomyCard;
}

/** What the one ask card (web/app.js askCard) shows beyond its message. */
export interface AutonomyCard {
  row: string; kind?: string; place?: { kind: string; key: string; label?: string }; what: string; where?: string; amount?: string; why?: string; note?: string;
  shortcuts: Array<{ kind: 'here' | 'kind' | 'preset'; label: string; preview?: string; needsAuthorizer?: true }>;
  noAuthorizer?: boolean;
}

/** What people (and the agent's own task) read of a card: never an answer's values. */
export interface McpElicitationView {
  id: string; taskId: string; status: McpElicitation['status']; createdAt: number;
  source: ElicitationSource; tool?: string; mode: 'form' | 'url'; message: string;
  /** The Authorizer called in to decide it, as its card shows (avatar-decisions.ts). */
  avatarDecision?: AvatarDecision;
  /** Form mode: the message-form source the console draws. */
  form?: string;
  /** decide()'s card model (row, place, Always ▾ for its own person). */
  autonomy?: AutonomyCard;
  /** URL mode: where the person is sent, and that page's host. */
  url?: string; host?: string;
  waiting?: boolean; completed?: boolean; dismissed?: boolean; decidedBy?: string; decidedAt?: number;
  /** How it was answered: by a person, the Authorizer, or the account's policy. */
  decidedAs?: 'person' | 'avatar' | 'auto';
  /** The account's answer policy now (app accounts only). */
  policy?: ElicitationPolicy;
  /** Why only the person may answer, whatever the policy. */
  personOnly?: PersonOnlyReason;
  /** The Authorizer it was routed to (its task id). */
  avatar?: string;
  /** For the reader: whether they may answer, else whom it waits on. */
  mayDecide?: boolean; waitingOn?: string;
  /** For the reader: "Always allow from <app>" may be offered (nobody chose a policy yet, and it can be answered automatically). */
  mayAlwaysAllow?: boolean;
}

/** An agent reading or answering a card: the Authorizer it acts as (`avatar:<id>` tokens), and its own task. */
export interface ElicitationReader { avatarId?: string; taskId: string }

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
  /** A card was decided (after it is recorded): what the answer grants, for sources that keep it (a site allowed). */
  decided?(record: McpElicitation, action: ElicitAction, by: string): Promise<void>;
}

export interface AskInput {
  organizationId: string; projectId: string; taskId: string; role: string;
  source: ElicitationSource; deciders: ElicitationDeciders;
  /** The tool call it belongs to: its name and exact arguments. */
  tool?: string; args?: unknown;
  /** `elicitation/create` params as the server sent them. */
  params: unknown;
  waitMs?: number; signal?: AbortSignal;
  /** A source that routes its own cards (a person's browser, wiki
   * features/browser-extension § Who answers) names the card's policy: kept on
   * it, so a later change of the person's setting never re-routes it. */
  policy?: ElicitationPolicy;
  /** The account's policy lets the Authorizer decide: `judge` names the project's
   * Authorizer that may (or none), `call` calls it in for the card (false: it
   * could not be, and the people are asked). */
  avatar?: { judge(): Promise<string | undefined>; call(record: McpElicitation): Promise<boolean> };
  /** decide()'s card model, kept on the card. */
  autonomy?: AutonomyCard;
}
/** The server's answer (`by`: who gave it, when someone did), or "not done yet" for the agent (`text`, which names the card and whom it waits on). */
export type AskOutcome = { answer: ElicitAnswer; by?: string } | { waiting: { id: string; text: string } };

const actionOf = (status: McpElicitation['status']): ElicitAction => status === 'accepted' ? 'accept' : status === 'declined' ? 'decline' : 'cancel';
const quoted = (text: string) => `“${text.length > 300 ? `${text.slice(0, 299)}…` : text}”`;
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

export class McpElicitations {
  constructor(private deps: ElicitationDeps) {}

  /** The answer policy for a card: a person's browser's, as it was routed when asked (else the person);
   * else its app account's now; none without an account. */
  async policy(card: { source: ElicitationSource; policy?: ElicitationPolicy; autonomy?: AutonomyCard }): Promise<{ policy: ElicitationPolicy; set: boolean; by?: string } | undefined> {
    if (card.source.kind === 'browser') return { policy: card.policy === 'avatar' ? 'avatar' : 'ask', set: true };
    if (card.source.kind === 'autonomy') return { policy: 'ask', set: true };
    // Routed by decide() (a person's app account, wiki features/autonomy § Apps): as it was when asked, never re-routed.
    if (card.autonomy && card.policy) return { policy: card.policy, set: true };
    return card.source.accountId ? elicitationPolicy(this.deps.store, card.source.accountId) : undefined;
  }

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
      if (kept) { const answer = await this.use(kept); if (answer) return { answer, ...(kept.decidedBy ? { by: kept.decidedBy } : {}) }; }
    }
    // The account's answer policy (wiki features/mcp-elicitation § Answer policy); a question only the person may answer is theirs whatever it says.
    const policy = (await this.policy({ source: input.source, ...(input.policy ? { policy: input.policy } : {}), ...(input.autonomy ? { autonomy: input.autonomy } : {}) }))?.policy;
    const only = personOnly(request);
    let record = records.find((r) => r.fingerprint === fingerprint && r.status === 'open');
    // A repeat of a call that stopped waiting waits again: its answer goes to this call, not to a message.
    if (record?.waiting) record = (await this.update(record, (r) => r.status === 'open' ? { ...r, waiting: false } : undefined)) ?? record;
    if (!record) {
      if (records.filter((r) => r.status === 'open').length >= OPEN_PER_TASK) return { answer: { action: 'cancel' } };
      const avatar = policy === 'avatar' && !only ? await input.avatar?.judge().catch(() => undefined) : undefined;
      record = { id: `el_${crypto.randomBytes(9).toString('hex')}`, organizationId: input.organizationId, projectId: input.projectId,
        taskId: input.taskId, role: input.role, source: input.source, deciders: input.deciders, ...(input.tool ? { tool: input.tool } : {}),
        request, fingerprint, status: 'open', createdAt: Date.now(), ...(policy ? { policy } : {}), ...(only ? { personOnly: only } : {}),
        ...(avatar ? { route: { avatar } } : {}), ...(input.autonomy ? { autonomy: input.autonomy } : {}) };
      await this.deps.store.kvSet(recordKey(record.taskId, record.id), JSON.stringify(record));
      if (policy === 'auto' && automaticAnswer(request)) {
        // Approved automatically: nobody is asked, and the card shows it was.
        await this.decide(record, { auto: true }, 'accept');
      } else if (avatar && await input.avatar!.call(record).catch(() => false)) {
        // The Authorizer decides; people are not alerted (the account's owner chose so), but may still answer on the card.
        await this.deps.emit?.({ taskId: record.taskId, type: 'mcp.elicitation-requested', ts: Date.now(), payload: {
          requestId: record.id, recipients: [], avatar, mode: request.mode, connectionId: input.source.connectionId,
          ask: `${input.source.label} asks: ${request.message.slice(0, 200)}` } });
      } else {
        if (avatar) record = (await this.update(record, (r) => r.status === 'open' ? { ...r, route: undefined } : undefined)) ?? record;
        await this.askPeople(record);
      }
    } else if (policy === 'auto' && automaticAnswer(request)) {
      // Asked again after the account's policy became automatic: answered now.
      await this.decide(record, { auto: true }, 'accept').catch((error) => { if (!(error instanceof ElicitationError)) throw error; });
    }
    return this.wait(record, input.waitMs ?? this.deps.waitMs ?? ELICITATION_WAIT_MS, input.signal);
  }

  /** An open card the Authorizer it was routed to leaves to people (its "defer",
   * or a call that ended without an answer: KarmaxApi.settleAvatarCalls):
   * no longer routed, and its people told. Undefined once it is answered. */
  async leaveToPeople(taskId: string, id: string): Promise<McpElicitation | undefined> {
    const record = await this.get(taskId, id);
    const next = record && await this.update(record, (r) => r.status === 'open' ? { ...r, route: undefined } : undefined);
    if (next) await this.askPeople(next);
    return next;
  }

  /** Tell the people a card asks (For me, push). */
  private async askPeople(record: McpElicitation): Promise<void> {
    const recipients = await this.recipients(record).catch(() => [] as string[]);
    await this.deps.emit?.({ taskId: record.taskId, type: 'mcp.elicitation-requested', ts: Date.now(), payload: {
      requestId: record.id, recipients, urgency: 'high', mode: record.request.mode, connectionId: record.source.connectionId,
      ask: `${record.source.label} asks: ${record.request.message.slice(0, 200)}` } });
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
        return answer ? { answer, ...(current.decidedBy ? { by: current.decidedBy } : {}) } : { answer: { action: 'cancel' } };
      }
      if (current.status !== 'open') {
        // Answered just as its call ended: the agent repeats the call, which gets the answer.
        if (current.used) return { answer: { action: 'cancel' } };
        return { waiting: { id: current.id, text: await this.answeredText(current, actionOf(current.status), current.decidedBy ?? '') } };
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

  /** The card as `reader` sees it: never an answer's values. `reader`: a
   * person (their user id), or an agent (`{agent}`: the Authorizer it acts as, if
   * any, and its task), for whom `mayDecide` follows the agents' rule.
   * `judged`: the permission engine's answer for the reader (the gateway's
   * `decide-request` `elicitation`), so the card shows what its route does. */
  async view(record: McpElicitation, reader?: string | ElicitationReader, judged?: { mayDecide: boolean; waitingOn?: string }): Promise<McpElicitationView> {
    const open = record.status === 'open';
    const policy = await this.policy(record);
    const may = !open ? undefined : judged ? judged.mayDecide : reader ? await this.readerMay(record, reader) : undefined;
    const waitingOn = open && may === false ? judged ? judged.waitingOn : await this.decidersText(record) : undefined;
    const decidedAs = !record.decidedBy || record.status === 'expired' ? undefined
      : record.decidedBy === AUTO_DECIDER ? 'auto' as const : record.decidedBy.startsWith('avatar:') ? 'avatar' as const : 'person' as const;
    // The Authorizer called in for it (avatar-decisions.ts): deciding, what it decided, or that it left it to people.
    const decision = await avatarDecision(this.deps.store, { taskId: record.taskId, requestId: record.id },
      { open, ...(record.decidedBy ? { by: record.decidedBy } : {}), declined: record.status === 'declined' || record.status === 'cancelled' }).catch(() => undefined);
    return {
      ...(decision ? { avatarDecision: decision } : {}),
      id: record.id, taskId: record.taskId, status: record.status, createdAt: record.createdAt, source: record.source,
      ...(record.tool ? { tool: record.tool } : {}), mode: record.request.mode, message: record.request.message,
      ...(record.request.mode === 'form' ? { form: elicitationFormSource(record.request.requestedSchema,
        `/api/tasks/${encodeURIComponent(record.taskId)}/elicitations/${encodeURIComponent(record.id)}`) }
        : { url: record.request.url, host: hostOf(record.request.url) }),
      ...(record.waiting ? { waiting: true } : {}), ...(record.completed ? { completed: true } : {}), ...(record.dismissed ? { dismissed: true } : {}),
      ...(record.decidedBy ? { decidedBy: record.decidedBy } : {}), ...(record.decidedAt ? { decidedAt: record.decidedAt } : {}),
      ...(decidedAs ? { decidedAs } : {}), ...(policy ? { policy: policy.policy } : {}),
      // Always ▾ is the person's own: hidden on a card routed to their Authorizer, and from anyone else (an agent, an admin).
      ...(record.autonomy ? { autonomy: { ...record.autonomy, shortcuts: open && record.policy !== 'avatar' && typeof reader === 'string'
        && 'userId' in record.deciders && reader === record.deciders.userId ? record.autonomy.shortcuts : [] } } : {}),
      ...(record.personOnly ? { personOnly: record.personOnly.reason } : {}), ...(record.route ? { avatar: record.route.avatar } : {}),
      ...(may !== undefined ? { mayDecide: may } : {}), ...(waitingOn ? { waitingOn } : {}),
      ...(open && may && typeof reader === 'string' && policy && !policy.set && automaticAnswer(record.request) ? { mayAlwaysAllow: true } : {}),
    };
  }

  private async readerMay(record: McpElicitation, reader: string | ElicitationReader): Promise<boolean> {
    if (typeof reader === 'string') return this.mayDecide(reader, record);
    return !(await this.agentRefusal(record, reader));
  }

  /** Who would answer it, as the rule reads them: the people it asks (holders now, through the authorization service). */
  private audience(record: McpElicitation): ElicitationAudience {
    return { store: this.deps.store, people: () => this.people(record) };
  }

  /** The permission engine's rule (`decide-request` `elicitation`), judged from facts: what a person or an agent may do with this card. */
  private async judge(record: McpElicitation, verb: Verb, who: ElicitationAnswerer): Promise<Decision> {
    return judgeElicitation(this.audience(record), record, (await this.policy(record))?.policy ?? 'ask', verb, who);
  }

  /** A person, as the rule's answerer: what they hold where the connection is kept, now. */
  private person(userId: string, record: McpElicitation): ElicitationAnswerer {
    return { kind: 'person', userId, holds: async (capability, projectId) => !!this.deps.authorization
      && allows(await this.deps.authorization.capabilities(`user:${userId}`, projectId, record.organizationId), capability) };
  }

  /** Whether this person may answer: the account's owner, or a holder of the connection's settings authority (the engine's rule). */
  async mayDecide(userId: string, record: McpElicitation): Promise<boolean> {
    return (await this.judge(record, 'approve', this.person(userId, record))).allow;
  }

  /**
   * Why an agent may not answer this card, in plain words, or undefined when
   * it may (the engine's rule, `judgeElicitation`): never the asking task's
   * own agent (it is the party being checked); otherwise only the Authorizer the
   * card was routed to (while the account's policy still says so), or anyone
   * for an approval the policy makes automatic anyway.
   */
  async agentRefusal(record: McpElicitation, agent: ElicitationReader, action?: ElicitAction | 'defer'): Promise<string | undefined> {
    const decision = await this.judge(record, !action || action === 'accept' ? 'approve' : 'deny',
      { kind: 'agent', taskId: agent.taskId, ...(agent.avatarId ? { avatarId: agent.avatarId } : {}) });
    if (decision.allow) return undefined;
    const said = (decision.summary ?? 'not allowed').replace('{grantors}', decision.whoCanGrantText ?? 'the people it asks');
    return `${said[0]!.toUpperCase()}${said.slice(1)}${said.endsWith('.') ? '' : '.'}`;
  }

  /** The code the engine's rule replaced: kept only as the shadow comparator of `elicitation.*` sites (wiki
   * features/permission-engine § Migration); it goes with the comparators. */
  async legacyMayDecide(userId: string, record: McpElicitation): Promise<boolean> {
    if ('userId' in record.deciders) return record.deciders.userId === userId;
    if (!this.deps.authorization) return false;
    const held = await this.deps.authorization.capabilities(`user:${userId}`, record.deciders.projectId, record.organizationId);
    return allows(held, record.deciders.capability);
  }

  /** The agents' rule as it was (shadow comparator only): whether an agent may answer with `action`. */
  async legacyAgentMay(record: McpElicitation, agent: ElicitationReader, action?: string): Promise<boolean> {
    if (agent.taskId === record.taskId) return false;
    if (record.personOnly) return false;
    const policy = (await this.policy(record))?.policy ?? 'ask';
    if (agent.avatarId && record.route?.avatar === agent.avatarId && policy === 'avatar') return true;
    if (policy === 'auto' && automaticAnswer(record.request)) return !action || action === 'accept';
    return false;
  }

  /** The people a card asks (For me, notifications); none while the Authorizer decides. */
  async recipients(record: McpElicitation): Promise<string[]> {
    if (record.route) return [];
    return this.people(record);
  }

  private async people(record: McpElicitation): Promise<string[]> {
    if ('userId' in record.deciders) return [record.deciders.userId];
    const members = (await this.deps.store.listOrganizationMemberships(record.organizationId)).map((m) => m.userId);
    const out: string[] = [];
    if (!this.deps.authorization) return out;
    for (const userId of members) {
      const held = await this.deps.authorization.capabilities(`user:${userId}`, record.deciders.projectId, record.organizationId).catch(() => []);
      if (allows(held, record.deciders.capability)) out.push(userId);
    }
    return out;
  }

  /** Whom it waits on, in words: the Authorizer it was routed to (or a person), else the people. */
  private decidersText(record: McpElicitation): Promise<string> {
    return elicitationDecidersText(this.audience(record), record);
  }

  /** What the Authorizer called in for it decided, and why (avatar-decisions.ts). */
  private async noteAvatar(who: ElicitationDecider, record: Pick<McpElicitation, 'taskId' | 'id'>, action: string): Promise<void> {
    if (!('avatarId' in who) || !who.taskId) return;
    await recordAvatarDecision(this.deps.store, { principal: `avatar:${who.avatarId}`, taskId: who.taskId, kind: 'agent' },
      { taskId: record.taskId, requestId: record.id }, action, who.reason).catch(() => false);
  }

  private async decisionText(by: string, record?: Pick<McpElicitation, 'taskId' | 'id'>): Promise<string> {
    if (by === AUTO_DECIDER) return 'tavya (the account approves automatically)';
    if (by.startsWith('avatar:')) {
      // Called in for it: the task it decided in, and its reason.
      const maker = await decisionMaker(this.deps.store, by, record && { taskId: record.taskId, requestId: record.id }).catch(() => undefined);
      if (maker && maker.label !== 'an Authorizer') return makerWords(maker);
      return 'The project’s Authorizer';
    }
    return (await this.deps.store.userDisplayName(by.replace(/^user:/, ''))) ?? 'The person';
  }

  private async waitingText(record: McpElicitation): Promise<string> {
    const who = await this.decidersText(record);
    if (record.source.kind === 'autonomy') return `Paused: ${who}’s burst brake stopped this task acting as them. ${quoted(record.request.message)} `
      + `Everything outward you do for them waits on their card ${record.id}; reading goes on. Don’t retry now and never answer it yourself: `
      + 'continue what needs nothing outward, or end your turn with pause; you will be told when they answer.';
    const what = record.request.mode === 'url'
      ? `asked ${who} to finish something on ${hostOf(record.request.url)} (${quoted(record.request.message)})`
      : `asked ${who} to confirm: ${quoted(record.request.message)}`;
    return `Not done yet: ${record.source.label} ${what}. It waits in this task's approval card ${record.id}. Do not repeat the call now, and never answer it yourself: `
      + `continue other work or end your turn with pause; you will be told when ${who} answers. Then make the same call again with the same arguments`
      + (record.request.mode === 'form' ? ': their answer is applied without asking them again.' : '.');
  }

  /**
   * An answer (POST /api/tasks/:id/elicitations/:elicitationId): a person who
   * may decide it, the Authorizer it was routed to, or the account's automatic
   * policy. A form's values are checked against its schema and kept in the
   * vault until the server gets them; an automatic answer is what
   * `automaticAnswer` sends. `always` (a person, with accept): the account
   * approves automatically from now on ("Always allow from <app>"). The Authorizer
   * may also `defer`: leave it to the people, who are then alerted. The agent
   * is told if its call already stopped waiting.
   */
  async answer(taskId: string, id: string, decider: string | ElicitationDecider, action: ElicitAction | 'defer', values?: Record<string, unknown>,
    options: { always?: boolean } = {}): Promise<McpElicitationView> {
    const who: ElicitationDecider = typeof decider === 'string' ? { userId: decider } : decider;
    const record = await this.get(taskId, id);
    if (!record) throw new ElicitationError('Request not found', 404);
    if (record.status !== 'open') throw new ElicitationError(record.status === 'expired' ? 'This request expired' : 'This request was already answered', 409);
    if ('userId' in who && !await this.mayDecide(who.userId, record))
      throw new ElicitationError(`Only ${await this.decidersText(record)} can answer ${record.source.label}'s request`, 403);
    if ('avatarId' in who) {
      const refusal = await this.agentRefusal(record, { avatarId: who.avatarId, taskId: '' });
      if (refusal || record.route?.avatar !== who.avatarId) throw new ElicitationError(refusal ?? `Only ${await this.decidersText(record)} can answer ${record.source.label}'s request`, 403);
    }
    if (action === 'defer') {
      if (!('avatarId' in who)) throw new ElicitationError('Only the Authorizer it was routed to can leave a request to people', 400);
      const next = await this.leaveToPeople(taskId, id);
      if (!next) throw new ElicitationError('This request was already answered', 409);
      await this.noteAvatar(who, record, 'defer');
      await this.deps.store.appendAudit({ principalId: `avatar:${who.avatarId}`, action: 'mcp.elicitation.defer', scopeKey: record.organizationId,
        detail: { taskId, elicitationId: id, connectionId: record.source.connectionId } });
      return this.view(next);
    }
    if (!['accept', 'decline', 'cancel'].includes(action)) throw new ElicitationError('action must be accept, decline or cancel', 400);
    if (options.always) {
      if (!('userId' in who) || action !== 'accept') throw new ElicitationError('Only a person accepting can choose "Always allow"', 400);
      if (!record.source.accountId || record.source.kind === 'browser' || record.source.kind === 'autonomy') throw new ElicitationError(`${record.source.label} has no answer policy to set`, 400);
      // A card decide() routed (a person's account): its Always ▾ changes their Autonomy; no answer policy of its own.
      if (record.autonomy && 'userId' in record.deciders) throw new ElicitationError('Choose “Always ▾” on the card: it changes your Autonomy', 400);
      if (record.personOnly || !automaticAnswer(record.request))
        throw new ElicitationError(`${record.source.label}'s request can't be answered automatically${record.personOnly ? `: ${PERSON_ONLY_TEXT[record.personOnly.reason]}` : ''}; accept it yourself`, 400);
      const current = await elicitationPolicy(this.deps.store, record.source.accountId);
      await setElicitationPolicy(this.deps.store, { connectionId: record.source.accountId, organizationId: record.organizationId,
        policy: 'auto', by: `user:${who.userId}`, from: current.policy });
      return this.decide(record, who, 'accept', undefined, { readerUserId: who.userId, automatic: true });
    }
    return this.decide(record, who, action, values, { readerUserId: 'userId' in who ? who.userId : undefined });
  }

  /** Record a decision (checked by the caller): keep the values for the server, audit it, settle the card and tell the agent. */
  private async decide(record: McpElicitation, who: ElicitationDecider, action: ElicitAction, values?: Record<string, unknown>,
    { readerUserId, automatic = 'auto' in who }: { readerUserId?: string; automatic?: boolean } = {}): Promise<McpElicitationView> {
    let content: ElicitContent | undefined;
    if (action === 'accept' && record.request.mode === 'form') {
      if (automatic) {
        content = automaticAnswer(record.request);
        if (!content) throw new ElicitationError(`${record.source.label}'s request can't be answered automatically`, 409);
      } else {
        try { content = elicitationContent(record.request.requestedSchema, values ?? {}); }
        catch (error) { if (error instanceof ElicitationRefused) throw new ElicitationError(error.message, 400); throw error; }
      }
      await this.deps.broker.registerHandle(answerHandle(record.id), JSON.stringify(content), organizationScope(record.organizationId));
    }
    const by = 'userId' in who ? `user:${who.userId}` : 'avatarId' in who ? `avatar:${who.avatarId}` : AUTO_DECIDER;
    const status = action === 'accept' ? 'accepted' as const : action === 'decline' ? 'declined' as const : 'cancelled' as const;
    const next = await this.update(record, (r) => r.status === 'open' ? { ...r, status, decidedBy: by, decidedAt: Date.now() } : undefined);
    if (!next) { await this.forget(record.id); throw new ElicitationError('This request was already answered', 409); }
    await this.noteAvatar(who, record, action);
    const schema = record.request.mode === 'form' ? record.request.requestedSchema : undefined;
    const policy = 'auto' in who ? await this.policy(record) : undefined;
    // Who or what decided, and the names of the fields only — never their values.
    await this.deps.store.appendAudit({ principalId: by, action: `mcp.elicitation.${action}`, scopeKey: record.organizationId,
      detail: { taskId: record.taskId, elicitationId: record.id, connectionId: record.source.connectionId, server: record.source.server, ...(record.tool ? { tool: record.tool } : {}),
        mode: record.request.mode, decidedAs: 'auto' in who ? 'auto' : 'avatarId' in who ? 'avatar' : 'person',
        ...(policy ? { policy: policy.policy, ...(policy.by ? { policySetBy: policy.by } : {}) } : {}),
        ...('auto' in who && who.requestedBy ? { requestedBy: who.requestedBy } : {}),
        ...(content ? { fields: Object.keys(content),
          secretFields: Object.entries(schema!.properties).filter(([name, prop]) => secretProperty(name, prop)).map(([name]) => name) } : {}) } });
    await this.resolved(next, action);
    await this.deps.decided?.(next, action, by).catch((error) => console.warn('[elicitation] after the answer:', error instanceof Error ? error.message : error));
    if (next.waiting) await this.deps.tell?.(record.taskId, next.role, await this.answeredText(next, action, by)).catch(() => undefined);
    return this.view(next, readerUserId);
  }

  private async answeredText(record: McpElicitation, action: ElicitAction, by: string): Promise<string> {
    const who = await this.decisionText(by, record);
    if (record.source.kind === 'autonomy') return action === 'accept'
      ? `${who} let this task go on acting as them (the burst brake). Repeat what was paused, once; keep to what they asked.`
      : `${who} kept this task paused (the burst brake): what it does outward for them is refused until they let it go on. Don’t retry; tell them what you need.`;
    const call = record.tool ? `${record.tool} on ${record.source.label}` : `the ${record.source.label} call`;
    const asked = quoted(record.request.message);
    if (action === 'accept') return record.request.mode === 'url'
      ? `${who} opened ${hostOf((record.request as { url: string }).url)} for ${record.source.label} (${asked}). Once they have finished there, make ${call} again with the same arguments.`
      : `${who} accepted ${record.source.label}'s request (${asked}). Make ${call} again now with exactly the same arguments: the answer is applied without asking again.`;
    return `${who} ${action === 'decline' ? 'declined' : 'dismissed'} ${record.source.label}'s request (${asked}), so ${call} was not done. Do not repeat it unless they ask you to; continue without it or tell them what it needed.`;
  }

  private async resolved(record: McpElicitation, action: string) {
    await this.deps.emit?.({ taskId: record.taskId, type: 'mcp.elicitation-resolved', ts: Date.now(), payload: { requestId: record.id, action } });
  }

  /** Ignore: stop notifying anyone; the card stays answerable, and the call keeps waiting. */
  async dismiss(taskId: string, id: string, userId: string): Promise<McpElicitationView> {
    const record = await this.get(taskId, id);
    if (!record) throw new ElicitationError('Request not found', 404);
    if (record.status !== 'open') throw new ElicitationError('This request was already answered', 409);
    if (!await this.mayDecide(userId, record))
      throw new ElicitationError(`Only ${await this.decidersText(record)} can ignore ${record.source.label}'s request`, 403);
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

/**
 * The task that asked takes a card back (withdraw_ask, wiki features/task-status
 * § Withdrawing an ask): closed as `expired` — what a card nobody answered in
 * time is — so a call still waiting on it gets "cancel", and nobody can answer
 * it any more. The caller emits its `mcp.elicitation-resolved`, which discharges
 * every inbox. An answered card stays as it was. Without a service: withdrawing
 * needs no broker.
 */
export async function withdrawElicitation(store: Pick<Store, 'kvGet' | 'kvCompareAndSet'>, taskId: string, id: string,
  by: string, reason: string): Promise<McpElicitation | undefined> {
  const key = recordKey(taskId, id);
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await store.kvGet(key);
    if (!raw) return undefined;
    const record = JSON.parse(raw) as McpElicitation;
    if (record.status !== 'open') return undefined;
    const at = Date.now();
    const next: McpElicitation = { ...record, status: 'expired', withdrawn: { by, at, reason } };
    if (await store.kvCompareAndSet(key, raw, JSON.stringify(next))) return next;
  }
  throw new Error('This request changed while it was being withdrawn; try again');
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

/** A browser card's Allow, by what it asks: a site, another person's task for as long as it runs, one action,
 * resuming agents' work in the browser, or signing a model login back in (renew_model_login, task #1624)
 * (the task page's own words, web/app.js BROWSER_ASK_ALLOW; wiki features/browser-extension § Cards). */
export const BROWSER_CARD_ALLOW: Readonly<Record<'site' | 'share' | 'action' | 'resume' | 'signin', { label: string; tip: string }>> = {
  site: { label: 'Allow once', tip: 'This task may use this site until it ends. Always ▾ allows it for every task.' },
  share: { label: 'Allow once', tip: 'This task may use your browser until it ends.' },
  action: { label: 'Allow once', tip: 'Only this action, this once.' },
  resume: { label: 'Resume', tip: 'This task’s agents work in your browser again.' },
  signin: { label: 'Allow', tip: 'Opens Claude’s sign-in in your browser. tavya keeps it only if it is this same account; nothing else changes.' },
};

/** The burst brake's card (wiki features/autonomy § Burst brake): its Allow. */
export const AUTONOMY_CARD_ALLOW = { label: 'Let it go on', tip: 'This task acts for you again; the count starts over.' } as const;

/**
 * The answers a card takes in one click, each through its own answer route
 * (POST /api/tasks/:id/elicitations/:id), for wherever it is answered away from
 * its task (its Status item, a For you row): a browser card's Allow and Deny, an
 * app's plain confirmation (a form with no fields) Accept and Decline — Allow once
 * and Deny when decide() asked it (the one ask card, wiki features/autonomy § Cards). A form
 * to fill or a page to open is answered on the task page: none.
 */
export function elicitationAnswers(record: Pick<McpElicitation, 'id' | 'taskId' | 'source' | 'request'> & Partial<Pick<McpElicitation, 'autonomy'>>):
  Array<{ label: string; primary?: boolean; tip?: string; route: { method: 'POST'; path: string; body: { action: 'accept' | 'decline' } } }> | undefined {
  if (record.request.mode !== 'form' || Object.keys(record.request.requestedSchema?.properties ?? {}).length) return undefined;
  const path = `/api/tasks/${encodeURIComponent(record.taskId)}/elicitations/${encodeURIComponent(record.id)}`;
  const route = (action: 'accept' | 'decline') => ({ method: 'POST' as const, path, body: { action } });
  if (record.source.kind === 'autonomy') return [{ label: AUTONOMY_CARD_ALLOW.label, primary: true, tip: AUTONOMY_CARD_ALLOW.tip, route: route('accept') },
    { label: 'Keep paused', tip: 'Its actions stay refused until you let it go on (Profile → Autonomy).', route: route('decline') }];
  if (record.source.kind === 'browser') {
    const kind = record.source.connectionId.match(/^browser-(site|share|action|resume|signin):/)?.[1] as keyof typeof BROWSER_CARD_ALLOW | undefined;
    const allow = BROWSER_CARD_ALLOW[kind ?? 'action'];
    return [{ label: allow.label, primary: true, tip: allow.tip, route: route('accept') }, { label: 'Deny', route: route('decline') }];
  }
  if (record.autonomy) return [{ label: 'Allow once', primary: true, tip: BROWSER_CARD_ALLOW.action.tip, route: route('accept') }, { label: 'Deny', route: route('decline') }];
  return [{ label: 'Accept', primary: true, route: route('accept') }, { label: 'Decline', route: route('decline') }];
}
