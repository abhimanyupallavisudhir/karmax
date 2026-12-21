/**
 * decide() — the one place that answers "may this agent do this for its
 * person now?" (wiki features/autonomy § decide()): allow | ask(decider) | block, in this order:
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
  cellAt, cellAtThing, looserCell, nextPreset, OWNER_DO_ROWS, presetNeedsAuthorizer, presetPreview, PRESET_LABELS, ROW_LABELS, ROWS, strictestTable, strictness, tableOf, taskTable,
  type ActionKind, type AutonomySettings, type Cell, type ExceptionCell, type Place, type Preset, type Row, type Table, type TaskAutonomy,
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
  /**
   * An organization's or a project's thing (phase 4: an organization or project card, vault item, app account, or
   * authority no person lends): judged by the organization's table and the task's project's (row-wise strictest) and
   * the task's own field — never by a person's table. `cell`: the thing's own setting (a vault item's policy), which
   * stands in for the row where those tables name no exception at it.
   */
  org?: { cell?: ExceptionCell };
}
/**
 * Who answers an ask. `organization`: the people with the authority over the thing (today's routing for it), or —
 * with `avatarId` — the organization's or project's judge first (an Authorizer cell where one approves requests).
 */
export type Decider = { kind: 'person'; userId: string } | { kind: 'authorizer'; avatarId: string; for: string }
  | { kind: 'organization'; organizationId: string; projectId?: string; avatarId?: string };
export type ShortcutKind = 'here' | 'kind' | 'preset';
/** A card's “Always ▾” entry; `needsAuthorizer`: not a switch but a link to choosing one (Profile → Autonomy). */
export interface Shortcut { kind: ShortcutKind; label: string; preview?: string; needsAuthorizer?: true }
export type Verdict =
  | { verdict: 'allow'; row: Row; via: 'table' | 'exception' | 'intent' | 'sharing'; spend?: string;
      /** Its row in "What agents did as you" (an outward allow): the surface names its inverse there (AgentActions.undoable). */
      logged?: string }
  | { verdict: 'ask'; row: Row; decider: Decider; card: { what: string; where?: string; amount?: string; why?: string; note?: string };
      shortcuts: Shortcut[]; noAuthorizer?: boolean; cause?: 'cell' | 'stale' | 'paused' | 'budget' | 'personOnly' | 'brake';
      /** An organization's thing: the table its “Always ▾” changes (the one that asks; none when the task's field does, or both do). */
      scope?: AutonomySettings['scope'];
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
  /** An organization's thing (`action.org`): the organization's table and the project's when it has one, and the judge that approves requests there. */
  org?: { tables: AutonomySettings[]; judge?: string };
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
  if (input.action.org) return judgeOrgCell(input);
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

/**
 * An organization's or a project's thing (phase 4; wiki features/autonomy § Organizations and projects): the
 * organization's table and the project's (row-wise strictest: a project never looser than its organization), at the
 * thing's place (its own setting standing in for the row), made stricter by the task's field and its chain. A person's
 * table never applies (lead's ruling, 2026-12-20): only their Stop all, and their burst brake on what is let go.
 * Cells: Do → allow (Money within the budget); Authorizer → the judge that approves requests there, else people;
 * Ask → the people with the authority (the judge skipped).
 */
function judgeOrgCell(input: JudgeInput): Verdict {
  const { action, actor } = input;
  const row = action.row;
  if (action.place?.category === 'tavya') return { verdict: 'block', row, reason: 'tavya itself is never open to agents', changedBy: 'tavya' };
  if (input.owner && (input.stopped || input.settings?.stopped)) return { verdict: 'block', row, reason: 'stopped', changedBy: input.settings?.stopped?.by || `user:${input.owner}`, cause: 'stopped' };
  let cell: ExceptionCell = 'do';
  let binding: AutonomySettings | undefined, tie = false;
  for (const table of input.org?.tables ?? []) {
    const at = cellAtThing(table, row, action.place, action.kind, action.org?.cell);
    if (!binding || strictness(at) > strictness(cell)) { cell = at; binding = table; tie = false; }
    else if (strictness(at) === strictness(cell) && strictness(at) > 0) tie = true;
  }
  if (cell === 'block') return { verdict: 'block', row, reason: `blocked ${placeName(action.place) ?? ''} by ${binding?.scope.kind === 'project' ? 'the project' : 'the organization'}`.replace(/ {2}/, ' '), changedBy: `${binding!.scope.kind}:${binding!.scope.id}` };
  const people = { kind: 'organization' as const, organizationId: actor.organizationId, ...(actor.projectId ? { projectId: actor.projectId } : {}) };
  if (action.personOnly) return { verdict: 'ask', row, decider: people, card: card(action, 'Only a person can answer this'), shortcuts: [], cause: 'personOnly' };
  if (input.paused) return { verdict: 'ask', row, decider: people, card: card(action, 'Agents of this task were paused'), shortcuts: [], cause: 'paused' };
  if (action.stale) return { verdict: 'ask', row, decider: people, card: card(action), shortcuts: [], cause: 'stale' };
  let effective: Cell = cell;
  const chained = !!input.taskChain && strictness(input.taskChain[row]) > strictness(cell);
  if (input.taskChain) effective = stricterCell(effective, input.taskChain[row]);
  if (effective !== 'do' && input.intent) return { verdict: 'allow', row, via: 'intent', ...(input.intent.spend ? { spend: input.intent.spend } : {}) };
  // “Always ▾” changes the one table that asks: none when the task's own field asks, or both tables do.
  const shortcuts = () => (!chained && !tie && binding ? orgShortcutsFor(binding, action, !!input.org?.judge) : []);
  const scope = !chained && !tie && binding ? { scope: binding.scope } : {};
  if (effective === 'do') {
    if (row === 'money') {
      const fits = action.amount && input.budget && input.budget.currency.toLowerCase() === action.amount.currency.toLowerCase()
        && action.amount.minor <= input.budget.remaining;
      // An amount the call doesn't name (an app's refund or payout): as the Authorizer cell decides — the judge, else people.
      if (!action.amount && input.org?.judge)
        return { verdict: 'ask', row, decider: { ...people, avatarId: input.org.judge }, card: card(action, 'The amount isn’t known'), shortcuts: [], cause: 'budget' };
      if (!fits) return { verdict: 'ask', row, decider: people, card: card(action, action.amount ? 'Beyond this task’s budget' : 'The amount isn’t known'), shortcuts: [], cause: 'budget' };
    }
    return { verdict: 'allow', row, via: binding && cell !== tableOf(binding)[row] ? 'exception' : 'table' };
  }
  if (effective === 'authorizer' && input.org?.judge)
    return { verdict: 'ask', row, decider: { ...people, avatarId: input.org.judge }, card: card(action), shortcuts: shortcuts(), cause: 'cell', ...scope };
  return { verdict: 'ask', row, decider: people, card: card(action), shortcuts: shortcuts(), cause: 'cell', ...scope };
}

/**
 * “Always ▾” on an organization's card, for the people who may change its table: never a Do on Security or Lending
 * (an owner sets that in the table itself, interactively: Decision 2), never Money's Authorizer.
 */
export function orgShortcutsFor(settings: AutonomySettings, action: Action, judge: boolean): Shortcut[] {
  const out: Shortcut[] = [];
  const ownerOnly = OWNER_DO_ROWS.includes(action.row);
  if (!ownerOnly && action.place && !placeKeyProblem({ kind: action.place.kind, key: action.place.key.toLowerCase() })) out.push({ kind: 'here', label: hereLabel(action) });
  const looser = looserCell(action.row, tableOf(settings)[action.row], judge);
  if (looser && !(looser === 'do' && ownerOnly)) out.push({ kind: 'kind', label: `${ROW_LABELS[action.row]}: ${looser === 'do' ? 'always allow' : 'the Approver decides'}` });
  const next = nextPreset(settings.preset);
  // A project's Full makes it run itself: Project settings' own step (with its confirmation), never a card's shortcut.
  if (next && !(settings.scope?.kind === 'project' && next === 'full')) out.push({ kind: 'preset', label: `Switch to ${PRESET_LABELS[next]}`, preview: presetPreview(settings, next) });
  return out;
}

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
  /** The judge that approves a project's requests (its own, else the organization's), if any: an organization's Authorizer cell. */
  judgeOf?(projectId: string): Promise<string | undefined>;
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
  private judges = new Map<string, { at: number; id?: string }>();
  /** Each task's person and project (an organization's thing's per-access lookups): they never change, so kept (bounded). */
  private origins = new Map<string, Promise<{ personUserId?: string; projectId?: string }>>();
  constructor(readonly deps: AutonomyDeps) {}

  /** Drop a task's cached chain (its field changed). */
  forgetTask(taskId?: string) { if (taskId) this.chains.delete(taskId); else { this.chains.clear(); this.roots.clear(); this.origins.clear(); } }

  /** The person a task acts for and its project, loaded once by `load` (a failed load is not kept). */
  taskOrigin(taskId: string, load: () => Promise<{ personUserId?: string; projectId?: string }>): Promise<{ personUserId?: string; projectId?: string }> {
    const kept = this.origins.get(taskId);
    if (kept) return kept;
    if (this.origins.size >= ROOTS_KEPT) this.origins.clear();
    const loading = load().catch((error) => { this.origins.delete(taskId); throw error; });
    this.origins.set(taskId, loading);
    return loading;
  }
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

  /** The judge deciding a project's requests (cached as an Authorizer is). */
  async judgeOf(projectId: string): Promise<string | undefined> {
    if (!this.deps.judgeOf || !projectId) return undefined;
    const cached = this.judges.get(projectId);
    if (cached && Date.now() - cached.at < CHAIN_MS) return cached.id;
    const id = await this.deps.judgeOf(projectId).catch(() => undefined);
    if (this.judges.size >= ROOTS_KEPT) this.judges.clear();
    this.judges.set(projectId, { at: Date.now(), id });
    return id;
  }
  forgetJudge(projectId?: string) { if (projectId) this.judges.delete(projectId); else this.judges.clear(); }

  /** The organization's table and its project's (when stored): what an organization's thing in that project is judged by. */
  async orgTables(organizationId: string, projectId?: string): Promise<AutonomySettings[]> {
    const [organization, project] = await Promise.all([this.deps.tables.get({ kind: 'organization', id: organizationId }),
      projectId ? this.deps.tables.getStored({ kind: 'project', id: projectId }) : undefined]);
    return project ? [organization, project] : [organization];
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
    if (action.org) return this.runOrg(actor, action, extra, acting);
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

  /**
   * An organization's or a project's thing: its tables, the task's chain and the judge, read together; the person the
   * task acts for only for their Stop all and, on an outward allow, their burst brake and their log (a spike is a
   * spike, whoever's thing it uses). A task acting for nobody: neither (no one to stop, count or tell).
   */
  private async runOrg(actor: Actor, action: Action, extra: Pick<JudgeInput, 'stopped' | 'paused' | 'sharing' | 'intent'>, acting: boolean): Promise<Verdict> {
    const person = actor.personUserId;
    const chained = this.chainOf(actor.taskId);
    const counts = acting && outwardAllow(action) && this.deps.brake && person;
    const [tables, settings, { table: taskChain, root }, judgeId] = await Promise.all([
      this.orgTables(actor.organizationId, actor.projectId),
      person ? this.deps.tables.get({ kind: 'user', id: person }) : undefined,
      chained,
      this.judgeOf(actor.projectId),
      counts ? (this.roots.has(actor.taskId) ? this.deps.brake!.prime(person, this.roots.get(actor.taskId)!) : chained.then((chain) => this.deps.brake?.prime(person, chain.root))) : undefined,
    ]);
    const left = action.row === 'money' && this.deps.budget ? await this.deps.budget(actor.taskId, actor.participant).catch(() => undefined) : undefined;
    const used = left && this.deps.ledger && action.surface !== 'spend' ? await this.deps.ledger.used(actor.taskId, left.currency) : 0;
    const budget = left ? { ...left, remaining: Math.max(0, left.remaining - used) } : undefined;
    const input: JudgeInput = { actor, action, owner: person, settings: settings as AutonomySettings, org: { tables, ...(judgeId ? { judge: judgeId } : {}) },
      ...(taskChain ? { taskChain } : {}), ...(budget ? { budget } : {}), ...extra };
    const verdict = judge(input);
    if (!acting || verdict.verdict !== 'allow' || !outwardAllow(action) || !person) return verdict;
    let counted: { fresh: number; at: number } | undefined;
    if (this.deps.brake) {
      const checked = await this.deps.brake.check(person, actor, action.recipients, settings!.burstBrake, { root });
      if ('pause' in checked) return judge({ ...input, brake: checked.pause });
      counted = checked;
    }
    if (this.deps.actions?.full) await this.deps.actions.room();
    const logged = this.log(person, actor, action, verdict.via, counted?.fresh ?? 0, root);
    return logged ? { ...verdict, logged } : verdict;
  }
}

export type { Preset };
