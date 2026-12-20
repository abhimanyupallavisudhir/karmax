/**
 * decide() — the one place that answers "may this agent do this for its
 * person now?" (wiki features/autonomy § decide; design planned/autonomy §
 * decide()): allow | ask(decider) | block, in this order:
 *
 * 1. Invariants no setting changes: tavya's own hosts and non-web addresses,
 *    the person's Stop, a block exception on the place, a paused task (the
 *    burst-brake path: one ask to resume), a browser whose policy is stale.
 * 2. Whose table: the owner of the thing used (a person's browser: theirs),
 *    else the task's person.
 * 3. The cell: the owner's table at the row, overridden by the most specific
 *    exception for the place, made stricter by the task's field and its
 *    creating task's (row-wise), and — when someone else's task uses the
 *    owner's thing — read through Sharing (`lending`, with Do read as Ask).
 * 4. Intent: an ask already allowed for this task and intent (a checkout's
 *    card, a spend the person approved) → allow.
 * 5. Burst brake (phase 3; the pause path works today).
 * 6. Cell → verdict: do → allow (Money only within the task's budget);
 *    authorizer → their Authorizer in this organization, else the person
 *    ("No Authorizer here · Choose one"); ask → the person.
 *
 * `judge` is pure; `Autonomy.decide` loads what it needs (≤ 3 cached rows).
 */
import {
  cellAt, looserCell, nextPreset, presetNeedsAuthorizer, presetPreview, PRESET_LABELS, ROW_LABELS, ROWS, strictestTable, strictness, tableOf, taskTable,
  type ActionKind, type AutonomySettings, type Cell, type Place, type Preset, type Row, type Table, type TaskAutonomy,
  placeKeyProblem,
} from '../../domain/autonomy.js';
import { appPlaceName } from '../../domain/app-catalogue.js';
import type { AutonomyTables } from './tables.js';
import { pageAmount } from './intents.js';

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
  | { verdict: 'allow'; row: Row; via: 'table' | 'exception' | 'intent' | 'sharing'; spend?: string }
  | { verdict: 'ask'; row: Row; decider: Decider; card: { what: string; where?: string; amount?: string; why?: string; note?: string };
      shortcuts: Shortcut[]; noAuthorizer?: boolean; cause?: 'cell' | 'stale' | 'paused' | 'budget' | 'personOnly' }
  | { verdict: 'block'; row: Row; reason: string; changedBy: string };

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
}

const placeName = (place?: Place) => place?.key;

/** Pure: the verdict for one action. */
export function judge(input: JudgeInput): Verdict {
  const { action, owner, settings } = input;
  const row = action.row;
  // 1. invariants
  if (action.place?.category === 'tavya') return { verdict: 'block', row, reason: 'tavya itself is never open to agents', changedBy: 'tavya' };
  if (action.place?.category === 'not-web') return { verdict: 'block', row, reason: 'only web pages (http and https)', changedBy: 'tavya' };
  if (!owner) return { verdict: 'block', row, reason: 'This task acts for nobody', changedBy: 'tavya' };
  if (input.stopped) return { verdict: 'block', row, reason: 'stopped', changedBy: `user:${owner}` };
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
  // 5. burst brake: phase 3 (`input.paused` above is its pause path).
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
const ALL_ASK = Object.fromEntries(ROWS.map((row) => [row, 'ask'])) as Table;

export class Autonomy {
  private chains = new Map<string, { at: number; table?: Table }>();
  private authorizers = new Map<string, { at: number; id?: string }>();
  constructor(readonly deps: AutonomyDeps) {}

  /** Drop a task's cached chain (its field changed). */
  forgetTask(taskId?: string) { if (taskId) this.chains.delete(taskId); else this.chains.clear(); }
  forgetAuthorizer(userId?: string) { if (userId) for (const key of this.authorizers.keys()) { if (key.startsWith(`${userId}:`)) this.authorizers.delete(key); } else this.authorizers.clear(); }

  /** The task's field and every creating task's, row-wise strictest (undefined: none sets one). */
  async taskChain(taskId: string): Promise<Table | undefined> {
    const cached = this.chains.get(taskId);
    if (cached && Date.now() - cached.at < CHAIN_MS) return cached.table;
    // Every task above it: the one that created it and the one it is a sub-task of, theirs in turn, and so on.
    const tables: Array<Table | undefined> = [];
    const seen = new Set<string>([taskId]);
    let level = [taskId];
    for (let depth = 0; level.length; depth++) {
      // Deeper than it reads (or a fan too wide): every row asks — a limit it cannot see is never dropped.
      if (depth >= CHAIN_DEPTH || seen.size > CHAIN_DEPTH * 4) { tables.push(ALL_ASK); break; }
      const next: string[] = [];
      for (const field of await Promise.all(level.map((id) => this.deps.taskField(id)))) {
        tables.push(taskTable(field?.value));
        for (const above of field?.above ?? []) if (!seen.has(above)) { seen.add(above); next.push(above); }
      }
      level = next;
    }
    const present = tables.filter((t): t is Table => !!t);
    const table = present.length ? strictestTable(...present) : undefined;
    this.chains.set(taskId, { at: Date.now(), table });
    return table;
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
   * The verdict for one action. `extra`: what the surface knows beyond the action
   * (the person's Stop, a pause, Sharing for someone else's task, an intent it found).
   */
  async decide(actor: Actor, action: Action, extra: Pick<JudgeInput, 'stopped' | 'paused' | 'sharing' | 'intent'> = {}): Promise<Verdict> {
    const owner = action.owner?.userId ?? actor.personUserId;
    if (!owner) return judge({ actor, action, owner, settings: undefined as never });
    const [settings, taskChain, authorizer] = await Promise.all([
      this.deps.tables.get({ kind: 'user', id: owner }),
      this.taskChain(actor.taskId),
      this.authorizerOf(owner, actor.organizationId),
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
    // Money's Do on the step that commits it: reserved against the budget at once, so the next payment sees it spent
    // (a card's fields, before its Pay, reserve nothing; an approved intent is a payment record already).
    // (A payment request is its own reservation: the spend surface's budget counts it, so the ledger never does.)
    if (verdict.verdict === 'allow' && action.row === 'money' && verdict.via !== 'intent' && action.amount && left && this.deps.ledger && action.surface !== 'spend'
      && action.intent?.commits !== false && !(await this.deps.ledger.reserve(actor.taskId, left.currency, action.amount.minor, left.remaining)))
      return judge({ ...input, budget: { ...left, remaining: 0 } });
    return verdict;
  }
}

export type { Preset };
