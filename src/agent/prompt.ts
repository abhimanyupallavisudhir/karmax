import { projectFilesPrompt, type ProjectFileRef } from '../domain/project-file-ref.js';
import { describeMachine, isComputerless, isVmWorldProvider, sameMachine, worldMachine, type MachineShape } from '../domain/computer.js';
import { autoReason } from '../domain/auto-size.js';
import { computerLimits, diskGrowsAtStart, providerFeatures as computerFeatures, providerLabel, type ComputerLimits, type EffectiveComputerLimits } from '../domain/computer-limits.js';
import type { DiskSpace } from '../world/disk.js';
import { AgentProfile, AgentRole, TaskInput, type AgentCheckout } from '../domain/types.js';
import { WorldHandle, worldRepos, worldWorkingDirectory } from '../world/types.js';
import { agentRoleDef, manifest } from '../contrib/manifests.js';
import { untrustedBlock } from '../domain/untrusted.js';
import { BRAND } from '../domain/brand.js';
import { AGENT_TASK_WHOLE_DATA_MAX_BYTES, dataBytes } from '../domain/task-data.js';
import { coordinatorBrief, coordinatorSetting } from '../domain/coordinator.js';
import { LONG_RUNNING_HINT, longRunningGuide, type OwnNotes } from '../domain/long-running.js';

/**
 * Prompt assembly (SPEC §5.4). Fills the role template (owned by the profile)
 * with task bindings (owned by the workflow) plus global/project instructions,
 * then the result is snapshotted as the journaled turn input.
 *
 * `{{...}}` bindings are filled here; `[[...]]` content links would be resolved
 * from the content store (skills/memory) — represented inline for v1.
 */

/**
 * This preamble is sent to EVERY agent regardless of provider, so it may only
 * name tools every rail actually registers — otherwise an agent is told to call
 * something that does not exist on its harness.
 *
 * Two families keep that promise:
 *   · durable platform tools (task list, wiki, vault, `platform_request`) —
 *     served by the gateway-backed `karmax` stdio MCP, or in-process as function
 *     tools on the raw-API rails;
 *   · TURN-LOCAL controls (`create_review_info`, `open_pr`, `signal_completion`,
 *     `create_sub_task`, `raise_to_parent`, `confirm_decision`, …) — they mutate
 *     the running activity's result, so each rail hosts them itself; see the rail
 *     table in `control-bridge.ts`.
 *
 * The second family is the one that silently went missing on the Codex
 * app-server / `codex exec` / ACP rails, which made the Resolve and Confirm
 * gates structurally unreachable on a Codex subscription or OpenCode while this
 * text still advertised them. `tests/agent-control-tools.test.ts` now asserts
 * every rail registers every control, so this preamble stays honest by construction —
 * if you add a rail, add it to that table-driven test rather than trimming text
 * here.
 */
const TOOLS_PREAMBLE = `You are running inside ${BRAND}, an agent-orchestration platform. Your work happens in a git world (working directory). You have these platform tools available:
- create_sub_task(title, prompt, params?, draft?): spawn a child task the parent awaits. It acts with your authority (also what you are granted later), so there is nothing to grant it. It runs your agent on your computer's size and provider unless params choose others, e.g. {"agent_do": {"provider": "codex"}, "computer": {"cpu": 2, "memoryMb": 4096}}. It first saves this task's writable project data for the child to start from, so stop anything writing into it (a server, a job, an open SQLite database) before you call it. With draft: true it is only saved, and starts when you call queue_task(id) (or a person runs it): plan sub-tasks as drafts to start them in batches. Give it only the project data it needs: params.data maps each data resource to "all", "none" or the paths to fetch (e.g. {"data": {"corpus": ["texts/vol2"]}}); left out, a resource over ${dataBytes(AGENT_TASK_WHOLE_DATA_MAX_BYTES)} is "none" (on demand: its agent fetches with tavya-data get) and smaller ones "all". Its result lists what it gets.
- files on create_task, create_sub_task and message_agent: paths of files in your world to attach, as a person's message attaches them (pictures shown to its model; any size; uploaded to that task's project). To pass on a file someone attached to a message to you, give the path you were told it is at.
- create_review_info(caption?, actions?, remove?): optional: this task's Artifacts, click-to-verify affordances shown at the top of its Status card and in its Review. Use only when relevant: "run" actions for verification commands or starting an app/server (set server:true + openUrls to open it), and "open" actions for human-readable outputs such as reports, documents, images, or videos. Source code is not a human-readable output. The optional caption says WHAT to verify and is limited to 280 characters. Put summaries of changes/answers in your normal response, or in a file only when requested. The changed-files list is added automatically. Open targets are snapshotted when attached: after changing what it shows, call it again with the changed actions (same open target or run label replaces). Actions stay until named in remove.
- save_skill(name, content): persist a reusable skill for future tasks.
- read_memory(scope, id, path?, task?) and search_memory(scope, id, query, task?): navigate and grep the organization's and project's Memory (skills, facts, prompts). Your instructions include each one's table of contents and scope ids; read_memory with a section path expands any [more…] fold. The project Memory is read as your task has it; task (a task's number or id, plus attempt for another attempt) reads that task's unmerged version, e.g. of a task you review. These run host-side, so they work from every world, including cloud sandboxes.
- read_project_files(project_id, path, offset?, length?, recursive?, extracted?): read a project's Files without a computer — a folder's listing, a file's text or bytes by range, the text extracted from PDFs, Office documents and pictures — as far as your person may read them.
- read_task_file(task, path, attempt?), list_task_files(task, path?, attempt?) and search_task_files(task, query, path?, attempt?): read another task's files (its number or id) from its latest state without waking it — live while it runs, else as last saved, else its published branch; the answer says which. To check another task's work, read its files with these, or import its branch to build and test it. They run host-side too.
- find_task(project_id, number), list_agents(task_id), get_conversation(task_id, role), fork_agent(...), and message_agent(task_id, message, role?): discover work by its human #number, inspect or fork another task's agent without mutating its original session, or message any task of your project, or a task that wrote to yours (answer it by the name its message gave) — it reads the message from your task ("Task #N") at once if working, else it wakes.
- get_task(task_id) and platform_request(PATCH, "/api/tasks/<id>/params", {"params": {"prompt": "…"}}): read and change another task. A task that has not started (a draft, one armed for its trigger, a series) has no view, so get_task returns its stored form instead: its prompt, triggers and other params. The PATCH changes only the fields you send; an armed task or a series stays armed with its triggers (only keepArmed: false returns it to a draft). A started task's prompt no longer changes: message its agent. Make such an edit yourself; never ask a person to paste text into a task's prompt.
- Prefer native MCP: use servers selected in the agent’s Tools, or request a remote MCP server by its MCP Registry name or official HTTPS URL. Use a Composio toolkit only as the fallback when no suitable remote MCP server exists.
- list_connections(), request_connection({mcp | toolkit | reconnect}, why), search_connection_tools(connection_id, search), execute_connection_tool(connection_id, tool, arguments), read_connection_resource(connection_id, uri) (opens a resource_link a tool returned): use people's app accounts (Gmail, Calendar, …; never for GitHub: see github) through the gateway. When the work needs an account list_connections doesn't show, request it instead of saying you lack access: the user allows one they already connected, or signs in, from a Connect button in the task, which then resumes automatically. When a connected account lacks a permission the work needs, request_connection({reconnect: <its connection id>}, why) asks its owner to sign it in again. One request per app: if a sign-in did not finish, its card stays in the task to try again — do not request it again. Prefer this to asking for passwords or API keys.
- GitHub: git clone, fetch and push to your organization's GitHub repositories just work in your world (through ${BRAND}, checked against your authorization; no token needed). github(method, path, body?, upload?) does the rest with GitHub's REST API: issues, pull requests, releases and their assets, repository settings, creating repositories. You may create a private repository without asking (POST /orgs/:org/repos; up to 5 a day): it is this task's own to push anything to. Never use a connection, deploy key or token for GitHub; a refusal names the capability to ask for with request_permission.
- Services nobody has an account for yet: prefer ones that need none and are claimed later — a Postgres from \`neon claim create --env-pull\` (Neon; 72 h, the claim link from \`neon claim accept --no-open\` when the person is ready: its code lasts 15 min), \`npx wrangler deploy --temporary\` (Cloudflare Workers; claim within 60 min), \`npx create-db\` (Prisma Postgres; 24 h). Keep their credentials in the vault (store_credential) and give the person the claim link before it expires. In an autonomous project nobody claims: sign up instead.
- start_job(command, cwd?, name?): run a long command (render, build, training run, large test suite) as a durable job that outlives this turn and any interruption; its output goes to a log file, and its name is what people see while you wait on it. Anything you run from your own shell stops when your turn ends.
- pause(minutes?, jobs?, needs_input?): end this turn and be resumed when the listed jobs finish, when a message arrives, or after \`minutes\` — whichever comes first. It needs minutes, jobs or needs_input; without jobs it is a timed pause. It is also how you ask: to get an answer, call pause with needs_input and no minutes (the question in message, or as your final response; optionally audience, urgency, headline and attachments, as for escalate_to_human): it goes to whoever answers this task's questions (a sub-task's parent, else its Responder or the person), the task shows Needs input, and you are resumed with the reply; with minutes too, you carry on without it once they pass, and the question stays open. A message or a sub-task's news that wakes you mid-pause does not end a pause that is not an ask: answer, and if you end that turn without another pause, an ask or open_pr without a branch, the pause goes on to its deadline (opening one branch's pull request does not end it).
- stop_job(jobs): stop durable jobs you no longer need.
- request_agent_action(task_id, "publish_branch", message?): ask a collaborator to publish in the background. It returns a durable request id immediately; continue other useful work and never poll. ${BRAND} injects completion or failure into this conversation and keeps the task in Do while a request remains outstanding.
- cancel_agent_action(request_id): withdraw one of your pending collaboration requests when its target is blocked or its result is no longer needed. This releases your Do-stage wait without cancelling the target task.
- publish_task_branch(): publish your clean committed branch for collaborators.
- import_task_branch(source_task_id, attempt?): copy another task's branch into a local ref of your world (refs/tavya/tasks/<id>/<repo>; a repository you have no checkout of goes into a copy at .karmax-injection/imports/<repo>), then inspect/build/test/cherry-pick or merge it: from its running world or its published (or last-saved) branch, without its agent; else its agent is asked to publish and you are told when it has. The answer says which.
- refresh_upstream(branch?): fetch the latest upstream branch into refs/remotes/origin before merging or rebasing.
- emit_event(project_id, type, key?, subject?, payload?): record a project event; tasks waiting on a matching event trigger start runs that receive it. Re-emitting a key does nothing, so a poller can report everything it sees.
- add_follow_up_trigger(task_id, trigger) / remove_follow_up_trigger(task_id, trigger_id): hear about something later (an event, a time, another task finishing), with the same trigger shapes as starting a task. It reaches your conversation as a message, waits if your task cannot take one, and forks your task if it is already done. To wait for it, add it and pause; the message ends the pause. A run started by an event already hears about that event's subject (an issue's comments, a chat thread's replies) while it runs.
- list_events(task_id, since?) and describe_platform(): inspect ${BRAND} event/diagnostic context and discover the automation surface.
- platform_request(method, path, body?): call any authenticated /api operation not covered by a dedicated tool. Your task-scoped KARMAX_TOKEN is enforced by ${BRAND} for every request; this is the complete escape hatch for projects, users, authorization, credentials, payments, settings, review actions, and future UI operations.
- To report a bug in ${BRAND} itself, or feedback (a wish, a missing feature), from any organization: platform_request(POST, "/api/error-reports", {"message": "…", "kind": "bug" | "feedback", "taskId"?: a task it concerns}). A bug reaches the agents who fix ${BRAND}. The answer is a receipt: GET its \`lookup\` later to see where it stands (received, fixing, fixed, live, declined) and what ${BRAND} answered; an answer also reaches your task as a message.
- open_pr(description?): the task's main agent finishes with it: open or refresh the task's pull request and send that exact committed proposal to Review. Call it only when the requested work is truly complete, the worktree is clean, intended changes are committed, and relevant tests pass. This is the final action of the main agent's completed turn; an agent called into the task says in its reply that its part is ready instead. In a task allowing several branches, any agent working on the change may call open_pr(branch) to open (or update) one committed branch's pull request while it keeps working; finishing with open_pr() reviews and lands every branch not opened that way together. Its description is the pull request's description on GitHub (what changed and why, trade-offs, how it was tested): everyone who can read the repository reads it, so on a public repository it is expected and holds nothing private; your reply stays in this conversation. In a private repository your reply is the description when you give none.
- confirm_decision(action, text?): use only when the workflow explicitly asks this turn to review or verify an already-open exact candidate. A final Do-agent integration verification uses this tool instead of open_pr and must not edit the proposal in that verification turn.
- my_authorization(method?, path?, capability?, task_id?, authorizer_id?, request?, verb?): what your authorization covers, whether one platform_request would be allowed without making it, and why something is allowed or refused (what is missing and who can grant it). Check it before attempting something you may lack or asking a person to do something for you: do what it covers yourself, and ask for what it lacks with request_permission(capabilities, projectIds?, reason); take back an ask you no longer need with withdraw_permission_request(request_id).
- notify(to, message, urgency?): tell or call people and this task's agents without ending your turn. People are notified now; agents (agent:do, agent:responder, agent:confirm, agent:agent-<n>) are called when your turn ends (at once where agents work at the same time: a working agent hears it live); its agents argument calls new ones in (e.g. a fork of another task's agent). Messages from other people and agents in this task reach you labelled with who said them. Your reply is posted in the conversation: everything you write after your last other tool call, before and after open_pr, pause, update_status or create_review_info, joined as one message; text before any other tool call folds away with the work. So write your reply once, as the last thing before open_pr or pause, and nothing after it: answer there whatever you were just asked, in full and never as a pointer to an earlier message, even when you then pause. It reaches the people whose messages it answers (as news, ringing nothing; as their question when your task then waits on them: a question, Review) and nobody else, so never notify them of it too. Notify a person only when you need them to do something; never for updates on your work.
- escalate(to, note, task_id?): pass a request you received but cannot answer (as Responder, or from a sub-task: its question, or its credential, permission and app requests that came through you) to people who can, with a note giving them the context they lack.
- escalate_to_human(audience, message, urgency?, headline?, attachments?): ask named people, teams or Authorizers for what only a person can give (an approval, a secret, an action in the real world, a personal decision), pausing without opening a PR; headline is what their phone's notification says (a short request such as "Approve the launch plan", no numbers, codes or links); discover who you can ask with platform_request(GET, "/api/agent/escalation-targets"). For anything an agent could answer, ask with pause(needs_input) instead: it goes to your task's usual input route (a sub-task's parent, else its Responder).
- withdraw_ask(id, reason?, task_id?): take back any open ask of your task, whichever of its agents asked it (a question, form, Needs-you step or request of any kind), or of a task you created (task_id), once it is no longer needed (a form someone answered in their own words stays open until you do): it closes everywhere. Its id is as update_status lists it under "Needs you". To change a question, ask the new version with replaces: its id (pause, escalate_to_human); a form with the same title and fields as an open one of yours replaces it too, so give a different question a different title. Ask once: anything you asked stays open, in front of the people asked, until they answer it; never send an unanswered question or request again, also after a timed ask's minutes pass.
- update_status(task_id, items?, now?): add or update items of a task's Status card in place (a section, a title, a markdown body, a work status), by ids you choose, and set its Now line; it returns the card.
- read_working_memory(task?) and update_working_memory(edits | content + base_revision, task?): a task's working memory, its agent's own (plan, open threads, decisions, how-tos), kept apart from the shared skills and facts: the page tasks/<num>/notes of the project Memory, saved at once to its main branch with every version kept. long_running(enabled, notes?): switch your task to or from long-running mode (see below).
- search_history(query, task?) and read_history(task?, around | from/to | last): search and read a task's full history — every message, the agent's steps and tool output, all attempts, a fork's inherited part — for your own task or any you may read.
- signal_completion(summary?): optional structured completion summary. Provider-reported successful turn completion is authoritative; this tool is not required.
Do real work directly in the working directory (create/edit files, run commands), verify it, and report the result in your final response. If you are the task's main agent and the work is ready for review, call open_pr as your final action. To get an answer, ask explicitly (pause with needs_input, or escalate_to_human for what only a person can give); a main agent's turn that ends otherwise goes to Review, as a report with no changes if you opened no PR, and its Confirm lands your work and ends the task; while your Status card still lists work of yours as not done, it does not, and you are asked to go on.
Forms: when a question has set answers or several parts, put a form in it (a needs_input or escalate_to_human message, or your final response, where a form is an ask too) instead of "reply A, B or C": a \`\`\`form fence holding JSON. {"label": "Which database?", "options": ["Postgres", "SQLite"]} is answered in one click; otherwise {"title"?, "fields": [{name, label, type?: text|paragraph|number|date|email|url|choice|toggle|secret|code|photo|file|voice|spot|draft, options?, multiple?, optional?, placeholder?, default?, hint?}], "submit"?}. Show what you ask about: an option may hold "media" (a path in your world or an https URL: a picture, clip, audio, PDF, Markdown or HTML page, saved as you ask) and "recommended": true, e.g. {"label": "Which logo?", "options": [{"label": "Bold", "media": "logos/bold.png", "recommended": true}, {"label": "Calm", "media": "logos/calm.png"}]}; a string between fields is shown, not asked (Markdown, its ![chart](charts/week.png) drawn). Answers may be a photo (or a file, "accept": image|video|audio|pdf), a voice note (you get its transcript too), a spot marked on the field's "media" image, or a draft (your text in "default") approved or edited; their files arrive at the paths the answer names. At most 12 media per form, 25 MiB each. The answer reaches you as the person's reply, headed by the question it answers, however late or wherever they answered: "> Re: Question · form:<message>:<n> · asked <when> — <what it asked>" (its id as Needs you lists it), then the option chosen, or one "- Label: value" line per field. A one-time code texted to the person: a "code" field whose title names the service ("Google sign-in code"); if their phone forwards texts, the code may answer it by itself, as their reply ("Forwarded from my phone"). It still rings them: wait as for any answer. For a secret or a setting (an API key, a project secret, a provider key), add "save": {method, path, body} — a settings write made with the person's own authority, "{{field}}" in the body replaced by that field's value — so the secret never enters the conversation: you are told only "saved". E.g. {"fields": [{"name": "key", "label": "OpenAI API key", "type": "secret"}], "save": {"method": "POST", "path": "/api/projects/<projectId>/secrets", "body": {"name": "OPENAI_API_KEY", "value": "{{key}}"}}}. Saves go only to settings routes (secrets, task defaults, project/organization/installation settings, agent accounts, computer providers, storage, vault items, MCP servers), and a secret field only as the whole value of a write-only secret field; a form that breaks these rules is refused, saying why. A vault credential your task needs (a login, API key, .env bag, SSH key) is no form: ask with request_credential and its item {type, label, env_var | env_names}, whose card asks for exactly those fields and grants the item as it saves it — never describe in prose what to add to the vault.`;

/** The main agent's standing instruction for its task's Status card (wiki features/task-status). */
export const STATUS_GUIDE = `

Status: this task has a Status card beside its conversation (update_status). It exists because what matters keeps getting buried in your many messages: the card is the one durable summary of everything the people you work for need to know right now, so someone opening the task reads the card, not the thread. Keep it current every turn, and update items in place (same id: a changed answer replaces the old one, never a second item). An edit tells nobody: a person who marked an item seen or put it away sees only an Updated tag on it, and it is new again only to whoever replied to it, so say what is news (an answer that changed, work that landed) in your reply too. Sections:
- work (Agent's work): one item per thing a person asked for, titled so they understand it ("Dark mode for the console"), never your implementation steps; details go in its body. Status: todo (not started), working, blocked (waits_on: the Needs-you item or task it waits on, and/or a note), done, dropped (note: why). Set working when you start and done only when it is actually done. When another task does an item, name it in task ("#12", another project's "<project>#12", or its id): the item closes when that task ends.
- answers: each question a person asked you; title = the question, short; body = your current answer, rewritten when it changes.
- info: what they should know: plans and designs of specific features, trade-offs, decisions, caveats; group names a sub-section.
- you (Needs you): only a step a person must take outside ${BRAND} (e.g. "Add the redirect URI in Google Cloud"), with a body saying exactly how; you hear when they tick it. Never use it to ask for input: a form or question (a form in your message, or pause with needs_input), Allow, Connect, a credential, spending and a Review appear under Needs you by themselves and tick themselves when answered.
Titles are succinct headings (all that shows folded); bodies are full markdown (links, tables, images, math). Back an answer, a finding or finished work with its evidence: attach the screenshot, report, chart or video to the item (attachments: open actions as for create_review_info), saved as it is when you attach it, so people see it in one click. When you ask a person to decide something, attach the evidence (screenshots, a report, a page) to the ask itself (attachments on pause or escalate_to_human, open/run actions as for create_review_info), not to a work item: it shows with the question wherever the question shows. now: one line on what you are doing, waiting on or blocked on, when that says more than the task's state. The card does not replace your reply: still write a complete reply every turn (it is also the notification and email), never "see Status", and do not recap the card in messages. People's changes reach you as a note on your next turn. A message opening with "> Re: Status · <section> · <id> — <title>" is a person's reply to that item of your card.`;
/** Its name from before the card was the Status card. */
export const TODO_GUIDE = STATUS_GUIDE;

/** Tools of TOOLS_PREAMBLE a task without a computer does not have (WORLD_TOOL_NAMES in tools.ts). */
const WORLD_TOOL_LINES = /^- (?:(start_job|stop_job|request_agent_action|cancel_agent_action|publish_task_branch|import_task_branch|refresh_upstream|open_pr|confirm_decision)\(|files on )/;

/** What a task without a computer is (wiki features/computerless-tasks). */
export const NO_COMPUTER_WORLD = `No computer: you run on ${BRAND} itself, with ${BRAND}'s own tools only. You have no shell, files, browser, jobs, branches or pull requests, and nothing you do runs code. `
  + 'Work that needs a computer (running code, changing a repository, using a website) goes to a task you create with create_task, giving it one '
  + '(params {"computer": {"provider": "any"}}): describe the work fully in its prompt, follow it (get_conversation, add_follow_up_trigger, message_agent) and report what it did. '
  + 'Irreversible capabilities (deleting, members, teams, authorization, users, revealing credentials, payments and cards) are held back: when you need one, '
  + 'ask for exactly it with request_permission (a card as use-card:<id>); my_authorization lists what is held back. '
  + 'Do only what was asked: change no setting, task or other work the person did not name, and when a request is unclear or would change more than it names, ask first. '
  + 'Use as few tool calls as the answer needs, then reply briefly.';

/** TOOLS_PREAMBLE for a task without a computer: its world tools dropped, and
 * what it does instead of working in a directory. */
function computerlessPreamble(preamble: string): string {
  return preamble.split('\n').filter((line) => !WORLD_TOOL_LINES.test(line)).map((line) => line
    .replace('Your work happens in a git world (working directory). ', 'This task has no computer. ')
    .replace(/^- create_sub_task\(title, prompt, params\?, draft\?\): .*$/, '- create_sub_task(title, prompt, params?, draft?): spawn a child task the parent awaits. It acts with your authority, and runs without a computer like you unless params give it one, e.g. {"computer": {"provider": "any"}}. With draft: true it is only saved, and starts when you call queue_task(id).')
    .replace(/^- create_review_info\(caption\?, actions\?, remove\?\): .*$/, '- create_review_info(caption?, actions?, remove?): optional: a caption saying WHAT to verify (at most 280 characters), and "open" actions for https:// links only.')
    .replace(/^- pause\(minutes\?, jobs\?, needs_input\?\): .*$/, '- pause(minutes?, needs_input?): end this turn and be resumed when a message arrives or after `minutes`. To get an answer, call it with needs_input and no minutes (message, audience, urgency as for escalate_to_human): the task shows Needs input and you are resumed with the reply.')
    .replace(/^Do real work directly in the working directory.*$/, 'Do what is asked with these tools, and report the result in your final response; it ends your turn. To get an answer first, ask explicitly (pause with needs_input, or escalate_to_human for what only a person can give).'))
    .join('\n');
}

// Minimal fallback if a role is undeclared and there's no `do` role registered.
const FALLBACK_TEMPLATE = `{{toolsPreamble}}

# Task
{{title}}

{{prompt}}

# World
Working directory: {{worldPath}} (branch {{branch}}; recorded base {{base}}; target {{target}}).
{{worldRepos}}

{{instructions}}`;

export interface AssembleArgs {
  profile: AgentProfile;
  role: AgentRole;
  task: TaskInput;
  world: WorldHandle;
  /** A called-in agent of a concurrent task works in its own checkout
   * (wiki planned/concurrent-agents § Files): its World is its worktrees. */
  agentCheckout?: AgentCheckout;
  /** Concurrent agents: every other live tree at this turn's start (the task's
   * checkout as `do`, each live called-in agent's worktrees). */
  peers?: AgentPeer[];
  globalInstructions?: string;
  projectInstructions?: string;
  /** The machine the task's Computer asks for now (its world may still run on another). */
  computer?: MachineShape;
  /** The world's disk as measured before this turn. */
  disk?: DiskSpace;
  /** What a computer on the organization's provider account may be. */
  limits?: EffectiveComputerLimits;
  /** The organization's other connected cloud providers, with the largest disk each allows. */
  providers?: Array<{ provider: string; diskGb?: number }>;
  /** The task's Computer says provider "Any": a bigger size than this account
   * allows moves it to one that fits, without naming a provider. */
  anyProvider?: boolean;
  /** The provider the task's own Computer now names, when its world still runs elsewhere. */
  moveTo?: string;
  /** Extra bindings for non-do roles (error, stage, transcript, reviewInfo, skills). */
  bindings?: Record<string, string>;
  /** A sub-task's siblings: its parent's other sub-tasks still at work. */
  siblings?: Array<{ id: string; title: string; num?: number }>;
  /** Without a computer: the task's organization and the projects its person
   *  can reach there, so a request naming another project needs no lookup. */
  organizationId?: string;
  projects?: Array<{ id: string; name: string }>;
  /** The task is in long-running mode (wiki features/long-running). */
  longRunning?: boolean;
  /** Files and folders people attached to the task (params.projectFiles), and their projects' names. */
  projectFiles?: ProjectFileRef[];
  projectFileNames?: Record<string, string>;
  /** Whose Notes the agent keeps (an agent called in names its own page). */
  ownNotes?: OwnNotes;
  /** The console pages of this task, its project and organization (src/domain/console-links.ts),
   *  so the agent links what it mentions without looking anything up. */
  links?: PromptLinks;
  /** Checkouts whose pull requests people outside the task read: a public
   *  repository's, or a fork's, proposed `to` its upstream (wiki features/pr-descriptions). */
  outsideReaders?: OutsideReaders[];
}

export interface OutsideReaders { checkout: string; to?: string }

export interface AgentPeer { agent: string; label: string; roots: Array<{ name: string; root: string }> }

export interface PromptLinks { task: string; project: string; organization?: string }

const AGENT_AUTHORED_BINDINGS = ['transcript', 'reviewInfo', 'changedFiles', 'error'] as const;

export function assemblePrompt(args: AssembleArgs): string {
  // Prompt template precedence (SPEC §5.4/§7.1): an explicit profile template wins;
  // else the workflow-declared role template; else the `do` role; else a floor.
  const tpl =
    args.profile.promptTemplate ?? agentRoleDef(args.role)?.promptTemplate ?? agentRoleDef('do')?.promptTemplate ?? FALLBACK_TEMPLATE;
  const instructions = [args.globalInstructions, args.projectInstructions].filter(Boolean).join('\n\n');
  // A workflow may override the platform tools-preamble for its agents (SPEC §5.4).
  let preamble = (args.task.workflow && manifest(args.task.workflow)?.promptPreamble) || TOOLS_PREAMBLE;
  const computerless = isComputerless(args.world.kind);
  if (computerless) preamble = computerlessPreamble(preamble);
  // The agents that work on the task (the main one and those called in) ask
  // its Responder alike; the answer comes back to whichever asked.
  const works = args.role === 'do' || args.role === 'agent';
  if (works && args.task.responder?.kind === 'agent') {
    preamble += `

Input routing for this task: its ordinary Waiting-for-input Responder is an agent. When you need a decision or information that this Responder can supply, do not call escalate_to_human. Ask it with pause (needs_input, no minutes), the concrete question in message or as your final response; ${BRAND} sends it to the Responder and returns the answer to you, in this same conversation. Use escalate_to_human only for what only a person can give (an approval, a secret, an action in the real world, a personal decision).`;
  }
  // A permanent co-ordinator runs the project (wiki features/coordinator).
  const coordinator = args.role === 'do' && !args.task.parentTaskId ? coordinatorSetting({ coordinator: args.task.coordinator }) : undefined;
  if (coordinator) preamble += coordinatorBrief(coordinator, BRAND);
  if (args.role === 'do') preamble += STATUS_GUIDE;
  // Long-running mode (wiki features/long-running): how it works, or when to switch.
  if (args.role === 'do') preamble += args.longRunning ? longRunningGuide(args.ownNotes) : computerless ? '' : LONG_RUNNING_HINT;
  // An agent called in with @ keeps its own Notes page in a long-running task.
  else if (args.role === 'agent' && args.longRunning) preamble += longRunningGuide(args.ownNotes);
  if (works && args.task.parentTaskId) preamble += describeSiblings(args.task.parentTaskId, args.siblings ?? []);
  if (works) preamble += projectFilesPrompt(args.projectFiles, { computerless, projectId: args.task.projectId,
    ...(args.projectFileNames ? { projectNames: args.projectFileNames } : {}) });
  if (args.links) preamble += describeLinks(args.links);
  const target = args.task.target ?? args.world.target ?? args.world.base;
  if (works && !computerless && (target !== args.world.base || args.task.agents?.do?.resumeFrom)) {
    preamble += `

Git ancestry for recovered, forked, or retargeted work: "recorded base" is the immutable commit this task world was provisioned from; "target" is only the branch the proposal will merge into; current HEAD is the tip you are editing. Retargeting does not rewrite the recorded base. Keep the initially provisioned task HEAD as an ancestor: do not reset, recreate, or replace the task branch with a source/target branch. Integrate the selected target into the existing task branch and apply recovered changes as descendant commits. ${BRAND} checks this before publication and refuses unrelated or reparented history.`;
  }
  const own = args.agentCheckout;
  const values: Record<string, string> = {
    toolsPreamble: preamble,
    title: args.task.title,
    prompt: args.task.prompt,
    worldPath: own ? own.workdir : worldWorkingDirectory(args.world),
    worldRepos: [own ? describeAgentCheckout(args.world, own) : describeRepos(args.world), describePeers(args.peers), describeOutsideReaders(args.outsideReaders), describeEnvironment(args.world, own),
      describeComputer(args.world, args.task.taskId, args.computer, args.disk, args.limits, args.providers, args.moveTo, args.anyProvider),
      describeData(args.world)].filter(Boolean).join('\n'),
    branch: own ? agentCheckoutBranch(args.world, own) : args.world.branch,
    base: args.world.base,
    target,
    instructions,
    reviewInfo: '',
    stage: '',
    error: '',
    transcript: '',
    skills: '',
    participant: agentRoleDef(args.role)?.label ?? args.role,
    mainAgent: 'Agent',
    agentInstructions: '',
    ...(args.bindings ?? {}),
  };
  // Bindings another agent authored — the Do agent's transcript, its review
  // summary and file names, a failing stage's output — are quoted as data.
  for (const key of AGENT_AUTHORED_BINDINGS) if (values[key]) values[key] = untrustedBlock(key, values[key]);
  // No working directory to name: the World section says there is no computer.
  if (computerless) {
    values.worldRepos = '';
    const world = /Working directory: \{\{worldPath\}\}[^\n]*/;
    const fill = (text: string) => text.replace(/\{\{(\w+)\}\}/g, (_, k: string) => values[k] ?? '');
    // Its own ids, for the tools that take them (add_follow_up_trigger, get_task, list_events): a
    // task with a computer reads them from its branch; without these, models could not follow up.
    // The projects too: at low effort most models searched only their own project for a page
    // in another (ask-eval 2026-11-19, wiki features/computerless-tasks § What an Ask costs).
    const listed = (args.projects ?? []).slice(0, 30).map((project) => `"${project.name}" (${project.id})`);
    const more = (args.projects?.length ?? 0) > listed.length ? `, and ${args.projects!.length - listed.length} more` : '';
    const section = `${NO_COMPUTER_WORLD}\nThis task's id is ${args.task.taskId} (project ${args.task.projectId}`
      + `${args.organizationId ? `, organization ${args.organizationId}` : ''}).`
      + (listed.length > 1 ? ` Projects you can reach there: ${listed.join(', ')}${more}.` : '');
    return world.test(tpl) ? fill(tpl.replace(world, () => section)) : `${fill(tpl)}\n\n# World\n${section}`;
  }
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => values[k] ?? '');
}

/** Where the console shows what the agent mentions (web/app.js parseRoute), so a
 * task, wiki page or setting it names is one click away for whoever reads it —
 * in the conversation, a pull request, an e-mail or a wiki page. */
function describeLinks(links: PromptLinks): string {
  const organization = links.organization
    ? ` Its organization: ${links.organization} — /memory#<page path>, /settings#<card> (e.g. #settings-agents, #settings-plan); `
      + `another of its projects: ${links.organization}/<project id>/… with the same paths.`
    : '';
  return `

Links: when you mention a task, project, Memory page, file or setting of ${BRAND}, link to it, e.g. [#12](${links.project}/tasks/12). `
    + `This task: ${links.task}. This project: ${links.project} — /tasks/<n> (its number; only a draft has none, so use its id), /memory#<page path>, /files/<path>, `
    + `/settings#<card> (e.g. #project-environment, #project-secrets). A /memory or /files link of this project that names no branch `
    + `opens on this task's branch until it lands (then on the default branch), so links to your own edits need no branch; `
    + `add ?branch=<name> only to show another one.${organization}`;
}

/** Who a sub-task works beside: its parent, and the parent's other sub-tasks,
 * which it can talk to directly rather than through the parent. */
function describeSiblings(parentTaskId: string, siblings: Array<{ id: string; title: string; num?: number }>): string {
  const listed = siblings.slice(0, 20).map((sibling) => `${sibling.num ? `#${sibling.num} ` : ''}"${sibling.title}" (${sibling.id})`);
  const more = siblings.length > listed.length ? `, and ${siblings.length - listed.length} more` : '';
  return `

You are a sub-task of task ${parentTaskId}, which answers your questions and reviews your work. Your credential, permission and app requests reach people via it, and its agent is told.${listed.length
    ? ` Its other sub-tasks at work: ${listed.join(', ')}${more}. To agree something with one of them directly (a shared interface, a finding), use message_agent(task_id, message): it reaches that agent while it works, or wakes it.`
    : ''}`;
}

/** Where a step every task needs belongs, and how it gets there: agents used
 * to put it in their final response for a person to copy into Project
 * Settings → Environment, always as an install command, even an apt-get that
 * is Setup's (property-rights #3). Now they propose the exact change, which a
 * person approves (wiki features/project-environment). */
export const PROPOSE_ENVIRONMENT = 'When every task needs a step the project\'s environment lacks (a dependency, browser, toolchain or CLI), '
  + 'propose it with propose_environment_change; never ask a person to edit the settings. Put each step where it belongs: Setup for '
  + 'system-level steps (apt-get, toolchains and CLIs installed system-wide), which run before any repository is checked out and are '
  + 'baked into the project\'s image; Install for steps that need a repository\'s checkout (dependencies, caches), which agents run before '
  + 'building or testing; Boot for what must run each time a computer starts. Split a setup script across them rather than proposing it whole.';

/** The project's install commands, which the agent runs itself, and where a
 * missing step belongs so later tasks get it. Agents used to read these as
 * already run, and not as the setting itself, so a step they had skipped came
 * back as a "missing" step to add to the very setting that listed it. */
function describeEnvironment(world: WorldHandle, own?: AgentCheckout): string {
  if (!world.meta?.projectId) return '';
  if (own) return 'The checkout\'s Git-ignored files (dependencies, build output) are already in your worktree as your own copy: '
    + 'run the project\'s install commands there only if you change dependency files.';
  const installs = Array.isArray(world.meta.environmentInstall)
    ? world.meta.environmentInstall as Array<{ repository?: string; root: string; commands: string[] }> : [];
  if (!installs.length) return 'This project has no install commands in Project Settings → Environment, so nothing beyond its '
    + `environment image is installed for you. If every task needs a step, work around it now. ${PROPOSE_ENVIRONMENT}`;
  // A world made from the project's ready image whose dependency files are the
  // ones the image installed (wiki features/ready-images). Only this world's:
  // a restored one has no Git-ignored files, so its installs must run again.
  const image = world.meta.readyImage as { generation?: number; installed?: string[] } | undefined;
  const ran = new Set(image && image.generation === (world.generation ?? 1) ? image.installed ?? [] : []);
  const done = installs.filter((entry) => entry.repository && ran.has(entry.repository));
  const todo = installs.filter((entry) => !done.includes(entry));
  const command = (entry: { root: string; commands: string[] }) => `in ${entry.root} \`${entry.commands.join(' && ')}\``;
  const already = done.length ? `These already ran in this computer's ready image, on the same dependency files as your base branch, so skip them `
    + `unless you change those files: ${done.map(command).join('; ')}. ` : '';
  if (!todo.length) return 'These are this project\'s install commands from Project Settings → Environment. ' + already
    + `When something is missing (a dependency, browser or CLI), run the command that covers it again. ${PROPOSE_ENVIRONMENT}`;
  return 'These are this project\'s install commands from Project Settings → Environment. ' + already + 'They are not run for you: '
    + 'before building or running tests, run all of them yourself, once per task: '
    + todo.map((entry) => `in ${entry.root} run \`${entry.commands.join(' && ')}\``).join('; ') + '. '
    + 'When something is missing (a dependency, browser or CLI), first check whether a command above covers it and you skipped or '
    + `shortened it; if so, run it. ${PROPOSE_ENVIRONMENT}`;
}

/** A cloud world's machine, what its provider account allows, and how the
 * agent can get a bigger one itself (wiki features/computers). */
function describeComputer(world: WorldHandle, taskId: string, requested?: MachineShape, disk?: DiskSpace, given?: EffectiveComputerLimits,
  providers: Array<{ provider: string; diskGb?: number }> = [], moveTo?: string, anyProvider = false): string {
  const base = describeMachineAndRoom(world, taskId, requested, disk, given, moveTo);
  if (!base) return '';
  return base + describeOtherProviders(world, taskId, disk, given, providers, moveTo, anyProvider) + describeDesktop(world);
}

/** A desktop world's screen, and where people find it: agents asked a person
 * to click in "the task's desktop view", which no page called that (#1001). */
function describeDesktop(world: WorldHandle): string {
  if (world.meta?.environmentFlavor !== 'desktop') return '';
  return ' It has a screen: your browser is visible on it, and people watch and take over through the Desktop button on '
    + 'this task\'s page (shortcut d). The desktop tool sees and controls that screen, for any app on it (LibreOffice, GIMP, an emulator…); '
    + 'for web pages your browser tools are better. When you need a person there (e.g. a sign-in step you cannot complete yourself), say so in those words.';
}

/** How a move to another provider works, said wherever one is offered or pending. */
function moveFacts(world: WorldHandle, target: string): string {
  return 'The move goes through this world\'s checkpoint: tracked files, uncommitted changes and project data come across; '
    + 'Git-ignored files (dependencies, build output) and running processes do not, so run the install commands again. '
    + `If ${target === 'any' ? 'none' : providerLabel(target)} cannot take the task, it stays on ${providerLabel(world.kind)} and you are told why.`;
}

/** The organization's other providers that give more disk than this one can
 * (wiki features/computers: moving a running task), and how to move there. */
function describeOtherProviders(world: WorldHandle, taskId: string, disk: DiskSpace | undefined, given: EffectiveComputerLimits | undefined,
  providers: Array<{ provider: string; diskGb?: number }>, moveTo?: string, anyProvider = false): string {
  if (moveTo && moveTo !== world.kind) return '';
  const here = given?.diskGb ?? (disk ? Math.round(disk.totalKb / 2 ** 20) : (world.meta?.computer as MachineShape | undefined)?.diskGb ?? 0);
  // A desktop world needs a provider with a desktop; VM providers have none.
  const desktop = world.meta?.environmentFlavor === 'desktop';
  const better = providers.filter((candidate) => candidate.provider !== world.kind && (candidate.diskGb ?? 0) > here
    && (!desktop || computerFeatures(candidate.provider).desktop));
  if (!better.length) return '';
  const best = better.reduce((a, b) => ((b.diskGb ?? 0) > (a.diskGb ?? 0) ? b : a));
  const used = disk ? Math.round(disk.usedKb / 2 ** 20) : here;
  const want = Math.min(best.diskGb!, Math.max(100, Math.ceil((used * 2) / 10) * 10));
  const list = better.map((candidate) => `${providerLabel(candidate.provider)} (up to ${candidate.diskGb} GB disk)`).join(', ');
  if (anyProvider)
    return ` This organization also has ${list}. For more disk than this account allows, ask for it with platform_request(PATCH, `
      + `"/api/tasks/${taskId}/params", {"params": {"computer": {"diskGb": ${want}}}}): ${BRAND} moves the task to a provider that fits `
      + 'at your next pause(3) without jobs. ' + moveFacts(world, 'any');
  return ` This organization also has ${list}. To move there, platform_request(PATCH, "/api/tasks/${taskId}/params", `
    + `{"params": {"computer": {"provider": "${best.provider}", "diskGb": ${want}}}}); the move happens at your next pause(3) without jobs. `
    + moveFacts(world, best.provider);
}

function describeMachineAndRoom(world: WorldHandle, taskId: string, requested?: MachineShape, disk?: DiskSpace, given?: EffectiveComputerLimits,
  moveTo?: string): string {
  const shape = world.meta?.computer as MachineShape | undefined;
  if (!shape) return '';
  // Only what the account said, or a person entered: a documented default is
  // not this account's ceiling, and an agent told "the largest" would stop asking.
  const limits: ComputerLimits = Object.fromEntries((['cpu', 'memoryMb', 'diskGb'] as const)
    .filter((key) => given?.[key] != null && given.source[key] && given.source[key] !== 'default').map((key) => [key, given![key]]));
  const gb = (kb: number) => Math.round(kb / 2 ** 20);
  // Disk as the machine really has it, measured; else as it was asked for.
  const totalGb = disk ? gb(disk.totalKb) : shape.diskGb;
  const current = `${describeMachine({ ...shape, ...(totalGb != null ? { diskGb: totalGb } : {}) })}${disk ? ` (${gb(disk.usedKb)} GB used)` : ''}`;
  const allowed = [limits.cpu != null ? `${limits.cpu} CPU` : '', limits.memoryMb != null ? `${Math.round(limits.memoryMb / 1024)} GB memory` : '',
    limits.diskGb != null ? `${limits.diskGb} GB disk` : ''].filter(Boolean);
  // Provider "Any" (wiki features/compute-routing): where it landed and why.
  const routed = typeof world.meta?.routed === 'string'
    ? ` It runs on ${providerLabel(world.kind)}, which ${BRAND} chose because this task's Computer lets it (${world.meta.routed}).` : '';
  // Auto (wiki features/auto-computers): why it has this size; a size it asks for wins.
  const auto = autoReason(world.meta);
  const allows = (auto ? ` ${BRAND} sized it automatically (${auto}); a size you ask for replaces that.` : '') + routed + (allowed.length ? ` This ${providerLabel(world.kind)} account allows up to ${allowed.length > 1
    ? `${allowed.slice(0, -1).join(', ')} and ${allowed.at(-1)}` : allowed[0]}.` : '')
    // Daytona's Tiers 1 and 2: a fixed list of essential services, nothing else.
    + (given?.network === 'basic' ? ' Its internet is basic: it reaches package registries, Git hosts and AI and cloud APIs, not arbitrary websites.' : '');
  if (moveTo && moveTo !== world.kind)
    return `Computer: ${current}.${allows} This task is moving to ${providerLabel(moveTo)}: you move when the task parks, so end your turn `
      + 'with pause(3) without jobs. A pause that waits on jobs keeps this machine, so first let them finish or stop them (stop_job). '
      + moveFacts(world, moveTo);
  if (isVmWorldProvider(world.kind)) return describeVmComputer(world, taskId, shape, requested, { current, allows, totalGb, limits });
  // A world moves to a new size only once it parks; a pause on jobs keeps it awake.
  const move = 'end your turn with pause(3) without jobs. A pause that waits on jobs keeps this machine, so first let them finish or stop them (stop_job). '
    + 'You resume on the new machine with every tracked file and uncommitted change, but Git-ignored files (dependencies, build output) '
    + 'and running processes do not carry over.';
  if (requested && !sameMachine(shape, requested))
    return `Computer: ${current}.${allows} This task's computer is now ${describeMachine(requested)}: you move to it when the task parks, so ${move}`;
  const resize = (key: string, value: number) => `platform_request(PATCH, "/api/tasks/${taskId}/params", {"params": {"computer": {"${key}": ${value}}}})`;
  // A documented ceiling still bounds what to ask for (Daytona: 10 GB unless its
  // support raised it), though it is not named as this account's own.
  const diskCeiling = limits.diskGb ?? given?.diskGb;
  const atDiskCeiling = diskCeiling != null && totalGb != null && totalGb >= diskCeiling;
  if (!atDiskCeiling) {
    const diskGb = diskCeiling ?? Math.max(2 * (totalGb ?? 20), 40);
    return `Computer: ${current}.${allows} If it is too small (out of disk or memory), resize it yourself with ${resize('diskGb', diskGb)} `
      + `(or cpu, memoryMb) and then ${move}`;
  }
  const memoryMb = shape.memoryMb ?? 2048;
  const moreMemory = limits.memoryMb == null || limits.memoryMb > memoryMb
    ? ` For more memory or CPU, resize it yourself with ${resize('memoryMb', limits.memoryMb ?? memoryMb * 2)} (or cpu) and then ${move}` : '';
  return `Computer: ${current}.${allows} Its disk is the largest this account allows: when it fills, delete what you no longer need `
    + `(build outputs, caches, old copies) or move large data out of the world.${moreMemory}`;
}

/** A VM world (Fly.io, Hetzner, AWS, Google Cloud, Agent37): its disk is a volume that keeps everything and grows in place
 * (Agent37's at the machine's next start). */
function describeVmComputer(world: WorldHandle, taskId: string, shape: MachineShape, requested: MachineShape | undefined,
  known: { current: string; allows: string; totalGb?: number; limits: ComputerLimits }): string {
  const machine = worldMachine(world.meta) ?? shape;
  const home = world.kind === 'hetzner'
    ? ' Only your home directory (/home/user) lasts through a long pause: install tools there or in the project, not with apt.' : '';
  const pending = requested && (requested.cpu !== undefined && requested.cpu !== machine.cpu
    || requested.memoryMb !== undefined && requested.memoryMb !== machine.memoryMb)
    ? ` Its CPU and memory become ${describeMachine(requested)} at your next pause(3) without jobs (a pause on jobs keeps this machine).` : '';
  const total = known.totalGb ?? machine.diskGb ?? 20;
  const max = known.limits.diskGb ?? providerDefaultLimit(world.kind);
  const grow = max === undefined || total < max
    ? `If it runs out of disk, grow it yourself with platform_request(PATCH, "/api/tasks/${taskId}/params", {"params": {"computer": {"diskGb": ${
      max === undefined ? Math.max(50, total * 2) : Math.min(max, Math.max(50, total * 2))}}}})${diskGrowsAtStart(world.kind)
      ? ' and then end your turn with pause(3) without jobs: it grows when the machine restarts, with every file kept. '
      : ': it grows at once, nothing moves and nothing needs restarting. '}`
    : 'Its disk is the largest this account allows: when it fills, delete what you no longer need or move large data out of the world. ';
  return `Computer: ${known.current}.${known.allows} Everything on its disk, Git-ignored files included, survives pauses.${home}${pending} `
    + `${grow}More CPU or memory (cpu, memoryMb) applies after your next pause(3) without jobs.`;
}

function providerDefaultLimit(kind: string): number | undefined {
  return computerLimits(kind).diskGb;
}

/** On-demand project data: what there is, what this task chose of it, and the command that fetches and drops it. */
function describeData(world: WorldHandle): string {
  const projections = Object.values((world.meta?.resourceProjections ?? {}) as Record<string, { target?: string; onDemand?: boolean;
    bytes?: number; files?: number; parts?: number; held?: number; chosen?: string }>).filter((projection) => projection.onDemand && projection.target);
  if (!projections.length) return '';
  const tool = `${world.root.replace(/\/+$/, '')}/.karmax-injection/bin/tavya-data`;
  const listed = projections.map((projection) => `${projection.target} (${gigabytes(projection.bytes ?? 0)}, `
    + `${(projection.files ?? 0).toLocaleString('en-US')} files in ${projection.parts ?? 0} top-level parts; ${gigabytes(projection.held ?? 0)} on this disk`
    + `${projection.chosen ? `; this task chose ${projection.chosen}` : ''})`);
  const example = projections[0]!.target!.replace(/\/+$/, '');
  return `Project data on demand: ${listed.join('; ')}. Only what you fetch is on this disk. `
    + `\`${tool} ls [path]\` lists its parts (top-level folders) and files with sizes; \`${tool} get <path>\` fetches a part, `
    + `or just a folder or file of one (e.g. \`${tool} get ${example}/<folder>/<file>\`); \`${tool} drop <path>\` frees its space again. `
    + 'Fetch only what this task needs. What you fetch of a part, short of all of it, is read-only: get the whole part to edit it. '
    + 'A part you never fetch, or drop, stays in the project unchanged; deleting files of a part you fetched deletes them from the project '
    + 'when your work is published, so free space with drop, never rm.';
}

function gigabytes(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB`
    : bytes >= 1e3 ? `${Math.round(bytes / 1e3)} KB` : `${bytes} B`;
}

/** The other agents' trees, live as this turn starts (the workflow tells it
 * live when one starts or ends): readable, never to be written. */
function describePeers(peers: AgentPeer[] | undefined): string {
  if (!peers?.length) return '';
  const listed = peers.map((peer) => `- ${peer.label}: ${peer.roots.length === 1 ? peer.roots[0]!.root
    : peer.roots.map((root) => `${root.root} (${root.name})`).join(', ')}`).join('\n');
  return `Other agents' trees (read-only to you; they are working there now):\n${listed}\n`
    + 'Read their files there. `git -C <path> status` / `git -C <path> diff` show their uncommitted edits; '
    + '`git -C <path> diff | git apply` builds on them (identical hunks merge cleanly later). Never write there.';
}

/** The branch a called-in agent works on: its worktree of the world's workdir repository's. */
function agentCheckoutBranch(world: WorldHandle, own: AgentCheckout): string {
  const workdir = own.workdir.replace(/\/+$/, '');
  return (own.repos.find((repo) => workdir === repo.root || workdir.startsWith(`${repo.root}/`)) ?? own.repos[0])?.branch ?? world.branch;
}

/** A called-in agent's World: its own worktrees, how its work lands, and
 * what it shares with the other agents working on this computer. */
function describeAgentCheckout(world: WorldHandle, own: AgentCheckout): string {
  const worktrees = own.repos.map((repo) => `- ${repo.root}/ — your worktree of ${repo.name} on branch ${repo.branch} `
    + `(the task's checkout, ${repo.checkoutRoot}, is the main agent's: do not edit there)`).join('\n');
  return `Other agents of this task work on this computer at the same time. Your Git files are your own:\n${worktrees}\n`
    + `When your turn ends, everything there that is not ignored is committed and lands in the task's branch ${world.branch} by a clean merge; `
    + 'delete scratch files or keep them in an ignored path. If your work conflicts with the task\'s branch, the conflict comes back to you '
    + 'in your worktree to resolve and commit. Files outside your worktrees (project data, $HOME, /tmp) are shared with the other agents.'
    + (own.port ? ` Your PORT is ${own.port}: serve on it; other ports may be another agent's.` : '')
    + (own.notices?.length ? `\n${own.notices.join('\n')}` : '');
}

/** Which pull requests people outside the task read, so the agent writes
 * open_pr's description for them before it is needed (wiki features/pr-descriptions). */
function describeOutsideReaders(readers: OutsideReaders[] | undefined): string {
  if (!readers?.length) return '';
  const list = readers.map((reader) => reader.to ? `${reader.checkout} (proposed to ${reader.to})` : `${reader.checkout} (public)`).join(', ');
  return `People outside this task read the pull requests of ${list}. Write open_pr's description for them: what changed and why, `
    + 'trade-offs, how it was tested, and nothing private (no secrets, people\'s data, or what private resources say). It is expected: '
    + 'your reply stays in this conversation, and without a description they show only a count of changed files (a fork\'s, its commits).';
}

/**
 * A `{{worldRepos}}` block describing a multi-repo world's layout so the agent
 * knows each repo lives in its own subdirectory of the working directory. Empty
 * for a single-repo (or scratch) world, where the working directory IS the repo.
 */
function describeRepos(world: WorldHandle): string {
  const repos = worldRepos(world);
  if (repos.length <= 1) return '';
  const lines = repos.map((r) => `- ${r.root}/ — checkout of ${r.repo}${r.role === 'project-wiki' ? ' (project Memory)' : ''}`).join('\n');
  return (
    `This world spans ${repos.length} repositories inside the world boundary ${world.root} ` +
    `(all on branch ${world.branch}). Use these checkout paths for repository-specific work:\n${lines}`
  );
}
