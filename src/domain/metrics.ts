/**
 * Operational metrics (wiki features/metrics): what an organization's work
 * did — tasks started, landed, cancelled and failed, agent turns restarted,
 * setup failures and why, computers resized, CI failures by whose they were,
 * spend per landed task — and the thresholds that wake its CEO when one of
 * them goes wrong. Pure: names, classifiers, rule defaults and their
 * evaluation. The projector that writes the rollups and the report that reads
 * them are src/platform/metrics.ts.
 */

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

/** Every metric the ledger records, with what its `dim` holds. */
export const METRICS = {
  'task.started': 'none',
  /** A task stopping on an error for someone to fix, once per episode, whatever came of it. dim: the stage it stopped in.
   * Not an outcome: a task's outcome (landed, failed, cancelled) is `metric_outcomes`, one row per task (taskOutcome). */
  'task.stopped': 'stage',
  /** dim: the cause (SETUP_CAUSES). */
  'setup.failed': 'cause',
  /** A setup run that made the task's computer ready (wiki features/metrics § Setup time). value: ms from its start to the computer ready. dim: setup | restore. */
  'setup.time': 'run',
  /** Every setup run that ended (ready, failed or stopped). value: ms of it a computer was running or being started (setupMachineMs). dim: setup | restore. */
  'setup.machine': 'run',
  /** One phase of a setup run that ended. value: ms. dim: the phase (SETUP_PHASES). */
  'setup.phase': 'phase',
  /** One per admitted agent-turn attempt. dim: the model. */
  'turn.attempt': 'model',
  /** An attempt after the first: the turn was killed, lost or crashed and resumed. dim: the model. */
  'turn.restarted': 'model',
  /** The restarts a release of tavya caused (the attempt before ran in a process of the previous release), also in `turn.restarted`.
   * Reported, never read as a regression by the restarts rule. dim: the model. */
  'turn.restarted-by-deploy': 'model',
  /** Why each restart ran (src/domain/turn-admission.ts restartLabel): deploy, restart, failure:tools|auth|sandbox|other|unknown.
   * A restart whose attempt before recorded nothing has none (read as "unknown": restarts less these). dim: the cause. */
  'turn.restart-cause': 'cause',
  /** dim: what grew (memory, disk, cpu), else "smaller". */
  'world.resized': 'what',
  /** A turn its model provider failed (`turn.model-failure`, wiki features/metrics § Model failures), once per event.
   * value: the requests the provider dropped in it. dim: modelFailureDim (kind, context bucket, effort, harness, model). */
  'model.failure': 'failure',
  /** dim: infrastructure | shared | own (src/integrations/ci-triage.ts). */
  'ci.failure': 'class',
  /** dim: why it was rerun. */
  'ci.rerun': 'reason',
  /** value: ms a pull request waited for a failure it shares with its target. */
  'ci.waited': 'none',
  /** value: ms a default branch's CI workflow stayed red (branchCiRun). dim: the workflow. */
  'ci.red': 'workflow',
  /** Automation tips (wiki features/automation-tips), each once per person and moment. dim: the kind (approve | review | answer);
   * a click also names its link (`review:project`). Shown counts only tips with a link the person could act on. */
  'tip.shown': 'kind',
  'tip.clicked': 'kind',
  'tip.dismissed': 'kind',
  'tip.muted': 'kind',
  /** A release of tavya reached this installation (organization `*`). */
  deploy: 'none',
  /** value: micro-dollars. dim: the model / the role / the provider. */
  'cost.model': 'model',
  'cost.role': 'role',
  'cost.compute': 'provider',
} as const;
export type MetricName = keyof typeof METRICS;

/** The longest `dim` kept: no long text in any index. */
export const DIM_MAX = 60;
export const boundedDim = (value: unknown, max = DIM_MAX): string => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
/** A metric whose dim joins several fields keeps more: a model failure names its model last (modelFailureDim). */
const DIM_LIMITS: Partial<Record<string, number>> = { 'model.failure': 120 };
/** A fact's dim as stored: no long text in any index. */
export const factDim = (metric: string, value: unknown): string => boundedDim(value, DIM_LIMITS[metric] ?? DIM_MAX);

// ── model failures ─────────────────────────────────────────────────────────

/** The task event a turn records when its model provider failed it (src/activities/core.ts). */
export const MODEL_FAILURE_EVENT = 'turn.model-failure';
/** provider-drop: the provider dropped its requests (5xx, 429, a dropped stream) and the turn was waited out;
 * provider-stuck: stopped, failing again at the same context size; no-progress: stopped by the no-progress guard. */
export const MODEL_FAILURE_KINDS = ['provider-drop', 'provider-stuck', 'no-progress'] as const;
export type ModelFailureKind = typeof MODEL_FAILURE_KINDS[number];
export interface ModelFailure { kind: ModelFailureKind; context: string; effort: string; harness: string; model: string }

/** A conversation's size as a 100K-token bucket ('600K' holds 600,000–699,999), '' when unknown. */
export function contextBucket(tokens: unknown): string {
  const n = Number(tokens);
  return Number.isFinite(n) && n > 0 ? `${Math.floor(n / 100_000) * 100}K` : '';
}

/** One `model.failure` fact's dim: the short fields first, so a long model name is what DIM_MAX cuts. */
export function modelFailureDim(payload: Record<string, unknown>): string | undefined {
  const kind = String(payload.kind ?? '');
  if (!(MODEL_FAILURE_KINDS as readonly string[]).includes(kind)) return undefined;
  const field = (value: unknown) => String(value ?? '').replace(/[|\s]+/g, '').slice(0, 80);
  return factDim('model.failure', [kind, contextBucket(payload.context), field(payload.effort), field(payload.harness), field(payload.model)].join('|'));
}

export function parseModelFailureDim(dim: string): ModelFailure {
  const [kind = '', context = '', effort = '', harness = '', model = ''] = dim.split('|');
  return { kind: kind as ModelFailureKind, context, effort, harness, model };
}

// ── what is not work ───────────────────────────────────────────────────────

/** The hourly production smoke check's tasks (scripts/smoke.mjs: `Smoke check <ISO minute>Z [revision]`):
 * made and cancelled within a minute, they are tavya checking itself, not the organization's work. */
const SMOKE_TITLE = /^Smoke check \d{4}-\d\d-\d\dT\d\d:\d\dZ(?: [0-9a-f]{8})?$/;
export function syntheticTask(task: { title?: string }): boolean {
  return SMOKE_TITLE.test(String(task.title ?? ''));
}

// ── outcomes ───────────────────────────────────────────────────────────────

/**
 * What came of a task, as it stands now (wiki features/metrics § Outcomes):
 * one per task, so a task that failed, was retried and landed counts once, as
 * landed, and a failure counts only while the task is still failed.
 *
 * - `landed`: it reached Done — with a merged pull request (`pr`) or as a
 *   report without one (`report`), which is a successful outcome too.
 * - `failed`: it stopped and stayed stopped: status `failed` (dim: the stage),
 *   or cancelled while stopped on an error (`abandoned`: given up after failing).
 * - `cancelled`: cancelled while working or waiting normally — a decision by a
 *   person or an agent acting for one (`decided`), not a failure of the work;
 *   outside the landed share.
 * - `open`: no outcome yet (`working`, or `stuck` while stopped on an error for
 *   someone to fix); outside the landed share until it ends.
 */
export const TASK_OUTCOMES = ['landed', 'failed', 'cancelled', 'open'] as const;
export type TaskOutcome = typeof TASK_OUTCOMES[number];

export function taskOutcome(view: { status: string; stage: string; stopped: boolean; withPr: boolean },
  before: { outcome?: TaskOutcome; dim?: string; stopped?: boolean } = {}): { outcome: TaskOutcome; dim: string } {
  // Done is final: nothing after it unlands a task.
  if (before.outcome === 'landed') return { outcome: 'landed', dim: before.dim ?? (view.withPr ? 'pr' : 'report') };
  if (view.status === 'done') return { outcome: 'landed', dim: view.withPr ? 'pr' : 'report' };
  if (view.status === 'cancelled') {
    // A cancellation repeated by later views keeps what the first one decided.
    if (before.outcome === 'cancelled' || (before.outcome === 'failed' && before.dim === 'abandoned')) return { outcome: before.outcome, dim: before.dim! };
    return before.stopped || before.outcome === 'failed' ? { outcome: 'failed', dim: 'abandoned' } : { outcome: 'cancelled', dim: 'decided' };
  }
  if (view.status === 'failed') return { outcome: 'failed', dim: view.stage || 'failed' };
  return { outcome: 'open', dim: view.stopped ? 'stuck' : 'working' };
}

/** Landed ÷ (landed + failed): cancellations decided by people and open tasks are not outcomes of the work. */
export function landedShare(counts: { landed: number; failed: number }): number | null {
  const all = counts.landed + counts.failed;
  return all ? counts.landed / all : null;
}

/** A period of UTC days ending today (today included) and as many before: the report's and every weekly rule's windows. */
export function periodOf(now: number, days: number) {
  const today = Math.floor(now / DAY_MS);
  const firstDay = today - days + 1, previousFirst = firstDay - days;
  return { today, firstDay, previousFirst, from: firstDay * DAY_MS, previousFrom: previousFirst * DAY_MS, end: (today + 1) * DAY_MS };
}

// ── the default branch's CI ───────────────────────────────────────────────

/**
 * Which completed runs on a repository's default branch say whether the
 * branch is red: its CI, i.e. `push` runs, and `schedule` runs of a workflow
 * that also runs on push (a CI workflow on a timer; a schedule-only workflow
 * such as a production check watches something else). A `workflow_dispatch`
 * run is someone releasing or deploying by hand (a store upload, a deploy):
 * its failure is reported as a release run failing, never as the branch red,
 * and never holds a landing. `workflow_run` and the rest follow other runs.
 */
export function branchCiRun(event: string, workflowRunsOnPush: boolean): 'ci' | 'release' | undefined {
  if (event === 'push') return 'ci';
  if (event === 'schedule') return workflowRunsOnPush ? 'ci' : undefined;
  if (event === 'workflow_dispatch') return 'release';
  return undefined;
}

// ── setup failures ─────────────────────────────────────────────────────────

export const SETUP_CAUSES = {
  credit: 'Out of compute credit',
  capacity: 'No computer free (provider full)',
  disk: 'Out of disk',
  clone: 'Could not clone a repository',
  branch: 'The task’s branch does not exist',
  restore: 'Could not restore data or a checkpoint',
  install: 'An install or setup command failed',
  credentials: 'A login, secret or permission was missing',
  provider: 'The computer provider failed',
  timeout: 'Setup ran out of time',
  other: 'Something else',
} as const;
export type SetupCause = keyof typeof SETUP_CAUSES;

const SETUP_RULES: Array<[SetupCause, RegExp]> = [
  ['credit', /\bOut of (?:credits|compute)\b|compute credit|spending (?:cap|limit)/i],
  ['disk', /\bout of disk\b|no space left on device|disk (?:is )?full|ENOSPC/i],
  ['capacity', /\bare in use\b|no (?:free )?(?:computer|machine|sandbox)|capacity|rate limit|too many (?:sandboxes|machines|requests)|quota/i],
  ['branch', /branch "[^"]*" does not exist|no such branch|couldn't find remote ref|unknown revision/i],
  ['clone', /\bclone\b|could not read from remote|repository not found|fetch-pack|git (?:fetch|checkout) failed|remote: /i],
  ['restore', /\brestore|checkpoint|restic|resource (?:revision|snapshot)/i],
  ['credentials', /\bcredential|secret|permission denied|unauthori[sz]ed|forbidden|\b40[13]\b|sign(?:ed)? in|login|token (?:expired|invalid)/i],
  ['timeout', /timed? ?out|deadline exceeded|took longer than/i],
  ['install', /\b(?:install|setup|boot) (?:command|hook|script)|npm (?:ci|install)|pip install|apt-get|exit(?:ed)? (?:with )?code [1-9]|command failed/i],
  ['provider', /\be2b\b|daytona|sandbox|hetzner|fly\.io|\baws\b|google cloud|provider|envd|handshake/i],
];

/** Why setup failed, from the error it stopped with. */
export function setupCause(error: unknown): SetupCause {
  const text = String(error ?? '');
  if (!text.trim()) return 'other';
  return SETUP_RULES.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other';
}

// ── setup time ─────────────────────────────────────────────────────────────

/** The task event a setup run writes when it ends (src/world/setup-log.ts SetupLog.summarize). */
export const SETUP_ENDED_EVENT = 'setup.ended';

/** What one setup run took: written once, when it ends — the record the metrics read, never the steps. */
export interface SetupSummary {
  /** `setup`: making the task's computer; `restore`: bringing it back from its checkpoint. */
  run: 'setup' | 'restore';
  turnId: string;
  outcome: 'completed' | 'failed' | 'stopped';
  startedAt: number;
  endedAt: number;
  /** From the run's start (the computer asked for) to its end (ready for the agent, failed or stopped). */
  ms: number;
  /** `ms` less the phases with no computer of the task's running yet (SETUP_WAITING_PHASES). */
  machineMs: number;
  /** ms per phase key; a key seen twice (each setup command) adds up. */
  phases: Record<string, number>;
}

/** Setup's phases, by the key the code marks them with (src/world/setup-log.ts), as people read them. */
export const SETUP_PHASES: Record<string, string> = {
  pick: 'Picking a computer',
  start: 'Starting the computer',
  checkout: 'Checking out repositories',
  data: 'Restoring project data',
  files: 'Restoring its files',
  command: 'Setup commands',
  services: 'Starting services',
  'fork-wait': 'Waiting for the forked task',
  fork: 'Restoring the source task’s files',
  wait: 'Waiting for a machine',
};
/** Time any phase spent marked waiting for room (SetupLog.wait: a full provider, a runner queue), moved out of that phase. */
export const SETUP_WAIT_KEY = 'wait';
/** Time with no computer of the task's working: picking one, waiting for room in any phase, waiting for a forked task to pause. */
export const SETUP_WAITING_PHASES = ['pick', 'fork-wait', SETUP_WAIT_KEY] as const;
export const setupPhaseLabel = (key: string) => SETUP_PHASES[key] ?? key;

/** A run's machine time: all of it but the waiting phases. */
export function setupMachineMs(ms: number, phases: Readonly<Record<string, number>>): number {
  const waited = SETUP_WAITING_PHASES.reduce((sum, key) => sum + (Number(phases[key]) || 0), 0);
  return Math.max(0, Math.round(ms - waited));
}

/** A `setup.ended` payload as a summary; undefined when it is not one. */
export function parseSetupSummary(payload: Record<string, unknown>): SetupSummary | undefined {
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
  const ms = number(payload.ms), machineMs = number(payload.machineMs), startedAt = number(payload.startedAt), endedAt = number(payload.endedAt);
  const outcome = payload.outcome, run = payload.run === 'restore' ? 'restore' : 'setup';
  if (ms == null || startedAt == null || endedAt == null || typeof payload.turnId !== 'string' || !payload.turnId
    || (outcome !== 'completed' && outcome !== 'failed' && outcome !== 'stopped')) return undefined;
  const phases: Record<string, number> = {};
  if (payload.phases && typeof payload.phases === 'object')
    for (const [key, value] of Object.entries(payload.phases as Record<string, unknown>)) { const v = number(value); if (v != null && key) phases[key] = v; }
  return { run, turnId: payload.turnId, outcome, startedAt, endedAt, ms, machineMs: machineMs ?? setupMachineMs(ms, phases), phases };
}

/** A run as a summary, from what the steps of a run before `setup.ended` existed recorded (the history the ledger reads once). */
export function setupSummaryFromSteps(run: { turnId: string; title: string; outcome: string; startedAt: number; endedAt: number;
  phases: ReadonlyArray<{ step: string; startedAt: number; endedAt: number }> }): SetupSummary | undefined {
  const outcome = run.outcome === 'completed' || run.outcome === 'failed' || run.outcome === 'stopped' ? run.outcome : undefined;
  if (!outcome || !(run.endedAt >= run.startedAt)) return undefined;
  const phases: Record<string, number> = {};
  for (const phase of run.phases) {
    // Step ids are `<n>-<key>` (SetupLog.phase).
    const key = phase.step.replace(/^\d+-/, '');
    if (!key || phase.step === 'setup') continue;
    phases[key] = (phases[key] ?? 0) + Math.max(0, phase.endedAt - phase.startedAt);
  }
  const ms = run.endedAt - run.startedAt;
  return { run: run.title.startsWith('Restoring') ? 'restore' : 'setup', turnId: run.turnId.replace(/\/\d+$/, ''), outcome,
    startedAt: run.startedAt, endedAt: run.endedAt, ms, machineMs: setupMachineMs(ms, phases), phases };
}

// ── CI ─────────────────────────────────────────────────────────────────────

/** Whose a CI failure was, from the landing events that decided it (src/activities/core.ts ciFailureDecision). */
export const CI_CLASSES = {
  infrastructure: 'Infrastructure (a mirror, a download, the runner)',
  shared: 'Shared with the target branch or other branches',
  own: 'The task’s own change',
} as const;
export type CiClass = keyof typeof CI_CLASSES;

// ── thresholds ─────────────────────────────────────────────────────────────

/**
 * The rules that wake the organization's CEO (editable per organization,
 * GET|PUT /api/organizations/:id/metrics/thresholds). `factor`: how many times
 * the previous window's value counts as a rise; `min`: the least count that
 * can fire, so two events against one never wake anyone.
 */
export interface ThresholdRule {
  enabled: boolean;
  factor?: number;
  min?: number;
  hours?: number;
  /** The least rise, in minutes, that can fire (setupTime): ×1.5 of a few seconds is no news. */
  minutes?: number;
}
const RULE_FIELDS = ['factor', 'min', 'hours', 'minutes'] as const;
type RuleField = typeof RULE_FIELDS[number];
export const THRESHOLD_RULES = {
  restarts: { label: 'Agent turns restarted', tip: 'The share of agent-turn attempts that were restarts (a turn killed, lost or crashed and resumed) doubled against the 7 days before, or since the last deploy. Turns restarted by a tavya update are not counted.' },
  setupFailures: { label: 'Setup failures', tip: 'Setup failures per task started doubled against the 7 days before, or since the last deploy.' },
  projectSetup: { label: 'A project failing setup', tip: 'One project’s tasks failed setup this many times in the last hours.' },
  masterRed: { label: 'Default branch red', tip: 'A CI workflow has failed on the newest commit of a repository’s default branch for longer than this (push runs; manual release runs do not count).' },
  costPerLanded: { label: 'Cost per landed task', tip: 'Model and compute spend per landed task rose this much against the 7 days before.' },
  attentionPerTask: { label: 'People’s attention per task', tip: 'Times people had to step in, per landed task, rose this much against the 7 days before.' },
  attentionUnjudged: { label: 'Attention not judged', tip: 'At least this many times people stepped in, answered more than these hours ago, are still not judged avoidable or necessary: the model that judges them is failing.' },
  setupTime: { label: 'Setup time', tip: 'Computer time spent setting up (starting computers, checking out, restoring data, setup commands; not waiting for a machine) per task started rose this much, and by at least these minutes, against the 7 days before.' },
  successRate: { label: 'Landed share', tip: 'Of the tasks that ended, the share that landed (Done, with a pull request or as a report) rather than failed fell by this many points against the 7 days before. Each task counts once, by how it ended; cancellations and open tasks are left out.' },
} as const;
export type ThresholdRuleId = keyof typeof THRESHOLD_RULES;
export type Thresholds = Record<ThresholdRuleId, ThresholdRule>;

export const DEFAULT_THRESHOLDS: Thresholds = {
  restarts: { enabled: true, factor: 2, min: 5 },
  setupFailures: { enabled: true, factor: 2, min: 3 },
  projectSetup: { enabled: true, min: 3, hours: 24 },
  masterRed: { enabled: true, hours: 2 },
  costPerLanded: { enabled: true, factor: 1.5, min: 10 },
  attentionPerTask: { enabled: true, factor: 1.5, min: 10 },
  attentionUnjudged: { enabled: true, min: 5, hours: 6 },
  // `min`: tasks started in each week; `minutes`: the least rise per task (wiki features/metrics § Setup time).
  // 20, not 10: at 10, 75 minutes of restores in one organization's quiet week (10 tasks started) would have fired (wiki § Setup time).
  setupTime: { enabled: true, factor: 1.5, min: 20, minutes: 5 },
  // `factor` here is points of share (0.2 = 20 points).
  successRate: { enabled: true, factor: 0.2, min: 10 },
};

/** An organization's saved rules over the defaults; anything malformed is the default. */
export function normalizeThresholds(saved: unknown): Thresholds {
  const input = saved && typeof saved === 'object' ? saved as Record<string, unknown> : {};
  const out = {} as Thresholds;
  for (const id of Object.keys(DEFAULT_THRESHOLDS) as ThresholdRuleId[]) {
    const base = DEFAULT_THRESHOLDS[id];
    const given = input[id] && typeof input[id] === 'object' ? input[id] as Record<string, unknown> : {};
    const positive = (key: RuleField) => {
      const value = Number(given[key]);
      return base[key] != null && Number.isFinite(value) && value > 0 && value <= 1e6 ? value : base[key];
    };
    out[id] = {
      enabled: typeof given.enabled === 'boolean' ? given.enabled : base.enabled,
      ...(base.factor != null ? { factor: positive('factor') } : {}),
      ...(base.min != null ? { min: Math.round(positive('min')!) } : {}),
      ...(base.hours != null ? { hours: positive('hours') } : {}),
      ...(base.minutes != null ? { minutes: positive('minutes') } : {}),
    };
  }
  return out;
}

/** Check a PUT body: only known rules and fields, each in range. */
export function thresholdProblems(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return ['send {"<rule>": {"enabled", "factor", "min", "hours", "minutes"}}'];
  const problems: string[] = [];
  for (const [id, value] of Object.entries(body as Record<string, unknown>)) {
    if (!(id in DEFAULT_THRESHOLDS)) { problems.push(`unknown rule "${id}" (${Object.keys(DEFAULT_THRESHOLDS).join(', ')})`); continue; }
    if (!value || typeof value !== 'object') { problems.push(`${id} must be an object`); continue; }
    const base = DEFAULT_THRESHOLDS[id as ThresholdRuleId];
    for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'enabled') { if (typeof field !== 'boolean') problems.push(`${id}.enabled must be true or false`); continue; }
      if (!(RULE_FIELDS as readonly string[]).includes(key) || base[key as RuleField] == null) { problems.push(`${id} has no "${key}"`); continue; }
      if (typeof field !== 'number' || !Number.isFinite(field) || field <= 0) problems.push(`${id}.${key} must be a positive number`);
    }
  }
  return problems;
}

/** What one rule saw: whether it fires, in numbers a reader can check. */
export interface RuleFinding {
  rule: ThresholdRuleId;
  /** '' for the organization; a project or a repository/workflow for scoped rules. */
  scope: string;
  projectId?: string;
  firing: boolean;
  /** One line with the numbers. */
  summary: string;
  value: number | null;
  previous: number | null;
  examples: string[];
  /** How each example ended, by task id ("failed in Do"): shown beside its link. */
  notes?: Record<string, string>;
}

/** Two windows' counts for a rate rule. */
export interface RateWindows {
  now: { count: number; base: number };
  previous: { count: number; base: number };
  /** The same since the last deploy, against as long before it. */
  sinceDeploy?: { at: number; now: { count: number; base: number }; previous: { count: number; base: number } };
}

const rate = (window: { count: number; base: number }) => (window.base > 0 ? window.count / window.base : null);

/** P(X ≥ k) for X ~ Poisson(λ). */
export function poissonTail(k: number, lambda: number): number {
  if (k <= 0) return 1;
  let term = Math.exp(-lambda), below = 0;
  for (let i = 0; i < k; i++) { below += term; term *= lambda / (i + 1); }
  return Math.max(0, 1 - below);
}
/** How unlikely a rise must be by chance before a rule believes it. */
export const SIGNIFICANCE = 0.01;
const pct = (value: number | null) => (value == null ? '—' : `${(value * 100).toFixed(1)} %`);

/** A rate that doubled (×factor): this window's rate against the previous one's, with at least `min` events. */
export function rateRose(windows: RateWindows, rule: ThresholdRule, words: { count: string; base: string }):
  { firing: boolean; summary: string; value: number | null; previous: number | null } {
  const factor = rule.factor ?? 2, min = rule.min ?? 1;
  const check = (now: { count: number; base: number }, previous: { count: number; base: number }) => {
    const a = rate(now), b = rate(previous);
    // Doubled, with enough of it, and not by chance: as many at the old rate
    // (half an event added to it, so a rise from nothing is weighed too) would be rarer than 1 in 100.
    const baseline = (previous.count + 0.5) / (previous.base + 1);
    const rose = a != null && now.count >= min && (b == null || b === 0 || a >= b * factor)
      && poissonTail(now.count, baseline * now.base) < SIGNIFICANCE;
    return { rose, a, b };
  };
  const week = check(windows.now, windows.previous);
  const deploy = windows.sinceDeploy ? check(windows.sinceDeploy.now, windows.sinceDeploy.previous) : undefined;
  const firing = week.rose || Boolean(deploy?.rose);
  const line = (label: string, now: { count: number; base: number }, a: number | null, b: number | null) =>
    `${label}: ${now.count} ${words.count} of ${now.base} ${words.base} (${pct(a)}) vs ${pct(b)} before`;
  const parts = [line('Last 7 days', windows.now, week.a, week.b)];
  if (deploy && windows.sinceDeploy) parts.push(line(`Since the deploy at ${new Date(windows.sinceDeploy.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    windows.sinceDeploy.now, deploy.a, deploy.b));
  return { firing, summary: parts.join('; '), value: deploy?.rose ? deploy.a : week.a, previous: deploy?.rose ? deploy.b : week.b };
}

/** A ratio that rose by `factor` (cost or attention per landed task), with at least `min` landed in each window. */
export function ratioRose(now: { amount: number; landed: number }, previous: { amount: number; landed: number }, rule: ThresholdRule,
  format: (value: number) => string): { firing: boolean; summary: string; value: number | null; previous: number | null } {
  const min = rule.min ?? 1, factor = rule.factor ?? 1.5;
  const a = now.landed ? now.amount / now.landed : null;
  const b = previous.landed ? previous.amount / previous.landed : null;
  const firing = a != null && b != null && b > 0 && now.landed >= min && previous.landed >= min && a >= b * factor;
  return { firing, value: a, previous: b,
    summary: `Last 7 days: ${a == null ? '—' : format(a)} per landed task (${now.landed} landed) vs ${b == null ? '—' : format(b)} (${previous.landed} landed) the 7 days before` };
}

/**
 * Setup machine time per task started that rose (setupTime): at least ×factor
 * and by at least `minutes` per task, with at least `min` tasks started in
 * each window. A window before setup time was recorded (`recorded` false)
 * says nothing: a week with no setups recorded is not a fast week.
 */
export function setupTimeRose(now: { machineMs: number; started: number; runs: number }, previous: { machineMs: number; started: number; runs: number; recorded: boolean },
  rule: ThresholdRule): { firing: boolean; summary: string; value: number | null; previous: number | null } {
  const factor = rule.factor ?? 1.5, min = rule.min ?? 20, floor = (rule.minutes ?? 5) * 60_000;
  const a = now.started ? now.machineMs / now.started : null;
  const b = previous.recorded && previous.started ? previous.machineMs / previous.started : null;
  const firing = a != null && b != null && now.started >= min && previous.started >= min && a >= b * factor && a - b >= floor;
  const minutes = (ms: number | null) => (ms == null ? '—' : `${(ms / 60_000).toFixed(1)} min`);
  const hours = (ms: number) => `${(ms / 3_600_000).toFixed(1)} h`;
  return { firing, value: a == null ? null : a / 60_000, previous: b == null ? null : b / 60_000,
    summary: `Last 7 days: ${minutes(a)} of setup machine time per task started (${hours(now.machineMs)} over ${now.runs} setup run${now.runs === 1 ? '' : 's'}, ${now.started} tasks started) vs ${
      previous.recorded ? `${minutes(b)} (${previous.started} tasks started)` : '— (not recorded yet)'} the 7 days before` };
}

// ── the agent tool ─────────────────────────────────────────────────────────

export const METRICS_PERIODS = [1, 7, 30, 90] as const;

/** The API path the metrics_report tool reads (agent tools and /mcp alike). */
export function metricsReportPath(args: { organization_id?: unknown; days?: unknown; project_id?: unknown; incidents?: unknown } | undefined): string {
  const query = new URLSearchParams();
  if ((METRICS_PERIODS as readonly number[]).includes(Number(args?.days))) query.set('days', String(Number(args!.days)));
  if (args?.project_id) query.set('project', String(args.project_id));
  if (args?.incidents === 'all' || args?.incidents === 'open' || args?.incidents === 'none') query.set('incidents', String(args.incidents));
  const q = query.toString();
  return `/api/organizations/${encodeURIComponent(String(args?.organization_id ?? ''))}/metrics${q ? `?${q}` : ''}`;
}

export const METRICS_REPORT_DESCRIPTION = 'Operational metrics of the organization (optionally one project): tasks started, and how the tasks that ended did — each task once, by its final outcome: landed (a merged pull request or a report), failed (still failed, or cancelled while stopped), cancelled by decision — the landed share (landed ÷ landed + failed), tasks still open, and stops (each time a task stopped on an error, whatever came of it); median and p90 time to land; agent turns restarted (and how many of them a deploy of tavya restarted; restartsByCause splits them: deploy, restart, failure:tools / auth / sandbox / other, unknown); setup failures by cause; turns a model provider failed (modelFailures: provider-drop waited out, provider-stuck stopped at the same context size, no-progress stopped by the guard; by context bucket, effort, harness and model, with the requests dropped); setup time (median and p90 from the computer asked for to ready, machine time in all and per task started, time by phase with the slowest, projects by setup time); computers resized; CI failures by whose they were (infrastructure, shared with the target branch, the task\'s own), reruns, time pull requests waited on a red target, default branches whose CI is red now (push runs of the newest commit), release runs failing (manual dispatches, reported apart); model and compute spend per landed task, by project, model and role; people\'s attention per landed task; alerts: high and critical asks against how many a tavya page drew or sounded, a device notified, the device itself closed within 3 s, were tapped, or showed nowhere (receipts, kept 30 days). Each value with the previous period and the change; daily and weekly series; the threshold incidents open (or all, with incidents: "all"). Needs organization:read.';
