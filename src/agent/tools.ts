import { IMPORT_FILES, importFilesRequest } from '../platform/import-files-tool.js';
import { CREDENTIAL_GRANTS_TEXT } from '../domain/credential-grants.js';
import { explainQuery } from '../domain/authorization-explain.js';
import { LIST_PAYMENTS_DESCRIPTION, REPORT_PAYMENT_FAILED_DESCRIPTION, REQUEST_SPEND_DESCRIPTION } from '../domain/payment-tools.js';
import { boundedExec } from '../world/bounded-exec.js';
import { currentTiming, timed, withTiming } from '../timing/index.js';
import { PlatformToolContext } from './types.js';
import { parseTransition } from '../resolve/transitions.js';
import { MAX_REVIEW_TEXT_LENGTH, ReviewInfoRejected, serverActionWarnings, validateReviewInfoCall } from './review-info.js';
import { World, worldRelativePath, worldWorkingDirectory, worldWorkingRelativePath } from '../world/types.js';
import { DESKTOP_TOOL_NAME, DESKTOP_TOOL_SCHEMA, desktopHandler, personScreenHandler, worldHasDesktop } from './desktop-tool.js';
import type { ToolHandlers } from './tool-output.js';

/** Handlers that answer text, as every platform tool but the desktop tool does. */
export type StringToolHandlers = Record<string, (args: any) => Promise<string>>;
import { continuedReply } from '../domain/forks.js';
import { applicableSubTaskActions, reviewedBy } from '../domain/sub-task-responses.js';
import { askMinutes, askTimeLimit, assertMessageForms } from '../domain/message-forms.js';
import { EXPIRES_WORDS, REQUEST_EXPIRES_WORDS, URGENCY_WORDS, loudnessFloor, withFloor } from '../domain/ask-loudness.js';
import { readWorldFilePrefix } from '../world/file-prefix.js';
import { writeWorldStream } from '../world/stream-to-world.js';
import { GENERATION_REFERENCE_MAX_BYTES, GENERATION_REQUEST_MAX_BYTES } from '../domain/generation-limits.js';
import { startJob, jobStatuses, describeJobs, listJobs, stopJobs, MAX_JOB_NAME } from '../world/jobs.js';
import { ACTIONS_REPOSITORY, GITHUB_TOOL, GITHUB_TOOL_PATH, GITHUB_TOOL_UPLOAD, PLATFORM_API_CATALOG } from '../platform/catalog.js';
import { updateTodos } from '../platform/todo-tool.js';
import { openAgentTodosNote, type TodoItem } from '../domain/todos.js';
import { pullRequestsInReviewNote } from '../domain/pull-request-wait.js';
import {
  PLATFORM_REQUEST_BODY_SCHEMA, PRIORITY_NAMES, AGENT_ROLE_NAMES, CREATE_TASK_GRANTS, REQUEST_FOR_TASK, PERMISSION_ROUTING, WITHDRAW_PERMISSION_REQUEST, WITHDRAW_ASK, ASK_ONCE, ASK_EVIDENCE, ASK_ATTACHMENTS, TURN_CREDENTIALS, CREDENTIAL_ITEM_NOTE, CREDENTIAL_ITEM_PARAMETER_DESCRIPTION,
  QUEUE_TASK_DESCRIPTION, queuedTaskReply,
  compactSearch, compactOrganizationSearch, compactTags, normalizeRequestBody, platformRequestPathError,
  FIELDS_PARAMETER, UNSTARTED_TASK_READ, agentPlatformResponse, agentTaskView,
} from '../platform/platform-request.js';
import { SUB_TASK_ACTIONS, URGENCY_LEVELS, type AgentWait, type AskAttachment, type SubTaskAction, type TaskView, type Urgency } from '../domain/types.js';
import { BRAND } from '../domain/brand.js';
import { BANK_SIGN_IN_STEPS, FILL_FIELD_HELP, FILL_POSITIONS_HELP, SITE_NOT_LISTED_NOTE } from '../domain/fill-positions.js';
import { TASK_DATA_TOOL_TEXT } from '../domain/task-data.js';
import { ATTACH_FILES_TOOL_TEXT, ATTACH_FILES_SHORT_TEXT, attachWorldFiles, attachedRefs, attachedText, type AttachTransport } from './attach-files.js';
import { REPLY_ONCE } from './turn-answer.js';
import { WIKI_ATTEMPT_DESCRIPTION, WIKI_TASK_DESCRIPTION, wikiToolAnswer, wikiVersionQuery } from '../domain/wiki-versions.js';
import { type FormerMemoryTool, LONG_RUNNING_DESCRIPTION, LONG_RUNNING_WORKING_MEMORY_DESCRIPTION, MEMORY_PATH_DESCRIPTION, MEMORY_TOOL_ALIASES, formerNameDescription, READ_MEMORY_DESCRIPTION, READ_WORKING_MEMORY_DESCRIPTION, SEARCH_MEMORY_DESCRIPTION, UPDATE_WORKING_MEMORY_DESCRIPTION, WORKING_MEMORY_AGENT_DESCRIPTION, WORKING_MEMORY_CONTENT_DESCRIPTION, memoryContextOf, workingMemoryArg } from '../domain/memory-tools.js';
import { IMPORT_TASK_BRANCH, STATUS_ITEM_TASK, STATUS_WAITS_ON, LIST_TASK_FILES, READ_TASK_FILE, SEARCH_TASK_FILES, TASK_FILES_ATTEMPT, TASK_FILES_PATH, TASK_FILES_TASK, TASK_REF,
  taskFileToolAnswer, taskFilesQuery, taskFilesRoute } from '../domain/task-files.js';
import { HISTORY_KIND, HISTORY_TASK, READ_HISTORY, SEARCH_HISTORY, historyRoute, historyToolAnswer } from '../domain/task-history.js';
import { READ_PROJECT_FILES, READ_PROJECT_FILES_PARAMETERS, readProjectFilesRoute } from '../domain/project-file-ref.js';
import { CLOUD_WORLD_PROVIDERS, COMPUTER_ROUTE_DESCRIPTION, computerRouteQuery, isComputerless } from '../domain/computer.js';
import { NO_COMPUTER_MESSAGE } from '../world/none.js';
import { ATTENTION_REPORT_DESCRIPTION, attentionReportPath } from '../domain/attention.js';
import { METRICS_REPORT_DESCRIPTION, metricsReportPath } from '../domain/metrics.js';
import { isAuthorizerSelector } from '../domain/authorizer.js';
import { RENEW_MODEL_LOGIN_DESCRIPTION, RENEW_MODEL_LOGIN_PARAMETERS } from '../domain/model-login-sign-in.js';
import { PERSON_BROWSER_DESCRIPTION, PERSON_BROWSER_PARAMETERS, PERSON_BROWSER_SHOTS, keepDownloads, prepareUpload, uploadFiles, uploadPaths } from '../domain/person-browser-tool.js';

/** The longest a single wait may last: a week, after which a parked world may hibernate. */
export const MAX_WAIT_MINUTES = 7 * 24 * 60;

/** Provider-neutral tool descriptor (mapped to OpenAI / MCP shapes per adapter). */
export interface ToolSchema {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

const MAX_OUTPUT = 12_000;
/** A pull request's description as an agent may write it: GitHub holds 65,536
 *  characters, and tavya's footer and markers need some of them. */
export const MAX_PR_DESCRIPTION = 60_000;

/** A turn ends one way, the last its agent chose (TurnEnding in ./types.ts):
 * what open_pr says of a pause it replaced, and pause of an open_pr it withdrew.
 * tavya-error bc2171db88797086: a 24 h pause taken before a message held the
 * open_pr called after it, which had answered "pull request requested". */
export function replacedPauseNote(wait: AgentWait): string {
  if (wait.needsInput)
    return 'It replaces the question you asked with pause earlier in this turn: nobody is asked it now. If it still matters, ask it in your reply.';
  const what = wait.jobs?.length ? `for ${(wait.jobNames?.length === wait.jobs.length ? wait.jobNames : wait.jobs).join(', ')}`
    : `of ${wait.minutes} min`;
  return `It replaces your pause ${what} from earlier in this turn, which no longer applies.`;
}
export const OPEN_PR_WITHDRAWN = 'This replaces your open_pr from earlier in this turn: no pull request opens now. Call open_pr again when you are finished.';
/** generate: how often a waiting video is polled (tests shorten it). */
const mediaPollMs = () => Number(process.env.KARMAX_MEDIA_POLL_MS) || 15_000;
const MEDIA_EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/svg+xml': 'svg', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/pcm': 'pcm', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'video/mp4': 'mp4', 'video/webm': 'webm' };
const mediaTypeOf = (file: string) => Object.entries(MEDIA_EXTENSIONS)
  .find(([, extension]) => file.toLowerCase().endsWith(`.${extension}`) || (extension === 'jpg' && /\.jpeg$/i.test(file)))?.[0] ?? 'application/octet-stream';
/** Where generate saves file `index` of `count`: the path asked for,
 * given the file's extension when it has none, and -2, -3, … for the rest. */
export function mediaPath(target: string, mediaType: string, index: number, count: number): string {
  const extension = MEDIA_EXTENSIONS[mediaType];
  const dot = target.lastIndexOf('.'), slash = target.lastIndexOf('/');
  const hasExtension = dot > slash + 1;
  const stem = hasExtension ? target.slice(0, dot) : target, suffix = hasExtension ? target.slice(dot) : extension ? `.${extension}` : '';
  return `${stem}${count > 1 && index > 0 ? `-${index + 1}` : ''}${suffix}`;
}
/** read_connection_resource: where content that is not shown inline is saved, by default (out of Git and checkpoints). */
const RESOURCE_DIR = '.karmax-injection/resources';
/** A file name for a resource, from its URI's last segment, with the extension its media type implies. */
export function resourceFileName(uri: string, mimeType?: string): string {
  let last = '';
  try { const url = new URL(uri); last = decodeURIComponent(`${url.host}/${url.pathname}`.split('/').filter(Boolean).pop() ?? ''); } catch { /* not a URL */ }
  const name = last.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 100) || 'resource';
  const extension = mimeType ? MEDIA_EXTENSIONS[mimeType] ?? { 'application/pdf': 'pdf', 'text/plain': 'txt', 'text/markdown': 'md', 'text/html': 'html',
    'text/csv': 'csv', 'application/json': 'json', 'application/zip': 'zip' }[mimeType.split(';')[0]!.trim()] : undefined;
  return extension && !name.includes('.') ? `${name}.${extension}` : name;
}
const truncate = (s: string) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + '\n…(truncated)' : s);
/** UTF-8 spends at most 3 bytes per UTF-16 unit, so this many bytes always decode past MAX_OUTPUT. */
const READ_FILE_MAX_BYTES = MAX_OUTPUT * 4;

export { MAX_REVIEW_TEXT_LENGTH };

/** How loudly an ask asks. One shared parameter across every human-facing tool,
 * so an agent learns the vocabulary once. See `Urgency` in domain/types.ts. */
/** New agents for notify, in the task form's agent shape. */
const NEW_AGENTS_PARAMETER = {
  type: 'array',
  maxItems: 8,
  description: 'Agents to call in: {provider, model?, effort?, prompt? (its instructions), resumeFrom? ({taskId, role?}: ' +
    'fork that task agent, role default do; forking an Authorizer you may call gives the agent its authorization)}.',
  items: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
      prompt: { type: 'string', maxLength: 4_000 },
      resumeFrom: {
        type: 'object',
        properties: { taskId: { type: 'string' }, role: { type: 'string' } },
        required: ['taskId'],
      },
    },
    required: ['provider'],
  },
};

/** One attachment: an update_status item's, an ask's (pause, escalate_to_human). */
const ATTACHMENT_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['open', 'run'] },
    label: { type: 'string', description: 'Short name people see.' },
    target: { type: 'string', description: 'open: a file of your world (world-relative path; saved now, at most 100 MiB) or an absolute URL. Not source code.' },
    command: { type: 'string', description: 'run: the shell command executed in your world.' },
    server: { type: 'boolean', description: 'run: a long-lived server (stream logs + Stop).' },
    openUrls: { type: 'array', items: { type: 'string' }, description: 'run: URLs to open once it is up.' },
  },
  required: ['kind', 'label'],
};
/** An ask's attachment: the same fields, described once on update_status (Antigravity's tool budget). */
/** pause's and escalate_to_human's `tab` (wiki features/browser-extension § Tab links). */
const TAB_PARAMETER = 'A person_browser page_id: shown as Show tab (the live page, theirs to use).';
const ASK_ATTACHMENT_SCHEMA = {
  type: 'object',
  properties: { kind: { type: 'string', enum: ['open', 'run'] }, label: { type: 'string' }, target: { type: 'string' },
    command: { type: 'string' }, server: { type: 'boolean' }, openUrls: { type: 'array', items: { type: 'string' } } },
  required: ['kind', 'label'],
};
const URGENCY_PARAMETER = {
  type: 'string',
  enum: URGENCY_LEVELS,
  description: URGENCY_WORDS,
} as const;

/** A time-limited ask (wiki features/time-limited-asks): it goes to the task's person at once, ringing critical.
 * Kept short: pause and escalate_to_human count against Antigravity's tool budget (ANTIGRAVITY_TOOL_BYTES). */
const EXPIRES_PARAMETER = {
  type: 'number',
  description: EXPIRES_WORDS,
} as const;

/** What a ringing notification may say instead of a fixed template (src/domain/alert-text.ts scrubs it). */
const HEADLINE_PARAMETER = {
  type: 'string',
  description: 'Notification title, ≤60 chars, no numbers or links.',
} as const;

/**
 * The tools every real agent gets: do real work in the world (bash/read/write)
 * plus the platform tools (SPEC §5.2). `open_pr` is the Do agent's explicit
 * proposal transition; signal_completion remains an optional structured summary.
 */
export const TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'bash',
    description: 'Run a shell command in the task working directory. Returns stdout/stderr and exit code.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', description: 'The shell command to run.' } },
      required: ['command'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file relative to the working directory.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a UTF-8 text file relative to the working directory.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'create_review_info',
    description:
      "Optional. Sets this task's Artifacts (top of its Status card; its Review). Attach click-to-verify affordances only when they are relevant: `run` actions for useful verification commands (including starting an app/server; set `server: true` and use `openUrls` to open it), and `open` actions for human-readable outputs such as reports, documents, images, or videos. Local open targets must exist and be at most 100 MiB each; their current bytes are saved in durable artifact storage so they remain available after the task lands. Because that snapshot is what reviewers see, call it again after changing anything it shows. Actions stay until removed, including earlier turns': pass only the actions to add or refresh (a re-attached action, same `open` target or same `run` label, replaces the earlier one), and name any that should no longer show in `remove`. Source code is not a human-readable output and must not be attached as an `open` action. `caption` is optional, at most 280 characters, and says WHAT to verify. Put summaries of changes/answers in your normal response, or in a file only when the task requests one. The changed-files list is added automatically.",
    parameters: {
      type: 'object',
      properties: {
        caption: {
          type: 'string',
          maxLength: MAX_REVIEW_TEXT_LENGTH,
          description: 'Optional, at most 280 characters: WHAT to verify (not a summary of what you did).',
        },
        actions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['run', 'open'] },
              label: { type: 'string', description: 'Short button label.' },
              command: { type: 'string', description: 'run: the shell command executed in the world.' },
              server: { type: 'boolean', description: 'run: command is a long-lived server/watcher (stream logs + Stop).' },
              openUrls: { type: 'array', items: { type: 'string' }, description: 'run: URLs to open once it is up.' },
              target: { type: 'string', description: 'open: a human-readable output (not source code), as a world-relative path or absolute URL.' },
            },
            required: ['kind', 'label'],
          },
        },
        remove: {
          type: 'array',
          items: { type: 'string' },
          description: 'Earlier actions to take down, each named by its label or its open target.',
        },
      },
    },
  },
  {
    name: 'create_sub_task',
    description:
      'Delegate to a child task. It branches off your current work and merges back into YOUR branch (not main), and YOU are its confirmer: when it reaches Review or gets stuck it will raise to you (surfaced as a message) and you answer with respond_to_sub_task. It starts when your current turn ends, and first saves this task\'s writable project data for it to start from: stop anything writing into it (a server, a job, an open SQLite database) before you call it, or the save fails and no sub-task is created. You manage your children to completion before you finish. '
      + 'It runs your agent on a computer like yours (your own Computer: provider and size) unless `params` choose others: create_task\'s task-form fields, e.g. {"agent_do": {"provider": "codex", "model": "gpt-6.2-sol", "effort": "high"}}, {"agent_do": {"avatarId": "…"}} or {"computer": {"cpu": 2, "memoryMb": 4096, "diskGb": 30}} (over yours; "provider": "any" lets the platform pick whichever connected or managed computer fits and has room, a named provider such as "aws" pins it). Only the agent fields, the computer and its data (`params.data`, below) can be set; the branch and project stay yours. `agent_do` is the task form\'s `agent:do` field: write it without the colon (some models cannot write a key that holds one). It acts with your authority (also what you are granted later), so there is nothing to grant it. An invalid or unavailable choice is refused and nothing is created. '
      + 'With `draft: true` it is saved now and not started, and its task id returned: start it later with queue_task (people can also start it from your Sub-tasks). It then branches off your work as it is at that moment. Plan many sub-tasks as drafts and start them in batches when they should not all run at once (e.g. a cloud provider\'s machine limits).',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        prompt: { type: 'string' },
        params: { type: 'object', description: 'Task-form agent fields ("agent_do", the form\'s agent:do), "computer" and "data" for the child, as in create_task. ' + TASK_DATA_TOOL_TEXT },
        draft: { type: 'boolean' },
        files: { type: 'array', items: { type: 'string' }, description: ATTACH_FILES_SHORT_TEXT },
      },
      required: ['title', 'prompt'],
    },
  },
  {
    name: 'queue_task',
    description: QUEUE_TASK_DESCRIPTION,
    parameters: { type: 'object', properties: { task_id: { type: 'string', description: TASK_REF } }, required: ['task_id'] },
  },
  {
    name: 'respond_to_sub_task',
    description:
      'Answer a sub-task that raised to you, or a task you created that asks for your review. action: "open_pr" (its completed work should open a PR and enter Review), "confirm" (Finish: approve what it has: lands a PR at Review, or opens the PR of a child whose turn ended without one), "comment" (send guidance/answer its question so it keeps working), "retry" (retry a failed step), "cancel" (abandon it), or "keep_own" (only when its raise offers it: its publication was refused over files it and a newer version changed differently; publish again keeping its version of them). Omit child_task_id to answer all waiting children. The answer is delivered when your current turn ends. A question only a person can answer: pass it to them with escalate(to, note, task_id) instead of relaying it.',
    parameters: {
      type: 'object',
      properties: {
        child_task_id: { type: 'string', description: 'The raising child; omit to respond to all waiting children.' },
        action: { type: 'string', enum: [...SUB_TASK_ACTIONS] },
        text: { type: 'string', description: 'For "comment": the message/answer/guidance to send down.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'raise_to_parent',
    description:
      'Sub-tasks ONLY: ask your parent task for a decision and pause until it replies. type: "needs_info" (a question about your assignment), "needs_permission" (you need approval to do something), "needs_confirmation" (approve what you have), or "blocked" (you are stuck). The parent (or a human) answers; a "comment" reply resumes you with that guidance. Calling this pauses your turn.',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['needs_info', 'needs_permission', 'needs_confirmation', 'blocked'] },
        detail: { type: 'string', description: 'What you need from the parent (shown to it).' },
      },
      required: ['type'],
    },
  },
  {
    name: 'wait_for_subtasks',
    description:
      'Pause until your running sub-tasks finish (or one raises to you). Your sub-tasks run in the background — you can keep working instead of calling this; call it only when you have nothing to do but wait for them. You are resumed the moment a sub-task finishes or needs you.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'start_job',
    description:
      'Run a long command (a render, build, training run, large test suite) as a durable job. Unlike your own shell — foreground, run_in_background, even nohup/setsid — a job keeps running after your turn ends or is interrupted. Output goes to the returned log file. Then call pause with the job id to be resumed when it finishes.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command, run with bash.' },
        cwd: { type: 'string', description: 'Directory to run in; relative paths are from your working directory (the default).' },
        name: { type: 'string', maxLength: MAX_JOB_NAME, description: 'A short name people see while you wait on it, e.g. "render" or "test suite".' },
      },
      required: ['command'],
    },
  },
  {
    name: 'pause',
    description:
      'End your turn to wait — for durable jobs, a real-world event (CI, a deploy, a set time), or an answer — and be resumed when every listed job has finished, when a message arrives, or after `minutes`, whichever comes first. Without jobs it is a timed pause; list every job that is still running, or the paused world could freeze it. You are resumed with each job\'s exit code and last output. ' +
      'To ask a question and wait for the answer, set needs_input with the question in `message` (or as your final response) and omit `minutes`: it goes to whoever answers this task\'s questions (for a sub-task, its parent; else its Responder or the person), the task shows Needs input, and you are resumed with the answer. With `minutes` too, you carry on without the answer once they pass; the question stays open. ' + ASK_EVIDENCE + ' ' + ASK_ONCE + ' This is the way to ask: a turn that ends without an ask (or escalate_to_human, a raise, a question form) goes to Review, and a question asked only in prose is never answered. A message or a sub-task\'s news that wakes you mid-pause does not end a pause that is not an ask: if you end that turn without another pause, an ask or open_pr without a branch, it goes on to its deadline (opening one branch\'s pull request does not end it). After calling it, end your turn.',
    parameters: {
      type: 'object',
      properties: {
        minutes: { type: 'number', description: `Resume after this many minutes at the latest (1–${MAX_WAIT_MINUTES}). Required, except for an ask (needs_input without jobs), which without it waits until answered. With jobs, set it comfortably above their expected run time.` },
        jobs: { type: 'array', items: { type: 'string' }, description: 'Job ids from start_job to wait for.' },
        needs_input: { type: 'boolean', description: 'Ask: show Needs input, notify whoever answers this task\'s questions (or `audience`), resume you with the answer. Never to report progress.' },
        message: { type: 'string', minLength: 1, maxLength: 4_000, description: 'With needs_input: the question, which may hold a form (default: your final response).' },
        audience: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 32,
          description: 'With needs_input: who to ask — user:<id>, @team:<slug>, @creator, @maintainers, @admins, @superadmins, @owners, @project, or @all (see escalate_to_human). Default: whoever answers this task\'s questions.',
        },
        urgency: URGENCY_PARAMETER,
        headline: HEADLINE_PARAMETER,
        expires_in_minutes: EXPIRES_PARAMETER,
        replaces: { type: 'string', description: 'With needs_input: the id of an open question of yours this one replaces (as update_status lists it, e.g. "form:ask-12:0").' },
        attachments: { type: 'array', description: `With needs_input: ${ASK_ATTACHMENTS}`, items: ASK_ATTACHMENT_SCHEMA },
        tab: { type: 'integer', description: TAB_PARAMETER },
      },
    },
  },
  {
    name: 'stop_job',
    description: 'Stop durable jobs you no longer need (the job and every process it started). Use this rather than kill or pkill.',
    parameters: {
      type: 'object',
      properties: { jobs: { type: 'array', items: { type: 'string' }, description: 'Job ids from start_job.' } },
      required: ['jobs'],
    },
  },
  {
    name: 'create_branch',
    description:
      'Tasks allowing several branches ONLY: start another branch, which lands as its own pull request. It is checked out beside your current one immediately — work in it during this same turn (`cd` to the path returned). Use one branch per reviewable piece: commit it, then open_pr with `branch` opens its pull request while you keep working. Stack with `base`: pass a SIBLING checkout\'s name and this branch builds on it; its pull request can open once the base\'s has landed. Fails on a single-branch task; do not retry, just keep working in the one branch.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Short name for this branch: its directory, and the label on its pull request (e.g. "refactor", "docs").',
        },
        from: { type: 'string', description: 'Name of the existing checkout whose REPOSITORY to branch (default: the one you started in). Use for a second repo.' },
        base: { type: 'string', description: 'A sibling checkout\'s name to stack on top of, or a git ref. Default: the same base your current branch has.' },
        target: { type: 'string', description: 'Branch this one should merge into. Default: the same target as the checkout it came from.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'save_skill',
    description: 'Save a reusable skill (markdown) for future tasks; saving the same name overwrites it. It is saved to your task\'s project, or for your whole organization if your task has organization-wide authority (organization:wiki:write); the result says which. For content that task prompts should include, write a Memory page instead (platform_request PUT /api/{organizations|projects}/:id/memory/page).',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' }, content: { type: 'string' } },
      required: ['name', 'content'],
    },
  },
  {
    name: 'read_memory',
    description: READ_MEMORY_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['organization', 'project'] },
        id: { type: 'string', description: 'The organization or project id.' },
        path: { type: 'string', description: MEMORY_PATH_DESCRIPTION },
        task: { type: 'string', description: WIKI_TASK_DESCRIPTION },
        attempt: { type: 'number', description: WIKI_ATTEMPT_DESCRIPTION },
      },
      required: ['scope', 'id'],
    },
  },
  {
    name: 'search_memory',
    description: SEARCH_MEMORY_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['organization', 'project'] },
        id: { type: 'string', description: 'The organization or project id.' },
        query: { type: 'string' },
        task: { type: 'string', description: WIKI_TASK_DESCRIPTION },
        attempt: { type: 'number', description: WIKI_ATTEMPT_DESCRIPTION },
      },
      required: ['scope', 'id', 'query'],
    },
  },
  {
    name: 'list_payments',
    description: LIST_PAYMENTS_DESCRIPTION,
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'read_task_file',
    description: READ_TASK_FILE,
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: TASK_FILES_TASK },
        path: { type: 'string', description: TASK_FILES_PATH },
        attempt: { type: 'number', description: TASK_FILES_ATTEMPT },
        offset: { type: 'number', description: 'First line to read (1-based); for files over 256 KB.' },
        limit: { type: 'number', description: 'How many lines.' },
      },
      required: ['task', 'path'],
    },
  },
  {
    name: 'read_project_files',
    description: READ_PROJECT_FILES,
    parameters: READ_PROJECT_FILES_PARAMETERS as unknown as ToolSchema['parameters'],
  },
  {
    name: 'list_task_files',
    description: LIST_TASK_FILES,
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: TASK_FILES_TASK },
        path: { type: 'string', description: 'The folder; omit for the world root.' },
        attempt: { type: 'number', description: TASK_FILES_ATTEMPT },
      },
      required: ['task'],
    },
  },
  {
    name: 'search_task_files',
    description: SEARCH_TASK_FILES,
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: TASK_FILES_TASK },
        query: { type: 'string', description: 'A regular expression (case-insensitive); invalid ones are searched as plain text.' },
        path: { type: 'string', description: 'Only under this folder (or this one file); omit for everything.' },
        attempt: { type: 'number', description: TASK_FILES_ATTEMPT },
      },
      required: ['task', 'query'],
    },
  },
  {
    name: 'search_history',
    description: SEARCH_HISTORY,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to find.' },
        task: { type: 'string', description: HISTORY_TASK },
        kind: { type: 'string', enum: ['message', 'step'], description: HISTORY_KIND },
        limit: { type: 'number', description: 'How many hits (default 20, at most 100).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_history',
    description: READ_HISTORY,
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: HISTORY_TASK },
        around: { type: 'string', description: 'A ref (from search_history) to read around.' },
        before: { type: 'number', description: 'Entries before it (default 5, at most 14).' },
        after: { type: 'number', description: 'Entries after it (default 5, at most 14).' },
        from: { type: 'string', description: 'From this time (ISO, or epoch ms).' },
        to: { type: 'string', description: 'Up to this time (ISO, or epoch ms).' },
        last: { type: 'number', description: 'The newest N entries (default 20, at most 30).' },
        ref: { type: 'string', description: 'One entry whole, read on from offset.' },
        offset: { type: 'number', description: 'With ref: the character to read on from.' },
        kind: { type: 'string', enum: ['message', 'step'], description: HISTORY_KIND },
      },
    },
  },
  {
    name: 'request_spend',
    description: REQUEST_SPEND_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: 'Amount in the smallest unit of the card\'s currency, e.g. 1250 for 12.50 USD or 1250 for 1,250 JPY.' },
        card_id: { type: 'string', description: 'Optional card id, as an alternative to card_name.' },
        card_name: { type: 'string', description: 'Name of the card to use (or its last four digits). Follow the user’s instructions and the card’s note.' },
        merchant: { type: 'string', description: 'The checkout’s domain, e.g. shop.example.com (or its https URL); nothing else.' },
        why: { type: 'string', description: 'Why this purchase is needed (shown to the human).' },
        expires_in_minutes: { type: 'number', description: REQUEST_EXPIRES_WORDS },
      },
      required: ['amount', 'why'],
    },
  },
  {
    name: 'report_payment_failed',
    description: REPORT_PAYMENT_FAILED_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'The request_spend request that did not go through.' },
        reason: { type: 'string', description: 'What the checkout showed, e.g. “3-D Secure failed: unable to authenticate”.' },
      },
      required: ['request_id', 'reason'],
    },
  },
  {
    name: 'fill_payment_card',
    description:
      'After request_spend returns granted, fill that reserved card into its checkout (merchant = checkout domain) within 30 minutes of the grant or approval.'
      + ' Your browser: selectors. A person\'s browser (person_browser, provider frames included): uids from its take_snapshot, page_id/person/browser as there.'
      + ' Number and CVC are typed, never given to you, then masked; never read the fields (evaluate_script), and unless masked take no screenshot of the form.'
      + ' A separate year field gets 2 digits when it takes two (maxlength 2, YY, exp_year_digits). @tab stays on a box the checkout moved focus to. Month, year and country may be dropdowns (tavya picks the option); type a state yourself.',
    parameters: {
      type: 'object',
      properties: {
        request_id: { type: 'string' },
        number_selector: { type: 'string', description: 'CSS selector, or @focused after you focus an iframe field.' },
        cvc_selector: { type: 'string', description: '@tab advances once from the prior field first.' },
        expiry_selector: { type: 'string', description: 'MM/YY field, or month and year selectors.' },
        exp_month_selector: { type: 'string' },
        exp_year_selector: { type: 'string' },
        line1_selector: { type: 'string', description: 'Billing fields: filled when the card has an address.' },
        city_selector: { type: 'string' },
        postal_code_selector: { type: 'string' },
        country_selector: { type: 'string', description: 'A text field or a dropdown.' },
        number_uid: { type: 'string' },
        cvc_uid: { type: 'string' },
        expiry_uid: { type: 'string' },
        exp_month_uid: { type: 'string' },
        exp_year_uid: { type: 'string' },
        exp_year_digits: { type: 'number', enum: [2, 4] },
        line1_uid: { type: 'string' },
        city_uid: { type: 'string' },
        postal_code_uid: { type: 'string' },
        country_uid: { type: 'string' },
        page_id: { type: 'number' },
        person: { type: 'string' },
        browser: { type: 'string', enum: ['extension', 'computer'] },
      },
      required: ['request_id'],
    },
  },
  {
    name: 'list_connections', description: 'List the app accounts this task can use now (usable: true), and people’s own accounts it may ask for (usable: false); tokens stay server-side. Each account says whose it is (owner: a project, or a person — you: true when it is the person this task acts for). For an app not listed, call request_connection: the user may already have it connected and only needs to allow it.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'request_connection', description: 'Request access to an app for this task. Prefer a native MCP server: pass mcp as its MCP Registry name (e.g. com.example/gmail, find one with GET /api/mcp/registry?search=) or its public HTTPS URL; Google’s own Workspace servers, not in the Registry, are https://gmailmcp.googleapis.com/mcp/v1 (likewise drivemcp, calendarmcp, docsmcp, sheetsmcp, slidesmcp, chatmcp, tasksmcp). Use toolkit (a Composio slug such as gmail or googlecalendar) only as the fallback when no suitable remote MCP server exists; a slug Composio does not have is refused with its close matches and no card is made. The user allows an account they already connected or signs in; a Connect button appears in this task and it resumes automatically. Continue independent work; you may end your turn while it is pending, and the task resumes once it is connected. Reuse accounts from list_connections. When one falls short (the provider refuses for a missing permission or scope, or access was withdrawn), pass reconnect as its connection id instead, with why naming what is missing: its owner signs in again and the same account gets the new sign-in. A sign-in that did not finish keeps its card in the task for another try: do not request the app again because an attempt expired (a repeat only refreshes that card, answered refreshed: true). By app, tavya picks the account: this task\'s own, then its person\'s, then the project\'s, and only if none of those another member\'s that they show their organization; a person\'s own account is allowed by that person (or their Authorizer) alone. Pass connection as an account id from list_connections only when you mean that very account.' + ' ' + ASK_ONCE,
    parameters: { type: 'object', properties: { mcp: { type: 'string' }, toolkit: { type: 'string' }, reconnect: { type: 'string', description: 'A connection id from list_connections to have signed in again.' }, connection: { type: 'string', description: 'An account id from list_connections (a person’s, usable: false) to ask for that very account.' }, why: { type: 'string' } }, required: ['why'] },
  },
  {
    name: 'search_connection_tools', description: 'Search tools and input schemas for a connected account. Use the exact returned tool slug and schema with execute_connection_tool.',
    parameters: { type: 'object', properties: { connection_id: { type: 'string' }, search: { type: 'string' } }, required: ['connection_id', 'search'] },
  },
  {
    name: 'execute_connection_tool', description: 'Execute one app tool on the exact connected account within the user’s task instructions. Search its schema first. Writes take effect immediately; connecting an account does not authorize unrelated actions. Before retrying a failed write, check whether it succeeded. '
      + 'If the app asks the account’s owner to confirm, the call waits up to two minutes for their answer on a card in this task; a result starting "Not done yet" means they have not answered: do not repeat the call or answer it yourself — continue other work or pause; you are told when they answer, then make the same call again. '
      + 'Likewise when the app refuses for a permission the account lacks: its owner is asked to sign in again for exactly that permission, and the call waits for it.',
    parameters: { type: 'object', properties: { connection_id: { type: 'string' }, tool: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, required: ['connection_id', 'tool', 'arguments'] },
  },
  {
    name: 'read_connection_resource', description: 'Open a resource of a connected app (a resource_link an app tool returned: a file, a document, an image) by its URI, on the same account. '
      + `Text up to ${MAX_OUTPUT} characters comes back here; longer text and any other content (PDFs, images, archives) is saved as a file in this computer, at path if given, else under ${RESOURCE_DIR}/. At most 8 MB.`,
    parameters: { type: 'object', properties: { connection_id: { type: 'string' }, uri: { type: 'string', description: 'The resource\'s URI, exactly as the tool returned it.' },
      path: { type: 'string', description: 'Where to save it in this computer (a file; with several parts, -2, -3… are added).' } }, required: ['connection_id', 'uri'] },
  },
  {
    name: 'list_credentials',
    description:
      'List the accounts and other vault credentials this task is authorized to use, or with query search the whole vault, including items not granted yet (granted: false; get, fill or request them by item id and the human is asked). Query words match label, domains, username and tags, e.g. "aws" or "github totp". Returns non-secret metadata: item id, label, type, domains, username, stored field names (a bank login\'s PIN, memorable word… by name only; fill them with fill_credential {field}), effective use/reveal policy. Search before concluding a credential is missing: a one-time-code seed is often its own item, such as "totp/aws", with no domains. Each item says whose it is (owner: the organization, a project, or a person — you: true when it is the person this task acts for). A person\'s own item is decided by that person (or their Authorizer) alone: name it by item id only when you mean theirs; by site, the task\'s own person\'s, the project\'s and the organization\'s come before anyone else\'s. An approval not used yet shows as `once` on its item (what it covers, and when).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words naming the credential; searches the whole vault.' },
      },
    },
  },
  {
    name: 'request_credential',
    description:
      `Ask for access to a credential in the user's vault (a site login, API key, SSH key, or .env bag) that list_credentials does not show, identified by item_id or the site's domain. Returns granted (proceed with fill_credential/get_credential), needs_approval or not_in_vault (a request is parked for the human and this turn may stop — ${BRAND} automatically resumes the task with the decision), or denied (do not re-ask). If a stored credential turns out to be WRONG (the site rejects it) and you cannot self-reset (recovery goes to the human's own inbox, not the agent mailbox), report it with kind: "reset" — the human fixes the item or sends the reset code, then ${BRAND} resumes the task. Prefer an app connection (request_connection) when the service offers one, and ask for reveal only when use cannot work: a revealed secret is sent to your model provider.` + ' ' + CREDENTIAL_ITEM_NOTE + ' ' + TURN_CREDENTIALS + ' ' + ASK_ONCE,
    parameters: {
      type: 'object',
      properties: {
        item_id: { type: 'string', description: 'A vault item id, from list_credentials (with query to search the whole vault).' },
        domain: { type: 'string', description: 'The site this credential is for, e.g. "github.com" — used when you do not know the item id.' },
        mode: { type: 'string', enum: ['use', 'reveal'], description: 'use = fill/inject without seeing the secret (default); reveal = you need the plaintext.' },
        kind: { type: 'string', enum: ['access', 'reset'], description: 'reset = the stored secret appears invalid; always parks for the human.' },
        why: { type: 'string', description: 'Why you need it / what failed (shown to the human).' },
        item: { type: 'object', description: CREDENTIAL_ITEM_PARAMETER_DESCRIPTION, properties: {
          type: { type: 'string', enum: ['login', 'api-key', 'env', 'ssh-key'] },
          label: { type: 'string' },
          env_var: { type: 'string', description: 'api-key / ssh-key: e.g. "OPENAI_API_KEY".' },
          env_names: { type: 'array', items: { type: 'string' }, description: 'env: e.g. ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"].' },
        }, required: ['type'] },
        urgency: URGENCY_PARAMETER,
      },
      required: ['why'],
    },
  },
  {
    name: 'fill_credential',
    description:
      `Type a vault credential into a field WITHOUT the secret ever entering your context: ${BRAND} resolves it and types it, verifying first that the field's page is on one of the credential's domains. Where: selector → your own browser (the chrome-devtools tools' page, typed over CDP; no manual Chrome launch needed); uid (+ page_id, person, browser) → a field in a person's browser, the uid from person_browser take_snapshot (their tavya extension, or tavya's browser on their computer with browser: "computer", types it, checking the field's own frame as it writes; only items that person may see themselves — otherwise use your own browser). Call this per field (username, password, then totp if the site asks for a code). An API key's secret or an SSH key's privateKey is typed into a field (e.g. a CI secret form) the same way: never copy a key into a login item to fill it. ${BANK_SIGN_IN_STEPS} ${SITE_NOT_LISTED_NOTE} Your own browser then keeps that field masked (a Show password is undone) and refuses evaluate_script while the page holds the value: carry on with click, fill and take_snapshot. A needs_approval response already parks the approval request for the human (its requestId is returned) — do NOT also call request_credential; just wait for the decision, which resumes the task.`,
    parameters: {
      type: 'object',
      properties: {
        item_id: { type: 'string' },
        domain: { type: 'string', description: 'Alternative to item_id: the site domain.' },
        field: { type: 'string', description: FILL_FIELD_HELP },
        positions: { type: 'array', items: { anyOf: [{ type: 'integer' }, { type: 'string' }] }, description: FILL_POSITIONS_HELP },
        selector: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Your own browser: CSS selector of the field to fill, or one per position.' },
        uid: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'A person’s browser: the field’s uid from person_browser take_snapshot (instead of selector), or one per position.' },
        page_id: { type: 'number', description: 'With uid: the person_browser page (default: the last one used).' },
        person: { type: 'string', description: 'With uid: whose browser (as person_browser’s person).' },
        browser: { type: 'string', enum: ['extension', 'computer'], description: 'With uid: which of their browsers (as person_browser’s browser).' },
      },
    },
  },
  {
    name: 'get_credential',
    description:
      'Reveal a vault secret in plaintext (API key, password, SSH key, .env contents). Default login reveal includes notes; field note retrieves notes alone; a login\'s named field (a PIN, a memorable word) by its name — fill it instead; a sign-in card\'s number and expiry are never revealed. Field totp returns only the current one-time code (never the seed) under the item\'s blind-use policy, no reveal approval needed; it is the default for a login that holds only a TOTP seed. Plaintext reveal is the audited last resort — prefer fill_credential for browser logins and rely on spawn-time env injection for keys. Returns granted with the value, or needs_approval/denied per the item\'s reveal policy, or not_in_vault. A needs_approval response already parks the approval request for the human (its requestId is returned) — do NOT also call request_credential; just wait for the decision, which resumes the task.',
    parameters: {
      type: 'object',
      properties: {
        item_id: { type: 'string' },
        domain: { type: 'string' },
        field: { type: 'string', description: 'password | totp | secret | privateKey | env | note, or a login\'s named field (defaults to the item type\'s main field). totp returns the current one-time code. A sign-in card\'s number and expiry are never revealed: fill them.' },
      },
    },
  },
  {
    name: 'store_credential',
    description:
      'Save a credential into the user\'s vault so it outlives this task. Two uses: (1) a credential you just created (registered account, generated password, captured TOTP seed, minted API/SSH key); (2) ROTATION — after you change a password on a site, immediately update the granted item\'s `secrets` here (pass its `id`; metadata is ignored), or everyone is locked out with the stale value. Rotation is allowed for any item this task may use; full edits only for items this task created.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Omit to create; set to update an item this task created.' },
        type: { type: 'string', enum: ['login', 'api-key', 'ssh-key', 'env', 'note'], description: 'Required to create. An item keeps its type: to update one, omit it.' },
        label: { type: 'string', description: 'Required to create.' },
        domains: { type: 'array', items: { type: 'string' } },
        username: { type: 'string' },
        env_var: { type: 'string', description: 'api-key/ssh-key: env var to inject it under in future task worlds.' },
        secrets: {
          type: 'object',
          description: 'Field → secret value. login: password, totp (base32 seed or otpauth:// URI), note; api-key: secret; ssh-key: privateKey; env: env (KEY=VALUE lines); note: note.',
        },
      },
      required: [],
    },
  },
  {
    name: 'import_files',
    description: IMPORT_FILES,
    parameters: {
      type: 'object', properties: {
        action: { type: 'string', enum: ['accounts', 'folders', 'start', 'status', 'list', 'cancel', 'resume'] }, project_id: { type: 'string' },
        connection: { type: 'string' }, folder: { type: 'string' }, to: { type: 'string' }, import: { type: 'string' },
      }, required: ['action', 'project_id'],
    },
  },
  {
    name: 'verify_resource_revision',
    description: 'Verify an exact historical project resource revision by decrypting and hashing its bytes server-side. Requires project:settings:read in that project. Returns actual revision, storage location, validated tree digest/totals and per-file SHA256/size evidence without keys or internal refs. Default 100 files, maximum 1000 files / 256 MiB per page. Follow response nextOffset as offset on the same revision. Complete means whole-tree byte verification; partial covers only returned files; failed reports unreadable/corrupt storage or invalid offset. A byte-limit without offset progress cannot verify that oversized file. Does not mutate heads or leases.',
    parameters: {
      type: 'object', properties: {
        project_id: { type: 'string' }, resource_id: { type: 'string' }, revision_id: { type: 'string' },
        offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 1000 },
      }, required: ['project_id', 'resource_id', 'revision_id'],
    },
  },
  {
    name: 'propose_project_resource',
    description:
      'Stage newly-created non-Git task output as a durable candidate for Review. A path must contain no secrets; it is checked now and snapshotted into encrypted object storage when the task reaches Review (refreshed if it changes before Finish), so keep it in place (Review shows whether it was saved); a vault_item_id references a credential this task just stored without revealing it. The resource becomes a project default when its Review is finished; reviewers can exclude it with PUT /api/tasks/:taskId/resources/:resourceId/selection {excluded:true} through platform_request. Provide exactly one source (path or vault_item_id) and one target (target_path, target_environment, or target_service). For direct administration, agents with project:settings:write can instead use platform_request on project resources, including storageLocationId and other authorized projects.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'World-relative non-secret file/directory in this task’s current generation.' },
        vault_item_id: { type: 'string', description: 'Agent-created vault item returned by store_credential.' },
        field: { type: 'string', description: 'Vault field; defaults to the item’s first stored field.' },
        name: { type: 'string', description: 'Human-facing project resource name.' },
        driver: { type: 'string', enum: ['volume@1', 'object-tree@1', 'secret@1', 'service@1', 'database@1'] },
        target_path: { type: 'string', description: 'World-relative path where adopted data/secret files materialize.' },
        target_environment: { type: 'string', description: 'Uppercase environment variable for an adopted secret/connection.' },
        target_service: { type: 'string', description: 'Uppercase connection variable for an adopted service/database.' },
        access: { type: 'string', enum: ['read', 'write'], description: 'Future task access; defaults to read.' },
        publish: { type: 'string', enum: ['discard', 'review'], description: 'Future changes to writable snapshot resources; defaults to review.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'propose_environment_change',
    description:
      "Propose a change to this project's environment recipe (Project Settings → Environment), which every future task's computer is made with. Name only the fields you change, each with its whole new list of commands (other fields stay as they are): setup — system-level, runs before any repository is checked out and is baked into the project's image (apt-get, language toolchains, CLIs installed system-wide); install — per repository, needs its checkout, run by each task's agent before it builds or tests and ahead of time in ready images (npm ci, pip install -r, lake exe cache get); boot — runs every time a computer starts (starting a service). Split a setup script by that rule rather than proposing it whole for one field. Run the commands yourself first. It answers at once: tavya then re-runs each new Install and Boot command in your computer in the background (Install in its repository's checkout), records its exit code and duration, and applies the change only once they pass; you get a message, with the output, if one fails. Setup is checked by the image build applying it starts; you hear if that fails. It goes with your Review and is applied when the Review is finished, unless the reviewer excludes it; with now: true (or when this task will not reach Review soon: long-running or coordinating work) it asks this task's Authorizer to apply it instead. Proposing again replaces your earlier pending proposal. Never ask people to edit these settings by hand: propose the change.",
    parameters: {
      type: 'object',
      properties: {
        setup: { type: 'array', items: { type: 'string' }, description: 'The whole new Setup list.' },
        install: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } },
          description: 'Per repository name, its whole new Install list ([] removes it).' },
        boot: { type: 'array', items: { type: 'string' }, description: 'The whole new Boot list.' },
        why: { type: 'string', description: 'One or two sentences for the reviewer: what needs it.' },
        now: { type: 'boolean', description: 'Ask for approval now instead of with your Review.' },
      },
      required: [],
    },
  },
  {
    name: 'generate',
    description:
      'Use any model OpenRouter serves (or fal.ai / Unifically, below), paid from your organization\'s credit (or its own OpenRouter key), with no account at the lab: text (ask another model: GPT, Gemini, DeepSeek, …; bulk work on a cheap one), an image (gpt-image, Nano Banana, Flux…), a video (Seedance, Veo, Kling…), speech (ElevenLabs…) or music (Lyria). Before it runs, what it can cost at most is worked out from the model\'s price list and held on the credit; it is refused when the credit cannot cover that (Out of credits: give your people the Plan & billing link it names), or when it is above max_cost_usd. Text comes back in the result (and is saved at path if given); media is saved into this world at path. A video waits up to wait_minutes, else returns its job_id: call again with job_id and path to collect it. Models, prices, durations and voices: platform_request GET /api/generation-models?kind=text|image|video|speech|music.',
    parameters: {
      type: 'object',
      properties: {
        organization_id: { type: 'string', description: 'Your organization id (named in your prompt).' },
        kind: { type: 'string', enum: ['text', 'image', 'video', 'speech', 'music'] },
        provider: { type: 'string', enum: ['openrouter', 'fal', 'unifically'], description: 'Default openrouter. fal: ~1,500 models OpenRouter lacks (music, sound effects, 3D, upscaling, lip-sync, background removal…); unifically: Suno and others. Each only where the operator turned it on. With these, pass model and input; kind is optional.' },
        input: { type: 'object', description: 'fal/unifically: the model\'s own input object, as its docs give it (find models with platform_request GET /api/generation-models?provider=fal&q=music).' },
        prompt: { type: 'string', description: 'The question or what to make; for speech, the text to say; music: style, mood, lyrics.' },
        path: { type: 'string', description: 'Where to save it in this world, e.g. assets/hero.png (several images get -2, -3, … before the extension). Required for image, video, speech and music.' },
        model: { type: 'string', description: 'OpenRouter model id; default: a good, cheap one for the kind.' },
        max_cost_usd: { type: 'number', description: 'Refuse unless it can cost at most this much (USD at the provider\'s prices). Only a limit: you are charged what it actually cost.' },
        system: { type: 'string', description: 'Text: instructions for the model.' },
        max_tokens: { type: 'number', description: 'Text: the longest reply, reasoning included (default 8192).' },
        effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high'], description: 'Text: reasoning effort, where the model reasons.' },
        aspect_ratio: { type: 'string', description: 'e.g. 16:9, 1:1, 9:16.' },
        resolution: { type: 'string', description: 'e.g. 1K, 2K (images); 480p, 720p, 1080p (video). Left out, a video is quoted at the model\'s highest.' },
        count: { type: 'number', description: 'Images: how many (1–10).' },
        duration: { type: 'number', description: 'Video: seconds (the model lists which it supports). Left out, it is quoted at the model\'s longest.' },
        audio: { type: 'boolean', description: 'Video: with sound (default: the model\'s).' },
        voice: { type: 'string', description: 'Speech: a voice the model offers (default: its first).' },
        instructions: { type: 'string', description: 'Speech: tone, pace or emotion, where the model supports it.' },
        references: {
          type: 'array',
          description: 'Input images: a file in this world or an https URL. For video, role first_frame/last_frame animates it; for an image, it is edited or followed; for text, the model sees it.',
          items: { type: 'object', properties: { path: { type: 'string' }, url: { type: 'string' }, role: { type: 'string', enum: ['first_frame', 'last_frame', 'reference'] } } },
        },
        job_id: { type: 'string', description: 'Video: collect a job an earlier call started.' },
        wait_minutes: { type: 'number', description: 'Video: how long to wait for it (default 10, at most 30).' },
      },
      required: ['organization_id', 'kind'],
    },
  },
  {
    name: 'check_agent_mail',
    description:
      'Read your organization\'s agent mailbox — the dedicated inbox for accounts YOU register (never the user\'s personal email). Use it to complete "check your email for a code / confirmation link" steps: returns the address to register with plus recent messages with any verification `code` and `link` already extracted. Mailboxes are per organization; you can only read your own. For a code sent to the user\'s own address instead, escalate with raise_to_parent.',
    parameters: {
      type: 'object',
      properties: {
        organization_id: { type: 'string', description: 'Your organization id (named in your prompt).' },
        match: { type: 'string', description: 'Filter to messages mentioning this (e.g. the site name or sender).' },
        since: { type: 'number', description: 'Only messages received after this epoch-ms timestamp.' },
      },
      required: ['organization_id'],
    },
  },
  {
    name: 'enroll_passkey',
    description:
      'Enroll a NEW passkey that belongs to tavya on the account open in your browser (you cannot use the user\'s own passkeys — the OS biometric is theirs). tavya prepares a virtual authenticator (origin-verified against `domain`); you then trigger the site\'s "create a passkey / add passkey" button; then call save_passkey with the returned authenticator_id. After this, use_passkey logs in with no 2FA prompt.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'The site you are enrolling on, e.g. "example.com".' },
      },
      required: ['domain'],
    },
  },
  {
    name: 'save_passkey',
    description: 'After you triggered the site\'s passkey-create button (see enroll_passkey), store the newly created credential in the vault as a passkey item.',
    parameters: {
      type: 'object',
      properties: {
        authenticator_id: { type: 'string', description: 'The id returned by enroll_passkey.' },
        label: { type: 'string' },
        domains: { type: 'array', items: { type: 'string' } },
        username: { type: 'string' },
      },
      required: ['authenticator_id'],
    },
  },
  {
    name: 'use_passkey',
    description:
      `Log in with a ${BRAND}-enrolled passkey: ${BRAND} loads the stored credential into a virtual authenticator on the page; you then trigger the site's "sign in with a passkey" button. The secret never enters your context. Returns granted with an authenticator_id (call the passkey release route when done), or needs_approval/not_in_vault.`,
    parameters: {
      type: 'object',
      properties: {
        item_id: { type: 'string' },
        domain: { type: 'string', description: 'Alternative to item_id: the site domain.' },
      },
    },
  },
  {
    name: 'save_session',
    description:
      `Save the signed-in session of the site open in your browser (its cookies and storage) as a vault item, so later tasks start signed in with use_session. Works however the site was signed into, including "Sign in with Google/GitHub": sign in first (with fill_credential, a passkey, or ask a human to sign in through this task's desktop), then call this on the signed-in page. Values never enter your context. The vault copy is then refreshed from your browser after each turn. Pass item_id to replace a session with a new sign-in.`,
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'The site, e.g. "notion.so". Cookies of other sites (such as the identity provider\'s) are never saved.' },
        item_id: { type: 'string', description: 'Refresh this saved session instead of creating one.' },
        label: { type: 'string' },
        username: { type: 'string', description: 'The account signed in, for people choosing between sessions.' },
        exclusive: { type: 'boolean', description: 'Only one task at a time may use it: for sites that sign other copies out when one is used.' },
      },
    },
  },
  {
    name: 'use_session',
    description:
      `Sign your browser into a site with a saved session (see save_session), or with the sign-in a person gave this task from their own browser. Navigate to the site first; ${BRAND} restores its cookies and storage and reloads the page signed in, without the values entering your context. Returns granted; needs_approval (a request was raised; you are resumed when it is decided); busy (the session works in one task at a time and another task has it: pause, then retry); rejected (the site turned a sign-in moved from the person's browser away: do not retry; the result says what to do); expired or not_in_vault. When it no longer works, the result names the site's saved password or passkey to sign in with; then call save_session with the item_id.`,
    parameters: {
      type: 'object',
      properties: {
        item_id: { type: 'string' },
        domain: { type: 'string', description: 'Alternative to item_id: the site domain.' },
        why: { type: 'string', description: 'Shown to the person asked to approve.' },
      },
    },
  },
  // This computer's screen, on a Desktop computer only (wiki features/computer-use; forWorld drops it elsewhere).
  DESKTOP_TOOL_SCHEMA,
  // A person's own browser through their tavya extension (wiki features/browser-extension).
  { name: 'person_browser', description: PERSON_BROWSER_DESCRIPTION, parameters: PERSON_BROWSER_PARAMETERS },
  // A model login's sign-in renewed in its signer's browser (task #1624; wiki features/model-logins).
  { name: 'renew_model_login', description: RENEW_MODEL_LOGIN_DESCRIPTION, parameters: RENEW_MODEL_LOGIN_PARAMETERS },
  // ─── task list operations ────────────────────────────────────────────────
  // These mirror the platform MCP server one-for-one. They used to exist ONLY
  // there, so an agent in a remote/cloud world — which falls back to these
  // provider-neutral schemas instead of the gateway-backed stdio `karmax` MCP —
  // simply had no way to create, find, tag, prioritize, or signal a task. Cloud
  // worlds are the hosted default, so that was the largest practical gap in
  // "an agent with suitable authorization can do what a human can".
  {
    name: 'create_task',
    description:
      'Create a new task on a project task list. It is queued and started immediately unless `draft` is true. '
      + '`params` carries the full task-form field values for the chosen workflow (including `triggers`, which arm it to start later instead of now: '
      + '{kind:"schedule", at:"2027-11-18T10:00:00Z"} (an ISO 8601 time with its zone, or epoch ms) once, or cron:"0 9 * * *" (UTC) recurring; {kind:"dependency", tasks:[id]}, which on your own task waits for your attempt (exactAttempt:false: whichever attempt lands); {kind:"event", type}); '
      + 'Its Review comes to you: to you yourself while you still work (answer it with respond_to_sub_task), to a fork of you once you have finished; '
      + '`params.confirm` routes it otherwise, e.g. {"layers": [{"kind": "human", "audience": ["@creator"]}]} for the person you work for, {"layers": []} for none. '
      + '`tags` accepts names or `a/b` paths and creates missing ones. '
      + '`memory_context` inlines Memory pages as `[[proj:…]]`/`[[org:…]]` references; omit to inherit the default-labelled pages, pass [] for none. '
      + CREATE_TASK_GRANTS,
    parameters: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        title: { type: 'string', description: 'Optional. A title given is kept: nothing renames it. Omitted, the task is named by its prompt\'s first line (a fork with no prompt: "Fork of #3: <its title>"). Rename any task later with PATCH /api/tasks/:id/title.' },
        prompt: { type: 'string' },
        workflow: { type: 'string' },
        memory_context: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', items: { type: 'string' }, description: ATTACH_FILES_TOOL_TEXT },
        draft: { type: 'boolean' },
        priority: { type: 'string', enum: [...PRIORITY_NAMES] },
        tags: { type: 'array', items: { type: 'string' } },
        params: { type: 'object', description: 'Full task-form field values for the workflow. Agent fields are "agent_do", "agent_responder", "agent_confirm", … (the form\'s agent:do, agent:responder, …; either spelling, the colon-free one for models that cannot write a colon in a key). Its "computer" is {provider?, cpu?, memoryMb?, diskGb?, region?: "eu"|"us", flavor?, network?}: provider "any" (the usual default) picks a computer that fits and has room; a named provider pins it. network {"basic": true} says basic internet (package registries, Git hosts, AI and cloud APIs) is enough, so "any" may also use computers limited to those; {"unrestricted": false, "allowDomains": [...]} is an allowlist. ' + TASK_DATA_TOOL_TEXT },
        authorization: {
          type: 'object',
          properties: {
            level: { type: 'string', description: 'viewer, developer or maintainer (scope projects or organization); administrator or superadmin (scope organization); god (scope global); or an organization role id' },
            scope: { type: 'string', enum: ['projects', 'organization', 'global'] },
            projectIds: { type: 'array', items: { type: 'string' } },
          },
          required: ['level', 'scope'],
        },
        credential_grants: { type: 'array', items: { type: 'string' }, description: CREDENTIAL_GRANTS_TEXT },
        credential_policies: { type: 'object', description: 'Per granted vault item id: {"use"?: "auto"|"ask", "reveal"?: "auto"|"ask"|"never"}, overriding its policy for this task.' },
        authorization_audience: { type: 'array', items: { type: 'string' }, description: 'Whom to ask for what you cannot grant (default: the lowest level that can).' },
        authorization_reason: { type: 'string', description: 'Why the task needs what you cannot grant, for whoever approves it.' },
      },
      required: ['project_id', 'title', 'prompt'],
    },
  },
  {
    name: 'emit_event',
    description: 'Record a project event. Tasks waiting on a matching event trigger start runs that receive it. '
      + 'Re-emitting the same `key` starts nothing new: it is counted on that event, so a poller can report everything it sees each run, and an error can be reported each time it happens.',
    parameters: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        type: { type: 'string', description: 'Dotted words, e.g. "orders.created".' },
        key: { type: 'string', description: 'What the event is; repeats of one key are counted on one event. Omit for a one-off.' },
        subject: { type: 'string', description: 'A link or label for what the event is about.' },
        payload: { type: 'object', description: 'JSON object, at most 64 KB.' },
      },
      required: ['project_id', 'type'],
    },
  },
  {
    name: 'add_follow_up_trigger',
    description: 'Hear about something later. When it happens you get a message; if your task cannot take one it waits until it can, and if your task is done a fork of it carries on. To wait for it, add it and pause: the message ends the pause. Set a task\'s whole list with platform_request PATCH /api/tasks/<id>/params {"params":{"followUpTriggers":[…]}}; a person edits the same list on the Parameters page.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: `Usually your own task. ${TASK_REF}` },
        trigger: { type: 'object', description: 'Same shapes as a task\'s start triggers, plus `subject`: {kind:"event", type:"github.issues.*", source?, subject?, where?, includeSelf?, recurring?}; {kind:"schedule", cron:"0 9 * * *" (UTC) or at:"2027-11-18T10:00:00Z" (ISO 8601 with its zone, or epoch ms)}; {kind:"dependency", tasks:[id], on?, mode?}. One-shot unless recurring (a cron always recurs); dependencies are prerequisites of the rest. whileRunning:true drops it when the task ends instead of forking.' },
      },
      required: ['task_id', 'trigger'],
    },
  },
  {
    name: 'remove_follow_up_trigger',
    description: 'Remove one follow-up trigger, by the id add_follow_up_trigger returned.',
    parameters: { type: 'object', properties: { task_id: { type: 'string', description: TASK_REF }, trigger_id: { type: 'string' } }, required: ['task_id', 'trigger_id'] },
  },
  {
    name: 'update_status',
    description: "Keep a task's Status card current: the one card beside its conversation that tells the people it works for everything they need to know now, since what matters gets lost in single messages. Sections: you (Needs you: a step a person takes outside tavya; never a question), answers (title = their question, body = your current answer), info (plans, designs, trade-offs; group names a sub-section), work (Agent's work: one user-facing item per thing asked for, with a status). Each item is applied in order: a new id adds it, a known id updates it in place (so saying it again never duplicates it: replace an answer, never append; an edit tells nobody — people who marked it seen or put it away only see it tagged Updated, unless they replied to it — so news goes in your reply too), delete: true removes one you added (and its attachments). attachments backs an item with evidence people open in one click, under its body: the same run/open actions as create_review_info, with the same limits; a file of your world is saved as it is at that moment (so attach it again after changing it), a web page is a link, a command runs in your world; a decision's evidence goes on the ask. now sets the one line at the top: what you are doing, waiting on or blocked on. Returns the card, with what the task waits on from people (your forms and questions, its requests, its Review) as read-only Needs-you items that tick themselves when answered; pass nothing to just read it.",
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: `Usually your own task. ${TASK_REF}` },
        now: { type: 'string', description: 'The line at the top of the card (≤120 characters); "" clears it. It stands until the task\'s state changes.' },
        items: { type: 'array', items: { type: 'object', properties: {
          id: { type: 'string', description: 'Your stable name for it, e.g. "fix-login" (letters, digits, . _ -).' },
          section: { type: 'string', enum: ['work', 'answers', 'info', 'you'], description: 'Where it goes (default work). "you": only a step a person must take outside tavya, with a body saying exactly how.' },
          title: { type: 'string', description: 'A succinct heading, all people see folded (≤120 characters): "Dark mode for the console"; an answer: the question, short. Needed to add an item.' },
          body: { type: 'string', description: 'Markdown: details, links, tables, images, math. For work, the how goes here, not into more items.' },
          status: { type: 'string', enum: ['todo', 'working', 'blocked', 'done', 'dropped'], description: 'work only: Not started, Working, Blocked (with waits_on and/or note), Done, Dropped (with note: why).' },
          note: { type: 'string', description: 'Blocked: on what; Dropped: why. One line.' },
          waits_on: { type: 'string', description: STATUS_WAITS_ON },
          task: { type: 'string', description: STATUS_ITEM_TASK },
          group: { type: 'string', description: 'info only: a sub-section, e.g. "Trade-offs".' },
          done: { type: 'boolean', description: 'you: ticked. work: same as status done.' },
          attachments: { type: 'array', description: 'Evidence for it (a screenshot, report, chart, video; a page; a command): replaces its attachments; [] removes them.', items: ATTACHMENT_SCHEMA },
          delete: { type: 'boolean' },
        }, required: ['id'] } },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'read_working_memory',
    description: READ_WORKING_MEMORY_DESCRIPTION,
    parameters: { type: 'object', properties: {
      task: { type: 'string', description: 'A task id or its number in your project; omit for your own.' },
      agent: { type: 'string', description: WORKING_MEMORY_AGENT_DESCRIPTION },
    } },
  },
  {
    name: 'update_working_memory',
    description: UPDATE_WORKING_MEMORY_DESCRIPTION,
    parameters: { type: 'object', properties: {
      task: { type: 'string', description: 'Omit for your own task.' },
      agent: { type: 'string', description: WORKING_MEMORY_AGENT_DESCRIPTION },
      edits: { type: 'array', items: { type: 'object', properties: { old: { type: 'string' }, new: { type: 'string' } }, required: ['old', 'new'] } },
      content: { type: 'string', description: WORKING_MEMORY_CONTENT_DESCRIPTION },
      base_revision: { type: 'string' },
    } },
  },
  {
    name: 'long_running',
    description: LONG_RUNNING_DESCRIPTION,
    parameters: { type: 'object', properties: {
      enabled: { type: 'boolean' },
      working_memory: { type: 'string', description: LONG_RUNNING_WORKING_MEMORY_DESCRIPTION },
    }, required: ['enabled'] },
  },
  {
    name: 'get_task',
    description: "Get a task's current view-model, without its conversation (its message count and last message instead). Pass fields to get only those (dotted paths, e.g. [\"stage\", \"status\", \"waitingFor\", \"subTasks\"]; [\"messages\"] for the conversation). " + UNSTARTED_TASK_READ,
    parameters: { type: 'object', properties: { task_id: { type: 'string', description: TASK_REF }, fields: FIELDS_PARAMETER }, required: ['task_id'] },
  },
  {
    name: 'list_tasks',
    description: 'List every task in a project as bare {id, title, workflow}. Prefer search_tasks — it takes a query and returns num/status/stage/priority/tags.',
    parameters: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] },
  },
  {
    name: 'search_tasks',
    description:
      'Search/organize a project\'s tasks with a Linear-style query and get back a compact list (num, title, status, priority, tags). '
      + 'Query grammar: `field:value` clauses AND together, commas = OR (`status:active,waiting`), `-` negates (`-tag:bug`), '
      + 'comparisons on numbers/dates (`priority:>=2`, `created:<7d`), quoted phrases, and bare words = full text (`-word` excludes it). '
      + 'Fields: status, stage, priority, tag (a/b path matches descendants), workflow, created, updated, num, '
      + 'is:<facet> (open/draft/archived/pr/untagged/armed/scheduled/recurring/blocked-on-deps/series/run/…), '
      + 'trigger, schedule, nextRun, dependsOn:#N / blocks:#N, and any workflow param via `param.<key>`. '
      + '`for:me` / `for:<name|email>` = tasks waiting on that person, most urgent first, then their own drafts (`is:my-draft` lists only those); `project:<id|slug|name>`. '
      + 'Add `sort:priority-desc` and `group:tag`. An empty query returns everything. '
      + 'Pass organization_id instead of project_id to search every project of the organization you can read.',
    parameters: { type: 'object', properties: { project_id: { type: 'string' }, organization_id: { type: 'string' }, query: { type: 'string' } } },
  },
  {
    name: 'list_tags',
    description: 'List a project\'s tag catalogue as `a/b/c` paths, with kind and optional section description.',
    parameters: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] },
  },
  {
    name: 'tag_task',
    description:
      'Add and/or remove tags on a task, by name or `a/b` path. Tags are purely organizational — never sent to any agent. '
      + 'A name in `add` that does not exist is created (a slash path builds the hierarchy); a `remove` name that is not present is ignored.',
    parameters: {
      type: 'object',
      properties: { task_id: { type: 'string', description: TASK_REF }, add: { type: 'array', items: { type: 'string' } }, remove: { type: 'array', items: { type: 'string' } } },
      required: ['task_id'],
    },
  },
  {
    name: 'set_task_priority',
    description: 'Set a task\'s priority. Higher priority gets model quota first, and quota is kept back for it; a task\'s sub-tasks share its priority. Unset counts as medium. Never sent to any agent.',
    parameters: {
      type: 'object',
      properties: { task_id: { type: 'string', description: TASK_REF }, priority: { type: 'string', enum: [...PRIORITY_NAMES] } },
      required: ['task_id', 'priority'],
    },
  },
  {
    name: 'signal_task',
    description: `Send a signal to a task (confirm: Finish its Review, which approves and lands it; cancel; retry; or followUp with text; on a CI hold, confirm is Retry CI and repairCi sends the failure to its agent). For a followUp, \`role\` optionally addresses one of the task's attached agents (${AGENT_ROLE_NAMES.join(', ')}); it defaults to the Do agent.`,
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: TASK_REF },
        signal: { type: 'string', enum: ['confirm', 'cancel', 'retry', 'followUp', 'repairCi'] },
        otherAttempts: { type: 'string', enum: ['keep', 'cancel'] },
        saveOtherAttemptsDefault: { type: 'boolean', description: 'Save the choice for this project; requires project:settings:write.' },
        text: { type: 'string' },
        role: { type: 'string', enum: [...AGENT_ROLE_NAMES] },
      },
      required: ['task_id', 'signal'],
    },
  },
  {
    name: 'stop_agent',
    description: 'Stop one agent of a task, like Ctrl+C: its turn ends now — working, or waiting for a credential, capacity or people — or, if queued, it does not run. The task goes on. `agent` is its key: do, responder, confirm, confirm-<n> or agent-<n> (list_agents).',
    parameters: { type: 'object', properties: { task_id: { type: 'string', description: TASK_REF }, agent: { type: 'string' } }, required: ['task_id', 'agent'] },
  },
  {
    name: 'reorder_queue',
    description: 'Move a task waiting in a merge queue to its front. domain: the queue (optional: the one the task waits in).',
    parameters: { type: 'object', properties: { domain: { type: 'string' }, task_id: { type: 'string', description: TASK_REF } }, required: ['task_id'] },
  },
  {
    name: 'propose_workflow_edit',
    description: 'Propose an edit to a workflow repo through the reviewed merge-only PR gate.',
    parameters: {
      type: 'object',
      properties: { project_id: { type: 'string' }, title: { type: 'string' }, repo: { type: 'string' }, branch: { type: 'string' }, target: { type: 'string' } },
      required: ['project_id', 'title', 'repo', 'branch', 'target'],
    },
  },
  // ─── cloud sandbox providers + execution policy ──────────────────────────
  {
    name: 'list_world_providers',
    description: 'List the cloud sandbox providers connected to an organization. Credentials are write-only and are never returned.',
    parameters: { type: 'object', properties: { organization_id: { type: 'string' } }, required: ['organization_id'] },
  },
  {
    name: 'computer_route',
    description: COMPUTER_ROUTE_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        provider: { type: 'string', description: '"any" (tavya chooses), a cloud provider, or "none"; default: the project\'s.' },
        cpu: { type: 'number' }, memory_mb: { type: 'number' }, disk_gb: { type: 'number' },
        region: { type: 'string', enum: ['eu', 'us'] }, max_price_micros_per_hour: { type: 'number' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'connect_world_provider',
    description: `Connect or rotate an organization cloud sandbox provider. Requires organization:edit. The API key is stored in the encrypted ${BRAND} vault and never returned.`,
    parameters: {
      type: 'object',
      properties: {
        organization_id: { type: 'string' }, provider: { type: 'string', enum: [...CLOUD_WORLD_PROVIDERS] },
        api_key: { type: 'string', description: 'The provider\'s API key. AWS: "<access key ID>:<secret access key>". Google Cloud: the service account key file (JSON).' },
        name: { type: 'string' },
        template: { type: 'string' }, snapshot: { type: 'string' }, image: { type: 'string' },
        desktop_template: { type: 'string' }, desktop_snapshot: { type: 'string' }, desktop_image: { type: 'string' },
        api_url: { type: 'string' }, target: { type: 'string' },
        region: { type: 'string', description: 'Fly.io region (fra), Hetzner location (fsn1), AWS region (eu-central-1) or Google Cloud zone (europe-west3-a).' },
        organization: { type: 'string', description: 'Fly.io organization slug (default personal).' },
        always_first: { type: 'boolean', description: 'Always use first: provider "Any" tries this account before cheaper computers. Off (a new connection\'s default), it competes on price with the others. Change it alone with PATCH /api/organizations/:id/world-providers/:provider {alwaysFirst}.' },
      },
      required: ['organization_id', 'provider'],
    },
  },
  {
    name: 'test_world_provider',
    description: 'Verify an organization cloud provider credential without creating a billable task world.',
    parameters: {
      type: 'object',
      properties: { organization_id: { type: 'string' }, provider: { type: 'string', enum: [...CLOUD_WORLD_PROVIDERS] } },
      required: ['organization_id', 'provider'],
    },
  },
  {
    name: 'disconnect_world_provider',
    description: 'Disconnect an organization cloud provider. With no task computer on it, its credential is removed at once; otherwise it takes no new computers from now on and is removed automatically once the last one is gone (answer: disconnecting, worlds).',
    parameters: {
      type: 'object',
      properties: { organization_id: { type: 'string' }, provider: { type: 'string', enum: [...CLOUD_WORLD_PROVIDERS] } },
      required: ['organization_id', 'provider'],
    },
  },
  {
    name: 'get_execution_policy',
    description: 'Read an organization execution policy, or a project override plus its effective inherited policy.',
    parameters: {
      type: 'object',
      properties: { organization_id: { type: 'string' }, project_id: { type: 'string' } },
      required: ['organization_id'],
    },
  },
  {
    name: 'set_execution_policy',
    description: 'Set organization execution defaults or sparse project overrides. Only the fields you pass are changed; null project values restore organization inheritance.',
    parameters: {
      type: 'object',
      properties: {
        organization_id: { type: 'string' }, project_id: { type: 'string' },
        world_provider: { type: 'string', description: '"any" (the platform picks a computer that fits and has room) or a provider such as "aws"' },
        runner_pool_id: { type: 'string' },
        environment_flavor: { type: 'string', enum: ['headless', 'desktop'] },
        region: { type: 'string', enum: ['eu', 'us'], description: 'Where "any" may put computers' },
        cpu: { type: 'number' }, memory_mb: { type: 'number' }, disk_gb: { type: 'number', description: 'Free disk for task files, in GB' }, gpu: { type: 'number' },
        unrestricted_internet: { type: 'boolean' },
        basic_internet: { type: 'boolean', description: 'Basic internet (package registries, Git hosts, AI and cloud APIs) is enough: "any" may then also use computers limited to those' },
        allow_domains: { type: 'array', items: { type: 'string' } },
        allow_cidrs: { type: 'array', items: { type: 'string' } },
        monthly_budget_usd: { type: 'number' }, hibernate_after_days: { type: 'number' },
      },
      required: ['organization_id'],
    },
  },
  {
    name: 'find_task',
    description: 'Resolve a human-facing project-local task number (#100) to its canonical id. Returns a pointer {id, num, projectId} — pass that id to get_task.',
    parameters: { type: 'object', properties: { project_id: { type: 'string' }, number: { type: 'number' } }, required: ['project_id', 'number'] },
  },
  {
    name: 'list_agents',
    description: 'Discover the agent roles/sessions attached to a task.',
    parameters: { type: 'object', properties: { task_id: { type: 'string', description: TASK_REF } }, required: ['task_id'] },
  },
  {
    name: 'get_conversation',
    description: 'Read one attached agent conversation (do, merge, resolve, or confirm).',
    parameters: { type: 'object', properties: { task_id: { type: 'string', description: TASK_REF }, role: { type: 'string' } }, required: ['task_id'] },
  },
  {
    name: 'fork_agent',
    description: 'Branch an attached agent into an independent new task/session. It runs on the source agent\'s provider, model and effort unless you name others. Defaults to the source task branch and unpublished checkpoint, or its merge target after landing. Set base to another branch for normal project initialization. The source remains untouched. reauthorize=true starts the fork with the grants the source task ended with (authorization level/scope and approved vault credentials), checked against your own authority. Set at to a message\'s id (from get_conversation) to fork the agent as it was then instead of whole: at the end of the turn that said it or, for someone else\'s message, before it, sending that message again (message then replaces its text). draft=true saves the fork to edit and queue. attempt=true makes it a new attempt of task_id instead of a new task: the title, settings and grants of that attempt (so no title, authorization_profile or reauthorize), its agent and files from the fork point. The result\'s fork field says which reply it starts after, which messages it leaves out, and whether its files are from that point (files.exact) or later.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: TASK_REF }, role: { type: 'string' }, title: { type: 'string', description: 'Optional; default the first line of message, else "Fork of #N: <its title>".' },
        message: { type: 'string', description: 'Its first message; required unless at names someone else\'s message or draft is true.' },
        at: { type: 'string', description: 'Id of the message to fork at.' }, draft: { type: 'boolean' },
        attempt: { type: 'boolean', description: 'A new attempt of task_id rather than a new task.' },
        base: { type: 'string', description: 'Starting branch; defaults to the source task branch, or its merge target after landing. Changing it excludes unpublished source state.' }, target: { type: 'string' }, authorization_profile: { type: 'string' }, reauthorize: { type: 'boolean' },
        provider: { type: 'string', enum: ['claude', 'codex', 'opencode', 'kimi', 'grok', 'mock'] },
        model: { type: 'string' }, effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'message_agent',
    description: 'Message another task\'s agent — any task you may read, or one that wrote to yours (to answer it, by the name its message gave): name it by id, #N (your project) or <project>#N. It reads it as from your task ("Task #N", or "Task <your project>#N" in another project): at once if working, else it wakes.',
    parameters: { type: 'object', properties: { task_id: { type: 'string', description: TASK_REF }, role: { type: 'string' }, message: { type: 'string' },
      files: { type: 'array', items: { type: 'string' }, description: ATTACH_FILES_SHORT_TEXT } }, required: ['task_id', 'message'] },
  },
  {
    name: 'request_agent_action',
    description: `Ask another task agent to publish its branch in the background. Returns a durable request id immediately; ${BRAND} injects completion or failure into this conversation. Continue other work and do not poll.`,
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: TASK_REF }, role: { type: 'string' },
        action: { type: 'string', enum: ['publish_branch'] }, message: { type: 'string' },
      },
      required: ['task_id', 'action'],
    },
  },
  {
    name: 'cancel_agent_action',
    description: 'Withdraw one pending background collaboration requested by this task. This releases the Do-stage wait without cancelling the target task.',
    parameters: {
      type: 'object',
      properties: { request_id: { type: 'string' } },
      required: ['request_id'],
    },
  },
  {
    name: 'escalate_to_human',
    description:
      'Ask named people, teams, or Authorizers for what only a person can give: an approval, a secret, an action in the real world, a personal decision. ' +
      'For anything an agent could answer, ask with pause (needs_input, no minutes) instead; it goes to your task\'s usual input route (a sub-task\'s parent, else its Responder). ' +
      'This pauses your task at its exact stage and ends your turn. A reply resumes you, and the answer or question you end that turn with reaches them too. ' +
      'Audience selectors: authorizer:<task id>, user:<id>, @team:<slug>, @creator, @maintainers, @admins, @superadmins, @owners, @project, or @all. ' +
      'Discover valid choices with platform_request(GET, "/api/agent/escalation-targets"). ' + ASK_EVIDENCE + ' ' + ASK_ONCE,
    parameters: {
      type: 'object',
      properties: {
        replaces: { type: 'string', description: 'The id of an open question of yours this one replaces (as update_status lists it, e.g. "question:ask-7").' },
        audience: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 32,
          // Required, but checked by the platform, whose refusal lists who can be asked.
          description: 'Required. Who to ask: person/team/Authorizer selectors; any of them may answer.',
        },
        message: {
          type: 'string',
          minLength: 1,
          maxLength: 4_000,
          description: 'The concrete question or decision the human needs to answer.',
        },
        urgency: { ...URGENCY_PARAMETER, description: 'As on pause.' },
        headline: HEADLINE_PARAMETER,
        expires_in_minutes: { type: 'number', description: 'As on pause.' },
        attachments: { type: 'array', description: ASK_ATTACHMENTS, items: ASK_ATTACHMENT_SCHEMA },
        tab: { type: 'integer', description: TAB_PARAMETER },
      },
      required: ['message'],
    },
  },
  {
    name: 'notify',
    description:
      'Tell or call people and agents of this task without ending your turn. ' +
      'Notify a person only when you need them to do something; never for updates on your work. ' +
      'It leaves their list once they have read it: when you cannot go on without them, ask instead (pause with needs_input, or escalate_to_human). ' +
      'People (user:<id>, @team:<slug>, @creator, ' +
      '@owners, @project, @maintainers, @admins, @all) and Authorizers (authorizer:<task id>) are notified now; agents of this task ' +
      '(agent:do for the main agent, agent:responder, agent:confirm, agent:agent-<n>) are called when your turn ends, in order (at once where agents work at the same time: a working agent hears it live). ' +
      'The message is said in the task conversation. `agents` calls new agents in, after `to`; each becomes the next ' +
      'agent:agent-<n> (the returned message\'s `to` names them).',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'array', items: { type: 'string' }, maxItems: 32 },
        message: { type: 'string', minLength: 1, maxLength: 4_000 },
        urgency: { ...URGENCY_PARAMETER, description: 'How loudly: it orders their inbox and decides whether their devices alert them.' },
        headline: HEADLINE_PARAMETER,
        agents: NEW_AGENTS_PARAMETER,
      },
      required: ['message'],
    },
  },
  {
    name: 'escalate',
    description:
      'Redirect a request you received but cannot answer yourself to people who can — the question you were asked as ' +
      'a Responder, or a sub-task\'s request routed to you (pass its task_id). Its open requests go to them as ' +
      'themselves (Allow/Deny), with your note; neither it nor you is stopped. One already decided is answered ' +
      '"already …; nothing to do". Audience selectors as for notify (people, teams, Authorizers).',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32 },
        note: { type: 'string', minLength: 1, maxLength: 4_000 },
        task_id: { type: 'string', description: TASK_REF },
      },
      required: ['to', 'note'],
    },
  },
  {
    name: 'my_authorization',
    description: 'What your authorization covers: level, projects/organization, the capabilities you hold and the exact ones you lack (ask for those with request_permission). Pass method and path to learn whether that platform_request would be allowed, and what to request if not, without making it. Pass capability (optionally with task_id for another task you can read, and project_id), authorizer_id, or request (credential:<id>, spend:<id>, permission:<id>, authorization:<id>, elicitation:<card id>, confirmation:<task id>) with verb to get why it is allowed or refused, step by step, with what is missing and who could grant it. Check here before asking a person to do something for you.',
    parameters: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        path: { type: 'string', description: 'A /api/... path, with its query string, as platform_request would call it.' },
        capability: { type: 'string', description: 'Explain this capability, e.g. task:edit or use-credential:item:<id>.' },
        task_id: { type: 'string', description: 'With capability: explain it for this task (as its next turn holds it) instead of you. With authorizer_id: whether this task may call it.' },
        project_id: { type: 'string' },
        authorizer_id: { type: 'string', description: 'Explain whether you (or task_id) may call this Authorizer in.' },
        authorized_agent_id: { type: 'string', description: 'An old name of authorizer_id.' },
        avatar_id: { type: 'string', description: 'An old name of authorizer_id.' },
        request: { type: 'string', description: 'Explain who may decide this request: credential:<id>, spend:<id>, permission:<id>, authorization:<id>, elicitation:<card id> (an app\'s question) or confirmation:<task id> (a task whose Review waits on a person to finish it).' },
        verb: { type: 'string', enum: ['approve', 'deny', 'dismiss'] },
      },
    },
  },
  {
    name: 'request_permission',
    description:
      `Request exact ${BRAND} capabilities and/or additional projectIds for this task. Project expansion retains existing projects and applies the task authorization in added projects. The request appears in Approval requests and is routed ` +
      'to the selected tasks, people, teams, or Authorizers. ' + PERMISSION_ROUTING + 'Routing decides who is told: anyone who ' +
      'holds the requested capabilities across the expanded scope may approve it, told or not. Do not request wildcards. An approval or denial resumes the task. '
      + REQUEST_FOR_TASK + ' ' + ASK_ONCE,
    parameters: {
      type: 'object',
      properties: {
        capabilities: {
          type: 'array',
          items: { type: 'string' },
          minItems: 0,
          maxItems: 32,
          description: 'Exact capability names to add to this task, for example settings:read.',
        },
        projectIds: { type: 'array', items: { type: 'string' }, maxItems: 32,
          description: 'Additional project IDs in this organization. Existing projects are retained. Supply capabilities: [] for scope only.' },
        task_id: { type: 'string', description: 'A task you created that is held for authorization you could not grant.' },
        audience: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 32,
          description: 'Task/person/team/Authorizer selectors; any selected capable principal may decide. Omit to ask the nearest who can grant it.',
        },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: 4_000,
          description: 'Why the task needs these capabilities (shown to the human).',
        },
        urgency: URGENCY_PARAMETER,
        expires_in_minutes: { type: 'number', description: REQUEST_EXPIRES_WORDS },
      },
      required: ['reason'],
    },
  },
  {
    name: 'withdraw_ask',
    description: WITHDRAW_ASK,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The question\'s or request\'s id, as update_status lists it under "Needs you".' },
        reason: { type: 'string', maxLength: 1_000, description: 'Why it is no longer needed (shown to the people asked).' },
        task_id: { type: 'string', description: 'A task you created whose ask it is (id or number); omit for your own.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'withdraw_permission_request',
    description: WITHDRAW_PERMISSION_REQUEST,
    parameters: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'The requestId request_permission returned.' },
        reason: { type: 'string', maxLength: 4_000, description: 'Why it is no longer needed (shown to the people asked).' },
      },
      required: ['request_id'],
    },
  },
  {
    name: 'publish_task_branch',
    description: 'Publish this task’s clean, committed Git branch so another agent can import it. Commit first.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'import_task_branch',
    description: IMPORT_TASK_BRANCH,
    parameters: { type: 'object', properties: { source_task_id: { type: 'string', description: TASK_FILES_TASK },
      attempt: { type: 'number', description: TASK_FILES_ATTEMPT } }, required: ['source_task_id'] },
  },
  {
    name: 'refresh_upstream',
    description: 'Fetch the latest upstream base/target branch into refs/remotes/origin. Optionally name another branch.',
    parameters: { type: 'object', properties: { branch: { type: 'string' } } },
  },
  {
    name: 'list_events',
    description: `Read durable ${BRAND} events for a task after an optional sequence number.`,
    parameters: { type: 'object', properties: { task_id: { type: 'string', description: TASK_REF }, since: { type: 'number' } }, required: ['task_id'] },
  },
  {
    name: 'attention_report',
    description: ATTENTION_REPORT_DESCRIPTION,
    parameters: { type: 'object', properties: {
      organization_id: { type: 'string', description: 'The organization (its id, as in your instructions).' },
      days: { type: 'number', enum: [7, 30, 90], description: 'The period, ending today; default 30.' },
      project_id: { type: 'string', description: 'Only this project.' },
      person: { type: 'string', description: 'Only this person (user:<id>).' },
    }, required: ['organization_id'] },
  },
  {
    name: 'metrics_report',
    description: METRICS_REPORT_DESCRIPTION,
    parameters: { type: 'object', properties: {
      organization_id: { type: 'string', description: 'The organization (its id, as in your instructions).' },
      days: { type: 'number', enum: [1, 7, 30, 90], description: 'The period in UTC days, ending today, against as many before; default 7.' },
      project_id: { type: 'string', description: 'Only this project.' },
      incidents: { type: 'string', enum: ['open', 'all', 'none'], description: 'Threshold incidents to list: open (default), all of the last 30 days, or none.' },
    }, required: ['organization_id'] },
  },
  {
    name: 'list_github_actions_runs',
    description: 'List GitHub Actions workflow runs of a repository: this project’s, or any other project’s you are authorized in. Requires github:actions:read in the repository’s project.',
    parameters: {
      type: 'object',
      properties: {
        repository: { type: 'string', description: ACTIONS_REPOSITORY },
        branch: { type: 'string' }, event: { type: 'string' },
        status: { type: 'string', enum: ['completed', 'action_required', 'cancelled', 'failure', 'neutral', 'skipped', 'stale', 'success', 'timed_out', 'in_progress', 'queued', 'requested', 'waiting', 'pending'] },
        workflow: { description: 'Numeric workflow id or file name such as deploy.yml.', anyOf: [{ type: 'string' }, { type: 'number' }] },
        page: { type: 'number' }, per_page: { type: 'number' },
      },
    },
  },
  {
    name: 'list_github_actions_workflows',
    description: 'Discover a repository’s workflow ids, paths and enabled states. Paginated; requires github:actions:read in the repository’s project.',
    parameters: { type: 'object', properties: {
      repository: { type: 'string', description: ACTIONS_REPOSITORY }, page: { type: 'number' }, per_page: { type: 'number' },
    } },
  },
  {
    name: 'inspect_github_actions_run',
    description: 'Inspect Actions evidence with github:actions:read. Default failure view preserves diagnostics. Use jobs for paginated steps/attempts, log with job_id for any conclusion and bounded tail output, artifacts for metadata, annotations with job_id for check diagnostics, or pending-deployments for current approval waits. Pin attempt for historical jobs/logs. headSha and success/skipped status do not prove deployed code; verify explicit target, readiness, completion and rollback evidence. Credentials and signed URLs stay host-side.',
    parameters: { type: 'object', properties: {
      repository: { type: 'string', description: ACTIONS_REPOSITORY },
      run_id: { type: 'number' },
      view: { type: 'string', enum: ['failure', 'jobs', 'log', 'artifacts', 'annotations', 'pending-deployments'] },
      attempt: { type: 'number' }, job_id: { type: 'number' }, page: { type: 'number' }, per_page: { type: 'number' },
      offset_lines: { type: 'number', description: 'Page backwards from the end using nextOffsetLines, within retainedLines.' },
      tail_lines: { type: 'number', description: 'Log tail lines, default 100, maximum 500.' },
      max_chars: { type: 'number', description: 'Log output characters, default 16000, maximum 32000. Check tailComplete and truncation flags.' },
    }, required: ['run_id'] },
  },
  {
    name: 'manage_github_actions_run',
    description: 'Rerun failed jobs, rerun a whole run, or cancel a run. Requires github:actions:write in the repository’s project; request that exact capability if the task lacks it.',
    parameters: { type: 'object', properties: {
      repository: { type: 'string', description: ACTIONS_REPOSITORY },
      run_id: { type: 'number' }, action: { type: 'string', enum: ['rerun-failed', 'rerun', 'cancel'] },
    }, required: ['run_id', 'action'] },
  },
  {
    name: 'dispatch_github_actions_workflow',
    description: 'Dispatch an Actions workflow on its repository’s default branch. Requires github:actions:write in the repository’s project; request that exact capability if the task lacks it.',
    parameters: { type: 'object', properties: {
      repository: { type: 'string', description: ACTIONS_REPOSITORY },
      workflow: { description: 'Numeric workflow id or file name such as deploy.yml.', anyOf: [{ type: 'string' }, { type: 'number' }] },
      ref: { type: 'string' }, inputs: { type: 'object', additionalProperties: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] } },
    }, required: ['workflow', 'ref'] },
  },
  {
    name: 'github',
    description: GITHUB_TOOL,
    parameters: { type: 'object', properties: {
      method: { type: 'string', enum: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] },
      path: { type: 'string', description: GITHUB_TOOL_PATH },
      body: { type: 'object', description: 'The JSON body, as GitHub documents it.' },
      upload: { type: 'object', description: GITHUB_TOOL_UPLOAD, properties: {
        path: { type: 'string', description: 'The file in your world.' },
        content_type: { type: 'string', description: 'Default application/octet-stream.' },
      }, required: ['path'] },
    }, required: ['method', 'path'] },
  },
  {
    name: 'describe_platform',
    description: 'Describe the complete administrative API exposed by platform_request.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'platform_request',
    description: `Call any authenticated ${BRAND} /api/* route (projects, settings, users, credentials, payments, review actions, diagnostics, and more). Authorization is always enforced, and routes the gateway answers before its session gate (sign-in/sign-up, webhooks, OAuth callbacks) are refused. Call describe_platform when unsure.`,
    parameters: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        path: { type: 'string' },
        body: PLATFORM_REQUEST_BODY_SCHEMA,
        fields: FIELDS_PARAMETER,
      },
      required: ['method', 'path'],
    },
  },
  {
    name: 'open_pr',
    description:
      'The task\'s main agent finishes with this: open (or refresh) this task\'s pull request and send its exact committed proposal to Review. Call this only as your final action after the requested work is truly complete, all intended files are committed, unwanted files are ignored or removed, and relevant tests pass. Ending a turn or asking a human for input does not open a PR. An agent called into the task says in its reply that its part is ready instead. '
      + 'Tasks allowing several branches (any agent working on the change): pass `branch` (committed; a repository\'s checkout name counts) to open that branch\'s pull request now and keep working: it is reviewed and lands on its own, and you are told if it needs a change (make it in that branch, commit, open_pr with the same branch again). Without `branch`, you are finished: pull requests already open take your latest commits and settle first, then every other branch with new work goes through ONE Review together and lands at once. So when separate pull requests are wanted (e.g. one per repository), open each with `branch` before finishing. '
      + 'Write `description` for whoever can read the repository: on a public one that is anyone, so it is expected there and must hold nothing private '
      + '(no secrets, people\'s data, or what private resources say); your reply stays in this conversation, and a public pull request without a description says only how many files changed. '
      + 'In a private repository your final reply is its description when you give none.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'The pull request\'s description (Markdown): what changed and why, trade-offs, how it was tested. '
          + 'Anyone who can read the repository reads it: on a public repository, anyone. Default: your final reply in a private repository; '
          + `only the count of changed files in a public one. At most ${MAX_PR_DESCRIPTION} characters. With \`branch\`: that branch's pull request.` },
        branch: { type: 'string', description: 'Several-branch tasks: a branch (checkout) name — a repository\'s checkout counts — to open or update its own pull request now while you keep working. Omit when you are finished: what was not opened this way is reviewed and lands together.' },
        title: { type: 'string', description: 'With `branch`: a title for that pull request (default: the branch name and this task\'s title).' },
        data: { type: 'boolean', description: 'With `branch`: true makes the pull request also publish this task\'s data (its changes to writable project data) as it is now, when approved and before its code lands; use it when that code needs the data. false removes it. Omit to keep what the pull request has; data not published this way publishes when you finish.' },
      },
    },
  },
  {
    name: 'signal_completion',
    description: 'Optionally attach a structured completion summary. A successful provider turn already establishes completion; this tool is not required.',
    parameters: {
      type: 'object',
      properties: { summary: { type: 'string' } },
    },
  },
  {
    name: 'resolve_decision',
    description:
      'Resolve agents ONLY. Report how to get the task back on track — do NOT finish the task yourself. action: "resume" (you fixed the cause; continue the interrupted agent), "retryStage" (re-run the failed step fresh), "gotoStage" (rewind to an earlier stage, optionally editing params), "parkUntil" (wait for an event then act), or "escalate" (you cannot fix it; hand to a human with a reason). Calling this ends your turn.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['resume', 'retryStage', 'gotoStage', 'parkUntil', 'escalate'] },
        stage: { type: 'string', description: 'For gotoStage: earlier stage to return to (setup/do/review/pr/merge).' },
        reason: { type: 'string', description: 'For escalate: why a human is needed.' },
        params: { type: 'object', description: 'For gotoStage: param edits to apply on rewind, e.g. {"target":"release"}.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'confirm_decision',
    description:
      'Your verdict, when the workflow asked this turn for one: a Reviewer\'s turn, or the main agent\'s final exact-candidate verification. Review the already-open proposal; do NOT keep building it in this turn. action: "confirm" (Finish: accept the candidate), "revise" (return specific repair feedback in `text`), or "reject" (require human Review when the workflow says so). Calling this ends your turn.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['confirm', 'revise', 'reject'] },
        otherAttempts: { type: 'string', enum: ['keep', 'cancel'], description: 'On Finish, keep sibling attempts running and eligible to merge, or cancel them. The first attempt entering Merge fixes this choice for the group.' },
        text: { type: 'string', description: 'For revise: the feedback the Do agent should act on. For reject: why the work is being cancelled.' },
      },
      required: ['action'],
    },
  },
];

/** The world file/shell tools the Claude Agent SDK provides natively (Read/Write/Bash),
 *  so its in-process MCP server must NOT re-register them. Everything else in
 *  TOOL_SCHEMAS is a platform tool that the SDK path DOES expose. */
export const SDK_NATIVE_TOOLS = new Set(['bash', 'read_file', 'write_file']);

/** Platform (non-file/shell) tools — the SINGLE source of truth for what every agent
 *  adapter exposes. Both the Messages-API path (all of TOOL_SCHEMAS) and the Agent-SDK
 *  path (this list, minted natively for Read/Write/Bash) derive from it, so the two can
 *  never drift — the drift that hid `respond_to_sub_task` from Claude-Code agents. */
export const PLATFORM_TOOL_SCHEMAS: ToolSchema[] = [...TOOL_SCHEMAS.filter((t) => !SDK_NATIVE_TOOLS.has(t.name)), ...formerToolSchemas(TOOL_SCHEMAS)];

/**
 * The former names of Memory's tools (read_wiki, search_wiki, read_notes,
 * update_notes), each with its tool's parameters and a one-line description,
 * for the surfaces where a model can call only what is listed — the MCP servers
 * and dynamic tools: listed last, so they never crowd the tools they name, and
 * never named in a prompt. The function-call rails (TOOL_SCHEMAS) list none:
 * their handlers answer to the former names unlisted.
 */
export function formerToolSchemas(listed: readonly ToolSchema[]): ToolSchema[] {
  const byName = new Map(listed.map((tool) => [tool.name, tool]));
  return (Object.keys(MEMORY_TOOL_ALIASES) as FormerMemoryTool[]).flatMap((former) => {
    const current = byName.get(MEMORY_TOOL_ALIASES[former]);
    return current ? [{ name: former, description: formerNameDescription(former), parameters: current.parameters }] : [];
  });
}

/** Is `name` one of the former names (listed only so old sessions keep working)? */
export const isFormerToolName = (name: string): boolean => Object.hasOwn(MEMORY_TOOL_ALIASES, name);

/** Turn-local controls that must mutate the current activity result. Durable
 * platform operations are served by the gateway-backed stdio `karmax` MCP. */
export const SDK_CONTROL_TOOL_NAMES = new Set([
  'create_review_info',
  'create_sub_task',
  'create_branch',
  'respond_to_sub_task',
  'raise_to_parent',
  'wait_for_subtasks',
  'start_job',
  'pause',
  'stop_job',
  'request_spend',
  'fill_payment_card',
  // Save what they made or opened into this turn's world.
  'generate',
  'read_connection_resource',
  'open_pr',
  'signal_completion',
  'resolve_decision',
  'confirm_decision',
]);

export const SDK_CONTROL_TOOL_SCHEMAS: ToolSchema[] = PLATFORM_TOOL_SCHEMAS.filter((tool) =>
  SDK_CONTROL_TOOL_NAMES.has(tool.name),
);

/** Tools that act in the task's world — its shell, files, jobs, branches,
 * browser — or open its pull request. A task without a computer is offered
 * none of them (wiki features/computerless-tasks): only tavya's own tools. */
export const WORLD_TOOL_NAMES = new Set([
  ...SDK_NATIVE_TOOLS,
  'start_job', 'stop_job', 'create_branch', 'open_pr',
  'publish_task_branch', 'import_task_branch', 'refresh_upstream',
  'verify_resource_revision', 'propose_project_resource', 'propose_environment_change',
  // They drive the browser in the world, or its screen.
  // fill_credential and fill_payment_card stay: with a uid they type into the person's browser, which needs no computer.
  DESKTOP_TOOL_NAME, 'save_session', 'use_session', 'enroll_passkey', 'save_passkey', 'use_passkey',
]);

/** Every tool a task without a computer has: tavya's platform tools only. */
export const COMPUTERLESS_TOOL_SCHEMAS: ToolSchema[] = (() => {
  const own = TOOL_SCHEMAS.filter((tool) => !WORLD_TOOL_NAMES.has(tool.name));
  return [...own, ...formerToolSchemas(own)];
})();

/**
 * A path an agent names (person_browser's file_path), as the world's file API takes it (relative to the world's root):
 * relative to the agent's own directory (its checkout, where it runs), or absolute inside the world. #1786: a path
 * relative to its checkout was read from the world's root, and missed.
 */
export function agentFilePath(world: World, file: string): string {
  if (!file.startsWith('/')) return worldWorkingRelativePath(world.handle, file);
  const root = String(world.handle.root ?? world.handle.workdir ?? '').replace(/\/+$/, '');
  if (root && file.startsWith(`${root}/`)) return worldRelativePath(file.slice(root.length + 1));
  throw new Error(`${file} is outside your world (${root || 'its folder'}): give a path inside it, relative or absolute`);
}

/** A file of the world to upload, relative to the agent's directory: as given, or an absolute path inside the world. */
export function uploadPath(world: World, file: string): string {
  if (!file.startsWith('/')) return file;
  const base = worldWorkingDirectory(world.handle).replace(/\/+$/, '');
  if (base && file.startsWith(`${base}/`)) return file.slice(base.length + 1);
  throw new Error(`upload.path ${file} is outside your world (${base || 'its folder'}): give a path inside it, relative or absolute`);
}

/** The handlers of exactly {@link COMPUTERLESS_TOOL_SCHEMAS}: nothing that
 * runs, reads or writes in a world can be called, whatever the model names. */
export function computerlessToolHandlers(world: World, ctx: PlatformToolContext): StringToolHandlers {
  const all = platformToolHandlers(world, ctx);
  return Object.fromEntries(COMPUTERLESS_TOOL_SCHEMAS.flatMap((tool) => all[tool.name] ? [[tool.name, all[tool.name]!]] : []));
}

/**
 * What an agent's turn can call: the platform tools, and on a Desktop computer
 * the desktop tool, which answers with a screenshot (wiki features/computer-use).
 * Every rail builds its handlers here; `forWorld` gives the matching schemas.
 */
export function turnToolHandlers(world: World, ctx: PlatformToolContext, workEnv?: () => Record<string, string>): ToolHandlers {
  const handlers: ToolHandlers = platformToolHandlers(world, ctx, workEnv);
  // The person's own screen goes through tavya to their tavya app (offered where forWorld's personScreen says).
  const person = ctx.platformRequest ? personScreenHandler((method, path, body) => ctx.platformRequest!(method, path, body)) : undefined;
  const own = worldHasDesktop(world) ? desktopHandler(() => world.desktop!()) : undefined;
  if (!own && !person) return handlers;
  return { ...handlers, [DESKTOP_TOOL_NAME]: async (args: any) => {
    if (own && args?.screen !== 'person') return own(args);
    if (!person) throw new Error(`desktop: the person’s screen needs ${BRAND}’s gateway, which this agent cannot reach`);
    return person(args);
  } };
}

/** Returns name → executor for the platform tools, bound to a world + context. */
export function platformToolHandlers(
  world: World,
  ctx: PlatformToolContext,
  /** Read per command: project secrets can change mid-turn. */
  workEnv?: () => Record<string, string>,
): StringToolHandlers {
  /** Whose working memory a read_working_memory/update_working_memory call names (absent: the caller's own). */
  const notesAgentQuery = (agent: unknown) => typeof agent === 'string' && agent.trim() ? `?agent=${encodeURIComponent(agent.trim())}` : '';
  const platformRequest = (method: string, requestPath: string, body?: unknown) => {
    if (!ctx.platformRequest) throw new Error(`${BRAND} gateway is unavailable to this agent`);
    return ctx.platformRequest(method, requestPath, body);
  };
  /** The gateway for files an agent attaches (src/agent/attach-files.ts). */
  const gateway: AttachTransport = { request: platformRequest,
    ...(ctx.platformUpload ? { upload: (...upload: Parameters<NonNullable<AttachTransport['upload']>>) => ctx.platformUpload!(...upload) } : {}),
    ...(ctx.platformDownload ? { download: (where: string) => ctx.platformDownload!(where) } : {}) };
  const projectOfTaskRecord = async (ref: string) => String((await platformRequest('GET', `/api/tasks/${encodeURIComponent(ref)}/address`) as { projectId?: string })?.projectId ?? '');
  const ownProject = () => projectOfTaskRecord(ctx.taskId ?? world.handle.id);
  /** Where files sent to a task are uploaded: its project, or, for one this agent may message but not read (it wrote to
   * this task: `answer-task`), this task's, from which what travels with the message crosses (src/platform/prompt-files.ts). */
  const attachTarget = async (ref: string): Promise<{ projectId: string; readable: boolean }> => {
    const projectId = await projectOfTaskRecord(ref).catch(() => '');
    return projectId ? { projectId, readable: true } : { projectId: await ownProject(), readable: false };
  };
  /** `pause`'s needs-input fields: who to ask, what, and how loudly. Routes are
   * checked against the ones escalate_to_human offers, so a typo cannot park the
   * task on an ask nobody receives. Authorizers answer through escalate_to_human. */
  const pauseInput = async (args: any): Promise<AgentWait['needsInput']> => {
    const asked = args?.message !== undefined || args?.audience !== undefined || args?.urgency !== undefined || args?.headline !== undefined
      || args?.attachments !== undefined || args?.expires_in_minutes !== undefined;
    if (args?.needs_input !== true) {
      if (asked) throw new Error('message, audience, urgency, headline, expires_in_minutes and attachments apply only with needs_input: true');
      return undefined;
    }
    const message = args?.message === undefined ? undefined : String(args.message).trim();
    if (message !== undefined && !message) throw new Error('message must not be empty');
    if (message && [...message].length > 4_000) throw new Error('message must be at most 4000 characters');
    // A form nobody would be shown is refused here, saying why (wiki features/message-forms).
    if (message) assertMessageForms(message);
    let audience: string[] | undefined;
    if (args?.audience !== undefined) {
      audience = [...new Set((Array.isArray(args.audience) ? args.audience : [args.audience])
        .map((selector: unknown) => String(selector).trim()).filter(Boolean))] as string[];
      if (!audience.length) throw new Error('audience must name at least one person or team');
      if (audience.length > 32) throw new Error('at most 32 audience selectors may be used');
      const avatars = audience.filter(isAuthorizerSelector);
      if (avatars.length) throw new Error(`${avatars.join(', ')}: ask an Authorizer with escalate_to_human`);
      if (ctx.platformRequest) {
        const targets = await platformRequest('GET', '/api/agent/escalation-targets') as {
          users?: Array<{ selector: string }>; teams?: Array<{ selector: string }>; special?: Array<{ selector: string }>;
        };
        const known = new Set([...targets.users ?? [], ...targets.teams ?? [], ...targets.special ?? []].map((t) => t.selector));
        const unknown = audience.filter((selector) => !known.has(selector));
        if (unknown.length) throw new Error(`no such route: ${unknown.join(', ')}. Valid routes: ${[...known].join(', ') || 'none'}`);
      }
    }
    let urgency = URGENCY_LEVELS.includes(args?.urgency) ? args.urgency as Urgency : undefined;
    const headline = typeof args?.headline === 'string' && args.headline.trim() ? args.headline.trim().slice(0, 120) : undefined;
    // A time-limited ask (a one-time code, a phone prompt; wiki features/time-limited-asks) only a person can
    // answer, within minutes: it goes to this task's person now, ringing critical, never through an agent
    // (#1519: a sub-task's code went to its parent agent, which passed it on at normal and it lapsed).
    if (args?.expires_in_minutes !== undefined && !askMinutes(args.expires_in_minutes)) throw new Error('expires_in_minutes must be a number of minutes, 1 to 60');
    const minutes = askTimeLimit(message, args?.expires_in_minutes);
    const floor = loudnessFloor({ ask: 'other', timeLimited: !!minutes });
    if (floor) {
      urgency = withFloor(urgency ?? 'normal', floor);
      // Its person ("@creator", following the chain of tasks that created it), when it has one.
      if (!audience) {
        const targets = ctx.platformRequest
          ? await platformRequest('GET', '/api/agent/escalation-targets').catch(() => undefined) as { special?: Array<{ selector: string }> } | undefined
          : undefined;
        if (!ctx.platformRequest || targets?.special?.some((target) => target.selector === '@creator')) audience = ['@creator'];
      }
    }
    return { ...(message ? { message } : {}), ...(audience ? { audience } : {}), ...(urgency ? { urgency } : {}), ...(headline ? { headline } : {}),
      ...(minutes ? { expiresInMinutes: minutes } : {}) };
  };
  const handlers: StringToolHandlers = {
    async bash(args) {
      const cmd = String(args?.command ?? '');
      const env = workEnv?.();
      const r = await boundedExec(world, cmd, { maxBytes: 16_000, overflow: 'tail', timeoutMs: 120_000, ...(env ? { env } : {}) });
      ctx.emit(`$ ${cmd}`);
      const out = `exit ${r.code}\n${r.stdout}${r.stderr}`;
      return out;
    },
    async read_file(args) {
      try {
        // A longer file still fills the result, so a huge one never has to
        // reach this process whole (AD-1).
        return truncate((await readWorldFilePrefix(world, String(args?.path ?? ''), READ_FILE_MAX_BYTES)).toString('utf8'));
      } catch (e: any) {
        return `error: ${e?.message ?? e}`;
      }
    },
    async write_file(args) {
      await world.writeFile(String(args?.path ?? ''), String(args?.content ?? ''));
      ctx.emit(`wrote ${args?.path}`);
      return `wrote ${args?.path}`;
    },
    async create_review_info(args) {
      // Without a computer there is nothing to run and no file to open: links only.
      if (isComputerless(world?.handle?.kind) && Array.isArray(args?.actions) && args.actions.some((action: any) =>
        action?.kind !== 'open' || !/^https?:\/\//i.test(String(action?.target ?? ''))))
        return `review info rejected: ${NO_COMPUTER_MESSAGE} Attach only open actions with an https:// URL, or a caption.`;
      // The runtime re-checks the accumulated total; either rejection goes back
      // to the agent as a correctable tool result, never a lost attachment.
      let warnings: string[] = [];
      try {
        const call = validateReviewInfoCall({
          caption: args?.caption,
          actions: args?.actions,
          remove: args?.remove,
          summary: args?.summary,
          links: args?.links,
          diff: args?.diff,
          html: args?.html,
        });
        await ctx.createReviewInfo(call);
        warnings = serverActionWarnings(call.actions);
      } catch (error) {
        if (error instanceof ReviewInfoRejected || (error as Error)?.name === 'ReviewInfoRejected')
          return `review info rejected: ${(error as Error).message}`;
        throw error;
      }
      return ['review info recorded', ...warnings.map((warning) => `Warning: ${warning}`)].join('\n');
    },
    async create_sub_task(args) {
      const draft = args?.draft === true;
      // Its files go to this task's project, where it runs.
      const attached = args?.files?.length ? await attachWorldFiles(world, gateway, await ownProject(), args.files) : undefined;
      const created = await ctx.createSubTask({ title: String(args?.title ?? 'sub-task'), prompt: String(args?.prompt ?? ''),
        ...(args?.params !== undefined ? { params: args.params } : {}), ...(draft ? { draft } : {}), ...attachedRefs(attached) });
      const id = created?.id;
      const data = created?.dataChoices?.length ? `\nData it gets:\n${created.dataChoices.map((line) => `- ${line}`).join('\n')}` : '';
      return (draft
        ? `draft sub-task ${id} saved, not started: start it with queue_task("${id}") (you are its confirmer)`
        : 'sub-task queued: it starts when this turn ends (branches off your work; you are its confirmer)') + data + attachedText(attached);
    },
    async queue_task(args) {
      const id = String(args?.task_id ?? '');
      return queuedTaskReply(await platformRequest('POST', `/api/tasks/${encodeURIComponent(id)}/queue`, {}) as Parameters<typeof queuedTaskReply>[0], id);
    },
    async respond_to_sub_task(args) {
      const action = String(args?.action ?? '');
      if (!(SUB_TASK_ACTIONS as readonly string[]).includes(action))
        return `invalid action — use ${SUB_TASK_ACTIONS.join(' | ')}`;
      const self = ctx.taskId ?? world.handle.id;
      const named = args?.child_task_id ? String(args.child_task_id) : undefined;
      const child = named && ctx.platformRequest
        ? await Promise.resolve(ctx.platformRequest('GET', `/api/tasks/${encodeURIComponent(named)}`))
          .catch(() => undefined) as (Parameters<typeof applicableSubTaskActions>[0] & { parentTaskId?: string; taskId?: string }) | undefined
        : undefined;
      // This task's Reviewer answering for it (a fork of the agent that created
      // it remembers this tool): the same decision as confirm_decision.
      if (ctx.role === 'confirm' && (!named || named === self || child?.taskId === self)) {
        const verdict = ({ confirm: 'confirm', comment: 'revise', cancel: 'reject' } as const)[action as 'confirm' | 'comment' | 'cancel'];
        if (!verdict) return 'You are this task\'s reviewer: decide with confirm_decision ("confirm" to finish it, "revise" with what to change, or "reject" to cancel it).';
        await ctx.confirmDecision({ action: verdict, ...(args?.text ? { text: String(args.text) } : {}) });
        return `You are this task's reviewer, so this is your decision on its Review: confirm_decision ${verdict}.`;
      }
      // An answer its wait cannot act on would leave it, and this task, waiting.
      if (named && ctx.platformRequest) {
        // Only this task's own children, and tasks waiting for it to review them, receive it
        // (ownSubTaskResponses drops the rest after the turn): say so now.
        if (child?.stage && child.parentTaskId !== self && !reviewedBy(child, self))
          // Also a task whose Review it held but a person (or its fork) decided first.
          return `${named} is not waiting for this task's review now${child.stage === 'review' ? '' : ` (${['done', 'cancelled', 'failed'].includes(child.status ?? '') ? `it is ${child.status}` : `it has moved on to ${child.stage === 'do' ? 'Do' : child.stage === 'merge' || child.stage === 'pr' ? 'Landing' : child.stage}`})`} and is not one of this task's sub-tasks, so nothing was sent. To tell another task something, use message_agent.`;
        const applicable = child?.stage ? applicableSubTaskActions(child) : undefined;
        if (applicable && !applicable.includes(action as SubTaskAction))
          return `"${action}" does not apply now: that sub-task is at ${child!.stage === 'escalated' || child!.status === 'blocked' ? 'a failed step' : child!.stage === 'review' ? 'Review' : 'the end of a turn'}. Answer with ${applicable.join(' | ')}.`;
      }
      await ctx.respondToSubTask({
        childTaskId: args?.child_task_id ? String(args.child_task_id) : undefined,
        action: action as SubTaskAction,
        text: args?.text ? String(args.text) : undefined,
      });
      return `${action} queued for sub-task${args?.child_task_id ? ` ${args.child_task_id}` : 's'}: delivered when this turn ends`;
    },
    async raise_to_parent(args) {
      const type = String(args?.type ?? '');
      if (!['needs_info', 'needs_permission', 'needs_confirmation', 'blocked'].includes(type))
        return 'invalid type — use needs_info | needs_permission | needs_confirmation | blocked';
      await ctx.raiseToParent({ type: type as 'needs_info' | 'needs_permission' | 'needs_confirmation' | 'blocked', detail: args?.detail ? String(args.detail) : undefined });
      return `raised to parent: ${type}. ${REPLY_ONCE}`;
    },
    async wait_for_subtasks() {
      await ctx.waitForSubtasks();
      return `waiting for sub-tasks to finish (or raise). ${REPLY_ONCE}`;
    },
    async start_job(args) {
      const command = String(args?.command ?? '').trim();
      if (!command) return 'error: command is required';
      try {
        const env = workEnv?.();
        const job = await startJob(world, { command, ...(args?.cwd ? { cwd: String(args.cwd) } : {}),
          ...(args?.name ? { name: String(args.name) } : {}), ...(env ? { env } : {}), ...(ctx.agent ? { owner: ctx.agent } : {}) });
        await ctx.jobStarted(job.id);
        ctx.emit(`$ ${command} (job ${job.id})`);
        return `Started job ${job.id}${job.name ? ` (${job.name})` : ''}. Log: ${job.log}\nIt keeps running after this turn. Call pause with jobs ["${job.id}"] to be resumed when it finishes.`;
      } catch (e: any) {
        return `error: ${e?.message ?? e}`;
      }
    },
    async stop_job(args) {
      const ids = Array.isArray(args?.jobs) ? [...new Set(args.jobs.map((id: unknown) => String(id)))] as string[] : [];
      if (!ids.length) return 'error: jobs is required';
      try {
        const before = await jobStatuses(world, ids);
        const missing = before.filter((job) => job.state === 'missing').map((job) => job.id);
        if (missing.length) return `error: no such job: ${missing.join(', ')}`;
        const running = before.filter((job) => job.state === 'running').map((job) => job.id);
        // An exited job may still have left processes running (`server &`).
        const stops = new Map((await stopJobs(world, ids)).map((stop) => [stop.id, stop]));
        const after = new Map((await jobStatuses(world, running)).map((job) => [job.id, job.state]));
        return before.map(({ id, state }) => {
          const { processes = 0, survivors = [] } = stops.get(id) ?? {};
          if (survivors.length) return `${id}: ${survivors.length === 1 ? 'process' : 'processes'} ${survivors.join(', ')} survived SIGKILL.`;
          if (running.includes(id)) return after.get(id) === 'running' ? `${id} is still running.` : `Stopped ${id}.`;
          return processes
            ? `${id} had already ${state === 'exited' ? 'exited' : 'stopped'}; ended the ${processes} ${processes === 1 ? 'process' : 'processes'} it left running.`
            : `${id} had already stopped.`;
        }).join('\n');
      } catch (e: any) {
        return `error: ${e?.message ?? e}`;
      }
    },
    async pause(args) {
      const requested = Array.isArray(args?.jobs) ? [...new Set(args.jobs.map((id: unknown) => String(id)))] as string[] : [];
      // An ask may wait until it is answered; everything else has a deadline.
      const untimed = (args?.minutes === undefined || args?.minutes === null) && args?.needs_input === true && !requested.length;
      const minutes = untimed ? undefined : Number(args?.minutes);
      if (minutes !== undefined && (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_WAIT_MINUTES))
        return `error: minutes must be between 1 and ${MAX_WAIT_MINUTES}${args?.needs_input === true ? ' (an ask without jobs may omit it, to wait until answered)' : ''}`;
      let jobs: string[] = [];
      let jobNames: string[] = [];
      let unlisted: string[] = [];
      // Without a computer there are no jobs: a pause is a timer (or an ask).
      if (isComputerless(world?.handle?.kind) && requested.length) return `error: ${NO_COMPUTER_MESSAGE}`;
      if (!isComputerless(world?.handle?.kind)) try {
        if (requested.length) {
          const statuses = await jobStatuses(world, requested, { tailLines: 20 });
          const missing = statuses.filter((job) => job.state === 'missing').map((job) => job.id);
          if (missing.length) return `error: no such job: ${missing.join(', ')}`;
          const running = statuses.filter((job) => job.state === 'running');
          jobs = running.map((job) => job.id);
          jobNames = running.flatMap((job) => job.name ? [job.name] : []);
          // Nothing left to wait for: hand the results back now, no turn needed.
          if (!jobs.length) return `Every job has already finished — nothing to wait for.\n\n${describeJobs(statuses)}`;
        }
        // Its own jobs only: another agent of the task waits on its own, and
        // that wait keeps the world running. Jobs from before owners were
        // recorded were all the main agent's.
        const mine = (owner?: string) => !ctx.agent || (owner ? owner === ctx.agent : ctx.role === 'do');
        unlisted = (await jobStatuses(world, await listJobs(world)))
          .filter((job) => job.state === 'running' && !jobs.includes(job.id) && mine(job.owner)).map((job) => job.id);
      } catch (e: any) {
        return `error: ${e?.message ?? e}`;
      }
      if (unlisted.length)
        return `error: ${unlisted.join(', ')} ${unlisted.length > 1 ? 'are' : 'is'} still running. Pass ${unlisted.length > 1 ? 'them' : 'it'} in jobs: a pause without ${unlisted.length > 1 ? 'them' : 'it'} lets the world be suspended, which freezes ${unlisted.length > 1 ? 'them' : 'it'}. You are still resumed after minutes at the latest.`;
      let needsInput: AgentWait['needsInput'];
      try { needsInput = await pauseInput(args); }
      catch (e: any) { return `error: ${e?.message ?? e}`; }
      // Its evidence, saved now from this world (or carried from the question it replaces), goes on the question.
      const tab = args?.tab !== undefined && args?.tab !== null && args?.tab !== '' ? Number(args.tab) : undefined;
      if (!needsInput && tab !== undefined) return 'error: tab applies only with needs_input: true';
      if (needsInput && ((args?.attachments !== undefined && args?.attachments !== null) || (args?.replaces !== undefined && args?.replaces !== null) || tab !== undefined)) {
        try {
          const evidence = await platformRequest('POST', '/api/agent/ask-attachments', {
            ...(args?.attachments !== undefined && args?.attachments !== null ? { attachments: args.attachments } : {}),
            ...(tab !== undefined ? { tab } : {}),
            ...(args?.replaces ? { replaces: String(args.replaces) } : {}) }) as { attachments?: AskAttachment[] } | undefined;
          if (evidence?.attachments?.length) needsInput = { ...needsInput, attachments: evidence.attachments };
        } catch (e: any) { return `error: ${e?.message ?? e}`; }
      }
      // Its links to the task's tabs, resolved (wiki features/browser-extension § Tab links): told now, it can still fix them.
      let tabNote = '';
      if (needsInput?.message?.includes('#tab-')) {
        const resolved = await platformRequest('POST', '/api/agent/tab-links', { text: needsInput.message })
          .catch(() => undefined) as { text?: string; notes?: string[] } | undefined;
        if (typeof resolved?.text === 'string') needsInput = { ...needsInput, message: resolved.text };
        if (resolved?.notes?.length) tabNote = ` ${resolved.notes.join(' ')}`;
      }
      // The question it replaces is closed first: a wrong id stops the pause, saying which are open.
      if (args?.replaces !== undefined && args?.replaces !== null) {
        if (!needsInput) return 'error: replaces applies only with needs_input: true';
        try {
          await platformRequest('POST', `/api/agent/asks/${encodeURIComponent(String(args.replaces))}/withdraw`, { replaced: true });
        } catch (e: any) { return `error: ${e?.message ?? e}`; }
      }
      let withdrawn = '';
      try {
        const ending = await ctx.requestWait({ ...(minutes === undefined ? {} : { minutes: Math.round(minutes) }), ...(jobs.length ? { jobs } : {}),
          ...(jobNames.length ? { jobNames } : {}), ...(needsInput ? { needsInput } : {}) });
        // Said plainly: an open_pr this pause replaced opens no pull request.
        if (ending && ending.replacedOpenPr) withdrawn = `${OPEN_PR_WITHDRAWN} `;
      }
      catch (e: any) { return `error: ${e?.message ?? e}`; }
      if (needsInput) {
        const who = needsInput.expiresInMinutes && needsInput.audience?.length === 1 && needsInput.audience[0] === '@creator'
          ? `this task's person now, ringing critical (time-limited: ${needsInput.expiresInMinutes} min)`
          : needsInput.audience?.join(', ')
          ?? 'whoever answers this task\'s questions (for a sub-task, its parent task, not a person: to ask a person, name them in audience)';
        const question = needsInput.message ? '' : ': your reply is the question';
        return withdrawn + (minutes === undefined
          ? `Asking ${who}. End your turn now${question}; you will be resumed with their answer. ${REPLY_ONCE}${tabNote}`
          : `Asking ${who}. End your turn now${question}; you will be resumed with their answer, ${jobs.length ? `when ${jobs.join(', ')} ${jobs.length > 1 ? 'finish' : 'finishes'}, ` : ''}or after ${Math.round(minutes!)} min to carry on without it. ${REPLY_ONCE}${tabNote}`);
      }
      // pramana#22: an agent paused, then ended its turn with two questions that showed nobody Needs input.
      // krmax#752 left the reply to reach nobody; pramana#231: it reaches the people it answers, as news.
      // #1134: told here to answer "in your final response", agents restated the reply they had written just before.
      const reply = `${REPLY_ONCE} It answers anything you were just asked and reaches the people it answers, as news: if it asks something, call pause again with needs_input: true (a question in prose alone is never answered); if someone else must act on it, notify them.`;
      return withdrawn + (jobs.length
        ? `Waiting for ${jobNames.length === jobs.length ? jobNames.join(', ') : jobs.join(', ')} (at most ${Math.round(minutes!)} min). End your turn now; you will be resumed when ${jobs.length > 1 ? 'they finish' : 'it finishes'}, a message arrives, or the time is up. ${reply}`
        : `Pausing for ${Math.round(minutes!)} min. End your turn now; you will be resumed then, or sooner if a message arrives. ${reply}`);
    },
    async create_branch(args) {
      try {
        const added = await ctx.addCheckout({
          name: String(args?.name ?? ''),
          from: args?.from ? String(args.from) : undefined,
          base: args?.base ? String(args.base) : undefined,
          target: args?.target ? String(args.target) : undefined,
        });
        ctx.emit(`branch ${added.branch} checked out at ${added.root}`);
        return `branch "${added.branch}" is checked out at ${added.root} — work in that directory for the change`
          + ` belonging to this pull request, and commit it there. Once it is committed, open_pr with branch "${added.name}"`
          + ' opens its pull request while you keep working; otherwise it opens when you finish.';
      } catch (e: any) {
        // A refusal here is informational, not a turn failure: the agent can
        // simply carry on in the branch it already has.
        return `could not create the branch: ${e?.message ?? e}`;
      }
    },
    async save_skill(args) {
      const skill = { name: String(args?.name ?? 'skill'), content: String(args?.content ?? '') };
      // The gateway saves it for the organization or the task's project,
      // depending on the task's authority; the turn result only records it.
      const saved = await platformRequest('POST', '/api/skills', skill) as { scope?: string } | undefined;
      await ctx.saveSkill(skill);
      return saved?.scope === 'organization' ? 'skill saved for your whole organization'
        : saved?.scope === 'project' ? 'skill saved to your task\'s project' : 'skill saved';
    },
    async read_memory(args) {
      const scope = args?.scope === 'organization' ? 'organizations' : 'projects';
      const id = encodeURIComponent(String(args?.id ?? ''));
      return wikiToolAnswer(await platformRequest('GET', `/api/${scope}/${id}/wiki?path=${encodeURIComponent(String(args?.path ?? ''))}${wikiVersionQuery(args)}`));
    },
    async search_memory(args) {
      const scope = args?.scope === 'organization' ? 'organizations' : 'projects';
      const id = encodeURIComponent(String(args?.id ?? ''));
      return wikiToolAnswer(await platformRequest('GET', `/api/${scope}/${id}/wiki/search?q=${encodeURIComponent(String(args?.query ?? ''))}${wikiVersionQuery(args)}`));
    },
    async list_payments() { return JSON.stringify(await platformRequest('GET', '/api/cards')); },
    async report_payment_failed(args) {
      return JSON.stringify(await platformRequest('POST', `/api/payments/requests/${encodeURIComponent(String(args?.request_id ?? ''))}/failed`,
        { reason: args?.reason ? String(args.reason) : '' }));
    },
    async read_task_file(args) {
      return taskFileToolAnswer('read', await platformRequest('GET', taskFilesRoute(args?.task, `/read${taskFilesQuery(args, ['path', 'attempt', 'offset', 'limit'])}`)));
    },
    async read_project_files(args) {
      return JSON.stringify(await platformRequest('GET', readProjectFilesRoute(args ?? {})));
    },
    async list_task_files(args) {
      return taskFileToolAnswer('list', await platformRequest('GET', taskFilesRoute(args?.task, taskFilesQuery(args, ['path', 'attempt']))));
    },
    async search_task_files(args) {
      return taskFileToolAnswer('search', await platformRequest('GET', taskFilesRoute(args?.task,
        `/search${taskFilesQuery({ q: args?.query, path: args?.path, attempt: args?.attempt }, ['q', 'path', 'attempt'])}`)));
    },
    async search_history(args) {
      return historyToolAnswer('search', await platformRequest('GET', historyRoute(args?.task, '/search',
        { q: args?.query, kind: args?.kind, limit: args?.limit })));
    },
    async read_history(args) {
      return historyToolAnswer('read', await platformRequest('GET', historyRoute(args?.task, '',
        { around: args?.around, before: args?.before, after: args?.after, from: args?.from, to: args?.to, last: args?.last,
          ref: args?.ref, offset: args?.offset, kind: args?.kind })));
    },
    async request_spend(args) {
      const r = await ctx.requestSpend({
        amount: Number(args?.amount ?? 0),
        cardName: args?.card_name ? String(args.card_name) : undefined,
        cardId: args?.card_id ? String(args.card_id) : undefined,
        merchant: args?.merchant ? String(args.merchant) : undefined,
        why: args?.why ? String(args.why) : undefined,
        ...(args?.expires_in_minutes !== undefined ? { expiresInMinutes: Number(args.expires_in_minutes) } : {}),
      });
      return JSON.stringify(r);
    },
    async fill_payment_card(args) {
      const uids = { number: args?.number_uid, cvc: args?.cvc_uid, expiry: args?.expiry_uid, expMonth: args?.exp_month_uid, expYear: args?.exp_year_uid,
        line1: args?.line1_uid, city: args?.city_uid, postalCode: args?.postal_code_uid, country: args?.country_uid };
      const byUid = Object.values(uids).some((uid) => uid !== undefined && uid !== null && uid !== '');
      const bySelector = ['number_selector', 'cvc_selector', 'expiry_selector', 'exp_month_selector', 'exp_year_selector']
        .some((key) => args?.[key] !== undefined && args?.[key] !== null && args?.[key] !== '');
      if (byUid && bySelector) throw new Error('give selectors (your own browser) or uids (a person’s browser, from person_browser take_snapshot), not both');
      if (!byUid && isComputerless(world?.handle?.kind))
        return JSON.stringify({ status: 'refused', code: 'bad_request', reason: `${NO_COMPUTER_MESSAGE} Give uids: a card field in the person’s browser (person_browser take_snapshot).` });
      // A person's browser: tavya types it there, server-side (wiki features/payments § Paying in a person's browser).
      if (byUid) {
        return JSON.stringify(await platformRequest('POST', `/api/payments/requests/${encodeURIComponent(String(args?.request_id ?? ''))}/fill`, {
          fields: Object.fromEntries(Object.entries(uids).filter(([, uid]) => uid !== undefined && uid !== null && uid !== '').map(([name, uid]) => [name, String(uid)])),
          ...(args?.exp_year_digits !== undefined ? { exp_year_digits: Number(args.exp_year_digits) } : {}),
          ...(args?.page_id !== undefined ? { page_id: args.page_id } : {}), ...(args?.person ? { person: args.person } : {}), ...(args?.browser ? { browser: args.browser } : {}) }));
      }
      if (!args?.number_selector || !args?.cvc_selector) throw new Error('give number_selector and cvc_selector (your own browser), or number_uid and cvc_uid (a person’s browser)');
      if (!ctx.fillPaymentCard) throw new Error('secure payment-card fill is unavailable');
      return JSON.stringify(await ctx.fillPaymentCard({
        requestId: String(args?.request_id ?? ''),
        selectors: {
          number: String(args?.number_selector ?? ''),
          cvc: String(args?.cvc_selector ?? ''),
          expiry: args?.expiry_selector ? String(args.expiry_selector) : undefined,
          expMonth: args?.exp_month_selector ? String(args.exp_month_selector) : undefined,
          expYear: args?.exp_year_selector ? String(args.exp_year_selector) : undefined,
          line1: args?.line1_selector ? String(args.line1_selector) : undefined,
          city: args?.city_selector ? String(args.city_selector) : undefined,
          postalCode: args?.postal_code_selector ? String(args.postal_code_selector) : undefined,
          country: args?.country_selector ? String(args.country_selector) : undefined,
        },
      }));
    },
    async list_connections() { return JSON.stringify(await platformRequest('GET', '/api/connections')); },
    async request_connection(args) { return JSON.stringify(await platformRequest('POST', '/api/connections/request', { mcp: args?.mcp, toolkit: args?.toolkit, reconnect: args?.reconnect, connection: args?.connection, why: args?.why })); },
    async search_connection_tools(args) { return JSON.stringify(await platformRequest('GET', `/api/connections/${encodeURIComponent(String(args?.connection_id ?? ''))}/tools?search=${encodeURIComponent(String(args?.search ?? ''))}`)); },
    async execute_connection_tool(args) { return JSON.stringify(await platformRequest('POST', `/api/connections/${encodeURIComponent(String(args?.connection_id ?? ''))}/execute`, { tool: args?.tool, arguments: args?.arguments })); },
    async read_connection_resource(args) {
      const read = await platformRequest('POST', `/api/connections/${encodeURIComponent(String(args?.connection_id ?? ''))}/resources/read`, { uri: args?.uri }) as {
        contents: Array<{ uri: string; mimeType?: string; bytes: number; text?: string; blob?: string }> };
      const target = String(args?.path ?? '').trim();
      const contents = [];
      for (const [index, item] of read.contents.entries()) {
        const { text, blob, ...about } = item;
        // Short text is read here; anything else is a file to open with the computer's tools.
        if (blob === undefined && text !== undefined && text.length <= MAX_OUTPUT && !target) { contents.push({ ...about, text }); continue; }
        const where = target ? mediaPath(target, item.mimeType ?? '', index, read.contents.length)
          : `${RESOURCE_DIR}/${read.contents.length > 1 ? `${index + 1}-` : ''}${resourceFileName(item.uri, item.mimeType)}`;
        if (!world.writeFileBuffer) { contents.push({ ...about, ...(text !== undefined ? { text: truncate(text) } : { note: 'Not shown: this task has no computer to save it in.' }) }); continue; }
        await world.writeFileBuffer(where, blob !== undefined ? Buffer.from(blob, 'base64') : Buffer.from(text ?? '', 'utf8'));
        contents.push({ ...about, saved: where, ...(text !== undefined && text.length > MAX_OUTPUT ? { text: `${text.slice(0, 2_000)}\n…(the rest is in ${where})` } : {}) });
      }
      if (contents.some((item) => 'saved' in item)) ctx.emit(`saved ${contents.flatMap((item) => 'saved' in item ? [item.saved] : []).join(', ')}`);
      return JSON.stringify({ contents });
    },
    async list_credentials(args) {
      const query = String(args?.query ?? '').trim();
      return JSON.stringify(await platformRequest('GET', `/api/vault/available${query ? `?query=${encodeURIComponent(query)}` : ''}`));
    },
    async request_credential(args) {
      const r: any = await platformRequest('POST', '/api/vault/requests', {
        itemId: args?.item_id, domain: args?.domain, mode: args?.mode, kind: args?.kind, why: args?.why ? String(args.why) : undefined,
        ...(args?.item ? { item: args.item } : {}),
        ...(args?.urgency ? { urgency: String(args.urgency) } : {}),
      });
      // Mirror request_spend: a parked request surfaces at the Review gate.
      if (r?.status === 'needs_approval' || r?.status === 'not_in_vault') {
        await ctx.createReviewInfo({ summary: `Credential access requested: ${args?.item_id ?? args?.domain ?? ''} (${r.status === 'not_in_vault' ? 'not in the vault — fill it in on its card' : 'approval needed'}). ${args?.why ?? ''}`.slice(0, MAX_REVIEW_TEXT_LENGTH) });
      }
      return JSON.stringify(r);
    },
    async fill_credential(args) {
      const onScreen = args?.screen === 'person';
      if (!onScreen && (args?.uid === undefined || args?.uid === null || args?.uid === '') && isComputerless(world?.handle?.kind))
        return JSON.stringify({ status: 'refused', code: 'bad_request', reason: `${NO_COMPUTER_MESSAGE} Give a uid: a field in the person’s browser (person_browser take_snapshot).` });
      return JSON.stringify(await platformRequest('POST', '/api/vault/fill', {
        itemId: args?.item_id, domain: args?.domain, field: args?.field, ...(args?.positions !== undefined ? { positions: args.positions } : {}),
        ...(onScreen ? { screen: 'person', ...(args?.x !== undefined ? { x: args.x } : {}), ...(args?.y !== undefined ? { y: args.y } : {}),
          ...(args?.uid !== undefined ? { uid: args.uid } : {}), ...(args?.selector !== undefined ? { selector: args.selector } : {}) }
          : args?.uid !== undefined ? { uid: Array.isArray(args.uid) ? args.uid.map(String) : String(args.uid), page_id: args?.page_id, person: args?.person, browser: args?.browser }
          : { selector: Array.isArray(args?.selector) ? args.selector.map(String) : String(args?.selector ?? '') }),
      }));
    },
    async get_credential(args) {
      return JSON.stringify(await platformRequest('POST', '/api/vault/resolve', {
        itemId: args?.item_id, domain: args?.domain, field: args?.field,
      }));
    },
    async store_credential(args) {
      return JSON.stringify(await platformRequest('POST', '/api/vault/store', {
        id: args?.id, type: args?.type, label: args?.label, domains: args?.domains,
        username: args?.username, envVar: args?.env_var, secrets: args?.secrets,
      }));
    },
    async import_files(args) {
      const [method, requestPath, body] = importFilesRequest({ action: args?.action, projectId: String(args?.project_id ?? ''),
        ...(args?.connection ? { connection: String(args.connection) } : {}), ...(args?.folder ? { folder: String(args.folder) } : {}),
        ...(args?.to ? { to: String(args.to) } : {}), ...(args?.import ? { import: String(args.import) } : {}) });
      return JSON.stringify(await platformRequest(method, requestPath, body));
    },
    async verify_resource_revision(args) {
      const projectId = encodeURIComponent(String(args?.project_id ?? ''));
      const resourceId = encodeURIComponent(String(args?.resource_id ?? ''));
      const revisionId = encodeURIComponent(String(args?.revision_id ?? ''));
      const query = new URLSearchParams({ offset: String(args?.offset ?? 0), limit: String(args?.limit ?? 100) });
      return JSON.stringify(await platformRequest('GET',
        `/api/projects/${projectId}/resources/${resourceId}/revisions/${revisionId}/verify?${query}`));
    },
    async propose_project_resource(args) {
      const sources = Number(Boolean(args?.path)) + Number(Boolean(args?.vault_item_id));
      const targets = Number(Boolean(args?.target_path)) + Number(Boolean(args?.target_environment))
        + Number(Boolean(args?.target_service));
      if (sources !== 1) throw new Error('provide exactly one of path or vault_item_id');
      if (targets !== 1) throw new Error('provide exactly one target_path, target_environment, or target_service');
      const result = await platformRequest('POST', '/api/agent/resource-candidates', {
        source: args.path ? { kind: 'path', path: String(args.path) }
          : { kind: 'vault-item', itemId: String(args.vault_item_id), ...(args.field ? { field: String(args.field) } : {}) },
        name: String(args.name ?? ''), driver: args.driver, access: args.access, publish: args.publish,
        target: args.target_path ? { kind: 'path', path: String(args.target_path) }
          : args.target_service ? { kind: 'service', name: String(args.target_service) }
            : { kind: 'environment', name: String(args.target_environment) },
      });
      await ctx.createReviewInfo({ summary: `Project resource proposed: ${String(args.name ?? '')}. Included when its Review is finished, unless excluded.`.slice(0, MAX_REVIEW_TEXT_LENGTH) });
      return JSON.stringify(result);
    },
    async propose_environment_change(args) {
      const result = await platformRequest('POST', '/api/agent/environment-changes', {
        ...(args?.setup !== undefined ? { setup: args.setup } : {}), ...(args?.install !== undefined ? { install: args.install } : {}),
        ...(args?.boot !== undefined ? { boot: args.boot } : {}), ...(args?.why ? { why: String(args.why) } : {}),
        ...(args?.now === true ? { now: true } : {}) });
      return JSON.stringify(result);
    },
    async generate(args) {
      const org = encodeURIComponent(String(args?.organization_id ?? ''));
      const target = String(args?.path ?? '').trim();
      const kind = args?.job_id ? 'video' : String(args?.kind ?? '');
      const otherProvider = !!args?.provider && args.provider !== 'openrouter';
      if (!target && (kind !== 'text' || otherProvider)) throw new Error('path is required: where to save it in this world');
      type Result = { status: string; jobId?: string; model?: string; quoteUsd?: number; costUsd?: number; funding?: string; error?: string; output?: unknown;
        text?: string; outputs?: number; files?: Array<{ mediaType: string; base64: string }> };
      // A job's files are never asked for as JSON: they stream from …/content into the world (#1396).
      const job = (id: string) => `/api/organizations/${org}/generations/${encodeURIComponent(id)}`;
      let result: Result;
      if (args?.job_id) {
        result = await platformRequest('GET', job(String(args.job_id))) as Result;
      } else {
        let encoded = 0;
        const references = await Promise.all(((Array.isArray(args?.references) ? args.references : []) as Array<{ path?: string; url?: string; role?: string }>).map(async (ref) => {
          const role = ref?.role ? { role: String(ref.role) } : {};
          if (!ref?.path) return { url: String(ref?.url ?? ''), ...role };
          const bytes = await world.readFileBuffer(String(ref.path));
          if (bytes.length > GENERATION_REFERENCE_MAX_BYTES) throw new Error(`${ref.path} is larger than ${GENERATION_REFERENCE_MAX_BYTES / 1e6} MB`);
          const url = `data:${mediaTypeOf(String(ref.path))};base64,${bytes.toString('base64')}`;
          encoded += url.length;
          return { url, ...role };
        }));
        if (encoded > GENERATION_REQUEST_MAX_BYTES - 1024 * 1024)
          throw new Error(`the reference images come to more than ${GENERATION_REQUEST_MAX_BYTES / 1024 / 1024 - 1} MiB as base64: send fewer or smaller ones (a JPEG, or scaled down), or https URLs to them`);
        result = await platformRequest('POST', `/api/organizations/${org}/generations`, {
          kind: args?.kind, provider: args?.provider, input: args?.input, prompt: args?.prompt, model: args?.model, maxCostUsd: args?.max_cost_usd, system: args?.system,
          maxTokens: args?.max_tokens, effort: args?.effort, aspectRatio: args?.aspect_ratio, resolution: args?.resolution,
          count: args?.count, duration: args?.duration, audio: args?.audio, voice: args?.voice, instructions: args?.instructions,
          ...(references.length ? { references } : {}),
        }) as Result;
      }
      // A video renders for a minute or several: wait for it, up to the limit.
      const deadline = Date.now() + Math.min(30, Math.max(0, Number(args?.wait_minutes ?? 10) || 0)) * 60_000;
      while (result.jobId && (result.status === 'pending' || result.status === 'in_progress') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, mediaPollMs()));
        result = await platformRequest('GET', job(result.jobId)) as Result;
      }
      const summary = { status: result.status, model: result.model,
        ...(result.quoteUsd !== undefined ? { quoteUsd: result.quoteUsd } : {}), ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
        ...(result.funding ? { paidFrom: result.funding === 'own' ? 'your OpenRouter key' : 'credit' } : {}),
        ...(result.error ? { error: result.error } : {}) };
      if (result.status === 'completed' && result.text !== undefined) {
        if (target) { await world.writeFile(target, result.text); ctx.emit(`generated ${target}`); }
        return JSON.stringify({ ...summary, ...(target ? { saved: [target] } : {}), text: result.text });
      }
      const jobOutputs = result.files ? 0 : result.jobId ? Math.max(0, Math.floor(Number(result.outputs ?? 1)) || 0) : 0;
      if (result.status === 'completed' && (result.files?.length || jobOutputs)) {
        const saved: string[] = [];
        if (result.files?.length) {
          // Images and speech come back in the answer itself.
          for (const [index, file] of result.files.entries()) {
            const where = mediaPath(target, file.mediaType, index, result.files.length);
            if (world.writeFileBuffer) await world.writeFileBuffer(where, Buffer.from(file.base64, 'base64'));
            else throw new Error('this world cannot store binary files');
            saved.push(where);
          }
        } else {
          // A job's files (a video, another provider's output) stream from the gateway straight into the world.
          if (!ctx.platformDownload) throw new Error(`${BRAND} gateway is unavailable to this agent`);
          for (let index = 0; index < jobOutputs; index++) {
            const file = await ctx.platformDownload(`${job(result.jobId!)}/content?index=${index}`);
            const where = mediaPath(target, file.mediaType, index, jobOutputs);
            await writeWorldStream(world, where, file.body, { expectedBytes: file.bytes })
              .catch((error: unknown) => { throw new Error(`${where} was not saved (${error instanceof Error ? error.message : String(error)}): call generate again with job_id ${result.jobId} and path to collect it`); });
            saved.push(where);
          }
        }
        ctx.emit(`generated ${saved.join(', ')}`);
        // Another provider's output says what each file is (clip ids, titles, durations…).
        const output = result.output === undefined ? undefined : JSON.stringify(result.output);
        return JSON.stringify({ ...summary, saved, ...(output ? { output: output.length > 4000 ? `${output.slice(0, 4000)}…` : result.output } : {}) });
      }
      if (result.status === 'pending' || result.status === 'in_progress')
        return JSON.stringify({ ...summary, job_id: result.jobId, next: 'Still rendering: call generate again with this job_id and path to collect it.' });
      return JSON.stringify({ ...summary, ...(result.jobId ? { job_id: result.jobId } : {}), error: result.error ?? 'nothing was generated' });
    },
    async check_agent_mail(args) {
      const q = new URLSearchParams();
      if (args?.match) q.set('match', String(args.match));
      if (args?.since) q.set('since', String(args.since));
      const org = encodeURIComponent(String(args?.organization_id ?? ''));
      return JSON.stringify(await platformRequest('GET', `/api/organizations/${org}/agent-mail${q.toString() ? `?${q}` : ''}`));
    },
    async enroll_passkey(args) {
      return JSON.stringify(await platformRequest('POST', '/api/vault/passkey/enroll', { domain: args?.domain }));
    },
    async save_passkey(args) {
      return JSON.stringify(await platformRequest('POST', '/api/vault/passkey/save', {
        authenticatorId: String(args?.authenticator_id ?? ''), label: args?.label, domains: args?.domains, username: args?.username,
      }));
    },
    async use_passkey(args) {
      return JSON.stringify(await platformRequest('POST', '/api/vault/passkey/login', { itemId: args?.item_id, domain: args?.domain }));
    },
    async save_session(args) {
      return JSON.stringify(await platformRequest('POST', '/api/vault/session/save', {
        domain: args?.domain, itemId: args?.item_id, label: args?.label, username: args?.username, exclusive: args?.exclusive,
      }));
    },
    async use_session(args) {
      return JSON.stringify(await platformRequest('POST', '/api/vault/session/use', { itemId: args?.item_id, domain: args?.domain, why: args?.why }));
    },
    // A person's own browser (wiki features/browser-extension): files cross between it and this world.
    async person_browser(args) {
      const { file_path: filePath, file_paths: filePaths, ...rest } = (args ?? {}) as Record<string, unknown>;
      const action = String(rest.action ?? '');
      const computerless = isComputerless(world?.handle?.kind);
      if (action === 'upload_file') {
        if (computerless) return JSON.stringify({ status: 'refused', code: 'bad_request', reason: `${NO_COMPUTER_MESSAGE} There is no file to upload.` });
        const paths = uploadPaths({ file_path: filePath, file_paths: filePaths });
        if (!world.readFileStream || !world.fileSize) {
          // A world that cannot read a file in parts: up to 10 MB, with the command.
          const read = await uploadFiles(paths, (path) => world.readFileBuffer(agentFilePath(world, path)));
          if ('refused' in read) return JSON.stringify({ status: 'refused', code: 'bad_request', reason: read.refused });
          rest.files = read.files;
        } else {
          // Larger files are staged in tavya and streamed to the person's computer first (wiki features/browser-capabilities § Large files).
          const prepared = await prepareUpload(paths, {
            size: (path) => world.fileSize!(agentFilePath(world, path)),
            read: async (path, start, end) => {
              if (end <= start) return Buffer.alloc(0);
              const parts: Buffer[] = [];
              for await (const part of world.readFileStream!(agentFilePath(world, path), { start, end: end - 1 })) parts.push(Buffer.from(part));
              return Buffer.concat(parts);
            },
            request: (method, path, body) => platformRequest(method, path, body),
            put: async (target, bytes) => {
              if ('url' in target) {
                const response = await fetch(target.url, { method: 'PUT', headers: target.headers ?? {}, body: new Uint8Array(bytes), signal: AbortSignal.timeout(10 * 60_000) });
                if (!response.ok) throw new Error(`the store refused a chunk (HTTP ${response.status}): ${(await response.text().catch(() => '')).slice(0, 200)}`);
                return;
              }
              if (!ctx.platformUpload) throw new Error(`${BRAND} gateway is unavailable to this agent`);
              await ctx.platformUpload(target.path, (async function* () { yield new Uint8Array(bytes); })(), bytes.length);
            },
          }, { browser: rest.browser, person: rest.person, page_id: rest.page_id });
          if ('answer' in prepared) return JSON.stringify(prepared.answer);
          if ('files' in prepared) rest.files = prepared.files; else rest.uploads = prepared.uploads;
          if ('uploads' in prepared) ctx.emit(`staged ${paths.join(', ')} for the person’s computer`);
        }
      }
      let result = await platformRequest('POST', '/api/person-browser', rest) as Record<string, unknown>;
      // A file the page downloaded (the person lets agents download there): into this world.
      result = await keepDownloads(result, computerless || !world.writeFileBuffer ? undefined : async (path, bytes) => {
        await world.writeFileBuffer!(path, bytes);
        ctx.emit(`downloaded ${path}`);
        return path;
      });
      if (action === 'take_screenshot' && typeof result?.png === 'string') {
        const png = Buffer.from(result.png, 'base64');
        delete result.png;
        if (computerless || !world.writeFileBuffer) return JSON.stringify({ ...result, screenshot: 'not saved: this task has no computer to keep it in' });
        const named = String(filePath ?? '').trim();
        const where = named || `${PERSON_BROWSER_SHOTS}/page-${result.page_id ?? 0}-${Date.now()}.png`;
        await world.writeFileBuffer(named ? agentFilePath(world, named) : where, png);
        ctx.emit(`screenshot ${where}`);
        return JSON.stringify({ ...result, saved: where, next: 'Open the saved PNG with your file reader to see it.' });
      }
      return JSON.stringify(result);
    },
    async renew_model_login(args) {
      return JSON.stringify(await platformRequest('POST', '/api/model-logins/renew', { login: String(args?.login ?? '') }));
    },
    // ─── task list operations (mirroring the platform MCP server) ─────────
    async create_task(args) {
      const projectId = encodeURIComponent(String(args?.project_id ?? ''));
      // `priority`/`tags` are sent WITH the create rather than as follow-up
      // edits: those follow-ups needed `task:edit`, which the bundled Do role
      // does not hold, so a tagged create half-succeeded and then returned a
      // permission error for a task that already existed. An unknown priority
      // name is reported rather than silently dropped (`indexOf` → -1).
      let priority: number | undefined;
      if (args?.priority !== undefined) {
        const index = PRIORITY_NAMES.indexOf(String(args.priority) as any);
        if (index < 0) return `error: unknown priority "${String(args.priority)}" (expected one of ${PRIORITY_NAMES.join(', ')})`;
        if (index > 0) priority = index;
      }
      const tags = Array.isArray(args?.tags) && args.tags.length ? args.tags : undefined;
      const attached = args?.files?.length ? await attachWorldFiles(world, gateway, String(args?.project_id ?? ''), args.files) : undefined;
      const created: any = await platformRequest('POST', `/api/projects/${projectId}/tasks`, {
        title: args?.title, prompt: args?.prompt, workflow: args?.workflow,
        wikiContext: memoryContextOf(args), draft: args?.draft, params: args?.params,
        authorization: args?.authorization, credentialGrants: args?.credential_grants, credentialPolicies: args?.credential_policies, holdForAuthorization: true,
        authorizationAudience: args?.authorization_audience, authorizationReason: args?.authorization_reason,
        ...(priority !== undefined ? { priority } : {}), ...(tags ? { tags } : {}), ...attachedRefs(attached),
      });
      return JSON.stringify(attached ? { ...created, attached: attached.lines } : created);
    },
    async emit_event(args) {
      return JSON.stringify(await platformRequest('POST', `/api/projects/${encodeURIComponent(String(args?.project_id ?? ''))}/events`, {
        type: args?.type, key: args?.key, subject: args?.subject, payload: args?.payload,
      }));
    },
    async add_follow_up_trigger(args) {
      return JSON.stringify(await platformRequest('POST', `/api/tasks/${encodeURIComponent(String(args?.task_id ?? ''))}/follow-up-triggers`, args?.trigger));
    },
    async remove_follow_up_trigger(args) {
      await platformRequest('DELETE', `/api/tasks/${encodeURIComponent(String(args?.task_id ?? ''))}/follow-up-triggers/${encodeURIComponent(String(args?.trigger_id ?? ''))}`);
      return JSON.stringify({ removed: String(args?.trigger_id ?? '') });
    },
    async update_status(args) {
      return JSON.stringify(await updateTodos(platformRequest, String(args?.task_id ?? ''), args?.items, args?.now));
    },
    // Its name from before (a session that learnt it then).
    async update_todo(args) {
      return JSON.stringify(await updateTodos(platformRequest, String(args?.task_id ?? ''), args?.items, args?.now));
    },
    async read_working_memory(args) {
      const task = encodeURIComponent(String(args?.task ?? ctx.taskId ?? ''));
      const notes = await platformRequest('GET', `/api/tasks/${task}/agent-notes${notesAgentQuery(args?.agent)}`) as { path: string; content: string;
        revision: string; exists: boolean; longRunning: boolean; pages?: Array<{ agent: string; label: string; path: string }> };
      return JSON.stringify({ path: notes.path, revision: notes.revision, longRunning: notes.longRunning, content: notes.exists ? notes.content : '(none yet)',
        ...((notes.pages?.length ?? 0) > 1 ? { pages: notes.pages!.map((page) => ({ agent: page.agent, label: page.label, path: page.path })) } : {}) });
    },
    async update_working_memory(args) {
      const task = encodeURIComponent(String(args?.task ?? ctx.taskId ?? ''));
      return JSON.stringify(await platformRequest('PUT', `/api/tasks/${task}/agent-notes${notesAgentQuery(args?.agent)}`, {
        ...(Array.isArray(args?.edits) ? { edits: args.edits } : {}),
        ...(typeof args?.content === 'string' ? { content: args.content } : {}),
        ...(typeof args?.base_revision === 'string' ? { baseRevision: args.base_revision } : {}),
      }));
    },
    async long_running(args) {
      const task = encodeURIComponent(String(ctx.taskId ?? ''));
      if (!task) throw new Error('long_running switches your own task; this agent has none');
      const on = args?.enabled === true;
      let saved: unknown;
      const workingMemory = workingMemoryArg(args);
      if (typeof workingMemory === 'string' && workingMemory.trim()) {
        const current = await platformRequest('GET', `/api/tasks/${task}/agent-notes`) as { revision: string };
        saved = await platformRequest('PUT', `/api/tasks/${task}/agent-notes`, { content: workingMemory, baseRevision: current.revision });
      }
      // Switched on, the answer says how the mode works: this session's
      // instructions never did (wiki features/long-running).
      const switched = await platformRequest('PATCH', `/api/tasks/${task}/params`, { params: { longRunning: on } }) as { note?: string } | undefined;
      return JSON.stringify({ longRunning: on, ...(saved ? { workingMemory: saved } : {}),
        note: switched?.note ?? (on ? 'Keep your working memory current.' : 'Back to one ongoing session.') });
    },
    async get_task(args) {
      const id = encodeURIComponent(String(args?.task_id ?? ''));
      const view = await platformRequest('GET', `/api/tasks/${id}`);
      // A task that has not started (a draft, armed, a series) has no view:
      // its stored form is what there is to read — its prompt and triggers.
      return view ? agentTaskView(view, args?.fields)
        : agentPlatformResponse(await platformRequest('GET', `/api/tasks/${id}/params`), args?.fields);
    },
    async list_tasks(args) {
      const listed = await platformRequest('GET', `/api/projects/${encodeURIComponent(String(args?.project_id ?? ''))}/tasks`) as any[];
      return JSON.stringify((listed ?? []).map((t) => ({ id: t.id, title: t.title, workflow: t.workflow })));
    },
    async search_tasks(args) {
      if (!args?.project_id === !args?.organization_id) return 'pass exactly one of project_id or organization_id';
      if (args?.organization_id) {
        return JSON.stringify(compactOrganizationSearch(await platformRequest('GET',
          `/api/organizations/${encodeURIComponent(String(args.organization_id))}/search?q=${encodeURIComponent(String(args?.query ?? ''))}`) as { tags?: unknown[] }));
      }
      const projectId = encodeURIComponent(String(args?.project_id ?? ''));
      const [result, tags] = await Promise.all([
        platformRequest('GET', `/api/projects/${projectId}/search?q=${encodeURIComponent(String(args?.query ?? ''))}`),
        platformRequest('GET', `/api/projects/${projectId}/tags`),
      ]);
      return JSON.stringify(compactSearch(result, tags as any[]));
    },
    async list_tags(args) {
      const tags = await platformRequest('GET', `/api/projects/${encodeURIComponent(String(args?.project_id ?? ''))}/tags`);
      return JSON.stringify(compactTags(tags as any[]));
    },
    async tag_task(args) {
      return JSON.stringify(await platformRequest('POST', `/api/tasks/${encodeURIComponent(String(args?.task_id ?? ''))}/tag`,
        { add: args?.add, remove: args?.remove }));
    },
    async set_task_priority(args) {
      const priority = PRIORITY_NAMES.indexOf(String(args?.priority ?? '') as any);
      if (priority < 0) return `invalid priority — use one of ${PRIORITY_NAMES.join(', ')}`;
      await platformRequest('PUT', `/api/tasks/${encodeURIComponent(String(args?.task_id ?? ''))}/priority`, { priority });
      return `priority set to ${args?.priority}`;
    },
    async signal_task(args) {
      await platformRequest('POST', `/api/tasks/${encodeURIComponent(String(args?.task_id ?? ''))}/signal`,
        { signal: args?.signal, text: args?.text, role: args?.role, otherAttempts: args?.otherAttempts, saveOtherAttemptsDefault: args?.saveOtherAttemptsDefault });
      return 'signalled';
    },
    async stop_agent(args) {
      await platformRequest('POST', `/api/tasks/${encodeURIComponent(String(args?.task_id ?? ''))}/agents/${encodeURIComponent(String(args?.agent ?? ''))}/stop`);
      return `stopped ${args?.agent}`;
    },
    async reorder_queue(args) {
      await platformRequest('POST', '/api/queue/prioritize', { domain: args?.domain, taskId: args?.task_id });
      return 'reordered';
    },
    async propose_workflow_edit(args) {
      return JSON.stringify(await platformRequest('POST',
        `/api/projects/${encodeURIComponent(String(args?.project_id ?? ''))}/propose-workflow-edit`,
        { title: args?.title, repo: args?.repo, branch: args?.branch, target: args?.target }));
    },
    // ─── cloud sandbox providers + execution policy ───────────────────────
    async list_world_providers(args) {
      return JSON.stringify(await platformRequest('GET', `/api/organizations/${encodeURIComponent(String(args?.organization_id ?? ''))}/world-providers`));
    },
    async computer_route(args) {
      const computer = { provider: args?.provider, cpu: args?.cpu, memoryMb: args?.memory_mb, diskGb: args?.disk_gb, region: args?.region,
        maxPriceMicrosPerHour: args?.max_price_micros_per_hour };
      return JSON.stringify(await platformRequest('GET',
        `/api/projects/${encodeURIComponent(String(args?.project_id ?? ''))}/computer-route${computerRouteQuery(computer)}`));
    },
    async connect_world_provider(args) {
      const org = encodeURIComponent(String(args?.organization_id ?? ''));
      return JSON.stringify(await platformRequest('PUT', `/api/organizations/${org}/world-providers/${encodeURIComponent(String(args?.provider ?? ''))}`, {
        apiKey: args?.api_key, name: args?.name,
        config: { template: args?.template, snapshot: args?.snapshot, image: args?.image,
          desktopTemplate: args?.desktop_template, desktopSnapshot: args?.desktop_snapshot, desktopImage: args?.desktop_image,
          apiUrl: args?.api_url, target: args?.target, region: args?.region, organization: args?.organization },
        ...(typeof args?.always_first === 'boolean' ? { alwaysFirst: args.always_first } : {}),
      }));
    },
    async test_world_provider(args) {
      const org = encodeURIComponent(String(args?.organization_id ?? ''));
      return JSON.stringify(await platformRequest('POST', `/api/organizations/${org}/world-providers/${encodeURIComponent(String(args?.provider ?? ''))}/test`, {}));
    },
    async disconnect_world_provider(args) {
      const org = encodeURIComponent(String(args?.organization_id ?? ''));
      return JSON.stringify(await platformRequest('DELETE', `/api/organizations/${org}/world-providers/${encodeURIComponent(String(args?.provider ?? ''))}`));
    },
    async get_execution_policy(args) {
      return JSON.stringify(await platformRequest('GET', args?.project_id
        ? `/api/projects/${encodeURIComponent(String(args.project_id))}/execution-policy`
        : `/api/organizations/${encodeURIComponent(String(args?.organization_id ?? ''))}/execution-policy`));
    },
    async set_execution_policy(args) {
      const projectId = args?.project_id ? String(args.project_id) : undefined;
      const url = projectId
        ? `/api/projects/${encodeURIComponent(projectId)}/execution-policy`
        : `/api/organizations/${encodeURIComponent(String(args?.organization_id ?? ''))}/execution-policy`;
      const policy: Record<string, unknown> = {};
      if (args?.world_provider !== undefined) policy.worldProvider = args.world_provider;
      if (args?.runner_pool_id !== undefined) policy.runnerPoolId = args.runner_pool_id;
      if (args?.environment_flavor !== undefined) policy.environment = { flavor: args.environment_flavor };
      if (args?.region !== undefined) policy.region = args.region;
      if (args?.monthly_budget_usd !== undefined)
        policy.monthlyBudgetMicros = args.monthly_budget_usd == null ? null : Math.round(Number(args.monthly_budget_usd) * 1e6);
      if (args?.hibernate_after_days !== undefined)
        policy.hibernateAfterMs = args.hibernate_after_days == null ? null : Math.round(Number(args.hibernate_after_days) * 86_400_000);
      // Sparse by contract: `network` is replaced wholesale by the store, so a
      // partial change is merged against the policy currently in force rather
      // than silently clearing the fields the caller did not mention.
      const wantsResources = args?.cpu !== undefined || args?.memory_mb !== undefined || args?.disk_gb !== undefined || args?.gpu !== undefined;
      const wantsNetwork = args?.unrestricted_internet !== undefined || args?.basic_internet !== undefined || args?.allow_domains !== undefined || args?.allow_cidrs !== undefined;
      if (wantsResources || wantsNetwork) {
        const current: any = await platformRequest('GET', url).catch(() => undefined);
        // Two response shapes: the project route answers `{override, …}`, the
        // organization route answers the BARE policy (src/gateway/server.ts).
        // Reading only `.organization` made the org-scoped base `{}`, so the
        // merge discarded the live policy instead of preserving it.
        const base = (projectId ? current?.override : (current?.organization ?? current)) ?? {};
        if (wantsResources) {
          const resources: Record<string, unknown> = { ...base.resources };
          if (args?.cpu !== undefined) resources.cpu = args.cpu;
          if (args?.memory_mb !== undefined) resources.memoryMb = args.memory_mb;
          if (args?.disk_gb !== undefined) resources.diskGb = args.disk_gb;
          if (args?.gpu !== undefined) resources.gpu = args.gpu;
          policy.resources = resources;
        }
        if (wantsNetwork) {
          const network: Record<string, unknown> = { ...base.network };
          if (args?.unrestricted_internet !== undefined) network.unrestricted = args.unrestricted_internet;
          if (args?.basic_internet !== undefined) network.basic = args.basic_internet;
          if (args?.allow_domains !== undefined) network.allowDomains = args.allow_domains;
          if (args?.allow_cidrs !== undefined) network.allowCidrs = args.allow_cidrs;
          policy.network = network;
        }
      }
      return JSON.stringify(await platformRequest('PUT', url, projectId ? { override: policy } : { policy }));
    },
    async find_task(args) {
      return JSON.stringify(await platformRequest('GET', `/api/projects/${encodeURIComponent(String(args?.project_id ?? ''))}/tasks/by-num/${Number(args?.number)}`));
    },
    async list_agents(args) {
      return JSON.stringify(await platformRequest('GET', `/api/tasks/${encodeURIComponent(String(args?.task_id ?? ''))}/agents`));
    },
    async get_conversation(args) {
      const role = encodeURIComponent(String(args?.role ?? 'do'));
      return JSON.stringify(await platformRequest('GET', `/api/tasks/${encodeURIComponent(String(args?.task_id ?? ''))}/conversation?role=${role}`));
    },
    async fork_agent(args) {
      const taskId = encodeURIComponent(String(args?.task_id ?? ''));
      return JSON.stringify(await platformRequest('POST', `/api/tasks/${taskId}/fork-agent`, {
        role: args?.role ?? 'do', title: args?.title, message: args?.message, at: args?.at, draft: args?.draft === true, ...(args?.attempt === true ? { attempt: true } : {}), base: args?.base, target: args?.target,
        authorizationProfile: args?.authorization_profile, reauthorize: args?.reauthorize === true,
        provider: args?.provider, model: args?.model, effort: args?.effort,
      }));
    },
    async message_agent(args) {
      const taskId = encodeURIComponent(String(args?.task_id ?? ''));
      // Its files go to the project of the task it is for (yours, for a task you may answer but not read).
      const target = args?.files?.length ? await attachTarget(String(args?.task_id ?? '')) : undefined;
      const attached = target ? await attachWorldFiles(world, gateway, target.projectId, args.files, { travelOnly: !target.readable }) : undefined;
      const sent = await platformRequest('POST', `/api/tasks/${taskId}/messages`, { role: args?.role ?? 'do', text: args?.message, ...attachedRefs(attached) }) as { continuedIn?: { id: string; num?: number }; message?: { queued?: boolean } } | undefined;
      return continuedReply(sent?.continuedIn, sent?.message?.queued) + attachedText(attached);
    },
    async request_agent_action(args) {
      return JSON.stringify(await platformRequest('POST', '/api/agent/collaboration/request', {
        taskId: String(args?.task_id ?? ''),
        role: args?.role ? String(args.role) : 'do',
        action: String(args?.action ?? ''),
        message: args?.message ? String(args.message) : undefined,
      }));
    },
    async cancel_agent_action(args) {
      const requestId = encodeURIComponent(String(args?.request_id ?? ''));
      return JSON.stringify(await platformRequest('POST', `/api/agent/collaboration/${requestId}/cancel`, {}));
    },
    async escalate_to_human(args) {
      return JSON.stringify(await platformRequest('POST', '/api/agent/escalate', {
        audience: Array.isArray(args?.audience) ? args.audience.map(String) : [],
        message: String(args?.message ?? ''),
        ...(args?.urgency ? { urgency: String(args.urgency) } : {}),
        ...(args?.headline ? { headline: String(args.headline) } : {}),
        ...(args?.replaces ? { replaces: String(args.replaces) } : {}),
        ...(args?.attachments !== undefined ? { attachments: args.attachments } : {}),
        ...(args?.tab !== undefined && args?.tab !== null ? { tab: Number(args.tab) } : {}),
        ...(args?.expires_in_minutes !== undefined ? { expiresInMinutes: args.expires_in_minutes } : {}),
      }));
    },
    async withdraw_ask(args) {
      return JSON.stringify(await platformRequest('POST', `/api/agent/asks/${encodeURIComponent(String(args?.id ?? ''))}/withdraw`,
        { ...(args?.reason ? { reason: String(args.reason) } : {}), ...(args?.task_id ? { taskId: String(args.task_id) } : {}) }));
    },
    async my_authorization(args) {
      const explain = explainQuery(args);
      if (explain) return JSON.stringify(await platformRequest('GET', `/api/authorization/explain?${explain}`));
      const query = args?.path ? `?${new URLSearchParams({ method: String(args?.method ?? 'GET').toUpperCase(), path: String(args.path) })}` : '';
      return JSON.stringify(await platformRequest('GET', `/api/authorization/me${query}`));
    },
    async notify(args) {
      return JSON.stringify(await platformRequest('POST', '/api/agent/notify', {
        to: Array.isArray(args?.to) ? args.to.map(String) : [],
        message: String(args?.message ?? ''),
        ...(args?.urgency ? { urgency: String(args.urgency) } : {}),
        ...(args?.headline ? { headline: String(args.headline) } : {}),
        ...(Array.isArray(args?.agents) && args.agents.length ? { agents: args.agents } : {}),
      }));
    },
    async escalate(args) {
      return JSON.stringify(await platformRequest('POST', '/api/agent/escalate', {
        ...(args?.task_id ? { taskId: String(args.task_id) } : {}),
        audience: Array.isArray(args?.to) ? args.to.map(String) : [],
        message: String(args?.note ?? ''),
      }));
    },
    async request_permission(args) {
      return JSON.stringify(await platformRequest('POST', '/api/agent/permission-requests', {
        capabilities: Array.isArray(args?.capabilities) ? args.capabilities.map(String) : [],
        ...(args?.projectIds !== undefined ? { projectIds: args.projectIds } : {}),
        ...(args?.task_id ? { taskId: String(args.task_id) } : {}),
        audience: Array.isArray(args?.audience) ? args.audience.map(String) : [],
        reason: String(args?.reason ?? ''),
        ...(args?.urgency ? { urgency: String(args.urgency) } : {}),
        ...(args?.expires_in_minutes !== undefined ? { expiresInMinutes: args.expires_in_minutes } : {}),
      }));
    },
    async withdraw_permission_request(args) {
      return JSON.stringify(await platformRequest('POST',
        `/api/agent/permission-requests/${encodeURIComponent(String(args?.request_id ?? ''))}/withdraw`,
        args?.reason ? { reason: String(args.reason) } : {}));
    },
    async publish_task_branch() {
      return JSON.stringify(await platformRequest('POST', '/api/agent/git/publish', {}));
    },
    async import_task_branch(args) {
      const attempt = Number(args?.attempt);
      return JSON.stringify(await platformRequest('POST', '/api/agent/git/import', { sourceTaskId: String(args?.source_task_id ?? ''),
        ...(Number.isInteger(attempt) && attempt > 0 ? { attempt } : {}) }));
    },
    async refresh_upstream(args) {
      return JSON.stringify(await platformRequest('POST', '/api/agent/git/refresh-upstream', { branch: args?.branch ? String(args.branch) : undefined }));
    },
    async list_events(args) {
      return JSON.stringify(await platformRequest('GET', `/api/tasks/${encodeURIComponent(String(args?.task_id ?? ''))}/events?since=${Number(args?.since ?? 0)}`));
    },
    async attention_report(args) {
      return JSON.stringify(await platformRequest('GET', attentionReportPath(args)));
    },
    async metrics_report(args) {
      return JSON.stringify(await platformRequest('GET', metricsReportPath(args)));
    },
    async list_github_actions_runs(args) {
      const query = new URLSearchParams();
      for (const [key, value] of [['repository', args?.repository], ['branch', args?.branch], ['event', args?.event],
        ['status', args?.status], ['workflow', args?.workflow], ['page', args?.page], ['perPage', args?.per_page]] as const) {
        if (value !== undefined && value !== null && String(value) !== '') query.set(key, String(value));
      }
      return JSON.stringify(await platformRequest('GET', `/api/agent/github/actions/runs?${query}`));
    },
    async list_github_actions_workflows(args) {
      const query = new URLSearchParams();
      for (const [key, value] of [['repository', args?.repository], ['page', args?.page], ['perPage', args?.per_page]])
        if (value !== undefined) query.set(String(key), String(value));
      return JSON.stringify(await platformRequest('GET', `/api/agent/github/actions/workflows?${query}`));
    },
    async inspect_github_actions_run(args) {
      const query = new URLSearchParams();
      for (const [key, value] of [['repository', args?.repository], ['view', args?.view], ['attempt', args?.attempt],
        ['jobId', args?.job_id], ['page', args?.page], ['perPage', args?.per_page],
        ['offsetLines', args?.offset_lines], ['tailLines', args?.tail_lines], ['maxChars', args?.max_chars]])
        if (value !== undefined) query.set(String(key), String(value));
      return JSON.stringify(await platformRequest('GET', `/api/agent/github/actions/runs/${Number(args?.run_id)}?${query}`));
    },
    async manage_github_actions_run(args) {
      return JSON.stringify(await platformRequest('POST', `/api/agent/github/actions/runs/${Number(args?.run_id)}`, {
        repository: args?.repository ? String(args.repository) : undefined, action: String(args?.action ?? ''),
      }));
    },
    async dispatch_github_actions_workflow(args) {
      return JSON.stringify(await platformRequest('POST', '/api/agent/github/actions/dispatch', {
        repository: args?.repository ? String(args.repository) : undefined,
        workflow: args?.workflow, ref: String(args?.ref ?? ''), inputs: args?.inputs,
      }));
    },
    async github(args) {
      const method = String(args?.method ?? 'GET').toUpperCase();
      const requestPath = String(args?.path ?? '');
      if (args?.upload) {
        // POST /repos/:owner/:name/releases/:id/assets?name=…, streamed from the world.
        const asset = /^\/repos\/([^/]+)\/([^/]+)\/releases\/(\d+)\/assets(?:\?(.*))?$/.exec(requestPath);
        if (method !== 'POST' || !asset) throw new Error('upload goes with POST /repos/:owner/:name/releases/:release_id/assets?name=<file name>');
        const file = uploadPath(world, String(args.upload.path ?? ''));
        if (!world.readFileStream || !world.fileSize) throw new Error('this world cannot stream a file; upload with curl -T from a shell');
        const size = await world.fileSize(file);
        const query = new URLSearchParams(asset[4] ?? '');
        const name = query.get('name') || file.split('/').pop()!;
        const label = query.get('label');
        if (!ctx.platformUpload) throw new Error(`${BRAND} gateway is unavailable to this agent`);
        return JSON.stringify(await ctx.platformUpload(`/api/agent/github/release-asset?${new URLSearchParams({ repository: `${asset[1]}/${asset[2]}`,
          release: asset[3]!, name, ...(label ? { label } : {}) })}`, world.readFileStream(file), size,
          args.upload.content_type ? String(args.upload.content_type) : undefined));
      }
      return JSON.stringify(await platformRequest('POST', '/api/agent/github/request', { method, path: requestPath,
        ...(args?.body !== undefined ? { body: normalizeRequestBody(args.body) } : {}) }));
    },
    async describe_platform() {
      return JSON.stringify(PLATFORM_API_CATALOG);
    },
    async platform_request(args) {
      const method = String(args?.method ?? 'GET').toUpperCase();
      const requestPath = String(args?.path ?? '');
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return 'error: invalid method';
      // One shared exclusion list with the MCP surface. This copy used to deny
      // only /api/login and /api/setup, so it permitted POST /api/signup (which
      // bootstraps an organization *administrator*) and every /api/auth/* Better
      // Auth route — an agent could mint itself a human login with no user:write.
      const rejected = platformRequestPathError(requestPath);
      if (rejected) return `error: ${rejected}`;
      return agentPlatformResponse(await platformRequest(method, requestPath, normalizeRequestBody(args?.body)), args?.fields);
    },
    async signal_completion(args) {
      await ctx.signalCompletion(args?.summary ? String(args.summary) : undefined);
      return 'completion recorded';
    },
    async open_pr(args) {
      const description = typeof args?.description === 'string' && args.description.trim() ? args.description.trim() : undefined;
      // Said here, so its author decides what to leave out: never cut silently.
      if (description && description.length > MAX_PR_DESCRIPTION)
        throw new Error(`description is ${description.length} characters; a pull request's holds at most ${MAX_PR_DESCRIPTION} with ${BRAND}'s footer: shorten it and call open_pr again`);
      if (args?.branch !== undefined && String(args.branch).trim()) {
        if (!ctx.shipBranch) throw new Error('opening one branch\'s pull request is not available in this turn; finish with open_pr instead');
        const name = String(args.branch).trim();
        const shipped = await ctx.shipBranch({ name, ...(args?.title ? { title: String(args.title) } : {}), ...(typeof args?.data === 'boolean' ? { data: args.data } : {}),
          ...(description ? { description } : {}) });
        return shipped.updated
          ? `The pull request for "${name}" now has your latest commit of it and goes through Review again. Keep working.`
          : `The pull request for "${name}" is open (branch ${shipped.branch}): it is reviewed and lands on its own, as committed now. It is part of this task, not a sub-task. `
            + `Keep working. If it needs a change you will be told: make it in "${name}", commit, and call open_pr with branch "${name}" again. Call open_pr without a branch when you are finished.`;
      }
      const ending = await ctx.openPr(description);
      // Said, so the agent knows its earlier pause no longer holds anything.
      const replaced = ending && ending.replacedWait ? ` ${replacedPauseNote(ending.replacedWait)}` : '';
      // Never a refusal: the proposal is requested; open agent items are named
      // so the agent finishes, drops or explains them (wiki features/task-status).
      // They hold nothing: the pull request opens either way.
      const open = ctx.taskId && ctx.platformRequest
        ? await (platformRequest('GET', `/api/tasks/${encodeURIComponent(ctx.taskId)}/status`) as Promise<{ items?: TodoItem[] }>)
          .then((list) => openAgentTodosNote(list.items ?? []), () => undefined)
        : undefined;
      // Pull requests of its own still in Review hold the task (SPEC §11.1): said, so its reply does not promise a Confirm here.
      const reviews = ctx.taskId && ctx.platformRequest
        ? await (platformRequest('GET', `/api/tasks/${encodeURIComponent(ctx.taskId)}`) as Promise<Pick<TaskView, 'shipments' | 'subTaskSummaries'>>)
          .then(pullRequestsInReviewNote, () => undefined)
        : undefined;
      return `pull request requested;${replaced}${reviews ? ` ${reviews}` : ''} ${open ? `${open} Then finish this turn.` : 'finish this turn now.'} ${REPLY_ONCE}`;
    },
    async resolve_decision(args) {
      const t = parseTransition(args);
      if (!t) return 'invalid resolve decision — use action: resume | retryStage | gotoStage | parkUntil | escalate';
      await ctx.resolveDecision(t);
      return `resolution recorded: ${t.do}`;
    },
    async confirm_decision(args) {
      // A verdict decides a Review the workflow asked for: a Reviewer's turn,
      // or the main agent's exact-candidate verification. An agent called in
      // was asked for nothing to decide, so its call would be dropped unseen.
      if (ctx.role === 'agent') return 'error: no Review asked you for a verdict in this turn. Say what you found in your reply; it goes to whoever called you, and the people and Reviewers deciding the Review read it.';
      const action = String(args?.action ?? '');
      if (!['confirm', 'revise', 'reject'].includes(action)) return 'invalid confirm decision — use action: confirm | revise | reject';
      if (args?.otherAttempts !== undefined && !['keep', 'cancel'].includes(args.otherAttempts)) return 'otherAttempts must be keep or cancel';
      await ctx.confirmDecision({ otherAttempts: args?.otherAttempts, action: action as 'confirm' | 'revise' | 'reject', text: args?.text ? String(args.text) : undefined });
      return `confirm decision recorded: ${action}. ${REPLY_ONCE}`;
    },
  };
  // Their names from before (sessions and saved prompts that learnt them then): callable, never listed.
  for (const [former, current] of Object.entries(MEMORY_TOOL_ALIASES)) handlers[former] = handlers[current]!;
  const capturedTrace = currentTiming();
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name,
    async (args: any) => {
      const trace = await capturedTrace;
      const execute = () => timed(name === 'search_connection_tools' ? 'tool.discovery.managed' : 'tool.execution.platform',
        () => handler(args), { operation: name });
      return trace ? (await withTiming(trace, execute)) : execute();
    }]));
}


