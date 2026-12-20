import { BRAND } from './brand.js';
import type { EventTrigger, TaskTrigger } from './triggers.js';
import { ALL_DUTIES, JUDGE_AVATAR, JUDGE_TEMPLATE_ID, JUDGE_TITLE, judgeAvatarPrompt } from './judge.js';
import { ceoTitle, coordinatorRolePrompt, DEFAULT_COORDINATOR_WAKE_HOURS } from './coordinator.js';

/**
 * The task store (wiki features/events-and-automations): ready-made tasks.
 * There is no other noun: an ordinary one runs as a task of the project the
 * moment it is chosen; a repeatable one (an automation: a task plus its
 * trigger) installs as an ordinary series, as often as asked, which the task
 * form edits and deletes like any other. Either way `params.template`
 * remembers where it came from. They ship with the platform.
 */
export interface StoreTask {
  id: string;
  name: string;
  /** One sentence for a tooltip: what it does for you. */
  summary: string;
  task: { title: string; prompt: string; workflow?: string; params: Record<string, unknown>;
    /** The prompt on hosted installations, where some steps do not apply. */
    hostedPrompt?: string;
    /** The authorization its agent needs (default: the project's): a level in
     * the project, or across the organization (`scope: 'organization'`). */
    authorization?: { level: string; scope?: 'organization' };
    /** Vault credentials it is granted (`use-credential:*`: every one). */
    credentialGrants?: string[];
    /** Exact capabilities beyond its level, granted by whoever installs it (who must hold them). */
    permissionGrants?: string[] };
  /** It watches the organization's own things (its model logins), so it is
   *  installed once, in the organization's CEO project, from any project. */
  organizationWide?: boolean;
  /** What the project must have for it to do anything (default: what its triggers listen to). */
  needs?: StoreNeed[];
  /** A repeatable one's first run starts when it is installed, not at its first trigger. */
  runOnInstall?: boolean;
}

/** What a project must have for a store task to do anything. */
export type StoreNeed = 'github' | 'chat' | 'repository';

/**
 * Store tasks run unattended, so none waits for a person at Review: one that
 * changes no code confirms itself, and one that may change code is reviewed by
 * an agent (the project's default Reviewer), which hands the Review to the
 * task's people after three rounds of sending it back.
 */
export const AUTO_CONFIRM = { layers: [] } as const;
export const AGENT_REVIEW = { layers: [{ kind: 'agent', maxRevisions: 3 }] } as const;

export const REPAIR_TEMPLATE_ID = 'repair-github-workflow';

/** Each repair's title, from its event (an event trigger's `title`). */
export const RECOVERY_TITLE = 'Repair GitHub workflow {{workflow}}';

export const RECOVERY_TRIGGER: EventTrigger = {
  kind: 'event', type: 'github.workflow.failed', recurring: true, title: RECOVERY_TITLE,
  // A workflow that is still red while its repair is open is that repair's
  // business (#554/#555): it hears about it instead of a second repair starting.
  concurrency: { key: '{{repository}}/{{workflow}}', mode: 'tell' },
};

export const RECOVERY_PROMPT = [
  'A post-merge GitHub workflow on the default branch failed, or GitHub never created its run. The event below names the repository, workflow, exact revision (`headSha`) and run (`url`).',
  '`source: deployment_monitor` with `conclusion: missing` means no run was created; its `evidence` records what was checked. `attempt` above 1 means the run failed again after a rerun, so the failure reproduces. `originatingTaskId` names the merged task whose change it followed. `source: landing` means pull requests wait for this fix: its `evidence` says what they share, and when the default branch\'s own run passed, `headSha` and `url` are one of those pull requests\' runs.',
  '',
  'Inspect the complete GitHub evidence and classify it before changing code. For a missing run, check workflow schema/registration and triggers first; the evidence distinguishes direct API absence from webhook delay and records file/API permission failures. If a run exists, distinguish queued/waiting environment approval from a terminal failure. If it is a transient GitHub runner failure, rerun the exact revision once and verify it. If it is billing, permissions, protected-environment approval, secrets, or repository configuration, report the precise human action required and do not manufacture a code change. If it is a deterministic deployment or code defect, repair it through the normal reviewed pull-request workflow and verify recovery. The already-merged originating task is immutable and must remain complete.',
].join('\n');

export const PROJECT_WIKI_TEMPLATE_ID = 'project-wiki';

const projectWikiPrompt = (hosted: boolean) => [
  `## Maintain this project's Memory for agents`,
  `If the project's Memory in ${BRAND} has no pages yet, set it up:`,
  `1) Migrate AGENTS.md, CLAUDE.md or any other similar agent context files to the project's Memory.`,
  '2) If no such files exist, or if they are out of date, compile Memory pages containing everything essential for a new developer/agent to get up and running: facts worth knowing, skills for procedures worth repeating.',
  ...(hosted ? [] : ['3) For brownfield repos, scan for hardcoded resources (e.g. ports) that would collide between worktrees and fix them.']),
  '',
  'Otherwise keep it current: read what changed in the repositories since Memory was last updated (`git log` of each, against Memory\'s), then fix or delete what is now wrong (paths, commands, names, issues since fixed), add what a newcomer would now need, and merge duplicates. If nothing changed that Memory should know, change nothing.',
  '',
  'Put the "default" label on Memory pages that must appear in the context of every new agent, and only on those.',
  'Report what you changed.',
].join('\n');

export const UPDATE_DEPENDENCIES_TEMPLATE_ID = 'update-dependencies';

const UPDATE_DEPENDENCIES_PROMPT = [
  '## Update dependencies',
  'Bring the dependencies of every repository of this project up to date, so each upgrade stays small and security fixes arrive soon.',
  `1) If an earlier run of this task is still open (\`search_tasks\` with \`store:${UPDATE_DEPENDENCIES_TEMPLATE_ID} is:run is:open\`, other than you), stop and say so: its pull request goes first, and the next run takes whatever is newer.`,
  '2) Find everything each repository depends on: package manifests and lockfiles (npm, pnpm, Yarn, pip, uv, Poetry, Cargo, Go modules, Bundler, Composer, Maven, Gradle, …), language and tool versions (`.nvmrc`, `.tool-versions`, `engines`), container base images and GitHub Actions.',
  '3) Security first: run each ecosystem\'s audit (`npm audit`, `pip-audit`, `cargo audit`, `govulncheck`, …) and take the fixed version of every advisory.',
  '4) Take every patch and minor release, refreshing the lockfiles. Take a major release only after reading its release notes and migration guide and adapting the code to it; one that needs more than a modest change stays out.',
  '5) Leave alone what is pinned on purpose: a pin whose comment gives its reason, or anything the project’s Memory or another task of this project says is upgraded elsewhere.',
  '6) Verify as CI would: a clean install, the build, typecheck, lint and the whole test suite. Revert an update you cannot make pass.',
  '7) If nothing is out of date, change nothing. Otherwise the pull request lists each update (from → to, majors marked), the advisories fixed, and what stayed out and why.',
].join('\n');

export const TAG_TASKS_TEMPLATE_ID = 'tag-tasks';

const TAG_TASKS_PROMPT = [
  '## Tag this project\'s tasks',
  'Tag every task of this project that has no tags yet (`search_tasks` with `is:untagged -is:draft`), so the task list can be filtered and grouped by tag.',
  '1) First read the tag catalogue (`list_tags`) and how tagged tasks already use it (`search_tasks` with `is:tagged`).',
  '2) Give each task the one to three tags that say what it is about (an area, feature or component) and, where it is clear, what kind of work it is (a bug, a feature, a chore). Its title usually says enough; read the task (`get_task`) only when it does not. A run of a repeatable task takes the tags of its series.',
  '3) Prefer the tags that exist. Add one only for a theme several tasks share that no tag covers: a short lowercase name, or an `area/part` path under a tag that exists. Never tag what the list already shows: status, stage, priority, project, dates or who it waits for.',
  '4) Only add tags (`tag_task`), never remove one: people\'s tags are theirs.',
  '5) Report how many tasks you tagged and the tags you created, then call open_pr: no repository changes, so it just ends the run.',
].join('\n');

export const FIX_ERRORS_TEMPLATE_ID = 'fix-errors';

/**
 * One task per error, for good (wiki features/error-reports): an error is an
 * event whose key says which error it is, so every repeat is counted on it.
 * The first starts a task a few minutes later, if the gate finds it worth
 * one; repeats reach that task, once per tenfold growth while it works, and
 * carry it on if the error comes back after its fix is out. At most three
 * work at once, the most-seen error first.
 */
/** Each fixer's title, from its error (an event trigger's `title`). */
export const FIX_ERRORS_TITLE = 'Fix: {{summary ?? "an error"}}';

export const FIX_ERRORS_TRIGGER: EventTrigger = {
  kind: 'event', type: 'app.error', recurring: true, title: FIX_ERRORS_TITLE,
  concurrency: { key: '{{$key}}', mode: 'continue', after: { type: 'app.deployed' } },
  settleMinutes: 5, maxRunning: 3, maxPerHour: 12,
  gate: { prompt: [
    'Start a task for an error that is a defect in this project\'s own code or configuration.',
    'Skip one that is the caller\'s own doing (bad input, a missing permission, a request they cancelled), an outage of an outside service that has passed, or noise with nothing to fix.',
    'Merge one whose cause is plainly the same as that of a task already listed.',
  ].join('\n') },
};

/** What every error fixer is told about being the one task for its error. */
export const FIX_ERRORS_KEY_RULES = [
  'You are the one task for this error, for good. Repeats are counted on its event (`platform_request GET /api/project-events/<eventId>`: `count`, `lastSeenAt`, `recent`, `distinct`) and reach you as messages: now and then while you work, and again if it comes back after your fix is out, which means the fix did not hold. Then carry on from what you know instead of starting over.',
  'Errors are grouped by where they were thrown, which is sometimes wrong, and you are the one who finds out. `GET /api/tasks/<series>/keys` lists every error\'s key and its task (your series is this task\'s `runOf`). An error with another key but your cause: take it with `PUT /api/tasks/<series>/keys {"key": "<its key>", "taskId": "<your task id>"}` and tell its task, if it has one, to stop. An occurrence under your key that has another cause: `DELETE /api/tasks/<series>/keys?key=<key>` frees a key, so its next occurrence gets a task of its own.',
].join('\n');

const FIX_ERRORS_PROMPT = [
  '## Fix an error this project\'s software reported',
  'The event below is an error reported by this project\'s software: its message, where it happened and how often.',
  '',
  '1. **Gather the evidence first**: reproduce it, or read the logs and data it left, before changing anything.',
  '2. **Decide whose it is.** If the cause is outside this project (the caller\'s own input, an outside service), say so in a few lines and finish without a change.',
  '3. **Fix the class of failure, not this occurrence**: the root cause, the way an expert would, in full generality.',
  '4. **Prove it.** Write a test that fails for this error first, then make it pass; run the related suites; verify end to end.',
  '5. Open the pull request, and say in it what caused the error and how the fix was verified.',
  '',
  FIX_ERRORS_KEY_RULES,
].join('\n');

/** The project's CEO (src/platform/ceo.ts `startCeo`): one per project,
 * started the moment it is installed, recorded as the project's CEO. */
export const CEO_TEMPLATE_ID = 'ceo';

/** Sign subscription logins back in before they expire (task #1624; wiki
 *  features/events-and-automations § Model logins). Claude only for now; the
 *  events and the tool are provider-neutral. */
export const RENEW_LOGIN_TEMPLATE_ID = 'renew-claude-login';

export const RENEW_LOGIN_TRIGGER: EventTrigger = {
  kind: 'event', type: 'model_login.*', where: { provider: 'claude' }, recurring: true,
  title: 'Sign back in to Claude · {{account}}',
  // One run per login: its sign-out while its warning's run is still open is that run's news.
  concurrency: { key: '{{$subject}}', mode: 'tell' },
};

export const RENEW_LOGIN_PROMPT = [
  'A Claude subscription login of this organization needs signing in again. The event below names it (`login`, and `subject` = its handle): `phase: expiring` means its sign-in ends at `expiresAt`; `phase: signed_out` means it already has (Anthropic fixes each sign-in\'s end when a person signs in, and refreshing never moves it). Sign it back in through the browser of the person who signed it in, so nobody has to notice and do it by hand.',
  '',
  '1. Call `renew_model_login` with `login` set to the event\'s `subject`. tavya checks the login, asks its person on one card ("Sign back in to Claude as …?"), and once they allow it, opens Claude\'s own sign-in page in a tab of their browser and tells you the tab (`page_id`) and the account to expect. You never see a sign-in address or code, and must not look for them.',
  '   - `status: waiting`: the card is not answered yet. Pause (`pause`, minutes 120) and call it again; their answer wakes you.',
  '   - `status: refused`: do what its reason says. `declined`: they said no — end your turn saying nothing was changed. `offline`: their browser is not connected — add a Needs-you item to your Status card ("Open Chrome with the tavya extension", saying it is to sign Claude back in) and pause 360 minutes, then try again, until the login\'s deadline; the owners also have a critical notice. `unknown_account` or `unavailable`: tavya cannot renew it safely by itself — add a Needs-you item to your Status card ("Sign <account> back in to Claude", its body: Settings → Agents, the `!` beside the login, Sign in), say so, and end your turn.',
  '2. Once the tab is open: `person_browser` `take_snapshot` of that `page_id` (pass that `page_id` on every `person_browser` call: the person\'s Allow covers that tab only, and only while it shows claude.ai). Check that claude.ai shows the expected account, and if it offers several organizations, choose the expected one. If the page shows another account, or asks someone to sign in: STOP. Never sign in, sign out or switch accounts yourself. Tell the person which account the page shows and which one this login belongs to, and ask them (`pause` with `needs_input`) to switch claude.ai to the right account in their browser; then call `renew_model_login` again.',
  '3. Click the button that authorizes Claude Code (`person_browser` `click`, same `page_id`). tavya takes the code from the page that follows and finishes the sign-in itself; that page is hidden from you.',
  '4. Call `renew_model_login` again with the same `login`. `renewed`: say so and end your turn. `authorize`: the click has not reached Claude yet; do what its reason says. `mismatch`: claude.ai signed in another account, so tavya kept nothing and the old sign-in stands — tell the person, ask as in step 2, and never retry with another account. Anything else: do what it says.',
  '',
  'Never type or paste a sign-in code, never open a sign-in page any other way, and never use another person\'s browser than the one tavya chose.',
].join('\n');

export const STORE_TASKS: readonly StoreTask[] = [
  {
    // Its authority is fixed, as an autonomous project's: whoever installs it
    // grants it, and someone who cannot has it sent for approval. In the CEO
    // project it is the organization's CEO, which is always there.
    id: CEO_TEMPLATE_ID,
    name: 'CEO',
    summary: 'A permanent agent that runs this project for you: it plans the work, starts and follows up tasks, and remembers what you tell it.',
    task: { title: ceoTitle('project'), prompt: coordinatorRolePrompt('project'), authorization: { level: 'maintainer' }, credentialGrants: ['use-credential:*'],
      params: { coordinator: { wakeHours: DEFAULT_COORDINATOR_WAKE_HOURS } } },
  },
  {
    id: PROJECT_WIKI_TEMPLATE_ID,
    name: 'Maintain the project’s Memory',
    summary: 'An agent writes what every later agent should know into the project’s Memory now, then keeps it up to date every week.',
    runOnInstall: true,
    task: { title: 'Maintain the project’s Memory', workflow: 'software-dev',
      prompt: projectWikiPrompt(false), hostedPrompt: projectWikiPrompt(true),
      params: { repeatable: true, confirm: AUTO_CONFIRM, triggers: [{ kind: 'schedule', cron: '0 6 * * 1', recurring: true }] } },
  },
  {
    id: REPAIR_TEMPLATE_ID,
    name: 'Repair failed deploys',
    summary: 'When a GitHub workflow fails on the default branch after a merge, an agent finds out why and fixes it.',
    task: { title: 'Repair failed deploys', prompt: RECOVERY_PROMPT, params: { repeatable: true, confirm: AGENT_REVIEW, triggers: [RECOVERY_TRIGGER] } },
  },
  {
    id: 'build-planned-issues',
    name: 'Build planned issues',
    summary: 'Label a GitHub issue “planned” and an agent builds it. Comments on the issue reach the agent while it works.',
    task: {
      title: 'Build planned issues',
      prompt: [
        'Build what the GitHub issue below asks for, through the normal reviewed pull-request workflow.',
        'Read the whole issue and its comments first (`gh issue view <url> --comments`). If it is too unclear to build, ask on the issue and wait for the answer: comments on it reach you as messages.',
        'Reference the issue in the pull request (`Closes #<number>`).',
      ].join('\n'),
      params: { repeatable: true, confirm: AGENT_REVIEW, triggers: [{ kind: 'event', type: 'github.issues.labeled', where: { 'label.name': 'planned' }, recurring: true,
        title: '#{{issue.number}} {{issue.title}}' }] },
    },
  },
  {
    id: 'triage-issues',
    name: 'Triage issues daily',
    needs: ['github'],
    summary: 'Every morning an agent goes through new GitHub issues: labels them, finds duplicates and asks for what is missing.',
    task: {
      title: 'Triage GitHub issues',
      prompt: [
        'Triage the open GitHub issues of this project’s repositories that changed since the last triage (`gh issue list`, `gh issue view --comments`).',
        'For each: label it by kind and area, link and close exact duplicates, ask its author for whatever is missing to act on it (steps to reproduce, expected behaviour), and say on it how it could be solved when you can tell.',
        'Do not add the “planned” label yourself: a person decides what gets built. End with a short summary of what you did and which issues look ready to plan.',
      ].join('\n'),
      params: { repeatable: true, confirm: AUTO_CONFIRM, triggers: [{ kind: 'schedule', cron: '0 8 * * *', recurring: true }] },
    },
  },
  {
    id: UPDATE_DEPENDENCIES_TEMPLATE_ID,
    name: 'Update dependencies weekly',
    needs: ['repository'],
    summary: 'Every week an agent updates the project’s dependencies, security fixes first, and proposes them in a tested pull request.',
    task: { title: 'Update dependencies', prompt: UPDATE_DEPENDENCIES_PROMPT,
      params: { repeatable: true, confirm: AGENT_REVIEW, triggers: [{ kind: 'schedule', cron: '0 5 * * 2', recurring: true }] } },
  },
  {
    id: TAG_TASKS_TEMPLATE_ID,
    name: 'Tag tasks daily',
    summary: 'Every day an agent tags the project’s untagged tasks, so the list can be filtered and grouped by tag.',
    // Tagging other people's tasks is task:edit on the project, which a
    // Developer holds for their own tasks only.
    task: { title: 'Tag tasks', prompt: TAG_TASKS_PROMPT, authorization: { level: 'maintainer' },
      params: { repeatable: true, confirm: AUTO_CONFIRM, triggers: [{ kind: 'schedule', cron: '0 7 * * *', recurring: true }] } },
  },
  {
    id: FIX_ERRORS_TEMPLATE_ID,
    name: 'Fix reported errors',
    needs: ['repository'],
    summary: 'Report your software’s errors as `app.error` events keyed by error: each error gets one task that fixes its cause, repeats are counted on it, and it carries on if the error comes back.',
    task: { title: 'Fix reported errors', prompt: FIX_ERRORS_PROMPT, params: { repeatable: true, confirm: AGENT_REVIEW, triggers: [FIX_ERRORS_TRIGGER] } },
  },
  {
    id: 'chat-requests',
    name: 'Chat requests',
    summary: 'Each message to the project’s chat bot becomes a task. Replies in its thread reach the same task.',
    task: {
      title: 'Chat requests',
      prompt: 'Do what this chat message asks. Your final message is posted back to the chat.',
      params: { repeatable: true, confirm: AGENT_REVIEW, triggers: [{ kind: 'event', type: 'chat.mention', recurring: true, title: '{{text}}' }] },
    },
  },
  {
    // Logins are the organization's, so it is installed once, in the CEO
    // project. It needs no computer: only tavya's tools and the person's browser.
    id: RENEW_LOGIN_TEMPLATE_ID,
    name: 'Sign back in to Claude before it expires',
    summary: 'When a Claude sign-in has 3 days left, renews it in the Chrome of whoever signed it in: they click Allow.',
    organizationWide: true,
    task: { title: 'Sign back in to Claude before it expires', prompt: RENEW_LOGIN_PROMPT, authorization: { level: 'maintainer' },
      permissionGrants: ['model-login:renew'],
      params: { repeatable: true, confirm: AUTO_CONFIRM, computer: { provider: 'none' }, triggers: [RENEW_LOGIN_TRIGGER] } },
  },
  {
    // The project's Authorizer (src/domain/judge.ts): saved, never run, it decides
    // for the project. In the organization's CEO project it is the
    // organization's: Super-administrator, organization scope (the API picks
    // the level from the project; installing with `scope: 'organization'` puts
    // it in the CEO project from any of the organization's projects).
    id: JUDGE_TEMPLATE_ID,
    name: JUDGE_TITLE,
    summary: 'The Approver: an Authorizer with the full authority of a project, or of the whole organization, approves agents’ requests for access, vault items and app accounts, so they need not wait for a person.',
    task: { title: JUDGE_TITLE, prompt: judgeAvatarPrompt('project'), authorization: { level: 'maintainer' }, credentialGrants: ['use-credential:*'],
      params: { avatar: JUDGE_AVATAR, judge: ALL_DUTIES } },
  },
];

/** Whether choosing it installs a series rather than running a task. */
export function storeTaskRepeatable(template: Pick<StoreTask, 'task'>): boolean {
  return template.task.params.repeatable === true;
}

/** Whether choosing it saves an Authorizer (never run) rather than a task that runs. */
export function storeTaskIsAvatar(template: Pick<StoreTask, 'task'>): boolean {
  return !!template.task.params.avatar;
}

/** Whether a task is one the project took from store task `template`: a
 *  repeatable one's armed series, an ordinary one's runs, an Authorizer (saved
 *  without running, so a draft). Another draft is not taken yet, and a series'
 *  runs belong to their series. */
export function takenFromStore(task: { params?: Record<string, unknown> }, template: Pick<StoreTask, 'id' | 'task'>): boolean {
  const params = task.params ?? {};
  if (params.template !== template.id || params.runOf) return false;
  if (storeTaskIsAvatar(template)) return !!params.avatar;
  if (params.draft) return false;
  return !storeTaskRepeatable(template) || params.repeatable === true;
}

/** Whether installing this series (arming it the first time) starts its first
 *  run too: its store task says so, and the person has not untied it from it. */
export function runsOnInstall(params: Record<string, unknown> | undefined): boolean {
  if (params?.repeatable !== true || params.runOf || params.draft) return false;
  return STORE_TASKS.find((template) => template.id === params.template)?.runOnInstall === true;
}

/** What a store task needs, so the store can say what is missing. */
export function storeTaskNeeds(template: Pick<StoreTask, 'task' | 'needs'>): StoreNeed[] {
  if (template.needs) return template.needs;
  const triggers = (template.task.params.triggers ?? []) as TaskTrigger[];
  const needs = new Set<StoreNeed>();
  for (const trigger of triggers) {
    if (trigger.kind !== 'event') continue;
    if (trigger.type.startsWith('github.')) needs.add('github');
    if (trigger.type.startsWith('chat.') || trigger.source?.startsWith('chat:')) needs.add('chat');
  }
  return [...needs];
}
