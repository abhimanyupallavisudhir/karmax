import { FieldSpec } from '../domain/types.js';
import { CONFIRM_PROMPT_DEFAULT } from '../domain/confirm-prompt.js';
import { RESPOND_PROMPT_DEFAULT } from '../domain/respond-prompt.js';
import { ResolveRuleDecl } from '../resolve/cases.js';
import { RESOLVE_AGENT_ENABLED } from '../config/features.js';
import { DEVELOPER_WORKSPACE_CAPABILITIES } from '../platform/capabilities.js';
import { BRAND } from '../domain/brand.js';

/**
 * Workflow manifests (SPEC §4.3). Data-only declarations the host reads to wire
 * a workflow in: name/version, `requires` (transitive deps), emitted event
 * schemas, capability ceiling, UI slot contributions, command registrations,
 * the typed parameter schema (§10.4). Pure data so any layer can import them.
 */

// ── reusable field builders ──
const ALL: FieldSpec['scopes'] = ['task', 'project', 'global'];
const promptField = (): FieldSpec => ({ name: 'prompt', type: 'text', label: 'Prompt', required: true, scopes: ['task'], bind: 'prompt', placeholder: 'Describe the task…' });
// Task-scope only: per-role agent DEFAULTS live in the Agent-profiles editor
// (with a per-project override), so this is just the one-off per-task override —
// no duplication with the workflow-defaults settings forms (SPEC §7.1/§10.5).
// `mutable: 'always'`: an agent role's *model* and *effort* can be re-tuned
// in-flight at any time up to the point of no return (SPEC §5.5) — the change
// lands at the next best convenience in the conversation (the next turn the role
// runs, e.g. a follow-up). What stays gated is the role's IDENTITY (provider /
// resumed session), enforced by the workflow's update validator: the Do agent
// holds a live resumable session from its first turn so its provider can't be
// swapped mid-flight (retune model/effort, or send a follow-up to redirect it);
// merge can still be fully swapped until its own turn runs.
const agentField = (role: string, label: string, mutable?: FieldSpec['mutable']): FieldSpec => ({ name: `agent:${role}`, type: 'agent', label, scopes: ['task'], bind: 'profile', role, ...(mutable ? { mutable } : {}) });
// The confirmer field holds the ordered confirm LAYERS the Review gate plays —
// each a human confirmation or a review agent; zero layers ⇒ auto-confirm.
// Unlike the agent fields it spans all scopes (task/project/global) so the layer
// list has the usual default-inheritance; an agent layer carries the same agent
// knobs (provider/model/effort/tools/fork/authority) as the Do field, PLUS
// optional instructions for that agent (`prompt`; the old pre-filled request
// template is `legacyPrompt`, so forms can show a stored copy of it as empty).
// `untilUsed`: the route is consumed by the gate it drives, not by queueing — so
// it stays editable in-flight right up to the moment Review passes (SPEC §4.5/§5.5).
// That is exactly when re-routing is useful ("actually, have Bob look at this"),
// and it also self-heals the race the old queue-time freeze only avoided: a task
// reaching Review while someone is mid-edit now simply picks up the saved route.
// The workflows re-read the layers at every gate iteration and replay the gate
// from its first layer when the route changes under them.
const confirmerField = (): FieldSpec => ({ name: 'confirm', type: 'confirmer', label: 'Review route', help: 'Checks a task’s work before it lands: people or agents (Reviewers), one step after another. Confirm lands it; a message sends it back. Add people, teams or @all to a person’s step; no steps means auto-confirm.', scopes: ALL, bind: 'confirm', role: 'confirm', default: { layers: [{ kind: 'human', audience: ['@creator'] }] }, legacyPrompt: CONFIRM_PROMPT_DEFAULT, mutable: 'untilUsed' });
// Ordinary input pauses have one responder, not a chain of approval gates. The
// control intentionally mirrors one Review-route row (human audience or agent +
// prompt) while forbidding zero/multiple steps: a question must have an owner.
const responderField = (): FieldSpec => ({
  name: 'responder', type: 'responder', label: 'Responder',
  help: 'Answers when a task’s agent asks something. You by default, or an agent. A sub-task’s parent answers for it. Review and approvals keep their own routes.',
  scopes: ALL, bind: 'responder', role: 'responder',
  default: { kind: 'human', audience: ['@creator'] }, legacyPrompt: RESPOND_PROMPT_DEFAULT,
  // A task can ask for ordinary input more than once, so there is no first-use
  // point after which this route becomes load-bearing forever. Keep it live until
  // the workflow's point of no return; an edit also reroutes a pause already open.
  mutable: 'always',
});
// Who decides the task's requests for more (permissions, a held task's
// authorization, vault credentials, spending): wiki features/task-authorizer.
// Its creator by default; a request none of them can grant goes to everyone who
// can. Edited on a started task by its own route (PUT /api/tasks/:id/authorizer),
// never through the workflow: only the platform reads it.
const authorizerField = (): FieldSpec => ({
  name: 'authorizer', type: 'authorizer', label: 'Authorizer',
  help: 'Who approves this task’s requests for more access, credentials or spending. If they can’t grant something, everyone who can is asked.',
  scopes: ALL, bind: 'top', default: ['@creator'],
});
// How much its agents do without asking (wiki features/autonomy § The task's field):
// `same` follows the person's own table; a preset only adds checks (decide()
// takes the row-wise strictest of the person, this field and every task that
// created it). Fixed at first start; afterwards only stricter (PUT /api/tasks/:id/autonomy).
const autonomyField = (): FieldSpec => ({
  name: 'autonomy', type: 'select', label: 'Autonomy',
  options: ['same', 'careful', 'balanced', 'delegated', 'full'],
  optionLabels: { same: 'Same as mine', careful: 'Careful', balanced: 'Balanced', delegated: 'Delegated', full: 'Full' },
  help: 'How much this task’s agents do as you without asking. A preset here can only add checks: your own Autonomy still applies.',
  scopes: ALL, bind: 'top', default: 'same',
});
const baseField = (): FieldSpec => ({ name: 'base', type: 'branch', label: 'Base branch', help: 'The branch the work starts from.', default: 'main', placeholder: 'Repository default', scopes: ALL, bind: 'top' });
// `untilUsed`: editable in-flight until the target becomes load-bearing (a PR
// opened against it or the merge enqueue). software-dev re-reads `target` at
// PR/merge, so the edit genuinely takes effect (SPEC §4.5/§5.5, §2 setTarget).
const targetField = (): FieldSpec => ({ name: 'target', type: 'branch', label: 'Target branch', help: 'The branch the work lands on.', default: 'main', placeholder: 'Repository default', scopes: ALL, bind: 'top', mutable: 'untilUsed' });
// Multi-repository projects whose repositories do not share branch names (one
// uses main, another master). Off, every repository uses the common base/target.
// Task and project scopes only: an organization has no repository list.
const repoBranchesField = (): FieldSpec => ({ name: 'repoBranches', type: 'repoBranches', label: 'Different branches per repo', help: 'Set the base and target branch for each repository separately.', scopes: ['task', 'project'], bind: 'top' });
const reposField = (): FieldSpec => ({ name: 'repos', type: 'list', label: 'Repositories', help: 'One per line. Local worlds accept filesystem paths; E2B accepts SSH Git URLs (git@github.com:org/repo.git). Multiple repos are checked out in separate world subdirectories.', scopes: ['project'], bind: 'project' });
// Wire compatibility for old settings and version-pinned tasks. The browser no
// longer renders this retired host-file-copy control; typed project resources
// and secrets are its replacement.
const copyGlobsField = (): FieldSpec => ({
  name: 'copyGlobs',
  type: 'list',
  label: 'Files',
  scopes: ['project', 'global'],
  bind: 'project',
});
const remoteField = (): FieldSpec => ({
  name: 'remote',
  type: 'select',
  label: 'Remote policy',
  help: 'What leaves a local machine: none — merges stay local; push — push the target after merge; pr — open the exact GitHub proposal before Review, then merge it under a confirming human’s GitHub authorization. In E2B, the SSH repository is necessarily the durable source of truth, so confirmed merges are broker-pushed even when this is none.',
  options: ['none', 'push', 'pr'],
  optionLabels: { none: 'Keep merges local', push: 'Push after merging', pr: 'Open a pull request' },
  default: 'none',
  scopes: ['project', 'global'],
  bind: 'project',
});
// software-dev ≥1.29: Do runs the task's own code instead of the agent
// (wiki features/events-and-automations).
const commandField = (): FieldSpec => ({
  name: 'command', type: 'text', label: 'Command', scopes: ['task'], bind: 'top', placeholder: 'python scripts/triage.py',
  help: 'Runs in the task’s world instead of the agent, with the same access. Changes it makes go to Review; with none, the task finishes by itself.',
});
const onCommandFailureField = (): FieldSpec => ({
  name: 'onCommandFailure', type: 'select', label: 'If the command fails',
  options: ['fail', 'agent'], optionLabels: { fail: 'Stop', agent: 'Hand it to the agent' },
  default: 'fail', scopes: ['task', 'project'], bind: 'top',
});
const otherAttemptsField = (): FieldSpec => ({
  name: 'otherAttempts', type: 'select', label: 'Other task attempts',
  help: 'ask — the human or agent reviewer chooses Keep or Cancel; without a reviewer, keep. Keep allows other proposals to continue and merge. The first attempt entering Merge fixes the choice for its group.',
  options: ['ask', 'keep', 'cancel'], optionLabels: { ask: 'Reviewer decides', keep: 'Keep them', cancel: 'Cancel them' },
  default: 'ask', scopes: ['project'], bind: 'project',
});
const landingAuthorityField = (): FieldSpec => ({
  name: 'landingAuthority',
  type: 'select',
  label: 'Pull-request landing authority',
  help: `auto — prefer the provider queue/auto-merge and use ${BRAND} admission only when strict freshness needs it; external — a repository-triggered third-party system owns landing and ${BRAND} only observes; ${BRAND} — always use ${BRAND} fair fallback admission.`,
  options: ['auto', 'external', 'karmax'],
  // The stored value predates the product name.
  optionLabels: { auto: 'Automatic', external: 'External system', karmax: BRAND },
  default: 'auto',
  scopes: ['project', 'global'],
  bind: 'project',
});
// Multi-PR (SPEC §11.1), on by default. Off, a task is one branch per repo,
// exactly as before. On, the Do agent may partition its change across several
// branches with `create_branch`, each landing as its own pull request — so the
// world nests its checkouts from Setup, which is the only structural difference
// and is why this is a task-scoped field rather than something inferred later.
// From software-dev 1.30 the agent may also open a branch's pull request while
// it keeps working (`open_pr` with `branch`): that branch's pull request has
// its own Review and landing, and the task is done once all have landed.
const multiPrField = (): FieldSpec => ({
  name: 'multiPr',
  type: 'boolean',
  label: 'Allow several branches per task',
  help: 'The agent can open several pull requests over time, each reviewed and merged on its own while it keeps working. The task is done when the agent has finished and all of them have landed.',
  default: true,
  scopes: ALL,
  bind: 'project',
});
// The Computer (SPEC §11) — where a task's agent runs and how big that machine
// is: the provider (a remote sandbox on E2B/Daytona, or a local worktree or
// container when self-hosted), CPU, memory, disk, the experience (headless or
// desktop), how long it sleeps before hibernating, and outbound network. One
// block, like the Agent. Organization and project defaults live in the
// execution policy (the API's /defaults projects them into this field); a
// task's own value is a sparse override that `assembleTaskInput` layers onto
// `input.project`, which every world-creating workflow already reads. Its size
// and hibernation stay editable while the task runs: the platform applies a
// resize when the world next parks (src/world/runners.ts).
const computerField = (): FieldSpec => ({
  name: 'computer',
  type: 'computer',
  label: 'Computer',
  help: 'Where the agent works, and how big that machine is. Disk is free space for the task\'s files; E2B allows 25 GB or more, depending on the plan, Fly.io 500 GB and Hetzner 10 TB. A running task can grow its computer: on Fly.io and Hetzner its disk grows at once and keeps everything; otherwise it moves when it next pauses.',
  scopes: ALL,
  bind: 'computer',
  mutable: 'always',
});

export interface EventSchemaDecl {
  type: string;
  description: string;
  fields: Record<string, string>;
}

export interface UiContribution {
  /** Named host slot the contribution mounts into (SPEC §10.1). */
  slot:
    | 'task-detail'
    | 'task-list-item'
    | 'task-list-column'
    | 'project-settings'
    | 'merge-queue-panel'
    | 'queue-panel'
    | 'review-area'
    | 'dashboard-widget'
    | 'global-nav';
  /** Rendering tier (SPEC §10.2): 1 generic floor, 2 declarative, 3 mounted, 4 sandboxed iframe. */
  tier: 1 | 2 | 3 | 4;
  /** Component/renderer id the UI resolves (for tier-3 mounted components). */
  component?: string;
  /** Declarative widget composition (tier 2) — host draws these, no bespoke code. */
  widgets?: import('./widgets.js').WidgetSpec[];
  title?: string;
}

export interface CommandDecl {
  id: string;
  title: string;
  /** Default keybinding (a view over the command registry; SPEC §10.1). */
  keybinding?: string;
}

/**
 * An agent role a workflow owns (SPEC §7.1). The workflow declares its roles here
 * — each with the system-prompt template, capability ceiling, and default agent
 * knobs — so prompt assembly, profile seeding, and the profiles UI derive from the
 * package instead of the platform hardcoding role names. Provider/model are
 * resolved at seed time from the platform default, so they aren't declared here.
 */
export interface WorkflowRole {
  name: string;
  label: string;
  /** System-prompt template; `{{bindings}}` are filled at turn time (agent/prompt.ts). */
  promptTemplate: string;
  /** Historical workflow tool capabilities; declared roles preserve task authorization. */
  capabilities?: string[];
  defaults?: { effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; maxTurns?: number };
}

// The bundled roles, defined once and referenced by the workflows that use them.
// `{{toolsPreamble}}` and the other `{{...}}` are filled by assemblePrompt.
const DO_ROLE: WorkflowRole = {
  name: 'do',
  // `do` is the replay-stable internal role name. It is the one operational
  // Agent setting shared by Software Dev, Goal, Just Do, and Merge-only.
  label: 'Agent',
  // Task authorization is the deliberate delegation boundary. A Do agent may
  // use everything the granting human selected (including organization/global
  // operation); attenuation still removes everything that human did not hold.
  // Workflow decisions and protected-target landing stay in workflow code;
  // Each role keeps its workflow duty without imposing another authorization tier.
  capabilities: [
    // Keep the historical spellings in the declaration for replay/tests; the
    // capability layer normalizes them to the task:* / skill:* families below.
    'create-sub-task', 'create-review-info', 'signal-completion', 'save-skill',
    'task:*', 'project:*', 'organization:*', 'team:*', 'repository:*', 'inbox:*',
    'queue:*', 'workflow:*', 'profile:*', 'skill:write',
    'diagnostic:read', 'process:*', 'credential:*', 'vault:store', 'use-credential:*',
    'payment:*', 'use-card:*', 'settings:*',
    'authorization:*', 'user:*',
  ],
  promptTemplate: `{{toolsPreamble}}

# Task
{{title}}

{{prompt}}

# World
Working directory: {{worldPath}} (branch {{branch}}; recorded base {{base}}; target {{target}}).
{{worldRepos}}

{{instructions}}`,
};
// Retained privately for version-pinned executions that recorded a separate
// Merge turn. Current manifests do not declare this role, so it does not seed a
// profile or appear in task/project/organization settings.
const LEGACY_MERGE_ROLE: WorkflowRole = {
  name: 'merge',
  label: 'Merge agent',
  // Merge remains a developer working in the task branch. The protected merge
  // itself is still this role's additional, workflow-specific power.
  capabilities: [...DEVELOPER_WORKSPACE_CAPABILITIES, 'merge-into:*', 'signal-completion', 'task:escalate'],
  promptTemplate: `{{toolsPreamble}}

You are merging task "{{title}}". Its work is on branch {{branch}} in the worktree at {{worldPath}}.
{{worldRepos}}
Merge {{target}} into this branch, resolve any conflicts, ensure the build and tests pass, then the work will be merged into {{target}}.
Review context: {{reviewInfo}}
Finish the turn only when the branch is ready to merge. signal_completion is optional.`,
};
// Retained privately so version-pinned executions created before the global flag
// was disabled can replay their already-recorded Resolve turns. It is deliberately
// absent from current manifests, schemas, profiles, and every UI surface.
const LEGACY_RESOLVE_ROLE: WorkflowRole = {
  name: 'resolve',
  label: 'Resolve agent',
  capabilities: ['signal-completion', 'save-skill', 'resolve-decision', 'task:escalate'],
  promptTemplate: `{{toolsPreamble}}

You are the RESOLVE agent for task "{{title}}". The "{{stage}}" step failed.

Error:
{{error}}

Worktree: {{worldPath}}
Recent transcript:
{{transcript}}

Candidate resolution skills (read any that look relevant before acting):
{{skills}}

## Read carefully — your job is narrow
(a) You are NOT here to finish the task. Your ONLY job is to diagnose THIS error and decide how to get the task back on track, then report that decision with the resolve_decision tool. Do not implement the task's feature.

(b) Our strong preference is that errors are caught by the auto-resolve SCRIPT, never by an agent. This one reached you because no auto-resolve case matched it. So, in order:
  1. Diagnose the cause. If you can fix it in the worktree (a bad file, a missing dependency, a stale artifact), do so, then call resolve_decision({action:"resume"}) to continue the interrupted agent, or {action:"retryStage"} to re-run the step fresh.
  2. If this class of error is MECHANICALLY recognizable (a stable error signature → a scripted fix), capture that so it auto-resolves next time WITHOUT an agent: save_skill a skill named "resolve/<slug>" whose content states (i) a regex/signature that matches this error, (ii) the exact fix or retry that resolves it, and (iii) whether it's safe to auto-retry. These skills are the source material for new auto-resolve cases (added later through the reviewed PR gate — the merge-only workflow — so they are tested before they ever run automatically).
  3. If the failure is rooted NOT in this project's code but in a DEPENDENCY — ${BRAND} itself, or another library/tool/service — file a bug against that dependency's own repository using the \`gh\` CLI (or the appropriate tracker). ${BRAND}'s repo is https://github.com/abhimanyupallavisudhir/karmax/ (e.g. \`gh issue create --repo abhimanyupallavisudhir/karmax --title "..." --body "..."\`). Include the error, a minimal repro, and enough context to reproduce. Then still record a resolve_decision for THIS task (resume/retryStage if you found a workaround, otherwise escalate).
  4. If you cannot fix it, call resolve_decision({action:"escalate", reason:"<what a human needs to do>"}). Do not loop or keep trying.

(c) The candidate skills above are your index of prior resolutions — prefer reusing a known fix over rediscovering one.

Always finish by calling resolve_decision exactly once.`,
};
// Every agent shares the task's world, tools and conversation; a role only says
// when it is called and what its final message means. The conversation arrives
// as it happened, each speaker labelled (domain/participants.ts) — no templated
// digest of another agent's transcript. Executions pinned before 1.27 still add
// their per-round request message, which carries the same facts.
const SHARED_ROLE_HEAD = `{{toolsPreamble}}

# Task
{{title}}

{{prompt}}

# World
Working directory: {{worldPath}} (branch {{branch}}; recorded base {{base}}; target {{target}}).
{{worldRepos}}

{{instructions}}`;
const CONFIRM_ROLE: WorkflowRole = {
  name: 'confirm',
  label: 'Reviewer',
  capabilities: ['confirm-decision', 'signal-completion', 'task:escalate'],
  defaults: { effort: 'low' },
  promptTemplate: `${SHARED_ROLE_HEAD}

# Your role: {{participant}}
You review this task's work for the people who asked for it. The conversation you receive is the task's own: the request, the main agent ("{{mainAgent}}") and anyone else who spoke, each labelled. You are called when the agent has submitted its proposal for Review. You have the agent's workspace and tools: read the diff and the files, run the build and tests, and judge whether the work does what was asked.
Review summary: {{reviewInfo}}
Changed files:
{{changedFiles}}
{{agentInstructions}}

A turn that ends without opening a PR or asking anything also comes to you, as its report (often with no changes): judge whether it did what was asked. A report that still asks something nobody has answered is never acceptable: send it back with action:"revise" when the agent can settle it itself, or, when only a person can answer, call no decision and say what they must answer, so it goes to them.

A long check (a full test suite, a build): start_job, then pause with its id and a time limit, and end your turn; you are resumed with its result, and Review waits for your verdict. Do not skip a check because it is long.

Say briefly what you found, then call confirm_decision exactly once:
- action:"confirm" — acceptable as it stands; it proceeds.
- action:"revise" — it needs changes; your message (or \`text\`) goes to the agent, who continues in this conversation.
- action:"reject" — the task should not proceed; say why (this cancels the task).
Do not take over the work yourself.`,
};
const RESPONDER_ROLE: WorkflowRole = {
  name: 'responder',
  label: 'Responder',
  capabilities: ['signal-completion'],
  defaults: { effort: 'low' },
  promptTemplate: `${SHARED_ROLE_HEAD}

# Your role: {{participant}}
You answer questions for this task. The conversation you receive is the task's own, each speaker labelled. You are called when one of its agents — usually the main agent ("{{mainAgent}}") — has stopped to ask for something it needs before it can continue: its last message. You have its workspace and tools: look things up and check the code before you decide; for a long check, start_job and pause with it, and you are resumed with its result (the agent waits for your answer). Your final message is your answer and goes straight back to the agent that asked.
{{agentInstructions}}

Answer concisely and decisively. Answering is your part: the task's work is its agents', and its Review its Reviewers'. If only a person can answer (an approval, a secret, a personal decision), call escalate with the people who can, and say so in one line.`,
};
// An agent someone called into a running task with @ (software-dev ≥1.27).
// Private like the legacy roles: it is configured per call, so it seeds no
// profile and has no settings of its own. Same authority model as Do.
const CALLED_AGENT_ROLE: WorkflowRole = {
  name: 'agent',
  label: 'Agent',
  capabilities: [
    'create-sub-task', 'create-review-info', 'signal-completion', 'save-skill',
    'task:*', 'project:*', 'organization:*', 'team:*', 'repository:*', 'inbox:*',
    'queue:*', 'workflow:*', 'profile:*', 'skill:write',
    'diagnostic:read', 'process:*', 'credential:*', 'vault:store', 'use-credential:*',
    'payment:*', 'use-card:*', 'settings:*',
    'authorization:*', 'user:*',
  ],
  promptTemplate: `${SHARED_ROLE_HEAD}

# Your role: {{participant}}
Someone called you into this task's conversation (each speaker is labelled; the main agent is "{{mainAgent}}"). You share its workspace and tools, and you can do everything it can in a turn. Do what the latest message addressed to you asks, then reply: your final message goes back to whoever called you. Use notify to bring someone else in, and leave work you were not asked to do alone.
- Long work: start_job, then pause with its id and a time limit, and end your turn. You are resumed in your own session when it finishes, the time is up, or someone writes to you; the other agents keep working meanwhile. Never hold your turn open waiting for a computation.
- Questions: pause with needs_input. It goes to the people you name, else to whoever answers this task's questions, and the answer comes back to you.
- Sub-tasks: create them, and wait_for_subtasks to be resumed when one finishes.
- Branches: in a task allowing several, create_branch and open_pr with that branch, which is reviewed and lands on its own.
- The main agent finishes the task with open_pr: when your part is ready, say so in your reply. A Review's verdict is its Reviewers'.
{{agentInstructions}}`,
};

// Lifecycle stages per bundled workflow (the pipeline the UI renders).
// Four stages a person reads: Working → Review → Landing → Done (wiki
// reviews/concept-consolidation CC-7). Setup and opening the PR are Working;
// the view keeps the raw keys (setup, do, pr, merge) for the API; `resolve`
// only exists while the Resolve agent does (the console folds old views).
const SOFTWARE_DEV_STAGES: StageDef[] = [
  { key: 'do', label: 'Working', aliases: ['setup', 'pr', ...(RESOLVE_AGENT_ENABLED ? ['resolve'] : [])] },
  { key: 'review', label: 'Review' },
  // `merge` is the durable key, but Landing can spend an arbitrary time queued
  // and remains cancellable. The actual point of no return is the provider's
  // atomic merge, represented by TaskView.pointOfNoReturnPassed—not this stage.
  { key: 'merge', label: 'Landing' },
  { key: 'done', label: 'Done' },
];

/**
 * A stage in a workflow's lifecycle (SPEC §5). The workflow declares its own
 * pipeline so the UI renders *its* lifecycle, not software-dev's. `key` must match
 * the value the workflow sets on `view.stage`; `aliases` fold transient/meta
 * stages onto a node (e.g. `resolve` → the `do` node); `ponr` marks the point of
 * no return. Terminal stages (done/cancelled/failed) are handled generically.
 */
export interface StageDef {
  key: string;
  label: string;
  ponr?: boolean;
  aliases?: string[];
}

/**
 * An MCP server a workflow gives its agents, on top of the platform baseline
 * (SPEC §7.5). A stdio server launched per turn — e.g. a browser MCP or a
 * domain tool. Auth-bearing servers should read their creds from env, not here.
 */
export interface AgentMcpServer {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** Map declared agent MCP servers to the Claude Agent SDK `mcpServers` shape. */
export function agentMcpToConfig(servers: AgentMcpServer[] | undefined): Record<string, { command: string; args: string[]; env?: Record<string, string> }> {
  const out: Record<string, { command: string; args: string[]; env?: Record<string, string> }> = {};
  for (const s of servers ?? []) out[s.name] = { command: s.command, args: s.args ?? [], ...(s.env ? { env: s.env } : {}) };
  return out;
}

export interface WorkflowManifest {
  name: string;
  version: string;
  description: string;
  requires: string[];
  events: EventSchemaDecl[];
  capabilities: string[];
  ui: UiContribution[];
  commands: CommandDecl[];
  /** Agent roles this workflow owns (SPEC §7.1). */
  roles?: WorkflowRole[];
  /** MCP servers this workflow's agents get, beyond the platform baseline (SPEC §7.5). */
  agentMcp?: AgentMcpServer[];
  /** Declared auto-resolve rules, checked before the platform defaults (SPEC §5.2). */
  resolveRules?: ResolveRuleDecl[];
  /** Override the platform tools-preamble in this workflow's agent prompts (SPEC §5.4). */
  promptPreamble?: string;
  /** The workflow's lifecycle stages (SPEC §5) — drives the pipeline UI. */
  stages?: StageDef[];
  /** Typed parameter schema (SPEC §10.4) — drives task forms + settings + defaults. */
  params: FieldSpec[];
  /** Coordinators are long-lived singletons (SPEC §6), not task workflows. */
  kind?: 'task' | 'coordinator';
  /** False for replay/backward-compatible workflows that remain runnable by
   * existing tasks and API callers but are hidden from new-task UI surfaces. */
  selectable?: boolean;
}

export const MANIFESTS: WorkflowManifest[] = [
  {
    name: 'software-dev',
    version: '1.30.0',
    description: `World → do/wait → review → proposal to a fork's upstream → optional per-PR provider/external landing or canonical ${BRAND} fallback admission; lifecycle restoration rebuilds proposal prerequisites, and task views track GitHub’s actual PR state.`,
    requires: ['merge-queue'],
    capabilities: ['create-sub-task', 'create-review-info', 'signal-completion', 'save-skill', 'merge-into:*'],
    events: [
      { type: 'software-dev.stage-changed', description: 'Task moved between stages.', fields: { stage: 'Stage', status: 'string' } },
      { type: 'software-dev.merged', description: 'Work landed on the target branch.', fields: { sha: 'string' } },
    ],
    ui: [
      { slot: 'task-detail', tier: 1, title: 'Task' },
      // Tier-2 declarative composition (SPEC §10.2): host widgets bound to the
      // view-model — drawn generically, no software-dev-specific UI code.
      {
        slot: 'task-detail',
        tier: 2,
        // The stage and merge-queue place already head the task page.
        title: 'Changed files',
        widgets: [
          { type: 'list', bind: 'reviewInfo.changedFiles', total: 'reviewInfo.changedFileCount', empty: 'Nothing to land.' },
        ],
      },
      { slot: 'review-area', tier: 4, component: 'review-iframe', title: 'Review' },
      { slot: 'project-settings', tier: 2, component: 'software-dev-settings', title: 'Software dev' },
    ],
    commands: [
      { id: 'task.openPr', title: 'Manually send to review', keybinding: 'o' },
      { id: 'task.confirm', title: 'Confirm PR', keybinding: 'c' },
      { id: 'task.followUp', title: 'Send follow-up', keybinding: 'f' },
      { id: 'task.cancel', title: 'Cancel task', keybinding: 'x' },
    ],
    roles: [DO_ROLE, ...(RESOLVE_AGENT_ENABLED ? [LEGACY_RESOLVE_ROLE] : []), RESPONDER_ROLE, CONFIRM_ROLE],
    stages: SOFTWARE_DEV_STAGES,
    params: [
      promptField(),
      // `always`: the Do agent's model + effort can be retuned
      // in-flight up to the point of no return (SPEC §5.5); software-dev's update
      // validator still gates the IDENTITY swap (provider/session) per role.
      agentField('do', 'Agent', 'always'),
      commandField(),
      onCommandFailureField(),
      baseField(),
      targetField(),
      repoBranchesField(),
      computerField(),
      reposField(),
      multiPrField(),
      copyGlobsField(),
      remoteField(),
      landingAuthorityField(),
      otherAttemptsField(),
      ...(RESOLVE_AGENT_ENABLED ? [agentField('resolve', 'Resolve agent', 'always')] : []),
      responderField(),
      authorizerField(),
      autonomyField(),
      confirmerField(),
    ],
  },
  {
    name: 'just-do',
    version: '1.7.0',
    description: 'Legacy single-agent workflow retained for existing tasks and API compatibility.',
    selectable: false,
    requires: [],
    capabilities: ['create-review-info', 'signal-completion', 'save-skill'],
    events: [{ type: 'just-do.done', description: 'Single agent call finished.', fields: {} }],
    ui: [{ slot: 'task-detail', tier: 1, title: 'Task' }],
    commands: [],
    roles: [DO_ROLE, CONFIRM_ROLE],
    // No merge machinery: do → review → done.
    stages: [
      { key: 'do', label: 'Working', aliases: ['setup'] },
      { key: 'review', label: 'Review' },
      { key: 'done', label: 'Done' },
    ],
    params: [promptField(), agentField('do', 'Agent'), baseField(), computerField(), reposField(), autonomyField(), confirmerField()],
  },
  {
    name: 'script-exec',
    version: '1.0.0',
    description: 'Legacy command workflow retained for existing tasks and API compatibility.',
    selectable: false,
    requires: [],
    capabilities: ['signal-completion'],
    events: [{ type: 'script-exec.done', description: 'Command finished.', fields: { code: 'number' } }],
    ui: [{ slot: 'task-detail', tier: 1, title: 'Task' }],
    commands: [],
    // No agent: run the command, then show its output.
    stages: [
      { key: 'do', label: 'Run', aliases: ['setup'] },
      { key: 'review', label: 'Output' },
      { key: 'done', label: 'Done' },
    ],
    params: [
      { name: 'command', type: 'text', label: 'Command', required: true, scopes: ['task'], bind: 'top', placeholder: 'npm test' },
      computerField(),
      reposField(),
    ],
  },
  {
    name: 'goal',
    version: '1.30.0',
    description: 'Retired: Software Dev in autonomous completion mode, superseded by an agent Reviewer. Retained so existing tasks keep running; new tasks cannot choose it.',
    selectable: false,
    requires: ['merge-queue'],
    capabilities: ['create-sub-task', 'create-review-info', 'signal-completion', 'save-skill', 'merge-into:*'],
    events: [{ type: 'goal.completed', description: 'Goal reached.', fields: {} }],
    ui: [{ slot: 'task-detail', tier: 1, title: 'Task' }],
    commands: [],
    // goal delegates to softwareDev, so it shares the Do/Review machinery.
    roles: [DO_ROLE, ...(RESOLVE_AGENT_ENABLED ? [LEGACY_RESOLVE_ROLE] : []), RESPONDER_ROLE, CONFIRM_ROLE],
    stages: SOFTWARE_DEV_STAGES,
    params: [promptField(), agentField('do', 'Agent'), commandField(), onCommandFailureField(), baseField(), targetField(), repoBranchesField(), computerField(), reposField(), copyGlobsField(), remoteField(), landingAuthorityField(), responderField(), authorizerField(), autonomyField(), confirmerField()],
  },
  {
    name: 'merge-only',
    version: '1.7.0',
    description: 'The review-and-merge half of software-dev (no Do). The dogfooded PR gate.',
    requires: ['merge-queue'],
    capabilities: ['create-review-info', 'signal-completion', 'merge-into:*'],
    events: [{ type: 'merge-only.merged', description: 'Reviewed branch merged.', fields: { sha: 'string' } }],
    ui: [{ slot: 'task-detail', tier: 1, title: 'Task' }],
    commands: [],
    // Merge-only uses the same operational Agent profile as every other coding
    // workflow. The internal `do` name is retained for wire compatibility.
    roles: [DO_ROLE, CONFIRM_ROLE],
    // Review an existing branch, then merge it (no Do).
    stages: [
      { key: 'review', label: 'Review', aliases: ['setup'] },
      { key: 'merge', label: 'Landing', ponr: true }, // 'escalated' is a blocked state, not a position — the UI flags it separately
      { key: 'done', label: 'Done' },
    ],
    params: [
      { name: 'branch', type: 'branch', label: 'Branch to merge', required: true, scopes: ['task'], bind: 'top' },
      targetField(),
      computerField(),
      reposField(),
      agentField('do', 'Agent'),
      confirmerField(),
    ],
  },
  {
    name: 'merge-queue',
    version: '1.0.0',
    description: 'Leases the single merge slot per target branch (coordinator).',
    requires: [],
    capabilities: [],
    events: [],
    ui: [{ slot: 'queue-panel', tier: 2, component: 'merge-queue', title: 'Merge queue' }],
    commands: [],
    params: [],
    kind: 'coordinator',
  },
  {
    name: 'agent-queue',
    version: '1.0.0',
    description: 'Orders and leases host capacity for concurrent agent turns (coordinator).',
    requires: [],
    capabilities: [],
    events: [],
    ui: [{ slot: 'queue-panel', tier: 2, component: 'agent-queue', title: 'Agent work' }],
    commands: [],
    params: [
      {
        name: 'capacity',
        type: 'number',
        label: 'Concurrent agent turns',
        help: 'The most agents working at once across every project. Each login also has its own limit.',
        default: 3,
        required: true,
        scopes: ['global'],
        bind: 'top',
      },
    ],
    kind: 'coordinator',
  },
  {
    name: 'account-coordinator',
    version: '1.0.0',
    description: 'Tracks per-account limits and leases agent-account capacity (coordinator).',
    requires: [],
    capabilities: [],
    events: [],
    ui: [{ slot: 'dashboard-widget', tier: 2, component: 'accounts', title: 'Accounts' }],
    commands: [],
    params: [],
    kind: 'coordinator',
  },
];

/** Bundled historical manifests whose workflow implementations must remain
 * resolvable for existing version-pinned tasks. They are intentionally omitted
 * from MANIFESTS so workflow pickers expose only the current release. */
export const LEGACY_BUNDLED_MANIFESTS: WorkflowManifest[] = MANIFESTS
  .filter((m) => ['software-dev', 'just-do', 'goal', 'merge-only'].includes(m.name))
  // Bundled workflows release as `1.<n>.0`, and every earlier minor is still
  // replayed by executions pinned to it — so the historical set is simply every
  // minor below the current one, and a version bump needs no edit here.
  .flatMap((m) => Array.from({ length: Number(m.version.split('.')[1]) },
    (_, minor) => ({ ...m, version: `1.${minor}.0` })));

/** Workflows no new task may start as, nor a running one switch to. Goal
 * (autonomous completion) is superseded by an agent Reviewer; it stays
 * registered only so executions already pinned to it replay and finish. */
export const RETIRED_WORKFLOWS: ReadonlySet<string> = new Set(['goal']);
export const RETIRED_WORKFLOW_HINT = 'Goal is retired: give the task an agent Reviewer instead';

export function manifest(name: string): WorkflowManifest | undefined {
  return MANIFESTS.find((m) => m.name === name);
}

/** The pull-request payload every GitHub webhook event carries (see
 *  `pullRequestWebhookEvent`), so each `github.pr.*` entry declares one shape. */
const GITHUB_PR_FIELDS = {
  number: 'number', url: 'string', repo: 'owner/name on GitHub', branch: 'the task branch the PR heads',
  target: 'the branch the PR merges into', state: 'open | closed', merged: 'boolean', title: 'string',
  headSha: 'exact pull-request head revision',
} as const;
/** …plus the delivery's action, on the events minted from `pull_request` itself. */
const GITHUB_PR_ACTION_FIELDS = {
  ...GITHUB_PR_FIELDS, action: "GitHub's action for the delivery (opened, synchronize, merged, …)",
} as const;

/**
 * Core platform events (not owned by any one workflow) that a task can trigger
 * on, with the payload keys a filter can match. These are the generally-useful,
 * stable events emitted by the activity layer (src/activities/core.ts) and the
 * GitHub feed — a curated subset, not every internal event, so the event-trigger
 * picker offers meaningful choices rather than raw noise.
 */
export const PLATFORM_EVENTS: EventSchemaDecl[] = [
  { type: 'view.updated', description: "A task changed stage/status (the task lifecycle feed).", fields: { stage: 'string', status: 'active | waiting | done | failed | cancelled', waitingFor: 'account | agentSlot | mergeSlot | human | other | null', waitingDetail: 'string | null', waitingSummary: 'string | null', waitingProvider: 'string | null', waitingResetAt: 'number | null', waitingUntil: 'number | null', urgency: 'low | normal | high | critical (a human ask that stated one)', agentTurn: 'waiting-slot | running | null' } },
  { type: 'pr.opened', description: `${BRAND} opened a pull request for a task (remote policy "pr").`, fields: { repo: 'world repo name', slug: 'owner/name on GitHub', number: 'number', url: 'string', base: 'the branch the PR merges into', state: 'open | closed' } },
  // The GitHub side of the same pull request, fed back by the App's webhook —
  // what happened *on GitHub*, as opposed to what karmax did (SPEC §5.4).
  { type: 'github.pr.opened', description: "A task's pull request was opened on GitHub.", fields: GITHUB_PR_ACTION_FIELDS },
  { type: 'github.pr.merged', description: "A task's pull request was merged on GitHub.", fields: GITHUB_PR_ACTION_FIELDS },
  { type: 'github.pr.closed', description: "A task's pull request was closed without merging.", fields: GITHUB_PR_ACTION_FIELDS },
  { type: 'github.pr.synchronize', description: "New commits were pushed to a task's pull request.", fields: GITHUB_PR_ACTION_FIELDS },
  { type: 'github.pr.review', description: "A review was submitted on a task's pull request.", fields: { ...GITHUB_PR_FIELDS, review: 'approved | changes_requested | commented | dismissed', reviewer: 'GitHub login' } },
  { type: 'github.check.completed', description: "A check completed on a task's pull-request branch.", fields: { checkId: 'GitHub check-run id', name: 'check name', conclusion: 'success | failure | cancelled | …', status: 'completed', branch: 'task branch', headSha: 'exact checked revision', number: 'pull-request number when GitHub supplies it', url: 'details URL', repo: 'owner/name on GitHub' } },

  { type: 'merge.result', description: "A task's work was merged (or the merge finished).", fields: { ok: 'boolean', sha: 'string' } },
  { type: 'work.committed', description: 'An agent committed work in its world.', fields: { sha: 'string' } },
  { type: 'world.created', description: "A task's local or cloud world was provisioned.", fields: {} },
  { type: 'setup.ended', description: "Setting up or restoring a task's computer ended: how long it took, phase by phase.", fields: { run: 'setup | restore', outcome: 'completed | failed | stopped', ms: 'from the computer asked for to its end', machineMs: 'ms less waiting for a machine', phases: 'ms per phase (pick, start, checkout, data, files, command, services, …)' } },
  { type: 'world.parked', description: "A waiting task's metered world compute was paused while durable state was retained.", fields: {} },
  { type: 'world.park-deferred', description: "A waiting task's world was not parked for now: it still had work (jobs running), the wait ended, or something held it through the park's short wait (reason in-use, with what held it: the lifecycle sweep parks it once nothing does).", fields: { reason: 'jobs-running | accepted-follow-up | accepted-cancellation | accepted-transition | in-use', heldBy: 'in-use: who held the world (a route or an activity, with its pid)', waitedMs: 'in-use: how long the park waited' } },
  { type: 'world.park-swept', description: "A waiting task's world was parked by the lifecycle sweep (the task's own park, run outside its workflow) after it stayed running and idle for over 5 minutes: something held it through the task's park, or that park was missed. Recorded after its world.parked.", fields: { task: 'task id', waitingFor: 'what the task waits for', idleMs: 'how long the world had been idle' } },
  { type: 'world.destroyed', description: "A task's world was torn down.", fields: {} },
  { type: 'spend.requested', description: 'An agent requested a payment under its task budget.', fields: { status: 'string', reason: 'string' } },
];

/**
 * Project events (wiki features/events-and-automations): what the
 * inbox receives from outside a task. GitHub sends `github.<event>.<action>`
 * for every delivery of an attached repository (its payload as GitHub sent it,
 * minus API links); these are the ones worth starting work on. An incoming
 * webhook's events have the type its hook names, and a task's `emit_event`
 * whatever type it chooses.
 */
export const PROJECT_EVENTS: EventSchemaDecl[] = [
  { type: 'github.issues.opened', description: 'An issue was opened.', fields: { 'issue.number': 'number', 'issue.title': 'string', 'issue.body': 'string', 'issue.labels.name': 'label names', 'sender.login': 'who opened it' } },
  { type: 'github.issues.labeled', description: 'A label was added to an issue.', fields: { 'label.name': 'the label added', 'issue.number': 'number', 'issue.title': 'string', 'issue.labels.name': 'every label' } },
  { type: 'github.issue_comment.created', description: 'Someone commented on an issue or pull request.', fields: { 'comment.body': 'string', 'issue.number': 'number', 'sender.login': 'who commented' } },
  { type: 'github.pull_request.opened', description: 'A pull request was opened.', fields: { 'pull_request.number': 'number', 'pull_request.title': 'string', 'pull_request.base.ref': 'target branch' } },
  { type: 'github.push', description: 'Commits were pushed.', fields: { ref: 'refs/heads/<branch>', after: 'new head', 'pusher.name': 'string' } },
  { type: 'github.release.published', description: 'A release was published.', fields: { 'release.tag_name': 'string', 'release.name': 'string' } },
  { type: 'github.deployment_status.created', description: 'A deployment changed state.', fields: { 'deployment_status.state': 'success | failure | error | …', 'deployment.environment': 'string' } },
  { type: 'file.added', description: 'A file landed in a folder of Files (uploaded, written, committed, dropped through an upload link, restored or moved in). Source `files`; filter its folder with path is like Invoices/**.', fields: { path: 'its Files path (Invoices/2026/a.pdf)', name: 'file name', folder: 'Files path of its folder', kind: 'file | folder (a folder of many files added at once, or moved in)', size: 'bytes', who: 'user:<id> | task:<id> | link:<hash> (an upload-only link)', via: 'files | task | offline | import | sync', place: 'repository name | data resource id', placePath: 'path inside it', version: 'data revision id | Git commit', fromPath: 'a move: where it was', 'file.path': 'the file reference a run receives (params.projectFiles)' } },
  { type: 'github.workflow.failed', description: 'A default-branch workflow failed, or GitHub created no deployment run.', fields: { repository: 'owner/name on GitHub', workflow: 'workflow name', runId: 'GitHub Actions run id', attempt: 'run attempt', conclusion: 'failure | timed_out | startup_failure | missing | …', headSha: 'exact failed revision', branch: 'default branch', url: 'run URL', source: 'workflow_run | check_run | deployment_monitor | landing (pull requests wait on a failure they share)', originatingTaskId: 'task id when GitHub supplied one', evidence: 'what the deployment monitor checked, or what the waiting pull requests share' } },
];

/** The full event catalog: every workflow's declared events + the platform events,
 *  tagged with their source, deduped by type (first wins). Drives the event-trigger
 *  picker + payload-filter builder (SPEC §5). */
export function eventCatalog(manifests: WorkflowManifest[] = MANIFESTS): (EventSchemaDecl & { source: string })[] {
  const out: (EventSchemaDecl & { source: string })[] = [];
  const seen = new Set<string>();
  for (const m of manifests) for (const e of m.events) if (!seen.has(e.type)) { seen.add(e.type); out.push({ ...e, source: m.name }); }
  for (const e of PLATFORM_EVENTS) if (!seen.has(e.type)) { seen.add(e.type); out.push({ ...e, source: 'platform' }); }
  for (const e of PROJECT_EVENTS) if (!seen.has(e.type)) { seen.add(e.type); out.push({ ...e, source: 'project' }); }
  return out;
}

/** A declared role plus which workflow(s) declare it (for the profiles UI). */
export interface RoleWithSource extends WorkflowRole {
  workflows: string[];
}

/** Every role declared across the given manifests, deduped by name (first wins),
 *  tracking which workflows use each. Resolution is by role name — shared
 *  vocabulary — matching how profiles resolve (SPEC §7.1). */
export function allRoles(manifests: WorkflowManifest[] = MANIFESTS): RoleWithSource[] {
  const byName = new Map<string, RoleWithSource>();
  for (const m of manifests) {
    for (const r of m.roles ?? []) {
      const cur = byName.get(r.name);
      if (cur) {
        if (!cur.workflows.includes(m.name)) cur.workflows.push(m.name);
      } else {
        byName.set(r.name, { ...r, workflows: [m.name] });
      }
    }
  }
  return [...byName.values()];
}

/** The declared role by name (or undefined if no active workflow declares it). */
export function roleDef(name: string, manifests: WorkflowManifest[] = MANIFESTS): RoleWithSource | undefined {
  return allRoles(manifests).find((r) => r.name === name);
}

/** Prompt lookup for workflow execution. The disabled Resolve prompt remains
 * available only so historical version-pinned executions can replay. */
export function agentRoleDef(name: string, manifests: WorkflowManifest[] = MANIFESTS): RoleWithSource | undefined {
  return roleDef(name, manifests)
    ?? (name === 'merge' ? { ...LEGACY_MERGE_ROLE, workflows: [] }
      : name === 'resolve' ? { ...LEGACY_RESOLVE_ROLE, workflows: [] }
      : name === 'agent' ? { ...CALLED_AGENT_ROLE, workflows: [] }
      : undefined);
}

/**
 * Declared agent roles share the selected authorization level. Workflow duty
 * (Do, Confirm, Resolve, or a legacy Merge turn) must not silently narrow it.
 * The task grant still limits every token, including organization/project scope;
 * workflow state and decision handlers enforce the stage-specific protocol.
 * Keep historical capability spellings for compatibility with role discovery.
 * An undeclared/non-agent role still has no administrative authority.
 */
export function roleCeiling(name: string, manifests: WorkflowManifest[] = MANIFESTS): string[] {
  const role = agentRoleDef(name, manifests);
  return role
    ? [...new Set(['*', ...(role.capabilities ?? []), 'task:escalate'])]
    : ['signal-completion', 'task:escalate'];
}

/** Resolve the transitive closure of `requires` for a set of workflows (SPEC §4.6). */
export function resolveRequires(names: string[]): string[] {
  const seen = new Set<string>();
  const visit = (n: string) => {
    if (seen.has(n)) return;
    seen.add(n);
    for (const dep of manifest(n)?.requires ?? []) visit(dep);
  };
  names.forEach(visit);
  return [...seen];
}
