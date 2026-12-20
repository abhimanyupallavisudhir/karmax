/**
 * decide() — the one place that answers "may this agent do this for its
 * person now?" (wiki features/autonomy § decide; design planned/autonomy §
 * decide()): allow | ask(decider) | block, in this order:
 *
 * 1. Invariants no setting changes: tavya's own hosts and non-web addresses,
 *    the person's Stop all (`settings.stopped`, or a surface's own stop), a
 *    block exception on the place, a paused task (a policy breach: one ask to
 *    resume), a browser whose policy is stale.
 * 2. Whose table: the owner of the thing used (a person's browser: theirs),
 *    else the task's person.
 * 3. The cell: the owner's table at the row, overridden by the most specific
 *    exception for the place, made stricter by the task's field and its
 *    creating task's (row-wise), and — when someone else's task uses the
 *    owner's thing — read through Sharing (`lending`, with Do read as Ask).
 * 4. Intent: an ask already allowed for this task and intent (a checkout's
 *    card, a spend the person approved) → allow.
 * 5. Burst brake: an outward allow of a task in a spike (brake.ts) asks the
 *    person once — every later one waits on that same card (`asked`).
 * 6. Cell → verdict: do → allow (Money only within the task's budget);
 *    authorizer → their Authorizer in this organization, else the person
 *    ("No Authorizer here · Choose one"); ask → the person.
 *
 * `judge` is pure; `Autonomy.decide` loads what it needs (≤ 3 cached rows),
 * and on an outward allow (any row but Read) counts it for the brake and logs
 * it in "What agents did as you" (actions.ts: queued, written in batches).
 * `Autonomy.evaluate` is the same verdict without those effects (previews).
 */
import {
  cellAt, looserCell, nextPreset, presetNeedsAuthorizer, presetPreview, PRESET_LABELS, ROW_LABELS, ROWS, strictestTable, strictness, tableOf, taskTable,
  type ActionKind, type AutonomySettings, type Cell, type Place, type Preset, type Row, type Table, type TaskAutonomy,
  placeKeyProblem,
} from '../../domain/autonomy.js';
import { appPlaceName } from '../../domain/app-catalogue.js';
import type { AutonomyTables } from './tables.js';
import { pageAmount } from './intents.js';
import type { AgentActions } from './actions.js';
import type { BurstBrake } from './brake.js';

export interface Actor { taskId: string; personUserId?: string; organizationId: string; projectId: string; principal: string;
  /** Which of the task's agents acts (its own budget may be smaller than the task's). */
  participant?: string }
export interface Action {
  surface: 'browser' | 'app' | 'vault' | 'spend' | 'permission' | 'authorization' | 'repository' | 'connection' | 'relay' | 'elicitation';
  row: Row;
  /** Where; `category` names a sensitive site's category, or `tavya` / `not-web` (never open). */
  place?: Place & { category?: string };
  kind?: ActionKind;
  /** A payment's amount, when the surface knows it (minor units). */
  amount?: { minor: number; currency: string };
  /** Who a message goes to (app sends: addresses as the tool's args give them, lower-cased); the burst brake counts new ones. Absent: none. */
  recipients?: string[];
  /** The thing it uses (a vault item, a card, an app account, a request), as cards and the log name it. */
  resource?: { id: string; label?: string };
  /** Only the person may answer it (an app's question for a page to open, a secret or personal details): it asks them, whatever the table, Authorizer or an intent say. */
  personOnly?: true;
  /** Whose thing it uses (absent: the task's person's own, e.g. an ordinary site in their browser). */
  owner?: { kind: 'user'; userId: string };
  /** A step of something the person already agreed to (one card per intent), with what the surface knows of it. */
  intent?: { key: string; commits?: boolean; totals?: unknown[]; site?: string; current?: boolean };
  what: string;
  why?: string;
  outward: boolean;
  /** The surface's own state that makes everything ask until it settles (a browser holding an unacknowledged stricter policy). */
  stale?: boolean;
}
export type Decider = { kind: 'person'; userId: string } | { kind: 'authorizer'; avatarId: string; for: string };
export type ShortcutKind = 'here' | 'kind' | 'preset';
/** A card's “Always ▾” entry; `needsAuthorizer`: not a switch but a link to choosing one (Profile → Autonomy). */
export interface Shortcut { kind: ShortcutKind; label: string; preview?: string; needsAuthorizer?: true }
export type Verdict =
  | { verdict: 'allow'; row: Row; via: 'table' | 'exception' | 'intent' | 'sharing'; spend?: string;
      /** Its row in "What agents did as you" (an outward allow): the surface names its inverse there (AgentActions.undoable). */
      logged?: string }
  | { verdict: 'ask'; row: Row; decider: Decider; card: { what: string; where?: string; amount?: string; why?: string; note?: string };
      shortcuts: Shortcut[]; noAuthorizer?: boolean; cause?: 'cell' | 'stale' | 'paused' | 'budget' | 'personOnly' | 'brake';
      /** A card that already asks this (the burst brake's one card per spike): the surface makes no other; the agent waits on it. */
      asked?: { card: string; text: string } }
  | { verdict: 'block'; row: Row; reason: string; changedBy: string;
      /** `brake`: the person kept this task paused after a spike (brake.ts); `stopped`: Stop all. */
      cause?: 'brake' | 'stopped' };

/** Everything the pure judgement reads. */
export interface JudgeInput {
  actor: Actor;
  action: Action;
  owner: string | undefined;
  settings: AutonomySettings;
  /** The task's own field and its creating tasks', row-wise strictest (absent: none stricter). */
  taskChain?: Table;
  /** When someone else's task uses the owner's thing: that person's settings (their own limits — table, exceptions, blocks — still apply), and whether Sharing lets it in. */
  sharing?: { otherPerson: string; visible: boolean; always: boolean; settings?: AutonomySettings };
  stopped?: boolean;
  /** The task's agents in this surface were paused (a policy breach, phase 3: the burst brake). */
  paused?: boolean;
  /** The person's Authorizer in this organization, live. */
  authorizer?: string;
  /** What is left of the task's budget (minor units, currency), for Money's Do. */
  budget?: { remaining: number; currency: string };
  /** Step 4 found the intent already approved (the surface checked its keys): its kind, and the spend standing for a card. */
  intent?: { spend?: string };
  /** Step 5: the task is in a spike (brake.ts): the card that asks about it, or that the person kept it paused. */
  brake?: { card?: { id: string; text: string }; held?: true; summary?: string };
}

const placeName = (place?: Place) => place?.key;

/** Does an allow of this action reach outside (logged, counted by the burst brake)? Every row but Read, on an outward action. */
export const outwardAllow = (action: Pick<Action, 'row' | 'outward'>) => action.outward && action.row !== 'read';

/** Pure: the verdict for one action. */
export function judge(input: JudgeInput): Verdict {
  const verdict = judgeCell(input);
  // 5. burst brake: what would be allowed without asking waits on the spike's one card (kept paused: refused).
  if (verdict.verdict !== 'allow' || !input.brake || !outwardAllow(input.action)) return verdict;
  const { action, owner } = input;
  if (input.brake.held) return { verdict: 'block', row: action.row, reason: `paused by the burst brake: ${input.brake.summary || 'too many actions at once'}`, changedBy: `user:${owner}`, cause: 'brake' };
  return { verdict: 'ask', row: action.row, decider: { kind: 'person', userId: owner! }, card: card(action, 'Paused by your burst brake'), shortcuts: [], cause: 'brake',
    ...(input.brake.card ? { asked: { card: input.brake.card.id, text: input.brake.card.text } } : {}) };
}

function judgeCell(input: JudgeInput): Verdict {
  const { action, owner, settings } = input;
  const row = action.row;
  // 1. invariants
  if (action.place?.category === 'tavya') return { verdict: 'block', row, reason: 'tavya itself is never open to agents', changedBy: 'tavya' };
  if (action.place?.category === 'not-web') return { verdict: 'block', row, reason: 'only web pages (http and https)', changedBy: 'tavya' };
  if (!owner) return { verdict: 'block', row, reason: 'This task acts for nobody', changedBy: 'tavya' };
  if (input.stopped || settings.stopped) return { verdict: 'block', row, reason: 'stopped', changedBy: settings.stopped?.by || `user:${owner}`, cause: 'stopped' };
  const own = cellAt(settings, row, action.place, action.kind);
  if (own === 'block') {
    const rule = settings.exceptions.find((e) => e.cell === 'block' && cellAt({ ...settings, exceptions: [e] }, row, action.place, action.kind) === 'block');
    return { verdict: 'block', row, reason: `blocked ${rule?.place.key ?? placeName(action.place) ?? ''}`.trim(), changedBy: rule?.by || `user:${owner}` };
  }
  const person: Decider = { kind: 'person', userId: owner };
  const ask = (cause: NonNullable<Extract<Verdict, { verdict: 'ask' }>['cause']>, note?: string): Verdict =>
    ({ verdict: 'ask', row, decider: person, card: card(action, note), shortcuts: [], cause });
  // Only the person answers it: never their table's Do, their Authorizer, an intent or a shortcut (an invariant).
  if (action.personOnly) return ask('personOnly', 'Only you can answer this');
  if (input.paused) return ask('paused', 'Agents of this task were paused in your browser');
  if (action.stale) return ask('stale', 'Your browser has not confirmed your latest settings yet');

  // 3. the cell: owner's (exception over table), the task's chain, Sharing
  let cell: Cell = own;
  const fromException = own !== tableOf(settings)[row];
  if (input.taskChain) cell = stricterCell(cell, input.taskChain[row]);
  if (input.sharing) {
    if (!input.sharing.visible) return { verdict: 'block', row, reason: 'not shared with this task', changedBy: `user:${owner}` };
    // Their own settings limit what their task does, cell by cell as they would judge it at home (their exceptions and blocks
    // too); Lending is the owner's alone (theirs is about lending their own things).
    // (Their blocks hold on every row, as a block does.)
    const at = input.sharing.settings ? cellAt(input.sharing.settings, row, action.place, action.kind) : undefined;
    const theirs = at === 'block' || row !== 'lending' ? at : undefined;
    if (theirs === 'block') return { verdict: 'block', row, reason: `blocked ${placeName(action.place) ?? ''} by ${input.sharing.otherPerson}`.trim(), changedBy: `user:${input.sharing.otherPerson}` };
    if (theirs) cell = stricterCell(cell, theirs);
    if (input.sharing.always && row === 'lending') return { verdict: 'allow', row, via: 'sharing' };
    // Do never lends to other people's tasks (Decisions 3).
    if (cell === 'do' && row === 'lending') cell = 'ask';
  }
  // 4. intent
  if (cell !== 'do' && input.intent) return { verdict: 'allow', row, via: 'intent', ...(input.intent.spend ? { spend: input.intent.spend } : {}) };
  // 5. burst brake: in `judge`, over this verdict.
  // 6. cell → verdict
  if (cell === 'do') {
    if (row === 'money') {
      const fits = action.amount && input.budget && input.budget.currency.toLowerCase() === action.amount.currency.toLowerCase()
        && action.amount.minor <= input.budget.remaining;
      if (!fits) return ask('budget', action.amount ? 'Beyond this task’s budget' : 'The amount isn’t known');
    }
    return { verdict: 'allow', row, via: fromException && !(input.taskChain && strictness(input.taskChain[row]) > 0) ? 'exception' : 'table' };
  }
  if (cell === 'authorizer') {
    if (input.authorizer) return { verdict: 'ask', row, decider: { kind: 'authorizer', avatarId: input.authorizer, for: owner }, card: card(action), shortcuts: [], cause: 'cell' };
    return { verdict: 'ask', row, decider: person, card: card(action, 'No Authorizer here · Choose one'), shortcuts: shortcutsFor(settings, action, false, input), noAuthorizer: true, cause: 'cell' };
  }
  return { verdict: 'ask', row, decider: person, card: card(action), shortcuts: shortcutsFor(settings, action, !!input.authorizer, input), cause: 'cell' };
}

const stricterCell = (a: Cell, b: Cell): Cell => strictness(a) >= strictness(b) ? a : b;

function card(action: Action, note?: string) {
  return { what: action.what, ...(action.place ? { where: action.place.key } : {}),
    ...(action.amount ? { amount: `${(action.amount.minor / 100).toFixed(2)} ${action.amount.currency.toUpperCase()}` } : {}),
    ...(action.why ? { why: action.why } : {}), ...(note ? { note } : {}) };
}

/** “Always allow …” as the card's place reads: a site by its host, an app “in Gmail”, an item by its name. */
function hereLabel(action: Action): string {
  const place = action.place!;
  if (place.kind === 'app') return `Always allow this in ${appPlaceName(place.key)}`;
  if (place.kind === 'item') return `Always allow ${action.resource?.label ? `“${action.resource.label}”` : 'this item'}`;
  if (place.kind === 'merchant') return `Always allow ${place.key}`;
  return action.kind === 'open' ? `Always allow ${place.key}` : `Always allow this on ${place.key}`;
}

/**
 * The card's "Always ▾" (person-only; the caller hides it on an Authorizer's card and from agents).
 * Each is offered only when it would change something for this action: a stricter task field
 * or another person's limits would still ask, so none is offered then.
 */
export function shortcutsFor(settings: AutonomySettings, action: Action, authorizerChosen: boolean, input?: Pick<JudgeInput, 'taskChain' | 'sharing'>): Shortcut[] {
  if (input?.sharing) return [];
  if (input?.taskChain && strictness(input.taskChain[action.row]) > 0) return [];
  const out: Shortcut[] = [];
  // Only a place an exception can name (placeKeyProblem): never a button its route then refuses.
  if (action.place && !placeKeyProblem({ kind: action.place.kind, key: action.place.key.toLowerCase() })) out.push({ kind: 'here', label: hereLabel(action) });
  const table = tableOf(settings);
  const looser = looserCell(action.row, table[action.row], authorizerChosen);
  if (looser) out.push({ kind: 'kind', label: `${ROW_LABELS[action.row]}: ${looser === 'do' ? 'always allow' : 'your Authorizer decides'}` });
  const next = nextPreset(settings.preset);
  // Never skipped: without an Authorizer, Delegated's entry says so and leads to choosing one.
  if (next && presetNeedsAuthorizer(next) && !authorizerChosen) out.push({ kind: 'preset', label: `${PRESET_LABELS[next]} needs an Authorizer · Choose…`, needsAuthorizer: true });
  else if (next) out.push({ kind: 'preset', label: `Switch to ${PRESET_LABELS[next]}`, preview: presetPreview(settings, next) });
  return out;
}

// ── loading ────────────────────────────────────────────────────────────────
export interface TaskInfo { id: string; params?: Record<string, unknown>; createdBy?: { kind: string; taskId?: string }; parentTaskId?: string }
export interface AutonomyDeps {
  tables: AutonomyTables;
  /** "What agents did as you": every outward allow is queued there (createAutonomy wires it). */
  actions?: AgentActions;
  /** decide()'s step 5 (createAutonomy wires it). */
  brake?: BurstBrake;
  /** A task's own Autonomy field (own value, its start record's, else Task defaults now) and the task that created it. */
  taskField(taskId: string): Promise<{ value?: TaskAutonomy; above?: string[] } | undefined>;
  /** The person's chosen Authorizer in an organization, if live. */
  authorizer(userId: string, organizationId: string): Promise<string | undefined>;
  /** What is left of a task's budget for one of its agents (none set: undefined, and Money's Do asks). */
  budget?(taskId: string, participant?: string): Promise<{ remaining: number; currency: string } | undefined>;
  /** What Money's Do already allowed a task (not yet a payment record), reserved atomically: the budget is cumulative. */
  ledger?: MoneyLedger;
}
export interface MoneyLedger {
  used(taskId: string, currency: string): Promise<number>;
  /** Add `minor` to what is used, unless that would pass `limit`; whether it did. */
  reserve(taskId: string, currency: string, minor: number, limit: number): Promise<boolean>;
}
const CHAIN_MS = 2_000;
const CHAIN_DEPTH = 12;
const ROOTS_KEPT = 10_000;
const ALL_ASK = Object.fromEntries(ROWS.map((row) => [row, 'ask'])) as Table;

export class Autonomy {
  private chains = new Map<string, { at: number; table?: Table; root: string }>();
  /** Each task's root, kept past its chain: who created a task, and whose sub-task it is, never change. */
  private roots = new Map<string, string>();
  private authorizers = new Map<string, { at: number; id?: string }>();
  constructor(readonly deps: AutonomyDeps) {}

  /** Drop a task's cached chain (its field changed). */
  forgetTask(taskId?: string) { if (taskId) this.chains.delete(taskId); else { this.chains.clear(); this.roots.clear(); } }
  forgetAuthorizer(userId?: string) { if (userId) for (const key of this.authorizers.keys()) { if (key.startsWith(`${userId}:`)) this.authorizers.delete(key); } else this.authorizers.clear(); }

  /** The task's field and every creating task's, row-wise strictest (undefined: none sets one). */
  async taskChain(taskId: string): Promise<Table | undefined> {
    return (await this.chainOf(taskId)).table;
  }

  /**
   * The task's chain: its strictest table, and its root — the topmost task above it (following the task that created
   * it, else the one it is a sub-task of), whose tree the burst brake counts as one.
   */
  async chainOf(taskId: string): Promise<{ table?: Table; root: string }> {
    const cached = this.chains.get(taskId);
    if (cached && Date.now() - cached.at < CHAIN_MS) return cached;
    // Every task above it: the one that created it and the one it is a sub-task of, theirs in turn, and so on.
    const tables: Array<Table | undefined> = [];
    const seen = new Set<string>([taskId]);
    const up = new Map<string, string>();
    let level = [taskId];
    for (let depth = 0; level.length; depth++) {
      // Deeper than it reads (or a fan too wide): every row asks — a limit it cannot see is never dropped.
      if (depth >= CHAIN_DEPTH || seen.size > CHAIN_DEPTH * 4) { tables.push(ALL_ASK); break; }
      const next: string[] = [];
      const fields = await Promise.all(level.map((id) => this.deps.taskField(id)));
      fields.forEach((field, i) => {
        tables.push(taskTable(field?.value));
        if (field?.above?.[0]) up.set(level[i]!, field.above[0]);
        for (const above of field?.above ?? []) if (!seen.has(above)) { seen.add(above); next.push(above); }
      });
      level = next;
    }
    let root = taskId;
    for (let hops = 0, next = up.get(root); next && hops < CHAIN_DEPTH; hops++, next = up.get(root)) root = next;
    const present = tables.filter((t): t is Table => !!t);
    const chain = { at: Date.now(), table: present.length ? strictestTable(...present) : undefined, root };
    this.chains.set(taskId, chain);
    if (this.roots.size >= ROOTS_KEPT) this.roots.clear();
    this.roots.set(taskId, root);
    return chain;
  }

  async authorizerOf(userId: string, organizationId: string): Promise<string | undefined> {
    const key = `${userId}:${organizationId}`;
    const cached = this.authorizers.get(key);
    if (cached && Date.now() - cached.at < CHAIN_MS) return cached.id;
    const id = await this.deps.authorizer(userId, organizationId).catch(() => undefined);
    this.authorizers.set(key, { at: Date.now(), id });
    return id;
  }

  /** The effective table of a task for its person (the console's "this task" view, a child's ceiling). */
  async effectiveTable(userId: string, taskId?: string): Promise<Table> {
    const settings = await this.deps.tables.get({ kind: 'user', id: userId });
    return strictestTable(tableOf(settings), taskId ? await this.taskChain(taskId) : undefined);
  }

  /**
   * The verdict for one action about to happen. `extra`: what the surface knows beyond the action
   * (the person's Stop, a pause, Sharing for someone else's task, an intent it found). An outward
   * allow (any row but Read) is counted by the burst brake (step 5) and logged in "What agents did
   * as you" before it is returned; Money's Do reserves its amount.
   */
  async decide(actor: Actor, action: Action, extra: Pick<JudgeInput, 'stopped' | 'paused' | 'sharing' | 'intent'> = {}): Promise<Verdict> {
    return this.run(actor, action, extra, true);
  }

  /** The verdict decide() would give, with no effect: nothing logged, counted or reserved (a browser's policy, a preview). */
  async evaluate(actor: Actor, action: Action, extra: Pick<JudgeInput, 'stopped' | 'paused' | 'sharing' | 'intent'> = {}): Promise<Verdict> {
    return this.run(actor, action, extra, false);
  }

  /**
   * An outward action that already happened (a surface reports it after the fact) while the table allowed it but the
   * task is in a spike: it is logged and counted for the brake all the same, never paused (the brake pauses what
   * follows). Anything the table would not allow is the surface's breach, not this. The log row's id, if logged.
   */
  async happened(actor: Actor, action: Action, extra: Pick<JudgeInput, 'stopped' | 'paused' | 'sharing' | 'intent'> = {}): Promise<string | undefined> {
    const verdict = await this.run(actor, action, extra, false);
    if (verdict.verdict !== 'allow' || !outwardAllow(action)) return undefined;
    const owner = action.owner?.userId ?? actor.personUserId!;
    const [settings, { root }] = await Promise.all([this.deps.tables.get({ kind: 'user', id: owner }), this.chainOf(actor.taskId)]);
    const counted = this.deps.brake ? await this.deps.brake.check(owner, actor, action.recipients, settings.burstBrake, { root, happened: true }) : { fresh: 0 };
    return this.log(owner, actor, action, verdict.via, 'fresh' in counted ? counted.fresh : 0, root);
  }

  /**
   * A use that is no outward action of its own but that the person must see (their item put into a task's environment
   * at turn start), which its surface has already granted: logged in "What agents did as you" whatever the table says
   * now (`via: 'approval'` where the table would ask: a person's "Allow for this task" granted it), never counted by the
   * burst brake (the surface logs it once, not on every turn). Only a block is not logged (no surface grants one).
   * The log row's id, if logged.
   */
  async used(actor: Actor, action: Action, extra: Pick<JudgeInput, 'stopped' | 'paused' | 'sharing' | 'intent'> = {}): Promise<string | undefined> {
    const verdict = await this.run(actor, action, extra, false);
    if (verdict.verdict === 'block') return undefined;
    const owner = action.owner?.userId ?? actor.personUserId!;
    // (No tree root: the brake's window, re-read from the log after a restart, counts only rows with one.)
    return this.log(owner, actor, action, verdict.verdict === 'allow' ? verdict.via : 'approval', 0, '');
  }

  private log(owner: string, actor: Actor, action: Action, via: Extract<Verdict, { verdict: 'allow' }>['via'] | 'approval', fresh: number, root: string): string | undefined {
    return this.deps.actions?.record({ personId: owner, taskId: actor.taskId, rootId: root, organizationId: actor.organizationId, surface: action.surface,
      row: action.row, ...(action.place ? { place: action.place.key } : {}), what: action.what, ...(action.amount ? { amount: action.amount } : {}),
      ...(action.recipients?.length ? { recipients: action.recipients } : {}), ...(fresh ? { fresh } : {}), via, by: actor.principal });
  }

  private async run(actor: Actor, action: Action, extra: Pick<JudgeInput, 'stopped' | 'paused' | 'sharing' | 'intent'>, acting: boolean): Promise<Verdict> {
    const owner = action.owner?.userId ?? actor.personUserId;
    if (!owner) return judge({ actor, action, owner, settings: undefined as never });
    const chained = this.chainOf(actor.taskId);
    const [settings, { table: taskChain, root }, authorizer] = await Promise.all([
      this.deps.tables.get({ kind: 'user', id: owner }),
      chained,
      this.authorizerOf(owner, actor.organizationId),
      // The brake's count of the task's tree (when the action may be counted), read beside them: at once when its root is
      // known from before (a root never changes), else as soon as the chain names it.
      acting && outwardAllow(action) && this.deps.brake
        ? (this.roots.has(actor.taskId) ? this.deps.brake.prime(owner, this.roots.get(actor.taskId)!) : chained.then((chain) => this.deps.brake?.prime(owner, chain.root)))
        : undefined,
    ]);
    const left = action.row === 'money' && this.deps.budget ? await this.deps.budget(actor.taskId, actor.participant).catch(() => undefined) : undefined;
    const used = left && this.deps.ledger ? await this.deps.ledger.used(actor.taskId, left.currency) : 0;
    const budget = left ? { ...left, remaining: Math.max(0, left.remaining - used) } : undefined;
    // A page's totals stand for the amount when the surface knew none (a `$` read in the budget's own currency).
    if (action.row === 'money' && !action.amount && action.intent?.totals) {
      const amount = pageAmount(action.intent.totals, budget?.currency);
      if (amount) action = { ...action, amount };
    }
    const input: JudgeInput = { actor, action, owner, settings, ...(taskChain ? { taskChain } : {}), ...(authorizer ? { authorizer } : {}),
      ...(budget ? { budget } : {}), ...extra };
    const verdict = judge(input);
    if (!acting || verdict.verdict !== 'allow' || !outwardAllow(action)) return verdict;
    // 5. The burst brake: a task whose tree is in a spike waits on its one card (counted per tree: brake.ts).
    let counted: { fresh: number; at: number } | undefined;
    if (this.deps.brake) {
      const checked = await this.deps.brake.check(owner, actor, action.recipients, settings.burstBrake, { root });
      if ('pause' in checked) return judge({ ...input, brake: checked.pause });
      counted = checked;
    }
    // Money's Do on the step that commits it: reserved against the budget at once, so the next payment sees it spent
    // (a card's fields, before its Pay, reserve nothing; an approved intent is a payment record already). Refused for
    // the budget, it does not happen: its count is taken back.
    // (A payment request is its own reservation: the spend surface's budget counts it, so the ledger never does.)
    if (action.row === 'money' && verdict.via !== 'intent' && action.amount && left && this.deps.ledger && action.surface !== 'spend'
      && action.intent?.commits !== false && !(await this.deps.ledger.reserve(actor.taskId, left.currency, action.amount.minor, left.remaining))) {
      if (counted) await this.deps.brake!.uncount(owner, root, counted.at, counted.fresh);
      return judge({ ...input, budget: { ...left, remaining: 0 } });
    }
    // The log's writes far behind (a stalled database): wait for room rather than grow the backlog (actions.ts PENDING_MAX).
    if (this.deps.actions?.full) await this.deps.actions.room();
    const logged = this.log(owner, actor, action, verdict.via, counted?.fresh ?? 0, root);
    return logged ? { ...verdict, logged } : verdict;
  }
}

export type { Preset };
