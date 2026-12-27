/**
 * What a client is told about each of tavya's MCP tools before it calls one
 * (wiki features/mcp-support): its name for people and the four hints of MCP
 * tool annotations — only reads, can remove or undo work, has the same effect
 * when repeated, reaches beyond tavya — and, for tools that return data, the
 * shape of their result (`outputSchema`, with `structuredContent`), so a client
 * gets typed results. Text content stays as it was for clients that ignore
 * structured results.
 *
 * Hints are hints: tavya decides what a call may do from the caller's
 * capabilities, never from these.
 */
import { MEMORY_TOOL_ALIASES } from '../domain/memory-tools.js';
import { z } from 'zod';

export interface ToolNote {
  title: string;
  readOnly?: true;
  destructive?: true;
  /** Calling it again with the same arguments changes nothing more. */
  idempotent?: true;
  /** It reaches services outside tavya (a provider, GitHub, an app, a model). */
  openWorld?: true;
}

const reads = (title: string, more: Partial<ToolNote> = {}): ToolNote => ({ title, readOnly: true, idempotent: true, ...more });
const changes = (title: string, more: Partial<ToolNote> = {}): ToolNote => ({ title, ...more });
const removes = (title: string, more: Partial<ToolNote> = {}): ToolNote => ({ title, destructive: true, ...more });

/** Every tool of tavya's MCP server (stdio for agents, remote /mcp for apps). */
export const TOOL_NOTES: Readonly<Record<string, ToolNote>> = {
  create_task: changes('Create a task'),
  queue_task: changes('Start a draft task', { idempotent: true }),
  list_tasks: reads('List a project’s tasks'),
  get_task: reads('Read a task'),
  search_tasks: reads('Search tasks'),
  find_task: reads('Find a task by its number'),
  list_tags: reads('List tags'),
  tag_task: changes('Tag a task', { idempotent: true }),
  set_task_priority: changes('Set a task’s priority', { idempotent: true }),
  // Confirm lands work and Cancel abandons it.
  signal_task: removes('Act on a task (confirm, cancel, follow up)'),
  stop_agent: removes('Stop an agent', { idempotent: true }),
  message_agent: changes('Message a task’s agent'),
  get_conversation: reads('Read a task’s conversation'),
  list_agents: reads('List a task’s agents'),
  fork_agent: changes('Fork an agent into a task'),
  list_events: reads('Read a task’s events'),
  attention_report: reads('Read when people had to step in'),
  metrics_report: reads('Read the organization’s operational metrics'),
  emit_event: changes('Record a project event', { idempotent: true }),
  add_follow_up_trigger: changes('Hear about something later'),
  remove_follow_up_trigger: removes('Stop hearing about something', { idempotent: true }),
  // It deletes the caller's own items too.
  update_status: removes('Update a task’s Status card', { idempotent: true }),
  read_working_memory: reads('Read an agent’s working memory'),
  update_working_memory: changes('Write an agent’s working memory'),
  long_running: changes('Switch a task’s long-running mode', { idempotent: true }),
  reorder_queue: changes('Reorder a queue', { idempotent: true }),
  read_memory: reads('Read Memory'),
  search_memory: reads('Search Memory'),
  read_project_files: reads('Read a project’s files'),
  read_task_file: reads('Read another task’s file'),
  list_task_files: reads('List another task’s files'),
  search_task_files: reads('Search another task’s files'),
  search_history: reads('Search a task’s history'),
  read_history: reads('Read a task’s history'),
  save_skill: changes('Save a skill to Memory', { idempotent: true }),
  propose_workflow_edit: changes('Propose a workflow change'),
  describe_platform: reads('Describe the API'),
  // Any /api route the caller is authorized for, deletions included.
  platform_request: removes('Call the API'),
  my_authorization: reads('Read my authorization'),
  request_permission: changes('Ask for more authority'),
  withdraw_permission_request: changes('Withdraw an ask for authority', { idempotent: true }),
  withdraw_ask: changes('Withdraw a question or request', { idempotent: true }),
  escalate_to_human: changes('Ask a person'),
  notify: changes('Notify people or agents'),
  escalate: changes('Pass a request on to people'),
  request_agent_action: changes('Ask a collaborator to publish'),
  cancel_agent_action: changes('Withdraw an ask of a collaborator', { idempotent: true }),
  list_connections: reads('List connected apps'),
  request_connection: changes('Ask for an app account'),
  search_connection_tools: reads('Search an app’s tools', { openWorld: true }),
  // An app's tool may do anything the account can, deletions included.
  execute_connection_tool: removes('Run an app’s tool', { openWorld: true }),
  list_payments: reads('List payment cards'),
  report_payment_failed: changes('Report a payment that didn’t go through', { idempotent: true }),
  list_credentials: reads('List available credentials'),
  request_credential: changes('Ask for a credential'),
  get_credential: reads('Read a credential'),
  fill_credential: changes('Fill a credential into a page'),
  store_credential: changes('Save a credential to the vault'),
  check_agent_mail: reads('Read agent mail'),
  // Spends the organization's credit.
  generate: changes('Generate text, an image, video, speech or music', { openWorld: true }),
  enroll_passkey: changes('Enroll a passkey', { openWorld: true }),
  save_passkey: changes('Save a passkey'),
  use_passkey: changes('Sign in with a passkey', { openWorld: true }),
  save_session: changes('Save a browser session'),
  use_session: changes('Use a saved browser session', { openWorld: true }),
  // It can click, type and upload on the person's sites (consequential actions ask them first).
  person_browser: removes('Use a person’s own browser', { openWorld: true }),
  renew_model_login: changes('Renew a model login’s sign-in', { openWorld: true }),
  publish_task_branch: changes('Publish this task’s branch', { idempotent: true, openWorld: true }),
  import_task_branch: changes('Import another task’s branch', { idempotent: true, openWorld: true }),
  refresh_upstream: changes('Fetch the upstream branch', { idempotent: true, openWorld: true }),
  verify_resource_revision: reads('Verify a version of project data'),
  import_files: changes('Import files from Google Drive or Dropbox', { openWorld: true }),
  propose_project_resource: changes('Propose project data'),
  propose_environment_change: changes('Propose an environment change'),
  list_github_actions_runs: reads('List GitHub Actions runs', { openWorld: true }),
  list_github_actions_workflows: reads('List GitHub Actions workflows', { openWorld: true }),
  inspect_github_actions_run: reads('Inspect a GitHub Actions run', { openWorld: true }),
  manage_github_actions_run: removes('Re-run or cancel a GitHub Actions run', { openWorld: true }),
  dispatch_github_actions_workflow: changes('Run a GitHub Actions workflow', { openWorld: true }),
  github: changes('Work on GitHub', { openWorld: true }),
  list_world_providers: reads('List cloud computer providers'),
  computer_route: reads('Preview where a task would run and its price'),
  connect_world_provider: changes('Connect a cloud computer provider', { idempotent: true, openWorld: true }),
  test_world_provider: reads('Test a cloud computer provider', { openWorld: true }),
  disconnect_world_provider: removes('Disconnect a cloud computer provider', { idempotent: true }),
  get_execution_policy: reads('Read the execution policy'),
  set_execution_policy: changes('Set the execution policy', { idempotent: true }),
};

/** MCP tool annotations: both read and destructive hints are stated for every tool (a client that sees neither must assume the worst). */
export const toolAnnotations = (note: ToolNote) => ({ title: note.title, readOnlyHint: note.readOnly === true, destructiveHint: note.destructive === true,
  idempotentHint: note.idempotent === true, openWorldHint: note.openWorld === true });

// The shapes below name the fields clients rely on; they allow more, since
// tavya adds fields over time, and are checked on every result tavya sends.
const task = z.looseObject({ id: z.string(), num: z.number().optional(), projectId: z.string().optional(), title: z.string().optional(),
  workflow: z.string().optional(), status: z.string().optional(), stage: z.string().optional(), createdAt: z.number().optional() });
const event = z.looseObject({ seq: z.number().optional(), type: z.string().optional(), ts: z.number().optional() });

/**
 * The structured result of each tool that returns data: its schema, and the
 * key a list or a sentence is put under (a structured result is an object).
 * Tools that only confirm an action keep a sentence of text.
 */
export const TOOL_OUTPUTS: Readonly<Record<string, { schema: z.ZodObject; key?: string }>> = {
  create_task: { schema: z.looseObject({ id: z.string(), num: z.number().optional(), draft: z.boolean().optional(),
    waitingForApproval: z.unknown().optional(), authorizationGap: z.unknown().optional() }) },
  list_tasks: { key: 'tasks', schema: z.object({ tasks: z.array(task) }) },
  get_task: { schema: z.looseObject({ id: z.string().optional(), num: z.number().optional(), title: z.string().optional(), status: z.string().optional(),
    stage: z.string().optional(), state: z.string().optional(), truncated: z.boolean().optional() }) },
  search_tasks: { schema: z.looseObject({ total: z.number(), tasks: z.array(task.extend({ priority: z.number().optional(), draft: z.boolean().optional(),
    tags: z.array(z.string()).optional() })) }) },
  find_task: { schema: z.looseObject({ id: z.string(), projectId: z.string(), num: z.number() }) },
  list_tags: { key: 'tags', schema: z.object({ tags: z.array(z.looseObject({ path: z.string(), kind: z.string().optional(), description: z.string().optional() })) }) },
  tag_task: { schema: z.looseObject({ tags: z.array(z.string()) }) },
  list_events: { key: 'events', schema: z.object({ events: z.array(event) }) },
  list_agents: { key: 'agents', schema: z.object({ agents: z.array(z.looseObject({ role: z.string(), label: z.string().optional(),
    provider: z.string().optional(), messageCount: z.number().optional() })) }) },
  get_conversation: { schema: z.looseObject({ role: z.string().optional(), session: z.string().optional(), messages: z.array(z.unknown()).optional() }) },
  fork_agent: { key: 'id', schema: z.object({ id: z.string() }) },
  update_status: { schema: z.looseObject({ now: z.string().optional(), items: z.array(z.looseObject({ id: z.string(), title: z.string().optional(),
    section: z.string().optional(), status: z.string().optional(), done: z.boolean().optional() })) }) },
  read_memory: { schema: z.looseObject({ scope: z.string().optional(), id: z.string().optional(), path: z.string().optional(), content: z.string().optional(),
    toc: z.unknown().optional(), tocText: z.string().optional() }) },
  search_memory: { schema: z.looseObject({ query: z.string().optional(), hits: z.array(z.unknown()).optional() }) },
  describe_platform: { schema: z.looseObject({ note: z.string().optional() }) },
  list_connections: { key: 'connections', schema: z.object({ connections: z.array(z.looseObject({ id: z.string(), label: z.string().optional(),
    status: z.string().optional(), toolkit: z.string().optional() })) }) },
  verify_resource_revision: { schema: z.looseObject({}) },
  list_world_providers: { key: 'providers', schema: z.object({ providers: z.array(z.looseObject({ provider: z.string().optional() })) }) },
  test_world_provider: { schema: z.looseObject({ ok: z.boolean().optional() }) },
  get_execution_policy: { schema: z.looseObject({ worldProvider: z.string().optional(), resources: z.looseObject({}).optional(),
    network: z.looseObject({}).optional(), organization: z.looseObject({}).optional(), override: z.looseObject({}).optional() }) },
  set_execution_policy: { schema: z.looseObject({}) },
};
// Memory's tools by their names from before: the same notes and results as the tools they name.
for (const [former, current] of Object.entries(MEMORY_TOOL_ALIASES)) {
  if (TOOL_NOTES[current]) (TOOL_NOTES as Record<string, ToolNote>)[former] = TOOL_NOTES[current]!;
  if (TOOL_OUTPUTS[current]) (TOOL_OUTPUTS as Record<string, { schema: z.ZodObject; key?: string }>)[former] = TOOL_OUTPUTS[current]!;
}

/** The structured result for a tool's JSON text: the value, or the value under its key; undefined when it does not fit. */
export function structuredResult(name: string, text: string): Record<string, unknown> | undefined {
  const output = TOOL_OUTPUTS[name];
  if (!output) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = text; }
  const structured = output.key ? { [output.key]: value } : value;
  return output.schema.safeParse(structured).success ? structured as Record<string, unknown> : undefined;
}
