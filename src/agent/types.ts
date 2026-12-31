import { AgentActivity, AgentProfile, AgentRole, AgentWait, Message, Provider, ReviewInfo, SubTaskRequest, SubTaskResponse, RaiseToParent, ConfirmDecision } from '../domain/types.js';
import type { Transition } from '../resolve/transitions.js';
import { World } from '../world/types.js';

/** What one of a turn's endings replaced (wiki incidents/lessons, tavya-error
 *  bc2171db88797086). A turn ends one way: `open_pr` (finished, to Review) or
 *  `pause` (resume me later). Each replaces the other chosen earlier in the
 *  same turn, so the workflow never acts on an ending the agent moved past
 *  (a 24 h pause taken before a message, held an open_pr called after it). */
export interface TurnEnding {
  /** open_pr: the pause it replaced. */
  replacedWait?: AgentWait;
  /** pause: an open_pr it withdrew. */
  replacedOpenPr?: boolean;
}

/**
 * The provider-adapter interface (SPEC §7.1). A profile is translated by an
 * adapter into a concrete invocation. The agent runs ONE turn per activity
 * (SPEC §7.2); between turns only a session id is stored.
 */

/** Platform capabilities the agent reaches via the platform MCP, surfaced as tool calls. */
export interface PlatformToolContext {
  /** The task this turn belongs to (its world's handle id where absent). */
  taskId?: string;
  /** The role this turn's agent plays in it (a Reviewer is `confirm`). */
  role?: AgentRole;
  /** Who this agent is in its world (`<task id>:<participant>`): the jobs it
   *  starts are its own, and its pause answers for those alone. */
  agent?: string;
  /** The main agent's finish: declare that the completed, committed proposal
   *  is ready to publish and enter Review. This is deliberately distinct from
   *  merely ending a model turn or asking a human for input. A turn ends one
   *  way, the last its agent chose: this replaces a pause asked earlier in the
   *  turn, and says which (`replacedWait`), so the tool can tell the agent. */
  openPr(description?: string): void | TurnEnding | Promise<void | TurnEnding>;
  /** Optional structured completion summary; provider terminal success is authoritative. */
  signalCompletion(summary?: string): void | Promise<void>;
  /** Optionally attach terse, click-to-verify actions/outputs for the Review stage. */
  /** `remove` names earlier actions (by label, or open target) to take down. */
  createReviewInfo(info: ReviewInfo & { remove?: string[] }): void | Promise<void>;
  /** Spawn a child task the parent manages (branches off + merges back into the
   *  parent's world branch; the parent is its confirmer, SPEC §5.2/§5.3). A
   *  `draft` is saved at once, not started, and its task id returned. */
  /** A draft returns its task `id`; either says what the child gets of each data resource (`dataChoices`). */
  createSubTask(t: SubTaskRequest): void | SubTaskCreated | Promise<void | SubTaskCreated>;
  /** Parent-agent ONLY: answer a child that raised to you (open_pr/comment/retry/
   *  cancel; `confirm` is a replay-compatible alias). */
  respondToSubTask(r: SubTaskResponse): void | Promise<void>;
  /** Child-agent ONLY: raise a typed request UP to your parent (needs_info /
   *  needs_permission / needs_confirmation / blocked) and pause for its reply. */
  raiseToParent(r: RaiseToParent): void | Promise<void>;
  /** Parent-agent ONLY: pause your own work until your running sub-tasks settle (or
   *  one raises). Use when you have nothing to do but wait; otherwise just keep
   *  working — sub-tasks run in the background either way. */
  waitForSubtasks(): void | Promise<void>;
  /** End the turn and resume later: when the listed durable jobs exit, when a
   *  message arrives, or after `minutes` (the fallback), whichever is first.
   *  The last ending chosen stands: this replaces an `open_pr` called earlier
   *  in the turn (`replacedOpenPr`), or an earlier pause. */
  requestWait(wait: AgentWait): void | TurnEnding | Promise<void | TurnEnding>;
  /** A durable job was started this turn (see src/world/jobs.ts). */
  jobStarted(id: string): void | Promise<void>;
  /** Persist a reusable skill (content, freely editable; SPEC §4.4). */
  saveSkill(s: { name: string; content: string }): void | Promise<void>;
  /** Do-agent ONLY: partition this task's change across another branch, checked
   *  out beside the current one and landed as its own pull request (SPEC §11.1).
   *  Performed immediately so the agent can work in it during the SAME turn; the
   *  updated world handle rides back on the turn result for the workflow to adopt. */
  addCheckout(spec: import('../world/types.js').WorldCheckoutSpec): Promise<{ name: string; root: string; branch: string }>;
  /** Do-agent ONLY, tasks with several branches (software-dev ≥1.30): open
   *  one branch's pull request NOW (or update it to the branch's commit) and
   *  keep working. It is a sub-task that reviews and lands a snapshot of the
   *  branch; changes it needs come back to this agent. Refusals throw, with
   *  what to do instead. */
  shipBranch?(args: { name: string; title?: string; data?: boolean; description?: string }): Promise<{ childTaskId: string; branch: string; updated?: boolean }>;
  /** Resolve agent's structured verdict (RESOLVE-PLAN §3.2): a bounded recovery
   *  transition the workflow executes (resume/retryStage/gotoStage/parkUntil/escalate)
   *  instead of guessing. Also marks the resolve turn complete. */
  resolveDecision(t: Transition): void | Promise<void>;
  /** Confirm agent's structured verdict at the Review gate (SPEC §5.2): confirm /
   *  revise (back to Do with a comment) / reject (cancel). Ends the confirm turn. */
  confirmDecision(d: ConfirmDecision): void | Promise<void>;
  /** Request a payment against the budget lease (SPEC §7.6). Returns the outcome:
   *  granted (settled or authorization reserved) | needs_approval |
   *  needs_funding | denied. */
  requestSpend(args: { amount: number; merchant?: string; why?: string; cardName?: string; cardId?: string;
    /** What lapses if it waits, in minutes (wiki features/ask-loudness, rule 4): its approval rings critical while it lasts. */ expiresInMinutes?: number }): Promise<{
    status: 'granted' | 'needs_approval' | 'needs_funding' | 'denied' | 'released';
    reason?: string;
    transactionId?: string;
    shortfall?: number;
    requestId?: string;
    cardId?: string;
    /** The card is this person's own: they (or their Authorizer) decide what it asks. */
    ownerUserId?: string;
    fundingUrl?: string;
  }>;
  /** Fill a reserved Stripe virtual card into checkout fields over loopback CDP.
   * Card details remain in the trusted activity process and never enter model IO. */
  fillPaymentCard?(args: {
    requestId: string;
    selectors: import('../autonomy/card-fill.js').CardFillSelectors;
  }): Promise<{ filled: true; origin: string; masked: boolean }>;
  /** Call the capability-checked karmax gateway under this turn's scoped token. */
  platformRequest?(method: string, path: string, body?: unknown): Promise<unknown>;
  /** GET a file the gateway serves as bytes (a generated video), as a stream: no JSON answer limit applies. */
  platformDownload?(path: string): Promise<import('./platform-request.js').PlatformDownload>;
  /** POST a stream of bytes to the gateway (a release asset, an attachment; `options` a PATCH or more headers, as a
   *  resumable upload's parts need): no JSON body limit applies. */
  platformUpload?(path: string, body: AsyncIterable<Uint8Array>, size: number, contentType?: string,
    options?: import('./platform-request.js').PlatformUploadOptions): Promise<unknown>;
  /** Stream live output to the task's event log. For `assistant`, `text` is the
   *  whole text so far of the block being generated (never a bare delta), so an
   *  adapter may call this per token; the runtime coalesces publication. */
  emit(text: string, source?: 'assistant' | 'tool'): void;
  /** Publish a structured provider item for the durable conversation timeline. */
  emitActivity(activity: AgentActivity): void | Promise<void>;
  /** Called as soon as the provider session id is known (mid-turn), so the task can
   *  publish it immediately — the drawer then shows a live "fork this agent" command
   *  WHILE the turn runs, not only after it ends (RESOLVE-PLAN #3). Fire-once per id. */
  onSession?: (session: string) => void;
  /** Aborts when the task is cancelled mid-turn (SPEC §5.6): adapters pass this to
   *  fetch and check it between tool iterations so cancel takes effect at once. */
  signal?: AbortSignal;
  /** Called between tool iterations so Temporal delivers a pending cancellation. */
  heartbeat?: () => void;
  /** What the turn has spent so far, reported even when it then fails (a usage
   *  limit), so its tokens are metered like a completed turn's. */
  reportUsage?: (usage: AdapterTurn['usage']) => void;
  /** A live reading of the login's usage window (share used, 0..1), for the quota
   *  scheduler (wiki features/quota-scheduling). */
  reportQuota?: (reading: { window: 'session' | 'week'; utilization: number; resetsAt?: number }) => void;
  /** Pull follow-up messages that landed in the workflow AT OR AFTER `fromIndex`
   *  (a `msgs`-array index), so a streaming-capable adapter can inject them into the
   *  LIVE agent session mid-turn instead of waiting for the next turn (SPEC §5.6).
   *  Returns only genuine follow-ups (user/system), never the agent's own replies.
   *  Undefined when there is no live channel (a resumed retry, or a unit test with no
   *  workflow) — the adapter then just runs the snapshot it was given. */
  pullFollowUps?: (fromIndex: number) => Promise<Message[]>;
  /** This agent's key in a conversation of several agents (`do`, `agent-1`…):
   *  an adapter that must end its turn to hand over a follow-up does so only
   *  for one that calls it (`callsAgent`). Absent: a conversation of one agent. */
  participant?: string;
  /** Report the absolute `msgs` index delivered after injecting follow-ups, so the
   *  turn journal survives an interrupted attempt without re-sending them. */
  followUpsDelivered?(delivered: number): void;
  /** Subscribe to project-secret changes during this turn (added, rotated or
   *  disabled in project settings); `input.secretEnv` is already current when a
   *  listener runs. Absent without a live channel. Returns the unsubscribe. */
  onSecretEnvChange?(listener: () => void | Promise<void>): () => void;
}

/** See AdapterTurn.context. */
/** A session's size after a turn: its last main-loop request's input (cache
 *  included), whether the harness compacted it, and the model's context window
 *  when the harness says (Claude Code's modelUsage, Codex's tokenUsage, ACP's usage_update). */
export interface SessionContext { tokens?: number; compacted?: boolean; window?: number }

export interface TurnInput {
  profile: AgentProfile;
  world: World;
  /** Conversation so far; the agent acts on the latest user message(s). */
  messages: Message[];
  /** A session to continue (prior turn, SPEC §7.2) OR — with `fork` — to branch from. */
  session?: string;
  /** How many leading `messages` the resumed `session` already holds (delivered on
   *  prior turns). On resume the adapter sends only the delta after this boundary —
   *  the session carries the rest server-side, so re-sending it wastes tokens and
   *  folds the agent's own past replies back in as user input. Ignored on a fresh
   *  session / fork (the full transcript is sent). See `messagesToDeliver`. */
  deliveredMessages?: number;
  /** The conversation's size (tokens) at which its model provider already
   * failed it, with nothing finished since (so-arena#6): an OpenCode turn
   * stops at its first provider failure at this size instead of retrying it. */
  stuckContext?: number;
  /** A starting session's memory (wiki features/long-running): sent first,
   *  then only the messages after `deliveredMessages`. A long-running fresh
   *  session's (the old session held the rest), a briefed fork's, or that of a
   *  session handed only the newest part of a long conversation (§ Every
   *  session starts bounded). Set only with no `session`, or with `fork`. */
  briefing?: string;
  /** The task is in long-running mode: its sessions are replaced at a turn
   *  boundary by the mode's own rules (src/activities/long-running.ts), so an
   *  adapter that keeps its own conversation keeps it for as long as the
   *  mode's rules allow (the Messages loop: 1-hour prompt cache, no size
   *  renewal of its own; wiki features/long-running § Claude on an API key). */
  longRunning?: boolean;
  /** Fork `session` into a NEW session instead of continuing it (SPEC §10.5): the
   *  source is left untouched. Claude → `--fork-session`; Codex → resume a copied rollout. */
  fork?: boolean;
  /** A task without a computer whose model is a subscription login: the
   *  machine its login's CLI runs in this turn (a login sandbox, or on a
   *  self-hosted install the `none` world itself, i.e. this host). `world`
   *  stays the task's `none` world, which is what its tools see; the CLI is
   *  offered only tavya's platform tools (wiki features/computerless-tasks). */
  harnessWorld?: World;
  /** The `desktop` tool also reaches the screen of the person the task acts for (wiki features/person-computer-use):
   *  computer use on people's screens is rolled out to its organization. */
  personScreen?: boolean;
  /** Assembled system prompt (role template + bindings + instructions), snapshotted upstream. */
  systemPrompt: string;
  role: AgentRole;
  /** Who this agent is in its world: `<task id>:<participant>`. Several agents
   *  of one login may work in one world at once (a task's Do agent and its pull
   *  request's Reviewer, a Responder, an @-called agent); a cloud world's launcher
   *  stops only this agent's earlier process (remoteAgentProcessFiles). Absent:
   *  the turn's task and role. */
  agent?: string;
  /** The workflow resumes this agent after it pauses (`pause`, a job it waits
   *  for, `wait_for_subtasks`): every agent of a shared conversation
   *  (software-dev ≥1.27). Absent: only the Do agent — the one-shot steps of
   *  older runs (a legacy Merge or Resolve turn, a pre-1.27 Reviewer or
   *  Responder) end with their turn, so a pause there would wait for nothing. */
  resumable?: boolean;
  /** Max tool/agent iterations for this turn. */
  maxTurns?: number;
  /** Credentials resolved JIT by the broker (never journaled); preferred over env. */
  resolvedAuth?: {
    apiKey?: string; configHome?: string; oauthToken?: string;
    /** OpenCode options for the model on this key: the provider routing tavya's
     *  included model requires (wiki features/included-model). */
    modelOptions?: Record<string, unknown>;
    /** Claude Code or Codex through a model gateway (wiki features/model-gateways):
     *  the harness's model requests go to `baseUrl` with `apiKey` — OpenRouter's
     *  endpoint and the organization's key, or tavya's proxy and a token for
     *  this turn — for `model` as the gateway names it; `env` adds the harness's
     *  own settings (Claude Code's model aliases). `configHome` is then a home
     *  with no login in it. */
    gateway?: import('./model-gateways.js').GatewayAuth;
  };
  /** Extra env for the agent subprocess, resolved JIT (never journaled) — e.g. the
   *  git profile's GIT_SSH_COMMAND / GH_TOKEN (wiki plans/PLAN-git-config §4B), so an agent
   *  that pushes or runs `gh` does so as the project's git account. */
  extraEnv?: Record<string, string>;
  /** Concurrent agents, remote worlds: the harness starts through this
   * (`[agent-ns, spec]`, src/world/agent-namespace.ts), in a mount namespace
   * where the other agents' trees are read only. */
  launchWrapper?: string[];
  /** Environment-shaped project secrets and per-world service endpoints, resolved
   *  JIT from resource leases/credential handles. Available only to work commands,
   *  never to the harness runtime or model authentication. Values are never
   *  stored in a world handle or Temporal history. The runtime keeps this record
   *  current in place mid-turn: read it at use time, never cache a copy. */
  secretEnv?: Record<string, string>;
  /** MCP servers the workflow gives its agents, beyond the platform baseline (SPEC §7.5). */
  agentMcp?: import('../contrib/manifests.js').AgentMcpServer[];
  /** Start the turn even if some of its MCP tools fail to start, telling the
   *  agent which are missing. Set on a retry: the first attempt fails as
   *  `AgentToolsUnavailable` (often only a busy machine), the next carries on
   *  without what still will not start rather than stopping the task. */
  toolsOptional?: boolean;
  /** The organization's model allow-list (absent or empty: any model). A
   *  harness that chooses the model itself (Codex's login default, or the one
   *  replacing a model the login no longer offers) chooses among these. */
  allowedModels?: readonly string[];
}

/** When no turn cap is set, agents run "unlimited" — this is only a runaway
 *  backstop so an infinite tool-loop can't burn unbounded spend. */
export const RUNAWAY_BACKSTOP = 1000;

export interface AdapterTurn {
  /**
   * A provider adapter may return only after observing the provider's verified
   * successful terminal event.  Interrupted, cancelled, failed, truncated, and
   * transport-ended turns throw instead, even when they produced partial text.
   * Keeping this explicit prevents "the iterator/process stopped" from being
   * mistaken for "the provider completed the turn".
   */
  termination: {
    kind: 'success';
    /** Provider-native terminal status/reason, retained for diagnostics. */
    status: string;
    reason?: string;
  };
  session?: string;
  output: string;
  /** Provider-reported token counts. Subscription CLIs do not consistently
   * expose these; omission is honest and remains distinguishable from zero. */
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number;
    /** OpenAI includes cached reads in input_tokens; Anthropic reports them
     * separately. Pricing normalizes this without guessing. */
    inputTokensIncludeCacheRead?: boolean;
    /** Provider-normalized total; avoids double-counting APIs where cached input
     * is included in inputTokens while retaining cache details for reporting. */
    totalTokens?: number;
    /** The same counters per model, when the adapter knows them (a sub-agent may run on another model). */
    models?: Record<string, { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }> };
  /** The session's size as the turn ends: the input of its last main-loop
   *  model request (cache included), and whether the harness compacted it
   *  this turn. Long-running mode replaces a large session (wiki
   *  features/long-running). Absent: the harness reported neither. */
  context?: SessionContext;
  /** How many leading `input.messages` this turn actually delivered to the agent —
   *  the initial delta PLUS any follow-ups injected in-flight (streaming adapters).
   *  Absolute index into the `msgs` conversation, so the workflow can position the
   *  agent's reply after exactly the messages it answered and advance its delivered
   *  boundary past them (never dropping a mid-turn follow-up, never re-sending one).
   *  Omitted ⇒ the adapter delivered exactly `input.messages` (the schedule snapshot). */
  delivered?: number;
  /** Claude-Agent-SDK sub-agents (the Task tool) still in flight when the turn's
   *  main loop returned — e.g. auto-backgrounded long sub-agents that only settle
   *  later. The workflow holds in Do until this reaches 0 so a task is never
   *  reported "done" while the agent is still waiting on its sub-agents. */
  pendingSubagents?: number;
  /** Backgrounded shells (a `run_in_background` Bash) still running when the turn's
   *  main loop returned. The workflow nudges the agent to wait for them (bounded, so a
   *  deliberately-left-running dev server can't wedge the task). */
  pendingBackgroundShells?: number;
  /** Descriptions of the backgrounded shells that were still running when the
   *  turn's input closed. Ending a turn stops them, so their results are lost. */
  stoppedBackgroundShells?: string[];
}

export interface AgentAdapter {
  readonly provider: Provider;
  /** The harness shows its model its own context and cost meter (Freehand
   *  does): tavya's meter is then not added to its turns (wiki
   *  features/long-running). Either way the adapter reports the session's
   *  size as AdapterTurn.context. */
  readonly ownContextMeter?: boolean;
  /** The model's context window (tokens) when the adapter knows it better than
   *  the catalogue does (the mock's is set by the test). Absent: the catalogue's. */
  contextWindow?(model: string | undefined): number | undefined;
  /** Run one turn. Call ctx methods when the agent uses platform tools. */
  runTurn(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn>;
  /** Run one turn of a task without a computer (its world is `none`): host-side,
   * with only tavya's platform tools (src/agent/computerless.ts). Absent: this
   * agent needs a computer. */
  runComputerlessTurn?(input: TurnInput, ctx: PlatformToolContext): Promise<AdapterTurn>;
}

export interface TurnResult {
  session?: string;
  /** The adapter observed a verified successful provider terminal event. New
   * workflow versions use this as the turn boundary; `completed` remains the
   * legacy optional signal_completion marker for replay compatibility. */
  providerCompleted?: boolean;
  /** Provider-native successful terminal status/reason. */
  providerTermination?: AdapterTurn['termination'];
  completed: boolean;
  /** The Do agent explicitly requested the PR/Review cycle. */
  openPrRequested?: boolean;
  output: string;
  usage?: AdapterTurn['usage'];
  /** Provider timeline item carrying `output`, when the adapter emitted one. */
  finalActivity?: NonNullable<Message['sourceActivity']>;
  /** The message items `output` joins (src/agent/turn-answer.ts), in order. */
  outputActivities?: string[];
  reviewInfo?: ReviewInfo;
  subTasks?: SubTaskRequest[];
  /** Parent-agent responses to child raises this turn (SPEC §5.3). */
  subTaskResponses?: SubTaskResponse[];
  /** Child-agent request up to its parent this turn (SPEC §5.3). */
  raise?: RaiseToParent;
  /** Parent-agent asked to park until its sub-tasks settle (SPEC §5.3). */
  waitForSubtasks?: boolean;
  /** In-harness sub-agents (Claude Agent SDK Task tool) still running when the turn
   *  returned. While > 0 the workflow keeps the agent in Do rather than advancing to
   *  Review — completion is "done AND not waiting on any sub-agents". */
  pendingSubagents?: number;
  /** Backgrounded shells (a `run_in_background` Bash) still running when the turn
   *  returned. The workflow nudges the agent to wait for them before Review, bounded so
   *  a deliberately-left-running background process (e.g. a dev server) can't wedge it. */
  pendingBackgroundShells?: number;
  /** See AdapterTurn.stoppedBackgroundShells. */
  stoppedBackgroundShells?: string[];
  /** The agent asked to end its turn and be resumed later (the `pause` tool). */
  wait?: AgentWait;
  /** Its pause asked no one while its reply asked a person this (the sentence), so the
   *  pause was made an ask (src/domain/prose-ask.ts; set by runAgentTurn, never an adapter). */
  proseAsk?: string;
  /** Durable jobs this turn started that were still running when it returned. */
  runningJobs?: string[];
  skills?: { name: string; content: string }[];
  /** The world handle after any branch the agent added this turn (SPEC §11.1).
   *  Present only when it changed, so a workflow version that predates multi-PR
   *  — and every turn that added nothing — is untouched. */
  worldHandle?: import('../world/types.js').WorldHandle;
  /** Branches this turn shipped as their own pull requests (`open_pr` with
   *  `branch`). The workflow recorded each when it was shipped; this is the record
   *  the turn's journal keeps of it. */
  shipped?: Array<{ checkout: string; childTaskId: string; branch: string }>;
  needsInput?: boolean;
  /** See AdapterTurn.context. */
  context?: SessionContext;
  /** Absolute count of conversation messages the turn delivered (see AdapterTurn.delivered). */
  delivered?: number;
  error?: string;
  /** The Resolve agent's structured recovery decision (RESOLVE-PLAN §3.2). */
  resolution?: Transition;
  /** The Confirm agent's Review-gate verdict (SPEC §5.2). */
  confirmDecision?: ConfirmDecision;
}

export type { AgentProfile, AgentRole, Provider, Message, ReviewInfo };

export interface SubTaskCreated { id?: string; dataChoices?: string[] }
