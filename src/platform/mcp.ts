import { explainQuery } from '../domain/authorization-explain.js';
import { CREDENTIAL_GRANTS_TEXT } from '../domain/credential-grants.js';
import type { GithubActionsInspectOptions } from '../integrations/github-actions.js';
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { TOOL_NOTES, TOOL_OUTPUTS, structuredResult, toolAnnotations } from './mcp-tool-notes.js';
import { updateTodos } from './todo-tool.js';
import { z } from 'zod';
import { IMPORT_FILES, importFilesRequest } from './import-files-tool.js';
import { KarmaxApi, CapabilityError } from './api.js';
import { ACTIONS_REPOSITORY, GITHUB_TOOL, GITHUB_TOOL_PATH, PLATFORM_API_CATALOG } from './catalog.js';
import { URGENCY_LEVELS, type AgentSpec, type AuthorizationSelection, type Provider, type Urgency } from '../domain/types.js';
import {
  AGENT_ROLE_NAMES, PLATFORM_REQUEST_BODY_SCHEMA, PLATFORM_REQUEST_EXCLUDED_PATHS,
  PRIORITY_NAMES, compactSearch, compactOrganizationSearch, compactTags, normalizePlatformPath, normalizeRequestBody,
  platformRequestPathError, FIELDS_PARAMETER, UNSTARTED_TASK_READ, agentPlatformResponse, agentTaskView, CREATE_TASK_GRANTS, REQUEST_FOR_TASK, PERMISSION_ROUTING, WITHDRAW_PERMISSION_REQUEST, WITHDRAW_ASK, ASK_ONCE, ASK_EVIDENCE, ASK_ATTACHMENTS, TURN_CREDENTIALS, CREDENTIAL_ITEM_NOTE, CREDENTIAL_ITEM_PARAMETER_DESCRIPTION, QUEUE_TASK_DESCRIPTION, queuedTaskReply,
  type CompactTask,
} from './platform-request.js';
import os from 'node:os';
import { BRAND } from '../domain/brand.js';
import { BANK_SIGN_IN_STEPS, FILL_FIELD_HELP, FILL_POSITIONS_HELP, SITE_NOT_LISTED_NOTE } from '../domain/fill-positions.js';
import { LIST_PAYMENTS_DESCRIPTION, REPORT_PAYMENT_FAILED_DESCRIPTION } from '../domain/payment-tools.js';
import { publicErrorMessage } from '../domain/public-error.js';
import { WIKI_ATTEMPT_DESCRIPTION, WIKI_TASK_DESCRIPTION, wikiToolAnswer, wikiVersionQuery } from '../domain/wiki-versions.js';
import { type FormerMemoryTool, MEMORY_PATH_DESCRIPTION, READ_MEMORY_DESCRIPTION, READ_WORKING_MEMORY_DESCRIPTION, SEARCH_MEMORY_DESCRIPTION, UPDATE_WORKING_MEMORY_DESCRIPTION, WORKING_MEMORY_AGENT_DESCRIPTION, WORKING_MEMORY_CONTENT_DESCRIPTION, formerNameDescription } from '../domain/memory-tools.js';
import { IMPORT_TASK_BRANCH, STATUS_ITEM_TASK, STATUS_WAITS_ON, LIST_TASK_FILES, READ_TASK_FILE, SEARCH_TASK_FILES, TASK_FILES_ATTEMPT, TASK_FILES_PATH, TASK_FILES_TASK, TASK_REF,
  taskFileToolAnswer, taskFilesQuery, taskFilesRoute } from '../domain/task-files.js';
import { READ_PROJECT_FILES, readProjectFilesRoute } from '../domain/project-file-ref.js';
import { HISTORY_KIND, HISTORY_TASK, READ_HISTORY, SEARCH_HISTORY, historyRoute, historyToolAnswer } from '../domain/task-history.js';
import { historyTime } from './task-history.js';

/** Which version of a wiki a tool call reads: another task's, as `?task=` names it. */
type WikiVersion = { task?: string; attempt?: number };
/** An open or run action as create_review_info takes it: a Status item's attachment, or an ask's evidence. */
const EVIDENCE_ACTION = z.object({
  kind: z.enum(['open', 'run']),
  label: z.string().describe('Short name people see.'),
  target: z.string().optional().describe('open: a file of your world (world-relative path; saved now, at most 100 MiB) or an absolute URL. Not source code.'),
  command: z.string().optional().describe('run: the shell command executed in your world.'),
  server: z.boolean().optional().describe('run: a long-lived server (stream logs + Stop).'),
  openUrls: z.array(z.string()).optional().describe('run: URLs to open once it is up.'),
});
const wikiSelector = (version?: WikiVersion) => (version?.task ? { task: version.task, ...(version.attempt ? { attempt: version.attempt } : {}) } : {});
import { paths } from '../config/paths.js';
import { continuedReply } from '../domain/forks.js';
import { CLOUD_WORLD_PROVIDERS, COMPUTER_ROUTE_DESCRIPTION, computerRouteQuery, type CloudWorldProvider } from '../domain/computer.js';
import { ATTENTION_REPORT_DESCRIPTION, attentionReportPath } from '../domain/attention.js';
import { METRICS_REPORT_DESCRIPTION, metricsReportPath } from '../domain/metrics.js';
import { RENEW_MODEL_LOGIN_DESCRIPTION } from '../domain/model-login-sign-in.js';
import { PERSON_BROWSER_ACTIONS, PERSON_BROWSER_DESCRIPTION, keepDownloads, prepareUpload, uploadPaths } from '../domain/person-browser-tool.js';

/** person_browser's arguments as zod (its JSON Schema is PERSON_BROWSER_PARAMETERS). */
function personBrowserShape() {
  return { action: z.enum(PERSON_BROWSER_ACTIONS), page_id: z.number().optional(), url: z.string().optional(),
    type: z.enum(['url', 'back', 'forward', 'reload']).optional(), uid: z.string().optional(), value: z.string().optional(),
    elements: z.array(z.object({ uid: z.string(), value: z.string() })).optional(), text: z.string().optional(), key: z.string().optional(),
    dbl_click: z.boolean().optional(), file_path: z.string().optional(), file_paths: z.array(z.string()).optional(),
    full_page: z.boolean().optional(), timeout_ms: z.number().optional(), person: z.string().optional(), why: z.string().optional(),
    browser: z.enum(['extension', 'computer']).optional(), from_uid: z.string().optional(), to_uid: z.string().optional(),
    answer: z.enum(['accept', 'dismiss']).optional(), prompt_text: z.string().optional(),
    function: z.string().optional(), args: z.array(z.string()).optional() };
}

// Re-exported so the platform MCP module stays the one place a reader looks for
// the agent-facing contract; `src/agent/tools.ts` imports the same definitions
// from the leaf module (see platform-request.ts for why it cannot import here).
export {
  AGENT_ROLE_NAMES, PLATFORM_REQUEST_BODY_SCHEMA, PLATFORM_REQUEST_EXCLUDED_PATHS,
  PRIORITY_NAMES, compactSearch, compactTags, normalizePlatformPath, normalizeRequestBody,
  platformRequestPathError,
  type CompactTask,
};

/**
 * The platform MCP server (SPEC §3.4) — the single API agents use to act on the
 * system. One server given to every agent; integration is written once because
 * both Claude and Codex speak MCP. Every call is permission-checked (the agent's
 * scoped token gates it) and routed through the same `PlatformOps` whether the
 * server runs in-process (worker) or as a stdio subprocess that forwards to the
 * gateway over HTTP (a CLI agent reading its config home's mcpServers).
 */
export interface PlatformOps {
  createTask(a: { projectId: string; title: string; prompt: string; workflow?: string; wikiContext?: string[];
    /** Save on the list without starting it (SPEC §10.4 drafts). */
    draft?: boolean;
    /** Ordinal priority, index into PRIORITY_NAMES. */
    priority?: number;
    /** Tag names or `a/b` paths, created on demand (same rules as tag_task). */
    tags?: string[];
    /** Full task-form field values, including trigger definitions. */
    params?: Record<string, unknown>;
    /** Level and scope its agent gets, and vault credentials (`use-credential:…`) it may use. */
    authorization?: AuthorizationSelection;
    credentialGrants?: string[];
    /** Per granted item: its use/reveal policy for this task (VaultTaskPolicyOverrides). */
    credentialPolicies?: Record<string, { use?: 'auto' | 'ask'; reveal?: 'auto' | 'ask' | 'never' }>;
    /** Hold what the caller cannot grant for approval (routed at once) rather than refusing it. */
    holdForAuthorization?: boolean; authorizationAudience?: string[]; authorizationReason?: string }):
    Promise<{ id: string; num?: number; authorizationGap?: { next: string }; authorizationRequest?: { id: string; audience: string[] } }>;
  /** Record a project event; armed tasks whose event trigger matches start runs. */
  emitEvent(a: { projectId: string; type: string; key?: string; subject?: string; payload?: Record<string, unknown> }): Promise<unknown>;
  /** Follow project events: each match reaches the task's conversation as a message. */
  addFollowUpTrigger(taskId: string, trigger: Record<string, unknown>): Promise<unknown>;
  removeFollowUpTrigger(taskId: string, triggerId: string): Promise<unknown>;
  /** A task's Status card routes (wiki features/task-status), as `update_status` uses them. */
  todoRequest(method: string, path: string, body?: unknown): Promise<unknown>;
  /** A task's Notes (wiki features/long-running): GET reads them, PUT writes `{edits} | {content, baseRevision}`. */
  taskNotes(method: 'GET' | 'PUT', taskId: string, body?: { content?: string; edits?: Array<{ old: string; new: string }>; baseRevision?: string; agent?: string }): Promise<unknown>;
  /** Switch a task's long-running mode. */
  setLongRunning(taskId: string, enabled: boolean): Promise<unknown>;
  getTask(taskId: string): Promise<unknown>;
  /** A task's stored form (GET /api/tasks/:id/params): the read of one that has not started. */
  getTaskParams(taskId: string): Promise<unknown>;
  queueTask(taskId: string): Promise<{ id?: string; num?: number; parentTaskId?: string; params?: Record<string, unknown> }>;
  listTasks(projectId: string): Promise<{ id: string; title: string; workflow: string }[]>;
  searchTasks(projectId: string, query: string): Promise<{ total: number; tasks: CompactTask[] }>;
  /** The organization task list: every project of it the caller can read. */
  searchOrganizationTasks(organizationId: string, query: string): Promise<{ total: number; tasks: CompactTask[] }>;
  listTags(projectId: string): Promise<{ path: string; kind?: string; description?: string }[]>;
  tagTask(taskId: string, add?: string[], remove?: string[]): Promise<{ tags: string[] }>;
  setTaskPriority(taskId: string, priority: number): Promise<void>;
  signalTask(taskId: string, signal: string, text?: string, role?: string, otherAttempts?: 'keep' | 'cancel', saveOtherAttemptsDefault?: boolean): Promise<void>;
  messageAgent(taskId: string, text: string, role?: string): Promise<string>;
  stopAgent(taskId: string, agent: string): Promise<unknown>;
  escalateToHuman(a: { taskId?: string; audience: string[]; message: string; urgency?: Urgency; headline?: string; replaces?: string; attachments?: unknown; expiresInMinutes?: unknown; tab?: number }): Promise<unknown>;
  withdrawAsk(a: { id: string; reason?: string; task_id?: string }): Promise<unknown>;
  notify(a: { to?: string[]; message: string; urgency?: Urgency; headline?: string; agents?: AgentSpec[] }): Promise<unknown>;
  requestPermission(a: { capabilities?: string[]; projectIds?: string[]; taskId?: string; audience?: string[]; reason: string; urgency?: Urgency }): Promise<unknown>;
  requestAgentAction(a: { taskId: string; role?: string; action: 'publish_branch'; message?: string }): Promise<unknown>;
  withdrawPermissionRequest(a: { requestId: string; reason?: string }): Promise<unknown>;
  cancelAgentAction(requestId: string): Promise<unknown>;
  reorderQueue(domain: string | undefined, taskId: string): Promise<void>;
  saveSkill(a: { name: string; content: string }): Promise<unknown>;
  readWiki(scope: 'organization' | 'project', id: string, path?: string, version?: WikiVersion): Promise<unknown>;
  searchWiki(scope: 'organization' | 'project', id: string, query: string, version?: WikiVersion): Promise<unknown>;
  proposeWorkflowEdit(a: { projectId: string; title: string; repo: string; branch: string; target: string }): Promise<{ id: string }>;
  findTask(projectId: string, num: number): Promise<unknown>;
  listAgents(taskId: string): Promise<unknown>;
  getConversation(taskId: string, role?: string): Promise<unknown>;
  forkAgent(a: { taskId: string; role?: string; title?: string; message?: string; at?: string; draft?: boolean; attempt?: boolean; base?: string; authorizationProfile?: string;
    reauthorize?: boolean; target?: string; provider?: Provider; model?: string; effort?: AgentSpec['effort'] }): Promise<{ id: string; fork?: unknown }>;
  listEvents(taskId: string, since?: number): Promise<unknown>;
  listGithubActionsRuns(a: { repository?: string; branch?: string; event?: string; status?: string;
    workflow?: string | number; page?: number; perPage?: number }): Promise<unknown>;
  listGithubActionsWorkflows(a: { repository?: string; page?: number; perPage?: number }): Promise<unknown>;
  inspectGithubActionsRun(a: { repository?: string; runId: number } & GithubActionsInspectOptions): Promise<unknown>;
  manageGithubActionsRun(a: { repository?: string; runId: number; action: 'rerun-failed' | 'rerun' | 'cancel' }): Promise<unknown>;
  dispatchGithubActionsWorkflow(a: { repository?: string; workflow: string | number; ref: string;
    inputs?: Record<string, string | number | boolean> }): Promise<unknown>;
  githubRequest(a: { method: string; path: string; body?: unknown }): Promise<unknown>;
  publishTaskBranch(): Promise<unknown>;
  importTaskBranch(sourceTaskId: string, attempt?: number): Promise<unknown>;
  listTaskFiles(task: string, a: { path?: string; attempt?: number }): Promise<unknown>;
  readTaskFile(task: string, a: { path: string; attempt?: number; offset?: number; limit?: number }): Promise<unknown>;
  readProjectFiles(a: { project_id: string; path: string; offset?: number; length?: number; recursive?: boolean; extracted?: boolean; encoding?: 'base64' }): Promise<unknown>;
  searchTaskFiles(task: string, a: { query: string; path?: string; attempt?: number }): Promise<unknown>;
  searchHistory(a: { task?: string; query: string; kind?: 'message' | 'step'; limit?: number }): Promise<unknown>;
  readHistory(a: { task?: string; around?: string; before?: number; after?: number; from?: string; to?: string; last?: number;
    ref?: string; offset?: number; kind?: 'message' | 'step' }): Promise<unknown>;
  refreshUpstream(branch?: string): Promise<unknown>;
  proposeProjectResource(a: { source: { kind: 'path'; path: string } | { kind: 'vault-item'; itemId: string; field?: string };
    name: string; driver?: 'volume@1' | 'object-tree@1' | 'secret@1' | 'service@1' | 'database@1';
    target: { kind: 'path'; path: string } | { kind: 'environment' | 'service'; name: string };
    access?: 'read' | 'write'; publish?: 'discard' | 'review' }): Promise<unknown>;
  listWorldProviders(organizationId: string): Promise<unknown>;
  computerRoute(projectId: string, computer?: Record<string, unknown>): Promise<unknown>;
  connectWorldProvider(a: { organizationId: string; provider: CloudWorldProvider; apiKey?: string;
    name?: string; template?: string; snapshot?: string; image?: string; desktopTemplate?: string;
    desktopSnapshot?: string; desktopImage?: string; apiUrl?: string; target?: string; region?: string; organization?: string; alwaysFirst?: boolean }): Promise<unknown>;
  testWorldProvider(organizationId: string, provider: CloudWorldProvider): Promise<unknown>;
  disconnectWorldProvider(organizationId: string, provider: CloudWorldProvider): Promise<unknown>;
  getExecutionPolicy(organizationId: string, projectId?: string): Promise<unknown>;
  setExecutionPolicy(a: { organizationId: string; projectId?: string; policy: Record<string, unknown> }): Promise<unknown>;
  /** Complete escape hatch for the documented gateway API; still authz checked. */
  platformRequest(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<unknown>;
  /** POST raw bytes (a staged chunk of a large upload, where the store has no address of its own). */
  platformBytes?(path: string, bytes: Buffer): Promise<unknown>;
}

/**
 * A gateway response that was not 2xx, carrying the status so the agent-facing
 * error can say *why* (403 escalate, 404 retry with another id, 5xx back off).
 */
export class PlatformHttpError extends Error {
  /** A 403's refused capability (the gateway's `missing`), as the caller asks for it. */
  constructor(public status: number, message: string, readonly missing?: string) {
    super(message);
    this.name = 'PlatformHttpError';
  }
}

/** In-process ops backed by KarmaxApi + the agent's scoped token (worker side). */
export function apiOps(api: KarmaxApi, getToken: () => string): PlatformOps {
  return {
    // `priority`/`tags` go through `createTask` itself rather than as follow-up
    // edits: the follow-ups needed `task:edit`, which the bundled Do role does
    // not hold, so a tagged create half-succeeded and then reported a permission
    // error for a task that already existed.
    createTask: (a) => api.createTask(getToken(), a),
    emitEvent: ({ projectId, ...event }) => api.emitProjectEvent(getToken(), projectId, event),
    addFollowUpTrigger: (taskId, trigger) => api.addFollowUpTrigger(getToken(), taskId, trigger),
    todoRequest: async (method, path, body) => {
      const [, taskId, itemId] = path.match(/^\/api\/tasks\/([^/]+)\/(?:status|todos)(?:\/([^/]+))?$/) ?? [];
      if (!taskId) throw new Error(`not a Status route: ${path}`);
      const task = decodeURIComponent(taskId), item = itemId ? decodeURIComponent(itemId) : undefined;
      if (method === 'GET' && !item) return api.listTodos(getToken(), task);
      if (method === 'PUT' && item === 'now') return api.setStatusNow(getToken(), task, (body as { text?: unknown } | undefined)?.text);
      if (method === 'POST' && !item) return (await api.addTodo(getToken(), task, (body ?? {}) as Record<string, unknown>)).item;
      if (method === 'PATCH' && item) return api.updateTodo(getToken(), task, item, (body ?? {}) as Record<string, unknown>);
      if (method === 'DELETE' && item) return { ok: true, ...(await api.deleteTodo(getToken(), task, item)) };
      throw new Error(`${method} ${path} is not a Status operation`);
    },
    removeFollowUpTrigger: async (taskId, triggerId) => {
      await api.removeFollowUpTrigger(getToken(), taskId, triggerId);
      return { removed: triggerId };
    },
    taskNotes: (method, taskId, body) => method === 'GET' ? api.taskNotes(getToken(), taskId, body?.agent ? { agent: body.agent } : {}) : api.saveTaskNotes(getToken(), taskId, body ?? {}),
    setLongRunning: (taskId, enabled) => api.updateParams(getToken(), taskId, { longRunning: enabled }),
    getTask: (id) => api.getTaskView(getToken(), id) as Promise<unknown>,
    getTaskParams: (id) => api.taskParams(getToken(), id),
    queueTask: (id) => api.queueTask(getToken(), id),
    listTasks: async (pid) => (await api.listTaskSummaries(getToken(), pid)).map((t) => ({ id: t.id, title: t.title, workflow: t.workflow })),
    searchTasks: async (pid, query) => {
      const [result, tags] = await Promise.all([api.searchTasks(getToken(), pid, query), api.listTags(getToken(), pid)]);
      return compactSearch(result, tags);
    },
    searchOrganizationTasks: async (organizationId, query) => {
      return compactOrganizationSearch(await api.searchOrganizationTasks(getToken(), organizationId, query));
    },
    listTags: async (pid) => compactTags(await api.listTags(getToken(), pid)),
    tagTask: (id, add, remove) => api.tagTask(getToken(), id, { add, remove }),
    setTaskPriority: (id, priority) => api.setTaskPriority(getToken(), id, priority),
    signalTask: async (id, sig, text, role, otherAttempts, saveOtherAttemptsDefault) => void (await api.signalTask(getToken(), id, sig as any, text, role, undefined, undefined, { otherAttempts, saveOtherAttemptsDefault })),
    messageAgent: async (id, text, role) => { const sent = await api.messageAgent(getToken(), id, text, role); return continuedReply(sent.continuedIn, sent.message?.queued); },
    stopAgent: (id, agent) => api.stopAgent(getToken(), id, agent),
    escalateToHuman: (a) => api.escalateToHuman(getToken(), a),
    notify: (a) => api.notify(getToken(), a),
    requestPermission: (a) => api.requestPermission(getToken(), a),
    requestAgentAction: (a) => api.requestAgentAction(getToken(), a),
    withdrawPermissionRequest: (a) => api.withdrawPermissionRequest(getToken(), a),
    withdrawAsk: (a) => api.withdrawAsk(getToken(), a.id, { reason: a.reason, task: a.task_id }),
    cancelAgentAction: (requestId) => api.cancelAgentAction(getToken(), requestId),
    reorderQueue: (domain, id) => api.reorderQueue(getToken(), domain, id),
    saveSkill: (a) => api.saveSkill(getToken(), a) as Promise<unknown>,
    readWiki: async (scope, id, path, version) => api.readWikiResolved(getToken(), scope, id, path ?? '', wikiSelector(version)),
    searchWiki: async (scope, id, query, version) => api.searchWikiResolved(getToken(), scope, id, query, wikiSelector(version)),
    proposeWorkflowEdit: (a) => api.proposeWorkflowEdit(getToken(), a),
    findTask: (pid, num) => api.findTask(getToken(), pid, num),
    listAgents: (id) => api.listTaskAgents(getToken(), id),
    getConversation: (id, role) => api.taskConversation(getToken(), id, role),
    forkAgent: (a) => api.forkTaskAgent(getToken(), a),
    listEvents: (id, since) => api.taskEvents(getToken(), id, since),
    listGithubActionsRuns: (a) => api.listGithubActionsRuns(getToken(), a as any),
    listGithubActionsWorkflows: (a) => api.listGithubActionsWorkflows(getToken(), a),
    inspectGithubActionsRun: (a) => api.inspectGithubActionsRun(getToken(), a),
    manageGithubActionsRun: (a) => api.manageGithubActionsRun(getToken(), a),
    dispatchGithubActionsWorkflow: (a) => api.dispatchGithubActionsWorkflow(getToken(), a),
    githubRequest: (a) => api.githubRequest(getToken(), a),
    publishTaskBranch: () => api.publishTaskBranch(getToken()),
    importTaskBranch: (sourceTaskId, attempt) => api.importTaskBranch(getToken(), sourceTaskId, attempt !== undefined ? { attempt } : {}),
    listTaskFiles: (task, a) => api.listTaskFiles(getToken(), task, a),
    readTaskFile: (task, a) => api.readTaskFile(getToken(), task, a),
    readProjectFiles: async () => { throw new Error('reading project files requires the gateway-backed platform MCP'); },
    searchTaskFiles: (task, a) => api.searchTaskFiles(getToken(), task, a),
    searchHistory: ({ task, ...a }) => api.searchTaskHistory(getToken(), task ?? '', a),
    readHistory: ({ task, from, to, ...a }) => api.readTaskHistory(getToken(), task ?? '',
      { ...a, from: historyTime(from, 'from'), to: historyTime(to, 'to') }),
    refreshUpstream: (branch) => api.refreshUpstream(getToken(), branch),
    proposeProjectResource: (a) => api.proposeProjectResource(getToken(), a),
    listWorldProviders: async (organizationId) => Promise.resolve((await api.listWorldProviderConnections(getToken(), organizationId))),
    computerRoute: async (projectId, computer) => api.computerRoute(getToken(), projectId, computer),
    connectWorldProvider: async (a) => Promise.resolve((await api.saveWorldProviderConnection(getToken(), {
      organizationId: a.organizationId, provider: a.provider, apiKey: a.apiKey, name: a.name,
      config: { template: a.template, snapshot: a.snapshot, image: a.image,
        desktopTemplate: a.desktopTemplate, desktopSnapshot: a.desktopSnapshot, desktopImage: a.desktopImage,
        apiUrl: a.apiUrl, target: a.target, region: a.region, organization: a.organization },
      ...(typeof a.alwaysFirst === 'boolean' ? { alwaysFirst: a.alwaysFirst } : {}),
    }))),
    testWorldProvider: (organizationId, provider) => api.testWorldProviderConnection(getToken(), organizationId, provider),
    disconnectWorldProvider: async (organizationId, provider) => Promise.resolve((await api.deleteWorldProviderConnection(getToken(), organizationId, provider))),
    getExecutionPolicy: async (organizationId, projectId) => Promise.resolve((await api.getExecutionPolicy(getToken(), { organizationId, projectId }))),
    setExecutionPolicy: async (a) => Promise.resolve((await api.setExecutionPolicy(getToken(), a))),
    platformRequest: async () => { throw new Error('generic administration requires the gateway-backed platform MCP'); },
  };
}

/**
 * HTTP ops that forward to the gateway with a bearer token (stdio subprocess).
 *
 * `token` may be a fixed string or a resolver. A resolver lets a CLI-launched
 * bridge acquire a gateway session lazily (see `src/mcp/stdio.ts`) and, on a 401,
 * re-acquire one — the gateway holds sessions in memory, so a gateway restart
 * would otherwise 401 every subsequent call for the life of the agent.
 */
export function httpOps(baseUrl: string, token: string | (() => Promise<string | undefined>),
  extraHeaders: Record<string, string> = {}): PlatformOps {
  const resolve = typeof token === 'string' ? async () => token : token;
  let cached: string | undefined = typeof token === 'string' ? token : undefined;
  const req = async (rawPath: string, init: RequestInit = {}, reauth = true): Promise<unknown> => {
    const rejected = platformRequestPathError(rawPath);
    if (rejected) throw new Error(rejected);
    // Dispatch exactly what was screened, never the raw string — see
    // `normalizePlatformPath` for the traversal this closes.
    const path = normalizePlatformPath(rawPath);
    if (cached === undefined) cached = await resolve();
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...extraHeaders, ...(cached ? { authorization: `Bearer ${cached}` } : {}), ...(init.headers ?? {}) },
    });
    // Session expired or the gateway restarted since we last authed — drop the
    // stale token, re-acquire once, and retry before surfacing an error.
    if (res.status === 401 && reauth && typeof token !== 'string') {
      cached = await resolve();
      if (cached) return req(path, init, false);
    }
    const body = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    // Keep the HTTP status: an agent needs to tell 403 (escalate / ask for a
    // capability) from 404 (wrong id — retry with a different one) from 5xx
    // (transient — back off). Flattening everything to the message alone made
    // every failure look the same.
    if (!res.ok) {
      const answer = (body && typeof body === 'object' ? body : {}) as { error?: unknown; missing?: unknown };
      throw new PlatformHttpError(res.status, typeof answer.error === 'string' && answer.error ? answer.error : `HTTP ${res.status}`,
        typeof answer.missing === 'string' ? answer.missing : undefined);
    }
    return body;
  };
  return {
    createTask: async (a) => {
      const { priority, tags, ...create } = a;
      const task = await req(`/api/projects/${a.projectId}/tasks`, { method: 'POST', body: JSON.stringify(create) }) as { id: string };
      if (priority) await req(`/api/tasks/${task.id}/priority`, { method: 'PUT', body: JSON.stringify({ priority }) });
      if (tags?.length) await req(`/api/tasks/${task.id}/tag`, { method: 'POST', body: JSON.stringify({ add: tags }) });
      return task;
    },
    emitEvent: ({ projectId, ...event }) => req(`/api/projects/${encodeURIComponent(projectId)}/events`, { method: 'POST', body: JSON.stringify(event) }),
    addFollowUpTrigger: (taskId, trigger) => req(`/api/tasks/${encodeURIComponent(taskId)}/follow-up-triggers`, { method: 'POST', body: JSON.stringify(trigger) }),
    todoRequest: (method, path, body) => req(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    taskNotes: (method, taskId, body) => req(`/api/tasks/${encodeURIComponent(taskId)}/agent-notes${body?.agent ? `?agent=${encodeURIComponent(body.agent)}` : ''}`,
      { method, ...(body === undefined || method === 'GET' ? {} : { body: JSON.stringify(body) }) }),
    setLongRunning: (taskId, enabled) => req(`/api/tasks/${encodeURIComponent(taskId)}/params`, { method: 'PATCH', body: JSON.stringify({ params: { longRunning: enabled } }) }),
    removeFollowUpTrigger: async (taskId, triggerId) => {
      await req(`/api/tasks/${encodeURIComponent(taskId)}/follow-up-triggers/${encodeURIComponent(triggerId)}`, { method: 'DELETE' });
      return { removed: triggerId };
    },
    getTask: (id) => req(`/api/tasks/${encodeURIComponent(id)}`),
    getTaskParams: (id) => req(`/api/tasks/${encodeURIComponent(id)}/params`),
    queueTask: (id) => req(`/api/tasks/${encodeURIComponent(id)}/queue`, { method: 'POST', body: '{}' }) as Promise<{ id?: string }>,
    listTasks: (pid) => req(`/api/projects/${pid}/tasks`) as Promise<{ id: string; title: string; workflow: string }[]>,
    searchTasks: async (pid, query) => {
      const [result, tags] = await Promise.all([req(`/api/projects/${pid}/search?q=${encodeURIComponent(query)}`), req(`/api/projects/${pid}/tags`)]);
      return compactSearch(result, tags as any[]);
    },
    searchOrganizationTasks: async (organizationId, query) => {
      return compactOrganizationSearch(await req(`/api/organizations/${encodeURIComponent(organizationId)}/search?q=${encodeURIComponent(query)}`) as { tags?: unknown[] });
    },
    listTags: async (pid) => compactTags((await req(`/api/projects/${pid}/tags`)) as any[]),
    tagTask: (id, add, remove) => req(`/api/tasks/${encodeURIComponent(id)}/tag`, { method: 'POST', body: JSON.stringify({ add, remove }) }) as Promise<{ tags: string[] }>,
    setTaskPriority: async (id, priority) => void (await req(`/api/tasks/${encodeURIComponent(id)}/priority`, { method: 'PUT', body: JSON.stringify({ priority }) })),
    signalTask: async (id, signal, text, role, otherAttempts, saveOtherAttemptsDefault) => void (await req(`/api/tasks/${encodeURIComponent(id)}/signal`, { method: 'POST', body: JSON.stringify({ signal, text, role, otherAttempts, saveOtherAttemptsDefault }) })),
    messageAgent: async (id, text, role) => { const sent = (await req(`/api/tasks/${encodeURIComponent(id)}/messages`, { method: 'POST', body: JSON.stringify({ text, role }) })) as { continuedIn?: { id: string; num?: number }; message?: { queued?: boolean } } | undefined; return continuedReply(sent?.continuedIn, sent?.message?.queued); },
    stopAgent: (id, agent) => req(`/api/tasks/${encodeURIComponent(id)}/agents/${encodeURIComponent(agent)}/stop`, { method: 'POST' }),
    escalateToHuman: (a) => req('/api/agent/escalate', { method: 'POST', body: JSON.stringify(a) }),
    notify: (a) => req('/api/agent/notify', { method: 'POST', body: JSON.stringify(a) }),
    requestPermission: (a) => req('/api/agent/permission-requests', { method: 'POST', body: JSON.stringify(a) }),
    requestAgentAction: (a) => req('/api/agent/collaboration/request', { method: 'POST', body: JSON.stringify(a) }),
    withdrawPermissionRequest: (a) => req(`/api/agent/permission-requests/${encodeURIComponent(a.requestId)}/withdraw`, {
      method: 'POST', body: JSON.stringify(a.reason ? { reason: a.reason } : {}),
    }),
    withdrawAsk: (a) => req(`/api/agent/asks/${encodeURIComponent(a.id)}/withdraw`, {
      method: 'POST', body: JSON.stringify({ ...(a.reason ? { reason: a.reason } : {}), ...(a.task_id ? { taskId: a.task_id } : {}) }),
    }),
    cancelAgentAction: (requestId) => req(`/api/agent/collaboration/${encodeURIComponent(requestId)}/cancel`, {
      method: 'POST', body: '{}',
    }),
    reorderQueue: async (domain, taskId) => void (await req(`/api/queue/prioritize`, { method: 'POST', body: JSON.stringify({ domain, taskId }) })),
    saveSkill: (a) => req(`/api/skills`, { method: 'POST', body: JSON.stringify(a) }),
    readWiki: (scope, id, path, version) => req(`/api/${scope === 'project' ? 'projects' : 'organizations'}/${encodeURIComponent(id)}/wiki?path=${encodeURIComponent(path ?? '')}${wikiVersionQuery(version)}`),
    searchWiki: (scope, id, query, version) => req(`/api/${scope === 'project' ? 'projects' : 'organizations'}/${encodeURIComponent(id)}/wiki/search?q=${encodeURIComponent(query)}${wikiVersionQuery(version)}`),
    proposeWorkflowEdit: (a) => req(`/api/projects/${a.projectId}/propose-workflow-edit`, { method: 'POST', body: JSON.stringify(a) }) as Promise<{ id: string }>,
    findTask: (pid, num) => req(`/api/projects/${pid}/tasks/by-num/${num}`),
    listAgents: (id) => req(`/api/tasks/${encodeURIComponent(id)}/agents`),
    getConversation: (id, role) => req(`/api/tasks/${encodeURIComponent(id)}/conversation${role ? `?role=${encodeURIComponent(role)}` : ''}`),
    forkAgent: (a) => req(`/api/tasks/${encodeURIComponent(a.taskId)}/fork-agent`, { method: 'POST', body: JSON.stringify(a) }) as Promise<{ id: string }>,
    listEvents: (id, since = 0) => req(`/api/tasks/${encodeURIComponent(id)}/events?since=${since}`),
    listGithubActionsRuns: (a) => {
      const query = new URLSearchParams();
      if (a.repository) query.set('repository', a.repository);
      if (a.branch) query.set('branch', a.branch);
      if (a.event) query.set('event', a.event);
      if (a.status) query.set('status', a.status);
      if (a.workflow !== undefined) query.set('workflow', String(a.workflow));
      if (a.page !== undefined) query.set('page', String(a.page));
      if (a.perPage !== undefined) query.set('perPage', String(a.perPage));
      return req(`/api/agent/github/actions/runs?${query}`);
    },
    listGithubActionsWorkflows: (a) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(a)) if (value !== undefined) query.set(key, String(value));
      return req(`/api/agent/github/actions/workflows?${query}`);
    },
    inspectGithubActionsRun: (a) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(a)) if (key !== 'runId' && value !== undefined) query.set(key, String(value));
      return req(`/api/agent/github/actions/runs/${a.runId}?${query}`);
    },
    manageGithubActionsRun: (a) => req(`/api/agent/github/actions/runs/${a.runId}`, {
      method: 'POST', body: JSON.stringify({ repository: a.repository, action: a.action }),
    }),
    dispatchGithubActionsWorkflow: (a) => req('/api/agent/github/actions/dispatch', {
      method: 'POST', body: JSON.stringify(a),
    }),
    githubRequest: (a) => req('/api/agent/github/request', { method: 'POST', body: JSON.stringify(a) }),
    publishTaskBranch: () => req('/api/agent/git/publish', { method: 'POST', body: '{}' }),
    importTaskBranch: (sourceTaskId, attempt) => req('/api/agent/git/import', { method: 'POST', body: JSON.stringify({ sourceTaskId, attempt }) }),
    listTaskFiles: (task, a) => req(taskFilesRoute(task, taskFilesQuery(a, ['path', 'attempt']))),
    readTaskFile: (task, a) => req(taskFilesRoute(task, `/read${taskFilesQuery(a, ['path', 'attempt', 'offset', 'limit'])}`)),
    readProjectFiles: (a) => req(readProjectFilesRoute(a)),
    searchTaskFiles: (task, a) => req(taskFilesRoute(task, `/search${taskFilesQuery({ q: a.query, path: a.path, attempt: a.attempt }, ['q', 'path', 'attempt'])}`)),
    searchHistory: ({ task, query, ...a }) => req(historyRoute(task, '/search', { q: query, ...a })),
    readHistory: ({ task, ...a }) => req(historyRoute(task, '', a)),
    refreshUpstream: (branch) => req('/api/agent/git/refresh-upstream', { method: 'POST', body: JSON.stringify({ branch }) }),
    proposeProjectResource: (a) => req('/api/agent/resource-candidates', { method: 'POST', body: JSON.stringify(a) }),
    listWorldProviders: (organizationId) => req(`/api/organizations/${organizationId}/world-providers`),
    computerRoute: (projectId, computer) => req(`/api/projects/${encodeURIComponent(projectId)}/computer-route${computerRouteQuery(computer)}`),
    connectWorldProvider: (a) => req(`/api/organizations/${a.organizationId}/world-providers/${a.provider}`, {
      method: 'PUT', body: JSON.stringify({ apiKey: a.apiKey, name: a.name,
        config: { template: a.template, snapshot: a.snapshot, image: a.image,
          desktopTemplate: a.desktopTemplate, desktopSnapshot: a.desktopSnapshot, desktopImage: a.desktopImage,
          apiUrl: a.apiUrl, target: a.target },
        ...(typeof a.alwaysFirst === 'boolean' ? { alwaysFirst: a.alwaysFirst } : {}) }),
    }),
    testWorldProvider: (organizationId, provider) => req(`/api/organizations/${organizationId}/world-providers/${provider}/test`, { method: 'POST', body: '{}' }),
    disconnectWorldProvider: (organizationId, provider) => req(`/api/organizations/${organizationId}/world-providers/${provider}`, { method: 'DELETE' }),
    getExecutionPolicy: (organizationId, projectId) => req(projectId
      ? `/api/projects/${encodeURIComponent(projectId)}/execution-policy`
      : `/api/organizations/${encodeURIComponent(organizationId)}/execution-policy`),
    setExecutionPolicy: (a) => req(a.projectId
      ? `/api/projects/${encodeURIComponent(a.projectId)}/execution-policy`
      : `/api/organizations/${encodeURIComponent(a.organizationId)}/execution-policy`, {
      method: 'PUT', body: JSON.stringify(a.projectId ? { override: a.policy } : { policy: a.policy }),
    }),
    platformRequest: (method, path, body) => req(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    platformBytes: (path, bytes) => req(path, { method: 'POST', body: new Uint8Array(bytes), headers: { 'content-type': 'application/octet-stream' } }),
  };
}

/** `tools` registers only that subset of the definitions below (the remote
 * `/mcp` server leaves out tools bound to a calling task). */
export function createPlatformMcpServer(ops: PlatformOps, options: { tools?: ReadonlySet<string>; name?: string;
  /** Results as data too (`structuredContent`, with each tool's `outputSchema`), for apps that read them typed (remote /mcp). */
  structured?: boolean } = {}): McpServer {
  const server = new McpServer({ name: options.name ?? 'karmax-platform', version: '1.0.0' });
  const register = server.registerTool.bind(server), tools = options.tools;
  server.registerTool = ((name: string, config: Record<string, unknown>, handler: (...args: unknown[]) => Promise<CallToolResult>) => {
    if (tools && !tools.has(name)) return undefined;
    // What a client is told about it: a name for people and the four hints (mcp-tool-notes.ts).
    const note = TOOL_NOTES[name];
    const described = note ? { ...config, title: note.title, annotations: toolAnnotations(note) } : config;
    // Input shapes are given as zod objects of this module's zod (the SDK's raw-shape form is deprecated).
    const input = described.inputSchema;
    const schema = input && !(input instanceof z.ZodType) ? { ...described, inputSchema: z.object(input as z.ZodRawShape) } : described;
    const output = options.structured ? TOOL_OUTPUTS[name] : undefined;
    if (!output) return (register as (...args: unknown[]) => unknown)(name, schema, handler);
    // The same text as before, and the data it carries as the tool's typed result.
    return (register as (...args: unknown[]) => unknown)(name, { ...schema, outputSchema: output.schema }, async (...args: unknown[]) => {
      const result = await handler(...args);
      if (result.isError) return result;
      const text = result.content?.find((part) => part.type === 'text');
      const structured = text?.type === 'text' ? structuredResult(name, text.text) : undefined;
      // A shape the schema does not describe is tavya's bug (the SDK refuses a result without it): the caller still
      // gets the whole text, flagged, and told the call itself went through, so that it is not repeated.
      if (!structured) return { ...result, isError: true, content: [...(result.content ?? []),
        { type: 'text' as const, text: `(The call succeeded; ${BRAND} could not give its result as ${name}'s declared output, so read the text above.)` }] };
      return { ...result, structuredContent: structured };
    });
  }) as typeof server.registerTool;
  const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
  const wrap = async (fn: () => Promise<any>) => {
    try {
      const r = await fn();
      return ok(typeof r === 'string' ? r : JSON.stringify(r));
    } catch (e) {
      // Preserve the distinction the agent has to act on: denied (fix the
      // authorization), not found (fix the identifier), or a server fault (retry).
      // The status may come from the gateway (PlatformHttpError) or from an
      // in-process platform error that declares its own (CapabilityError,
      // NotFoundError, ValidationError) — both surfaces must read alike.
      const status = e instanceof PlatformHttpError ? e.status
        : typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : undefined;
      // In plain words: never a failed command line nor one of the server's folders.
      const said = publicErrorMessage(String((e as Error)?.message ?? e), [paths().home, paths().content, os.tmpdir(), process.cwd()]);
      // An MCP caller is a model (an agent, or a person's AI client): it is told the capability to ask for,
      // never more of the place than the words already say.
      const refused = e instanceof CapabilityError || e instanceof PlatformHttpError ? e.missing : undefined;
      const missing = refused && !said.includes(refused) ? ` (needs ${refused})` : '';
      const msg = e instanceof CapabilityError || status === 403
        ? `permission denied: ${said}${missing}`
        : `error${status ? ` (HTTP ${status})` : ''}: ${said}`;
      return { content: [{ type: 'text' as const, text: msg }], isError: true };
    }
  };

  server.registerTool(
    'create_task',
    {
      description:
        'Create a new task on a project task list. It is queued and started immediately unless `draft` is true. '
        + '`params` carries the full task-form field values for the chosen workflow (including `triggers`, so a draft can be armed on a schedule/dependency/event); '
        + '`tags` accepts names or `a/b` paths and creates missing ones. '
        + 'Created by a task\'s agent, its Review comes to that agent (itself while it works, a fork of it after) unless `params.confirm` routes it otherwise. '
        + 'To inline Memory pages into the new task, pass memoryContext: an array of `[[proj:…]]`/`[[org:…]]` references — a page ([[proj:guides/deploy]]), a whole label ([[proj:tag:security]]), or a folder ([[proj:runbooks/*]]). Omit it to inherit the default `default`-labelled pages; pass [] to inline none. '
        + CREATE_TASK_GRANTS,
      inputSchema: {
        projectId: z.string(), title: z.string(), prompt: z.string(), workflow: z.string().optional(),
        memoryContext: z.array(z.string()).optional(),
        draft: z.boolean().optional(),
        priority: z.enum(PRIORITY_NAMES).optional(),
        tags: z.array(z.string()).optional(),
        params: z.record(z.string(), z.unknown()).optional(),
        authorization: z.object({ level: z.string().describe('viewer, developer or maintainer (scope projects or organization); administrator or superadmin (scope organization); god (scope global); or an organization role id'),
          scope: z.enum(['projects', 'organization', 'global']), projectIds: z.array(z.string()).optional() }).optional(),
        credentialGrants: z.array(z.string()).optional().describe(CREDENTIAL_GRANTS_TEXT),
        credentialPolicies: z.record(z.string(), z.object({ use: z.enum(['auto', 'ask']).optional(), reveal: z.enum(['auto', 'ask', 'never']).optional() }))
          .optional().describe('Per granted vault item id: its use/reveal policy for this task.'),
        authorizationAudience: z.array(z.string()).optional().describe('Whom to ask for what you cannot grant (default: the lowest level that can).'),
        authorizationReason: z.string().optional().describe('Why the task needs what you cannot grant, for whoever approves it.'),
        templateId: z.string().optional().describe('Start from this task template (GET /api/projects/:projectId/templates); everything else given overrides it.'),
        wikiContext: z.array(z.string()).optional().describe('Former name of memoryContext.'),
      },
    },
    async ({ memoryContext, ...a }) => wrap(async () => {
      const wikiContext = memoryContext ?? a.wikiContext;
      const task = await ops.createTask({ ...a, ...(wikiContext ? { wikiContext } : {}), priority: a.priority ? PRIORITY_NAMES.indexOf(a.priority) : undefined,
        holdForAuthorization: true });
      return task.authorizationRequest ? { id: task.id, waitingForApproval: task.authorizationRequest, authorizationGap: task.authorizationGap }
        : task.authorizationGap ? { id: task.id, draft: true, authorizationGap: task.authorizationGap }
          : { id: task.id, ...(task.num != null ? { num: task.num } : {}) };
    }),
  );
  server.registerTool(
    'queue_task',
    { description: QUEUE_TASK_DESCRIPTION, inputSchema: { taskId: z.string().describe(TASK_REF) } },
    async (a) => wrap(async () => queuedTaskReply(await ops.queueTask(a.taskId), a.taskId)),
  );
  server.registerTool(
    'list_world_providers',
    { description: 'List the cloud sandbox providers connected to an organization. Credentials are write-only and are never returned.', inputSchema: { organizationId: z.string() } },
    async (a) => wrap(async () => (await ops.listWorldProviders(a.organizationId))),
  );
  server.registerTool(
    'computer_route',
    { description: COMPUTER_ROUTE_DESCRIPTION, inputSchema: {
      projectId: z.string(),
      computer: z.object({ provider: z.string().optional(), cpu: z.number().optional(), memoryMb: z.number().optional(), diskGb: z.number().optional(),
        region: z.enum(['eu', 'us']).optional(), flavor: z.enum(['headless', 'desktop']).optional(),
        maxPriceMicrosPerHour: z.number().optional() }).optional().describe('The task\'s own Computer, over the project\'s defaults (omit for the defaults).'),
    } },
    async (a) => wrap(async () => (await ops.computerRoute(a.projectId, a.computer))),
  );
  server.registerTool(
    'connect_world_provider',
    {
      description: `Connect or rotate an organization cloud sandbox provider. Requires organization:edit. The API key is stored in the encrypted ${BRAND} vault and never returned.`,
      inputSchema: {
        organizationId: z.string(), provider: z.enum(CLOUD_WORLD_PROVIDERS), apiKey: z.string().optional(), name: z.string().optional(),
        template: z.string().optional(), snapshot: z.string().optional(), image: z.string().optional(),
        desktopTemplate: z.string().optional(), desktopSnapshot: z.string().optional(), desktopImage: z.string().optional(),
        apiUrl: z.string().url().optional(), target: z.string().optional(),
        region: z.string().optional().describe('Fly.io region (fra) or Hetzner location (fsn1).'),
        organization: z.string().optional().describe('Fly.io organization slug (default personal).'),
        alwaysFirst: z.boolean().optional().describe('Always use first: provider "Any" tries this account before cheaper computers. Off (a new connection\'s default), it competes on price.'),
      },
    },
    async (a) => wrap(async () => (await ops.connectWorldProvider(a))),
  );
  server.registerTool(
    'test_world_provider',
    { description: 'Verify an organization cloud provider credential without creating a billable task world.', inputSchema: { organizationId: z.string(), provider: z.enum(CLOUD_WORLD_PROVIDERS) } },
    async (a) => wrap(async () => (await ops.testWorldProvider(a.organizationId, a.provider))),
  );
  server.registerTool(
    'disconnect_world_provider',
    { description: 'Disconnect an organization cloud provider: at once with no task computer on it; otherwise it takes no new computers and is removed by itself once the last is gone.', inputSchema: { organizationId: z.string(), provider: z.enum(CLOUD_WORLD_PROVIDERS) } },
    async (a) => wrap(async () => (await ops.disconnectWorldProvider(a.organizationId, a.provider))),
  );
  server.registerTool(
    'get_execution_policy',
    { description: 'Read an organization execution policy, or a project override plus its effective inherited policy.', inputSchema: {
      organizationId: z.string(), projectId: z.string().optional(),
    } },
    async (a) => wrap(async () => (await ops.getExecutionPolicy(a.organizationId, a.projectId))),
  );
  server.registerTool(
    'set_execution_policy',
    { description: 'Set organization execution defaults or sparse project overrides. Null project values restore organization inheritance.', inputSchema: {
      organizationId: z.string(), projectId: z.string().optional(),
      worldProvider: z.string().nullish(), runnerPoolId: z.string().nullish(),
      environmentFlavor: z.enum(['headless', 'desktop']).optional(), region: z.enum(['eu', 'us']).nullish(),
      cpu: z.number().positive().optional(), memoryMb: z.number().int().min(128).optional(), diskGb: z.number().int().min(1).optional(), gpu: z.number().nonnegative().optional(),
      unrestrictedInternet: z.boolean().optional(), basicInternet: z.boolean().optional(), allowDomains: z.array(z.string()).optional(), allowCidrs: z.array(z.string()).optional(),
      monthlyBudgetUsd: z.number().nonnegative().nullish(), hibernateAfterDays: z.number().nonnegative().nullish(),
    } },
    async (a) => wrap(async () => {
      const policy: Record<string, unknown> = {};
      if (a.worldProvider !== undefined) policy.worldProvider = a.worldProvider;
      if (a.runnerPoolId !== undefined) policy.runnerPoolId = a.runnerPoolId;
      if (a.environmentFlavor !== undefined) policy.environment = { flavor: a.environmentFlavor };
      if (a.region !== undefined) policy.region = a.region;
      if (a.monthlyBudgetUsd !== undefined) policy.monthlyBudgetMicros = a.monthlyBudgetUsd == null ? null : Math.round(a.monthlyBudgetUsd * 1e6);
      if (a.hibernateAfterDays !== undefined) policy.hibernateAfterMs = a.hibernateAfterDays == null ? null : Math.round(a.hibernateAfterDays * 86_400_000);

      // `network` is REPLACED wholesale by the store and `resources` is merged by
      // spread (so an explicit `undefined` erases the stored value). This tool
      // advertises *sparse* updates, so a partial change has to be merged against
      // the policy currently in force: otherwise `{allowDomains}` alone silently
      // set `unrestricted:false` and dropped `allowCidrs`, and `{memoryMb}` alone
      // erased `cpu`/`gpu`. Only keys the caller actually supplied are assigned.
      const wantsResources = a.cpu !== undefined || a.memoryMb !== undefined || a.diskGb !== undefined || a.gpu !== undefined;
      const wantsNetwork = a.unrestrictedInternet !== undefined || a.basicInternet !== undefined || a.allowDomains !== undefined || a.allowCidrs !== undefined;
      if (wantsResources || wantsNetwork) {
        // Either `{organization, override?, effective?}` or a bare policy — see below.
        const current = await ops.getExecutionPolicy(a.organizationId, a.projectId).catch(() => undefined) as
          Record<string, any> | undefined;
        // A project call edits its own sparse override, never the org defaults.
        // The org read comes back in one of TWO shapes and both must work:
        // `apiOps` (and the gateway's project route) wrap it as `{organization}`,
        // but the gateway's org route — GET /api/organizations/:id/execution-policy
        // in src/gateway/server.ts — returns the BARE policy object. Reading only
        // `.organization` made the base `{}` on `httpOps`, which is the only
        // production wiring (src/mcp/stdio.ts): the merge then silently discarded
        // the policy in force, so an org-scoped `{allowDomains}` cleared
        // `unrestricted` and dropped `allowCidrs` (the store replaces `network`
        // wholesale) — exactly what the sparse merge exists to prevent.
        const base = (a.projectId ? current?.override : (current?.organization ?? current)) ?? {};
        if (wantsResources) {
          const resources: Record<string, unknown> = { ...base.resources };
          if (a.cpu !== undefined) resources.cpu = a.cpu;
          if (a.memoryMb !== undefined) resources.memoryMb = a.memoryMb;
          if (a.diskGb !== undefined) resources.diskGb = a.diskGb;
          if (a.gpu !== undefined) resources.gpu = a.gpu;
          policy.resources = resources;
        }
        if (wantsNetwork) {
          const network: Record<string, unknown> = { ...base.network };
          if (a.unrestrictedInternet !== undefined) network.unrestricted = a.unrestrictedInternet;
          if (a.basicInternet !== undefined) network.basic = a.basicInternet;
          if (a.allowDomains !== undefined) network.allowDomains = a.allowDomains;
          if (a.allowCidrs !== undefined) network.allowCidrs = a.allowCidrs;
          policy.network = network;
        }
      }
      return (await ops.setExecutionPolicy({ organizationId: a.organizationId, projectId: a.projectId, policy }));
    }),
  );
  server.registerTool(
    'find_task',
    { description: 'Resolve a human-facing project-local task number (for example projectId + #100) to its canonical id. Returns a pointer `{id, num, projectId}` — pass that id to get_task for the task itself.', inputSchema: { projectId: z.string(), number: z.number().int().positive() } },
    async (a) => wrap(async () => (await ops.findTask(a.projectId, a.number))),
  );
  server.registerTool('list_agents', { description: 'Discover every agent role/session attached to a task and its conversation size.', inputSchema: { taskId: z.string().describe(TASK_REF) } }, async (a) => wrap(async () => (await ops.listAgents(a.taskId))));
  server.registerTool(
    'get_conversation',
    { description: `Read the durable message history for one agent attached to a task (${AGENT_ROLE_NAMES.join(', ')}). Call list_agents first to see which roles this task actually has.`, inputSchema: { taskId: z.string().describe(TASK_REF), role: z.enum(AGENT_ROLE_NAMES).default('do') } },
    async (a) => wrap(async () => (await ops.getConversation(a.taskId, a.role))),
  );
  server.registerTool(
    'fork_agent',
    {
      description: 'Branch an attached agent into a new independent task. It runs on the source agent\'s provider, model and effort unless you name others. Defaults to the source task branch and unpublished checkpoint, or its merge target after landing. Set base to another branch for normal project initialization. The source remains untouched. Use message_agent for later back-and-forth with the fork. reauthorize=true starts the fork with the grants the source task ended with (its authorization level/scope and approved vault credentials) instead of the project default; the grant is checked against your own authority like any new task. Set at to a message\'s id (from get_conversation) to fork the agent as it was then instead of whole: at the end of the turn that said it or, for someone else\'s message, before it, sending that message again (message then replaces its text). draft=true saves the fork to edit and queue. attempt=true makes it a new attempt of taskId instead of a new task: the title, settings and grants of that attempt (so no title, authorizationProfile or reauthorize), its agent and files from the fork point. The result\'s fork field says which reply it starts after, which messages it leaves out, and whether its files are from that point (files.exact) or later.',
      inputSchema: {
        taskId: z.string().describe(TASK_REF), role: z.string().default('do'), message: z.string().optional(), at: z.string().optional(), draft: z.boolean().optional(), attempt: z.boolean().optional(), title: z.string().optional(),
        base: z.string().optional(), target: z.string().optional(), authorizationProfile: z.string().optional(), reauthorize: z.boolean().optional(),
        provider: z.enum(['claude', 'codex', 'opencode', 'kimi', 'grok', 'mock']).optional(),
        model: z.string().optional(), effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
      },
    },
    async (a) => wrap(async () => { const made = await ops.forkAgent(a); return a.at ? { id: made.id, fork: made.fork } : made.id; }),
  );
  server.registerTool(
    'message_agent',
    { description: `Message another task's agent (${AGENT_ROLE_NAMES.join(', ')}) — any task you may read, original or forked: name it by id, #N (your project) or <project>#N. It reads it as from your task ("Task #N", or "Task <your project>#N" in another project): at once if working, else it wakes.`, inputSchema: { taskId: z.string().describe(TASK_REF), role: z.enum(AGENT_ROLE_NAMES).default('do'), message: z.string() } },
    async (a) => wrap(async () => ops.messageAgent(a.taskId, a.message, a.role)),
  );
  server.registerTool(
    'escalate_to_human',
    {
      description:
        'Ask named people, teams, or Authorizers for what only a person can give: an approval, a secret, an action in the real world, a personal decision. ' +
        'For anything an agent could answer, ask with pause (needs_input, no minutes) instead; it goes to your task\'s usual input route (a sub-task\'s parent, else its Responder). ' +
        'This pauses your task at its exact stage and ends your turn. A reply resumes you, and the answer or question you end that turn with reaches them too. ' +
        'Audience selectors: authorizer:<task id>, user:<id>, @team:<slug>, @creator, @maintainers, @admins, @superadmins, @owners, @project, or @all. ' +
        'Discover valid choices with platform_request GET /api/agent/escalation-targets. ' +
        'urgency orders the human\'s inbox and decides whether their device alerts them: use high only when the ' +
        'person is genuinely blocking progress, and critical only for something that goes wrong if it waits. ' + ASK_EVIDENCE + ' ' + ASK_ONCE,
      inputSchema: {
        // Required, but checked by the platform, whose refusal lists who can be asked.
        audience: z.array(z.string()).max(32).optional().describe('Required. Who to ask: person/team/Authorizer selectors; any of them may answer.'),
        message: z.string().trim().min(1).max(4_000),
        urgency: z.enum(URGENCY_LEVELS as [Urgency, ...Urgency[]]).optional(),
        headline: z.string().trim().min(1).max(120).optional().describe('Optional: what a phone notification says, a short request (≤60 characters, no numbers, codes, links or contact details). Default: a fixed line such as "Reply to #12".'),
        replaces: z.string().trim().min(1).optional().describe('The id of an open question of yours this one replaces (as update_status lists it, e.g. "question:ask-7"); it is closed as Replaced.'),
        attachments: z.array(EVIDENCE_ACTION).max(20).optional().describe(ASK_ATTACHMENTS),
        tab: z.number().int().min(1).optional().describe('One of your tabs in the person\'s browser (its person_browser page_id): the question shows its Show tab button: the live page, theirs to click and type on.'),
        expires_in_minutes: z.number().min(1).max(60).optional().describe('For what only a person can give and lapses within minutes (a one-time code, a prompt on their phone, a card\'s 3-D Secure check): how many minutes it lasts. It rings critical. A form with a field of type "code" is time-limited by itself (10 min).'),
      },
    },
    async (a) => wrap(async () => {
      const { expires_in_minutes: expiresInMinutes, ...rest } = a;
      return await ops.escalateToHuman({ ...rest, audience: a.audience ?? [], ...(expiresInMinutes !== undefined ? { expiresInMinutes } : {}) });
    }),
  );
  server.registerTool(
    'notify',
    {
      description:
        'Tell or call people and agents of this task without ending your turn. ' +
        'Notify a person only when you need them to do something; never for updates on your work. ' +
        'It leaves their list once they have read it: when you cannot go on without them, ask instead (pause with needs_input, or escalate_to_human). ' +
        'People (user:<id>, @team:<slug>, ' +
        '@creator, @owners, @project, @maintainers, @admins, @all) and Authorizers (authorizer:<task id>) are notified now and keep ' +
        'their own pace; agents of this task (agent:do for the main agent, agent:responder, agent:confirm, ' +
        'agent:agent-<n>) are called when your turn ends, in order (at once where agents work at the same time: a working agent hears it live). The message is said in the task conversation. ' +
        '`agents` calls new agents in, after `to`; each becomes the next agent:agent-<n> (the returned message\'s `to` names them).',
      inputSchema: {
        to: z.array(z.string()).max(32).optional(),
        message: z.string().trim().min(1).max(4_000),
        urgency: z.enum(URGENCY_LEVELS as [Urgency, ...Urgency[]]).optional(),
        headline: z.string().trim().min(1).max(120).optional().describe('Optional: what a phone notification says, a short request (≤60 characters, no numbers, codes, links or contact details). Default: a fixed line such as "Reply to #12".'),
        agents: z.array(z.object({
          provider: z.string().min(1),
          model: z.string().optional(),
          effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
          prompt: z.string().max(4_000).optional().describe('Its instructions.'),
          resumeFrom: z.object({ taskId: z.string().min(1), role: z.string().optional() }).optional()
            .describe('Fork that task agent (role default do).'),
        })).max(8).optional(),
      },
    },
    async (a) => wrap(async () => (await ops.notify(a as Parameters<typeof ops.notify>[0]))),
  );
  server.registerTool(
    'escalate',
    {
      description:
        'Redirect a request you received but cannot answer yourself to people who can — the question you were asked as ' +
        'a Responder, or a sub-task\'s request routed to you (pass its task_id). Its open requests go to them as ' +
        'themselves (Allow/Deny), with your note; neither it nor you is stopped. One already decided is answered ' +
        '"already …; nothing to do". Audience selectors as for notify (people, teams, Authorizers).',
      inputSchema: {
        to: z.array(z.string()).min(1).max(32),
        note: z.string().trim().min(1).max(4_000),
        task_id: z.string().optional(),
      },
    },
    async (a) => wrap(async () => (await ops.escalateToHuman({ ...(a.task_id ? { taskId: a.task_id } : {}), audience: a.to, message: a.note }))),
  );
  server.registerTool(
    'my_authorization',
    {
      description: 'What your authorization covers: level, projects/organization, the capabilities you hold and the exact ones you lack (ask for those with request_permission). Pass method and path to learn whether that platform_request would be allowed, and what to request if not, without making it. Pass capability (optionally with task_id for another task you can read, and project_id), authorizer_id, or request (credential:<id>, spend:<id>, permission:<id>, authorization:<id>, elicitation:<card id>, confirmation:<task id>) with verb to get why it is allowed or refused, step by step, with what is missing and who could grant it. Check here before asking a person to do something for you.',
      inputSchema: {
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
        path: z.string().startsWith('/api/').optional(),
        capability: z.string().optional(),
        task_id: z.string().optional(),
        project_id: z.string().optional(),
        authorizer_id: z.string().optional(),
        authorized_agent_id: z.string().optional().describe('An old name of authorizer_id.'),
        avatar_id: z.string().optional().describe('An old name of authorizer_id.'),
        request: z.string().optional(),
        verb: z.enum(['approve', 'deny', 'dismiss']).optional(),
      },
    },
    async (a) => wrap(async () => {
      const explain = explainQuery(a);
      if (explain) return ops.platformRequest('GET', `/api/authorization/explain?${explain}`);
      return ops.platformRequest('GET', `/api/authorization/me${a.path ? `?${new URLSearchParams({ method: a.method ?? 'GET', path: a.path })}` : ''}`);
    }),
  );
  server.registerTool(
    'request_permission',
    {
      description:
        'Request exact capabilities and/or additional projectIds for this task. Project expansion retains existing projects and applies the task authorization in added projects. The request appears in the task Approval requests ' +
        'and is routed to the selected tasks, people, teams, or Authorizers. ' + PERMISSION_ROUTING +
        'Routing decides who is told: anyone who holds the requested capabilities across the expanded scope may approve it, told or not; approval resumes the task ' +
        'with a newly scoped token. Do not request wildcards. Approval requests are high urgency by default; ' +
        'pass urgency to raise or lower how loudly the human is alerted. ' + REQUEST_FOR_TASK + ' ' + ASK_ONCE,
      inputSchema: {
        capabilities: z.array(z.string().trim().min(1)).max(32).optional(),
        projectIds: z.array(z.string().trim().min(1)).max(32).optional(),
        taskId: z.string().trim().min(1).optional(),
        audience: z.array(z.string().trim().min(1)).min(1).max(32).optional(),
        reason: z.string().trim().min(1).max(4_000),
        urgency: z.enum(URGENCY_LEVELS as [Urgency, ...Urgency[]]).optional(),
      },
    },
    async (a) => wrap(async () => (await ops.requestPermission(a))),
  );
  server.registerTool(
    'withdraw_ask',
    {
      description: WITHDRAW_ASK,
      inputSchema: {
        id: z.string().trim().min(1).describe('The question\'s or request\'s id, as update_status lists it under "Needs you".'),
        reason: z.string().trim().max(1_000).optional().describe('Why it is no longer needed (shown to the people asked).'),
        task_id: z.string().trim().min(1).optional().describe('A task you created whose ask it is (id or number); omit for your own.'),
      },
    },
    async (a) => wrap(async () => (await ops.withdrawAsk(a))),
  );
  server.registerTool(
    'withdraw_permission_request',
    {
      description: WITHDRAW_PERMISSION_REQUEST,
      inputSchema: {
        requestId: z.string().trim().min(1).describe('The requestId request_permission returned.'),
        reason: z.string().trim().max(4_000).optional().describe('Why it is no longer needed (shown to the people asked).'),
      },
    },
    async (a) => wrap(async () => (await ops.withdrawPermissionRequest(a))),
  );
  server.registerTool(
    'request_agent_action',
    {
      description: `Ask another task agent to publish its branch in the background. Returns immediately with a durable request id; ${BRAND} injects completion or failure into this agent automatically. Continue other work and do not poll.`,
      inputSchema: {
        taskId: z.string().describe(TASK_REF), role: z.string().default('do'),
        action: z.literal('publish_branch'), message: z.string().optional(),
      },
    },
    async (a) => wrap(async () => (await ops.requestAgentAction(a))),
  );
  server.registerTool(
    'cancel_agent_action',
    {
      description: 'Withdraw one pending background collaboration requested by this task. Use this when the target is blocked or its result is no longer needed; the target task itself is not cancelled.',
      inputSchema: { requestId: z.string() },
    },
    async (a) => wrap(async () => (await ops.cancelAgentAction(a.requestId))),
  );
  server.registerTool('emit_event', {
    description: `Record a project event (Memory page features/events-and-automations). Tasks waiting on a matching event trigger start runs that receive it. Re-emitting the same \`key\` starts nothing new: it is counted on that event, so a poller can report everything it sees each run, and an error can be reported each time it happens.`,
    inputSchema: {
      projectId: z.string(),
      type: z.string().describe('Dotted words, e.g. "orders.created".'),
      key: z.string().optional().describe('What the event is; repeats of one key are counted on one event. Omit for a one-off.'),
      subject: z.string().optional().describe('A link or label for what the event is about.'),
      payload: z.record(z.string(), z.unknown()).optional().describe('JSON object, at most 64 KB.'),
    },
  }, async (a) => wrap(async () => (await ops.emitEvent(a))));
  server.registerTool('add_follow_up_trigger', {
    description: 'Hear about something later. When it happens the agent gets a message; if the task cannot take one it waits until it can, and if the task is done a fork of it carries on. To wait for it, add it and pause: the message ends the pause.',
    inputSchema: {
      taskId: z.string().describe(`Usually your own task. ${TASK_REF}`),
      trigger: z.record(z.string(), z.unknown()).describe('Same shapes as a task\'s start triggers, plus `subject`: {kind:"event", type:"github.issues.*", source?, subject?, where?, includeSelf?, recurring?}; {kind:"schedule", cron:"0 9 * * *" (UTC) or at:"2027-11-18T10:00:00Z" (ISO 8601 with its zone, or epoch ms)}; {kind:"dependency", tasks:[id], on?, mode?}. One-shot unless recurring (a cron always recurs); dependencies are prerequisites of the rest. whileRunning:true drops it when the task ends instead of forking.'),
    },
  }, async ({ taskId, trigger }) => wrap(async () => (await ops.addFollowUpTrigger(taskId, trigger))));
  server.registerTool('update_status', {
    description: "Keep a task's Status card current: the one card beside its conversation that tells the people it works for everything they need to know now, since what matters gets lost in single messages. Sections: you (Needs you: a step a person takes outside tavya; never a question), answers (title = their question, body = your current answer), info (plans, designs, trade-offs; group names a sub-section), work (Agent's work: one user-facing item per thing asked for, with a status). Each item is applied in order: a new id adds it, a known id updates it in place (so saying it again never duplicates it: replace an answer, never append; an edit tells nobody — people who marked it seen or put it away only see it tagged Updated, unless they replied to it — so news goes in your reply too), delete: true removes one you added (and its attachments). attachments backs an item with evidence people open in one click, under its body: the same run/open actions as create_review_info, with the same limits; a file of your world is saved as it is at that moment (so attach it again after changing it), a web page is a link, a command runs in your world (the evidence for a decision you ask goes on the ask: attachments on pause or escalate_to_human; your finished work's, in Artifacts: create_review_info). now sets the one line at the top: what you are doing, waiting on or blocked on. Returns the card, with what the task waits on from people (your forms and questions, its requests, its Review) as read-only Needs-you items that tick themselves when answered; pass nothing to just read it.",
    inputSchema: {
      taskId: z.string().describe(`Usually your own task. ${TASK_REF}`),
      now: z.string().optional().describe('The line at the top of the card (≤120 characters); "" clears it. It stands until the task\'s state changes.'),
      items: z.array(z.object({
        id: z.string().describe('Your stable name for it, e.g. "fix-login" (letters, digits, . _ -).'),
        section: z.enum(['work', 'answers', 'info', 'you']).optional().describe('Where it goes (default work). "you": only a step a person must take outside tavya, with a body saying exactly how.'),
        title: z.string().optional().describe('A succinct heading, all people see folded (≤120 characters); an answer: the question, short. Needed to add an item.'),
        body: z.string().optional().describe('Markdown: details, links, tables, images, math. For work, the how goes here, not into more items.'),
        status: z.enum(['todo', 'working', 'blocked', 'done', 'dropped']).optional().describe('work only: Not started, Working, Blocked (with waits_on and/or note), Done, Dropped (with note: why).'),
        note: z.string().optional().describe('Blocked: on what; Dropped: why. One line.'),
        waits_on: z.string().optional().describe(STATUS_WAITS_ON),
        task: z.string().optional().describe(STATUS_ITEM_TASK),
        group: z.string().optional().describe('info only: a sub-section, e.g. "Trade-offs".'),
        done: z.boolean().optional().describe('you: ticked. work: same as status done.'),
        attachments: z.array(EVIDENCE_ACTION).optional().describe('Evidence for it (a screenshot, report, chart, video; a page; a command): replaces its attachments; [] removes them.'),
        delete: z.boolean().optional(),
      })).optional(),
    },
  }, async ({ taskId, items, now }) => wrap(async () => (await updateTodos((method, path, body) => ops.todoRequest(method, path, body), taskId, items, now))));
  const readWorkingMemory = {
    description: READ_WORKING_MEMORY_DESCRIPTION,
    inputSchema: { taskId: z.string().describe(TASK_REF),
      agent: z.string().optional().describe(WORKING_MEMORY_AGENT_DESCRIPTION) },
  };
  const readWorkingMemoryHandler = async ({ taskId, agent }: { taskId: string; agent?: string }) =>
    wrap(async () => (await ops.taskNotes('GET', taskId, agent ? { agent } : undefined)));
  server.registerTool('read_working_memory', readWorkingMemory, readWorkingMemoryHandler);
  const updateWorkingMemory = {
    description: UPDATE_WORKING_MEMORY_DESCRIPTION,
    inputSchema: {
      taskId: z.string().describe(TASK_REF),
      edits: z.array(z.object({ old: z.string(), new: z.string() })).optional(),
      content: z.string().optional().describe(WORKING_MEMORY_CONTENT_DESCRIPTION),
      baseRevision: z.string().optional(),
      agent: z.string().optional().describe(WORKING_MEMORY_AGENT_DESCRIPTION),
    },
  };
  const updateWorkingMemoryHandler = async ({ taskId, ...body }: { taskId: string; edits?: Array<{ old: string; new: string }>; content?: string; baseRevision?: string; agent?: string }) =>
    wrap(async () => (await ops.taskNotes('PUT', taskId, body)));
  server.registerTool('update_working_memory', updateWorkingMemory, updateWorkingMemoryHandler);
  server.registerTool('long_running', {
    description: 'Switch a task to or from long-running mode: its agent then works from its working memory and the Status card, starting a fresh session when its session grows large or idles past its cache, instead of one ever-growing session.',
    inputSchema: { taskId: z.string().describe(TASK_REF), enabled: z.boolean() },
  }, async ({ taskId, enabled }) => wrap(async () => (await ops.setLongRunning(taskId, enabled))));
  server.registerTool('remove_follow_up_trigger', {
    description: 'Remove one follow-up trigger, by the id add_follow_up_trigger returned.',
    inputSchema: { taskId: z.string().describe(TASK_REF), triggerId: z.string() },
  }, async (a) => wrap(async () => (await ops.removeFollowUpTrigger(a.taskId, a.triggerId))));
  server.registerTool('list_events', { description: `Read durable ${BRAND} events for a task after an optional sequence number.`, inputSchema: { taskId: z.string().describe(TASK_REF), since: z.number().int().nonnegative().default(0) } }, async (a) => wrap(async () => (await ops.listEvents(a.taskId, a.since))));
  server.registerTool('attention_report', {
    description: ATTENTION_REPORT_DESCRIPTION,
    inputSchema: { organization_id: z.string(), days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional(),
      project_id: z.string().optional(), person: z.string().optional() },
  }, async (a) => wrap(async () => (await ops.platformRequest('GET', attentionReportPath(a)))));
  server.registerTool('metrics_report', {
    description: METRICS_REPORT_DESCRIPTION,
    inputSchema: { organization_id: z.string(), days: z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90)]).optional(),
      project_id: z.string().optional(), incidents: z.enum(['open', 'all', 'none']).optional() },
  }, async (a) => wrap(async () => (await ops.platformRequest('GET', metricsReportPath(a)))));
  server.registerTool('list_github_actions_runs', {
    description: 'List GitHub Actions workflow runs of a repository: the calling task’s project’s, or any other project’s you are authorized in. Requires github:actions:read in the repository’s project. The GitHub credential remains in the control plane.',
    inputSchema: {
      repository: z.string().optional().describe(ACTIONS_REPOSITORY), branch: z.string().optional(), event: z.string().optional(),
      status: z.enum(['completed', 'action_required', 'cancelled', 'failure', 'neutral', 'skipped', 'stale',
        'success', 'timed_out', 'in_progress', 'queued', 'requested', 'waiting', 'pending']).optional(),
      workflow: z.union([z.string(), z.number().int().positive()]).optional(),
      page: z.number().int().min(1).max(1000).optional(), perPage: z.number().int().min(1).max(100).optional(),
    },
  }, async (a) => wrap(async () => (await ops.listGithubActionsRuns(a))));
  server.registerTool('list_github_actions_workflows', {
    description: 'Discover a repository’s workflow ids, paths and enabled states. Requires github:actions:read in the repository’s project.',
    inputSchema: { repository: z.string().optional().describe(ACTIONS_REPOSITORY), page: z.number().int().min(1).max(1000).optional(),
      perPage: z.number().int().min(1).max(100).optional() },
  }, async (a) => wrap(async () => (await ops.listGithubActionsWorkflows(a))));
  server.registerTool('inspect_github_actions_run', {
    description: 'Inspect Actions evidence with read authority. Default failure diagnostics; jobs/artifacts are paginated. log selects any job conclusion by jobId and attempt, returning bounded tail output; annotations selects job check diagnostics; pending-deployments shows current approval waits. Check tailComplete/truncation flags. Run headSha or success/skipped does not prove deployment; correlate explicit target, readiness, completion and rollback evidence. Tokens and signed URLs never returned.',
    inputSchema: { repository: z.string().optional().describe(ACTIONS_REPOSITORY), runId: z.number().int().positive(),
      view: z.enum(['failure', 'jobs', 'log', 'artifacts', 'annotations', 'pending-deployments']).optional(),
      attempt: z.number().int().positive().optional(), jobId: z.number().int().positive().optional(),
      page: z.number().int().min(1).max(1000).optional(), perPage: z.number().int().min(1).max(100).optional(),
      offsetLines: z.number().int().min(0).max(1000000).optional(),
      tailLines: z.number().int().min(1).max(500).optional(), maxChars: z.number().int().min(256).max(32000).optional(),
    },
  }, async (a) => wrap(async () => (await ops.inspectGithubActionsRun(a))));
  server.registerTool('manage_github_actions_run', {
    description: 'Rerun failed jobs, rerun an entire run, or cancel a run. Requires github:actions:write in the repository’s project.',
    inputSchema: { repository: z.string().optional().describe(ACTIONS_REPOSITORY), runId: z.number().int().positive(), action: z.enum(['rerun-failed', 'rerun', 'cancel']) },
  }, async (a) => wrap(async () => (await ops.manageGithubActionsRun(a))));
  server.registerTool('dispatch_github_actions_workflow', {
    description: 'Dispatch a workflow on its repository’s default branch. Requires github:actions:write in the repository’s project.',
    inputSchema: { repository: z.string().optional().describe(ACTIONS_REPOSITORY), workflow: z.union([z.string(), z.number().int().positive()]),
      ref: z.string(), inputs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional() },
  }, async (a) => wrap(async () => (await ops.dispatchGithubActionsWorkflow(a))));
  server.registerTool('github', {
    description: GITHUB_TOOL,
    inputSchema: { method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']), path: z.string().describe(GITHUB_TOOL_PATH),
      body: z.record(z.string(), z.unknown()).optional().describe('The JSON body, as GitHub documents it.') },
  }, async (a) => wrap(async () => (await ops.githubRequest(a))));
  server.registerTool('publish_task_branch', {
    description: `Publish this task’s clean, committed branch through ${BRAND}’s trusted Git broker so another agent can import it.`, inputSchema: {},
  }, async () => wrap(async () => (await ops.publishTaskBranch())));
  server.registerTool('import_task_branch', {
    description: IMPORT_TASK_BRANCH,
    inputSchema: { sourceTaskId: z.string().describe(TASK_FILES_TASK), attempt: z.number().int().positive().optional().describe(TASK_FILES_ATTEMPT) },
  }, async (a) => wrap(async () => (await ops.importTaskBranch(a.sourceTaskId, a.attempt))));
  server.registerTool('read_task_file', {
    description: READ_TASK_FILE,
    inputSchema: { task: z.string().describe(TASK_FILES_TASK), path: z.string().describe(TASK_FILES_PATH),
      attempt: z.number().int().positive().optional().describe(TASK_FILES_ATTEMPT),
      offset: z.number().int().positive().optional().describe('First line to read (1-based); for files over 256 KB.'),
      limit: z.number().int().positive().optional().describe('How many lines.') },
  }, async (a) => wrap(async () => taskFileToolAnswer('read', await ops.readTaskFile(a.task, a))));
  server.registerTool('read_project_files', {
    description: READ_PROJECT_FILES,
    inputSchema: { project_id: z.string().describe('The project (its id).'),
      path: z.string().describe('A file or folder, from the project\'s Files root; "" for the root.'),
      offset: z.number().int().nonnegative().optional().describe('Where to start: a byte of a file, a character of extracted text, an entry of a folder (default 0).'),
      length: z.number().int().positive().optional().describe('How much: bytes (default 64 KiB, at most 256 KiB), characters, or entries (default 200, at most 1,000).'),
      recursive: z.boolean().optional().describe('A folder: list every file under it, not just its entries.'),
      extracted: z.boolean().optional().describe('A file: the text extracted from it (PDF, Office, OCR) instead of its bytes.'),
      encoding: z.enum(['base64']).optional().describe('A file that is not text: its bytes as base64.') },
  }, async (a) => wrap(async () => (await ops.readProjectFiles(a))));
  server.registerTool('list_task_files', {
    description: LIST_TASK_FILES,
    inputSchema: { task: z.string().describe(TASK_FILES_TASK), path: z.string().optional().describe('The folder; omit for the world root.'),
      attempt: z.number().int().positive().optional().describe(TASK_FILES_ATTEMPT) },
  }, async (a) => wrap(async () => taskFileToolAnswer('list', await ops.listTaskFiles(a.task, a))));
  server.registerTool('search_task_files', {
    description: SEARCH_TASK_FILES,
    inputSchema: { task: z.string().describe(TASK_FILES_TASK), query: z.string().describe('A regular expression (case-insensitive); invalid ones are searched as plain text.'),
      path: z.string().optional().describe('Only under this folder (or this one file); omit for everything.'),
      attempt: z.number().int().positive().optional().describe(TASK_FILES_ATTEMPT) },
  }, async (a) => wrap(async () => taskFileToolAnswer('search', await ops.searchTaskFiles(a.task, a))));
  server.registerTool('search_history', {
    description: SEARCH_HISTORY,
    inputSchema: { query: z.string().describe('What to find.'), task: z.string().optional().describe(HISTORY_TASK),
      kind: z.enum(['message', 'step']).optional().describe(HISTORY_KIND),
      limit: z.number().int().positive().max(100).optional().describe('How many hits (default 20).') },
  }, async (a) => wrap(async () => historyToolAnswer('search', await ops.searchHistory(a))));
  server.registerTool('read_history', {
    description: READ_HISTORY,
    inputSchema: { task: z.string().optional().describe(HISTORY_TASK),
      around: z.string().optional().describe('A ref (from search_history) to read around.'),
      before: z.number().int().min(0).optional().describe('Entries before it (default 5, at most 14).'),
      after: z.number().int().min(0).optional().describe('Entries after it (default 5, at most 14).'),
      from: z.string().optional().describe('From this time (ISO, or epoch ms).'),
      to: z.string().optional().describe('Up to this time (ISO, or epoch ms).'),
      last: z.number().int().positive().optional().describe('The newest N entries (default 20, at most 30).'),
      ref: z.string().optional().describe('One entry whole, read on from offset.'),
      offset: z.number().int().min(0).optional().describe('With ref: the character to read on from.'),
      kind: z.enum(['message', 'step']).optional().describe(HISTORY_KIND) },
  }, async (a) => wrap(async () => historyToolAnswer('read', await ops.readHistory(a))));
  server.registerTool('refresh_upstream', {
    description: 'Fetch the latest upstream base/target branch into refs/remotes/origin without placing Git credentials in this world. Returns refreshed refs plus per-repository skipped/errors diagnostics for any partial failure.',
    inputSchema: { branch: z.string().optional() },
  }, async (a) => wrap(async () => (await ops.refreshUpstream(a.branch))));
  server.registerTool('import_files', {
    description: IMPORT_FILES,
    inputSchema: { action: z.enum(['accounts', 'folders', 'start', 'status', 'list', 'cancel', 'resume']), projectId: z.string(),
      connection: z.string().optional().describe('The account (from accounts).'), folder: z.string().optional().describe('A folder id of the account (from folders); omitted: its top.'),
      to: z.string().optional().describe('start: the Files folder it lands in; omitted: the project top level.'), import: z.string().optional().describe('The import (from start or list).') },
  }, async (a) => wrap(async () => {
    const [method, path, body] = importFilesRequest(a);
    return ops.platformRequest(method, path, body);
  }));
  server.registerTool('verify_resource_revision', {
    description: 'Read and decrypt an exact historical project resource snapshot on the server. Requires project:settings:read for projectId. Returns validated root digest/totals and bounded per-file SHA256/byte evidence; no keys, object refs or plaintext. Reads at most 1000 files and 256 MiB per page (default 100 files). Follow nextOffset on the same revision; status complete means the entire tree was byte-verified in this call, partial covers only returned files, failed means unreadable/corrupt storage or invalid offset. A byte-limit with no progress requires another verification facility for that oversized file. Does not change the resource head or leases.',
    inputSchema: { projectId: z.string(), resourceId: z.string(), revisionId: z.string(),
      offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).optional() },
  }, async (a) => wrap(async () => (await ops.platformRequest('GET',
    `/api/projects/${encodeURIComponent(a.projectId)}/resources/${encodeURIComponent(a.resourceId)}/revisions/${encodeURIComponent(a.revisionId)}/verify?offset=${a.offset ?? 0}&limit=${a.limit ?? 100}`))));
  server.registerTool('propose_project_resource', {
    description: 'Stage newly-created non-Git task output as an encrypted, task/world-generation-bound candidate for Review. A path is checked now and snapshotted when the task reaches Review, however large (refreshed if it changes before Finish); keep it in place (Review shows whether it was saved). Finish adopts it as a project default unless a reviewer excludes it using PUT /api/tasks/:taskId/resources/:resourceId/selection {excluded:true} through platform_request. Use path for declared non-secret files/directories, or vaultItemId for a credential this task just stored. Agents with project:settings:write may instead administer resources directly through platform_request, including storageLocationId and other authorized projects.',
    inputSchema: {
      path: z.string().optional(), vaultItemId: z.string().optional(), field: z.string().optional(), name: z.string(),
      driver: z.enum(['volume@1', 'object-tree@1', 'secret@1', 'service@1', 'database@1']).optional(),
      targetPath: z.string().describe('Path relative to the task working directory (the sole development checkout, or the workspace for multiple development repositories).').optional(),
      targetEnvironment: z.string().optional(), targetService: z.string().optional(),
      access: z.enum(['read', 'write']).optional(), publish: z.enum(['discard', 'review']).optional(),
    },
  }, async (a) => wrap(async () => {
    const sources = Number(Boolean(a.path)) + Number(Boolean(a.vaultItemId));
    const targets = Number(Boolean(a.targetPath)) + Number(Boolean(a.targetEnvironment)) + Number(Boolean(a.targetService));
    if (sources !== 1) throw new Error('provide exactly one of path or vaultItemId');
    if (targets !== 1) throw new Error('provide exactly one targetPath, targetEnvironment, or targetService');
    return (await ops.proposeProjectResource({
      source: a.path ? { kind: 'path', path: a.path } : { kind: 'vault-item', itemId: a.vaultItemId!, field: a.field },
      name: a.name, driver: a.driver, access: a.access, publish: a.publish,
      target: a.targetPath ? { kind: 'path', path: a.targetPath }
        : a.targetService ? { kind: 'service', name: a.targetService }
          : { kind: 'environment', name: a.targetEnvironment! },
    }));
  }));
  server.registerTool('propose_environment_change', {
    description: "Propose a change to this project's environment recipe (Project Settings → Environment), which every future task's computer is made with. Name only the fields you change, each with its whole new list of commands (other fields stay as they are): setup — system-level, runs before any repository is checked out and is baked into the project's image (apt-get, language toolchains, CLIs installed system-wide); install — per repository, needs its checkout, run by each task's agent before it builds or tests and ahead of time in ready images (npm ci, pip install -r, lake exe cache get); boot — runs every time a computer starts (starting a service). Split a setup script by that rule rather than proposing it whole for one field. Run the commands yourself first. It answers at once: tavya then re-runs each new Install and Boot command in your computer in the background (Install in its repository's checkout), records its exit code and duration, and applies the change only once they pass; you get a message, with the output, if one fails. Setup is checked by the image build applying it starts; you hear if that fails. It goes with your Review and is applied when the Review is finished, unless the reviewer excludes it; with now: true (or when this task will not reach Review soon: long-running or coordinating work) it asks this task's Authorizer to apply it instead. Proposing again replaces your earlier pending proposal. Never ask people to edit these settings by hand: propose the change.",
    inputSchema: {
      setup: z.array(z.string()).optional().describe('The whole new Setup list.'),
      install: z.record(z.string(), z.array(z.string())).optional().describe('Per repository name, its whole new Install list ([] removes it).'),
      boot: z.array(z.string()).optional().describe('The whole new Boot list.'),
      why: z.string().optional().describe('One or two sentences for the reviewer: what needs it.'),
      now: z.boolean().optional().describe('Ask for approval now instead of with your Review.'),
    },
  }, async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/agent/environment-changes', a))));
  // Vault credentials (wiki plans/PLAN-passwords) — thin wrappers over the gateway's
  // /api/vault surface so the pull model is first-class, not buried behind
  // platform_request. Available on the gateway-backed bridge; the in-process
  // apiOps embedding reports the same platform_request limitation.
  server.registerTool('list_connections', {
    description: 'List the app accounts this task can use now (usable: true), and people’s own accounts it may ask for (usable: false); tokens stay server-side. Each account says whose it is (owner: a project, or a person — you: true when it is the person this task acts for). For an app not listed, call request_connection: the user may already have it connected and only needs to allow it.', inputSchema: {},
  }, async () => wrap(async () => (await ops.platformRequest('GET', '/api/connections'))));
  server.registerTool('request_connection', {
    description: 'Request access to an app for this task. Prefer a native MCP server: pass mcp as its MCP Registry name (e.g. com.example/gmail, find one with GET /api/mcp/registry?search=) or its public HTTPS URL; Google’s own Workspace servers, not in the Registry, are https://gmailmcp.googleapis.com/mcp/v1 (likewise drivemcp, calendarmcp, docsmcp, sheetsmcp, slidesmcp, chatmcp, tasksmcp). Use toolkit (a Composio slug such as gmail or googlecalendar) only as the fallback when no suitable remote MCP server exists; a slug Composio does not have is refused with its close matches and no card is made. The user allows an account they already connected or signs in; a Connect button appears in this task and it resumes automatically. Continue independent work; you may end your turn while it is pending, and the task resumes once it is connected. Reuse accounts from list_connections. When one falls short (the provider refuses for a missing permission or scope, or access was withdrawn), pass reconnect as its connection id instead, with why naming what is missing: its owner signs in again and the same account gets the new sign-in. A sign-in that did not finish keeps its card in the task for another try: do not request the app again because an attempt expired (a repeat only refreshes that card, answered refreshed: true). By app, tavya picks the account: this task\'s own, then its person\'s, then the project\'s, and only if none of those another member\'s that they show their organization; a person\'s own account is allowed by that person (or their Authorizer) alone. Pass connection as an account id from list_connections only when you mean that very account.',
    inputSchema: { mcp: z.string().optional(), toolkit: z.string().optional(), reconnect: z.string().optional().describe('A connection id from list_connections to have signed in again.'), connection: z.string().optional().describe('An account id from list_connections (a person’s, usable: false) to ask for that very account.'), why: z.string() },
  }, async a => wrap(async () => (await ops.platformRequest('POST', '/api/connections/request', a))));
  server.registerTool('search_connection_tools', {
    description: 'Search the tools and input schemas available for a connected account. Use the exact returned tool slug and schema with execute_connection_tool.',
    inputSchema: { connectionId: z.string(), search: z.string() },
  }, async a => wrap(async () => (await ops.platformRequest('GET', `/api/connections/${encodeURIComponent(a.connectionId)}/tools?search=${encodeURIComponent(a.search)}`))));
  server.registerTool('execute_connection_tool', {
    description: 'Execute one app tool on the exact connected account, within the user’s task instructions. Search its schema first. Read/write actions take effect immediately; authorization to connect an account does not authorize unrelated actions. Do not blindly retry a failed write: check whether it succeeded first. '
      + 'If the app asks the account’s owner to confirm, the call waits up to two minutes for their answer on a card in this task; a result starting "Not done yet" means they have not answered: do not repeat the call or answer it yourself — continue other work or pause; you are told when they answer, then make the same call again. '
      + 'Likewise when the app refuses for a permission the account lacks: its owner is asked to sign in again for exactly that permission, and the call waits for it.',
    inputSchema: { connectionId: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()) },
  }, async a => wrap(async () => (await ops.platformRequest('POST', `/api/connections/${encodeURIComponent(a.connectionId)}/execute`, { tool: a.tool, arguments: a.arguments }))));
  server.registerTool('list_payments', { description: LIST_PAYMENTS_DESCRIPTION, inputSchema: {} },
    async () => wrap(async () => (await ops.platformRequest('GET', '/api/cards'))));
  server.registerTool('report_payment_failed', { description: REPORT_PAYMENT_FAILED_DESCRIPTION, inputSchema: { request_id: z.string(), reason: z.string() } },
    async (a) => wrap(async () => (await ops.platformRequest('POST', `/api/payments/requests/${encodeURIComponent(a.request_id)}/failed`, { reason: a.reason }))));
  server.registerTool(
    'list_credentials',
    {
      description:
        'List the accounts and other vault credentials this task is authorized to use, or with query search the whole vault, including items not granted yet (granted: false; get, fill or request them by item id and the human is asked). Query words match label, domains, username and tags, e.g. "aws" or "github totp". Returns non-secret metadata: item id, label, type, domains, username, stored field names (a bank login\'s PIN, memorable word… by name only; fill them with fill_credential {field}), effective use/reveal policy. Search before concluding a credential is missing: a one-time-code seed is often its own item, such as "totp/aws", with no domains. An approval not used yet shows as `once` on its item (what it covers, and when).',
      inputSchema: { query: z.string().optional() },
    },
    async (a) => wrap(async () => (await ops.platformRequest('GET', `/api/vault/available${a.query?.trim() ? `?query=${encodeURIComponent(a.query.trim())}` : ''}`))),
  );
  server.registerTool(
    'request_credential',
    {
      description:
        `Ask for access to a credential in the user's vault (site login, API key, SSH key, .env bag) that list_credentials does not show, by itemId or site domain. granted → proceed (fill_credential/get_credential); needs_approval or not_in_vault → a request is parked for the human and this turn may stop — ${BRAND} automatically resumes the task with the decision; denied → do not re-ask. If a stored credential turns out to be WRONG (the site rejects it) and you cannot self-reset (recovery goes to the human's own inbox, not the agent mailbox), report it with kind: "reset" — the human fixes the item or sends the reset code, then ${BRAND} resumes the task. Prefer an app connection (request_connection) when the service offers one, and ask for reveal only when use cannot work: a revealed secret is sent to your model provider.` + ' ' + CREDENTIAL_ITEM_NOTE.replace('env_var', 'envVar').replace('env_names', 'envNames') + ' ' + TURN_CREDENTIALS + ' ' + ASK_ONCE,
      inputSchema: { itemId: z.string().optional(), domain: z.string().optional(), mode: z.enum(['use', 'reveal']).optional(), kind: z.enum(['access', 'reset']).optional(), why: z.string(),
        item: z.object({ type: z.enum(['login', 'api-key', 'env', 'ssh-key']), label: z.string().optional(), envVar: z.string().optional(), envNames: z.array(z.string()).optional() })
          .optional().describe(CREDENTIAL_ITEM_PARAMETER_DESCRIPTION.replace('env_var', 'envVar').replace('env_names', 'envNames')),
        urgency: z.enum(URGENCY_LEVELS as [Urgency, ...Urgency[]]).optional() },
    },
    async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/vault/requests', a))),
  );
  server.registerTool(
    'fill_credential',
    {
      description:
        `Type a vault credential into a field WITHOUT the secret entering your context — ${BRAND} resolves it and types it after verifying the field's page is on one of the credential's domains. Where: selector → your own browser (the chrome-devtools tools' page; ${BRAND} types it over CDP, no manual Chrome launch needed); uid (+ page_id, person, browser) → a field in a person's browser, the uid from person_browser take_snapshot (their tavya extension, or tavya's browser on their computer with browser: "computer", types it, checking the field's own frame as it writes; only items that person may see themselves — otherwise use your own browser). Call once per field (username, password, then totp for a one-time code); an API key's secret or an SSH key's privateKey can be typed into a field (e.g. a CI secret form) the same way. ${BANK_SIGN_IN_STEPS} ${SITE_NOT_LISTED_NOTE} Your own browser then keeps that field masked (a Show password is undone) and refuses evaluate_script while the page holds the value: carry on with click, fill and take_snapshot. A needs_approval response already parks the approval request for the human (its requestId is returned) — do NOT also call request_credential; just wait for the decision, which resumes the task.`,
      inputSchema: { itemId: z.string().optional(), domain: z.string().optional(),
        field: z.string().optional().describe(FILL_FIELD_HELP),
        positions: z.array(z.union([z.number().int(), z.string()])).optional().describe(FILL_POSITIONS_HELP),
        selector: z.union([z.string(), z.array(z.string())]).optional().describe('Your own browser: CSS selector of the field, or one per position.'),
        uid: z.union([z.string(), z.array(z.string())]).optional().describe('A person’s browser: the field’s uid from person_browser take_snapshot, or one per position.'),
        page_id: z.number().optional(), person: z.string().optional(),
        browser: z.enum(['extension', 'computer']).optional() },
    },
    async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/vault/fill', a))),
  );
  server.registerTool(
    'get_credential',
    {
      description:
        'Reveal a vault secret in plaintext (API key, password, SSH key, .env contents). Default login reveal includes notes; field note retrieves notes alone — the audited last resort; prefer fill_credential for logins. Field totp returns only the current one-time code (never the seed) under the item\'s blind-use policy, no reveal approval needed; it is the default for a login that holds only a TOTP seed. A login\'s named field (a PIN, a memorable word) reveals by its name — fill it instead; a sign-in card\'s number and expiry are never revealed. Returns granted with the value, or needs_approval/denied per the item\'s policy, or not_in_vault. A needs_approval response already parks the approval request for the human (its requestId is returned) — do NOT also call request_credential; just wait for the decision, which resumes the task.',
      inputSchema: { itemId: z.string().optional(), domain: z.string().optional(), field: z.string().optional() },
    },
    async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/vault/resolve', a))),
  );
  server.registerTool(
    'store_credential',
    {
      description:
        'Save a credential into the user\'s vault so it outlives this task. Two uses: (1) a credential you just created (registered account, generated password, captured TOTP seed, minted API/SSH key); (2) ROTATION — after you change a password on a site, immediately update the granted item\'s secrets here (pass its id; metadata is ignored), or everyone is locked out with the stale value. Secrets are write-only: login → {password, totp}, api-key → {secret}, ssh-key → {privateKey}, env → {env}, note → {note}. Rotation is allowed for any item this task may use; full edits only for items this task created.',
      inputSchema: {
        id: z.string().optional(),
        type: z.enum(['login', 'api-key', 'ssh-key', 'env', 'note']).optional().describe('Required to create. An item keeps its type: to update one, omit it.'),
        label: z.string().optional().describe('Required to create.'),
        domains: z.array(z.string()).optional(), username: z.string().optional(), envVar: z.string().optional(),
        secrets: z.record(z.string(), z.string()).optional(),
      },
    },
    async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/vault/store', a))),
  );
  server.registerTool(
    'check_agent_mail',
    {
      description:
        'Read your organization\'s agent mailbox — the dedicated inbox for accounts YOU register (never the user\'s personal email). Completes "check your email for a code / link" steps: returns the address to register with plus recent messages with any verification code and link already extracted. Mailboxes are per organization; you can only read your own.',
      inputSchema: { organizationId: z.string(), match: z.string().optional(),
        since: z.number().optional(), limit: z.number().int().positive().optional() },
    },
    async (a) => wrap(async () => {
      // `since` and `limit` are compared against undefined, not truthiness:
      // `since: 0` ("everything since the epoch") is a legitimate value that a
      // truthiness test silently dropped.
      const q = new URLSearchParams();
      if (a.match !== undefined) q.set('match', a.match);
      if (a.since !== undefined) q.set('since', String(a.since));
      if (a.limit !== undefined) q.set('limit', String(a.limit));
      return (await ops.platformRequest('GET', `/api/organizations/${encodeURIComponent(a.organizationId)}/agent-mail${q.toString() ? `?${q}` : ''}`));
    }),
  );
  // Clients outside a task (tavya's /mcp): the result comes back in the reply.
  // In a task, karmax_control's generate saves it into the world instead.
  if (options.tools?.has('generate')) server.registerTool(
    'generate',
    {
      description:
        `Use any model OpenRouter serves, paid from your ${BRAND} organization's credit with no account at the lab: text (GPT, Gemini, DeepSeek, …), an image (gpt-image, Nano Banana, Flux…), a video (Seedance, Veo, Kling…), speech (ElevenLabs…) or music (Lyria: a whole song, sung or instrumental). What it can cost at most is worked out from the model's price list first and held on the credit; it is refused when the credit cannot cover that (Out of credits, with the Plan & billing link where credits are added), or above maxCostUsd. Text, images, speech and music come back in this reply. A video returns a jobId: call again with jobId until it is completed, then download it from the URL given (with your ${BRAND} token). Models, prices, durations and voices: platform_request GET /api/generation-models?kind=text|image|video|speech|music.`,
      inputSchema: {
        organizationId: z.string(),
        kind: z.enum(['text', 'image', 'video', 'speech', 'music']).optional(),
        provider: z.enum(['openrouter', 'fal', 'unifically']).optional().describe('Default openrouter; fal (music, sound effects, 3D, upscaling, lip-sync…) and unifically (Suno…) where the operator turned them on: pass model and input.'),
        input: z.record(z.string(), z.unknown()).optional().describe('fal/unifically: the model\'s own input object.'),
        prompt: z.string().optional().describe('The question or what to make; for speech, the text to say.'),
        model: z.string().optional(), maxCostUsd: z.number().optional().describe('Refuse unless it can cost at most this much (USD). Only a limit: what is charged is what it actually cost.'),
        system: z.string().optional(), maxTokens: z.number().int().optional(), effort: z.enum(['minimal', 'low', 'medium', 'high']).optional(),
        aspectRatio: z.string().optional(), resolution: z.string().optional(),
        count: z.number().int().min(1).max(10).optional(), duration: z.number().optional(), audio: z.boolean().optional(),
        voice: z.string().optional(), instructions: z.string().optional(),
        references: z.array(z.object({ url: z.string().describe('https: or base64 data: URL'),
          role: z.enum(['first_frame', 'last_frame', 'reference']).optional() })).optional(),
        jobId: z.string().optional().describe('A video job to check.'),
      },
    },
    async ({ organizationId, jobId, ...request }) => {
      const org = encodeURIComponent(organizationId);
      try {
        const result = (jobId
          ? await ops.platformRequest('GET', `/api/organizations/${org}/generations/${encodeURIComponent(jobId)}`)
          : await ops.platformRequest('POST', `/api/organizations/${org}/generations`, request)) as {
          status: string; jobId?: string; model?: string; costUsd?: number; outputs?: number; error?: string; text?: string;
          files?: Array<{ mediaType: string; base64: string }> };
        const { files, text, ...summary } = result;
        const base = (process.env.KARMAX_PUBLIC_URL ?? '').replace(/\/$/, '');
        const downloads = result.jobId && result.status === 'completed'
          ? Array.from({ length: result.outputs ?? 1 }, (_, index) =>
            `${base}/api/organizations/${org}/generations/${encodeURIComponent(result.jobId!)}/content?index=${index}`) : undefined;
        return { content: [
          ...(text !== undefined ? [{ type: 'text' as const, text }] : []),
          ...(files ?? []).map((file) => file.mediaType.startsWith('audio/')
            ? { type: 'audio' as const, data: file.base64, mimeType: file.mediaType }
            : { type: 'image' as const, data: file.base64, mimeType: file.mediaType }),
          { type: 'text' as const, text: JSON.stringify({ ...summary, ...(downloads ? { downloads } : {}) }) },
        ] };
      } catch (error) {
        return wrap(async () => { throw error; });
      }
    },
  );
  server.registerTool(
    'enroll_passkey',
    {
      description:
        'Enroll a NEW passkey belonging to tavya on the account open in your browser (the user\'s own passkeys are unusable — the OS biometric is theirs). tavya preps a virtual authenticator (origin-verified); you trigger the site\'s "create a passkey" button; then call save_passkey with the returned authenticatorId. Afterwards use_passkey logs in with no 2FA prompt.',
      inputSchema: { domain: z.string() },
    },
    async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/vault/passkey/enroll', a))),
  );
  server.registerTool(
    'save_passkey',
    {
      description: 'After triggering the site\'s passkey-create button (see enroll_passkey), store the newly created credential in the vault as a passkey item.',
      inputSchema: { authenticatorId: z.string(), label: z.string().optional(), domains: z.array(z.string()).optional(), username: z.string().optional() },
    },
    async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/vault/passkey/save', a))),
  );
  server.registerTool(
    'use_passkey',
    {
      description:
        `Log in with a ${BRAND}-enrolled passkey: ${BRAND} loads the stored credential into a virtual authenticator on the page; you trigger the site's "sign in with a passkey" button. The secret never enters your context. Returns granted with an authenticatorId (release it when done via platform_request POST /api/vault/passkey/release), or needs_approval/not_in_vault.`,
      inputSchema: { itemId: z.string().optional(), domain: z.string().optional() },
    },
    async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/vault/passkey/login', a))),
  );
  server.registerTool(
    'save_session',
    {
      description:
        `Save the signed-in session of the site open in your browser (its cookies and storage) as a vault item, so later tasks start signed in with use_session. Works however the site was signed into, including "Sign in with Google/GitHub": sign in first (with fill_credential, a passkey, or ask a human to sign in through this task's desktop), then call this on the signed-in page. Values never enter your context. The vault copy is then refreshed from your browser after each turn. Pass itemId to replace a session with a new sign-in.`,
      inputSchema: { domain: z.string().optional(), itemId: z.string().optional(), label: z.string().optional(), username: z.string().optional(), exclusive: z.boolean().optional() },
    },
    async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/vault/session/save', a))),
  );
  server.registerTool(
    'use_session',
    {
      description:
        `Sign your browser into a site with a saved session (see save_session), or with the sign-in a person gave this task from their own browser. Navigate to the site first; ${BRAND} restores its cookies and storage and reloads the page signed in, without the values entering your context. Returns granted; needs_approval (a request was raised; you are resumed when it is decided); busy (the session works in one task at a time and another task has it: pause, then retry); rejected (the site turned a sign-in moved from the person's browser away: do not retry; the result says what to do); expired or not_in_vault. When it no longer works, the result names the site's saved password or passkey to sign in with; then call save_session with the itemId.`,
      inputSchema: { itemId: z.string().optional(), domain: z.string().optional(), why: z.string().optional() },
    },
    async (a) => wrap(async () => (await ops.platformRequest('POST', '/api/vault/session/use', a))),
  );
  // A person's own browser (wiki features/browser-extension): the same contract as the turn tool,
  // with a screenshot returned as an image and an upload read from this process's files.
  server.registerTool(
    'person_browser',
    { description: PERSON_BROWSER_DESCRIPTION, inputSchema: personBrowserShape() },
    async (a: Record<string, unknown>) => {
      try {
        const fs = await import('node:fs/promises');
        const { file_path: filePath, file_paths: filePaths, ...rest } = a;
        if (rest.action === 'upload_file') {
          // Up to 10 MB with the command; larger files staged in tavya and streamed to the person's computer first
          // (wiki features/browser-capabilities § Large files), read here a chunk at a time.
          const prepared = await prepareUpload(uploadPaths({ file_path: filePath, file_paths: filePaths }), {
            size: async (path) => (await fs.stat(path)).size,
            read: async (path, start, end) => {
              const handle = await fs.open(path, 'r');
              try {
                const bytes = Buffer.alloc(Math.max(0, end - start));
                for (let at = 0; at < bytes.length;) {
                  const { bytesRead } = await handle.read(bytes, at, bytes.length - at, start + at);
                  if (!bytesRead) throw new Error(`${path} is shorter than it was (it changed while it was being sent)`);
                  at += bytesRead;
                }
                return bytes;
              } finally { await handle.close(); }
            },
            request: async (method, path, body) => ops.platformRequest(method, path, body),
            put: async (target, bytes) => {
              if ('url' in target) {
                const response = await fetch(target.url, { method: 'PUT', headers: target.headers ?? {}, body: new Uint8Array(bytes), signal: AbortSignal.timeout(10 * 60_000) });
                if (!response.ok) throw new Error(`the store refused a chunk (HTTP ${response.status}): ${(await response.text().catch(() => '')).slice(0, 200)}`);
                return;
              }
              if (!ops.platformBytes) throw new Error('this tavya takes no file bytes from here');
              await ops.platformBytes(target.path, bytes);
            },
          }, { browser: rest.browser, person: rest.person, page_id: rest.page_id });
          if ('answer' in prepared) return ok(JSON.stringify(prepared.answer));
          if ('files' in prepared) rest.files = prepared.files; else rest.uploads = prepared.uploads;
        }
        const result = await keepDownloads(await ops.platformRequest('POST', '/api/person-browser', rest) as Record<string, unknown>, async (where, bytes) => {
          const file = (await import('node:path')).resolve(where);
          await fs.mkdir((await import('node:path')).dirname(file), { recursive: true });
          await fs.writeFile(file, bytes);
          return file;
        });
        if (typeof result?.png !== 'string') return ok(JSON.stringify(result));
        const { png, ...text } = result;
        return { content: [{ type: 'text' as const, text: JSON.stringify(text) }, { type: 'image' as const, data: png as string, mimeType: 'image/png' }] };
      } catch (error) { return wrap(async () => { throw error; }); }
    },
  );
  server.registerTool(
    'renew_model_login',
    { description: RENEW_MODEL_LOGIN_DESCRIPTION, inputSchema: { login: z.string() } },
    async (a: { login: string }) => wrap(async () => ops.platformRequest('POST', '/api/model-logins/renew', { login: a.login })),
  );
  server.registerTool(
    'describe_platform',
    { description: 'Describe the complete administrative API available through platform_request.', inputSchema: {} },
    async () => wrap(async () => PLATFORM_API_CATALOG),
  );
  server.registerTool(
    'platform_request',
    {
      description: `Call any authenticated ${BRAND} gateway API operation, including project/account/payment/settings/user/review administration. Call describe_platform first when unsure. This never bypasses authorization, and routes the gateway answers before its session gate (sign-in/sign-up, webhooks, OAuth callbacks) are refused.`,
      // See PLATFORM_REQUEST_BODY_SCHEMA for why `body` must declare a concrete
      // shape; the zod union below is its zod twin (both are asserted equivalent
      // in tests/platform-surface.test.ts).
      inputSchema: {
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
        path: z.string().startsWith('/api/'),
        body: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown()), z.string()]).optional(),
        fields: z.array(z.string()).optional().describe(FIELDS_PARAMETER.description),
      },
    },
    async (a) => wrap(async () => {
      // Enforced at the tool boundary as well as inside httpOps, so the refusal
      // is identical whichever ops implementation is wired underneath.
      const rejected = platformRequestPathError(a.path);
      if (rejected) throw new Error(rejected);
      return agentPlatformResponse(await ops.platformRequest(a.method, a.path, normalizeRequestBody(a.body)), a.fields);
    }),
  );
  server.registerTool('get_task', { description: "Get a task's current view-model, without its conversation (its message count and last message instead). Pass fields to get only those (dotted paths; [\"messages\"] for the conversation). " + UNSTARTED_TASK_READ,
    inputSchema: { taskId: z.string().describe(TASK_REF), fields: z.array(z.string()).optional().describe(FIELDS_PARAMETER.description) } },
  async (a) => wrap(async () => {
    const view = await ops.getTask(a.taskId);
    return view ? agentTaskView(view, a.fields) : agentPlatformResponse(await ops.getTaskParams(a.taskId), a.fields);
  }));
  // Kept for compatibility, but strictly dominated by search_tasks (which returns
  // status/stage/priority/tags and accepts a query). Point callers there.
  server.registerTool('list_tasks', { description: 'List every task in a project as bare {id, title, workflow}. Prefer search_tasks — it takes a query, and its result carries num/status/stage/priority/tags. Pass an empty query for the same "everything" listing.', inputSchema: { projectId: z.string() } }, async (a) => wrap(() => ops.listTasks(a.projectId)));
  server.registerTool(
    'search_tasks',
    {
      description:
        'Search/organize a project\'s tasks with a Linear-style query and get back a compact list (num, title, status, priority, tags). ' +
        'Query grammar: `field:value` clauses AND together, commas = OR (`status:active,waiting`), `-` negates (`-tag:bug`), ' +
        'comparisons on numbers/dates (`priority:>=2`, `created:<7d`), quoted phrases, and bare words = full text (`-word` excludes it). ' +
        'Fields: status (incl. `armed` for trigger-gated tasks), stage, priority, tag (a/b path matches descendants), ' +
        'workflow, created, updated, num, is:<facet> (open/draft/archived/pr/untagged/armed/scheduled/recurring/blocked-on-deps/series/run/…), ' +
        'trigger (dependency|schedule|event|none, groupable), schedule (cron text), nextRun (sortable date), ' +
        'dependsOn:#N / blocks:#N (the dependency graph), and any workflow param via `param.<key>` / `agent_<role>.model`. ' +
        '`for:me` / `for:<name|email|user:id>` = tasks waiting on that person (review, input, approval, assignment, unread mention, a Needs-you step), most urgent first; ' +
        'then that person\'s own drafts (`is:my-draft` lists only yours); ' +
        '`project:<id|slug|name>`. Add `sort:priority-desc` and `group:tag` to order/bucket. Empty query returns all tasks (runs of a series included — ' +
        'add `-is:run` to hide them). E.g. `is:scheduled sort:nextRun-asc`, `dependsOn:#42`, `is:blocked-on-deps`. ' +
        'Pass `organizationId` instead of `projectId` to search every project of the organization you can read (results carry projectId).',
      inputSchema: { projectId: z.string().optional(), organizationId: z.string().optional(), query: z.string().default('') },
    },
    async (a) => wrap(() => {
      if (!a.projectId === !a.organizationId) throw new Error('pass exactly one of projectId or organizationId');
      return a.organizationId ? ops.searchOrganizationTasks(a.organizationId, a.query ?? '') : ops.searchTasks(a.projectId!, a.query ?? '');
    }),
  );
  server.registerTool('list_tags', { description: 'List a project\'s tag catalogue as `a/b/c` paths, with kind and optional section description.', inputSchema: { projectId: z.string() } }, async (a) => wrap(() => ops.listTags(a.projectId)));
  server.registerTool(
    'tag_task',
    {
      description:
        'Add and/or remove tags on a task, by name or `a/b` path. Tags are purely organizational (labels like bug/feature and ' +
        'topics like frontend/auth) — never sent to any agent. A name in `add` that does not exist is created (a slash path builds ' +
        'the hierarchy, reusing existing parents); a `remove` name that is not present is ignored. Returns the resulting tag paths.',
      inputSchema: { taskId: z.string().describe(TASK_REF), add: z.array(z.string()).optional(), remove: z.array(z.string()).optional() },
    },
    async (a) => wrap(() => ops.tagTask(a.taskId, a.add, a.remove)),
  );
  server.registerTool(
    'set_task_priority',
    { description: 'Set a task\'s priority (none/low/medium/high/urgent). Higher priority gets model quota first, and quota is kept back for it; sub-tasks share their task\'s priority; none counts as medium. Never sent to any agent.', inputSchema: { taskId: z.string().describe(TASK_REF), priority: z.enum(PRIORITY_NAMES) } },
    async (a) => wrap(async () => { await ops.setTaskPriority(a.taskId, PRIORITY_NAMES.indexOf(a.priority)); return `priority set to ${a.priority}`; }),
  );
  server.registerTool(
    'signal_task',
    {
      description: `Send a signal to a task (confirm: Finish its Review, which approves and lands it; cancel; retry; or followUp with text; on a CI hold, confirm is Retry CI and repairCi sends the failure to its agent). For a followUp, \`role\` optionally addresses one of the task's attached agents (${AGENT_ROLE_NAMES.join(', ')}); it defaults to the Do agent.`,
      inputSchema: {
        taskId: z.string().describe(TASK_REF),
        signal: z.enum(['confirm', 'cancel', 'retry', 'followUp', 'repairCi']),
        otherAttempts: z.enum(['keep', 'cancel']).optional(),
        saveOtherAttemptsDefault: z.boolean().optional().describe('Save as project default; requires project:settings:write.'),
        text: z.string().optional(),
        role: z.enum(AGENT_ROLE_NAMES).optional(),
      },
    },
    async (a) => wrap(async () => { await ops.signalTask(a.taskId, a.signal, a.text, a.role, a.otherAttempts, a.saveOtherAttemptsDefault); return 'signalled'; }),
  );
  server.registerTool(
    'stop_agent',
    {
      description: 'Stop one agent of a task, like Ctrl+C: its turn ends now — working, or waiting for a credential, capacity or people — or, if queued, it does not run. The task goes on. `agent` is its key: do, responder, confirm, confirm-<n> or agent-<n> (list_agents).',
      inputSchema: { taskId: z.string().describe(TASK_REF), agent: z.string() },
    },
    async (a) => wrap(async () => { await ops.stopAgent(a.taskId, a.agent); return `stopped ${a.agent}`; }),
  );
  server.registerTool('reorder_queue', { description: 'Move a task waiting in a merge queue to its front. domain: the queue (optional: the one the task waits in).', inputSchema: { domain: z.string().optional(), taskId: z.string().describe(TASK_REF) } }, async (a) => wrap(async () => { await ops.reorderQueue(a.domain, a.taskId); return 'reordered'; }));
  server.registerTool('save_skill', {
    description: 'Save a reusable skill (markdown) for future tasks; saving the same name overwrites it. It is saved to your task\'s project, or for your whole organization if your task has organization-wide authority (organization:wiki:write); the result says which. For content that task prompts should include, write a Memory page instead (platform_request PUT /api/{organizations|projects}/:id/memory/page).',
    inputSchema: { name: z.string(), content: z.string() },
  }, async (a) => wrap(async () => (await ops.saveSkill(a))));
  const readMemory = {
    description: READ_MEMORY_DESCRIPTION,
    inputSchema: { scope: z.enum(['organization', 'project']), id: z.string(), path: z.string().optional().describe(MEMORY_PATH_DESCRIPTION),
      task: z.string().optional().describe(WIKI_TASK_DESCRIPTION), attempt: z.number().int().positive().optional().describe(WIKI_ATTEMPT_DESCRIPTION) },
  };
  const readMemoryHandler = async (a: { scope: 'organization' | 'project'; id: string; path?: string; task?: string; attempt?: number }) =>
    wrap(async () => wikiToolAnswer(await ops.readWiki(a.scope, a.id, a.path, a)));
  server.registerTool('read_memory', readMemory, readMemoryHandler);
  const searchMemory = {
    description: SEARCH_MEMORY_DESCRIPTION,
    inputSchema: { scope: z.enum(['organization', 'project']), id: z.string(), query: z.string(),
      task: z.string().optional().describe(WIKI_TASK_DESCRIPTION), attempt: z.number().int().positive().optional().describe(WIKI_ATTEMPT_DESCRIPTION) },
  };
  const searchMemoryHandler = async (a: { scope: 'organization' | 'project'; id: string; query: string; task?: string; attempt?: number }) =>
    wrap(async () => wikiToolAnswer(await ops.searchWiki(a.scope, a.id, a.query, a)));
  server.registerTool('search_memory', searchMemory, searchMemoryHandler);
  server.registerTool(
    'propose_workflow_edit',
    { description: 'Self-hosted only: propose an edit to an external workflow repo through the reviewed merge-only PR gate. Activation requires a separate install. Built-ins change only with platform releases.', inputSchema: { projectId: z.string(), title: z.string(), repo: z.string(), branch: z.string(), target: z.string() } },
    async (a) => wrap(async () => (await ops.proposeWorkflowEdit(a)).id),
  );
  // Memory's tools by their names from before (sessions and saved prompts that learnt them then):
  // a client calls only what is listed, so they are listed — last, in one line each, named by no prompt.
  const former: Record<FormerMemoryTool, [{ inputSchema: unknown }, (a: never) => Promise<CallToolResult>]> = {
    read_wiki: [readMemory, readMemoryHandler], search_wiki: [searchMemory, searchMemoryHandler],
    read_notes: [readWorkingMemory, readWorkingMemoryHandler], update_notes: [updateWorkingMemory, updateWorkingMemoryHandler],
  };
  for (const [name, [config, handler]] of Object.entries(former) as Array<[FormerMemoryTool, (typeof former)[FormerMemoryTool]]>)
    (server.registerTool as (...args: unknown[]) => unknown)(name, { description: formerNameDescription(name), inputSchema: config.inputSchema }, handler);
  return server;
}

