import type { AgentSpec, Avatar, Project, ProjectConfig, SubTaskParams } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { LOCAL_WORLD_KINDS, runsOnHost, applyComputer, machineShape, normalizeComputer, type ComputerSpec, type MachineShape,
  MAX_PRICE_BY_PARAM, maxPriceSetter, type MaxPriceSetter } from '../domain/computer.js';
import type { DataDiskNeed } from '../domain/computer-limits.js';
import { manifest } from '../contrib/manifests.js';
import { isAgentProvider } from '../agent/provider-registry.js';
import { validateMcpSelection } from '../mcp/connections/store.js';
import { forkedAvatar } from './avatars.js';
import { ValidationError } from './errors.js';
import { chooseTaskData } from './task-data.js';
import { TASK_DATA_PARAM } from '../domain/task-data.js';
import { normalizeAgentAuthority } from './agent-authority.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** A task-form agent field written without its colon: `agent_do` for `agent:do`. */
const COLON_FREE_AGENT = /^agent_([a-z][a-z0-9-]*)$/;

/**
 * Task-form params with every `agent_<role>` key read as `agent:<role>`.
 * Gemini cannot write an object key that holds a colon in a tool call: asked
 * for `{"agent:do": …}` it sends `{"agent": null}` (free-form params) or ends
 * the response with MALFORMED_FUNCTION_CALL (a declared `agent:do`), which
 * OpenCode answers by asking again (task #1337: 15 hours without the sub-task
 * it meant to create; measured 2026-12-09, wiki features/no-progress-guard).
 * So every way params come in (create_task, create_sub_task, an edit) takes
 * either spelling; stored params keep the colon. Both spellings of one field
 * with different values are refused, not guessed between.
 */
export function colonAgentKeys<T>(params: T): T {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return params;
  const entries = Object.entries(params as Record<string, unknown>);
  if (!entries.some(([key]) => COLON_FREE_AGENT.test(key))) return params;
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    const role = COLON_FREE_AGENT.exec(key)?.[1];
    const name = role ? `agent:${role}` : key;
    if (Object.hasOwn(out, name) && JSON.stringify(out[name]) !== JSON.stringify(value))
      throw new ValidationError(`params give "${name}" twice ("agent_${name.slice(6)}" and "${name}") with different values`);
    out[name] = value;
  }
  return out as T;
}
const set = (value: unknown) => value !== undefined && value !== null && value !== '';

/**
 * Refuse a task-form agent value (SPEC §10.4) that no turn could run when the
 * task is created, not at its first turn: a provider karmax has no agent for,
 * an unknown reasoning effort or tool selection, a model the organization's
 * allowlist excludes. Returns the Avatar it forks and acts for, when it forks
 * one the human behind the calling chain may call (src/platform/avatars.ts).
 * create_task and create_sub_task both validate through here.
 */
export async function assertAgentSpec(store: Store, project: Project, spec: unknown, role: string,
  callerUserId: string | undefined): Promise<Avatar | undefined> {
  if (spec === undefined || spec === null) return undefined;
  if (typeof spec !== 'object' || Array.isArray(spec)) throw new ValidationError(`"agent:${role}" must be an agent spec`);
  const { provider, model, effort, mcpConnections, authority } = spec as Record<string, unknown>;
  // The main agent acts with the task's own authorization, vault grants and
  // payment policy; only the other agents carry an authority of their own.
  if (authority !== undefined && authority !== null) {
    if (role === 'do') throw new ValidationError('the main agent uses the task\'s authorization, vault credentials and payments; set those instead of its authority');
    normalizeAgentAuthority(authority, role);
  }
  if (set(provider) && !isAgentProvider(provider)) throw new ValidationError(`unknown agent provider "${String(provider)}"`);
  if (set(model) && typeof model !== 'string') throw new ValidationError(`the ${role} agent's model must be a model id`);
  if (set(effort) && !EFFORTS.includes(effort as string)) throw new ValidationError(`invalid reasoning effort "${String(effort)}"`);
  if (mcpConnections !== null) {
    try { validateMcpSelection(mcpConnections); } catch (error) { throw new ValidationError((error as Error).message); }
  }
  // The allowlist trusted admission enforces before a provider request, which
  // the mock agent never makes.
  if (typeof model === 'string' && model && provider !== 'mock') {
    const policy = (await store.getOrganizationUsagePolicy(project.organizationId ?? 'org_personal'));
    if (policy.allowedModels.length && !policy.allowedModels.includes(model))
      throw new ValidationError(`model ${model} is not allowed by the organization`);
  }
  return forkedAvatar(store, project.id, spec, callerUserId);
}

/** Why a sub-task can't set a task-form field that its parent fixes. */
const FIXED_BY_PARENT: Record<string, string> = {
  prompt: 'pass it as the prompt argument',
  base: 'a sub-task branches from your branch',
  target: 'a sub-task merges back into your branch',
  confirm: 'you review your sub-tasks',
  responder: 'you answer your sub-tasks',
};
const SUB_TASK_AGENT_KEYS = ['provider', 'model', 'effort', 'mcpConnections'];

/** What judges a Computer against the organization's provider accounts (the
 * gateway's and the worker's WorldProviderConnectionService). */
export interface ComputerChecks {
  available(organizationId: string | undefined, provider: string): Promise<boolean>;
  assertFits(organizationId: string | undefined, provider: string | undefined,
    spec: MachineShape & { network?: ProjectConfig['network']; reachesTavya?: string; holdsData?: DataDiskNeed }): Promise<void>;
}

/** A parent's own Computer (its task-level value), which its sub-tasks start
 * from: a child runs on the machine its parent chose, not on the project's
 * defaults, unless it says otherwise. */
export function inheritedComputer(parentParams: Record<string, unknown> | undefined): ComputerSpec | undefined {
  try { return normalizeComputer(parentParams?.computer); } catch { return undefined; }
}

/** The Do agent a sub-task runs when it names none of its own: its parent's
 * own `agent:do` (the provider, model, effort and tools its task form chose),
 * as it runs its parent's Computer. A parent whose agent came from a profile
 * passes that profile on instead (`profiles`). Only what a sub-task could set
 * itself carries over: never the parent's resumeFrom (a child starts its own
 * conversation) or Authorizer. Undefined when the parent set no agent:do. */
export function inheritedAgent(parentParams: Record<string, unknown> | undefined): Partial<AgentSpec> | undefined {
  const spec = parentParams?.['agent:do'];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return undefined;
  const kept = Object.fromEntries(Object.entries(spec).filter(([key, value]) => SUB_TASK_AGENT_KEYS.includes(key) && set(value)));
  return Object.keys(kept).length ? kept as Partial<AgentSpec> : undefined;
}

/** The Computer a sub-task runs on: its parent's own, with what the child sets
 * over it. Undefined when neither sets anything. */
export function childComputer(parentParams: Record<string, unknown> | undefined, own: unknown): ComputerSpec | undefined {
  let mine: ComputerSpec | undefined;
  try { mine = normalizeComputer(own); } catch { mine = undefined; }
  const merged = { ...inheritedComputer(parentParams), ...mine };
  return Object.keys(merged).length ? merged : undefined;
}

/** Who a sub-task's max price is by (`_maxPriceBy`): its parent's setter
 * while it is the parent's price, else `who`, who chose another. */
export function childPriceBy(parentParams: Record<string, unknown> | undefined, computer: ComputerSpec | undefined,
  who: MaxPriceSetter): MaxPriceSetter | undefined {
  return maxPriceSetter({ price: inheritedComputer(parentParams)?.maxPriceMicrosPerHour,
    setter: parentParams?.[MAX_PRICE_BY_PARAM] as MaxPriceSetter | undefined }, computer?.maxPriceMicrosPerHour, who);
}

/**
 * create_sub_task's optional `params` (PL-11): the child's own task-form values,
 * meaning what they mean to create_task, merged over what the child inherits.
 * A child builds on its parent's branch, in its parent's project and world
 * environment, under its parent's grant and supervision, so only its agent
 * fields and its Computer are its own. Anything else is refused, never dropped.
 * The Computer is judged as create_task judges one, against the machine the
 * child would really get (its parent's, with these values over it). Its `data`
 * (src/domain/task-data.ts) is its own too: what it needs of the project's data
 * is not what its parent needed. Created by an agent (`agentCreated`, the
 * default), every resource it does not choose for is filled in (large ones on
 * demand), and `dataChoices` says what it gets of each, one line per resource:
 * the agent is told, never left to discover it. Returns the normalized values,
 * `params` undefined for none: exactly a child without params.
 */
export async function subTaskParams(store: Store, args: { projectId: string; parentTaskId: string; params: unknown;
  computers?: ComputerChecks; agentCreated?: boolean }): Promise<{ params?: SubTaskParams; dataChoices: string[] }> {
  const params = colonAgentKeys(args.params) ?? {};
  if (typeof params !== 'object' || Array.isArray(params)) throw new ValidationError('params must map task-form fields to values');
  // Children always run software-dev (see prepareChildTask).
  const fields = manifest('software-dev')!.params;
  const ownFields = fields.filter((field) => field.type === 'agent' || field.type === 'computer').map((field) => field.name);
  // Only the Computer and agent fields are judged against the project; a child
  // with neither (most) needs no project row read.
  const project = async (): Promise<Project> => {
    const found = await store.getProject(args.projectId);
    if (!found) throw new ValidationError(`no project ${args.projectId}`);
    return found;
  };
  const callerUserId = (await store.taskCreatorUserId(args.parentTaskId));
  const out: SubTaskParams = {};
  for (const [name, value] of Object.entries(params)) {
    if (name === TASK_DATA_PARAM) continue;
    const field = fields.find((candidate) => candidate.name === name);
    if (!field) throw new ValidationError(`unknown field "${name}": a sub-task's params take `
      + [...ownFields.map((own) => own.replace(/^agent:/, 'agent_')), TASK_DATA_PARAM].join(', '));
    if (field.type === 'computer') {
      const computer = await subTaskComputer(store, await project(), args.parentTaskId, value, args.computers);
      if (computer) out.computer = computer;
      continue;
    }
    if (field.type !== 'agent')
      throw new ValidationError(`"${name}" cannot be set on a sub-task: ${FIXED_BY_PARENT[name] ?? 'it shares your project settings'}`);
    if (value === undefined || value === null) continue;
    if (typeof value !== 'object' || Array.isArray(value)) throw new ValidationError(`"${name}" must be an agent spec`);
    for (const key of Object.keys(value)) if (!SUB_TASK_AGENT_KEYS.includes(key))
      throw new ValidationError(`"${key}" cannot be set on a sub-task's ${name}: it takes ${SUB_TASK_AGENT_KEYS.join(', ')}`);
    (await assertAgentSpec(store, await project(), value, field.role ?? name.replace(/^agent:/, ''), callerUserId));
    const spec = Object.fromEntries(Object.entries(value).filter(([, v]) => set(v))) as Partial<AgentSpec>;
    if (!spec.provider) throw new ValidationError(`"${name}" needs a provider`);
    out[name as `agent:${string}`] = { ...spec, provider: spec.provider };
  }
  const raw = (params as Record<string, unknown>)[TASK_DATA_PARAM];
  const agentCreated = args.agentCreated !== false;
  let dataChoices: string[] = [];
  if (agentCreated || (raw !== undefined && raw !== null)) {
    const chosen = (await chooseTaskData(store, args.projectId, raw, agentCreated));
    if (chosen.data) out.data = chosen.data;
    dataChoices = chosen.lines;
  }
  return { ...(Object.keys(out).length ? { params: out } : {}), dataChoices };
}

/** A sub-task's own Computer, refused as create_task refuses one: a size out of
 * range, a provider this deployment cannot run or the organization has not
 * connected, or a machine its provider account cannot give. */
async function subTaskComputer(store: Store, project: Project, parentTaskId: string, raw: unknown,
  computers: ComputerChecks | undefined): Promise<ComputerSpec | undefined> {
  let computer: ComputerSpec | undefined;
  try { computer = normalizeComputer(raw); }
  catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
  if (!computer) return undefined;
  const organizationId = project.organizationId ?? 'org_personal';
  const provider = computer.provider;
  if (provider) {
    const local = LOCAL_WORLD_KINDS.includes(provider);
    if (runsOnHost(provider) && store.hosted) throw new ValidationError('hosted tasks run on a cloud computer (E2B, Daytona, Fly.io or Hetzner)');
    if (!local && computers && !(await computers.available(organizationId, provider)))
      throw new ValidationError(`${provider} is not connected. Connect it under Settings → Computers first.`);
  }
  if (computers) {
    const parent = (await store.getTask(parentTaskId));
    const effective = applyComputer(await store.effectiveProjectConfig(project), childComputer(parent?.params, computer));
    // Only the sizes it names, or every size when it moves to another provider.
    const shape = { ...(provider ? machineShape(effective) : machineShape({ resources: computer })), network: effective.network };
    try { await computers.assertFits(organizationId, effective.worldProvider, shape); }
    catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
  }
  return computer;
}
