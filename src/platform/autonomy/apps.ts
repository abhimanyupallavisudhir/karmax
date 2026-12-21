/**
 * Connected apps on decide() (wiki features/autonomy § Apps; design
 * planned/autonomy § Classifiers): every tool call of a person's app account
 * (`execute_connection_tool`, ServiceConnections.execute), and every question
 * its server asks during one (MCP elicitation), is judged by the account
 * owner's table at the tool's row (app-catalogue.ts) — Gmail's send under
 * Balanced asks, a read never does.
 *
 * - A call decide() asks about is one card on the task (an McpElicitations
 *   record, `autonomy` its model), keyed by the exact call: a repeat of it finds
 *   the open card, or the answer given meanwhile (one card per intent).
 * - The app's own question: the tool's row with `kind: 'answer'` (so an answer
 *   exception narrows to questions); Do → answered automatically, the
 *   Authorizer → their Authorizer, else the person. One only the person may
 *   answer (`personOnly`: a page to open, a secret, personal details) always
 *   asks them.
 * - A project's account (phase 4): the organization's and its project's tables at
 *   the tool's row (no person's table applies; the task's own field does). Its
 *   answer policy is its questions' own cell (Do · the judge · people), never
 *   looser than the tables; the judge decides where the cell is Authorizer.
 * - A paid tool (Composio Instant): its spend's rules, unchanged.
 * - Someone else's task using the owner's account (it was lent: Sharing, or a
 *   grant): both people's limits, strictest wins; the owner decides.
 */
import type { Store } from '../../store/db.js';
import type { ServiceConnection } from '../../integrations/service-connections.js';
import { appPlaceName, classifyAppTool, toolWords, type AppAction } from '../../domain/app-catalogue.js';
import { cellAt, cellAtThing, stricter, strictness, type AutonomySettings, type Cell, type Exception, type ExceptionCell, type Place } from '../../domain/autonomy.js';
import { automaticAnswer } from '../../mcp/elicitation.js';
import { checkElicitation, personOnly, ElicitationRefused } from '../../mcp/elicitation.js';
import type { AskInput, AutonomyCard, McpElicitations } from '../mcp-elicitations.js';
import type { ElicitationPolicy } from '../elicitation-policy.js';
import type { Action, Autonomy, JudgeInput } from './decide.js';
import { askCardOf, routeOf } from './cards.js';
import { itemPlace, judgeThing, NOBODY_SHARING } from './items.js';
import { accountSharing } from '../../integrations/connection-requests.js';
import { PROJECT_OWNER_CAPABILITY } from '../owner-authority.js';

export type GateOutcome = { go: true; recipients?: string[]; /** Someone said yes on its card: its app's own questions during it are covered (one card per intent). */ approved?: true } | { refused: string } | { waiting: { id: string; text: string } };
export interface AppCall {
  organizationId: string; projectId: string; taskId: string; role: string;
  /** The account the call uses (the owner's own, also behind a task's grant of it). */
  account: ServiceConnection;
  tool: string; args: Record<string, unknown>;
  /** Their Authorizer, for a card decide() routes to it (api.elicitationAvatar). */
  avatar?: AskInput['avatar'];
  signal?: AbortSignal;
}

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };
/** Whether decide() judges this account: a person's own (not a project's, not a paid tool's). */
export const personalAccount = (account: ServiceConnection): account is ServiceConnection & { ownerId: string } =>
  !!account.ownerId && !account.ownerProjectId && !account.instant;
/** A project's own account (phase 4): judged by its organization's and project's tables. */
export const projectAccount = (account: ServiceConnection): account is ServiceConnection & { ownerProjectId: string } =>
  !!account.ownerProjectId && !account.instant;

/** “Send email to bob@example.com in Gmail” — what a card and the log say. */
export function appWhat(cls: AppAction, tool: string, label: string, toolkit?: string): string {
  const verb = toolWords(tool, toolkit).join(' ') || tool;
  const to = cls.recipients?.length ? ` to ${cls.recipients.slice(0, 3).join(', ')}${cls.recipients.length > 3 ? ` and ${cls.recipients.length - 3} more` : ''}` : '';
  return `${verb[0]!.toUpperCase()}${verb.slice(1)}${to} in ${cls.app?.name ?? label}`.slice(0, 300);
}

export class AppAutonomy {
  constructor(private deps: { store: Pick<Store, 'taskPersonUserId' | 'getTask'> & Partial<Pick<Store, 'kvGet' | 'getProject' | 'organizationCoordinatorProject'>>;
    autonomy: Autonomy; elicitations(): McpElicitations | undefined }) {}

  private classify(account: ServiceConnection, tool: string, args?: Record<string, unknown>): AppAction {
    return classifyAppTool({ toolkit: account.toolkit, ...(account.mcp ? { mcpHost: hostOf(account.mcp.url) } : {}) }, tool, args);
  }

  private async judgeInput(call: Pick<AppCall, 'account' | 'taskId'>): Promise<{ person?: string; sharing: Pick<JudgeInput, 'sharing'>; lent?: true }> {
    const owner = call.account.ownerId!;
    const person = await this.deps.store.taskPersonUserId(call.taskId);
    if (person === owner) return { person, sharing: {} };
    // A task acting for nobody (shared with its project): lent, at the owner's Lending row, never by Do — never as their own.
    if (!person) return { sharing: { sharing: NOBODY_SHARING }, lent: true };
    // Lent to someone else's task (its Sharing or a grant let it in): their own limits still apply, strictest wins.
    const theirs = await this.deps.autonomy.deps.tables.get({ kind: 'user', id: person });
    return { person, sharing: { sharing: { otherPerson: person, visible: true, always: true, settings: theirs } } };
  }

  private action(call: Pick<AppCall, 'account' | 'tool' | 'args'>, cls: AppAction, extra: Partial<Action> = {}): Action {
    return { surface: 'app', row: cls.row, ...(cls.kind ? { kind: cls.kind } : {}), place: cls.place, ...(cls.recipients ? { recipients: cls.recipients } : {}),
      resource: { id: call.account.id, label: call.account.label }, owner: { kind: 'user', userId: call.account.ownerId! },
      what: appWhat(cls, call.tool, call.account.label, call.account.toolkit), outward: !cls.read, ...extra };
  }

  /** A project's account's action: the organization's side (its own cell, if any: the account's answer policy). */
  private projectAction(call: Pick<AppCall, 'account' | 'tool' | 'args'>, cls: AppAction, own?: Cell, extra: Partial<Action> = {}): Action {
    return { surface: 'app', row: cls.row, ...(cls.kind ? { kind: cls.kind } : {}), place: cls.place, ...(cls.recipients ? { recipients: cls.recipients } : {}),
      resource: { id: call.account.id, label: call.account.label }, what: appWhat(cls, call.tool, call.account.label, call.account.toolkit),
      outward: !cls.read, org: own ? { cell: own } : {}, ...extra };
  }

  /** A project's account's tool call (phase 4): the tables at its row; asking, its project's people (or the judge) decide on its card. */
  private async projectCall(call: AppCall & { account: ServiceConnection & { ownerProjectId: string } }): Promise<GateOutcome> {
    const cls = this.classify(call.account, call.tool, call.args);
    const person = await this.deps.store.taskPersonUserId(call.taskId);
    const actor = { taskId: call.taskId, ...(person ? { personUserId: person } : {}), organizationId: call.organizationId, projectId: call.projectId, principal: `task:${call.taskId}` };
    const action = this.projectAction(call, cls);
    const verdict = await this.deps.autonomy.decide(actor, action);
    if (verdict.verdict === 'allow') return { go: true, ...(cls.recipients ? { recipients: cls.recipients } : {}) };
    if (verdict.verdict === 'block') return { refused: `Not allowed: ${verdict.reason}. Continue without it.` };
    const elicitations = this.deps.elicitations();
    if (!elicitations) return { refused: 'tavya cannot ask the project’s people here (no vault): not done.' };
    const task = await this.deps.store.getTask(call.taskId).catch(() => undefined);
    const ref = task?.num != null ? `task #${task.num}` : 'this task';
    const route = routeOf(verdict);
    const outcome = await elicitations.ask({
      organizationId: call.organizationId, projectId: call.projectId, taskId: call.taskId, role: call.role,
      source: { kind: 'account', connectionId: call.account.id, label: cls.app?.name ?? call.account.label,
        server: call.account.mcp ? hostOf(call.account.mcp.url) : call.account.toolkit, accountId: call.account.id },
      deciders: { capability: PROJECT_OWNER_CAPABILITY, projectId: call.account.ownerProjectId }, tool: call.tool, args: call.args,
      params: { mode: 'form', message: `Let ${ref} **${action.what.replace(/^./, (c) => c.toLowerCase())}**?`, requestedSchema: { type: 'object', properties: {} } },
      // (Its “Always ▾” is the tables’: changed in Settings, not on this card.)
      policy: route, ...(route === 'avatar' && call.avatar ? { avatar: call.avatar } : {}),
      autonomy: { ...askCardOf(verdict, action), shortcuts: [] }, ...(call.signal ? { signal: call.signal } : {}),
    });
    if ('waiting' in outcome) return { waiting: outcome.waiting };
    if (outcome.answer.action === 'accept') return { go: true, approved: true, ...(cls.recipients ? { recipients: cls.recipients } : {}) };
    return { refused: `${outcome.by?.startsWith('avatar:') ? 'The project’s Authorizer' : 'The project’s people'} said no to ${action.what}. Don’t repeat it unless they tell you to; continue without it.` };
  }

  /** One tool call: go on, refused (blocked, or the person said no), or waiting on its card. */
  async call(call: AppCall): Promise<GateOutcome> {
    if (projectAccount(call.account)) return this.projectCall(call as AppCall & { account: ServiceConnection & { ownerProjectId: string } });
    if (!personalAccount(call.account)) return { go: true };
    const cls = this.classify(call.account, call.tool, call.args);
    const { person, sharing, lent } = await this.judgeInput(call);
    const actor = { taskId: call.taskId, ...(person ? { personUserId: person } : {}), organizationId: call.organizationId, projectId: call.projectId, principal: `task:${call.taskId}` };
    const action = this.action(call, cls, lent ? { row: 'lending' } : {});
    const verdict = await this.deps.autonomy.decide(actor, action, sharing);
    if (verdict.verdict === 'allow') return { go: true, ...(cls.recipients ? { recipients: cls.recipients } : {}) };
    if (verdict.verdict === 'block') return { refused: `Not allowed: ${verdict.reason}. Continue without it.` };
    const elicitations = this.deps.elicitations();
    if (!elicitations) return { refused: 'tavya cannot ask the account’s owner here (no vault): not done.' };
    const task = await this.deps.store.getTask(call.taskId).catch(() => undefined);
    const ref = task?.num != null ? `task #${task.num}` : 'this task';
    const message = `Let ${ref} **${action.what.replace(/^./, (c) => c.toLowerCase())}**?`;
    const outcome = await elicitations.ask({
      organizationId: call.organizationId, projectId: call.projectId, taskId: call.taskId, role: call.role,
      source: { kind: 'account', connectionId: call.account.id, label: cls.app?.name ?? call.account.label,
        server: call.account.mcp ? hostOf(call.account.mcp.url) : call.account.toolkit, accountId: call.account.id },
      deciders: { userId: call.account.ownerId! }, tool: call.tool, args: call.args,
      params: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
      policy: routeOf(verdict), ...(routeOf(verdict) === 'avatar' && call.avatar ? { avatar: call.avatar } : {}),
      autonomy: askCardOf(verdict, action), ...(call.signal ? { signal: call.signal } : {}),
    });
    if ('waiting' in outcome) return { waiting: outcome.waiting };
    if (outcome.answer.action === 'accept') return { go: true, approved: true, ...(cls.recipients ? { recipients: cls.recipients } : {}) };
    return { refused: `${outcome.by?.startsWith('avatar:') ? 'The account owner’s Authorizer' : 'The account’s owner'} said no to ${action.what}. Don’t repeat it unless they tell you to; continue without it.` };
  }

  /**
   * The app's own question during a call of a person's account: how its card is
   * routed (`policy`, with its model), or `decline` when the owner's table blocks it;
   * undefined for an account decide() does not judge (its answer policy applies).
   */
  async question(call: Omit<AppCall, 'signal'> & { params: unknown; /** The call itself was approved on its card. */ approved?: boolean }): Promise<{ policy: ElicitationPolicy; autonomy: AutonomyCard } | { decline: string } | undefined> {
    if (!personalAccount(call.account) && !projectAccount(call.account)) return undefined;
    let only: ReturnType<typeof personOnly>;
    try { only = personOnly(checkElicitation(call.params)); } catch (error) { if (error instanceof ElicitationRefused) return undefined; throw error; }
    const cls = this.classify(call.account, call.tool, call.args);
    if (projectAccount(call.account)) return this.projectQuestion(call, cls, only);
    const { person, sharing, lent } = await this.judgeInput(call);
    const actor = { taskId: call.taskId, ...(person ? { personUserId: person } : {}), organizationId: call.organizationId, projectId: call.projectId, principal: `task:${call.taskId}` };
    const action = this.action(call, cls, { surface: 'elicitation', kind: 'answer', ...(lent ? { row: 'lending' as const } : {}), what: `Answer ${cls.app?.name ?? call.account.label}’s question during ${appWhat(cls, call.tool, call.account.label, call.account.toolkit).replace(/^./, (c) => c.toLowerCase())}`,
      ...(only ? { personOnly: true as const } : {}) });
    // The call was approved on its card: its confirmation is the same intent (never what only the person may answer).
    const verdict = await this.deps.autonomy.decide(actor, action, { ...sharing, ...(call.approved ? { intent: {} } : {}) });
    if (verdict.verdict === 'block') return { decline: verdict.reason };
    if (verdict.verdict === 'allow') {
      const card = { row: verdict.row, kind: 'answer', place: { kind: 'app', key: cls.place.key }, what: action.what, shortcuts: [] };
      // Allowed, but the form needs what only a person can fill in: it asks them, saying so.
      return automaticAnswer(checkElicitation(call.params)) ? { policy: 'auto', autonomy: card } : { policy: 'ask', autonomy: { ...card, note: 'It needs your answer' } };
    }
    return { policy: routeOf(verdict), autonomy: askCardOf(verdict, action) };
  }

  /**
   * A project's account's question (phase 4): the tool's row of the tables, its answer policy the own cell
   * (`auto` Do, `avatar` the judge, `ask` people; unset: the judge in a project that runs itself, else people).
   */
  private async projectQuestion(call: Omit<AppCall, 'signal'> & { params: unknown; approved?: boolean }, cls: AppAction, only: ReturnType<typeof personOnly>):
  Promise<{ policy: ElicitationPolicy; autonomy: AutonomyCard } | { decline: string } | undefined> {
    const { elicitationPolicy } = await import('../elicitation-policy.js');
    const answerPolicy = this.deps.store.kvGet ? (await elicitationPolicy(this.deps.store as Parameters<typeof elicitationPolicy>[0], call.account.id)).policy : 'ask';
    // Where the tables (and the task's own field) are no stricter than its policy, the policy routes it as before,
    // read live (a policy changed while the card is open applies; “Always allow” sets it): only a stricter table binds.
    const [tables, chain] = await Promise.all([this.deps.autonomy.orgTables(call.organizationId, call.projectId), this.deps.autonomy.taskChain(call.taskId)]);
    let cap: ExceptionCell = chain?.[cls.row] ?? 'do';
    for (const table of tables) cap = stricter(cap, cellAtThing(table, cls.row, cls.place, 'answer', undefined));
    if (cap !== 'block' && !only && strictness(cap) <= strictness(POLICY_CELL[answerPolicy])) return undefined;
    const person = await this.deps.store.taskPersonUserId(call.taskId);
    const actor = { taskId: call.taskId, ...(person ? { personUserId: person } : {}), organizationId: call.organizationId, projectId: call.projectId, principal: `task:${call.taskId}` };
    const action = this.projectAction(call, cls, POLICY_CELL[answerPolicy], { surface: 'elicitation', kind: 'answer',
      what: `Answer ${cls.app?.name ?? call.account.label}’s question during ${appWhat(cls, call.tool, call.account.label, call.account.toolkit).replace(/^./, (c) => c.toLowerCase())}`,
      ...(only ? { personOnly: true as const } : {}) });
    const verdict = await this.deps.autonomy.decide(actor, action, call.approved ? { intent: {} } : {});
    if (verdict.verdict === 'block') return { decline: verdict.reason };
    if (verdict.verdict === 'allow') {
      const card = { row: verdict.row, kind: 'answer', place: { kind: 'app', key: cls.place.key }, what: action.what, shortcuts: [] };
      return automaticAnswer(checkElicitation(call.params)) ? { policy: 'auto', autonomy: card } : { policy: 'ask', autonomy: { ...card, note: 'It needs your answer' } };
    }
    return { policy: routeOf(verdict), autonomy: { ...askCardOf(verdict, action), shortcuts: [] } };
  }
}

/** What decide() would say of a task opening a person's account (a connection request offering it; routing and a rule's check, no effect): Read for their own task, Lending for anyone else's. */
export async function judgeAccount(store: Store, taskId: string, account: ServiceConnection & { ownerId: string }, why?: string) {
  const { autonomyFor } = await import('./index.js');
  return judgeThing(autonomyFor(store), store, { taskId, organizationId: account.organizationId, owner: account.ownerId, thing: 'account',
    place: itemPlace(account.id), resource: { id: account.id, label: account.label }, sharing: accountSharing(account),
    what: `Use “${account.label}”`, surface: 'connection', ...(why ? { why } : {}) });
}

// ── the old answer policy of a person's account, on the table ──────────────
const POLICY_CELL: Record<ElicitationPolicy, Cell> = { auto: 'do', avatar: 'authorizer', ask: 'ask' };
const CELL_POLICY: Record<Cell, ElicitationPolicy> = { do: 'auto', authorizer: 'avatar', ask: 'ask' };
/** The app place a person's account's questions are judged at. */
export function accountPlace(account: Pick<ServiceConnection, 'toolkit' | 'mcp'>): Place {
  const cls = classifyAppTool({ toolkit: account.toolkit, ...(account.mcp ? { mcpHost: hostOf(account.mcp.url) } : {}) }, '');
  return { kind: 'app', key: cls.place.key };
}
const answers = (e: Exception, place: Place) => e.place.kind === place.kind && e.place.key.toLowerCase() === place.key && !!e.kinds?.includes('answer');

/**
 * `mcp-answer-policy` as an old client reads it, for a person's account: derived from their table (an ordinary
 * write's question: Act there, `answer`), set when an exception names that app's questions. The server's verdict wins.
 */
export function legacyAnswerPolicy(settings: AutonomySettings, account: Pick<ServiceConnection, 'toolkit' | 'mcp'>): { policy: ElicitationPolicy; set: boolean; by?: string; at?: number } {
  const place = accountPlace(account);
  const cell = cellAt(settings, 'act', place, 'answer');
  const rule = settings.exceptions.find((e) => answers(e, place));
  return { policy: cell === 'block' ? 'ask' : CELL_POLICY[cell], set: !!rule, ...(rule?.by ? { by: rule.by } : {}), ...(rule?.at ? { at: rule.at } : {}) };
}

/** An old client's answer policy for a person's account, as the exception it means: that app's questions, every row, this cell. */
export function withAnswerPolicy(settings: AutonomySettings, account: Pick<ServiceConnection, 'toolkit' | 'mcp' | 'label'>, policy: ElicitationPolicy,
  who: { by: string; at: number; via: Exception['via'] }): AutonomySettings {
  const place = accountPlace(account);
  return { ...settings, exceptions: [...settings.exceptions.filter((e) => !answers(e, place)),
    { id: `ex_${Math.random().toString(36).slice(2, 10)}`, rows: '*', place, cell: POLICY_CELL[policy], kinds: ['answer'],
      label: appPlaceName(place.key) === place.key ? account.label : appPlaceName(place.key), ...who }] };
}
